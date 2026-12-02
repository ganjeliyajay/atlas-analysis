import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAppBaseUrl,
  getPgPoolMax,
  isEmailConfigured,
  isProductionEmailRuntime,
  isVerifiedSenderEmail,
  normalizeDatabaseUrl,
  parsePostgresConnectionUrl,
  validateServerEnv,
} from "@/lib/env";
import {
  ResendEmailProvider,
  UnconfiguredProductionEmailProvider,
  createEmailProvider,
  emailService,
} from "@/lib/email";
import { register as registerInstrumentation } from "@/instrumentation";
import * as rollupsModule from "@/lib/analytics/rollups";
import { GET as rollupsGet, POST as rollupsPost } from "@/app/api/cron/rollups/route";

const TRACKED_ENV_KEYS = [
  "VITEST",
  "CI",
  "NEXT_RUNTIME",
  "NEXT_PHASE",
  "VERCEL",
  "VERCEL_ENV",
  "VERCEL_URL",
  "VERCEL_PROJECT_PRODUCTION_URL",
  "AUTH_URL",
  "NEXTAUTH_URL",
  "AUTH_SECRET",
  "NEXTAUTH_SECRET",
  "RATE_LIMIT_SECRET",
  "DATABASE_URL",
  "DATABASE_URL_APP",
  "DATABASE_URL_OPS",
  "DATABASE_URL_MIGRATION",
  "ATLAS_PG_POOL_MAX",
  "RESEND_API_KEY",
  "EMAIL_FROM",
  "CRON_SECRET",
  "ATLAS_TEST_EMAIL_OUTBOX_PATH",
] as const;

