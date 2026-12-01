
-- ============================================================================
-- ATLAS ANALYTICS: TIER 1 DBA ROLE PROVISIONING
-- PostgreSQL 16+ / Render Managed PostgreSQL / Local / CI
--
-- Required session settings:
--   atlas.migrator_password
--   atlas.app_password
--   atlas.ops_password
--
-- Run only through db-tier1-provision-roles.mjs.
-- ============================================================================

BEGIN;

-- 1. Validate credentials and executor permissions
DO $$
DECLARE
  executor_is_admin BOOLEAN;
BEGIN
  IF NULLIF(current_setting('atlas.migrator_password', true), '') IS NULL
     OR NULLIF(current_setting('atlas.app_password', true), '') IS NULL
     OR NULLIF(current_setting('atlas.ops_password', true), '') IS NULL
  THEN
    RAISE EXCEPTION
      'Missing required ATLAS password session settings.';
  END IF;

  SELECT rolsuper OR rolcreaterole
  INTO executor_is_admin
  FROM pg_roles
  WHERE rolname = current_user;

  IF NOT COALESCE(executor_is_admin, FALSE) THEN
    RAISE EXCEPTION
      'Executor role % must have CREATEROLE or SUPERUSER privileges to provision least-privilege ATLAS roles.',
      current_user;
  END IF;
END
$$;

-- 2. Create atlas_migrator if it does not exist
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'atlas_migrator'
  ) THEN
    CREATE ROLE atlas_migrator;
  END IF;
END
$$;

-- 3. Configure atlas_migrator (avoid NOCREATEDB/NOBYPASSRLS unless needed so non-superuser CREATEROLE hosts succeed)
DO $$
DECLARE
  password_value TEXT;
  exec_has_createdb BOOLEAN;
  exec_has_bypassrls BOOLEAN;
  target_has_createdb BOOLEAN;
  target_has_bypassrls BOOLEAN;
BEGIN
  password_value := current_setting('atlas.migrator_password');

  EXECUTE format(
    'ALTER ROLE atlas_migrator
       WITH LOGIN PASSWORD %L
       NOCREATEROLE NOINHERIT',
    password_value
  );

  SELECT rolsuper OR rolcreatedb, rolsuper OR rolbypassrls
  INTO exec_has_createdb, exec_has_bypassrls
  FROM pg_roles WHERE rolname = current_user;

  SELECT rolcreatedb, rolbypassrls
  INTO target_has_createdb, target_has_bypassrls
  FROM pg_roles WHERE rolname = 'atlas_migrator';

  IF target_has_createdb THEN
    IF NOT exec_has_createdb THEN
      RAISE EXCEPTION 'atlas_migrator has CREATEDB and executor % lacks CREATEDB to revoke it.', current_user;
    END IF;
    ALTER ROLE atlas_migrator WITH NOCREATEDB;
  END IF;

  IF target_has_bypassrls THEN
    IF NOT exec_has_bypassrls THEN
      RAISE EXCEPTION 'atlas_migrator has BYPASSRLS and executor % lacks BYPASSRLS to revoke it.', current_user;
    END IF;
    ALTER ROLE atlas_migrator WITH NOBYPASSRLS;
  END IF;
END
$$;

-- 4. Create atlas_app if it does not exist
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'atlas_app'
  ) THEN
    CREATE ROLE atlas_app;
  END IF;
END
$$;

-- Configure atlas_app
DO $$
DECLARE
  password_value TEXT;
  exec_has_createdb BOOLEAN;
  exec_has_bypassrls BOOLEAN;
  target_has_createdb BOOLEAN;
  target_has_bypassrls BOOLEAN;
