
-- ============================================================================
-- ATLAS ANALYTICS
-- TIER 3: POST-MIGRATION OWNERSHIP & PRIVILEGE NORMALIZATION
--
-- Run only with the dedicated DATABASE_URL_MIGRATION connection.
-- Validate on a disposable local PostgreSQL instance before managed Render PostgreSQL.
--
-- Expected roles:
--   atlas_migrator       LOGIN, NOINHERIT, NOBYPASSRLS
--   atlas_app            LOGIN, NOINHERIT, NOBYPASSRLS
--   atlas_ops            LOGIN, NOINHERIT, NOBYPASSRLS
--   atlas_function_owner NOLOGIN, NOINHERIT, NOBYPASSRLS
--
-- The Tier 3 runner must wrap this script in one transaction.
-- ============================================================================


-- ============================================================================
-- 0. PRE-FLIGHT ROLE VALIDATION
-- ============================================================================

DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT rolname, rolsuper, rolcanlogin, rolbypassrls, rolinherit
        FROM pg_roles
        WHERE rolname IN (
            'atlas_migrator',
            'atlas_app',
            'atlas_ops',
            'atlas_function_owner'
        )
    LOOP
        IF r.rolsuper THEN
            RAISE EXCEPTION
                'Role % must not be SUPERUSER', r.rolname;
        END IF;

        IF r.rolinherit THEN
            RAISE EXCEPTION
                'Role % must have NOINHERIT', r.rolname;
        END IF;

        IF r.rolname = 'atlas_function_owner' THEN
            IF r.rolcanlogin OR r.rolbypassrls THEN
                RAISE EXCEPTION
                    'atlas_function_owner must be NOLOGIN and NOBYPASSRLS';
            END IF;
        ELSE
            IF NOT r.rolcanlogin OR r.rolbypassrls THEN
                RAISE EXCEPTION
                    'Role % must be LOGIN and NOBYPASSRLS', r.rolname;
            END IF;
        END IF;
    END LOOP;

    IF (
        SELECT COUNT(*)
        FROM pg_roles
        WHERE rolname IN (
            'atlas_migrator',
            'atlas_app',
            'atlas_ops',
            'atlas_function_owner'
        )
    ) <> 4 THEN
        RAISE EXCEPTION
            'One or more required Atlas roles are missing';
    END IF;

    -- The executing migration role must be able to assume the target
    -- ownership roles. Do not attempt ownership changes without membership.
    IF NOT pg_has_role(
        current_user,
        'atlas_migrator',
        'MEMBER'
    ) THEN
        RAISE EXCEPTION
            'Current role % is not a member of atlas_migrator',
            current_user;
    END IF;

    IF NOT pg_has_role(
        current_user,
        'atlas_function_owner',
        'MEMBER'
    ) THEN
        RAISE EXCEPTION
            'Current role % is not a member of atlas_function_owner',
            current_user;
    END IF;
END $$;


-- ============================================================================
-- 1. TRANSFER PUBLIC APPLICATION TABLE OWNERSHIP
-- ============================================================================

DO $$
DECLARE
    r RECORD;
BEGIN
    FOR r IN
        SELECT
            c.relname AS tablename,
            owner_role.rolname AS tableowner
        FROM pg_class c
        JOIN pg_namespace n
            ON n.oid = c.relnamespace
        JOIN pg_roles owner_role
            ON owner_role.oid = c.relowner
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r', 'p')
          AND c.relname NOT LIKE 'pg\_%'
          AND owner_role.rolname <> 'atlas_migrator'
    LOOP
        IF NOT pg_has_role(
            current_user,
            r.tableowner,
            'MEMBER'
        ) THEN
            RAISE EXCEPTION
                'Cannot transfer table %. Current role % is not a member of owner role %',
                r.tablename,
                current_user,
                r.tableowner;
        END IF;

        EXECUTE format(
            'ALTER TABLE public.%I OWNER TO atlas_migrator',
            r.tablename
        );
    END LOOP;
END $$;


-- ============================================================================
-- 2. TRANSFER PUBLIC SEQUENCE OWNERSHIP
-- ============================================================================

DO $$
DECLARE
    s RECORD;
