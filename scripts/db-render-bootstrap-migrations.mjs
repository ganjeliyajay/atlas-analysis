import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, URL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { assertApprovedDatabaseTarget } from './db-mutation-safety.mjs';
import { parseRenderTlsConnectionConfig } from './render-pg-connection.mjs';

const { Client } = pg;

const REQUIRED_CONFIRMATION = 'I_CONFIRM_RENDER_MIGRATION_BOOTSTRAP';
const LAST_BOOTSTRAP_MIGRATION = '20261117120000_ops_nobypassrls_policies';
const DEFAULT_CONNECT_TIMEOUT_SECONDS = 30;
const MAX_PRISMA_P1001_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = [2000, 4000];
const INSECURE_SSL_MODES = new Set(['disable', 'no-verify', 'allow']);

export function redactDatabaseUrls(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return '';
  }
  return text.replace(
    /postgres(?:ql)?:\/\/[^\s"'`<>]+/gi,
    '[REDACTED_POSTGRES_URL]'
  );
}

export function buildPrismaSafeMigrationUrl(rawUrl, options = {}) {
  const { allowLoopbackWithoutTls = false } = options;

  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error('DATABASE_URL_MIGRATION is required.');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('DATABASE_URL_MIGRATION must be a valid PostgreSQL URL.');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('DATABASE_URL_MIGRATION must use postgres:// or postgresql://.');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isLoopback =
    hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';

  const existingSslMode = parsed.searchParams.get('sslmode')?.trim().toLowerCase();
  if (existingSslMode && INSECURE_SSL_MODES.has(existingSslMode)) {
    throw new Error(
      `Refusing insecure sslmode="${existingSslMode}". TLS certificate verification is required.`
    );
  }

  if (!allowLoopbackWithoutTls || !isLoopback) {
    parsed.searchParams.set('sslmode', 'verify-full');
  }

  const rawTimeout = parsed.searchParams.get('connect_timeout');
  const parsedTimeout = rawTimeout ? Number.parseInt(rawTimeout, 10) : Number.NaN;
  const effectiveTimeout =
    Number.isInteger(parsedTimeout) && parsedTimeout >= DEFAULT_CONNECT_TIMEOUT_SECONDS
      ? parsedTimeout
      : DEFAULT_CONNECT_TIMEOUT_SECONDS;

  parsed.searchParams.set('connect_timeout', String(effectiveTimeout));

  return parsed.toString();
}

export function isTransientP1001Error(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return false;
  }
  // Never classify SQL, auth, or migration state errors as transient P1001
  if (/\b(P1000|P1003|P3006|P3009|P3018|42501)\b/i.test(text)) {
    return false;
  }
  return /\bP1001\b/i.test(text) || /Can't reach database server/i.test(text);
}

/**
 * @param {object} options
 * @param {string[]} options.args
 * @param {Record<string, string | undefined>} options.env
 * @param {string} [options.cwd]
 * @param {number} [options.maxAttempts]
 * @param {number[]} [options.backoffMs]
 * @param {(args: string[], env: Record<string, string | undefined>) => { status: number | null; stdout?: string; stderr?: string; error?: Error }} [options.execCommand]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @param {(attempt: number) => Promise<boolean>} [options.beforeAttempt]
 * @param {(message: string) => void} [options.log]
 * @param {(message: string) => void} [options.logError]
 */