BEGIN
  password_value := current_setting('atlas.app_password');

  EXECUTE format(
    'ALTER ROLE atlas_app
       WITH LOGIN PASSWORD %L
       NOCREATEROLE NOINHERIT',
    password_value
  );

  SELECT rolsuper OR rolcreatedb, rolsuper OR rolbypassrls
  INTO exec_has_createdb, exec_has_bypassrls
  FROM pg_roles WHERE rolname = current_user;

  SELECT rolcreatedb, rolbypassrls
  INTO target_has_createdb, target_has_bypassrls
  FROM pg_roles WHERE rolname = 'atlas_app';

  IF target_has_createdb THEN
    IF NOT exec_has_createdb THEN
      RAISE EXCEPTION 'atlas_app has CREATEDB and executor % lacks CREATEDB to revoke it.', current_user;
    END IF;
    ALTER ROLE atlas_app WITH NOCREATEDB;
  END IF;

  IF target_has_bypassrls THEN
    IF NOT exec_has_bypassrls THEN
      RAISE EXCEPTION 'atlas_app has BYPASSRLS and executor % lacks BYPASSRLS to revoke it.', current_user;
    END IF;
    ALTER ROLE atlas_app WITH NOBYPASSRLS;
  END IF;
END
$$;

-- 5. Create atlas_ops if it does not exist
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles WHERE rolname = 'atlas_ops'
  ) THEN
    CREATE ROLE atlas_ops;
  END IF;
END
$$;

-- Configure atlas_ops
DO $$
DECLARE
  password_value TEXT;
  exec_has_createdb BOOLEAN;
  exec_has_bypassrls BOOLEAN;
  target_has_createdb BOOLEAN;
  target_has_bypassrls BOOLEAN;
BEGIN
  password_value := current_setting('atlas.ops_password');

  EXECUTE format(
    'ALTER ROLE atlas_ops
       WITH LOGIN PASSWORD %L
       NOCREATEROLE NOINHERIT',
    password_value
  );

  SELECT rolsuper OR rolcreatedb, rolsuper OR rolbypassrls
  INTO exec_has_createdb, exec_has_bypassrls
  FROM pg_roles WHERE rolname = current_user;

  SELECT rolcreatedb, rolbypassrls
  INTO target_has_createdb, target_has_bypassrls
  FROM pg_roles WHERE rolname = 'atlas_ops';

  IF target_has_createdb THEN
    IF NOT exec_has_createdb THEN
      RAISE EXCEPTION 'atlas_ops has CREATEDB and executor % lacks CREATEDB to revoke it.', current_user;
    END IF;
    ALTER ROLE atlas_ops WITH NOCREATEDB;
  END IF;

  IF target_has_bypassrls THEN
    IF NOT exec_has_bypassrls THEN
      RAISE EXCEPTION 'atlas_ops has BYPASSRLS and executor % lacks BYPASSRLS to revoke it.', current_user;
    END IF;
    ALTER ROLE atlas_ops WITH NOBYPASSRLS;
  END IF;
END
$$;

-- 6. Create and configure atlas_function_owner
DO $$
DECLARE
  exec_has_createdb BOOLEAN;
  exec_has_bypassrls BOOLEAN;
  target_has_createdb BOOLEAN;
  target_has_bypassrls BOOLEAN;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'atlas_function_owner'
  ) THEN
    CREATE ROLE atlas_function_owner;
  END IF;

  EXECUTE '
    ALTER ROLE atlas_function_owner
    WITH NOLOGIN NOCREATEROLE NOINHERIT
  ';

  SELECT rolsuper OR rolcreatedb, rolsuper OR rolbypassrls
  INTO exec_has_createdb, exec_has_bypassrls
  FROM pg_roles WHERE rolname = current_user;

  SELECT rolcreatedb, rolbypassrls
  INTO target_has_createdb, target_has_bypassrls
  FROM pg_roles WHERE rolname = 'atlas_function_owner';

  IF target_has_createdb THEN
    IF NOT exec_has_createdb THEN
      RAISE EXCEPTION 'atlas_function_owner has CREATEDB and executor % lacks CREATEDB to revoke it.', current_user;
    END IF;
    ALTER ROLE atlas_function_owner WITH NOCREATEDB;
  END IF;

  IF target_has_bypassrls THEN
    IF NOT exec_has_bypassrls THEN
      RAISE EXCEPTION 'atlas_function_owner has BYPASSRLS and executor % lacks BYPASSRLS to revoke it.', current_user;
    END IF;
    ALTER ROLE atlas_function_owner WITH NOBYPASSRLS;
  END IF;
END
$$;

-- 7. Configure UTC timezone
ALTER ROLE atlas_migrator SET timezone = 'UTC';
ALTER ROLE atlas_app SET timezone = 'UTC';
ALTER ROLE atlas_ops SET timezone = 'UTC';

