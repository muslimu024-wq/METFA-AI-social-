-- ============================================================================
-- METFA SOCIAL — PHASE 2.2 STAGE 0 PREFLIGHT READ-ONLY AUDIT (REVIEW ONLY)
-- File: supabase/proposed_phase2/00_preflight_readonly_audit.sql
-- Target Project: vrkyqbjlyjjdydxrjskh.supabase.co
--
-- PURPOSE:
--   Collect complete Live Database schema, privilege, RLS, trigger, and
--   non-PII aggregate evidence BEFORE seeking approval for Phase 2 migrations.
--
-- STRICT SAFETY GUARANTEES:
--   - Every statement is strictly SELECT / WITH ... SELECT read-only inspection.
--   - Zero INSERT, UPDATE, DELETE, ALTER, CREATE, DROP, GRANT, REVOKE, TRUNCATE,
--     DO, CALL, SET, PERFORM, or temporary tables.
--   - Safe conditional checks return explicit 'NOT FOUND' rows when optional
--     tables, columns, or functions do not exist (prevents script abort).
--   - Zero personal data exposed (no emails, phones, names, UUIDs, or tokens).
--
-- EXECUTION ROLE: postgres (Supabase SQL Editor) — READ-ONLY ONLY
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Complete public.profiles columns, data types, nullability, and defaults
-- ----------------------------------------------------------------------------
WITH target AS (
  SELECT to_regclass('public.profiles') IS NOT NULL AS exists_flag
)
SELECT
  'FOUND'::text AS table_status,
  c.ordinal_position,
  c.column_name,
  c.data_type,
  c.udt_name,
  c.is_nullable,
  c.column_default
FROM target t
JOIN information_schema.columns c
  ON c.table_schema = 'public'
 AND c.table_name = 'profiles'
WHERE t.exists_flag
UNION ALL
SELECT
  'NOT FOUND'::text AS table_status,
  NULL::integer,
  'public.profiles'::text,
  NULL::text,
  NULL::text,
  NULL::text,
  NULL::text
FROM target t
WHERE NOT t.exists_flag
ORDER BY ordinal_position NULLS LAST;

-- ----------------------------------------------------------------------------
-- 2A. All constraints and indexes on public.profiles
-- ----------------------------------------------------------------------------
WITH target AS (
  SELECT to_regclass('public.profiles') AS rel_oid
)
SELECT
  'FOUND'::text AS table_status,
  con.conname AS constraint_name,
  con.contype AS constraint_type,
  pg_get_constraintdef(con.oid) AS constraint_definition
FROM target t
JOIN pg_constraint con ON con.conrelid = t.rel_oid
WHERE t.rel_oid IS NOT NULL
UNION ALL
SELECT
  'NOT FOUND'::text,
  'public.profiles'::text,
  NULL::"char",
  NULL::text
FROM target t
WHERE t.rel_oid IS NULL
ORDER BY constraint_type NULLS LAST, constraint_name;

WITH target AS (
  SELECT to_regclass('public.profiles') IS NOT NULL AS exists_flag
)
SELECT
  'FOUND'::text AS table_status,
  idx.indexname,
  idx.indexdef
FROM target t
JOIN pg_indexes idx
  ON idx.schemaname = 'public'
 AND idx.tablename = 'profiles'
WHERE t.exists_flag
UNION ALL
SELECT
  'NOT FOUND'::text,
  'public.profiles'::text,
  NULL::text
FROM target t
WHERE NOT t.exists_flag
ORDER BY indexname;

-- ----------------------------------------------------------------------------
-- 2B. Explicit UNIQUE constraint/index coverage on id, username, metfa_id, email, phone
-- ----------------------------------------------------------------------------
WITH target AS (
  SELECT to_regclass('public.profiles') AS rel_oid
),
cols AS (
  SELECT unnest(ARRAY['id', 'username', 'metfa_id', 'email', 'phone']) AS column_name
),
uniq_idx AS (
  SELECT
    a.attname AS column_name,
    ic.relname::text AS index_name,
    i.indisprimary AS is_primary,
    i.indisunique AS is_unique
  FROM target t
  JOIN pg_index i ON i.indrelid = t.rel_oid
  JOIN pg_class ic ON ic.oid = i.indexrelid
  JOIN pg_attribute a ON a.attrelid = t.rel_oid AND a.attnum = ANY(i.indkey)
  WHERE t.rel_oid IS NOT NULL
    AND i.indisunique
    AND NOT a.attisdropped
)
SELECT
  CASE
    WHEN t.rel_oid IS NULL THEN 'TABLE NOT FOUND'
    WHEN pa.attname IS NULL THEN 'COLUMN NOT FOUND'
    ELSE 'FOUND'
  END AS column_status,
  c.column_name,
  COALESCE(BOOL_OR(u.is_primary), false) AS is_primary_key,
  COALESCE(BOOL_OR(u.is_unique), false) AS has_unique_constraint_or_index,
  COALESCE(STRING_AGG(DISTINCT u.index_name, ', ' ORDER BY u.index_name), 'NONE') AS unique_index_names
FROM target t
CROSS JOIN cols c
LEFT JOIN pg_attribute pa
  ON pa.attrelid = t.rel_oid
 AND pa.attname = c.column_name
 AND NOT pa.attisdropped
