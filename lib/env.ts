const MIN_SECRET_LENGTH = 16;
const INSECURE_SSL_MODES = new Set(["disable", "no-verify", "allow"]);
const DISALLOWED_PRODUCTION_SENDERS = ["onboarding@resend.dev"];

function readTrimmedEnv(name: string): string | undefined {
  const value = process.env[name];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isLocalhostUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

export function isVerifiedSenderEmail(rawFrom: string | undefined): boolean {
  const trimmed = rawFrom?.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (DISALLOWED_PRODUCTION_SENDERS.some((blocked) => lower.includes(blocked))) {
    return false;
  }
  return trimmed.includes("@");
}

export function isProductionEmailRuntime(): boolean {
  if (process.env.VITEST === "true") return false;
  if (process.env.VERCEL_ENV === "preview") return false;
  if (process.env.VERCEL_ENV === "production") return true;
  return (
    process.env.NODE_ENV === "production" &&
    !readTrimmedEnv("ATLAS_TEST_EMAIL_OUTBOX_PATH")
  );
}

export function isEmailConfigured(): boolean {
  const resendApiKey = readTrimmedEnv("RESEND_API_KEY");
  if (!resendApiKey) return false;
  if (isProductionEmailRuntime()) {
    return isVerifiedSenderEmail(readTrimmedEnv("EMAIL_FROM"));
  }
  return true;
}

export function getPgPoolMax(): number | undefined {
  const parsed = Number.parseInt(readTrimmedEnv("ATLAS_PG_POOL_MAX") ?? "", 10);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  if (process.env.VERCEL === "1") {
    return 3;
  }
  return undefined;
}

export function getRateLimitSecret(): string {
  const secret = readTrimmedEnv("RATE_LIMIT_SECRET");
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      "RATE_LIMIT_SECRET is required and must be at least 16 characters.",
    );
  }
  return secret;
}

/**
 * Resolves the canonical application origin consistently with NextAuth v5
 * (`AUTH_URL` takes precedence over `NEXTAUTH_URL`). Rejects conflicting
 * overrides and preserves dynamic `VERCEL_URL` origins for Vercel Preview builds.
 */
export function getAppBaseUrl(): string {
  const authUrl = readTrimmedEnv("AUTH_URL");
  const nextAuthUrl = readTrimmedEnv("NEXTAUTH_URL");

  if (authUrl && nextAuthUrl) {
    let parsedAuth: URL;
    let parsedNextAuth: URL;
    try {
      parsedAuth = new URL(authUrl);
      parsedNextAuth = new URL(nextAuthUrl);
    } catch {
      throw new Error("AUTH_URL and NEXTAUTH_URL must be valid absolute URLs.");
    }
    if (parsedAuth.origin !== parsedNextAuth.origin) {
      throw new Error(
        "AUTH_URL and NEXTAUTH_URL point to different origins; configure only one canonical origin.",
      );
    }
  }

  const explicitUrl = authUrl || nextAuthUrl;
  const previewFallback = readTrimmedEnv("VERCEL_URL")
    ? `https://${readTrimmedEnv("VERCEL_URL")}`
    : undefined;
  const productionFallback = readTrimmedEnv("VERCEL_PROJECT_PRODUCTION_URL")
    ? `https://${readTrimmedEnv("VERCEL_PROJECT_PRODUCTION_URL")}`
    : undefined;

  const configured =
    explicitUrl ||
    (process.env.VERCEL_ENV === "preview"
      ? previewFallback
      : productionFallback || previewFallback);

  if (configured) {
    let parsed: URL;
    try {
      parsed = new URL(configured);
    } catch {
      throw new Error("AUTH_URL / NEXTAUTH_URL must be a valid absolute URL.");
    }

    if (
      process.env.VERCEL_ENV === "production" &&
      isLocalhostUrl(parsed.toString())
    ) {
      throw new Error(
        "Production application URL (AUTH_URL / NEXTAUTH_URL) must not point to localhost.",
      );
    }

    return parsed.toString().replace(/\/+$/, "");
  }

  if (process.env.NODE_ENV === "production" && process.env.VITEST !== "true") {
    throw new Error(
      "AUTH_URL (or NEXTAUTH_URL) is required in production to construct application links.",
    );
  }

  return "http://localhost:3000";
}

const POSTGRES_PROTOCOLS = new Set(["postgres:", "postgresql:"]);

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export interface ParsedPostgresUrl {
  url: string;
  username: string;
  hostname: string;
  database: string;
  sslmode?: string;
}

