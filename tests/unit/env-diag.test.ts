import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as envDiagGet } from "@/app/api/internal/env-diag/route";
import { diagnosePostgresConnectionUrl, diagnoseServerDatabaseEnv } from "@/lib/env";
import { register as registerInstrumentation } from "@/instrumentation";

describe("Temporary production env diagnostic endpoint", () => {
  const trackedKeys = [
    "CRON_SECRET",
    "DATABASE_URL_APP",
    "DATABASE_URL_OPS",
    "VERCEL_ENV",
    "VITEST",
    "CI",
    "NEXT_RUNTIME",
    "NEXT_PHASE",
    "AUTH_SECRET",
    "AUTH_URL",
    "RATE_LIMIT_SECRET",
  ] as const;

  const originalEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of trackedKeys) {
      originalEnv[key] = process.env[key];
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const key of trackedKeys) {
      const rec = process.env as Record<string, string | undefined>;
      if (originalEnv[key] === undefined) {
        delete rec[key];
      } else {
        rec[key] = originalEnv[key];
      }
    }
  });

  it("rejects unauthorized requests with 401 and no secret exposure", async () => {
    process.env.CRON_SECRET = "super-secret-cron-token-123456";

    const missingAuth = await envDiagGet(
      new Request("https://atlas.example.com/api/internal/env-diag"),
    );
    expect(missingAuth.status).toBe(401);

    const wrongAuth = await envDiagGet(
      new Request("https://atlas.example.com/api/internal/env-diag", {
        headers: { authorization: "Bearer wrong-token" },
      }),
    );
    expect(wrongAuth.status).toBe(401);
    const bodyText = await wrongAuth.text();
    expect(bodyText).not.toContain("super-secret-cron-token-123456");

    delete process.env.CRON_SECRET;
    const unsetSecret = await envDiagGet(
      new Request("https://atlas.example.com/api/internal/env-diag", {
        headers: { authorization: "Bearer " },
      }),
    );
    expect(unsetSecret.status).toBe(401);
  });

  it("returns sanitized metadata and never leaks credentials, hosts, DB names, or query strings", async () => {
    const secretUserApp = "atlas_unique_app_role_xyz";
    const secretPassApp = "AppSecretPass!987";
    const secretUserOps = "atlas_unique_ops_role_abc";
    const secretPassOps = "OpsSecretPass#654";
    const secretHost = "dpg-secret-render-host-999.oregon-postgres.render.com";
    const secretDb = "secret_render_database_01";
    const secretQueryParam = "secret_app_name_token";
    const cronSecret = "cron-bearer-secret-9999999999";

    process.env.CRON_SECRET = cronSecret;
    process.env.DATABASE_URL_APP = `postgresql://${secretUserApp}:${secretPassApp}@${secretHost}:5432/${secretDb}?sslmode=verify-full&application_name=${secretQueryParam}`;
    process.env.DATABASE_URL_OPS = `postgresql://${secretUserOps}:${secretPassOps}@${secretHost}:5432/${secretDb}?sslmode=require`;

    const res = await envDiagGet(
      new Request("https://atlas.example.com/api/internal/env-diag", {
        headers: { authorization: `Bearer ${cronSecret}` },
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");

    const data = await res.json();
    expect(data.distinctUsernames).toBe(true);
    expect(data.DATABASE_URL_APP).toMatchObject({
      exists: true,
      postgresProtocolValid: true,
      hostnameDetected: true,
      databasePathDetected: true,
      sslMode: "verify-full",
      sslModeDetected: true,
      sslModeValid: true,
      accepted: true,
      failureReason: "NONE",
    });
    expect(data.DATABASE_URL_OPS).toMatchObject({
      exists: true,
      postgresProtocolValid: true,
      hostnameDetected: true,
      databasePathDetected: true,
      sslMode: "require",
      sslModeDetected: true,
      sslModeValid: true,
      accepted: true,
      failureReason: "NONE",
    });

    const serialized = JSON.stringify(data);
    for (const sensitive of [
      secretUserApp,
      secretPassApp,
      secretUserOps,
      secretPassOps,
      secretHost,
      secretDb,
      secretQueryParam,
      cronSecret,
      "postgresql://",
    ]) {
      expect(serialized).not.toContain(sensitive);
    }
  });

  it("reports exact sanitized failure reasons for invalid, insecure, shared-role, and missing URLs", () => {
    process.env.DATABASE_URL_APP =
      "DATABASE_URL_APP=postgresql://u1:p1@dpg-1.render.com/db?sslmode=disable";
    process.env.DATABASE_URL_OPS =
      "postgresql://u2:p2@dpg-1.render.com:5432/db/?sslmode=verify-full";

    const report = diagnoseServerDatabaseEnv();
    expect(report.distinctUsernames).toBeNull();
    expect(report.DATABASE_URL_APP).toMatchObject({
      exists: true,
      hasEnvAssignmentPrefix: true,
      accepted: false,
      sslMode: "disable",
      sslModeValid: false,
      failureReason: "PREFIXED_WITH_ENV_ASSIGNMENT",
    });
    expect(report.DATABASE_URL_OPS).toMatchObject({
      exists: true,
      hostnameDetected: true,
      databasePathDetected: true,
      sslMode: "verify-full",
      sslModeValid: true,
      accepted: false,
      failureReason: "TRAILING_SLASH_ON_DATABASE_PATH",
    });

    const sharedA = "postgresql://same_user:pw1@dpg-1.render.com:5432/db?sslmode=verify-full";
    const sharedB = "postgresql://same_user:pw2@dpg-1.render.com:5432/db?sslmode=verify-full";
    process.env.DATABASE_URL_APP = sharedA;
    process.env.DATABASE_URL_OPS = sharedB;
    expect(diagnoseServerDatabaseEnv().distinctUsernames).toBe(false);

    expect(diagnosePostgresConnectionUrl(undefined)).toMatchObject({
      exists: false,
      accepted: false,
      failureReason: "MISSING_OR_EMPTY",
    });

    expect(
      diagnosePostgresConnectionUrl(
        "postgresql://u:p@dpg-1.render.com:5432/db?sslmode=disable",
      ),
    ).toMatchObject({
      sslMode: "disable",
      sslModeValid: false,
      accepted: false,
      failureReason: "INSECURE_SSL_MODE",
    });
  });

  it("logs sanitized diagnostic metadata without secrets before instrumentation throws", async () => {
    delete process.env.VITEST;
    delete process.env.CI;
    vi.stubEnv("NODE_ENV", "production");
    process.env.VERCEL_ENV = "production";
    process.env.NEXT_RUNTIME = "nodejs";
    delete process.env.NEXT_PHASE;
    process.env.AUTH_SECRET = "a".repeat(32);
    process.env.AUTH_URL = "https://atlas.example.com";
    process.env.RATE_LIMIT_SECRET = "b".repeat(32);
    process.env.CRON_SECRET = "c".repeat(32);
    process.env.DATABASE_URL_APP = "https://bad-user:bad-pw@bad-host.render.com/db";
    process.env.DATABASE_URL_OPS = "https://bad-ops:bad-pw2@bad-host.render.com/db";

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(registerInstrumentation()).rejects.toThrow("ATLAS ENV VALIDATION FAILED");

    expect(errSpy).toHaveBeenCalled();
    const logged = errSpy.mock.calls.flat().join(" ");
    expect(logged).toContain("[ATLAS ENV URL DIAGNOSTIC]");
    expect(logged).toContain("UNSUPPORTED_PROTOCOL");
    expect(logged).not.toContain("bad-pw");
    expect(logged).not.toContain("bad-host.render.com");
    expect(logged).not.toContain("bad-user");
  });
});