LEFT JOIN uniq_idx u
  ON u.column_name = c.column_name
GROUP BY t.rel_oid, pa.attname, c.column_name
ORDER BY c.column_name;

-- ----------------------------------------------------------------------------
-- 3. Counts of public.profiles.is_verified: TRUE, FALSE, and NULL
-- ----------------------------------------------------------------------------
WITH readiness AS (
  SELECT
    to_regclass('public.profiles') IS NOT NULL AS has_table,
    EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'profiles'
        AND column_name = 'is_verified'
    ) AS has_column
),
raw_xml AS (
  SELECT
    r.has_table,
    r.has_column,
    CASE
      WHEN r.has_table AND r.has_column THEN
        query_to_xml($q$
          SELECT
            COUNT(*) FILTER (WHERE is_verified IS TRUE)::bigint AS verified_true_count,
            COUNT(*) FILTER (WHERE is_verified IS FALSE)::bigint AS verified_false_count,
            COUNT(*) FILTER (WHERE is_verified IS NULL)::bigint AS verified_null_count,
            COUNT(*)::bigint AS total_profiles
          FROM public.profiles
        $q$, false, false, '')
      ELSE NULL::xml
    END AS doc
  FROM readiness r
)
SELECT
  'FOUND'::text AS status,
  x.verified_true_count,
  x.verified_false_count,
  x.verified_null_count,
  x.total_profiles
FROM raw_xml rx
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING rx.doc
  COLUMNS
    verified_true_count BIGINT PATH 'verified_true_count',
    verified_false_count BIGINT PATH 'verified_false_count',
    verified_null_count BIGINT PATH 'verified_null_count',
    total_profiles BIGINT PATH 'total_profiles'
) AS x
WHERE rx.has_table AND rx.has_column
UNION ALL
SELECT
  CASE
    WHEN NOT r.has_table THEN 'NOT FOUND: public.profiles'
    ELSE 'NOT FOUND: public.profiles.is_verified'
  END AS status,
  NULL::bigint,
  NULL::bigint,
  NULL::bigint,
  NULL::bigint
FROM readiness r
WHERE NOT (r.has_table AND r.has_column);

-- ----------------------------------------------------------------------------
-- 4. auth.users rows without matching public.profiles rows (aggregate counts only)
-- ----------------------------------------------------------------------------
WITH readiness AS (
  SELECT
    to_regclass('auth.users') IS NOT NULL AS has_auth_users,
    to_regclass('public.profiles') IS NOT NULL AS has_profiles
),
raw_xml AS (
  SELECT
    r.has_auth_users,
    r.has_profiles,
    CASE
      WHEN r.has_auth_users AND r.has_profiles THEN
        query_to_xml($q$
          SELECT
            (SELECT COUNT(*)::bigint FROM auth.users) AS total_auth_users,
            (SELECT COUNT(*)::bigint FROM public.profiles) AS total_profiles,
            COUNT(*)::bigint AS matched_profiles,
            (
              SELECT COUNT(*)::bigint
              FROM auth.users u
              LEFT JOIN public.profiles p ON p.id = u.id
              WHERE p.id IS NULL
            ) AS auth_users_without_profile,
            (
              SELECT COUNT(*)::bigint
              FROM public.profiles p
              LEFT JOIN auth.users u ON u.id = p.id
              WHERE u.id IS NULL
            ) AS profiles_without_auth_user
          FROM auth.users u
          JOIN public.profiles p ON p.id = u.id
        $q$, false, false, '')
      ELSE NULL::xml
    END AS doc
  FROM readiness r
)
SELECT
  'FOUND'::text AS status,
  x.total_auth_users,
  x.total_profiles,
  x.matched_profiles,
  x.auth_users_without_profile,
  x.profiles_without_auth_user
FROM raw_xml rx
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING rx.doc
  COLUMNS
    total_auth_users BIGINT PATH 'total_auth_users',
    total_profiles BIGINT PATH 'total_profiles',
    matched_profiles BIGINT PATH 'matched_profiles',
    auth_users_without_profile BIGINT PATH 'auth_users_without_profile',
    profiles_without_auth_user BIGINT PATH 'profiles_without_auth_user'
) AS x
WHERE rx.has_auth_users AND rx.has_profiles
UNION ALL
SELECT
  CASE
    WHEN NOT r.has_auth_users AND NOT r.has_profiles THEN 'NOT FOUND: auth.users and public.profiles'
    WHEN NOT r.has_auth_users THEN 'NOT FOUND: auth.users'
    ELSE 'NOT FOUND: public.profiles'
  END AS status,
  NULL::bigint,
  NULL::bigint,
  NULL::bigint,
  NULL::bigint,
  NULL::bigint
FROM readiness r
WHERE NOT (r.has_auth_users AND r.has_profiles);

