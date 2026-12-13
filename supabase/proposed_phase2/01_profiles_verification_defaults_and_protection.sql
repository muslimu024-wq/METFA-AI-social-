-- ============================================================================
-- METFA SOCIAL — PHASE 2 PROPOSED MIGRATION 01 (REVIEW ONLY — DO NOT EXECUTE)
-- File: supabase/proposed_phase2/01_profiles_verification_defaults_and_protection.sql
--
-- PURPOSE:
--   1. Change public.profiles.is_verified from DEFAULT true to DEFAULT false.
--   2. Backfill ONLY NULL rows (WHERE is_verified IS NULL) to false without
--      touching existing is_verified = true accounts (preserves both verified profiles).
--   3. Enforce NOT NULL on public.profiles.is_verified.
--   4. Create hardened BEFORE INSERT OR UPDATE protection trigger
--      (public.protect_profile_is_verified) using strict POSITIVE role allowlisting
--      and transaction-local authorization (NO broad current_user NOT IN bypass,
--      NO un-audited service_role PostgREST bypass).
--   5. Establish authoritative profile creation on auth.users AFTER INSERT
--      (public.handle_new_user) with ON CONFLICT (id) DO NOTHING and collision-safe
--      username / metfa_id generation.
--   6. Harden INSERT/UPDATE RLS policies on public.profiles without altering
--      user_follows triggers or breaking current client flows.
--
-- DEPENDENCIES:
--   - Execute 00_preflight_readonly_audit.sql first and verify results.
--   - Compatible with existing Phase 1 client code in services/authService.ts
--     and server.ts (/api/v2/creator/profiles).
--
-- EXECUTION ROLE: postgres (privileged DBA / Supabase SQL Editor)
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Verification Column Default, Safe NULL Backfill, and NOT NULL Enforcement
-- ----------------------------------------------------------------------------
-- Purpose: Stop future inserts omitting is_verified from defaulting to true.
-- Existing rows with is_verified = true are completely untouched.
ALTER TABLE public.profiles
  ALTER COLUMN is_verified SET DEFAULT false;

-- Purpose: Safely normalize any pre-existing NULL verification values to false
-- before adding NOT NULL. Never touches rows where is_verified IS TRUE or FALSE.
UPDATE public.profiles
SET is_verified = false
WHERE is_verified IS NULL;

-- Purpose: Guarantee database-level invariant that is_verified is strictly boolean (never NULL).
ALTER TABLE public.profiles
  ALTER COLUMN is_verified SET NOT NULL;

-- ----------------------------------------------------------------------------
-- 2. Verification Protection Trigger Function (SECURITY INVOKER, Positive Allowlist)
-- ----------------------------------------------------------------------------
-- Security notes:
--   - Intentionally SECURITY INVOKER (NOT SECURITY DEFINER) so `current_user`
--     accurately reflects the actual calling PostgreSQL role ('anon',
--     'authenticated', 'service_role', or 'postgres' inside an authorized
--     SECURITY DEFINER RPC / DBA session).
--   - Does NOT use `current_user NOT IN ('authenticated', 'anon')`.
--   - Does NOT allow `v_jwt_role = 'service_role'` to directly mutate is_verified.
--   - Allows setting `is_verified = true` or mutating `is_verified` ONLY when:
--       (a) current_user IN ('postgres', 'supabase_admin') AND
--       (b) EITHER transaction-local GUC `metfa.verification_mutation_authorized` = 'true'
--           (set exclusively by public.v2_decide_user_verification RPC)
--           OR direct DBA maintenance session (`session_user IN ('postgres', 'supabase_admin')`).
--   - Any normal update where is_verified is unchanged (including handle_user_follows_count
--     updating stats, or user updating bio/name/privacy) exits immediately without interference.
CREATE OR REPLACE FUNCTION public.protect_profile_is_verified()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
  v_authorized_rpc BOOLEAN :=
    COALESCE(NULLIF(current_setting('metfa.verification_mutation_authorized', true), ''), 'false') = 'true';
  v_is_privileged_owner BOOLEAN := current_user IN ('postgres', 'supabase_admin');
  v_is_direct_dba_session BOOLEAN := session_user IN ('postgres', 'supabase_admin');
  v_can_mutate_verification BOOLEAN :=
    v_is_privileged_owner AND (v_authorized_rpc OR v_is_direct_dba_session);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.is_verified IS TRUE THEN
      IF v_can_mutate_verification THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'Forbidden: new user profiles cannot be created with is_verified = true'
        USING ERRCODE = '42501';
    END IF;

    -- Force NULL or false to explicit false on insert
    NEW.is_verified := false;
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    -- Fast path: if is_verified is unchanged, allow legitimate profile & stats updates
    IF NEW.is_verified IS NOT DISTINCT FROM OLD.is_verified THEN
      RETURN NEW;
    END IF;

    IF v_can_mutate_verification THEN
      RETURN NEW;
    END IF;

    -- Explicit self-promotion attempt (false -> true) fails closed with 42501
    IF NEW.is_verified IS TRUE AND OLD.is_verified IS NOT TRUE THEN
      RAISE EXCEPTION 'Forbidden: user verification can only be granted through the authorized Admin Verification workflow'
        USING ERRCODE = '42501';
    END IF;

    -- Any unprivileged attempt to flip true -> false (including concurrent ON CONFLICT DO UPDATE
    -- sending is_verified = false in a stale upsert) preserves the authoritative OLD.is_verified.
    NEW.is_verified := OLD.is_verified;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.protect_profile_is_verified() OWNER TO postgres;

DROP TRIGGER IF EXISTS on_profiles_protect_is_verified ON public.profiles;
CREATE TRIGGER on_profiles_protect_is_verified
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_profile_is_verified();

