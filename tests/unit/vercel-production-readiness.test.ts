import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAppBaseUrl,
  getPgPoolMax,
  isProductionEmailRuntime,
  isVerifiedSenderEmail,
  validateServerEnv,
} from "@/lib/env";
import {
  ResendEmailProvider,
  UnconfiguredProductionEmailProvider,
  createEmailProvider,
} from "@/lib/email";
import * as rollupsModule from "@/lib/analytics/rollups";
import { GET as rollupsGet, POST as rollupsPost } from "@/app/api/cron/rollups/route";

const TRACKED_ENV_KEYS = [
  "VITEST",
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

    it("accepts a clean Render + Vercel production configuration", () => {
      setValidVercelProductionEnv();
      const res = validateServerEnv();
      expect(res).toEqual({ valid: true, missing: [], errors: [] });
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
      setValidVercelProductionEnv();
      process.env.DATABASE_URL_APP =
        "postgresql://atlas_app:secret@dpg-123.oregon-postgres.render.com/atlas_prod?sslmode=disable";
      const res = validateServerEnv();
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.includes("sslmode"))).toBe(true);
    });

    it("requires verified EMAIL_FROM and rejects onboarding@resend.dev in production", () => {
      expect(isVerifiedSenderEmail("onboarding@resend.dev")).toBe(false);
      expect(isVerifiedSenderEmail("ATLAS <onboarding@resend.dev>")).toBe(false);
      expect(isVerifiedSenderEmail("ATLAS <noreply@atlas.example.com>")).toBe(true);

      setValidVercelProductionEnv();
      process.env.EMAIL_FROM = "ATLAS <onboarding@resend.dev>";
      const res = validateServerEnv();
      expect(res.valid).toBe(false);
      expect(res.errors.some((e) => e.includes("EMAIL_FROM"))).toBe(true);
    });
  });

  describe("production and preview email fail-closed behavior", () => {
    it("fails closed in production when EMAIL_FROM is unverified or RESEND_API_KEY is missing", async () => {
      delete process.env.VITEST;
      vi.stubEnv("NODE_ENV", "production");
      process.env.VERCEL_ENV = "production";
      process.env.AUTH_URL = "https://atlas.example.com";
      delete process.env.NEXTAUTH_URL;
      delete process.env.ATLAS_TEST_EMAIL_OUTBOX_PATH;

      expect(isProductionEmailRuntime()).toBe(true);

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
      expect(resendResult.error).toContain("EMAIL_FROM");

      delete process.env.RESEND_API_KEY;
      process.env.EMAIL_FROM = "ATLAS <noreply@atlas.example.com>";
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
});
