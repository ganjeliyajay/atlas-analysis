import pg from 'pg';
import { parseRenderTlsConnectionConfig } from './render-pg-connection.mjs';

const { Client } = pg;

const ROLE_EXPECTATIONS = [
  { rolname: 'atlas_migrator', expectedLogin: true },
  { rolname: 'atlas_app', expectedLogin: true },
  { rolname: 'atlas_ops', expectedLogin: true },
  { rolname: 'atlas_function_owner', expectedLogin: false },
];

function evaluateRole(row, expectedLogin) {
  if (!row) {
    return {
      status: 'FAIL',
      issues: ['role does not exist in pg_roles'],
      summary: 'missing',
    };
  }

  const issues = [];
  if (row.rolcanlogin !== expectedLogin) {
    issues.push(
      `expected ${expectedLogin ? 'LOGIN' : 'NOLOGIN'}, got ${row.rolcanlogin ? 'LOGIN' : 'NOLOGIN'}`
    );
  }
  if (row.rolsuper) issues.push('expected NOSUPERUSER, got SUPERUSER');
  if (row.rolcreatedb) issues.push('expected NOCREATEDB, got CREATEDB');
  if (row.rolcreaterole) issues.push('expected NOCREATEROLE, got CREATEROLE');
  if (row.rolinherit) issues.push('expected NOINHERIT, got INHERIT');
  if (row.rolbypassrls) issues.push('expected NOBYPASSRLS, got BYPASSRLS');

  const summary = [
    row.rolcanlogin ? 'LOGIN' : 'NOLOGIN',
    row.rolsuper ? 'SUPERUSER' : 'NOSUPERUSER',
    row.rolcreatedb ? 'CREATEDB' : 'NOCREATEDB',
    row.rolcreaterole ? 'CREATEROLE' : 'NOCREATEROLE',
    row.rolinherit ? 'INHERIT' : 'NOINHERIT',
    row.rolbypassrls ? 'BYPASSRLS' : 'NOBYPASSRLS',
  ].join(', ');

  return {
    status: issues.length === 0 ? 'PASS' : 'FAIL',
    issues,
    summary,
  };
}

async function verifyRenderRoles() {
  const config = parseRenderTlsConnectionConfig(
    process.env.DATABASE_URL_MIGRATION,
    'atlas-render-verify-roles'
  );
  const client = new Client(config);
  let connected = false;

  try {
    await client.connect();
    connected = true;

    const roleNames = ROLE_EXPECTATIONS.map((r) => r.rolname);
    const result = await client.query(
      `
      SELECT
        rolname,
        rolsuper,
        rolcreatedb,
        rolcreaterole,
        rolbypassrls,
        rolcanlogin,
        rolinherit
      FROM pg_roles
      WHERE rolname = ANY($1::text[])
      ORDER BY rolname;
      `,
      [roleNames]
    );

    const rowsByName = new Map(result.rows.map((row) => [row.rolname, row]));

    console.log('================================================================');
    console.log('ATLAS ANALYTICS: READ-ONLY RENDER ROLE VERIFICATION');
    console.log('================================================================');
    console.log(`Target: ${config.host}:${config.port}/${config.database} (TLS verified)`);
    console.log('----------------------------------------------------------------');

    let allPassed = true;

    for (const expectation of ROLE_EXPECTATIONS) {
      const evaluation = evaluateRole(
        rowsByName.get(expectation.rolname),
        expectation.expectedLogin
      );

      if (evaluation.status !== 'PASS') {
        allPassed = false;
      }

      console.log(
        `[${evaluation.status}] ${expectation.rolname.padEnd(22)} | ${evaluation.summary}`
      );
      for (const issue of evaluation.issues) {
        console.log(`       -> ${issue}`);
      }
    }

    console.log('================================================================');
    if (allPassed) {
      console.log('OVERALL STATUS: PASS (all 4 ATLAS roles exist with least privilege)');
      return;
    }

    console.error('OVERALL STATUS: FAIL (one or more roles are missing or non-compliant)');
    process.exitCode = 1;
  } finally {
    if (connected) {
      await client.end();
    }
  }
}

verifyRenderRoles().catch((error) => {
  const code = error && typeof error === 'object' && 'code' in error ? ` (${error.code})` : '';
  const msg = error instanceof Error ? error.message : 'Unknown error';
  console.error(`[VERIFY RENDER ROLES ERROR${code}]: ${msg}`);
  process.exitCode = 1;
});
