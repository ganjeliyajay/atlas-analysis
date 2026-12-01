import pg from 'pg';
import { parseRenderTlsConnectionConfig } from './render-pg-connection.mjs';

const { Client } = pg;

const TARGET_MIGRATION = '20261112110000_normalize_legacy_member_roles';

function redactSecrets(text) {
  if (!text) return '';
  return String(text).replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, '[REDACTED_POSTGRES_URL]');
}

async function tableAndColumnExist(client, tableName, columnName) {
  const res = await client.query(
    `
    SELECT
      to_regclass($1) IS NOT NULL AS table_exists,
      EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = $2
          AND column_name = $3
      ) AS column_exists;
    `,
    [`public."${tableName}"`, tableName, columnName]
  );

  return {
    tableExists: Boolean(res.rows[0]?.table_exists),
    columnExists: Boolean(res.rows[0]?.column_exists),
  };
}

async function inspectMemberRoleMigration() {
  let client = null;
  let connected = false;

  try {
    const config = parseRenderTlsConnectionConfig(
      process.env.DATABASE_URL_MIGRATION,
      'atlas-render-inspect-member-roles'
    );

    client = new Client(config);

    console.log('================================================================');
    console.log('ATLAS ANALYTICS: READ-ONLY MEMBER ROLE MIGRATION AUDIT');
    console.log('================================================================');
    console.log(`Target: ${config.host}:${config.port}/${config.database} (TLS verified)`);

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
      `Connected: ${meta.database_name} as ${meta.executor_role} (PG ${meta.server_version})`
    );
    console.log('----------------------------------------------------------------');

    // 1. OrganizationMember.role values and counts
    const orgMemberStatus = await tableAndColumnExist(client, 'OrganizationMember', 'role');
    if (!orgMemberStatus.tableExists) {
      console.error('[MISSING] Table public."OrganizationMember" does not exist.');
    } else if (!orgMemberStatus.columnExists) {
      console.error('[MISSING] Column public."OrganizationMember"."role" does not exist.');
    } else {
      const orgRolesRes = await client.query(`
        SELECT "role", COUNT(*)::bigint AS count
        FROM public."OrganizationMember"
        GROUP BY "role"
        ORDER BY "role" ASC NULLS LAST;
      `);
      console.log('1. OrganizationMember.role values and counts:');
      if (orgRolesRes.rows.length === 0) {
        console.log('   (0 rows)');
      } else {
        for (const row of orgRolesRes.rows) {
          console.log(`   - ${row.role ?? '<NULL>'}: ${row.count}`);
        }
      }
    }

    console.log('----------------------------------------------------------------');

    // 2. invitations.role values and counts
    const invitationsStatus = await tableAndColumnExist(client, 'invitations', 'role');
    if (!invitationsStatus.tableExists) {
      console.error('[MISSING] Table public."invitations" does not exist.');
    } else if (!invitationsStatus.columnExists) {
      console.error('[MISSING] Column public."invitations"."role" does not exist.');
    } else {
      const inviteRolesRes = await client.query(`
        SELECT "role", COUNT(*)::bigint AS count
        FROM public."invitations"
        GROUP BY "role"
        ORDER BY "role" ASC NULLS LAST;
      `);
      console.log('2. invitations.role values and counts:');
      if (inviteRolesRes.rows.length === 0) {
        console.log('   (0 rows)');
      } else {
        for (const row of inviteRolesRes.rows) {
          console.log(`   - ${row.role ?? '<NULL>'}: ${row.count}`);
        }
      }
    }

    console.log('----------------------------------------------------------------');

    // 3. OrganizationMember.role column default from information_schema.columns
    const defaultRes = await client.query(`
      SELECT
        column_default,
        data_type,
        is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'OrganizationMember'
        AND column_name = 'role';
    `);
    console.log('3. OrganizationMember.role column metadata (information_schema.columns):');
    if (defaultRes.rows.length === 0) {
      console.error('   [MISSING] public."OrganizationMember"."role" not found in information_schema.columns.');
    } else {
      const col = defaultRes.rows[0];
      console.log(`   - column_default: ${col.column_default ?? 'NULL'}`);
      console.log(`   - data_type:      ${col.data_type}`);
      console.log(`   - is_nullable:    ${col.is_nullable}`);
    }

    console.log('----------------------------------------------------------------');

    // 4. Migration status in public."_prisma_migrations"
    const pmTableRes = await client.query(`
      SELECT to_regclass('public."_prisma_migrations"') IS NOT NULL AS exists;
    `);
    console.log(`4. Migration "${TARGET_MIGRATION}" status in public."_prisma_migrations":`);
    if (!pmTableRes.rows[0]?.exists) {
      console.error('   [MISSING] Table public."_prisma_migrations" does not exist.');
    } else {
      const migRes = await client.query(
        `
        SELECT
          migration_name,
          started_at,
          finished_at,
          rolled_back_at,
          applied_steps_count,
          logs
        FROM public."_prisma_migrations"
        WHERE migration_name = $1;
        `,
        [TARGET_MIGRATION]
      );

      if (migRes.rows.length === 0) {
        console.log('   - recorded:       NO (not present in _prisma_migrations)');
        console.log('   - applied:        NO');
      } else {
        for (const row of migRes.rows) {
          const isApplied = Boolean(row.finished_at && !row.rolled_back_at);
          console.log('   - recorded:       YES');
          console.log(`   - applied:        ${isApplied ? 'YES' : 'NO'}`);
          console.log(
            `   - finished_at:    ${row.finished_at ? new Date(row.finished_at).toISOString() : 'NULL'}`
          );
          console.log(
            `   - rolled_back_at: ${row.rolled_back_at ? new Date(row.rolled_back_at).toISOString() : 'NULL'}`
          );
          console.log(
            `   - logs:           ${row.logs ? redactSecrets(row.logs).replace(/\s+/g, ' ').slice(0, 160) : 'NULL'}`
          );
        }
      }
    }

    console.log('================================================================');
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? ` (${err.code})` : '';
    const msg = err instanceof Error ? redactSecrets(err.message) : 'Unknown error';
    console.error(`[INSPECT MEMBER ROLE ERROR${code}]: ${msg}`);
    process.exitCode = 1;
  } finally {
    if (connected && client) {
      await client.end().catch(() => {});
    }
  }
}

inspectMemberRoleMigration();
