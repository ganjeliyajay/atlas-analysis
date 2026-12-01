-- ============================================================================
-- ATLAS ANALYTICS: ADDITIVE PRODUCTION SECURITY HARDENING & NEON RLS COMPATIBILITY
-- Migration: 20261201090000_production_security_hardening_and_neon_rls
--
-- 1. User sessionVersion for atomic JWT session invalidation on password reset
-- 2. Reconciled least-privilege grants, revokes, and default privileges
-- 3. Neon-compatible scoped non-recursive RLS policies for atlas_function_owner (NOBYPASSRLS)
-- 4. Hardened search_path on consume_ingestion_tokens
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. USER SESSION VERSIONING (INVALIDATE SESSIONS ON PASSWORD RESET)
-- ----------------------------------------------------------------------------

ALTER TABLE public."User"
ADD COLUMN IF NOT EXISTS "sessionVersion" INTEGER NOT NULL DEFAULT 1;

-- ----------------------------------------------------------------------------
-- 2. SCHEMA, TABLE & SEQUENCE LEAST-PRIVILEGE RECONCILIATION
-- ----------------------------------------------------------------------------

GRANT USAGE ON SCHEMA public
TO atlas_app, atlas_ops, atlas_function_owner;

-- Application table access (tenant isolation enforced via RLS + FORCE RLS).
GRANT SELECT, INSERT, UPDATE, DELETE
ON ALL TABLES IN SCHEMA public TO atlas_app;

-- Prisma migration metadata is exclusively managed by atlas_migrator.
REVOKE ALL ON public."_prisma_migrations" FROM PUBLIC;
REVOKE ALL ON public."_prisma_migrations" FROM atlas_app;
REVOKE ALL ON public."_prisma_migrations" FROM atlas_ops;
REVOKE ALL ON public."_prisma_migrations" FROM atlas_function_owner;

-- Runtime sequences.
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO atlas_app;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM atlas_ops;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM atlas_function_owner;

-- Remove any broad grants previously held by atlas_ops and re-apply strictly bounded grants.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM atlas_ops;

GRANT SELECT ON
  public."Organization",
  public."User",
  public."OrganizationMember",
  public."Project",
  public."AnalyticsEvent",
  public."OrganizationUsage",
  public.ingestion_error_logs,
  public.event_hourly_rollups,
  public.event_daily_rollups
TO atlas_ops;

GRANT UPDATE (
  "status",
  "suspendedAt",
  "suspendedReason",
  "eventQuota",
  "updatedAt"
)
ON public."Organization" TO atlas_ops;

GRANT INSERT, UPDATE, DELETE
ON public.event_hourly_rollups,
   public.event_daily_rollups
TO atlas_ops;

-- Both application and ops roles are strictly append-only (INSERT-only) on audit_logs.
REVOKE ALL ON public.audit_logs FROM PUBLIC;
REVOKE ALL ON public.audit_logs FROM atlas_app;
REVOKE ALL ON public.audit_logs FROM atlas_ops;
REVOKE ALL ON public.audit_logs FROM atlas_function_owner;
GRANT INSERT ON public.audit_logs TO atlas_app;
GRANT INSERT ON public.audit_logs TO atlas_ops;

-- Ensure auth_rate_limits & verification_tokens remain strictly isolated from ops & function owner.
REVOKE ALL ON public.auth_rate_limits FROM PUBLIC, atlas_ops, atlas_function_owner;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.auth_rate_limits TO atlas_app;

REVOKE ALL ON public.verification_tokens FROM PUBLIC, atlas_ops, atlas_function_owner;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.verification_tokens TO atlas_app;

-- ----------------------------------------------------------------------------
-- 3. HARDEN consume_ingestion_tokens SEARCH PATH
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.consume_ingestion_tokens(
  p_organization_id TEXT,
  p_key_hash TEXT,
  p_capacity NUMERIC,
  p_refill_per_second NUMERIC,
  p_requested NUMERIC
)
RETURNS TABLE(allowed BOOLEAN, remaining NUMERIC, retry_after_seconds INTEGER)
LANGUAGE plpgsql
VOLATILE
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
DECLARE
  v_now TIMESTAMP(3) := pg_catalog.clock_timestamp()::TIMESTAMP(3);
  v_tokens NUMERIC;
  v_last TIMESTAMP(3);
  v_refilled NUMERIC;
  v_wait NUMERIC;
