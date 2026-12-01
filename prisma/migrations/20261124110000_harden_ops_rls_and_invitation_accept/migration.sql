-- ============================================================================
-- ATLAS ANALYTICS: ADDITIVE SECURITY HARDENING MIGRATION
-- Migration: 20261124110000_harden_ops_rls_and_invitation_accept
--
-- 1. Hardened update_organization_member_role (enforcing NULL requested_role validation)
-- 2. Secure accept_organization_invitation function (removing prismaOps dependency)
-- 3. Cleanup of broad ops_all_* policies and establishment of least-privilege ops RLS
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. HARDEN update_organization_member_role
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.update_organization_member_role(
    target_org_id TEXT,
    target_membership_id TEXT,
    requested_role TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    actor_user_id TEXT;
    actor_role TEXT;
    target_user_id TEXT;
    canonical_owner_id TEXT;
    affected_rows INTEGER;
BEGIN
    actor_user_id := NULLIF(current_setting('app.user_id', true), '');

    IF actor_user_id IS NULL THEN
        RAISE EXCEPTION 'User context is required'
            USING ERRCODE = '42501';
    END IF;

    IF NULLIF(current_setting('app.tenant_id', true), '')
       IS DISTINCT FROM target_org_id THEN
        RAISE EXCEPTION 'Tenant context mismatch'
            USING ERRCODE = '42501';
    END IF;

    -- Strict NULL and enum validation
    IF requested_role IS NULL OR requested_role NOT IN ('admin', 'member', 'viewer') THEN
        RAISE EXCEPTION 'Invalid role assignment'
            USING ERRCODE = '22023';
    END IF;

    SELECT membership."role"
    INTO actor_role
    FROM public."OrganizationMember" AS membership
    WHERE membership."organizationId" = target_org_id
      AND membership."userId" = actor_user_id;

    IF actor_role IS NULL OR actor_role NOT IN ('owner', 'admin') THEN
        RAISE EXCEPTION 'Insufficient organization permissions'
            USING ERRCODE = '42501';
    END IF;

    SELECT membership."userId"
    INTO target_user_id
    FROM public."OrganizationMember" AS membership
    WHERE membership."id" = target_membership_id
      AND membership."organizationId" = target_org_id
    FOR UPDATE;

    IF target_user_id IS NULL THEN
        RETURN FALSE;
    END IF;

    SELECT organization."ownerId"
    INTO canonical_owner_id
    FROM public."Organization" AS organization
    WHERE organization."id" = target_org_id
    FOR UPDATE;

    IF canonical_owner_id IS NULL THEN
        RAISE EXCEPTION 'Organization not found'
            USING ERRCODE = 'P0002';
    END IF;

    IF target_user_id = canonical_owner_id THEN
        RAISE EXCEPTION 'Transfer ownership before changing the canonical owner role'
            USING ERRCODE = '42501';
    END IF;

    IF actor_role = 'admin'
       AND requested_role NOT IN ('member', 'viewer') THEN
        RAISE EXCEPTION 'Admins may only assign member or viewer roles'
            USING ERRCODE = '42501';
    END IF;

    UPDATE public."OrganizationMember"
    SET "role" = requested_role
    WHERE "id" = target_membership_id
      AND "organizationId" = target_org_id
      AND "userId" <> canonical_owner_id;

    GET DIAGNOSTICS affected_rows = ROW_COUNT;
    RETURN affected_rows = 1;
END;
$function$;

REVOKE ALL ON FUNCTION public.update_organization_member_role(TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.update_organization_member_role(TEXT, TEXT, TEXT) FROM atlas_ops;
GRANT EXECUTE ON FUNCTION public.update_organization_member_role(TEXT, TEXT, TEXT) TO atlas_app;


-- ----------------------------------------------------------------------------
-- 2. SECURE accept_organization_invitation
-- Eliminates prismaOps from user invitation acceptance flow
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.accept_organization_invitation(
    p_token_hash TEXT
)
RETURNS TABLE (
    success BOOLEAN,
    error_code TEXT,
    organization_id TEXT,
    organization_name TEXT,
    organization_slug TEXT,
    organization_role TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
    actor_user_id TEXT;
    db_user_email TEXT;
    db_email_verified TIMESTAMP(3);
    inv_id TEXT;
    inv_org_id TEXT;
    inv_email TEXT;
    inv_role TEXT;
    inv_status TEXT;
    inv_expires_at TIMESTAMP(3);
    org_name TEXT;
    org_slug TEXT;
    existing_membership_id TEXT;
    claim_count INTEGER;
BEGIN
    actor_user_id := NULLIF(current_setting('app.user_id', true), '');
    IF actor_user_id IS NULL THEN
        RETURN QUERY SELECT FALSE, 'UNAUTHORIZED'::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
        RETURN;
    END IF;

    IF p_token_hash IS NULL OR pg_catalog.length(pg_catalog.btrim(p_token_hash)) <> 64 THEN
        RETURN QUERY SELECT FALSE, 'INVALID_TOKEN'::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
        RETURN;
    END IF;

    SELECT u."email", u."emailVerified"
    INTO db_user_email, db_email_verified
    FROM public."User" u
    WHERE u."id" = actor_user_id;

    IF db_user_email IS NULL THEN
        RETURN QUERY SELECT FALSE, 'USER_NOT_FOUND'::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
        RETURN;
    END IF;

    IF db_email_verified IS NULL THEN
        RETURN QUERY SELECT FALSE, 'EMAIL_NOT_VERIFIED'::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
        RETURN;
    END IF;

    SELECT i."id", i."organizationId", i."email", i."role", i."status", i."expiresAt"
    INTO inv_id, inv_org_id, inv_email, inv_role, inv_status, inv_expires_at
    FROM public."invitations" i
    WHERE i."tokenHash" = p_token_hash
    FOR UPDATE;

    IF inv_id IS NULL THEN
        RETURN QUERY SELECT FALSE, 'NOT_FOUND'::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
        RETURN;
    END IF;

    IF pg_catalog.lower(pg_catalog.btrim(inv_email)) <> pg_catalog.lower(pg_catalog.btrim(db_user_email)) THEN
        RETURN QUERY SELECT FALSE, 'EMAIL_MISMATCH'::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
        RETURN;
    END IF;

    IF inv_status <> 'pending' THEN
        RETURN QUERY SELECT FALSE, ('ALREADY_' || pg_catalog.upper(inv_status))::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
        RETURN;
    END IF;

    IF inv_expires_at <= pg_catalog.clock_timestamp() THEN
        RETURN QUERY SELECT FALSE, 'EXPIRED'::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
        RETURN;
    END IF;

    IF inv_role NOT IN ('admin', 'member', 'viewer') THEN
        RETURN QUERY SELECT FALSE, 'INVALID_ROLE'::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
        RETURN;
    END IF;

    SELECT o."name", o."slug"
    INTO org_name, org_slug
    FROM public."Organization" o
    WHERE o."id" = inv_org_id;

    IF org_name IS NULL THEN
        RETURN QUERY SELECT FALSE, 'ORGANIZATION_NOT_FOUND'::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
        RETURN;
    END IF;

    SELECT m."id"
    INTO existing_membership_id
    FROM public."OrganizationMember" m
    WHERE m."userId" = actor_user_id
      AND m."organizationId" = inv_org_id;

    IF existing_membership_id IS NOT NULL THEN
        RETURN QUERY SELECT FALSE, 'ALREADY_MEMBER'::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
        RETURN;
    END IF;

    UPDATE public."invitations"
    SET "status" = 'accepted', "updatedAt" = pg_catalog.clock_timestamp()
    WHERE "id" = inv_id
      AND "status" = 'pending'
      AND "expiresAt" > pg_catalog.clock_timestamp();

    GET DIAGNOSTICS claim_count = ROW_COUNT;
    IF claim_count <> 1 THEN
        RETURN QUERY SELECT FALSE, 'ALREADY_CLAIMED'::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT, NULL::TEXT;
        RETURN;
    END IF;

    INSERT INTO public."OrganizationMember" ("id", "userId", "organizationId", "role", "createdAt")
    VALUES (
        pg_catalog.gen_random_uuid()::TEXT,
        actor_user_id,
        inv_org_id,
        inv_role,
        pg_catalog.clock_timestamp()
    );

    RETURN QUERY SELECT TRUE, 'SUCCESS'::TEXT, inv_org_id, org_name, org_slug, inv_role;
    RETURN;
END;
$function$;

REVOKE ALL ON FUNCTION public.accept_organization_invitation(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.accept_organization_invitation(TEXT) FROM atlas_ops;
GRANT EXECUTE ON FUNCTION public.accept_organization_invitation(TEXT) TO atlas_app;


-- ----------------------------------------------------------------------------
-- 3. REMOVE BROAD ops_all_* POLICIES
-- ----------------------------------------------------------------------------

DROP POLICY IF EXISTS ops_all_analyticsevent ON public."AnalyticsEvent";
DROP POLICY IF EXISTS ops_all_organization ON public."Organization";
DROP POLICY IF EXISTS ops_all_organizationmember ON public."OrganizationMember";
DROP POLICY IF EXISTS ops_all_organizationusage ON public."OrganizationUsage";
DROP POLICY IF EXISTS ops_all_project ON public."Project";
DROP POLICY IF EXISTS ops_all_api_keys ON public."api_keys";
DROP POLICY IF EXISTS ops_all_event_daily_rollups ON public."event_daily_rollups";
DROP POLICY IF EXISTS ops_all_event_hourly_rollups ON public."event_hourly_rollups";
DROP POLICY IF EXISTS ops_all_ingestion_error_logs ON public."ingestion_error_logs";
DROP POLICY IF EXISTS ops_all_ingestion_idempotency_keys ON public."ingestion_idempotency_keys";
DROP POLICY IF EXISTS ops_all_ingestion_rate_limit_buckets ON public."ingestion_rate_limit_buckets";
DROP POLICY IF EXISTS ops_all_ingestion_token_buckets ON public."ingestion_token_buckets";
DROP POLICY IF EXISTS ops_all_invitations ON public."invitations";


-- ----------------------------------------------------------------------------
-- 4. ESTABLISH LEAST-PRIVILEGE OPS RLS POLICIES
-- ----------------------------------------------------------------------------

-- Organization: Read-only cross-tenant overview + restricted status/quota update
CREATE POLICY ops_select_organization
ON public."Organization"
FOR SELECT TO atlas_ops
USING (true);

CREATE POLICY ops_update_organization
ON public."Organization"
FOR UPDATE TO atlas_ops
USING (true)
WITH CHECK (true);

-- OrganizationMember: Read-only overview counts
CREATE POLICY ops_select_organization_member
ON public."OrganizationMember"
FOR SELECT TO atlas_ops
USING (true);

-- Project: Read-only project telemetry
CREATE POLICY ops_select_project
ON public."Project"
FOR SELECT TO atlas_ops
USING (true);

-- AnalyticsEvent: Read-only event telemetry and rollups
CREATE POLICY ops_select_analytics_event
ON public."AnalyticsEvent"
FOR SELECT TO atlas_ops
USING (true);

-- OrganizationUsage: Read-only tenant quota usage
CREATE POLICY ops_select_organization_usage
ON public."OrganizationUsage"
FOR SELECT TO atlas_ops
USING (true);

-- ingestion_error_logs: Read-only error log monitoring
CREATE POLICY ops_select_ingestion_error_logs
ON public."ingestion_error_logs"
FOR SELECT TO atlas_ops
USING (true);

-- Rollups: Full maintenance access for rollup engine
CREATE POLICY ops_all_event_hourly_rollups
ON public."event_hourly_rollups"
FOR ALL TO atlas_ops
USING (true)
WITH CHECK (true);

CREATE POLICY ops_all_event_daily_rollups
ON public."event_daily_rollups"
FOR ALL TO atlas_ops
USING (true)
WITH CHECK (true);

-- Sensitive tables: Zero policies for atlas_ops
-- api_keys, invitations, ingestion_idempotency_keys, ingestion_token_buckets