export async function runPrismaCommandWithP1001Retry({
  args,
  env,
  cwd = process.cwd(),
  maxAttempts = MAX_PRISMA_P1001_ATTEMPTS,
  backoffMs = DEFAULT_BACKOFF_MS,
  execCommand,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  beforeAttempt,
  log = console.log,
  logError = console.error,
}) {
  const runner =
    execCommand ||
    ((cmdArgs, cmdEnv) => {
      const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
      return spawnSync(npxBin, cmdArgs, {
        cwd,
        env: cmdEnv,
        encoding: 'utf8',
        shell: process.platform === 'win32',
      });
    });

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1 && typeof beforeAttempt === 'function') {
      const alreadyDone = await beforeAttempt(attempt);
      if (alreadyDone) {
        return { status: 0, skippedAlreadyRecorded: true };
      }
    }

    const res = runner(args, env);
    const stdout = redactDatabaseUrls(res?.stdout || '');
    const stderr = redactDatabaseUrls(res?.stderr || '');

    if (stdout.trim()) log(stdout.trimEnd());
    if (stderr.trim()) logError(stderr.trimEnd());

    if (res && res.status === 0 && !res.error) {
      return { status: 0, attempts: attempt };
    }

    const combinedOutput = [
      res?.error ? redactDatabaseUrls(res.error.message || '') : '',
      stdout,
      stderr,
    ]
      .filter(Boolean)
      .join('\n');

    const shouldRetry =
      attempt < maxAttempts && isTransientP1001Error(combinedOutput);

    if (!shouldRetry) {
      const exitCode = res?.status ?? 1;
      throw new Error(
        `Prisma command (${args.join(' ')}) failed (exit ${exitCode})${
          combinedOutput ? `: ${combinedOutput.slice(0, 400)}` : ''
        }`
      );
    }

    const delayMs = backoffMs[Math.min(attempt - 1, backoffMs.length - 1)] ?? 2000;
    logError(
      `[P1001 TRANSIENT CONNECTIVITY] Attempt ${attempt}/${maxAttempts} failed for "${args.join(' ')}". Retrying in ${delayMs}ms...`
    );
    await sleep(delayMs);
  }
}

export async function isMigrationRecordedApplied(client, migrationName) {
  const tableRes = await client.query(
    `SELECT to_regclass('public."_prisma_migrations"') IS NOT NULL AS exists;`
  );
  if (!tableRes.rows[0]?.exists) {
    return false;
  }

  const rowRes = await client.query(
    `
    SELECT 1
    FROM public."_prisma_migrations"
    WHERE migration_name = $1
      AND finished_at IS NOT NULL
      AND rolled_back_at IS NULL
    LIMIT 1;
    `,
    [migrationName]
  );
  return rowRes.rowCount > 0;
}