-- ----------------------------------------------------------------------------
-- 5. Existing triggers on auth.users, public.profiles, and profile-related tables
-- ----------------------------------------------------------------------------
WITH watched_tables(schema_name, table_name) AS (
  VALUES
    ('auth', 'users'),
    ('public', 'profiles'),
    ('public', 'user_follows'),
    ('public', 'follow_requests'),
    ('public', 'v2_verification_requests'),
    ('public', 'v2_audit_logs'),
    ('public', 'posts'),
    ('public', 'post_comments'),
    ('public', 'conversation_members')
),
resolved AS (
  SELECT
    wt.schema_name,
    wt.table_name,
    to_regclass(format('%I.%I', wt.schema_name, wt.table_name)) AS rel_oid
  FROM watched_tables wt
)
SELECT
  CASE
    WHEN r.rel_oid IS NULL THEN 'TABLE NOT FOUND'
    WHEN t.oid IS NULL THEN 'NO TRIGGERS'
    ELSE 'FOUND'
  END AS trigger_status,
  r.schema_name AS table_schema,
  r.table_name,
  t.tgname AS trigger_name,
  t.tgenabled AS trigger_enabled_mode,
  pg_get_triggerdef(t.oid) AS trigger_definition,
  p.proname AS function_name,
  p.prosecdef AS function_is_security_definer,
  p.proconfig AS function_config
FROM resolved r
LEFT JOIN pg_trigger t
  ON t.tgrelid = r.rel_oid
 AND NOT t.tgisinternal
LEFT JOIN pg_proc p
  ON p.oid = t.tgfoid
ORDER BY r.schema_name, r.table_name, t.tgname NULLS FIRST;

-- ----------------------------------------------------------------------------
-- 6A. RLS enabled/forced status on public.profiles
-- ----------------------------------------------------------------------------
WITH target AS (
  SELECT to_regclass('public.profiles') AS rel_oid
)
SELECT
  'FOUND'::text AS table_status,
  c.relrowsecurity AS rls_enabled,
  c.relforcerowsecurity AS rls_forced
FROM target t
JOIN pg_class c ON c.oid = t.rel_oid
WHERE t.rel_oid IS NOT NULL
UNION ALL
SELECT
  'NOT FOUND: public.profiles'::text,
  NULL::boolean,
  NULL::boolean
FROM target t
WHERE t.rel_oid IS NULL;

-- ----------------------------------------------------------------------------
-- 6B. Exact RLS policies on public.profiles
-- ----------------------------------------------------------------------------
WITH target AS (
  SELECT to_regclass('public.profiles') IS NOT NULL AS exists_flag
),
pols AS (
  SELECT
    p.policyname,
    p.permissive,
    p.roles,
    p.cmd,
    p.qual AS using_expression,
    p.with_check AS with_check_expression
  FROM pg_policies p
  WHERE p.schemaname = 'public'
    AND p.tablename = 'profiles'
)
SELECT
  'FOUND'::text AS status,
  p.policyname,
  p.permissive,
  p.roles,
  p.cmd,
  p.using_expression,
  p.with_check_expression
FROM target t
JOIN pols p ON true
WHERE t.exists_flag
UNION ALL
SELECT
  CASE
    WHEN NOT t.exists_flag THEN 'NOT FOUND: public.profiles'
    ELSE 'NO POLICIES FOUND'
  END AS status,
  NULL::name,
  NULL::text,
  NULL::name[],
  NULL::text,
  NULL::text,
  NULL::text
FROM target t
WHERE NOT t.exists_flag
   OR NOT EXISTS (SELECT 1 FROM pols)
ORDER BY cmd NULLS LAST, policyname NULLS LAST;

-- ----------------------------------------------------------------------------
-- 7A. Table-level privileges on public.profiles (effective & raw catalog ACLs)
-- ----------------------------------------------------------------------------
WITH target AS (
  SELECT to_regclass('public.profiles') AS rel_oid
),
target_roles(role_name) AS (
  VALUES ('anon'), ('authenticated'), ('service_role'), ('postgres')
)
SELECT
  CASE
    WHEN t.rel_oid IS NULL THEN 'TABLE NOT FOUND'
    WHEN r.rolname IS NULL THEN 'ROLE NOT FOUND'
    ELSE 'FOUND'
  END AS check_status,
  tr.role_name,
  CASE WHEN t.rel_oid IS NOT NULL AND r.rolname IS NOT NULL
    THEN has_table_privilege(tr.role_name, t.rel_oid, 'SELECT') ELSE NULL::boolean END AS can_select,
  CASE WHEN t.rel_oid IS NOT NULL AND r.rolname IS NOT NULL
    THEN has_table_privilege(tr.role_name, t.rel_oid, 'INSERT') ELSE NULL::boolean END AS can_insert,
  CASE WHEN t.rel_oid IS NOT NULL AND r.rolname IS NOT NULL
    THEN has_table_privilege(tr.role_name, t.rel_oid, 'UPDATE') ELSE NULL::boolean END AS can_update,
  CASE WHEN t.rel_oid IS NOT NULL AND r.rolname IS NOT NULL
    THEN has_table_privilege(tr.role_name, t.rel_oid, 'DELETE') ELSE NULL::boolean END AS can_delete
FROM target t
CROSS JOIN target_roles tr
LEFT JOIN pg_roles r ON r.rolname = tr.role_name
ORDER BY tr.role_name;

WITH target AS (
  SELECT to_regclass('public.profiles') AS rel_oid
)
SELECT
  'FOUND'::text AS table_status,
  COALESCE(gr.rolname, 'PUBLIC') AS grantee,
  a.privilege_type,
  a.is_grantable
FROM target t
JOIN pg_class c ON c.oid = t.rel_oid
CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) AS a
LEFT JOIN pg_roles gr ON gr.oid = a.grantee
WHERE t.rel_oid IS NOT NULL
ORDER BY grantee, a.privilege_type;

