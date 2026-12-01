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

function validateDatabaseUrlSecurity(
  name: string,
  rawUrl: string | undefined,
  errors: string[],
): { username: string; url: string } | null {
  if (!rawUrl) return null;

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    errors.push(`${name} must be a valid PostgreSQL connection URL.`);
    return null;
  }

  const sslmode = parsed.searchParams.get("sslmode")?.trim().toLowerCase();
  if (
    process.env.VERCEL_ENV &&
    sslmode &&
    INSECURE_SSL_MODES.has(sslmode)
  ) {
    errors.push(
      `${name} must not disable TLS verification (sslmode=${sslmode}) in Vercel.`,
    );
  }

  return {
    username: decodeURIComponent(parsed.username),
    url: parsed.toString(),
  };
}

export interface EnvValidationResult {
  valid: boolean;
  missing: string[];
  errors: string[];
}

export function validateServerEnv(): EnvValidationResult {
  const missing: string[] = [];
  const errors: string[] = [];

  const rawAppUrl = readTrimmedEnv("DATABASE_URL_APP");
  const rawOpsUrl = readTrimmedEnv("DATABASE_URL_OPS");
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
    if (process.env.VERCEL_ENV === "production") {
      if (!readTrimmedEnv("RESEND_API_KEY")) {
        missing.push("RESEND_API_KEY");
      }
      const emailFrom = readTrimmedEnv("EMAIL_FROM");
      if (!emailFrom) {
        missing.push("EMAIL_FROM");
      } else if (!isVerifiedSenderEmail(emailFrom)) {
        errors.push(
          "EMAIL_FROM must use a verified sender domain in production (onboarding@resend.dev is not allowed).",
        );
      }
    }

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
