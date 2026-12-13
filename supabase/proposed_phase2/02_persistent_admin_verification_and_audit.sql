-- ============================================================================
-- METFA SOCIAL — PHASE 2 PROPOSED MIGRATION 02 (REVIEW ONLY — DO NOT EXECUTE)
-- File: supabase/proposed_phase2/02_persistent_admin_verification_and_audit.sql
--
-- PURPOSE:
--   1. Ensure V2 RBAC, Verification Requests, and Immutable Audit Log tables
--      exist safely (idempotent CREATE TABLE IF NOT EXISTS matching V2 schema).
--   2. Harden public.v2_verification_requests RLS so users can ONLY insert
--      requests with status = 'SUBMITTED' and NULL review fields, and cannot
--      self-approve or overwrite review metadata.
--   3. Prevent duplicate concurrent pending verification requests per user.
--   4. Extend public.v2_audit_logs category CHECK constraint safely to include
--      'VERIFICATION_REJECTED' while keeping trg_v2_audit_logs_immutable intact.
--   5. Provide transactional SECURITY DEFINER RPC public.v2_decide_user_verification()
--      that validates authenticated JWT + v2_user_roles, locks target request and
--      profile, authorizes protected profile mutation via transaction-local GUC,
--      updates public.profiles.is_verified, and writes immutable v2_audit_logs
--      atomically in a single ACID transaction.
--
-- DEPENDENCIES:
--   - Requires Migration 01 (protect_profile_is_verified reading GUC
--     'metfa.verification_mutation_authorized').
--   - Requires verified SUPER_ADMIN / ADMIN rows seeded in public.v2_user_roles
--     for real admin users before operators can approve/revoke via RPC.
--
-- EXECUTION ROLE: postgres (privileged DBA / Supabase SQL Editor)
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Ensure V2 RBAC, Verification Request, and Immutable Audit Tables Exist
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.v2_user_roles (
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN (
    'SUPER_ADMIN',
    'ADMIN',
    'FINANCE_ADMIN',
    'ADS_MANAGER',
    'CONTENT_MANAGER',
    'OPERATOR',
    'DEVELOPER',
    'FREELANCER',
    'REVIEWER',
    'SUPPORT',
    'ANALYST'
  )),
  granted_by UUID REFERENCES public.profiles(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, role)
);

CREATE INDEX IF NOT EXISTS idx_v2_user_roles_user_id ON public.v2_user_roles(user_id);
CREATE INDEX IF NOT EXISTS idx_v2_user_roles_role ON public.v2_user_roles(role);
ALTER TABLE public.v2_user_roles ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.v2_verification_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  requested_tier TEXT NOT NULL CHECK (requested_tier IN (
    'INDIVIDUAL_CREATOR', 'BUSINESS', 'PUBLIC_FIGURE', 'BRAND_PAGE', 'ORGANIZATION'
  )),
  legal_full_name TEXT NOT NULL,
  country TEXT NOT NULL,
  id_document_type TEXT NOT NULL CHECK (id_document_type IN (
    'PASSPORT', 'NATIONAL_ID', 'DRIVING_LICENSE', 'BUSINESS_REGISTRATION'
  )),
  id_document_secure_ref TEXT NOT NULL,
  portfolio_links TEXT[] DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN (
    'NOT_REQUESTED', 'SUBMITTED', 'UNDER_REVIEW', 'ADDITIONAL_INFO_REQUIRED',
    'APPROVED', 'REJECTED', 'SUSPENDED', 'REVOKED', 'EXPIRED', 'APPEAL_REQUESTED'
  )),
  ai_pre_review_notes TEXT,
  risk_review_notes TEXT,
  admin_decision_notes TEXT,
  reviewed_by UUID REFERENCES public.profiles(id),
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_v2_verification_user ON public.v2_verification_requests(user_id);
CREATE INDEX IF NOT EXISTS idx_v2_verification_status ON public.v2_verification_requests(status);
-- Prevent multiple concurrent active requests for the same user
CREATE UNIQUE INDEX IF NOT EXISTS idx_v2_verification_one_active_per_user
  ON public.v2_verification_requests (user_id)
  WHERE status IN ('SUBMITTED', 'UNDER_REVIEW', 'ADDITIONAL_INFO_REQUIRED', 'APPEAL_REQUESTED');

