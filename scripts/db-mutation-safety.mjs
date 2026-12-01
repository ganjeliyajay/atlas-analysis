import { URL } from "node:url";

const ALLOWED_LOOPBACK_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
]);

export function assertLocalDatabaseTarget(
  connectionString,
  expectedDatabase,
  variableName = "DATABASE_URL_MIGRATION"
) {
  if (
    typeof connectionString !== "string" ||
    connectionString.trim().length === 0
  ) {
    throw new Error(`${variableName} is required.`);
  }

  if (
    typeof expectedDatabase !== "string" ||
    expectedDatabase.trim().length === 0
  ) {
    throw new Error("An exact expected database name is required.");
  }

  let parsed;

  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error(`${variableName} must be a valid PostgreSQL URL.`);
  }

  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    throw new Error(`${variableName} must use the PostgreSQL protocol.`);
  }

  const hostname = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "");

  if (!ALLOWED_LOOPBACK_HOSTS.has(hostname)) {
    throw new Error(
      `Refusing database operation: ${variableName} must target a loopback host.`
    );
  }

  if (parsed.searchParams.has("host") || parsed.searchParams.has("hostaddr")) {
    throw new Error(
      `Refusing database operation: ${variableName} must not override its host through URL parameters.`
    );
  }

  let databaseName;

  try {
    databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  } catch {
    throw new Error(`${variableName} contains an invalid database name.`);
  }

  if (!databaseName || databaseName !== expectedDatabase.trim()) {
    throw new Error(
      `Refusing database operation: ${variableName} does not match the exact expected database.`
    );
  }

  return Object.freeze({
    hostname,
    databaseName,
    port: parsed.port || "5432",
  });
}

export function assertApprovedDatabaseTarget(
  connectionString,
  expectedDatabase,
  variableName = "DATABASE_URL_MIGRATION",
  options = {}
) {
  const { allowRemote = false, expectedHost = "" } = options;

  if (!allowRemote) {
    return assertLocalDatabaseTarget(
      connectionString,
      expectedDatabase,
      variableName
    );
  }

  if (
    typeof connectionString !== "string" ||
    connectionString.trim().length === 0
  ) {
    throw new Error(`${variableName} is required.`);
  }

  if (
    typeof expectedDatabase !== "string" ||
    expectedDatabase.trim().length === 0
  ) {
    throw new Error("An exact expected database name is required.");
  }

  if (typeof expectedHost !== "string" || expectedHost.trim().length === 0) {
    throw new Error(
      "ATLAS_EXPECTED_HOST is required when targeting a remote PostgreSQL database."
    );
  }

  let parsed;

  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error(`${variableName} must be a valid PostgreSQL URL.`);
  }

  if (!["postgres:", "postgresql:"].includes(parsed.protocol)) {
    throw new Error(`${variableName} must use the PostgreSQL protocol.`);
  }

  if (parsed.searchParams.has("host") || parsed.searchParams.has("hostaddr")) {
    throw new Error(
      `Refusing database operation: ${variableName} must not override its host through URL parameters.`
    );
  }

  const sslMode = parsed.searchParams.get("sslmode")?.toLowerCase();
  if (sslMode === "disable") {
    throw new Error(
      `Refusing remote database operation: ${variableName} must not set sslmode=disable.`
    );
  }

  const hostname = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "");

  if (hostname !== expectedHost.trim().toLowerCase()) {
    throw new Error(
      `Refusing database operation: ${variableName} host "${hostname}" does not match ATLAS_EXPECTED_HOST.`
    );
  }

  let databaseName;

  try {
    databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  } catch {
    throw new Error(`${variableName} contains an invalid database name.`);
  }

  if (!databaseName || databaseName !== expectedDatabase.trim()) {
    throw new Error(
      `Refusing database operation: ${variableName} does not match the exact expected database.`
    );
  }

  return Object.freeze({
    hostname,
    databaseName,
    port: parsed.port || "5432",
  });
}
