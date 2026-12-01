
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AuditLogClient } from "@/lib/audit";

const { loggerError } = vi.hoisted(() => ({
  loggerError: vi.fn(),
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    error: loggerError,
  },
}));

import {
  createAuditLog,
  sanitizeAuditDetails,
} from "@/lib/audit";

describe("Audit Details Sanitization", () => {
  it("redacts sensitive fields", () => {
    const result = sanitizeAuditDetails({
      userId: "user_123",
      password: "secret-password",
      apiKey: "atlas_live_secret",
      authorization: "Bearer sensitive-token",
      cookie: "session=secret",
      invitationToken: "invite-secret",
      nested: {
        accessToken: "access-secret",
        clientSecret: "client-secret",
        normalField: "visible",
      },
    });

    expect(result.userId).toBe("user_123");
    expect(result.password).toBe("[REDACTED]");
    expect(result.apiKey).toBe("[REDACTED]");
    expect(result.authorization).toBe("[REDACTED]");
    expect(result.cookie).toBe("[REDACTED]");
    expect(result.invitationToken).toBe("[REDACTED]");

    expect(result.nested).toEqual({
      accessToken: "[REDACTED]",
      clientSecret: "[REDACTED]",
      normalField: "visible",
    });
  });

  it("redacts sensitive fields inside arrays", () => {
    const result = sanitizeAuditDetails({
      members: [
        {
          id: "member_1",
          token: "secret-token",
        },
        {
          id: "member_2",
          password: "secret-password",
        },
      ],
    });

    expect(result.members).toEqual([
      {
        id: "member_1",
        token: "[REDACTED]",
      },
      {
        id: "member_2",
        password: "[REDACTED]",
      },
    ]);
  });

  it("serializes Date values as ISO strings", () => {
    const date = new Date("2026-11-23T10:00:00.000Z");

    const result = sanitizeAuditDetails({
      createdAt: date,
    });

    expect(result.createdAt).toBe(
      "2026-11-23T10:00:00.000Z",
    );
  });

  it("handles invalid Date values safely", () => {
    const result = sanitizeAuditDetails({
      createdAt: new Date("invalid-date"),
    });

    expect(result.createdAt).toBe("[Invalid Date]");
  });

  it("converts BigInt values into strings", () => {
    const result = sanitizeAuditDetails({
      eventCount: BigInt("9007199254740993"),
    });

    expect(result.eventCount).toBe("9007199254740993");
  });

  it("handles circular references safely", () => {
    const circular: Record<string, unknown> = {
      name: "organization",
    };

    circular.self = circular;

    const result = sanitizeAuditDetails(circular);

    expect(result.name).toBe("organization");
    expect(result.self).toBe("[Circular]");

    expect(() => JSON.stringify(result)).not.toThrow();
  });

  it("preserves repeated non-circular object references", () => {
    const shared = {
      name: "shared",
    };

    const result = sanitizeAuditDetails({
      first: shared,
      second: shared,
    });

    expect(result.first).toEqual({ name: "shared" });
    expect(result.second).toEqual({ name: "shared" });
  });

  it("does not redact ordinary words ending in key", () => {
    const result = sanitizeAuditDetails({
      monkey: "visible",
      apiKey: "secret",
    });

    expect(result.monkey).toBe("visible");
    expect(result.apiKey).toBe("[REDACTED]");
  });

  it("handles deeply nested objects without infinite recursion", () => {
    let nested: Record<string, unknown> = {
      value: "end",
    };

    for (let i = 0; i < 15; i++) {
      nested = {
        child: nested,
      };
    }

    const result = sanitizeAuditDetails(nested);

    expect(() => JSON.stringify(result)).not.toThrow();
  });

  it("returns an empty object when details are omitted", () => {
    expect(sanitizeAuditDetails()).toEqual({});
  });
});

describe("createAuditLog", () => {
  let tx: AuditLogClient;

  beforeEach(() => {
    vi.clearAllMocks();

    tx = {
      $executeRawUnsafe: vi.fn().mockResolvedValue(1),
    };
  });

  it("inserts sanitized audit details using parameterized SQL", async () => {
    await createAuditLog(tx, {
      actorId: "user_123",
      action: "api_key:revoke",
      targetType: "api_key",
      targetId: "key_123",
      details: {
        organizationId: "org_123",
        apiKey: "secret-api-key",
      },
      requestId: "req_123",
    });

    expect(tx.$executeRawUnsafe).toHaveBeenCalledTimes(1);

   const call = vi.mocked(tx.$executeRawUnsafe).mock.calls[0];

expect(call).toBeDefined();

if (!call) {
  throw new Error("Expected audit INSERT call");
}

const [query, id, actorId, action, targetType, targetId, json, createdAt] =
  call;

    expect(query).toContain('INSERT INTO "public"."audit_logs"');
    expect(query).not.toContain("RETURNING");

    expect(id).toEqual(expect.any(String));
    expect(actorId).toBe("user_123");
    expect(action).toBe("api_key:revoke");
    expect(targetType).toBe("api_key");
    expect(targetId).toBe("key_123");

    expect(JSON.parse(json as string)).toEqual({
      organizationId: "org_123",
      apiKey: "[REDACTED]",
      requestId: "req_123",
    });

    expect(createdAt).toBeInstanceOf(Date);
  });

  it("propagates database insertion failures", async () => {
    const databaseError = new Error("Database insert failed");

    vi.mocked(tx.$executeRawUnsafe).mockRejectedValueOnce(
      databaseError,
    );

    await expect(
      createAuditLog(tx, {
        actorId: "user_123",
        action: "member:update_role",
        targetType: "member",
        targetId: "member_123",
      }),
    ).rejects.toBe(databaseError);

    expect(loggerError).toHaveBeenCalledWith(
      "Failed to write audit log",
      expect.objectContaining({
        action: "member:update_role",
        actorId: "user_123",
        error: "Error",
      }),
    );
  });

  it("does not log the raw database error message", async () => {
    const databaseError = new Error(
      "Database failed with password=secret123",
    );

    vi.mocked(tx.$executeRawUnsafe).mockRejectedValueOnce(
      databaseError,
    );

    await expect(
      createAuditLog(tx, {
        actorId: "user_123",
        action: "api_key:revoke",
        targetType: "api_key",
        targetId: "key_123",
      }),
    ).rejects.toThrow();

    const loggedArguments = JSON.stringify(
      loggerError.mock.calls,
    );

    expect(loggedArguments).not.toContain("secret123");
  });
});