BEGIN
  IF p_organization_id IS NULL OR p_organization_id = ''
     OR p_key_hash IS NULL OR p_key_hash = ''
     OR p_capacity IS NULL OR p_capacity <= 0
     OR p_refill_per_second IS NULL OR p_refill_per_second <= 0
     OR p_requested IS NULL OR p_requested <= 0 OR p_requested > p_capacity THEN
    RAISE EXCEPTION 'Invalid token bucket parameters'
      USING ERRCODE = '22023';
  END IF;

  IF p_organization_id IS DISTINCT FROM
     NULLIF(pg_catalog.current_setting('app.tenant_id', true), '') THEN
    RAISE EXCEPTION 'Tenant context mismatch'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.ingestion_token_buckets
    ("id", "organizationId", "keyHash", "tokens", "lastRefillAt", "createdAt", "updatedAt")
  VALUES
    (pg_catalog.gen_random_uuid()::TEXT, p_organization_id, p_key_hash,
     p_capacity, v_now, v_now, v_now)
  ON CONFLICT ("organizationId", "keyHash") DO NOTHING;

  SELECT b."tokens", b."lastRefillAt"
    INTO v_tokens, v_last
    FROM public.ingestion_token_buckets b
    WHERE b."organizationId" = p_organization_id
      AND b."keyHash" = p_key_hash
    FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Rate limit bucket could not be created';
  END IF;

  v_refilled := LEAST(
    p_capacity,
    v_tokens + GREATEST(0, EXTRACT(EPOCH FROM (v_now - v_last))) * p_refill_per_second
  );

  IF v_refilled >= p_requested THEN
    v_tokens := v_refilled - p_requested;
    allowed := TRUE;
    retry_after_seconds := 0;
  ELSE
    v_tokens := v_refilled;
    allowed := FALSE;
    v_wait := pg_catalog.ceil((p_requested - v_refilled) / p_refill_per_second);
    retry_after_seconds := GREATEST(1, v_wait::INTEGER);
  END IF;

  UPDATE public.ingestion_token_buckets
    SET "tokens" = v_tokens, "lastRefillAt" = v_now, "updatedAt" = v_now
    WHERE "organizationId" = p_organization_id
      AND "keyHash" = p_key_hash;

  remaining := v_tokens;
  RETURN NEXT;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. ROUTINE EXECUTION PRIVILEGES
-- ----------------------------------------------------------------------------

REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM PUBLIC;
REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM atlas_ops;