-- ----------------------------------------------------------------------------
-- 3. Authoritative Auth-to-Profile Creation Trigger (auth.users AFTER INSERT)
-- ----------------------------------------------------------------------------
-- Security & Concurrency notes:
--   - Single authoritative creation path for every auth.users signup (Email, OAuth, Phone OTP).
--   - Explicitly sets is_verified = false.
--   - Uses ON CONFLICT (id) DO NOTHING so an existing profile (including verified accounts)
--     can NEVER have is_verified or any user field overwritten.
--   - Handles NULL/empty emails (phone-only users), username collisions, and metfa_id collisions
--     inside bounded subtransaction retry loops using CSPRNG gen_random_uuid().
--   - Omits optional privacy/stats columns so defaults apply cleanly regardless of whether
--     20261114_privacy_follow_requests_post_audience.sql has been applied yet.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_email TEXT := NULLIF(BTRIM(COALESCE(NEW.email, '')), '');
  v_phone TEXT := NULLIF(BTRIM(COALESCE(NEW.phone, '')), '');
  v_email_local TEXT := NULLIF(SPLIT_PART(COALESCE(v_email, ''), '@', 1), '');
  v_id_hex TEXT := UPPER(REPLACE(NEW.id::text, '-', ''));
  v_raw_name TEXT;
  v_base_username TEXT;
  v_candidate_username TEXT;
  v_candidate_metfa_id TEXT;
  v_raw_avatar TEXT;
  v_attempt INT := 0;
  v_inserted BOOLEAN := false;
BEGIN
  v_raw_name := COALESCE(
    NULLIF(BTRIM(NEW.raw_user_meta_data->>'full_name'), ''),
    NULLIF(BTRIM(NEW.raw_user_meta_data->>'name'), ''),
    v_email_local,
    'Metfa Creator'
  );

  v_base_username := LOWER(REGEXP_REPLACE(
    COALESCE(
      NULLIF(BTRIM(NEW.raw_user_meta_data->>'user_name'), ''),
      NULLIF(BTRIM(NEW.raw_user_meta_data->>'username'), ''),
      v_email_local,
      'creator_' || LOWER(LEFT(v_id_hex, 6))
    ),
    '[^a-zA-Z0-9_]',
    '_',
    'g'
  ));
  v_base_username := BTRIM(REGEXP_REPLACE(v_base_username, '_+', '_', 'g'), '_');
  IF v_base_username IS NULL OR char_length(v_base_username) < 2 THEN
    v_base_username := 'creator_' || LOWER(LEFT(v_id_hex, 6));
  END IF;
  v_base_username := LEFT(v_base_username, 28);

  -- Avoid synthetic cartoon/bot URLs; leave NULL when no real avatar was provided
  v_raw_avatar := NULLIF(BTRIM(COALESCE(
    NEW.raw_user_meta_data->>'avatar_url',
    NEW.raw_user_meta_data->>'picture',
    ''
  )), '');

  WHILE v_attempt < 8 AND NOT v_inserted LOOP
    IF v_attempt = 0 THEN
      v_candidate_username := v_base_username;
    ELSIF v_attempt < 7 THEN
      v_candidate_username := LEFT(v_base_username, 22) || '_' ||
        LOWER(LEFT(REPLACE(gen_random_uuid()::text, '-', ''), 5));
    ELSE
      -- Deterministic UUID-backed guarantee on final attempt
      v_candidate_username := 'creator_' || LOWER(LEFT(v_id_hex, 12));
    END IF;

    v_candidate_metfa_id := 'MID-' || LEFT(v_id_hex, 4) || '-' ||
      UPPER(LEFT(REPLACE(gen_random_uuid()::text, '-', ''), 6));

    BEGIN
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
        v_candidate_metfa_id,
        v_raw_name,
        v_candidate_username,
        v_email,
        v_phone,
        v_raw_avatar,
        false
      )
      ON CONFLICT (id) DO NOTHING;

      v_inserted := true;
    EXCEPTION
      WHEN unique_violation THEN
        -- If profile for NEW.id already exists (created concurrently), preserve and exit cleanly
        IF EXISTS (SELECT 1 FROM public.profiles WHERE id = NEW.id) THEN
          v_inserted := true;
        ELSE
          v_attempt := v_attempt + 1;
        END IF;
    END;
  END LOOP;

  IF NOT v_inserted THEN
    RAISE EXCEPTION 'Unable to allocate unique profile identifiers for user %', NEW.id;
  END IF;

  RETURN NEW;
END;
$$;

ALTER FUNCTION public.handle_new_user() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_user();

-- ----------------------------------------------------------------------------
-- 4. Harden INSERT & UPDATE RLS Policies on public.profiles
-- ----------------------------------------------------------------------------
-- Note: Keep SELECT policy untouched in Migration 01 so existing PostgREST
-- embedded author joins continue working until Stage 2/3 (Migration 03).
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

-- Drop legacy/duplicate INSERT policies safely
DROP POLICY IF EXISTS "Users can insert their own profile" ON public.profiles;
DROP POLICY IF EXISTS "profiles_insert_own" ON public.profiles;
CREATE POLICY "profiles_insert_own"
  ON public.profiles
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() = id
    AND is_verified IS FALSE
  );

-- Drop legacy/duplicate UPDATE policies safely
DROP POLICY IF EXISTS "Users can update their own profile" ON public.profiles;
DROP POLICY IF EXISTS "profiles_update_own" ON public.profiles;
CREATE POLICY "profiles_update_own"
  ON public.profiles
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = id)
  WITH CHECK (auth.uid() = id);

-- Ensure anon and authenticated cannot DELETE profiles directly
REVOKE DELETE ON public.profiles FROM anon, authenticated;

COMMIT;
