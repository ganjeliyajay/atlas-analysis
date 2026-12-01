
import pg from 'pg';
import { assertApprovedDatabaseTarget } from './db-mutation-safety.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { Client } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ACCEPTED_CONFIRMATIONS = new Set([
  'I_HAVE_SELECTED_A_DISPOSABLE_NEON_BRANCH',
  'I_CONFIRM_MANAGED_POSTGRES_PROVISIONING',
]);

function getRequiredSecret(name) {
  const value = process.env[name];

  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

function getRequiredValue(name) {
  const value = process.env[name];

  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value.trim();
}

function printPostgresError(error) {
  console.error('==============================================');
  console.error('POSTGRESQL ERROR DIAGNOSTICS');
  console.error('==============================================');

  console.error('Message:', error.message ?? 'N/A');
  console.error('Error code:', error.code ?? 'N/A');
  console.error('Severity:', error.severity ?? 'N/A');
  console.error('Detail:', error.detail ?? 'N/A');
  console.error('Hint:', error.hint ?? 'N/A');
  console.error('Where:', error.where ?? 'N/A');
  console.error('Schema:', error.schema ?? 'N/A');
  console.error('Table:', error.table ?? 'N/A');
  console.error('Column:', error.column ?? 'N/A');
  console.error('Constraint:', error.constraint ?? 'N/A');
  console.error('Position:', error.position ?? 'N/A');
  console.error('Internal position:', error.internalPosition ?? 'N/A');
  console.error('Internal query:', error.internalQuery ?? 'N/A');
  console.error('File:', error.file ?? 'N/A');
  console.error('Line:', error.line ?? 'N/A');
  console.error('Routine:', error.routine ?? 'N/A');

  console.error('==============================================');
}

async function runTier1Provisioning() {
  const connectionUrl = getRequiredSecret(
    'DATABASE_URL_MIGRATION'
  );

  const expectedDatabase = getRequiredValue(
    'ATLAS_EXPECTED_DATABASE'
  );

  const allowRemote = process.env.ATLAS_ALLOW_REMOTE_DB === 'true';
  const expectedHost = process.env.ATLAS_EXPECTED_HOST?.trim() || '';

  assertApprovedDatabaseTarget(
    connectionUrl,
    expectedDatabase,
    'DATABASE_URL_MIGRATION',
    { allowRemote, expectedHost }
  );

  const confirmation = getRequiredValue(
    'ATLAS_TIER1_CONFIRM'
  );

  if (!ACCEPTED_CONFIRMATIONS.has(confirmation)) {
    throw new Error(
      'Provisioning blocked: explicit ATLAS_TIER1_CONFIRM acknowledgment is missing.'
    );
  }

  const migratorPassword = getRequiredSecret(
    'ATLAS_MIGRATOR_PASSWORD'
  );

  const appPassword = getRequiredSecret(
    'ATLAS_APP_PASSWORD'
  );

  const opsPassword = getRequiredSecret(
    'ATLAS_OPS_PASSWORD'
  );

  const sqlTemplatePath = path.join(
    __dirname,
    'db-tier1-provision-roles.sql'
  );

  if (!fs.existsSync(sqlTemplatePath)) {
    throw new Error(
      `Tier 1 SQL file not found: ${sqlTemplatePath}`
    );
  }

  const sql = fs.readFileSync(sqlTemplatePath, 'utf8');

  if (!sql.trim()) {
    throw new Error('Tier 1 SQL file is empty.');
  }

  const requiredSettings = [
    'atlas.migrator_password',
    'atlas.app_password',
    'atlas.ops_password',
  ];

  for (const setting of requiredSettings) {
    if (!sql.includes(setting)) {
      throw new Error(
        `SQL template is missing required setting: ${setting}`
      );
    }
  }

  const client = new Client({
    connectionString: connectionUrl,
    connectionTimeoutMillis: 15000,
    application_name: 'atlas-tier1-provisioning',
  });

  let connected = false;

  try {
    await client.connect();
    connected = true;

    const sessionResult = await client.query(`
      SELECT
        current_database() AS database_name,
        current_user AS executor_role,
        session_user AS session_role,
        current_setting('server_version') AS postgres_version
    `);

    const session = sessionResult.rows[0];

    if (session.database_name !== expectedDatabase) {
      throw new Error(
        `Database mismatch. Expected "${expectedDatabase}", connected to "${session.database_name}".`
      );
    }

    if (session.executor_role !== session.session_role) {
      throw new Error(
        'Session role and executor role differ. Provisioning refused.'
      );
    }

    const forbiddenRoles = [
      'atlas_app',
      'atlas_ops',
      'atlas_migrator',
      'atlas_function_owner',
    ];

    if (forbiddenRoles.includes(session.executor_role)) {
      throw new Error(
        `Provisioning refused for role: ${session.executor_role}`
      );
    }

    const permissionResult = await client.query(`
      SELECT
        rolsuper,
        rolcreaterole
      FROM pg_roles
      WHERE rolname = current_user
    `);

    const permissions = permissionResult.rows[0];

    if (
      !permissions ||
      (!permissions.rolsuper && !permissions.rolcreaterole)
    ) {
      throw new Error(
        'Executor does not have CREATEROLE or SUPERUSER permission.'
      );
    }

    await client.query(
      `
        SELECT
          set_config($1, $2, false),
          set_config($3, $4, false),
          set_config($5, $6, false)
      `,
      [
        'atlas.migrator_password',
        migratorPassword,
        'atlas.app_password',
        appPassword,
        'atlas.ops_password',
        opsPassword,
      ]
    );

    try {
      await client.query(sql);
    } catch (sqlError) {

      printPostgresError(sqlError);

      if (sqlError.position) {
        const position = Number(sqlError.position);
        const start = Math.max(0, position - 150);
        const end = Math.min(sql.length, position + 150);
      }

      throw sqlError;
    }
  } catch (error) {

    if (error.code) {
      console.error('PostgreSQL error code:', error.code);
    }

    throw error;

  } finally {
    if (connected) {
      await client.end();
    }
  }
}

runTier1Provisioning().catch((error) => {
  if (!error.code) {
    console.error('Runner error:', error.message);
  }

  process.exitCode = 1;
});