ALTER TABLE public.v2_verification_requests ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.v2_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  category TEXT NOT NULL,
  actor_id UUID REFERENCES public.profiles(id),
  actor_role TEXT NOT NULL DEFAULT 'USER',
  target_entity_id TEXT NOT NULL,
  target_entity_type TEXT NOT NULL,
  previous_state_masked JSONB,
  new_state_masked JSONB NOT NULL,
  ip_address_masked TEXT,
  reason_notes TEXT,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Safely update category CHECK constraint on v2_audit_logs regardless of prior auto-generated name
DO $$
DECLARE
  v_conname TEXT;
BEGIN
  FOR v_conname IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'v2_audit_logs'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%category%'
  LOOP
    EXECUTE format('ALTER TABLE public.v2_audit_logs DROP CONSTRAINT %I', v_conname);
  END LOOP;
END $$;

ALTER TABLE public.v2_audit_logs
  DROP CONSTRAINT IF EXISTS v2_audit_logs_category_check;
ALTER TABLE public.v2_audit_logs
  ADD CONSTRAINT v2_audit_logs_category_check CHECK (category IN (
    'FINANCIAL_SETTLEMENT', 'PAYOUT_APPROVAL', 'REWARD_POLICY_CHANGE',
    'VERIFICATION_GRANTED', 'VERIFICATION_REVOKED', 'VERIFICATION_REJECTED',
    'RISK_RULE_MODIFIED', 'ADMIN_ACCESS_CHANGED', 'SIGNAL_DISMISSAL', 'SYSTEM_MAINTENANCE'
  ));

CREATE INDEX IF NOT EXISTS idx_v2_audit_logs_target ON public.v2_audit_logs(target_entity_type, target_entity_id);
CREATE INDEX IF NOT EXISTS idx_v2_audit_logs_timestamp ON public.v2_audit_logs(timestamp DESC);
ALTER TABLE public.v2_audit_logs ENABLE ROW LEVEL SECURITY;

-- ----------------------------------------------------------------------------
-- 2. Harden V2 RBAC Helpers & Role Table Privileges
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.v2_has_role(required_role TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1 FROM public.v2_user_roles
    WHERE user_id = auth.uid()
      AND (role = required_role OR role = 'SUPER_ADMIN')
  );
END;
$$;

ALTER FUNCTION public.v2_has_role(TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.v2_has_role(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.v2_has_role(TEXT) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.v2_is_admin_or_operator()
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1 FROM public.v2_user_roles
    WHERE user_id = auth.uid()
      AND role IN ('SUPER_ADMIN', 'ADMIN', 'FINANCE_ADMIN', 'OPERATOR')
  );
END;
$$;

ALTER FUNCTION public.v2_is_admin_or_operator() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.v2_is_admin_or_operator() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.v2_is_admin_or_operator() TO authenticated, service_role;

-- Harden v2_user_roles policies & grants (prevents non-SUPER_ADMIN role escalation)
DROP POLICY IF EXISTS "Users can view their own roles" ON public.v2_user_roles;
CREATE POLICY "Users can view their own roles"
  ON public.v2_user_roles
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id OR public.v2_is_admin_or_operator());

DROP POLICY IF EXISTS "Only super admins can modify roles" ON public.v2_user_roles;
CREATE POLICY "Only super admins can modify roles"
  ON public.v2_user_roles
  FOR ALL
  TO authenticated
  USING (public.v2_has_role('SUPER_ADMIN'))
  WITH CHECK (public.v2_has_role('SUPER_ADMIN'));

REVOKE ALL ON public.v2_user_roles FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.v2_user_roles TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 3. Harden v2_verification_requests RLS & Privileges
-- ----------------------------------------------------------------------------
-- Fixes critical vulnerability in 20260912 where INSERT allowed arbitrary status='APPROVED'.
DROP POLICY IF EXISTS "Users can view their own verification requests" ON public.v2_verification_requests;
CREATE POLICY "Users can view their own verification requests"
  ON public.v2_verification_requests
  FOR SELECT
  TO authenticated
  USING (
    auth.uid() = user_id
    OR public.v2_has_role('ADMIN')
    OR public.v2_has_role('REVIEWER')
  );