/**
 * Parses and normalizes PostgreSQL connection URLs (`postgres://` or `postgresql://`),
 * safely handling wrapping quotes from `.env` copy-paste and unencoded special
 * password characters (e.g. `/`, `#`, `?`, `%`, `@`, `[`, `]`) without weakening
 * host/database validation or logging credentials.
 */
export function parsePostgresConnectionUrl(rawUrl: string): ParsedPostgresUrl | null {
  const cleaned = stripOuterQuotes(rawUrl);
  if (!cleaned || /[\s\r\n\u200B-\u200D\uFEFF]/.test(cleaned)) return null;

  const schemeMatch = cleaned.match(/^(postgres(?:ql)?):\/\/(.*)$/i);
  if (!schemeMatch) return null;

  const scheme = schemeMatch[1]!.toLowerCase();
  const rest = schemeMatch[2] ?? "";
  if (!rest) return null;

  const buildFromParsed = (parsed: URL): ParsedPostgresUrl | null => {
    if (!POSTGRES_PROTOCOLS.has(parsed.protocol)) return null;
    if (parsed.hash) return null;
    if (parsed.pathname.includes("@") || parsed.pathname.indexOf("/", 1) !== -1) {
      return null;
    }
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
    if (!hostname) return null;
    const database = safeDecodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
    if (!database) return null;

    let username: string;
    try {
      username = decodeURIComponent(parsed.username);
      decodeURIComponent(parsed.password);
    } catch {
      return null;
    }

    const sslmode = parsed.searchParams.get("sslmode")?.trim().toLowerCase() || undefined;
    return {
      url: parsed.toString(),
      username,
      hostname,
      database,
      sslmode,
    };
  };

  try {
    const direct = new URL(`${scheme}://${rest}`);
    const built = buildFromParsed(direct);
    if (built) return built;
  } catch {
    // Fall through to PostgreSQL authority normalization when userinfo contains
    // unencoded special characters such as '/', '#', '?', '%', or '@'.
  }

  for (let idx = rest.lastIndexOf("@"); idx !== -1; idx = rest.lastIndexOf("@", idx - 1)) {
    const userinfo = rest.slice(0, idx);
    const target = rest.slice(idx + 1);
    if (!userinfo || !target) continue;

    const targetMatch = target.match(
      /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9._-]+)(?::(\d{1,5})?)?(\/[^\s?#=]+)(\?[^\s#]*)?$/,
    );
    if (!targetMatch) continue;

    const colonIndex = userinfo.indexOf(":");
    const rawUser = colonIndex === -1 ? userinfo : userinfo.slice(0, colonIndex);
    const rawPass = colonIndex === -1 ? undefined : userinfo.slice(colonIndex + 1);
    if (!rawUser) continue;

    const encodedUser = encodeURIComponent(safeDecodeURIComponent(rawUser));
    const encodedAuth =
      rawPass !== undefined
        ? `${encodedUser}:${encodeURIComponent(safeDecodeURIComponent(rawPass))}`
        : encodedUser;

    try {
      const rebuilt = new URL(`${scheme}://${encodedAuth}@${target}`);
      const built = buildFromParsed(rebuilt);
      if (built) return built;
    } catch {
      continue;
    }
  }

  return null;
}

export function normalizeDatabaseUrl(rawUrl: string): string {
  return parsePostgresConnectionUrl(rawUrl)?.url ?? stripOuterQuotes(rawUrl);
}

/**
 * Classifies PostgreSQL connection URL parse failures using strictly fixed,
 * non-sensitive structural reason strings (never exposing URL substrings).
 */