BEGIN
    FOR s IN
        SELECT
            c.relname AS seqname,
            owner_role.rolname AS owner_name
        FROM pg_class c
        JOIN pg_namespace n
            ON n.oid = c.relnamespace
        JOIN pg_roles owner_role
            ON owner_role.oid = c.relowner
        WHERE n.nspname = 'public'
          AND c.relkind = 'S'
          AND owner_role.rolname <> 'atlas_migrator'
    LOOP
        IF NOT pg_has_role(
            current_user,
            s.owner_name,
            'MEMBER'
        ) THEN
            RAISE EXCEPTION
                'Cannot transfer sequence %. Current role % is not a member of owner role %',
                s.seqname,
                current_user,
                s.owner_name;
        END IF;

        EXECUTE format(
            'ALTER SEQUENCE public.%I OWNER TO atlas_migrator',
            s.seqname
        );
    END LOOP;
END $$;


-- ============================================================================
-- 3. SCHEMA AND SECURITY DEFINER FUNCTION OWNER PRIVILEGES
-- ============================================================================

GRANT ALL ON SCHEMA public TO atlas_migrator;

GRANT USAGE ON SCHEMA public
TO atlas_app, atlas_ops, atlas_function_owner;

-- Temporarily required to transfer function ownership.
-- Revoked after ownership transfer.
GRANT CREATE ON SCHEMA public TO atlas_function_owner;

-- Minimum table access required by SECURITY DEFINER functions.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM atlas_function_owner;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM atlas_function_owner;

GRANT SELECT ON
    public."api_keys",
    public."Organization",
    public."Project",
    public."OrganizationMember",
    public."User"
TO atlas_function_owner;

GRANT SELECT, UPDATE ON
    public."invitations"
TO atlas_function_owner;

GRANT INSERT, UPDATE ("role")
ON public."OrganizationMember"
TO atlas_function_owner;

GRANT UPDATE ("ownerId")
ON public."Organization"
TO atlas_function_owner;

REVOKE ALL ON public.ingestion_token_buckets FROM atlas_function_owner;

-- Ensure scoped non-recursive RLS policies exist for atlas_function_owner
-- on only the 5 RLS-protected tables touched by SECURITY DEFINER functions.
DROP POLICY IF EXISTS fn_owner_select_organization ON public."Organization";
CREATE POLICY fn_owner_select_organization
ON public."Organization" FOR SELECT TO atlas_function_owner USING (true);

DROP POLICY IF EXISTS fn_owner_update_organization ON public."Organization";
CREATE POLICY fn_owner_update_organization
ON public."Organization" FOR UPDATE TO atlas_function_owner USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS fn_owner_select_organization_member ON public."OrganizationMember";
CREATE POLICY fn_owner_select_organization_member
ON public."OrganizationMember" FOR SELECT TO atlas_function_owner USING (true);

DROP POLICY IF EXISTS fn_owner_insert_organization_member ON public."OrganizationMember";
CREATE POLICY fn_owner_insert_organization_member
ON public."OrganizationMember" FOR INSERT TO atlas_function_owner WITH CHECK (true);

DROP POLICY IF EXISTS fn_owner_update_organization_member ON public."OrganizationMember";
CREATE POLICY fn_owner_update_organization_member
ON public."OrganizationMember" FOR UPDATE TO atlas_function_owner USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS fn_owner_select_project ON public."Project";
CREATE POLICY fn_owner_select_project
ON public."Project" FOR SELECT TO atlas_function_owner USING (true);

DROP POLICY IF EXISTS fn_owner_select_api_keys ON public."api_keys";
CREATE POLICY fn_owner_select_api_keys
ON public."api_keys" FOR SELECT TO atlas_function_owner USING (true);

DROP POLICY IF EXISTS fn_owner_select_invitations ON public."invitations";
CREATE POLICY fn_owner_select_invitations
ON public."invitations" FOR SELECT TO atlas_function_owner USING (true);

DROP POLICY IF EXISTS fn_owner_update_invitations ON public."invitations";
CREATE POLICY fn_owner_update_invitations
ON public."invitations" FOR UPDATE TO atlas_function_owner USING (true) WITH CHECK (true);


-- ============================================================================
-- 4. ROUTINE EXECUTION PRIVILEGES
-- ============================================================================

-- Revoke PUBLIC execution only from Atlas-owned functions.
-- This avoids changing privileges on unrelated extension routines.

REVOKE ALL ON FUNCTION
    public.current_user_is_org_member(TEXT)
FROM PUBLIC;

REVOKE ALL ON FUNCTION
    public.current_tenant_owns_project(TEXT)
FROM PUBLIC;

REVOKE ALL ON FUNCTION
    public.current_user_owns_org(TEXT)
FROM PUBLIC;

REVOKE ALL ON FUNCTION
    public.current_user_is_org_admin_or_owner(TEXT)