DROP POLICY IF EXISTS "Users can submit their own verification request" ON public.v2_verification_requests;
CREATE POLICY "Users can submit their own verification request"
  ON public.v2_verification_requests
  FOR INSERT
  TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND status = 'SUBMITTED'
    AND reviewed_by IS NULL
    AND reviewed_at IS NULL
    AND admin_decision_notes IS NULL
    AND ai_pre_review_notes IS NULL
    AND risk_review_notes IS NULL
  );

-- No client-direct UPDATE or DELETE policies on v2_verification_requests;
-- status transitions occur exclusively through v2_decide_user_verification().
REVOKE ALL ON public.v2_verification_requests FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.v2_verification_requests FROM authenticated;
GRANT SELECT, INSERT ON public.v2_verification_requests TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.v2_verification_requests TO service_role;

-- ----------------------------------------------------------------------------
-- 4. Ensure v2_audit_logs Immutability & Least-Privilege Grants
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.v2_prevent_ledger_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Ledger records are strictly immutable and cannot be updated or deleted from %', TG_TABLE_NAME;
END;
$$;

ALTER FUNCTION public.v2_prevent_ledger_mutation() OWNER TO postgres;

DROP TRIGGER IF EXISTS trg_v2_audit_logs_immutable ON public.v2_audit_logs;
CREATE TRIGGER trg_v2_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON public.v2_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION public.v2_prevent_ledger_mutation();

DROP POLICY IF EXISTS "Admins can view audit logs" ON public.v2_audit_logs;
CREATE POLICY "Admins can view audit logs"
  ON public.v2_audit_logs
  FOR SELECT
  TO authenticated
  USING (public.v2_is_admin_or_operator());

DROP POLICY IF EXISTS "Disallow audit log update or delete" ON public.v2_audit_logs;
CREATE POLICY "Disallow audit log update"
  ON public.v2_audit_logs
  FOR UPDATE
  USING (false);

DROP POLICY IF EXISTS "Disallow audit log delete" ON public.v2_audit_logs;
CREATE POLICY "Disallow audit log delete"
  ON public.v2_audit_logs
  FOR DELETE
  USING (false);

REVOKE ALL ON public.v2_audit_logs FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.v2_audit_logs FROM authenticated;
REVOKE UPDATE, DELETE ON public.v2_audit_logs FROM service_role;
GRANT SELECT ON public.v2_audit_logs TO authenticated;
GRANT SELECT, INSERT ON public.v2_audit_logs TO service_role;

-- ----------------------------------------------------------------------------
-- 5. Transactional Admin Verification Decision RPC
-- ----------------------------------------------------------------------------
-- Security contract:
--   - Executable ONLY by `authenticated` role (revoked from PUBLIC, anon, service_role).
--   - Derives caller identity strictly from verified Supabase JWT `auth.uid()`.
--   - Rejects callers lacking SUPER_ADMIN or ADMIN role in public.v2_user_roles.
--   - Enforces mandatory justification note (>= 5 chars).
--   - Blocks self-approval (actor cannot approve their own account).
--   - Locks target profile & verification request with FOR UPDATE to serialize races.
--   - Sets transaction-local GUC `metfa.verification_mutation_authorized = 'true'`
--     solely for the profile UPDATE, then resets it immediately.
--   - Atomically writes immutable public.v2_audit_logs record in same transaction.
CREATE OR REPLACE FUNCTION public.v2_decide_user_verification(
  p_target_user_id UUID,
  p_decision TEXT,
  p_reason_notes TEXT,
  p_request_id UUID DEFAULT NULL,
  p_ip_address_masked TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_jwt_role TEXT := COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), '');
  v_actor_id UUID := auth.uid();
  v_actor_role TEXT;
  v_clean_notes TEXT := BTRIM(COALESCE(p_reason_notes, ''));
  v_now TIMESTAMPTZ := NOW();
  v_target_profile RECORD;
  v_req_user_id UUID;
  v_req_tier TEXT;
  v_prev_req_status TEXT := NULL;
  v_new_is_verified BOOLEAN;
  v_new_req_status TEXT;
  v_audit_category TEXT;
  v_audit_id UUID;
