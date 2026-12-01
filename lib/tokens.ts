import crypto from "node:crypto";
import { prisma } from "@/lib/prisma";
import { getRateLimitSecret } from "@/lib/env";

export type TokenType = "email_verification" | "password_reset";

export interface CreateTokenResult {
  rawToken: string;
  tokenHash: string;
  expiresAt: Date;
}

export type TokenConsumeResult =
  | { success: true; identifier: string }
  | { success: false; error: "INVALID_TOKEN" | "EXPIRED_TOKEN" };

const RATE_LIMIT_PREFIX_REGEX = /^[a-z0-9_-]{1,32}$/i;

/**
 * Generate 256-bit cryptographically secure random token in hex format (64 chars).
 */
export function generateSecureToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

/**
 * SHA-256 hash of raw token for safe persistent storage.
 */
export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token.trim()).digest("hex");
}

/**
 * Creates and stores a single-use verification or password-reset token hash.
 * Automatically invalidates any existing unused tokens for the same identifier and type.
 */
export async function createToken(
  identifier: string,
  type: TokenType,
  expiresInMinutes: number = 60,
): Promise<CreateTokenResult> {
  const normalizedIdentifier = identifier.trim().toLowerCase();
  const rawToken = generateSecureToken();
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + expiresInMinutes * 60 * 1000);

  await prisma.$transaction(async (tx) => {
    // Invalidate previous tokens for this identifier and type.
    await tx.verificationToken.deleteMany({
      where: {
        identifier: normalizedIdentifier,
        type,
      },
    });

    // Create new token record.
    await tx.verificationToken.create({
      data: {
        identifier: normalizedIdentifier,
        tokenHash,
        type,
        expiresAt,
      },
    });
  });

  return {
    rawToken,
    tokenHash,
    expiresAt,
  };
}

/**
 * Validates and atomically consumes a token, ensuring single-use and preventing replay/race conditions.
 */
export async function validateAndConsumeToken(
  rawToken: string,
  type: TokenType,
): Promise<TokenConsumeResult> {
  if (!rawToken || typeof rawToken !== "string" || rawToken.trim().length === 0) {
    return { success: false, error: "INVALID_TOKEN" };
  }

  const tokenHash = hashToken(rawToken);

  return await prisma.$transaction(async (tx) => {
    const record = await tx.verificationToken.findUnique({
      where: { tokenHash },
    });

    if (!record || record.type !== type) {
      return { success: false, error: "INVALID_TOKEN" };
    }

    if (record.expiresAt.getTime() <= Date.now()) {
      // Clean up expired token.
      await tx.verificationToken.delete({
        where: { id: record.id },
      }).catch(() => {});
      return { success: false, error: "EXPIRED_TOKEN" };
    }

    // Atomically delete the token to prevent any reuse or concurrent verification.
    await tx.verificationToken.delete({
      where: { id: record.id },
    });

    return { success: true, identifier: record.identifier };
  });
}

/**
 * Derives a keyed HMAC-SHA-256 rate-limit identifier using the server-side
 * RATE_LIMIT_SECRET so raw emails, IPs, and PII cannot be stored, logged, or
 * reversed via offline dictionary/rainbow attacks.
 */
export function hashRateLimitKey(prefix: string, rawIdentifier: string): string {
  const cleanPrefix = prefix.trim().toLowerCase();
  if (!RATE_LIMIT_PREFIX_REGEX.test(cleanPrefix)) {
    throw new Error("Invalid rate limit prefix.");
  }

  const normalized = rawIdentifier.trim().toLowerCase();
  if (!normalized) {
    throw new Error("Rate limit identifier cannot be empty.");
  }

  const secret = getRateLimitSecret();
  const hmac = crypto
    .createHmac("sha256", secret)
    .update(`${cleanPrefix}:${normalized}`, "utf8")
    .digest("hex");

  return `${cleanPrefix}:${hmac}`;
}

/**
 * Computes an HMAC-SHA-256 database key for arbitrary pre-formatted or scoped rate-limit keys.
 */
function computeDatabaseRateLimitKey(rawKey: string): string {
  const normalized = rawKey.trim().toLowerCase();
  if (!normalized) {
    throw new Error("Rate limit key cannot be empty.");
  }

  const secret = getRateLimitSecret();
  const colonIdx = normalized.indexOf(":");
  if (colonIdx > 0) {
    const prefix = normalized.slice(0, colonIdx);
    const identifier = normalized.slice(colonIdx + 1);
    if (RATE_LIMIT_PREFIX_REGEX.test(prefix) && identifier.length > 0) {
      const hmac = crypto
        .createHmac("sha256", secret)
        .update(`${prefix}:${identifier}`, "utf8")
        .digest("hex");
      return `${prefix}:${hmac}`;
    }
  }

  return crypto
    .createHmac("sha256", secret)
    .update(normalized, "utf8")
    .digest("hex");
}