FROM PUBLIC;

REVOKE ALL ON FUNCTION
    public.transfer_organization_ownership(TEXT, TEXT)
FROM PUBLIC;

REVOKE ALL ON FUNCTION
    public.is_canonical_org_owner_membership(TEXT, TEXT)
FROM PUBLIC;

REVOKE ALL ON FUNCTION
    public.update_organization_member_role(TEXT, TEXT, TEXT)
FROM PUBLIC;

REVOKE ALL ON FUNCTION
    public.consume_ingestion_tokens(
        TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC
    )
FROM PUBLIC;

REVOKE ALL ON FUNCTION
    public.lookup_api_key_for_ingestion(TEXT, TEXT)
FROM PUBLIC;

REVOKE ALL ON FUNCTION
    public.lookup_legacy_project_for_ingestion(TEXT)
FROM PUBLIC;

REVOKE ALL ON FUNCTION
    public.accept_organization_invitation(TEXT)
FROM PUBLIC;

-- Ops must not execute public routines.
REVOKE ALL ON ALL ROUTINES IN SCHEMA public
FROM atlas_ops;


-- Grant application execution only on the expected Atlas functions.
DO $$
BEGIN
    GRANT EXECUTE ON FUNCTION
        public.accept_organization_invitation(TEXT)
    TO atlas_app;

    GRANT EXECUTE ON FUNCTION
        public.lookup_api_key_for_ingestion(TEXT, TEXT)
    TO atlas_app;

    GRANT EXECUTE ON FUNCTION
        public.lookup_legacy_project_for_ingestion(TEXT)
    TO atlas_app;

    GRANT EXECUTE ON FUNCTION
        public.transfer_organization_ownership(TEXT, TEXT)
    TO atlas_app;

    GRANT EXECUTE ON FUNCTION
        public.update_organization_member_role(TEXT, TEXT, TEXT)
    TO atlas_app;

    GRANT EXECUTE ON FUNCTION
        public.current_user_owns_org(TEXT)
    TO atlas_app;

    GRANT EXECUTE ON FUNCTION
        public.current_user_is_org_member(TEXT)
    TO atlas_app;

    GRANT EXECUTE ON FUNCTION
        public.current_tenant_owns_project(TEXT)
    TO atlas_app;

    GRANT EXECUTE ON FUNCTION
        public.current_user_is_org_admin_or_owner(TEXT)
    TO atlas_app;

    GRANT EXECUTE ON FUNCTION
        public.is_canonical_org_owner_membership(TEXT, TEXT)
    TO atlas_app;

    GRANT EXECUTE ON FUNCTION
        public.consume_ingestion_tokens(
            TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC
        )
    TO atlas_app;
END $$;


-- ============================================================================
-- 5. TRANSFER SECURITY DEFINER FUNCTION OWNERSHIP
-- ============================================================================

DO $$
BEGIN
    ALTER FUNCTION
        public.lookup_api_key_for_ingestion(TEXT, TEXT)
    OWNER TO atlas_function_owner;

    ALTER FUNCTION
        public.lookup_legacy_project_for_ingestion(TEXT)
    OWNER TO atlas_function_owner;

    ALTER FUNCTION
        public.transfer_organization_ownership(TEXT, TEXT)
    OWNER TO atlas_function_owner;

    ALTER FUNCTION
        public.update_organization_member_role(TEXT, TEXT, TEXT)
    OWNER TO atlas_function_owner;

    ALTER FUNCTION
        public.current_user_owns_org(TEXT)
    OWNER TO atlas_function_owner;

    ALTER FUNCTION
        public.current_user_is_org_member(TEXT)
    OWNER TO atlas_function_owner;

    ALTER FUNCTION
        public.current_tenant_owns_project(TEXT)
    OWNER TO atlas_function_owner;

    ALTER FUNCTION
        public.current_user_is_org_admin_or_owner(TEXT)
    OWNER TO atlas_function_owner;

    ALTER FUNCTION
        public.is_canonical_org_owner_membership(TEXT, TEXT)
    OWNER TO atlas_function_owner;

    ALTER FUNCTION
        public.accept_organization_invitation(TEXT)
    OWNER TO atlas_function_owner;

    -- This function must remain SECURITY INVOKER.
    ALTER FUNCTION
        public.consume_ingestion_tokens(
            TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC
        )
    OWNER TO atlas_migrator;
END $$;

-- Remove temporary function-owner schema creation privilege.
REVOKE CREATE ON SCHEMA public
FROM atlas_function_owner;