-- ----------------------------------------------------------------------------
-- 7B. Column-level privileges on key public.profiles columns
-- ----------------------------------------------------------------------------
WITH target AS (
  SELECT to_regclass('public.profiles') AS rel_oid
),
target_roles(role_name) AS (
  VALUES ('anon'), ('authenticated'), ('service_role'), ('postgres')
),
target_cols(col_name) AS (
  VALUES
    ('id'), ('metfa_id'), ('display_name'), ('username'),
    ('email'), ('phone'), ('avatar_url'), ('is_verified'),
    ('stats'), ('profile_privacy'), ('default_post_audience')
)
SELECT
  CASE
    WHEN t.rel_oid IS NULL THEN 'TABLE NOT FOUND'
    WHEN r.rolname IS NULL THEN 'ROLE NOT FOUND'
    WHEN pa.attname IS NULL THEN 'COLUMN NOT FOUND'
    ELSE 'FOUND'
  END AS check_status,
  tr.role_name,
  tc.col_name AS column_name,
  CASE WHEN t.rel_oid IS NOT NULL AND r.rolname IS NOT NULL AND pa.attname IS NOT NULL
    THEN has_column_privilege(tr.role_name, t.rel_oid, tc.col_name, 'SELECT') ELSE NULL::boolean END AS can_select_col,
  CASE WHEN t.rel_oid IS NOT NULL AND r.rolname IS NOT NULL AND pa.attname IS NOT NULL
    THEN has_column_privilege(tr.role_name, t.rel_oid, tc.col_name, 'INSERT') ELSE NULL::boolean END AS can_insert_col,
  CASE WHEN t.rel_oid IS NOT NULL AND r.rolname IS NOT NULL AND pa.attname IS NOT NULL
    THEN has_column_privilege(tr.role_name, t.rel_oid, tc.col_name, 'UPDATE') ELSE NULL::boolean END AS can_update_col
FROM target t
CROSS JOIN target_roles tr
CROSS JOIN target_cols tc
LEFT JOIN pg_roles r ON r.rolname = tr.role_name
LEFT JOIN pg_attribute pa
  ON pa.attrelid = t.rel_oid
 AND pa.attname = tc.col_name
 AND NOT pa.attisdropped
ORDER BY tc.col_name, tr.role_name;

-- ----------------------------------------------------------------------------
-- 7C. Explicit information_schema table & column grant rows on public.profiles
-- ----------------------------------------------------------------------------
SELECT
  'TABLE_GRANT'::text AS grant_scope,
  grantee,
  NULL::text AS column_name,
  privilege_type,
  is_grantable
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND table_name = 'profiles'
  AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role', 'postgres')
UNION ALL
SELECT
  'COLUMN_GRANT'::text AS grant_scope,
  grantee,
  column_name,
  privilege_type,
  is_grantable
FROM information_schema.column_privileges
WHERE table_schema = 'public'
  AND table_name = 'profiles'
  AND grantee IN ('PUBLIC', 'anon', 'authenticated', 'service_role', 'postgres')
ORDER BY grant_scope, grantee, column_name NULLS FIRST, privilege_type;

-- ----------------------------------------------------------------------------
-- 8A. Presence and RLS state of V2 governance tables
-- ----------------------------------------------------------------------------
WITH v2_tables(table_name) AS (
  VALUES
    ('v2_user_roles'),
    ('v2_verification_requests'),
    ('v2_audit_logs')
)
SELECT
  vt.table_name,
  CASE WHEN c.oid IS NOT NULL THEN 'FOUND' ELSE 'NOT FOUND' END AS table_status,
  c.relrowsecurity AS rls_enabled,
  c.relforcerowsecurity AS rls_forced
FROM v2_tables vt
LEFT JOIN pg_class c
  ON c.oid = to_regclass(format('public.%I', vt.table_name))
ORDER BY vt.table_name;

-- ----------------------------------------------------------------------------
-- 8B. Columns of v2_user_roles, v2_verification_requests, v2_audit_logs
-- ----------------------------------------------------------------------------
WITH v2_tables(table_name) AS (
  VALUES
    ('v2_user_roles'),
    ('v2_verification_requests'),
    ('v2_audit_logs')
)
SELECT
  vt.table_name,
  CASE WHEN to_regclass(format('public.%I', vt.table_name)) IS NOT NULL
    THEN 'FOUND' ELSE 'NOT FOUND' END AS table_status,
  c.ordinal_position,
  c.column_name,
  c.data_type,
  c.udt_name,
  c.is_nullable,
  c.column_default
FROM v2_tables vt
LEFT JOIN information_schema.columns c
  ON c.table_schema = 'public'
 AND c.table_name = vt.table_name
ORDER BY vt.table_name, c.ordinal_position NULLS LAST;

-- ----------------------------------------------------------------------------
-- 8C. Constraints and indexes on v2_user_roles, v2_verification_requests, v2_audit_logs
-- ----------------------------------------------------------------------------
WITH v2_tables(table_name) AS (
  VALUES
    ('v2_user_roles'),
    ('v2_verification_requests'),
    ('v2_audit_logs')
)
SELECT
  vt.table_name,
  CASE
    WHEN to_regclass(format('public.%I', vt.table_name)) IS NULL THEN 'TABLE NOT FOUND'
    WHEN con.oid IS NULL THEN 'NO CONSTRAINTS'
    ELSE 'FOUND'
  END AS constraint_status,
  con.conname AS constraint_name,
  con.contype AS constraint_type,
  pg_get_constraintdef(con.oid) AS constraint_definition