DO $$
BEGIN
  IF to_regprocedure('public.lookup_api_key_for_ingestion(text,text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.lookup_api_key_for_ingestion(TEXT, TEXT) TO atlas_app;
  END IF;

  IF to_regprocedure('public.lookup_legacy_project_for_ingestion(text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.lookup_legacy_project_for_ingestion(TEXT) TO atlas_app;
  END IF;

  IF to_regprocedure('public.transfer_organization_ownership(text,text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.transfer_organization_ownership(TEXT, TEXT) TO atlas_app;
  END IF;

  IF to_regprocedure('public.update_organization_member_role(text,text,text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.update_organization_member_role(TEXT, TEXT, TEXT) TO atlas_app;
  END IF;

  IF to_regprocedure('public.current_user_owns_org(text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.current_user_owns_org(TEXT) TO atlas_app;
  END IF;

  IF to_regprocedure('public.current_user_is_org_member(text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.current_user_is_org_member(TEXT) TO atlas_app;
  END IF;

  IF to_regprocedure('public.current_tenant_owns_project(text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.current_tenant_owns_project(TEXT) TO atlas_app;
  END IF;

  IF to_regprocedure('public.current_user_is_org_admin_or_owner(text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.current_user_is_org_admin_or_owner(TEXT) TO atlas_app;
  END IF;

  IF to_regprocedure('public.is_canonical_org_owner_membership(text,text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.is_canonical_org_owner_membership(TEXT, TEXT) TO atlas_app;
  END IF;

  IF to_regprocedure('public.accept_organization_invitation(text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.accept_organization_invitation(TEXT) TO atlas_app;
  END IF;

  IF to_regprocedure('public.consume_ingestion_tokens(text,text,numeric,numeric,numeric)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.consume_ingestion_tokens(TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC) TO atlas_app;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 5. NEON-COMPATIBLE atlas_function_owner (NOLOGIN, NOINHERIT, NOBYPASSRLS)
--    Least-privilege table grants + non-recursive RLS policies on ONLY the 5
--    RLS tables required by the 10 SECURITY DEFINER functions.
-- ----------------------------------------------------------------------------

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM atlas_function_owner;

GRANT SELECT ON
  public."api_keys",
  public."Organization",
  public."Project",
  public."OrganizationMember",
  public."User"
TO atlas_function_owner;

GRANT SELECT, UPDATE ON public."invitations" TO atlas_function_owner;
GRANT INSERT, UPDATE ("role") ON public."OrganizationMember" TO atlas_function_owner;
GRANT UPDATE ("ownerId") ON public."Organization" TO atlas_function_owner;

-- Organization (non-recursive policies for atlas_function_owner)
DROP POLICY IF EXISTS fn_owner_select_organization ON public."Organization";
CREATE POLICY fn_owner_select_organization
ON public."Organization"
FOR SELECT TO atlas_function_owner
USING (true);

DROP POLICY IF EXISTS fn_owner_update_organization ON public."Organization";
CREATE POLICY fn_owner_update_organization
ON public."Organization"
FOR UPDATE TO atlas_function_owner
USING (true)
WITH CHECK (true);

-- OrganizationMember (non-recursive policies for atlas_function_owner)
DROP POLICY IF EXISTS fn_owner_select_organization_member ON public."OrganizationMember";
CREATE POLICY fn_owner_select_organization_member
ON public."OrganizationMember"
FOR SELECT TO atlas_function_owner
USING (true);

DROP POLICY IF EXISTS fn_owner_insert_organization_member ON public."OrganizationMember";
CREATE POLICY fn_owner_insert_organization_member
ON public."OrganizationMember"
FOR INSERT TO atlas_function_owner
WITH CHECK (true);

DROP POLICY IF EXISTS fn_owner_update_organization_member ON public."OrganizationMember";
CREATE POLICY fn_owner_update_organization_member
ON public."OrganizationMember"
FOR UPDATE TO atlas_function_owner
USING (true)
WITH CHECK (true);

-- Project (non-recursive SELECT for lookup_legacy_project_for_ingestion / current_tenant_owns_project)
DROP POLICY IF EXISTS fn_owner_select_project ON public."Project";
CREATE POLICY fn_owner_select_project
ON public."Project"
FOR SELECT TO atlas_function_owner
USING (true);

-- api_keys (non-recursive SELECT for lookup_api_key_for_ingestion)
DROP POLICY IF EXISTS fn_owner_select_api_keys ON public."api_keys";
CREATE POLICY fn_owner_select_api_keys
ON public."api_keys"
FOR SELECT TO atlas_function_owner
USING (true);

-- invitations (non-recursive SELECT/UPDATE for accept_organization_invitation)
DROP POLICY IF EXISTS fn_owner_select_invitations ON public."invitations";
CREATE POLICY fn_owner_select_invitations
ON public."invitations"
FOR SELECT TO atlas_function_owner
USING (true);

DROP POLICY IF EXISTS fn_owner_update_invitations ON public."invitations";
CREATE POLICY fn_owner_update_invitations
ON public."invitations"
FOR UPDATE TO atlas_function_owner
USING (true)
WITH CHECK (true);

-- ----------------------------------------------------------------------------
-- 6. FUTURE DEFAULT PRIVILEGES
-- ----------------------------------------------------------------------------

ALTER DEFAULT PRIVILEGES FOR ROLE atlas_migrator IN SCHEMA public
  REVOKE ALL ON TABLES FROM atlas_ops;

ALTER DEFAULT PRIVILEGES FOR ROLE atlas_migrator IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM atlas_ops;

ALTER DEFAULT PRIVILEGES FOR ROLE atlas_migrator IN SCHEMA public
  REVOKE EXECUTE ON ROUTINES FROM PUBLIC;

ALTER DEFAULT PRIVILEGES FOR ROLE atlas_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO atlas_app;

ALTER DEFAULT PRIVILEGES FOR ROLE atlas_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO atlas_app;
