import pg from 'pg';
import { assertApprovedDatabaseTarget } from './db-mutation-safety.mjs';

const { Client } = pg;

async function runPreflight() {
  const connectionUrl = process.env.DATABASE_URL_MIGRATION;
  const expectedDatabase = process.env.ATLAS_EXPECTED_DATABASE?.trim();
  const allowRemote = process.env.ATLAS_ALLOW_REMOTE_DB === 'true';
  const expectedHost = process.env.ATLAS_EXPECTED_HOST?.trim() || '';

  const target = assertApprovedDatabaseTarget(
    connectionUrl,
    expectedDatabase,
    'DATABASE_URL_MIGRATION',
    { allowRemote, expectedHost }
  );

  const client = new Client({
    connectionString: connectionUrl,
    connectionTimeoutMillis: 15000,
    application_name: 'atlas-render-preflight',
  });

  await client.connect();
  try {
    const res = await client.query(`
      SELECT
        current_database() AS database_name,
        current_user AS executor_role,
        current_setting('server_version') AS server_version,
        r.rolsuper,
        r.rolcreaterole,
        r.rolcreatedb,
        r.rolbypassrls,
        has_schema_privilege(current_user, 'public', 'CREATE') AS public_create,
        pg_has_role(current_user, 'pg_database_owner', 'MEMBER') AS is_db_owner
      FROM pg_roles r
      WHERE r.rolname = current_user
    `);

    const info = res.rows[0];
    if (!info) {
      throw new Error('Could not inspect current PostgreSQL role attributes.');
    }

    console.log('================================================================');
    console.log('ATLAS ANALYTICS: RENDER POSTGRESQL PRE-FLIGHT DIAGNOSTIC');
    console.log('================================================================');
    console.log(`Target host:     ${target.hostname}:${target.port}`);
    console.log(`Database:        ${info.database_name}`);
    console.log(`Executor role:   ${info.executor_role}`);
    console.log(`PG version:      ${info.server_version}`);
    console.log(`SUPERUSER:       ${info.rolsuper}`);
    console.log(`CREATEROLE:      ${info.rolcreaterole}`);
    console.log(`CREATEDB:        ${info.rolcreatedb}`);
    console.log(`BYPASSRLS:       ${info.rolbypassrls}`);
    console.log(`public CREATE:   ${info.public_create}`);
    console.log(`DB owner:        ${info.is_db_owner}`);
    console.log('----------------------------------------------------------------');

    if (!info.rolsuper && !info.rolcreaterole) {
      console.error(
        'BLOCKED: Executor role lacks CREATEROLE and SUPERUSER.\n' +
        'ATLAS least-privilege role separation (atlas_migrator, atlas_app, atlas_ops, atlas_function_owner with NOINHERIT/NOLOGIN) requires CREATEROLE on the provisioning role.'
      );
      process.exitCode = 2;
      return;
    }

    if (!info.public_create && !info.is_db_owner && !info.rolsuper) {
      console.error(
        'BLOCKED: Executor role lacks CREATE on public schema and is not pg_database_owner.'
      );
      process.exitCode = 2;
      return;
    }

    console.log('PRE-FLIGHT PASS: Executor can provision ATLAS non-superuser NOBYPASSRLS roles.');
    console.log('================================================================');
  } finally {
    await client.end();
  }
}

runPreflight().catch((err) => {
  console.error('[PRE-FLIGHT ERROR]:', err.message || err);
  process.exitCode = 1;
});
