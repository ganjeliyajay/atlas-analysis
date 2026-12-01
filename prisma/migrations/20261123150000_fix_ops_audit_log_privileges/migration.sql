-- Fix audit_logs permissions for atlas_ops

BEGIN;

-- Remove existing permissions from atlas_ops.
REVOKE ALL PRIVILEGES
ON TABLE public."audit_logs"
FROM atlas_ops;

-- Allow INSERT only.
GRANT INSERT
ON TABLE public."audit_logs"
TO atlas_ops;

-- Remove broad default privileges for future tables.
ALTER DEFAULT PRIVILEGES
FOR ROLE atlas_migrator
IN SCHEMA public
REVOKE ALL ON TABLES FROM atlas_ops;

COMMIT;