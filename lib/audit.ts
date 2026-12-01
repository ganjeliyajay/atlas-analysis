
import { randomUUID } from "node:crypto";
import { logger } from "@/lib/logger";

const REDACTED = "[REDACTED]";
const CIRCULAR = "[Circular]";
const MAX_DEPTH = 10;

const REDACTED_KEYS = new Set([
  "password",
  "passwd",
  "token",
  "secret",
  "authorization",
  "cookie",
  "apikey",
  "keyhash",
  "invitetoken",
  "sessiontoken",
  "privatekey",
  "clientsecret",
  "credential",
  "credentials",
  "accesskey",
  "secretkey",
  "refreshkey",
]);

function isSensitiveAuditKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "");

  return (
    REDACTED_KEYS.has(normalized) ||
    normalized === "key" ||
    normalized.includes("token") ||
    normalized.includes("password") ||
    normalized.includes("authorization") ||
    normalized.includes("cookie") ||
    normalized.includes("credential") ||
    normalized.endsWith("secret") ||
    normalized.endsWith("apikey") ||
    normalized.endsWith("keyhash") ||
    normalized.endsWith("privatekey") ||
    normalized.endsWith("accesskey") ||
    normalized.endsWith("secretkey")
  );
}

function scrubValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === "bigint") {
    return value.toString();
  }

  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (typeof value === "function" || typeof value === "symbol") {
    return String(value);
  }

  if (depth > MAX_DEPTH) {
    return "[Truncated: Max Depth]";
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? "[Invalid Date]"
      : value.toISOString();
  }

  if (value instanceof Error) {
    return {
      name: value.name,
    };
  }

  if (typeof value !== "object") {
    return String(value);
  }

  if (seen.has(value)) {
    return CIRCULAR;
  }

  seen.add(value);

  try {
    if (Array.isArray(value)) {
      return value.map((item) =>
        scrubValue(item, seen, depth + 1),
      );
    }

    const result: Record<string, unknown> = {};

    for (const [key, item] of Object.entries(value)) {
      if (isSensitiveAuditKey(key)) {
        result[key] = REDACTED;
      } else {
        result[key] = scrubValue(item, seen, depth + 1);
      }
    }

    return result;
  } finally {
    seen.delete(value);
  }
}

export function sanitizeAuditDetails(
  details?: Record<string, unknown>,
): Record<string, unknown> {
  if (!details) {
    return {};
  }

  return scrubValue(
    details,
    new WeakSet<object>(),
    0,
  ) as Record<string, unknown>;
}

export type AuditLogParams = {
  actorId: string;
  action: string;
  targetType:
  | "organization"
  | "member"
  | "invitation"
  | "api_key"
  | "project";
  targetId: string;
  details?: Record<string, unknown>;
  requestId?: string;
};

export type AuditLogClient = {
  $executeRawUnsafe: (
    query: string,
    ...values: unknown[]
  ) => Promise<unknown>;
};

export async function createAuditLog(tx: AuditLogClient, params: AuditLogParams): Promise<void> {
  try {
    const sanitizedDetails = {
      ...sanitizeAuditDetails(params.details),...(params.requestId? { requestId: params.requestId }: {}),
    };

    const detailsJson = JSON.stringify(sanitizedDetails);

    if (typeof detailsJson !== "string") {
      throw new Error("Unable to serialize audit details");
    }

    const id = randomUUID();
    const now = new Date();

    await tx.$executeRawUnsafe(
      `INSERT INTO "public"."audit_logs"
      ("id", "actorId", "action", "targetType", "targetId", "details", "createdAt")
      VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      id,
      params.actorId,
      params.action,
      params.targetType,
      params.targetId,
      detailsJson,
      now,
    );
  } catch (err) {
    logger.error("Failed to write audit log", {
      action: params.action,
      actorId: params.actorId,
      targetType: params.targetType,
      targetId: params.targetId,
      error:
        err instanceof Error
          ? err.name
          : "UnknownError",
    });
    throw err;
  }
}
