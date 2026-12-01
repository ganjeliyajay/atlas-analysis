import fs from 'node:fs';
import { URL } from 'node:url';

export function parseRenderTlsConnectionConfig(rawUrl, applicationName, options = {}) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error('DATABASE_URL_MIGRATION is required in process.env.');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('DATABASE_URL_MIGRATION is not a valid PostgreSQL URL.');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('DATABASE_URL_MIGRATION must use postgres:// or postgresql://.');
  }

  const sslmode = parsed.searchParams.get('sslmode')?.trim().toLowerCase();
  if (sslmode === 'disable' || sslmode === 'no-verify' || sslmode === 'allow') {
    throw new Error(
      `Refusing insecure sslmode="${sslmode}". TLS certificate verification is required.`
    );
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!hostname) {
    throw new Error('DATABASE_URL_MIGRATION is missing a database hostname.');
  }

  const database = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  if (!database) {
    throw new Error('DATABASE_URL_MIGRATION is missing a database name.');
  }

  if (options.expectedDatabase && database !== options.expectedDatabase) {
    throw new Error(
      `Expected database "${options.expectedDatabase}", but URL targets "${database}".`
    );
  }

  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 5432;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('DATABASE_URL_MIGRATION contains an invalid port number.');
  }

  const sslrootcert = parsed.searchParams.get('sslrootcert')?.trim();
  const ssl = {
    rejectUnauthorized: true,
    servername: hostname,
    ...(sslrootcert ? { ca: fs.readFileSync(sslrootcert, 'utf8') } : {}),
  };

  return {
    host: hostname,
    port,
    database,
    user: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    ssl,
    connectionTimeoutMillis: 15000,
    application_name: applicationName,
  };
}