BEGIN
  -- 1. Require authenticated human JWT caller (never accept anonymous or un-claimed service_role)
  IF v_jwt_role <> 'authenticated' OR v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: authenticated human administrator session required'
      USING ERRCODE = '42501';
  END IF;

  -- 2. Verify caller holds authoritative SUPER_ADMIN or ADMIN role in v2_user_roles
  SELECT role INTO v_actor_role
  FROM public.v2_user_roles
  WHERE user_id = v_actor_id
    AND role IN ('SUPER_ADMIN', 'ADMIN')
  ORDER BY CASE role WHEN 'SUPER_ADMIN' THEN 1 WHEN 'ADMIN' THEN 2 END
  LIMIT 1;

  IF v_actor_role IS NULL THEN
    RAISE EXCEPTION 'Forbidden: caller lacks SUPER_ADMIN or ADMIN role in v2_user_roles'
      USING ERRCODE = '42501';
  END IF;

  -- 3. Validate decision parameters & justification
  IF p_target_user_id IS NULL THEN
    RAISE EXCEPTION 'Invalid input: p_target_user_id is required'
      USING ERRCODE = '22023';
  END IF;

  IF p_decision NOT IN ('APPROVED', 'REJECTED', 'REVOKED') THEN
    RAISE EXCEPTION 'Invalid decision: must be APPROVED, REJECTED, or REVOKED'
      USING ERRCODE = '22023';
  END IF;

  IF char_length(v_clean_notes) < 5 THEN
    RAISE EXCEPTION 'Invalid input: decision reason notes must be at least 5 characters'
      USING ERRCODE = '22023';
  END IF;

  -- Separation of duties: prevent self-approval
  IF p_decision = 'APPROVED' AND v_actor_id = p_target_user_id THEN
    RAISE EXCEPTION 'Forbidden: administrators cannot approve verification for their own account'
      USING ERRCODE = '42501';
  END IF;

  -- 4. Lock target profile row first (consistent lock order avoids deadlocks)
  SELECT id, username, is_verified
  INTO v_target_profile
  FROM public.profiles
  WHERE id = p_target_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target user profile % not found', p_target_user_id
      USING ERRCODE = 'P0002';
  END IF;

  -- 5. Lock and validate verification request state
  IF p_decision IN ('APPROVED', 'REJECTED') THEN
    IF p_request_id IS NULL THEN
      RAISE EXCEPTION 'Invalid input: p_request_id is required for APPROVED or REJECTED decisions'
        USING ERRCODE = '22023';
    END IF;

    SELECT user_id, requested_tier, status
    INTO v_req_user_id, v_req_tier, v_prev_req_status
    FROM public.v2_verification_requests
    WHERE id = p_request_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Verification request % not found', p_request_id
        USING ERRCODE = 'P0002';
    END IF;

    IF v_req_user_id <> p_target_user_id THEN
      RAISE EXCEPTION 'Verification request % does not belong to target user %', p_request_id, p_target_user_id
        USING ERRCODE = '22023';
    END IF;

    IF v_prev_req_status NOT IN ('SUBMITTED', 'UNDER_REVIEW', 'ADDITIONAL_INFO_REQUIRED', 'APPEAL_REQUESTED') THEN
      RAISE EXCEPTION 'Verification request % is already in terminal/decided state: %', p_request_id, v_prev_req_status
        USING ERRCODE = '22023';
    END IF;

    v_new_req_status := p_decision;

    UPDATE public.v2_verification_requests
    SET
      status = v_new_req_status,
      admin_decision_notes = v_clean_notes,
      reviewed_by = v_actor_id,
      reviewed_at = v_now,
      updated_at = v_now
    WHERE id = p_request_id;
  ELSE
    -- REVOKED decision: may target a specific request or directly revoke verified profile
    IF p_request_id IS NOT NULL THEN
      SELECT user_id, requested_tier, status
      INTO v_req_user_id, v_req_tier, v_prev_req_status
      FROM public.v2_verification_requests
      WHERE id = p_request_id
      FOR UPDATE;

      IF NOT FOUND OR v_req_user_id <> p_target_user_id THEN
        RAISE EXCEPTION 'Verification request % not found for target user %', p_request_id, p_target_user_id
          USING ERRCODE = 'P0002';
      END IF;

      IF v_prev_req_status <> 'APPROVED' AND v_target_profile.is_verified IS NOT TRUE THEN
        RAISE EXCEPTION 'Verification request % (status %) and profile are not active/verified to revoke', p_request_id, v_prev_req_status
          USING ERRCODE = '22023';
      END IF;

      UPDATE public.v2_verification_requests
      SET
        status = 'REVOKED',
        admin_decision_notes = v_clean_notes,
        reviewed_by = v_actor_id,
        reviewed_at = v_now,
        updated_at = v_now
      WHERE id = p_request_id;
    ELSE
      IF v_target_profile.is_verified IS NOT TRUE THEN
        RAISE EXCEPTION 'Target user % is not currently verified', p_target_user_id
          USING ERRCODE = '22023';
      END IF;

      UPDATE public.v2_verification_requests
      SET
        status = 'REVOKED',
        admin_decision_notes = v_clean_notes,
        reviewed_by = v_actor_id,
        reviewed_at = v_now,
        updated_at = v_now
      WHERE user_id = p_target_user_id
        AND status = 'APPROVED';
    END IF;

    v_new_req_status := 'REVOKED';
  END IF;

  -- 6. Apply verification state change on public.profiles via transaction-local GUC
  v_new_is_verified := CASE p_decision
    WHEN 'APPROVED' THEN true
    WHEN 'REVOKED' THEN false
    ELSE v_target_profile.is_verified
  END;

  IF v_new_is_verified IS DISTINCT FROM v_target_profile.is_verified THEN
    PERFORM set_config('metfa.verification_mutation_authorized', 'true', true);
    BEGIN
      UPDATE public.profiles
      SET
        is_verified = v_new_is_verified,
        updated_at = v_now
      WHERE id = p_target_user_id;
    EXCEPTION WHEN OTHERS THEN
      PERFORM set_config('metfa.verification_mutation_authorized', 'false', true);
      RAISE;
    END;
    PERFORM set_config('metfa.verification_mutation_authorized', 'false', true);
  END IF;

  -- 7. Write immutable audit trail in the same ACID transaction
  v_audit_category := CASE p_decision
    WHEN 'APPROVED' THEN 'VERIFICATION_GRANTED'
    WHEN 'REVOKED' THEN 'VERIFICATION_REVOKED'
    ELSE 'VERIFICATION_REJECTED'
  END;

  INSERT INTO public.v2_audit_logs (
    category,
    actor_id,
    actor_role,
    target_entity_id,
    target_entity_type,
    previous_state_masked,
    new_state_masked,
    ip_address_masked,
    reason_notes,
    timestamp
  )
  VALUES (
    v_audit_category,
    v_actor_id,
    v_actor_role,
    p_target_user_id::text,
    'profile',
    jsonb_build_object(
      'is_verified', v_target_profile.is_verified,
      'request_id', p_request_id,
      'previous_request_status', v_prev_req_status,
      'requested_tier', v_req_tier
    ),
    jsonb_build_object(
      'is_verified', v_new_is_verified,
      'decision', p_decision,
      'request_id', p_request_id,
      'new_request_status', v_new_req_status
    ),
    NULLIF(BTRIM(COALESCE(p_ip_address_masked, '')), ''),
    v_clean_notes,
    v_now
  )
  RETURNING id INTO v_audit_id;

  RETURN jsonb_build_object(
    'success', true,
    'audit_log_id', v_audit_id,
    'request_id', p_request_id,
    'target_user_id', p_target_user_id,
    'decision', p_decision,
    'previous_is_verified', v_target_profile.is_verified,
    'new_is_verified', v_new_is_verified,
    'actor_id', v_actor_id,
    'actor_role', v_actor_role,
    'decided_at', v_now
  );
END;
$$;

ALTER FUNCTION public.v2_decide_user_verification(UUID, TEXT, TEXT, UUID, TEXT) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.v2_decide_user_verification(UUID, TEXT, TEXT, UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.v2_decide_user_verification(UUID, TEXT, TEXT, UUID, TEXT) FROM anon, service_role;
GRANT EXECUTE ON FUNCTION public.v2_decide_user_verification(UUID, TEXT, TEXT, UUID, TEXT) TO authenticated;

COMMIT;