function describeDatabaseUrlFailure(rawUrl: string): string {
  const unquoted = stripOuterQuotes(rawUrl);
  if (!unquoted) {
    return "empty value after trimming quotes";
  }
  if (/^[a-zA-Z_][a-zA-Z0-9_]*=/.test(unquoted)) {
    return "prefixed with ENV_NAME=";
  }
  if (/^(\\"|\\'|[\u201C\u201D\u2018\u2019`])|(\\"|\\'|[\u201C\u201D\u2018\u2019`])$/.test(unquoted)) {
    return "wrapped in smart or escaped quotes";
  }
  if (/[\s\r\n\u200B-\u200D\uFEFF]/.test(unquoted)) {
    return "contains whitespace, newline, or invisible character";
  }

  const schemeMatch = unquoted.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
  if (!schemeMatch) {
    return "missing postgres:// or postgresql:// scheme";
  }

  const scheme = schemeMatch[1]!.toLowerCase();
  if (scheme !== "postgres" && scheme !== "postgresql") {
    return "unsupported URL protocol";
  }

  const rest = unquoted.slice(schemeMatch[0].length);
  const atIndex = rest.lastIndexOf("@");
  if (atIndex === -1) {
    return "missing @ authority separator";
  }

  const target = rest.slice(atIndex + 1);
  if (!target) {
    return "invalid port, empty host/user, or malformed authority";
  }

  const slashIndex = target.indexOf("/");
  if (slashIndex === -1) {
    return "missing database path";
  }

  const hostPort = target.slice(0, slashIndex);
  if (!hostPort) {
    return "invalid port, empty host/user, or malformed authority";
  }

  const pathOnly = target.slice(slashIndex).split("?")[0]?.split("#")[0] ?? "";
  if (/^\/+$/.test(pathOnly)) {
    return "missing database path";
  }
  if (/\/{2,}|^\/[^/]+\//.test(pathOnly)) {
    return "trailing or nested slash in database path";
  }
  if (target.includes("#")) {
    return "unescaped # fragment in host or query";
  }

  return "invalid port, empty host/user, or malformed authority";
}

function validateDatabaseUrlSecurity(
  name: string,
  rawUrl: string | undefined,
  errors: string[],
): ParsedPostgresUrl | null {
  if (!rawUrl) return null;

  const parsed = parsePostgresConnectionUrl(rawUrl);
  if (!parsed) {
    errors.push(
      `${name} must be a valid PostgreSQL connection URL (${describeDatabaseUrlFailure(rawUrl)}).`,
    );
    return null;
  }

  if (
    process.env.VERCEL_ENV &&
    parsed.sslmode &&
    INSECURE_SSL_MODES.has(parsed.sslmode)
  ) {
    errors.push(
      `${name} must not disable TLS verification (sslmode=${parsed.sslmode}) in Vercel.`,
    );
  }

  return parsed;
}

export interface EnvValidationResult {
  valid: boolean;
  missing: string[];
  errors: string[];
}

export function validateServerEnv(): EnvValidationResult {
  const missing: string[] = [];
  const errors: string[] = [];

  const rawAppEnv = readTrimmedEnv("DATABASE_URL_APP");
  const rawOpsEnv = readTrimmedEnv("DATABASE_URL_OPS");
  const rawAppUrl = rawAppEnv ? stripOuterQuotes(rawAppEnv) : undefined;
  const rawOpsUrl = rawOpsEnv ? stripOuterQuotes(rawOpsEnv) : undefined;
  const rawMigrationUrl = readTrimmedEnv("DATABASE_URL_MIGRATION");

  if (!rawAppUrl) {
    missing.push("DATABASE_URL_APP");
  }

  if (!rawOpsUrl) {
    missing.push("DATABASE_URL_OPS");
  }

  const parsedApp = validateDatabaseUrlSecurity("DATABASE_URL_APP", rawAppUrl, errors);
  const parsedOps = validateDatabaseUrlSecurity("DATABASE_URL_OPS", rawOpsUrl, errors);

  if (process.env.VERCEL_ENV === "production") {
    if (rawMigrationUrl) {
      errors.push(
        "DATABASE_URL_MIGRATION must remain local/DBA-only and must not be deployed to Vercel production.",
      );
    }
    if (parsedApp && parsedOps && parsedApp.username === parsedOps.username) {
      errors.push(
        "DATABASE_URL_APP and DATABASE_URL_OPS must use separate least-privilege PostgreSQL roles (atlas_app vs atlas_ops).",
      );
    }
  }

  const authSecret =
    readTrimmedEnv("AUTH_SECRET") || readTrimmedEnv("NEXTAUTH_SECRET");
  if (!authSecret) {
    missing.push("AUTH_SECRET");
  } else if (authSecret.length < MIN_SECRET_LENGTH) {
    errors.push("AUTH_SECRET must be at least 16 characters.");
  }

  const rateLimitSecret = readTrimmedEnv("RATE_LIMIT_SECRET");
  if (!rateLimitSecret) {
    missing.push("RATE_LIMIT_SECRET");
  } else if (rateLimitSecret.length < MIN_SECRET_LENGTH) {
    errors.push("RATE_LIMIT_SECRET must be at least 16 characters.");
  }

  if (!readTrimmedEnv("CRON_SECRET")) {
    missing.push("CRON_SECRET");
  }

  if (process.env.NODE_ENV === "production" && process.env.VITEST !== "true") {
    try {
      getAppBaseUrl();
    } catch (err) {
      errors.push(
        err instanceof Error ? err.message : "Invalid AUTH_URL / NEXTAUTH_URL configuration.",
      );
    }
  }

  return {
    valid: missing.length === 0 && errors.length === 0,
    missing,
    errors,
  };
}
