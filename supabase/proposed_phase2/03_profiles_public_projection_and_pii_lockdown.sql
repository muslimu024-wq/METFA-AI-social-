-- ============================================================================
-- METFA SOCIAL — PHASE 2 PROPOSED MIGRATION 03 (REVIEW ONLY — DO NOT EXECUTE)
-- File: supabase/proposed_phase2/03_profiles_public_projection_and_pii_lockdown.sql
--
-- PURPOSE:
--   Eliminate unrestricted public exposure of email and phone columns on
--   public.profiles while preserving legitimate public profile visibility for
--   Feed, Reels, Comments, Follows, Search, and Messaging.
--
-- CRITICAL DEPLOYMENT DEPENDENCY (TWO-PART CUTOVER):
--   PART A (Safe immediately — zero breaking changes):
--     Creates the safe projection view `public.public_profiles` excluding
--     `email` and `phone`, and grants SELECT to `anon` and `authenticated`.
--
--   PART B (DO NOT EXECUTE UNTIL PHASE 3 APPLICATION CODE CUTOVER IS DEPLOYED):
--     Switches `public.profiles` SELECT RLS from USING (true) to owner-only
--     `USING (auth.uid() = id)`, revokes anon SELECT on `public.profiles`,
--     and restricts column-level SELECT on `public.profiles` to exclude email/phone
--     from non-owners.
--     If Part B is run BEFORE updating client queries in:
--       - services/authService.ts (.select('*') -> explicit columns)
--       - services/postService.ts, reelService.ts, engagementService.ts,
--         followService.ts, messagingService.ts (author/profile joins -> public_profiles)
--     then Feed/Reels author lookups and authService select('*') will fail or return NULL.
--
-- EXECUTION ROLE: postgres (privileged DBA / Supabase SQL Editor)
-- ============================================================================

-- ============================================================================
-- PART A — SAFE PREREQUISITE (Non-breaking: creates public_profiles projection)
-- ============================================================================
BEGIN;

DO $$
DECLARE
  v_has_privacy BOOLEAN;
  v_has_audience BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'profile_privacy'
  ) INTO v_has_privacy;

  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'profiles' AND column_name = 'default_post_audience'
  ) INTO v_has_audience;

  EXECUTE format(
    $v$
    CREATE OR REPLACE VIEW public.public_profiles AS
    SELECT
      p.id,
      p.metfa_id,
      p.display_name,
      p.username,
      p.avatar_url,
      p.bio,
      p.location,
      p.website,
      p.is_verified,
      %s AS profile_privacy,
      %s AS default_post_audience,
      p.stats,
      p.created_at,
      p.updated_at
    FROM public.profiles p
    $v$,
    CASE WHEN v_has_privacy THEN 'p.profile_privacy' ELSE '''public''::text' END,
    CASE WHEN v_has_audience THEN 'p.default_post_audience' ELSE '''public''::text' END
  );
END $$;

-- View runs with view owner (`postgres`) privileges (security_invoker = false by default)
-- so public/authenticated readers can project safe non-PII columns even after Part B
-- locks down direct SELECT on public.profiles to row owners. Safe because email and phone
-- are strictly excluded from the projection.
ALTER VIEW public.public_profiles OWNER TO postgres;

REVOKE ALL ON public.public_profiles FROM PUBLIC;
GRANT SELECT ON public.public_profiles TO anon, authenticated, service_role;

COMMIT;

-- ============================================================================
-- PART B — PII LOCKDOWN CUTOVER (GATE BEHIND PHASE 3 CLIENT CODE DEPLOYMENT)
-- ============================================================================
-- Uncomment and execute ONLY after Phase 3 client queries use `public_profiles`
-- for public author joins and `authService.ts` uses explicit non-star selects.
--
-- BEGIN;
--
-- -- 1. Restrict public.profiles SELECT strictly to the row owner (and privileged server/admin RPCs)
-- DROP POLICY IF EXISTS "Public profiles are viewable by everyone" ON public.profiles;
-- DROP POLICY IF EXISTS "profiles_select_all" ON public.profiles;
-- DROP POLICY IF EXISTS "profiles_select_public" ON public.profiles;
-- DROP POLICY IF EXISTS "profiles_select_own" ON public.profiles;
-- CREATE POLICY "profiles_select_own"
--   ON public.profiles
--   FOR SELECT
--   TO authenticated
--   USING (auth.uid() = id);
--
-- -- 2. Revoke direct table privileges from anon completely (anon reads via public_profiles only)
-- REVOKE ALL ON public.profiles FROM anon;
--
-- -- 3. Grant least-privilege table access to authenticated (row visibility gated by profiles_select_own)
-- -- Note: Owners obtain their authoritative email/phone from Supabase auth.users via getUser(),
-- -- or if owner SELECT on email/phone is retained under profiles_select_own (auth.uid() = id),
-- -- non-owners are blocked by RLS. Revoking SELECT on email/phone completely from authenticated
-- -- requires authService.ts not to use select('*') or upsert().select().
-- REVOKE SELECT ON public.profiles FROM authenticated;
-- GRANT SELECT (
--   id, metfa_id, display_name, username, avatar_url, bio, location, website,
--   is_verified, stats, created_at, updated_at
--   -- Add profile_privacy, default_post_audience here if 20261114 is applied
-- ) ON public.profiles TO authenticated;
--
-- COMMIT;