export async function runRenderBootstrap() {
  const connectionUrl = process.env.DATABASE_URL_MIGRATION;
  const expectedDatabase = process.env.ATLAS_EXPECTED_DATABASE?.trim();
  const allowRemote = process.env.ATLAS_ALLOW_REMOTE_DB === 'true';
  const expectedHost = process.env.ATLAS_EXPECTED_HOST?.trim() || '';
  const confirm = process.env.ATLAS_RENDER_BOOTSTRAP_CONFIRM?.trim();

  if (confirm !== REQUIRED_CONFIRMATION) {
    throw new Error(
      `Bootstrap blocked: ATLAS_RENDER_BOOTSTRAP_CONFIRM must equal ${REQUIRED_CONFIRMATION}.`
    );
  }

  assertApprovedDatabaseTarget(
    connectionUrl,
    expectedDatabase,
    'DATABASE_URL_MIGRATION',
    { allowRemote, expectedHost }
  );

  const prismaSafeUrl = buildPrismaSafeMigrationUrl(connectionUrl, {
    allowLoopbackWithoutTls: !allowRemote,
  });

  const childEnv = {
    ...process.env,
    DATABASE_URL_MIGRATION: prismaSafeUrl,
  };

  const clientConfig = allowRemote
    ? parseRenderTlsConnectionConfig(
        connectionUrl,
        'atlas-render-bootstrap',
        { expectedDatabase }
      )
    : {
        connectionString: connectionUrl,
        connectionTimeoutMillis: 15000,
        application_name: 'atlas-render-bootstrap',
      };

  const client = new Client(clientConfig);

  await client.connect();
  let currentRole = '';
  let isSuperuser = false;

  try {
    const roleCheck = await client.query(`
      SELECT
        current_user AS executor_role,
        rolsuper,
        pg_has_role(current_user, 'atlas_migrator', 'MEMBER') AS member_migrator,
        pg_has_role(current_user, 'atlas_function_owner', 'MEMBER') AS member_fn_owner
      FROM pg_roles
      WHERE rolname = current_user
    `);
    const rc = roleCheck.rows[0];
    currentRole = rc.executor_role;
    isSuperuser = Boolean(rc.rolsuper);

    if (!rc.member_migrator || !rc.member_fn_owner) {
      throw new Error(
        `Executor "${currentRole}" must be a member of atlas_migrator and atlas_function_owner. Run Tier 1 provisioning first.`
      );
    }

    const migrationsDir = path.resolve(process.cwd(), 'prisma', 'migrations');
    const allDirs = fs
      .readdirSync(migrationsDir)
      .filter((d) => fs.statSync(path.join(migrationsDir, d)).isDirectory())
      .sort();

    const appliedSet = new Set();
    const pmTable = await client.query(`SELECT to_regclass('public."_prisma_migrations"') AS oid`);
    if (pmTable.rows[0]?.oid) {
      const appliedRows = await client.query(`
        SELECT migration_name
        FROM public."_prisma_migrations"
        WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL
      `);
      for (const row of appliedRows.rows) {
        appliedSet.add(row.migration_name);
      }
    }

    const resolveAppliedWithRetry = async (migrationName) => {
      await runPrismaCommandWithP1001Retry({
        args: ['prisma', 'migrate', 'resolve', '--applied', migrationName, '--config', 'prisma7.config.ts'],
        env: childEnv,
        beforeAttempt: async () => {
          try {
            const alreadyApplied = await isMigrationRecordedApplied(client, migrationName);
            if (alreadyApplied) {
              console.log(
                `Migration ${migrationName} is already recorded as applied in _prisma_migrations; skipping retry.`
              );
            }
            return alreadyApplied;
          } catch {
            return false;
          }
        },
      });
    };

    for (const dir of allDirs) {
      if (dir > LAST_BOOTSTRAP_MIGRATION) {
        break;
      }
      if (appliedSet.has(dir)) {
        continue;
      }

      const filePath = path.join(migrationsDir, dir, 'migration.sql');
      let sql = fs.readFileSync(filePath, 'utf8');

      if (!isSuperuser) {
        if (dir === '20261105190000_secure_ownership_transfer') {
          const escapedRole = '"' + currentRole.replace(/"/g, '""') + '"';
          sql = sql.replace(/OWNER TO postgres;/g, () => `OWNER TO ${escapedRole};`);
        } else if (dir === '20261117120000_ops_nobypassrls_policies') {
          sql = sql.replace(
            /ALTER ROLE atlas_ops NOBYPASSRLS;/g,
            () =>
              `DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'atlas_ops' AND rolbypassrls) THEN RAISE EXCEPTION 'atlas_ops must have NOBYPASSRLS'; END IF; END $$;`
          );
        }
      }

      const usesConcurrently = /CONCURRENTLY/i.test(sql);
      console.log(`Applying bootstrap migration ${dir}...`);
      if (usesConcurrently) {
        await client.query(sql);
      } else {
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        }
      }

      await resolveAppliedWithRetry(dir);
    }
  } finally {
    await client.end().catch(() => {});
  }

  console.log('Running prisma migrate deploy for remaining additive migrations...');
  await runPrismaCommandWithP1001Retry({
    args: ['prisma', 'migrate', 'deploy', '--config', 'prisma7.config.ts'],
    env: childEnv,
  });
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution) {
  runRenderBootstrap().catch((err) => {
    console.error('[RENDER BOOTSTRAP ERROR]:', redactDatabaseUrls(err.message || String(err)));
    process.exitCode = 1;
  });
}