describe("Vercel + Render production readiness", () => {
  const originalEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of TRACKED_ENV_KEYS) {
      originalEnv[key] = process.env[key];
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const key of TRACKED_ENV_KEYS) {
      if (originalEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = originalEnv[key];
      }
    }
  });

  describe("getAppBaseUrl precedence and Vercel environment rules", () => {
    it("prefers AUTH_URL over NEXTAUTH_URL when origins match", () => {
      process.env.AUTH_URL = "https://analytics.example.com/";
      process.env.NEXTAUTH_URL = "https://analytics.example.com";
      expect(getAppBaseUrl()).toBe("https://analytics.example.com");
    });

    it("throws when AUTH_URL and NEXTAUTH_URL specify conflicting origins", () => {
      process.env.AUTH_URL = "https://primary.example.com";
      process.env.NEXTAUTH_URL = "https://secondary.example.com";
      expect(() => getAppBaseUrl()).toThrow();
    });

    it("uses dynamic VERCEL_URL on Vercel Preview and ignores VERCEL_PROJECT_PRODUCTION_URL", () => {
      delete process.env.AUTH_URL;
      delete process.env.NEXTAUTH_URL;
      process.env.VERCEL_ENV = "preview";
      process.env.VERCEL_URL = "atlas-git-deploy-team.vercel.app";
      process.env.VERCEL_PROJECT_PRODUCTION_URL = "atlas.example.com";
      expect(getAppBaseUrl()).toBe("https://atlas-git-deploy-team.vercel.app");
    });

    it("rejects localhost URLs in Vercel production", () => {
      process.env.VERCEL_ENV = "production";
      process.env.AUTH_URL = "http://localhost:3000";
      delete process.env.NEXTAUTH_URL;
      expect(() => getAppBaseUrl()).toThrow();
    });
  });

  describe("getPgPoolMax serverless pooling", () => {
    it("defaults to 3 on Vercel when ATLAS_PG_POOL_MAX is unset", () => {
      delete process.env.ATLAS_PG_POOL_MAX;
      process.env.VERCEL = "1";
      expect(getPgPoolMax()).toBe(3);
    });

    it("respects explicit positive ATLAS_PG_POOL_MAX override", () => {
      process.env.VERCEL = "1";
      process.env.ATLAS_PG_POOL_MAX = "5";
      expect(getPgPoolMax()).toBe(5);
    });

    it("returns undefined outside Vercel when unset", () => {
      delete process.env.VERCEL;
      delete process.env.ATLAS_PG_POOL_MAX;
      expect(getPgPoolMax()).toBeUndefined();
    });
  });

  describe("validateServerEnv production guardrails", () => {
    function setValidVercelProductionEnv() {
      vi.stubEnv("NODE_ENV", "production");
      delete process.env.VITEST;
      process.env.VERCEL = "1";
      process.env.VERCEL_ENV = "production";
      process.env.AUTH_SECRET = "a".repeat(32);
      process.env.NEXTAUTH_SECRET = "a".repeat(32);
      process.env.RATE_LIMIT_SECRET = "c".repeat(32);
      process.env.AUTH_URL = "https://atlas.example.com";
      process.env.NEXTAUTH_URL = "https://atlas.example.com";
      process.env.DATABASE_URL_APP =
        "postgresql://atlas_app:secret@dpg-123.oregon-postgres.render.com/atlas_prod?sslmode=verify-full";
      process.env.DATABASE_URL_OPS =
        "postgresql://atlas_ops:secret@dpg-123.oregon-postgres.render.com/atlas_prod?sslmode=verify-full";
      process.env.RESEND_API_KEY = "re_live_example_key";
      process.env.EMAIL_FROM = "ATLAS Analytics <noreply@atlas.example.com>";
      process.env.CRON_SECRET = "b".repeat(32);
      delete process.env.DATABASE_URL_MIGRATION;
    }

    it("accepts a clean Render + Vercel production configuration with email enabled", () => {
      setValidVercelProductionEnv();
      const res = validateServerEnv();
      expect(res).toEqual({ valid: true, missing: [], errors: [] });
      expect(isEmailConfigured()).toBe(true);
    });

    it("accepts Render + Vercel production configuration without RESEND_API_KEY or EMAIL_FROM", async () => {
      setValidVercelProductionEnv();
      delete process.env.RESEND_API_KEY;
      delete process.env.EMAIL_FROM;
      delete process.env.CI;
      process.env.NEXT_RUNTIME = "nodejs";
      delete process.env.NEXT_PHASE;

      const res = validateServerEnv();
      expect(res).toEqual({ valid: true, missing: [], errors: [] });
      expect(isEmailConfigured()).toBe(false);
      await expect(registerInstrumentation()).resolves.toBeUndefined();
    });

    it("still strictly enforces DATABASE_URL_APP, DATABASE_URL_OPS, AUTH_SECRET, AUTH_URL, RATE_LIMIT_SECRET, and CRON_SECRET", () => {
      setValidVercelProductionEnv();
      delete process.env.RESEND_API_KEY;
      delete process.env.EMAIL_FROM;

      delete process.env.DATABASE_URL_APP;
      expect(validateServerEnv().missing).toContain("DATABASE_URL_APP");

      setValidVercelProductionEnv();
      delete process.env.DATABASE_URL_OPS;
      expect(validateServerEnv().missing).toContain("DATABASE_URL_OPS");

      setValidVercelProductionEnv();
      delete process.env.AUTH_SECRET;
      delete process.env.NEXTAUTH_SECRET;
      expect(validateServerEnv().missing).toContain("AUTH_SECRET");

      setValidVercelProductionEnv();
      delete process.env.RATE_LIMIT_SECRET;
      expect(validateServerEnv().missing).toContain("RATE_LIMIT_SECRET");

      setValidVercelProductionEnv();
      delete process.env.CRON_SECRET;
      expect(validateServerEnv().missing).toContain("CRON_SECRET");

      setValidVercelProductionEnv();
      delete process.env.AUTH_URL;
      delete process.env.NEXTAUTH_URL;
      delete process.env.VERCEL_URL;
      delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
      expect(validateServerEnv().valid).toBe(false);
    });

    it("rejects DATABASE_URL_MIGRATION in Vercel production", () => {
      setValidVercelProductionEnv();
      process.env.DATABASE_URL_MIGRATION =
        "postgresql://atlas_migrator:secret@dpg-123.oregon-postgres.render.com/atlas_prod?sslmode=verify-full";
      const res = validateServerEnv();
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.includes("DATABASE_URL_MIGRATION"))).toBe(true);
    });

    it("rejects shared PostgreSQL roles between DATABASE_URL_APP and DATABASE_URL_OPS", () => {
      setValidVercelProductionEnv();
      process.env.DATABASE_URL_OPS =
        "postgresql://atlas_app:secret@dpg-123.oregon-postgres.render.com/atlas_prod?sslmode=verify-full";
      const res = validateServerEnv();
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.includes("separate"))).toBe(true);
    });

    it("rejects insecure sslmode in Vercel", () => {
      for (const badMode of ["disable", "no-verify", "allow"]) {
        setValidVercelProductionEnv();
        process.env.DATABASE_URL_APP =
          `postgresql://atlas_app:secret@dpg-123.oregon-postgres.render.com/atlas_prod?sslmode=${badMode}`;
        const res = validateServerEnv();
        expect(res.valid).toBe(false);
        expect(res.errors.some((e) => e.includes("sslmode"))).toBe(true);
      }
    });

    it("accepts valid Render PostgreSQL URLs, SSL params, quoted env pastes, and special password characters", () => {
      const validUrls = [
        "postgresql://atlas_app:simplePass123@dpg-123.oregon-postgres.render.com/atlas_prod",
        "postgres://atlas_app:simplePass123@dpg-123.oregon-postgres.render.com:5432/atlas_prod?sslmode=verify-full",
        "postgresql://atlas_app:p%2F%2B%3D%40ss@dpg-123.oregon-postgres.render.com:6432/atlas_prod?sslmode=require&pgbouncer=true",
        '"postgresql://atlas_app:quotedPass@dpg-123.oregon-postgres.render.com:5432/atlas_prod?sslmode=verify-full"',
        "'postgres://atlas_app:singleQuoted@dpg-123.oregon-postgres.render.com/atlas_prod?ssl=true'",
        "postgresql://atlas_app:ab/cd+e=1@dpg-123.oregon-postgres.render.com:5432/atlas_prod?sslmode=verify-full",
        "postgresql://atlas_app:p#ss?w[r]d%xx@dpg-123.oregon-postgres.render.com:5432/atlas_prod?sslmode=require",
        "postgresql://atlas_app:p@ss/123@dpg-123.oregon-postgres.render.com/atlas_prod?sslmode=verify-full&application_name=app@prod",
        "postgresql://atlas_app:p#ss/123@dpg-123.oregon-postgres.render.com:/atlas_prod?sslmode=verify-full",
        "postgresql://atlas_app:p#ss?w[r]d@dpg_123.oregon-postgres.render.com:5432/atlas_prod?sslmode=verify-full",
      ];

      for (const candidate of validUrls) {
        const parsed = parsePostgresConnectionUrl(candidate);
        expect(parsed).not.toBeNull();
        expect(parsed?.username).toBe("atlas_app");
        expect(parsed?.hostname).toMatch(/^dpg[-_]123\.oregon-postgres\.render\.com$/);
        expect(parsed?.database).toBe("atlas_prod");

        const normalized = normalizeDatabaseUrl(candidate);
        expect(() => new URL(normalized)).not.toThrow();

        setValidVercelProductionEnv();
        process.env.DATABASE_URL_APP = candidate;
        process.env.DATABASE_URL_OPS =
          "postgresql://atlas_ops:op/pw#2@dpg-123.oregon-postgres.render.com:5432/atlas_prod?sslmode=verify-full";
        expect(validateServerEnv()).toEqual({ valid: true, missing: [], errors: [] });
      }
    });

    it("rejects missing, empty-quoted, wrong-protocol, invisible Unicode, and malformed PostgreSQL URLs with non-sensitive hints", () => {
      setValidVercelProductionEnv();
      process.env.DATABASE_URL_APP = '""';
      const emptyQuoted = validateServerEnv();
      expect(emptyQuoted.valid).toBe(false);
      expect(emptyQuoted.missing).toContain("DATABASE_URL_APP");

      const malformedCases: Array<{ url: string; hint: string }> = [
        { url: "not-a-url", hint: "missing postgres:// or postgresql:// scheme" },
        {
          url: "https://atlas_app:pass@dpg-123.oregon-postgres.render.com/atlas_prod",
          hint: "unsupported URL protocol",
        },
        {
          url: "mysql://atlas_app:pass@dpg-123.oregon-postgres.render.com:3306/atlas_prod",
          hint: "unsupported URL protocol",
        },
        { url: "postgresql://", hint: "missing @ authority separator" },
        {
          url: "postgresql://atlas_app:pass@",
          hint: "invalid port, empty host/user, or malformed authority",
        },
        {
          url: "postgresql://atlas_app:pass@dpg-123.oregon-postgres.render.com:5432",
          hint: "missing database path",
        },
        {
          url: "postgresql://atlas_app:pass@dpg-123.oregon-postgres.render.com:5432/",
          hint: "missing database path",
        },
        {
          url: "postgresql://atlas_app:pass@dpg-123.oregon-postgres.render.com:5432//atlas_prod",
          hint: "trailing or nested slash in database path",
        },
        {
          url: "postgresql://atlas_app:pass@dpg-123.oregon-postgres.render.com:99999/atlas_prod",
          hint: "invalid port, empty host/user, or malformed authority",
        },
        {
          url: "postgresql://atlas_app:secretZero\u200BWidth@dpg-123.oregon-postgres.render.com:5432/atlas_prod",
          hint: "contains whitespace, newline, or invisible character",
        },
        {
          url: "DATABASE_URL_APP=postgresql://atlas_app:pass@dpg-123.oregon-postgres.render.com:5432/atlas_prod",
          hint: "prefixed with ENV_NAME=",
        },
      ];

      for (const { url: badUrl, hint } of malformedCases) {
        expect(parsePostgresConnectionUrl(badUrl)).toBeNull();

        setValidVercelProductionEnv();
        process.env.DATABASE_URL_APP = badUrl;
        const res = validateServerEnv();
        expect(res.valid).toBe(false);
        expect(res.errors).toEqual([
          `DATABASE_URL_APP must be a valid PostgreSQL connection URL (${hint}).`,
        ]);
        expect(res.errors.join(" ")).not.toContain("secretZero");
        expect(res.errors.join(" ")).not.toContain("dpg-123");
        expect(res.errors.join(" ")).not.toContain("atlas_prod");
      }
    });

    it("disables production email delivery safely without crashing when EMAIL_FROM is unverified or RESEND_API_KEY is missing", async () => {
      expect(isVerifiedSenderEmail("onboarding@resend.dev")).toBe(false);
      expect(isVerifiedSenderEmail("ATLAS <onboarding@resend.dev>")).toBe(false);
      expect(isVerifiedSenderEmail("ATLAS <noreply@atlas.example.com>")).toBe(true);

      delete process.env.VITEST;
      vi.stubEnv("NODE_ENV", "production");
      process.env.VERCEL_ENV = "production";
      process.env.AUTH_URL = "https://atlas.example.com";
      delete process.env.NEXTAUTH_URL;
      delete process.env.ATLAS_TEST_EMAIL_OUTBOX_PATH;

      expect(isProductionEmailRuntime()).toBe(true);

      // Missing RESEND_API_KEY & EMAIL_FROM: disabled with EMAIL_NOT_CONFIGURED
      delete process.env.RESEND_API_KEY;
      delete process.env.EMAIL_FROM;
      expect(isEmailConfigured()).toBe(false);
      expect(emailService.isConfigured?.()).toBe(false);
      const disabledProvider = createEmailProvider();
      expect(disabledProvider).toBeInstanceOf(UnconfiguredProductionEmailProvider);
      await expect(
        emailService.sendVerificationEmail({
          to: "user@example.com",
          name: "Test User",
          token: "verify-token-123",
          expiresAt: new Date("2026-12-02T00:00:00.000Z"),
        }),
      ).resolves.toMatchObject({
        success: false,
        code: "EMAIL_NOT_CONFIGURED",
        error: expect.stringMatching(/email service not configured/i),
      });

      // Unverified EMAIL_FROM with RESEND_API_KEY still disabled cleanly without falling back to onboarding@resend.dev
      process.env.RESEND_API_KEY = "re_live_example_key";
      process.env.EMAIL_FROM = "onboarding@resend.dev";
      const providerMissingVerifiedSender = createEmailProvider();
      expect(providerMissingVerifiedSender).toBeInstanceOf(
        UnconfiguredProductionEmailProvider,
      );

      const directResend = new ResendEmailProvider("re_live_example_key");
      const resendResult = await directResend.sendVerificationEmail({
        to: "user@example.com",
        name: "Test User",
        token: "verify-token-123",
        expiresAt: new Date("2026-12-02T00:00:00.000Z"),
      });
      expect(resendResult.success).toBe(false);
      expect(resendResult.code).toBe("EMAIL_NOT_CONFIGURED");
      expect(resendResult.error).toContain("EMAIL_FROM");

      // Valid RESEND_API_KEY + verified EMAIL_FROM enables Resend
      process.env.EMAIL_FROM = "ATLAS <noreply@atlas.example.com>";
      expect(isEmailConfigured()).toBe(true);
      expect(emailService.isConfigured?.()).toBe(true);
      expect(createEmailProvider()).toBeInstanceOf(ResendEmailProvider);

      delete process.env.RESEND_API_KEY;
      const providerMissingKey = createEmailProvider();
      expect(providerMissingKey).toBeInstanceOf(UnconfiguredProductionEmailProvider);
    });

    it("falls back safely to DevelopmentEmailProvider on Vercel Preview without RESEND_API_KEY", () => {
      delete process.env.VITEST;
      vi.stubEnv("NODE_ENV", "production");
      process.env.VERCEL_ENV = "preview";
      delete process.env.RESEND_API_KEY;
      delete process.env.EMAIL_FROM;
      delete process.env.ATLAS_TEST_EMAIL_OUTBOX_PATH;

      expect(isProductionEmailRuntime()).toBe(false);
      expect(createEmailProvider().name).toBe("development");
    });
  });

  describe("/api/cron/rollups GET and POST compatibility", () => {
    it("rejects unauthorized GET and POST requests with 401", async () => {
      process.env.CRON_SECRET = "cron-secret-value-for-tests-1234";

      const getRes = await rollupsGet(
        new Request("https://atlas.example.com/api/cron/rollups", {
          method: "GET",
          headers: { authorization: "Bearer wrong-secret" },
        }),
      );
      expect(getRes.status).toBe(401);

      const postRes = await rollupsPost(
        new Request("https://atlas.example.com/api/cron/rollups", {
          method: "POST",
          headers: { authorization: "Bearer wrong-secret" },
          body: "{}",
        }),
      );
      expect(postRes.status).toBe(401);
    });

    it("executes rollups cleanly on authorized GET and rejects unexpected POST fields", async () => {
      process.env.CRON_SECRET = "cron-secret-value-for-tests-1234";
      const spy = vi.spyOn(rollupsModule, "rebuildEventRollups").mockResolvedValue({
        hourlyBucketsRebuilt: 10,
        dailyBucketsRebuilt: 4,
        hourlyFrom: "2026-11-28T00:00:00.000Z",
        dailyFrom: "2026-09-02T00:00:00.000Z",
      });

      const getRes = await rollupsGet(
        new Request("https://atlas.example.com/api/cron/rollups", {
          method: "GET",
          headers: { authorization: "Bearer cron-secret-value-for-tests-1234" },
        }),
      );
      expect(getRes.status).toBe(200);
      await expect(getRes.json()).resolves.toMatchObject({
        success: true,
        hourlyBucketsRebuilt: 10,
        dailyBucketsRebuilt: 4,
      });
      expect(spy).toHaveBeenCalledTimes(1);

      const badPostRes = await rollupsPost(
        new Request("https://atlas.example.com/api/cron/rollups", {
          method: "POST",
          headers: {
            authorization: "Bearer cron-secret-value-for-tests-1234",
            "content-type": "application/json",
          },
          body: JSON.stringify({ unexpected: true }),
        }),
      );
      expect(badPostRes.status).toBe(400);
    });

    it("returns 409 ROLLUP_IN_PROGRESS when advisory lock reports concurrent execution", async () => {
      process.env.CRON_SECRET = "cron-secret-value-for-tests-1234";
      vi.spyOn(rollupsModule, "rebuildEventRollups").mockRejectedValue(
        new rollupsModule.RollupInProgressError(),
      );

      const res = await rollupsGet(
        new Request("https://atlas.example.com/api/cron/rollups", {
          method: "GET",
          headers: { authorization: "Bearer cron-secret-value-for-tests-1234" },
        }),
      );
      expect(res.status).toBe(409);
      await expect(res.json()).resolves.toMatchObject({
        code: "ROLLUP_IN_PROGRESS",
      });
    });
  });

  describe("LiveEventHub PgBouncer listener guard", () => {
    it("skips Postgres LISTEN/NOTIFY when ?pgbouncer=true or port 6432 is set on DATABASE_URL_APP", async () => {
      const poolCalls: unknown[] = [];
      const clientCalls: unknown[] = [];

      vi.resetModules();
      vi.doMock("pg", () => ({
        default: {
          Pool: class MockPool {
            constructor(opts: unknown) {
              poolCalls.push(opts);
            }
          },
          Client: class MockClient {
            constructor(opts: unknown) {
              clientCalls.push(opts);
            }
            async connect() {}
            async query() {}
            on() {}
          },
        },
      }));

      try {
        vi.stubEnv("NODE_ENV", "production");
        delete process.env.VERCEL;
        delete process.env.ATLAS_DISABLE_PG_LISTEN;
        delete process.env.DATABASE_URL_LIVE_EVENTS;

        process.env.DATABASE_URL_APP =
          "postgresql://atlas_app:p#ss@dpg-123.oregon-postgres.render.com:5432/atlas_prod?sslmode=verify-full&pgbouncer=true";
        const { LiveEventHub } = await import("@/lib/analytics/event-hub");
        new LiveEventHub();
        expect(poolCalls.length).toBe(0);
        expect(clientCalls.length).toBe(0);

        process.env.DATABASE_URL_APP =
          "postgresql://atlas_app:p#ss@dpg-123.oregon-postgres.render.com:6432/atlas_prod?sslmode=verify-full";
        new LiveEventHub();
        expect(poolCalls.length).toBe(0);
        expect(clientCalls.length).toBe(0);
      } finally {
        vi.doUnmock("pg");
        vi.resetModules();
      }
    });
  });
});
