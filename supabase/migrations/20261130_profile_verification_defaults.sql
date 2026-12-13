-- ============================================================================
-- METFA SOCIAL — USER PROFILE VERIFICATION DEFAULTS & ANTI-SELF-PROMOTION
-- File: supabase/migrations/20261130_profile_verification_defaults.sql
--
-- Non-destructive, idempotent migration:
--   1. Sets public.profiles.is_verified DEFAULT to false for future inserts.
--   2. Updates public.handle_new_user() to explicitly insert is_verified = false
--      and never overwrite existing profiles.is_verified on conflict.
--   3. Adds BEFORE INSERT OR UPDATE trigger on public.profiles preventing
--      non-privileged ('authenticated' / 'anon') sessions from self-assigning
--      or self-promoting is_verified.
--   4. Preserves ALL existing public.profiles rows (does NOT bulk-reset
--      existing is_verified = true accounts).
-- ============================================================================

BEGIN;

-- 1. Change column default for future inserts (existing rows untouched)
ALTER TABLE public.profiles
  ALTER COLUMN is_verified SET DEFAULT false;

-- 2. Harden handle_new_user() to explicitly insert is_verified = false
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER AS $$
DECLARE
  raw_name TEXT;
  raw_username TEXT;
  raw_avatar TEXT;
  new_metfa_id TEXT;
BEGIN
  raw_name := COALESCE(
    NEW.raw_user_meta_data->>'full_name',
    NEW.raw_user_meta_data->>'name',
    SPLIT_PART(NEW.email, '@', 1),
    'Metfa Creator'
  );

  raw_username := COALESCE(
    NEW.raw_user_meta_data->>'user_name',
    NEW.raw_user_meta_data->>'username',
    LOWER(REGEXP_REPLACE(SPLIT_PART(NEW.email, '@', 1), '[^a-zA-Z0-9_]', '_', 'g')),
    'creator_' || SUBSTRING(NEW.id::text FROM 1 FOR 6)
  );

  raw_avatar := COALESCE(
    NEW.raw_user_meta_data->>'avatar_url',
    NEW.raw_user_meta_data->>'picture',
    'https://api.dicebear.com/7.x/avataaars/svg?seed=' || raw_username
  );

  new_metfa_id := 'MID-' || UPPER(SUBSTRING(NEW.id::text FROM 1 FOR 4)) || '-' || UPPER(SUBSTRING(MD5(RANDOM()::text) FROM 1 FOR 4));

  INSERT INTO public.profiles (
    id,
    metfa_id,
    display_name,
    username,
    email,
    phone,
    avatar_url,
    is_verified
  )
  VALUES (
    NEW.id,
    new_metfa_id,
    raw_name,
    raw_username,
    NEW.email,
    NEW.phone,
    raw_avatar,
    false
  )
  ON CONFLICT (id) DO UPDATE
  SET
    display_name = EXCLUDED.display_name,
    avatar_url = COALESCE(profiles.avatar_url, EXCLUDED.avatar_url),
    email = COALESCE(profiles.email, EXCLUDED.email),
    updated_at = NOW();

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- 3. Prevent client self-promotion / client tampering on public.profiles.is_verified
CREATE OR REPLACE FUNCTION public.protect_profile_is_verified()
RETURNS TRIGGER AS $$
DECLARE
  v_jwt_role TEXT := COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), '');
BEGIN
  -- Allow privileged server/admin/service_role operations & SECURITY DEFINER triggers
  IF current_user NOT IN ('authenticated', 'anon') OR v_jwt_role = 'service_role' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.is_verified IS TRUE THEN
      RAISE EXCEPTION 'Forbidden: new user profiles cannot self-assign verified status';
    END IF;
    NEW.is_verified := false;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF NEW.is_verified IS TRUE AND OLD.is_verified IS NOT TRUE THEN
      RAISE EXCEPTION 'Forbidden: users cannot self-promote verification status';
    END IF;
    NEW.is_verified := OLD.is_verified;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SET search_path = public, pg_temp;

DROP TRIGGER IF EXISTS on_profiles_protect_is_verified ON public.profiles;
CREATE TRIGGER on_profiles_protect_is_verified
BEFORE INSERT OR UPDATE ON public.profiles
FOR EACH ROW
EXECUTE FUNCTION public.protect_profile_is_verified();

COMMIT;