FROM v2_tables vt
LEFT JOIN pg_constraint con
  ON con.conrelid = to_regclass(format('public.%I', vt.table_name))
ORDER BY vt.table_name, con.contype NULLS LAST, con.conname;

WITH v2_tables(table_name) AS (
  VALUES
    ('v2_user_roles'),
    ('v2_verification_requests'),
    ('v2_audit_logs')
)
SELECT
  vt.table_name,
  CASE
    WHEN to_regclass(format('public.%I', vt.table_name)) IS NULL THEN 'TABLE NOT FOUND'
    WHEN idx.indexname IS NULL THEN 'NO INDEXES'
    ELSE 'FOUND'
  END AS index_status,
  idx.indexname,
  idx.indexdef
FROM v2_tables vt
LEFT JOIN pg_indexes idx
  ON idx.schemaname = 'public'
 AND idx.tablename = vt.table_name
ORDER BY vt.table_name, idx.indexname;

-- ----------------------------------------------------------------------------
-- 8D. RLS policies on v2_user_roles, v2_verification_requests, v2_audit_logs
-- ----------------------------------------------------------------------------
WITH v2_tables(table_name) AS (
  VALUES
    ('v2_user_roles'),
    ('v2_verification_requests'),
    ('v2_audit_logs')
)
SELECT
  vt.table_name,
  CASE
    WHEN to_regclass(format('public.%I', vt.table_name)) IS NULL THEN 'TABLE NOT FOUND'
    WHEN p.policyname IS NULL THEN 'NO POLICIES FOUND'
    ELSE 'FOUND'
  END AS policy_status,
  p.policyname,
  p.permissive,
  p.roles,
  p.cmd,
  p.qual,
  p.with_check
FROM v2_tables vt
LEFT JOIN pg_policies p
  ON p.schemaname = 'public'
 AND p.tablename = vt.table_name
ORDER BY vt.table_name, p.cmd NULLS LAST, p.policyname;

-- ----------------------------------------------------------------------------
-- 8E. Table-level privileges on v2_user_roles, v2_verification_requests, v2_audit_logs
-- ----------------------------------------------------------------------------
WITH v2_tables(table_name) AS (
  VALUES
    ('v2_user_roles'),
    ('v2_verification_requests'),
    ('v2_audit_logs')
),
target_roles(role_name) AS (
  VALUES ('anon'), ('authenticated'), ('service_role'), ('postgres')
)
SELECT
  vt.table_name,
  tr.role_name,
  CASE
    WHEN to_regclass(format('public.%I', vt.table_name)) IS NULL THEN 'TABLE NOT FOUND'
    WHEN r.rolname IS NULL THEN 'ROLE NOT FOUND'
    ELSE 'FOUND'
  END AS check_status,
  CASE WHEN to_regclass(format('public.%I', vt.table_name)) IS NOT NULL AND r.rolname IS NOT NULL
    THEN has_table_privilege(tr.role_name, format('public.%I', vt.table_name), 'SELECT') ELSE NULL::boolean END AS can_select,
  CASE WHEN to_regclass(format('public.%I', vt.table_name)) IS NOT NULL AND r.rolname IS NOT NULL
    THEN has_table_privilege(tr.role_name, format('public.%I', vt.table_name), 'INSERT') ELSE NULL::boolean END AS can_insert,
  CASE WHEN to_regclass(format('public.%I', vt.table_name)) IS NOT NULL AND r.rolname IS NOT NULL
    THEN has_table_privilege(tr.role_name, format('public.%I', vt.table_name), 'UPDATE') ELSE NULL::boolean END AS can_update,
  CASE WHEN to_regclass(format('public.%I', vt.table_name)) IS NOT NULL AND r.rolname IS NOT NULL
    THEN has_table_privilege(tr.role_name, format('public.%I', vt.table_name), 'DELETE') ELSE NULL::boolean END AS can_delete
FROM v2_tables vt
CROSS JOIN target_roles tr
LEFT JOIN pg_roles r ON r.rolname = tr.role_name
ORDER BY vt.table_name, tr.role_name;

-- ----------------------------------------------------------------------------
-- 9. Aggregate counts of SUPER_ADMIN, ADMIN, OPERATOR, REVIEWER (zero PII)
-- ----------------------------------------------------------------------------
WITH readiness AS (
  SELECT
    to_regclass('public.v2_user_roles') IS NOT NULL AS has_table,
    EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'v2_user_roles'
        AND column_name = 'role'
    ) AS has_role_col
),
target_roles(role_name) AS (
  VALUES ('SUPER_ADMIN'), ('ADMIN'), ('OPERATOR'), ('REVIEWER')
),
raw_xml AS (
  SELECT
    r.has_table,
    r.has_role_col,
    CASE
      WHEN r.has_table AND r.has_role_col THEN
        query_to_xml($q$
          SELECT role, COUNT(*)::bigint AS member_count
          FROM public.v2_user_roles
          WHERE role IN ('SUPER_ADMIN', 'ADMIN', 'OPERATOR', 'REVIEWER')
          GROUP BY role
          ORDER BY role
        $q$, false, false, '')
      ELSE NULL::xml
    END AS doc
  FROM readiness r
),
role_counts AS (
  SELECT x.role, x.member_count
  FROM raw_xml rx
  CROSS JOIN LATERAL xmltable(
    '/table/row'
    PASSING rx.doc
    COLUMNS
      role TEXT PATH 'role',
      member_count BIGINT PATH 'member_count'
  ) AS x
  WHERE rx.has_table AND rx.has_role_col
)
SELECT
  'FOUND'::text AS table_status,
  tr.role_name,
  COALESCE(rc.member_count, 0)::bigint AS member_count
