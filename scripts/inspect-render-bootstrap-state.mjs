import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { parseRenderTlsConnectionConfig } from './render-pg-connection.mjs';

const { Client } = pg;

const TARGET_MIGRATION = '20261112090000_phase3_retention_query_index';
const TARGET_INDEX_NAME = 'AnalyticsEvent_projectId_userId_createdAt_idx';

function listRepoMigrations() {
  const migrationsDir = path.resolve(process.cwd(), 'prisma', 'migrations');
  return fs
    .readdirSync(migrationsDir)
    .filter((d) => fs.statSync(path.join(migrationsDir, d)).isDirectory())
    .sort();
}

function redactPotentialSecrets(text) {
  if (!text) return '';
  return text.replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, '[REDACTED_POSTGRES_URL]');
}

async function inspectRenderBootstrapState() {
  const config = parseRenderTlsConnectionConfig(
    process.env.DATABASE_URL_MIGRATION,
    'atlas-render-inspect-bootstrap'
  );

  const repoMigrations = listRepoMigrations();
  const targetSqlPath = path.resolve(
    process.cwd(),
    'prisma',
    'migrations',
    TARGET_MIGRATION,
    'migration.sql'
  );
  const targetSql = fs.existsSync(targetSqlPath)
    ? fs.readFileSync(targetSqlPath, 'utf8').trim()
    : '';

  const client = new Client(config);
  let connected = false;

  console.log('================================================================');
  console.log('ATLAS ANALYTICS: READ-ONLY RENDER BOOTSTRAP RECOVERY AUDIT');
  console.log('================================================================');
  console.log(`Target: ${config.host}:${config.port}/${config.database} (TLS verified)`);

  let appliedNames = [];
  let failedRows = [];
  let targetRow = null;
  let indexInfo = null;
  let auditLogsTableExists = false;
  let orgStatusColumnExists = false;

  try {
    await client.connect();
    connected = true;

    const metaRes = await client.query(`
      SELECT
        current_database() AS database_name,
        current_user AS executor_role,
        current_setting('server_version') AS server_version;
    `);
    const meta = metaRes.rows[0];
    console.log(
      `[PASS] Database connectivity verified (${meta.database_name} as ${meta.executor_role}, PG ${meta.server_version})`
    );
    console.log('----------------------------------------------------------------');

    // 1. Inspect public."_prisma_migrations"
    const pmExistsRes = await client.query(`
      SELECT to_regclass('public."_prisma_migrations"') IS NOT NULL AS exists;
    `);
    const hasPrismaMigrations = Boolean(pmExistsRes.rows[0]?.exists);

    console.log(`public."_prisma_migrations" exists: ${hasPrismaMigrations}`);

    if (hasPrismaMigrations) {
      const migRowsRes = await client.query(`
        SELECT
          migration_name,
          started_at,
          finished_at,
          rolled_back_at,
          applied_steps_count,
          logs
        FROM public."_prisma_migrations"
        ORDER BY started_at ASC, migration_name ASC;
      `);

      console.log(`Total _prisma_migrations rows: ${migRowsRes.rows.length}`);
      for (const row of migRowsRes.rows) {
        const finishedStr = row.finished_at ? new Date(row.finished_at).toISOString() : 'NULL';
        const rolledBackStr = row.rolled_back_at ? new Date(row.rolled_back_at).toISOString() : 'NULL';
        const logsPreview = row.logs ? redactPotentialSecrets(String(row.logs)).replace(/\s+/g, ' ').slice(0, 160) : 'NULL';
        console.log(
          `  - ${row.migration_name} | finished_at=${finishedStr} | rolled_back_at=${rolledBackStr} | logs=${logsPreview}`
        );

        if (row.finished_at && !row.rolled_back_at) {
          appliedNames.push(row.migration_name);
        } else if (!row.finished_at && !row.rolled_back_at) {
          failedRows.push(row);
        }

        if (row.migration_name === TARGET_MIGRATION) {
          targetRow = row;
        }
      }
    }

    const appliedSet = new Set(appliedNames);
    const pendingRepoMigrations = repoMigrations.filter((m) => !appliedSet.has(m));

    console.log('----------------------------------------------------------------');
    console.log(`Applied migrations (${appliedNames.length}/${repoMigrations.length}):`);
    console.log(`  ${appliedNames.join(', ') || '(none)'}`);
    console.log(`Pending/unrecorded repo migrations (${pendingRepoMigrations.length}):`);
    console.log(`  ${pendingRepoMigrations.join(', ') || '(none)'}`);

    // 2. Inspect actual index/object state for 20261112090000_phase3_retention_query_index
    console.log('----------------------------------------------------------------');
    console.log(`Expected SQL in ${TARGET_MIGRATION}/migration.sql:`);
    console.log(`  ${targetSql.replace(/\s+/g, ' ')}`);

    const idxRes = await client.query(
      `
      SELECT
        n.nspname AS schema_name,
        t.relname AS table_name,
        c.relname AS index_name,
        i.indisvalid,
        i.indisready,
        i.indislive,
        pg_catalog.pg_get_indexdef(c.oid) AS index_def
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n
        ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_index i
        ON i.indexrelid = c.oid
      JOIN pg_catalog.pg_class t
        ON t.oid = i.indrelid
      WHERE n.nspname = 'public'
        AND c.relkind = 'i'
        AND c.relname = $1;
      `,
      [TARGET_INDEX_NAME]
    );

    indexInfo = idxRes.rows[0] || null;
    if (indexInfo) {
      console.log(
        `Index "${TARGET_INDEX_NAME}" present: YES | valid=${indexInfo.indisvalid} | ready=${indexInfo.indisready} | live=${indexInfo.indislive}`
      );
      console.log(`  Actual indexdef: ${indexInfo.index_def}`);
    } else {
      console.log(`Index "${TARGET_INDEX_NAME}" present: NO`);
    }

    // Check subsequent migration (20261112100000) objects to detect any partial advancement
    const nextCheckRes = await client.query(`
      SELECT
        to_regclass('public.audit_logs') IS NOT NULL AS audit_logs_exists,
        EXISTS (
          SELECT 1
          FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = 'Organization'
            AND column_name = 'status'
        ) AS org_status_exists;
    `);
    auditLogsTableExists = Boolean(nextCheckRes.rows[0]?.audit_logs_exists);
    orgStatusColumnExists = Boolean(nextCheckRes.rows[0]?.org_status_exists);
    console.log(
      `Next migration (20261112100000) objects: Organization.status=${orgStatusColumnExists}, public.audit_logs=${auditLogsTableExists}`
    );
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? ` (${err.code})` : '';
    const msg = err instanceof Error ? redactPotentialSecrets(err.message) : 'Unknown error';
    console.error(`[FAIL] Database connectivity/inspection failed${code}: ${msg}`);
    process.exitCode = 1;
    return;
  } finally {
    if (connected) {
      await client.end();
    }
  }

  // 3. Read-only Prisma migrate status check (never modifies DB)
  console.log('----------------------------------------------------------------');
  console.log('Running read-only: npx prisma migrate status --config prisma7.config.ts');
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const statusRes = spawnSync(
    npxBin,
    ['prisma', 'migrate', 'status', '--config', 'prisma7.config.ts'],
    {
      cwd: process.cwd(),
      env: process.env,
      encoding: 'utf8',
      shell: process.platform === 'win32',
    }
  );
  console.log(`prisma migrate status exit code: ${statusRes.status}`);
  if (statusRes.stdout) {
    console.log(redactPotentialSecrets(statusRes.stdout).trimEnd());
  }
  if (statusRes.stderr) {
    console.error(redactPotentialSecrets(statusRes.stderr).trimEnd());
  }

  // 4. Evidence-based summary & safe next step
  console.log('================================================================');
  console.log('RECOVERY AUDIT ASSESSMENT');
  console.log('================================================================');

  const isTargetRecordedApplied = Boolean(targetRow?.finished_at && !targetRow?.rolled_back_at);
  console.log(`Target (${TARGET_MIGRATION}) recorded as applied: ${isTargetRecordedApplied}`);

  if (failedRows.length > 0) {
    console.log(
      `Failed/unfinished _prisma_migrations rows: ${failedRows.map((r) => r.migration_name).join(', ')}`
    );
  }

  if (indexInfo && !indexInfo.indisvalid) {
    console.log('Partial state detected: CONCURRENT index exists with indisvalid=false.');
    console.log(
      `Safe next action (after verifying no active CREATE INDEX session): DROP INDEX CONCURRENTLY IF EXISTS public."${TARGET_INDEX_NAME}"; then re-run npm run db:render:bootstrap.`
    );
    process.exitCode = 1;
    return;
  }

  if (indexInfo && indexInfo.indisvalid && !isTargetRecordedApplied && !targetRow) {
    console.log(
      'Diagnosis: Bootstrap executed 20261112090000 SQL (valid index created) and disconnected before prisma migrate resolve --applied.'
    );
    console.log(
      `Safe next recovery command:\n  npx prisma migrate resolve --applied ${TARGET_MIGRATION} --config prisma7.config.ts\n  npm run db:render:bootstrap`
    );
  } else if (!indexInfo && !targetRow) {
    console.log(
      'Diagnosis: Bootstrap stopped before executing 20261112090000 SQL.'
    );
    console.log('Safe next recovery command:\n  npm run db:render:bootstrap');
  } else if (isTargetRecordedApplied) {
    console.log('Diagnosis: 20261112090000 is already cleanly recorded as applied.');
    console.log(
      appliedNames.length === repoMigrations.length
        ? 'All repository migrations are applied. Proceed with Tier 3 normalization (`npm run db:tier3`).'
        : 'Safe next recovery command:\n  npm run db:render:bootstrap'
    );
  } else {
    console.log(
      'Diagnosis: Mixed/unfinished _prisma_migrations state detected; review the rows above before acting.'
    );
    process.exitCode = 1;
  }
}

inspectRenderBootstrapState().catch((error) => {
  const code = error && typeof error === 'object' && 'code' in error ? ` (${error.code})` : '';
  const msg = error instanceof Error ? redactPotentialSecrets(error.message) : 'Unknown error';
  console.error(`[INSPECT BOOTSTRAP ERROR${code}]: ${msg}`);
  process.exitCode = 1;
});