-- 8. Grant required role memberships to provisioning executor
DO $$
DECLARE
  executor_role TEXT := current_user;
BEGIN
  IF executor_role IN (
    'atlas_migrator',
    'atlas_app',
    'atlas_ops',
    'atlas_function_owner'
  ) THEN
    RAISE EXCEPTION
      'Invalid provisioning executor role: %',
      executor_role;
  END IF;

  EXECUTE format(
    'GRANT atlas_migrator TO %I',
    executor_role
  );

  EXECUTE format(
    'GRANT atlas_function_owner TO %I',
    executor_role
  );
END
$$;

-- 9. Grant database connection privileges
DO $$
BEGIN
  EXECUTE format(
    'GRANT CONNECT ON DATABASE %I
     TO atlas_migrator, atlas_app, atlas_ops',
    current_database()
  );
END
$$;

-- 10. Transfer public schema ownership
DO $$
DECLARE
  had_create_privilege BOOLEAN;
  database_name TEXT := current_database();
BEGIN
  SELECT has_database_privilege(
    'atlas_migrator',
    database_name,
    'CREATE'
  )
  INTO had_create_privilege;

  IF NOT had_create_privilege THEN
    EXECUTE format(
      'GRANT CREATE ON DATABASE %I TO atlas_migrator',
      database_name
    );
  END IF;

  EXECUTE
    'ALTER SCHEMA public OWNER TO atlas_migrator';

  IF NOT had_create_privilege THEN
    EXECUTE format(
      'REVOKE CREATE ON DATABASE %I FROM atlas_migrator',
      database_name
    );
  END IF;
END
$$;

-- 11. Configure schema privileges
GRANT ALL ON SCHEMA public TO atlas_migrator;

GRANT USAGE ON SCHEMA public
TO atlas_app, atlas_ops, atlas_function_owner;

-- 12. Verify role attributes before commit
DO $$
DECLARE
  role_record RECORD;
BEGIN

  SELECT rolsuper, rolcreatedb, rolcreaterole,
         rolbypassrls, rolcanlogin, rolinherit
  INTO role_record
  FROM pg_roles
  WHERE rolname = 'atlas_migrator';

  IF NOT FOUND
     OR role_record.rolsuper
     OR role_record.rolcreatedb
     OR role_record.rolcreaterole
     OR role_record.rolbypassrls
     OR NOT role_record.rolcanlogin
     OR role_record.rolinherit
  THEN
    RAISE EXCEPTION
      'atlas_migrator role verification failed';
  END IF;

  SELECT rolsuper, rolcreatedb, rolcreaterole,
         rolbypassrls, rolcanlogin, rolinherit
  INTO role_record
  FROM pg_roles
  WHERE rolname = 'atlas_app';

  IF NOT FOUND
     OR role_record.rolsuper
     OR role_record.rolcreatedb
     OR role_record.rolcreaterole
     OR role_record.rolbypassrls
     OR NOT role_record.rolcanlogin
     OR role_record.rolinherit
  THEN
    RAISE EXCEPTION
      'atlas_app role verification failed';
  END IF;

  SELECT rolsuper, rolcreatedb, rolcreaterole,
         rolbypassrls, rolcanlogin, rolinherit
  INTO role_record
  FROM pg_roles
  WHERE rolname = 'atlas_ops';

  IF NOT FOUND
     OR role_record.rolsuper
     OR role_record.rolcreatedb
     OR role_record.rolcreaterole
     OR role_record.rolbypassrls
     OR NOT role_record.rolcanlogin
     OR role_record.rolinherit
  THEN
    RAISE EXCEPTION
      'atlas_ops role verification failed';
  END IF;

  SELECT rolsuper, rolcreatedb, rolcreaterole,
         rolbypassrls, rolcanlogin, rolinherit
  INTO role_record
  FROM pg_roles
  WHERE rolname = 'atlas_function_owner';

  IF NOT FOUND
     OR role_record.rolsuper
     OR role_record.rolcreatedb
     OR role_record.rolcreaterole
     OR role_record.rolbypassrls
     OR role_record.rolcanlogin
     OR role_record.rolinherit
  THEN
    RAISE EXCEPTION
      'atlas_function_owner role verification failed';
  END IF;

END
$$;

COMMIT;