FROM readiness r
CROSS JOIN target_roles tr
LEFT JOIN role_counts rc ON rc.role = tr.role_name
WHERE r.has_table AND r.has_role_col
UNION ALL
SELECT
  CASE
    WHEN NOT r.has_table THEN 'NOT FOUND: public.v2_user_roles'
    ELSE 'NOT FOUND: public.v2_user_roles.role'
  END AS table_status,
  NULL::text,
  NULL::bigint
FROM readiness r
WHERE NOT (r.has_table AND r.has_role_col)
ORDER BY role_name NULLS LAST;

-- ----------------------------------------------------------------------------
-- 10A. Duplicate active verification requests per user_id (aggregate counts only)
-- ----------------------------------------------------------------------------
WITH readiness AS (
  SELECT
    to_regclass('public.v2_verification_requests') IS NOT NULL AS has_table,
    (
      SELECT COUNT(*) = 2
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'v2_verification_requests'
        AND column_name IN ('user_id', 'status')
    ) AS has_cols
),
raw_xml AS (
  SELECT
    r.has_table,
    r.has_cols,
    CASE
      WHEN r.has_table AND r.has_cols THEN
        query_to_xml($q$
          WITH active_by_user AS (
            SELECT user_id, COUNT(*)::bigint AS active_cnt
            FROM public.v2_verification_requests
            WHERE status IN ('SUBMITTED', 'UNDER_REVIEW', 'ADDITIONAL_INFO_REQUIRED', 'APPEAL_REQUESTED')
            GROUP BY user_id
          )
          SELECT
            (SELECT COUNT(*)::bigint FROM public.v2_verification_requests) AS total_requests,
            COALESCE((SELECT SUM(active_cnt)::bigint FROM active_by_user), 0)::bigint AS total_active_requests,
            COUNT(*) FILTER (WHERE active_cnt > 1)::bigint AS users_with_duplicate_active_requests,
            COALESCE(SUM(active_cnt - 1) FILTER (WHERE active_cnt > 1), 0)::bigint AS excess_duplicate_active_rows,
            COALESCE(MAX(active_cnt), 0)::bigint AS max_active_requests_per_user
          FROM active_by_user
        $q$, false, false, '')
      ELSE NULL::xml
    END AS doc
  FROM readiness r
)
SELECT
  'FOUND'::text AS table_status,
  x.total_requests,
  x.total_active_requests,
  x.users_with_duplicate_active_requests,
  x.excess_duplicate_active_rows,
  x.max_active_requests_per_user
FROM raw_xml rx
CROSS JOIN LATERAL xmltable(
  '/table/row'
  PASSING rx.doc
  COLUMNS
    total_requests BIGINT PATH 'total_requests',
    total_active_requests BIGINT PATH 'total_active_requests',
    users_with_duplicate_active_requests BIGINT PATH 'users_with_duplicate_active_requests',
    excess_duplicate_active_rows BIGINT PATH 'excess_duplicate_active_rows',
    max_active_requests_per_user BIGINT PATH 'max_active_requests_per_user'
) AS x
WHERE rx.has_table AND rx.has_cols
UNION ALL
SELECT
  CASE
    WHEN NOT r.has_table THEN 'NOT FOUND: public.v2_verification_requests'
    ELSE 'NOT FOUND: user_id/status on public.v2_verification_requests'
  END AS table_status,
  NULL::bigint,
  NULL::bigint,
  NULL::bigint,
  NULL::bigint,
  NULL::bigint
FROM readiness r
WHERE NOT (r.has_table AND r.has_cols);

-- ----------------------------------------------------------------------------
-- 10B. Aggregate status distribution on public.v2_verification_requests
-- ----------------------------------------------------------------------------
WITH readiness AS (
  SELECT
    to_regclass('public.v2_verification_requests') IS NOT NULL AS has_table,
    EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'v2_verification_requests'
        AND column_name = 'status'
    ) AS has_col
),
raw_xml AS (
  SELECT
    r.has_table,
    r.has_col,
    CASE
      WHEN r.has_table AND r.has_col THEN
        query_to_xml($q$
          SELECT status, COUNT(*)::bigint AS request_count
          FROM public.v2_verification_requests
          GROUP BY status
          ORDER BY status
        $q$, false, false, '')
      ELSE NULL::xml
    END AS doc
  FROM readiness r
),
rows_out AS (
  SELECT x.status, x.request_count
  FROM raw_xml rx
  CROSS JOIN LATERAL xmltable(
    '/table/row'
    PASSING rx.doc
    COLUMNS
      status TEXT PATH 'status',
      request_count BIGINT PATH 'request_count'
  ) AS x
  WHERE rx.has_table AND rx.has_col
)
SELECT 'FOUND'::text AS table_status, ro.status, ro.request_count
FROM rows_out ro
UNION ALL
SELECT
  CASE
    WHEN NOT r.has_table THEN 'NOT FOUND: public.v2_verification_requests'
    WHEN NOT r.has_col THEN 'NOT FOUND: public.v2_verification_requests.status'
    ELSE 'FOUND (0 ROWS)'
  END AS table_status,
  NULL::text,
  0::bigint