/**
 * Bounded cleanup of expired rate-limit records using the resetAt index.
 */
export async function cleanupExpiredAuthRateLimits(limit: number = 100): Promise<number> {
  if (!Number.isInteger(limit) || limit <= 0 || limit > 1000) {
    throw new Error("Cleanup limit must be an integer between 1 and 1000.");
  }

  const deletedCount = await prisma.$executeRaw`
    DELETE FROM public.auth_rate_limits
    WHERE "key" IN (
      SELECT "key"
      FROM public.auth_rate_limits
      WHERE "resetAt" <= (NOW() AT TIME ZONE 'UTC')
      LIMIT ${limit}
    );
  `;

  return Number(deletedCount);
}

/**
 * Production-safe distributed rate limiter backed by PostgreSQL.
 *
 * Security & Reliability Guarantees:
 * 1. Atomic single-statement INSERT ... ON CONFLICT DO UPDATE (zero race conditions).
 * 2. Multi-instance safe across Vercel serverless lambdas.
 * 3. Keyed HMAC-SHA-256 identifiers using server-side RATE_LIMIT_SECRET (zero PII persisted).
 * 4. Automatic sliding window expiration and UTC reset.
 * 5. Fail-closed behavior: if secret is missing or DB is unreachable, rejects request.
 */
export async function checkAuthRateLimit(
  rawKey: string,
  maxRequests: number = 5,
  windowMs: number = 15 * 60 * 1000,
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const safeWindowMs = Number.isFinite(windowMs) && windowMs > 0 ? Math.trunc(windowMs) : 15 * 60 * 1000;

  if (!Number.isInteger(maxRequests) || maxRequests <= 0) {
    return {
      allowed: false,
      retryAfterSeconds: Math.ceil(safeWindowMs / 1000),
    };
  }

  try {
    const secureKey = computeDatabaseRateLimitKey(rawKey);

    const result = await prisma.$queryRaw<Array<{ count: number; resetAt: Date }>>`
      INSERT INTO public.auth_rate_limits ("key", "count", "resetAt", "updatedAt")
      VALUES (
        ${secureKey},
        1,
        (NOW() AT TIME ZONE 'UTC') + (${safeWindowMs} * INTERVAL '1 millisecond'),
        (NOW() AT TIME ZONE 'UTC')
      )
      ON CONFLICT ("key") DO UPDATE
      SET
        "count" = CASE
          WHEN public.auth_rate_limits."resetAt" <= (NOW() AT TIME ZONE 'UTC') THEN 1
          ELSE public.auth_rate_limits."count" + 1
        END,
        "resetAt" = CASE
          WHEN public.auth_rate_limits."resetAt" <= (NOW() AT TIME ZONE 'UTC')
            THEN (NOW() AT TIME ZONE 'UTC') + (${safeWindowMs} * INTERVAL '1 millisecond')
          ELSE public.auth_rate_limits."resetAt"
        END,
        "updatedAt" = (NOW() AT TIME ZONE 'UTC')
      RETURNING "count", "resetAt";
    `;

    if (!result || result.length === 0) {
      return { allowed: false, retryAfterSeconds: Math.ceil(safeWindowMs / 1000) };
    }

    // Probabilistic bounded cleanup of expired entries (~5% of calls)
    if (Math.random() < 0.05) {
      void cleanupExpiredAuthRateLimits(50).catch(() => {});
    }

    const { count, resetAt } = result[0]!;
    const now = Date.now();
    const resetTime = new Date(resetAt).getTime();

    if (count > maxRequests) {
      const retryAfterSeconds = Math.max(1, Math.ceil((resetTime - now) / 1000));
      return { allowed: false, retryAfterSeconds };
    }

    return { allowed: true, retryAfterSeconds: 0 };
  } catch (error) {
    console.error(
      "[AUTH_RATE_LIMITER] Database rate limiter unavailable, failing closed:",
      error instanceof Error ? error.message : "Unknown error",
    );
    // Strict fail-closed security boundary
    return {
      allowed: false,
      retryAfterSeconds: Math.ceil(safeWindowMs / 1000),
    };
  }
}
