
import pg from 'pg';
import { assertApprovedDatabaseTarget } from './db-mutation-safety.mjs';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const { Client } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Exact function signatures must match the Tier 3 SQL file.
const EXPECTED_SECURITY_DEFINER_FUNCTIONS = [
  'public.lookup_api_key_for_ingestion(text,text)',
  'public.lookup_legacy_project_for_ingestion(text)',
  'public.transfer_organization_ownership(text,text)',
  'public.update_organization_member_role(text,text,text)',
  'public.current_user_owns_org(text)',
  'public.current_user_is_org_member(text)',
  'public.current_tenant_owns_project(text)',
  'public.current_user_is_org_admin_or_owner(text)',
  'public.is_canonical_org_owner_membership(text,text)',
  'public.accept_organization_invitation(text)',
];

const TENANT_RLS_TABLES = new Set([
  'Organization',
  'OrganizationMember',
  'Project',
  'AnalyticsEvent',
  'OrganizationUsage',
  'invitations',
  'api_keys',
  'ingestion_idempotency_keys',
  'ingestion_error_logs',
  'ingestion_token_buckets',
  'ingestion_rate_limit_buckets',
  'event_hourly_rollups',
  'event_daily_rollups',
]);

const REQUIRED_ROLES = [
  'atlas_migrator',
  'atlas_app',
  'atlas_ops',
  'atlas_function_owner',
];