FROM readiness r
WHERE NOT (r.has_table AND r.has_col)
   OR NOT EXISTS (SELECT 1 FROM rows_out)
ORDER BY status NULLS LAST;

-- ----------------------------------------------------------------------------
-- 11. Distinct public.v2_audit_logs.category values (zero PII)
-- ----------------------------------------------------------------------------
WITH readiness AS (
  SELECT
    to_regclass('public.v2_audit_logs') IS NOT NULL AS has_table,
    EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'v2_audit_logs'
        AND column_name = 'category'
    ) AS has_col
),
raw_xml AS (
  SELECT
    r.has_table,
    r.has_col,
    CASE
      WHEN r.has_table AND r.has_col THEN
        query_to_xml($q$
          SELECT category, COUNT(*)::bigint AS row_count
          FROM public.v2_audit_logs
          GROUP BY category
          ORDER BY category
        $q$, false, false, '')
      ELSE NULL::xml
    END AS doc
  FROM readiness r
),
cats AS (
  SELECT x.category, x.row_count
  FROM raw_xml rx
  CROSS JOIN LATERAL xmltable(
    '/table/row'
    PASSING rx.doc
    COLUMNS
      category TEXT PATH 'category',
      row_count BIGINT PATH 'row_count'
  ) AS x
  WHERE rx.has_table AND rx.has_col
)
SELECT
  'FOUND'::text AS table_status,
  c.category,
  c.row_count,
  (c.category IN (
    'FINANCIAL_SETTLEMENT', 'PAYOUT_APPROVAL', 'REWARD_POLICY_CHANGE',
    'VERIFICATION_GRANTED', 'VERIFICATION_REVOKED', 'VERIFICATION_REJECTED',
    'RISK_RULE_MODIFIED', 'ADMIN_ACCESS_CHANGED', 'SIGNAL_DISMISSAL', 'SYSTEM_MAINTENANCE'
  )) AS allowed_by_proposed_check
FROM cats c
UNION ALL
SELECT
  CASE
    WHEN NOT r.has_table THEN 'NOT FOUND: public.v2_audit_logs'
    WHEN NOT r.has_col THEN 'NOT FOUND: public.v2_audit_logs.category'
    ELSE 'FOUND (0 ROWS)'
  END AS table_status,
  NULL::text,
  0::bigint,
  NULL::boolean
FROM readiness r
WHERE NOT (r.has_table AND r.has_col)
   OR NOT EXISTS (SELECT 1 FROM cats)
ORDER BY category NULLS LAST;

-- ----------------------------------------------------------------------------
-- 12. Existing migration version rows from supabase_migrations.schema_migrations
-- ----------------------------------------------------------------------------
WITH readiness AS (
  SELECT
    to_regclass('supabase_migrations.schema_migrations') IS NOT NULL AS has_table,
    EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'supabase_migrations'
        AND table_name = 'schema_migrations'
        AND column_name = 'version'
    ) AS has_version_col,
    EXISTS (
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = 'supabase_migrations'
        AND table_name = 'schema_migrations'
        AND column_name = 'name'
    ) AS has_name_col
),
raw_xml AS (
  SELECT
    r.has_table,
    r.has_version_col,
    CASE
      WHEN r.has_table AND r.has_version_col AND r.has_name_col THEN
        query_to_xml($q$
          SELECT version::text AS version, name::text AS name
          FROM supabase_migrations.schema_migrations
          ORDER BY version
        $q$, false, false, '')
      WHEN r.has_table AND r.has_version_col THEN
        query_to_xml($q$
          SELECT version::text AS version, NULL::text AS name
          FROM supabase_migrations.schema_migrations
          ORDER BY version
        $q$, false, false, '')
      ELSE NULL::xml
    END AS doc
  FROM readiness r
),
migs AS (
  SELECT x.version, x.name
  FROM raw_xml rx
  CROSS JOIN LATERAL xmltable(
    '/table/row'
    PASSING rx.doc
    COLUMNS
      version TEXT PATH 'version',
      name TEXT PATH 'name'
  ) AS x
  WHERE rx.has_table AND rx.has_version_col
)
SELECT
  'FOUND'::text AS table_status,
  m.version,
  m.name
FROM migs m
UNION ALL
SELECT
  CASE
    WHEN NOT r.has_table THEN 'NOT FOUND: supabase_migrations.schema_migrations'
    WHEN NOT r.has_version_col THEN 'NOT FOUND: version column on supabase_migrations.schema_migrations'
    ELSE 'FOUND (0 ROWS)'
  END AS table_status,
  NULL::text,
  NULL::text
FROM readiness r
WHERE NOT (r.has_table AND r.has_version_col)
   OR NOT EXISTS (SELECT 1 FROM migs)
ORDER BY version NULLS LAST;

