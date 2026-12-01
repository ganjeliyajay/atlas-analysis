-- ============================================================================
-- ATLAS ANALYTICS: DISTRIBUTED AUTH RATE LIMITING & ROUTINE HARDENING
-- Migration: 20261125090000_add_distributed_auth_rate_limiting
-- ============================================================================

-- 1. Create auth_rate_limits table for multi-instance serverless rate limiting
CREATE TABLE IF NOT EXISTS public."auth_rate_limits" (
    "key" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 1,
    "resetAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "auth_rate_limits_pkey" PRIMARY KEY ("key")
);

-- Index for window cleanup and fast lookups
CREATE INDEX IF NOT EXISTS "auth_rate_limits_resetAt_idx" ON public."auth_rate_limits"("resetAt");

-- Permissions: Only application role needs CRUD access under least-privilege
ALTER TABLE public."auth_rate_limits" OWNER TO atlas_migrator;
REVOKE ALL ON TABLE public."auth_rate_limits" FROM PUBLIC;
REVOKE ALL ON TABLE public."auth_rate_limits" FROM atlas_ops;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public."auth_rate_limits" TO atlas_app;

-- 2. Additive hardening of ingestion lookup routines (search_path = pg_catalog, revoke from ops)
CREATE OR REPLACE FUNCTION public.lookup_api_key_for_ingestion(
    p_prefix TEXT,
    p_legacy_prefix TEXT
)
RETURNS TABLE (
    id TEXT,
    "organizationId" TEXT,
    "projectId" TEXT,
    "keyPrefix" TEXT,
    "keyHash" TEXT,
    "revokedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "eventQuota" INTEGER,
    status TEXT
)
LANGUAGE SQL
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
    SELECT
        k.id,
        k."organizationId",
        k."projectId",
        k."keyPrefix",
        k."keyHash",
        k."revokedAt",
        k."expiresAt",
        o."eventQuota",
        o.status
    FROM public."api_keys" AS k
    JOIN public."Organization" AS o
        ON o.id = k."organizationId"
    WHERE
        (
            p_prefix IS NOT NULL
            AND pg_catalog.length(pg_catalog.btrim(p_prefix)) >= 12
            AND k."keyPrefix" = p_prefix
        )
        OR
        (
            p_legacy_prefix IS NOT NULL
            AND pg_catalog.length(pg_catalog.btrim(p_legacy_prefix)) >= 12
            AND k."keyPrefix" = p_legacy_prefix
        );
$$;

CREATE OR REPLACE FUNCTION public.lookup_legacy_project_for_ingestion(
    p_hash TEXT
)
RETURNS TABLE (
    id TEXT,
    "organizationId" TEXT,
    "eventQuota" INTEGER,
    status TEXT
)
LANGUAGE SQL
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
    SELECT
        p.id,
        p."organizationId",
        o."eventQuota",
        o.status
    FROM public."Project" AS p
    JOIN public."Organization" AS o
        ON o.id = p."organizationId"
    WHERE
        p_hash IS NOT NULL
        AND pg_catalog.length(pg_catalog.btrim(p_hash)) >= 16
        AND p."apiKeyHash" = p_hash;
$$;

REVOKE ALL ON FUNCTION public.lookup_api_key_for_ingestion(TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.lookup_api_key_for_ingestion(TEXT, TEXT) FROM atlas_ops;
GRANT EXECUTE ON FUNCTION public.lookup_api_key_for_ingestion(TEXT, TEXT) TO atlas_app;

REVOKE ALL ON FUNCTION public.lookup_legacy_project_for_ingestion(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.lookup_legacy_project_for_ingestion(TEXT) FROM atlas_ops;
GRANT EXECUTE ON FUNCTION public.lookup_legacy_project_for_ingestion(TEXT) TO atlas_app;
