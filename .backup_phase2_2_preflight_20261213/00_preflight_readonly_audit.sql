-- ============================================================================
-- METFA SOCIAL — PHASE 2 PREFLIGHT READ-ONLY AUDIT QUERIES (REVIEW ONLY)
-- File: supabase/proposed_phase2/00_preflight_readonly_audit.sql
-- Target Project: vrkyqbjlyjjdydxrjskh.supabase.co
--
-- PURPOSE:
--   Collect remaining Live Database metadata required BEFORE applying Phase 2
--   migrations. Strictly READ-ONLY; exposes aggregate counts and schema
--   definitions ONLY (no personal user data, emails, phones, or UUIDs).
--
-- EXECUTION ROLE: postgres (Supabase SQL Editor) — DO NOT MODIFY DATABASE STATE
-- ============================================================================

-- 1. Complete public.profiles column inventory (checks profile_privacy, stats, email, phone, etc.)
SELECT
  column_name,
  data_type,
  udt_name,
  is_nullable,
  column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name = 'profiles'
ORDER BY ordinal_position;

-- 2. Verification status aggregate distribution (must verify NULL count before SET NOT NULL)
SELECT
  is_verified,
  COUNT(*) AS profile_count
FROM public.profiles
GROUP BY is_verified
ORDER BY is_verified;

-- 3. Auth-to-Profile parity check (aggregate counts only; detects orphan auth.users without profiles)
SELECT
  COUNT(*) AS total_auth_users,
  COUNT(p.id) AS matched_profiles,
  COUNT(*) - COUNT(p.id) AS auth_users_without_profile
FROM auth.users u
LEFT JOIN public.profiles p ON p.id = u.id;

-- 4. Constraints and unique indexes on public.profiles (confirms UNIQUE on username, metfa_id, PK)
SELECT
  con.conname AS constraint_name,
  con.contype AS constraint_type,
  pg_get_constraintdef(con.oid) AS constraint_definition
FROM pg_constraint con
JOIN pg_class rel ON rel.oid = con.conrelid
JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
WHERE nsp.nspname = 'public'
  AND rel.relname = 'profiles'
ORDER BY con.contype, con.conname;

SELECT
  indexname,
  indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename = 'profiles'
ORDER BY indexname;

-- 5. Exact RLS policies & table/column GRANTs on public.profiles
SELECT
  policyname AS policy_name,
  cmd AS command,
  roles,
  qual AS using_expression,
  with_check AS with_check_expression
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename = 'profiles'
ORDER BY cmd, policyname;

SELECT
  grantee,
  privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND table_name = 'profiles'
ORDER BY grantee, privilege_type;

-- 6. Existing triggers on public.profiles and auth.users
SELECT
  n.nspname AS table_schema,
  c.relname AS table_name,
  t.tgname AS trigger_name,
  pg_get_triggerdef(t.oid) AS trigger_definition,
  p.proname AS function_name
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_proc p ON p.oid = t.tgfoid
WHERE NOT t.tgisinternal
  AND (
    (n.nspname = 'public' AND c.relname = 'profiles')
    OR (n.nspname = 'auth' AND c.relname = 'users')
  )
ORDER BY n.nspname, c.relname, t.tgname;

-- 7. Presence and schema of V2 governance & verification tables
SELECT
  table_name,
  column_name,
  data_type,
  is_nullable,
  column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN (
    'v2_user_roles',
    'v2_verification_requests',
    'v2_approval_items',
    'v2_audit_logs'
  )
ORDER BY table_name, ordinal_position;

-- 8. Exact constraints & RLS policies on V2 governance tables (especially v2_audit_logs category CHECK)
SELECT
  rel.relname AS table_name,
  con.conname AS constraint_name,
  con.contype AS constraint_type,
  pg_get_constraintdef(con.oid) AS constraint_definition
FROM pg_constraint con
JOIN pg_class rel ON rel.oid = con.conrelid
JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
WHERE nsp.nspname = 'public'
  AND rel.relname IN ('v2_user_roles', 'v2_verification_requests', 'v2_approval_items', 'v2_audit_logs')
ORDER BY rel.relname, con.conname;

SELECT
  tablename,
  policyname,
  cmd,
  roles,
  qual,
  with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN ('v2_user_roles', 'v2_verification_requests', 'v2_approval_items', 'v2_audit_logs')
ORDER BY tablename, policyname;

-- 9. Aggregate admin role counts (no personal data or UUIDs)
-- Note: returns zero rows if v2_user_roles does not exist; run only if step 7 confirms table exists.
-- SELECT role, COUNT(*) AS member_count FROM public.v2_user_roles GROUP BY role ORDER BY role;

-- 10. Check existing V2 helper functions & audit immutability trigger
SELECT
  p.proname AS function_name,
  p.prosecdef AS is_security_definer,
  pg_get_function_identity_arguments(p.oid) AS args,
  p.proconfig AS function_config
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'handle_new_user',
    'protect_profile_is_verified',
    'handle_updated_at',
    'handle_user_follows_count',
    'v2_has_role',
    'v2_is_admin_or_operator',
    'v2_prevent_ledger_mutation'
  )
ORDER BY p.proname;

-- 11. Migration tracking check (if supabase_migrations.schema_migrations exists)
SELECT EXISTS (
  SELECT 1
  FROM information_schema.tables
  WHERE table_schema = 'supabase_migrations'
    AND table_name = 'schema_migrations'
) AS has_schema_migrations_table;