async function runTier3Normalization() {
  // Require the dedicated migration connection.
  const connectionUrl = process.env.DATABASE_URL_MIGRATION;

  if (!connectionUrl) {
    throw new Error(
      '[TIER 3 ERROR] DATABASE_URL_MIGRATION is required. ' +
      'DATABASE_URL_ADMIN and DATABASE_URL fallbacks are not permitted.'
    );
  }

  const expectedDatabase = process.env.ATLAS_EXPECTED_DATABASE?.trim();

  if (!expectedDatabase) {
    throw new Error('[TIER 3 ERROR] ATLAS_EXPECTED_DATABASE is required.');
  }

  const allowRemote = process.env.ATLAS_ALLOW_REMOTE_DB === 'true';
  const expectedHost = process.env.ATLAS_EXPECTED_HOST?.trim() || '';

  assertApprovedDatabaseTarget(
    connectionUrl,
    expectedDatabase,
    'DATABASE_URL_MIGRATION',
    { allowRemote, expectedHost }
  );

  const sqlPath = path.join(
    __dirname,
    'db-tier3-normalize-ownership.sql'
  );

  if (!fs.existsSync(sqlPath)) {
    throw new Error(`[TIER 3 ERROR] SQL file not found: ${sqlPath}`);
  }

  const sql = fs.readFileSync(sqlPath, 'utf8');

  const client = new Client({
    connectionString: connectionUrl,
    connectionTimeoutMillis: 15000,
    application_name: 'atlas-tier3-normalization',
  });

  let transactionStarted = false;

  try {
    await client.connect();

    console.log('================================================================');
    console.log('ATLAS ANALYTICS: TIER 3 OWNERSHIP & PRIVILEGE NORMALIZATION');
    console.log('================================================================');

    // All SQL changes and assertions run in one transaction.
    await client.query('BEGIN');
    transactionStarted = true;

    console.log('Applying Tier 3 SQL normalization...');

    await client.query(sql);

    console.log('Executing Tier 3 security assertions...');

    // 1. Verify role attributes.
    const rolesResult = await client.query(`
      SELECT rolname, rolsuper, rolcanlogin, rolbypassrls, rolinherit
      FROM pg_roles
      WHERE rolname = ANY($1::text[]);
    `, [REQUIRED_ROLES]);

    const rolesMap = new Map(
      rolesResult.rows.map((role) => [role.rolname, role])
    );

    for (const roleName of REQUIRED_ROLES) {
      const role = rolesMap.get(roleName);

      if (!role) {
        throw new Error(
          `[ASSERTION FAILED] Required role "${roleName}" is missing.`
        );
      }

      if (role.rolsuper) {
        throw new Error(
          `[ASSERTION FAILED] "${roleName}" must not be SUPERUSER.`
        );
      }

      if (role.rolinherit) {
        throw new Error(
          `[ASSERTION FAILED] "${roleName}" must have NOINHERIT.`
        );
      }

      if (roleName === 'atlas_function_owner') {
        if (role.rolcanlogin || role.rolbypassrls) {
          throw new Error(
            '[ASSERTION FAILED] atlas_function_owner must have NOLOGIN, NOINHERIT, and NOBYPASSRLS.'
          );
        }
      } else {
        if (!role.rolcanlogin || role.rolbypassrls) {
          throw new Error(
            `[ASSERTION FAILED] ${roleName} must have LOGIN and NOBYPASSRLS.`
          );
        }
      }
    }

    console.log('  ✓ Database role attributes verified.');

    // 2. Verify public table ownership and tenant RLS.
    const tablesResult = await client.query(`
      SELECT
        c.relname AS tablename,
        owner_role.rolname AS tableowner,
        c.relrowsecurity AS rowsecurity,
        c.relforcerowsecurity AS forcerowsecurity
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_roles owner_role ON owner_role.oid = c.relowner
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
      ORDER BY c.relname;
    `);

    for (const row of tablesResult.rows) {
      if (row.tableowner !== 'atlas_migrator') {
        throw new Error(
          `[ASSERTION FAILED] Table "${row.tablename}" owner is ` +
          `"${row.tableowner}", expected "atlas_migrator".`
        );
      }

      if (TENANT_RLS_TABLES.has(row.tablename)) {
        if (!row.rowsecurity) {
          throw new Error(
            `[ASSERTION FAILED] RLS is not enabled on "${row.tablename}".`
          );
        }
        if (!row.forcerowsecurity) {
          throw new Error(
            `[ASSERTION FAILED] RLS is not forced on "${row.tablename}".`
          );
        }
      }
    }

    console.log(
      `  ✓ Table ownership, RLS, and FORCE RLS verified (${tablesResult.rows.length} tables).`
    );

    // 3. Verify sequence ownership.
    const sequencesResult = await client.query(`
      SELECT
        c.relname AS sequence_name,
        r.rolname AS owner
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_roles r ON r.oid = c.relowner
      WHERE n.nspname = 'public'
        AND c.relkind = 'S';
    `);

    for (const sequence of sequencesResult.rows) {
      if (sequence.owner !== 'atlas_migrator') {
        throw new Error(
          `[ASSERTION FAILED] Sequence "${sequence.sequence_name}" ` +
          `owner is "${sequence.owner}", expected "atlas_migrator".`
        );
      }
    }

    console.log(
      `  ✓ Sequence ownership verified (${sequencesResult.rows.length} sequences).`
    );

    // 4. Verify exact SECURITY DEFINER function signatures and ownership.
    const functionsResult = await client.query(`
      SELECT
        expected.signature,
        p.oid,
        p.proname,
        r.rolname AS owner,
        p.prosecdef AS is_security_definer
      FROM unnest($1::text[]) AS expected(signature)
      LEFT JOIN pg_proc p
        ON p.oid = to_regprocedure(expected.signature)
      LEFT JOIN pg_roles r
        ON r.oid = p.proowner;
    `, [EXPECTED_SECURITY_DEFINER_FUNCTIONS]);

    for (const fn of functionsResult.rows) {
      if (!fn.oid) {
        throw new Error(
          `[ASSERTION FAILED] Expected function not found: ${fn.signature}`
        );
      }

      if (fn.owner !== 'atlas_function_owner') {
        throw new Error(
          `[ASSERTION FAILED] ${fn.signature} owner is "${fn.owner}", ` +
          'expected "atlas_function_owner".'
        );
      }

      if (!fn.is_security_definer) {
        throw new Error(
          `[ASSERTION FAILED] ${fn.signature} must be SECURITY DEFINER.`
        );
      }
    }

    console.log(
      '  ✓ All 10 SECURITY DEFINER functions verified by exact signature.'
    );

    // 5. Verify consume_ingestion_tokens as SECURITY INVOKER.
    const tokenFunctionResult = await client.query(`
      SELECT
        p.prosecdef AS is_security_definer,
        r.rolname AS owner
      FROM pg_proc p
      JOIN pg_roles r ON r.oid = p.proowner
      WHERE p.oid = to_regprocedure(
        'public.consume_ingestion_tokens(text,text,numeric,numeric,numeric)'
      );
    `);

    if (tokenFunctionResult.rows.length !== 1) {
      throw new Error(
        '[ASSERTION FAILED] consume_ingestion_tokens with the expected signature was not found.'
      );
    }

    const tokenFunction = tokenFunctionResult.rows[0];

    if (
      tokenFunction.owner !== 'atlas_migrator' ||
      tokenFunction.is_security_definer
    ) {
      throw new Error(
        '[ASSERTION FAILED] consume_ingestion_tokens must be ' +
        'owned by atlas_migrator and remain SECURITY INVOKER.'
      );
    }

    console.log(
      '  ✓ consume_ingestion_tokens ownership and SECURITY INVOKER verified.'
    );

    // 6. Verify routine execution privileges.
    const privilegeResult = await client.query(`
      SELECT
        p.oid,
        p.proname,
        has_function_privilege(
          'atlas_ops', p.oid, 'EXECUTE'
        ) AS ops_can_execute,
        has_function_privilege(
          'atlas_app', p.oid, 'EXECUTE'
        ) AS app_can_execute
      FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace;
    `);

    const expectedFunctionOids = new Set(
      functionsResult.rows.map((fn) => fn.oid.toString())
    );

    for (const routine of privilegeResult.rows) {
      if (routine.ops_can_execute) {
        throw new Error(
          `[ASSERTION FAILED] atlas_ops can execute "${routine.proname}".`
        );
      }

      if (
        expectedFunctionOids.has(routine.oid.toString()) &&
        !routine.app_can_execute
      ) {
        throw new Error(
          `[ASSERTION FAILED] atlas_app cannot execute "${routine.proname}".`
        );
      }
    }

    console.log('  ✓ Routine execution privileges verified.');

    // 7. Verify append-only audit_logs permissions.
    const auditTable = await client.query(`
      SELECT to_regclass('public.audit_logs') AS table_name;
    `);

    if (!auditTable.rows[0].table_name) {
      throw new Error(
        '[ASSERTION FAILED] public.audit_logs table does not exist.'
      );
    }

    const auditPrivileges = await client.query(`
      SELECT
        has_table_privilege(
          'atlas_app', 'public.audit_logs', 'INSERT'
        ) AS can_insert,
        has_table_privilege(
          'atlas_app', 'public.audit_logs', 'SELECT'
        ) AS can_select,
        has_table_privilege(
          'atlas_app', 'public.audit_logs', 'UPDATE'
        ) AS can_update,
        has_table_privilege(
          'atlas_app', 'public.audit_logs', 'DELETE'
        ) AS can_delete;
    `);

    const audit = auditPrivileges.rows[0];

    if (
      !audit.can_insert ||
      audit.can_select ||
      audit.can_update ||
      audit.can_delete
    ) {
      throw new Error(
        '[ASSERTION FAILED] audit_logs must allow atlas_app INSERT only.'
      );
    }

    console.log('  ✓ audit_logs append-only permissions verified for atlas_app.');

    // 8. Verify atlas_ops audit_logs permissions are strictly INSERT-only.
    const opsAuditPrivileges = await client.query(`
      SELECT
        has_table_privilege('atlas_ops', 'public.audit_logs', 'INSERT') AS can_insert,
        has_table_privilege('atlas_ops', 'public.audit_logs', 'SELECT') AS can_select,
        has_table_privilege('atlas_ops', 'public.audit_logs', 'UPDATE') AS can_update,
        has_table_privilege('atlas_ops', 'public.audit_logs', 'DELETE') AS can_delete;
    `);

    const opsAudit = opsAuditPrivileges.rows[0];
    if (
      !opsAudit.can_insert ||
      opsAudit.can_select ||
      opsAudit.can_update ||
      opsAudit.can_delete
    ) {
      throw new Error(
        '[ASSERTION FAILED] audit_logs must allow atlas_ops INSERT only.'
      );
    }

    console.log('  ✓ audit_logs append-only permissions verified for atlas_ops.');

    // 9. Verify atlas_app has ZERO access to _prisma_migrations.
    const prismaMigrationsCheck = await client.query(`
      SELECT
        has_table_privilege('atlas_app', 'public."_prisma_migrations"', 'SELECT') AS can_select,
        has_table_privilege('atlas_app', 'public."_prisma_migrations"', 'INSERT') AS can_insert,
        has_table_privilege('atlas_app', 'public."_prisma_migrations"', 'UPDATE') AS can_update,
        has_table_privilege('atlas_app', 'public."_prisma_migrations"', 'DELETE') AS can_delete;
    `);

    const pm = prismaMigrationsCheck.rows[0];
    if (pm.can_select || pm.can_insert || pm.can_update || pm.can_delete) {
      throw new Error(
        '[ASSERTION FAILED] atlas_app must have zero privileges on _prisma_migrations.'
      );
    }

    console.log('  ✓ _prisma_migrations access isolation verified for atlas_app.');

    // 10. Verify atlas_ops has ZERO access to forbidden tables.
    const forbiddenOpsTables = [
      'public.api_keys',
      'public.invitations',
      'public.ingestion_idempotency_keys',
      'public.ingestion_rate_limit_buckets',
      'public.ingestion_token_buckets',
      'public.auth_rate_limits',
      'public.verification_tokens',
    ];

    for (const table of forbiddenOpsTables) {
      const res = await client.query(
        `SELECT has_table_privilege('atlas_ops', $1, 'SELECT') AS can_select;`,
        [table]
      );
      if (res.rows[0]?.can_select) {
        throw new Error(
          `[ASSERTION FAILED] atlas_ops must not have SELECT access to ${table}.`
        );
      }
    }

    console.log('  ✓ Forbidden tenant secret tables verified inaccessible to atlas_ops.');

    // 11. Verify atlas_function_owner has ZERO access to ingestion_token_buckets.
    const fnTokenCheck = await client.query(`
      SELECT has_table_privilege('atlas_function_owner', 'public.ingestion_token_buckets', 'SELECT') AS can_select;
    `);

    if (fnTokenCheck.rows[0]?.can_select) {
      throw new Error(
        '[ASSERTION FAILED] atlas_function_owner must not have SELECT access to ingestion_token_buckets.'
      );
    }

    console.log('  ✓ ingestion_token_buckets isolation verified for atlas_function_owner.');

    // Commit only after every assertion passes.
    await client.query('COMMIT');
    transactionStarted = false;

    console.log('================================================================');
    console.log('✓ Tier 3 normalization and all security assertions passed.');
    console.log('✓ Transaction committed successfully.');
    console.log('================================================================');
  } catch (error) {
    if (transactionStarted) {
      try {
        await client.query('ROLLBACK');
        console.error('Tier 3 transaction rolled back.');
      } catch (rollbackError) {
        console.error('Rollback failed:', rollbackError.message);
      }
    }

    throw error;
  } finally {
    await client.end();
  }
}

runTier3Normalization().catch((error) => {
  console.error(
    '[TIER 3 FATAL ERROR]:',
    error.message || error
  );
  process.exitCode = 1;
});