-- ============================================================================
-- 6. APPLICATION TABLE AND SEQUENCE PRIVILEGES
-- ============================================================================

-- Remove excessive application privileges while preserving required CRUD.
REVOKE TRUNCATE, REFERENCES, TRIGGER
ON ALL TABLES IN SCHEMA public
FROM atlas_app;

GRANT SELECT, INSERT, UPDATE, DELETE
ON ALL TABLES IN SCHEMA public
TO atlas_app;

-- Prisma migration metadata is exclusively managed by atlas_migrator.
REVOKE ALL PRIVILEGES
ON public."_prisma_migrations"
FROM atlas_app;

-- Application audit logs are append-only.
REVOKE ALL ON public.audit_logs
FROM atlas_app;

GRANT INSERT ON public.audit_logs
TO atlas_app;

GRANT USAGE, SELECT
ON ALL SEQUENCES IN SCHEMA public
TO atlas_app;

REVOKE ALL ON ALL SEQUENCES IN SCHEMA public
FROM atlas_ops;


-- ============================================================================
-- 7. ATLAS OPS: EXPLICIT LEAST-PRIVILEGE ACCESS
-- ============================================================================

-- Remove existing direct blanket table permissions.
REVOKE ALL ON ALL TABLES IN SCHEMA public
FROM atlas_ops;

-- Read-only operational dashboard access.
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

-- Only explicitly approved organization columns may be updated.
GRANT UPDATE (
    "status",
    "suspendedAt",
    "suspendedReason",
    "eventQuota",
    "updatedAt"
)
ON public."Organization"
TO atlas_ops;

-- Rollup maintenance access.
GRANT INSERT, UPDATE, DELETE
ON public.event_hourly_rollups,
   public.event_daily_rollups
TO atlas_ops;

-- Operational audit records are append-only.
REVOKE ALL ON public.audit_logs
FROM atlas_ops;

GRANT INSERT ON public.audit_logs
TO atlas_ops;


-- ============================================================================
-- 8. FUTURE DEFAULT PRIVILEGES
-- ============================================================================

-- Future application tables.
ALTER DEFAULT PRIVILEGES
FOR ROLE atlas_migrator
IN SCHEMA public
GRANT SELECT, INSERT, UPDATE, DELETE
ON TABLES TO atlas_app;

-- Future application sequences.
ALTER DEFAULT PRIVILEGES
FOR ROLE atlas_migrator
IN SCHEMA public
GRANT USAGE, SELECT
ON SEQUENCES TO atlas_app;

-- New routines must not automatically be executable by PUBLIC.
ALTER DEFAULT PRIVILEGES
FOR ROLE atlas_migrator
IN SCHEMA public
REVOKE EXECUTE ON ROUTINES FROM PUBLIC;

-- No blanket default table or sequence privileges for atlas_ops.
ALTER DEFAULT PRIVILEGES
FOR ROLE atlas_migrator
IN SCHEMA public
REVOKE SELECT ON TABLES FROM atlas_ops;

ALTER DEFAULT PRIVILEGES
FOR ROLE atlas_migrator
IN SCHEMA public
REVOKE USAGE, SELECT ON SEQUENCES FROM atlas_ops;


-- ============================================================================
-- 9. FINAL OWNERSHIP AND PRIVILEGE ASSERTIONS
-- ============================================================================

DO $$
DECLARE
    wrong_owner_count INTEGER;