-- ----------------------------------------------------------------------------
-- 13A. Availability of auth.role(), auth.uid(), auth.jwt() and DB context
-- ----------------------------------------------------------------------------
WITH target_fns(fn_name) AS (
  VALUES ('role'), ('uid'), ('jwt')
)
SELECT
  CASE WHEN p.oid IS NOT NULL THEN 'FOUND' ELSE 'NOT FOUND' END AS function_status,
  'auth'::text AS function_schema,
  tf.fn_name AS function_name,
  pg_get_function_identity_arguments(p.oid) AS identity_args,
  p.prosecdef AS is_security_definer,
  p.provolatile AS volatility,
  p.proconfig AS function_config
FROM target_fns tf
LEFT JOIN pg_namespace n ON n.nspname = 'auth'
LEFT JOIN pg_proc p ON p.pronamespace = n.oid AND p.proname = tf.fn_name
ORDER BY tf.fn_name;

-- ----------------------------------------------------------------------------
-- 13B. Safe evaluation of JWT claim GUCs & auth.role() availability (no raw claims)
-- ----------------------------------------------------------------------------
WITH readiness AS (
  SELECT
    EXISTS (
      SELECT 1
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'auth'
        AND p.proname = 'role'
        AND pg_get_function_identity_arguments(p.oid) = ''
    ) AS has_auth_role_fn
),
raw_xml AS (
  SELECT
    r.has_auth_role_fn,
    CASE
      WHEN r.has_auth_role_fn THEN
        query_to_xml($q$
          SELECT COALESCE(auth.role(), '<NULL>')::text AS auth_role_result
        $q$, false, false, '')
      ELSE NULL::xml
    END AS doc
  FROM readiness r
),
auth_eval AS (
  SELECT x.auth_role_result
  FROM raw_xml rx
  CROSS JOIN LATERAL xmltable(
    '/table/row'
    PASSING rx.doc
    COLUMNS auth_role_result TEXT PATH 'auth_role_result'
  ) AS x
  WHERE rx.has_auth_role_fn
)
SELECT
  current_user::text AS current_sql_user,
  session_user::text AS session_sql_user,
  version() AS postgres_version,
  r.has_auth_role_fn,
  CASE
    WHEN r.has_auth_role_fn THEN (SELECT auth_role_result FROM auth_eval LIMIT 1)
    ELSE 'NOT FOUND: auth.role()'
  END AS auth_role_eval_in_sql_editor,
  (current_setting('request.jwt.claim.role', true) IS NOT NULL) AS has_jwt_claim_role_guc,
  current_setting('request.jwt.claim.role', true) AS jwt_claim_role_guc_val,
  (current_setting('request.jwt.claims', true) IS NOT NULL) AS has_jwt_claims_guc,
  (current_setting('metfa.verification_mutation_authorized', true) IS NOT NULL) AS has_metfa_guc
FROM readiness r;

-- ----------------------------------------------------------------------------
-- 14A. Presence of profile_privacy and default_post_audience on public.profiles
-- ----------------------------------------------------------------------------
WITH target_cols(col_name) AS (
  VALUES ('profile_privacy'), ('default_post_audience')
)
SELECT
  tc.col_name AS column_name,
  CASE
    WHEN to_regclass('public.profiles') IS NULL THEN 'TABLE NOT FOUND: public.profiles'
    WHEN c.column_name IS NULL THEN 'NOT FOUND'
    ELSE 'FOUND'
  END AS column_status,
  c.data_type,
  c.is_nullable,
  c.column_default
FROM target_cols tc
LEFT JOIN information_schema.columns c
  ON c.table_schema = 'public'
 AND c.table_name = 'profiles'
 AND c.column_name = tc.col_name
ORDER BY tc.col_name;

-- ----------------------------------------------------------------------------
-- 14B. Presence of public.public_profiles view
-- ----------------------------------------------------------------------------
SELECT
  'public.public_profiles'::text AS view_name,
  CASE WHEN v.viewname IS NOT NULL THEN 'FOUND' ELSE 'NOT FOUND' END AS view_status,
  v.viewowner
FROM (SELECT 1) AS dummy
LEFT JOIN pg_views v
  ON v.schemaname = 'public'
 AND v.viewname = 'public_profiles';

-- ----------------------------------------------------------------------------
-- 14C. Existing public functions relevant to profile, verification, and V2 RBAC
-- ----------------------------------------------------------------------------
WITH target_fns(fn_name) AS (
  VALUES
    ('handle_new_user'),
    ('protect_profile_is_verified'),
    ('handle_updated_at'),
    ('handle_user_follows_count'),
    ('can_view_post'),
    ('v2_has_role'),
    ('v2_is_admin_or_operator'),
    ('v2_prevent_ledger_mutation'),
    ('v2_decide_user_verification')
)
SELECT
  tf.fn_name AS function_name,
  CASE WHEN p.oid IS NOT NULL THEN 'FOUND' ELSE 'NOT FOUND' END AS function_status,
  pg_get_function_identity_arguments(p.oid) AS identity_args,
  p.prosecdef AS is_security_definer,
  pg_get_userbyid(p.proowner) AS function_owner,
  p.proconfig AS function_config
FROM target_fns tf
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_proc p ON p.pronamespace = n.oid AND p.proname = tf.fn_name
ORDER BY tf.fn_name;