BEGIN
    -- All application tables must be owned by atlas_migrator.
    SELECT COUNT(*)
    INTO wrong_owner_count
    FROM pg_tables
    WHERE schemaname = 'public'
      AND tablename NOT LIKE 'pg\_%'
      AND tableowner <> 'atlas_migrator';

    IF wrong_owner_count > 0 THEN
        RAISE EXCEPTION
            'Some public tables are not owned by atlas_migrator';
    END IF;

    -- consume_ingestion_tokens must be owned by atlas_migrator.
    IF EXISTS (
        SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n
            ON n.oid = p.pronamespace
        JOIN pg_roles r
            ON r.oid = p.proowner
        WHERE n.nspname = 'public'
          AND p.proname = 'consume_ingestion_tokens'
          AND r.rolname <> 'atlas_migrator'
    ) THEN
        RAISE EXCEPTION
            'consume_ingestion_tokens has an unexpected owner';
    END IF;

    -- consume_ingestion_tokens must remain SECURITY INVOKER.
    IF EXISTS (
        SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n
            ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname = 'consume_ingestion_tokens'
          AND p.prosecdef
    ) THEN
        RAISE EXCEPTION
            'consume_ingestion_tokens must remain SECURITY INVOKER';
    END IF;

    -- All ten SECURITY DEFINER functions must have the restricted owner.
    IF EXISTS (
        SELECT 1
        FROM pg_proc p
        JOIN pg_namespace n
            ON n.oid = p.pronamespace
        JOIN pg_roles r
            ON r.oid = p.proowner
        WHERE n.nspname = 'public'
          AND p.proname IN (
              'lookup_api_key_for_ingestion',
              'lookup_legacy_project_for_ingestion',
              'transfer_organization_ownership',
              'update_organization_member_role',
              'current_user_owns_org',
              'current_user_is_org_member',
              'current_tenant_owns_project',
              'current_user_is_org_admin_or_owner',
              'is_canonical_org_owner_membership',
              'accept_organization_invitation'
          )
          AND (
              NOT p.prosecdef
              OR r.rolname <> 'atlas_function_owner'
          )
    ) THEN
        RAISE EXCEPTION
            'A SECURITY DEFINER function has an unexpected owner or security mode';
    END IF;

    -- Ops must not have direct SELECT access to sensitive tables.
    IF has_table_privilege(
        'atlas_ops',
        'public.api_keys',
        'SELECT'
    ) OR has_table_privilege(
        'atlas_ops',
        'public.invitations',
        'SELECT'
    ) OR has_table_privilege(
        'atlas_ops',
        'public.ingestion_idempotency_keys',
        'SELECT'
    ) OR has_table_privilege(
        'atlas_ops',
        'public.ingestion_rate_limit_buckets',
        'SELECT'
    ) OR has_table_privilege(
        'atlas_ops',
        'public.ingestion_token_buckets',
        'SELECT'
    ) OR has_table_privilege(
        'atlas_ops',
        'public.auth_rate_limits',
        'SELECT'
    ) OR has_table_privilege(
        'atlas_ops',
        'public.verification_tokens',
        'SELECT'
    ) THEN
        RAISE EXCEPTION
            'atlas_ops must not have SELECT access to sensitive tenant tables';
    END IF;

    IF has_table_privilege(
        'atlas_ops',
        'public.audit_logs',
        'SELECT'
    ) THEN
        RAISE EXCEPTION
            'atlas_ops must not have SELECT access to audit_logs';
    END IF;

    -- Function owner must not have access to ingestion token buckets.
    IF has_table_privilege(
        'atlas_function_owner',
        'public.ingestion_token_buckets',
        'SELECT'
    ) THEN
        RAISE EXCEPTION
            'atlas_function_owner must not have SELECT access to ingestion_token_buckets';
    END IF;

    -- App must have zero access to Prisma migration metadata table.
    IF has_table_privilege(
        'atlas_app',
        'public."_prisma_migrations"',
        'SELECT'
    ) OR has_table_privilege(
        'atlas_app',
        'public."_prisma_migrations"',
        'INSERT'
    ) OR has_table_privilege(
        'atlas_app',
        'public."_prisma_migrations"',
        'UPDATE'
    ) OR has_table_privilege(
        'atlas_app',
        'public."_prisma_migrations"',
        'DELETE'
    ) THEN
        RAISE EXCEPTION
            'atlas_app must not have any privilege on _prisma_migrations';
    END IF;

    IF has_table_privilege(
        'atlas_ops',
        'public.audit_logs',
        'SELECT'
    ) THEN
        RAISE EXCEPTION
            'atlas_ops must not have SELECT access to audit_logs';
    END IF;

    -- Ops must not have write access to audit logs.
    IF has_table_privilege(
        'atlas_ops',
        'public.audit_logs',
        'UPDATE'
    ) OR has_table_privilege(
        'atlas_ops',
        'public.audit_logs',
        'DELETE'
    ) THEN
        RAISE EXCEPTION
            'atlas_ops audit_logs access must remain INSERT-only';
    END IF;

    -- App must not read, update, or delete audit logs.
    IF has_table_privilege(
        'atlas_app',
        'public.audit_logs',
        'SELECT'
    ) OR has_table_privilege(
        'atlas_app',
        'public.audit_logs',
        'UPDATE'
    ) OR has_table_privilege(
        'atlas_app',
        'public.audit_logs',
        'DELETE'
    ) THEN
        RAISE EXCEPTION
            'atlas_app audit_logs access must remain INSERT-only';
    END IF;
END $$;

-- ============================================================================
-- END OF TIER 3 NORMALIZATION
-- ============================================================================
