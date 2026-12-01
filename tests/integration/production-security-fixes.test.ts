
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { GET as healthRoute } from "@/app/api/health/route";

describe("Production Security Hardening & CI Fixes Regression Suite", () => {
  // ==========================================================================
  // 1. Tier 1 Role Provisioning Security Assertions
  // ==========================================================================

  describe("db-tier1-provision-roles security invariant verification", () => {
    const scriptPath = path.resolve(
      process.cwd(),
      "scripts/db-tier1-provision-roles.mjs"
    );

    const sqlPath = path.resolve(
      process.cwd(),
      "scripts/db-tier1-provision-roles.sql"
    );

    it("verifies that db-tier1-provision-roles.mjs contains NO hardcoded fallback passwords", () => {
      const scriptContent = fs.readFileSync(scriptPath, "utf8");

      // No hardcoded fallback passwords.
      expect(scriptContent).not.toContain("atlas_migrator_default_pw");
      expect(scriptContent).not.toContain("atlas_app_default_pw");
      expect(scriptContent).not.toContain("atlas_ops_default_pw");

      // Fail-closed secret validation.
      expect(scriptContent).toContain("getRequiredSecret");
      expect(scriptContent).toContain("DATABASE_URL_MIGRATION");
      expect(scriptContent).toContain("process.exitCode = 1");
    });

    it("verifies that Tier 1 provisioning enforces NOBYPASSRLS and NOINHERIT transactionally", () => {
      const sqlContent = fs.readFileSync(sqlPath, "utf8");

      // Silent NOTICE-based failure is not permitted.
      expect(sqlContent).not.toContain("RAISE NOTICE");

      // Function owner must not receive unnecessary BYPASSRLS and must not log in.
      expect(sqlContent).toContain("WITH NOLOGIN NOCREATEROLE NOINHERIT");
      expect(sqlContent).toContain("ALTER ROLE atlas_function_owner WITH NOBYPASSRLS");
      expect(sqlContent).toContain("atlas_function_owner role verification failed");
      expect(sqlContent).toContain("OR role_record.rolbypassrls");

      // Provisioning must execute transactionally.
      expect(sqlContent).toContain("BEGIN;");
      expect(sqlContent).toContain("COMMIT;");
    });
  });

  // ==========================================================================
  // 2. Tier 3 Post-Migration Security Assertions
  // ==========================================================================

  describe("db-tier3-normalize-ownership assertion verification", () => {
    const scriptPath = path.resolve(
      process.cwd(),
      "scripts/db-tier3-normalize-ownership.mjs"
    );

    it("verifies that Tier 3 validates roles, ownership, RLS and privileges", () => {
      const scriptContent = fs.readFileSync(scriptPath, "utf8");

      // Role attribute assertions.
      expect(scriptContent).toContain("REQUIRED_ROLES");

      expect(scriptContent).toContain(
        "atlas_function_owner must have NOLOGIN, NOINHERIT, and NOBYPASSRLS."
      );

      expect(scriptContent).toContain(
        "must have LOGIN and NOBYPASSRLS."
      );

      // Table ownership and tenant RLS assertions.
      expect(scriptContent).toContain(
        'expected "atlas_migrator"'
      );

      expect(scriptContent).toContain(
        "RLS is not enabled on"
      );

      // Function ownership and SECURITY DEFINER assertions.
      expect(scriptContent).toContain(
        "EXPECTED_SECURITY_DEFINER_FUNCTIONS"
      );

      expect(scriptContent).toContain(
        "must be SECURITY DEFINER"
      );

      expect(scriptContent).toContain(
  "consume_ingestion_tokens must be "
);

expect(scriptContent).toContain(
  "owned by atlas_migrator and remain SECURITY INVOKER."
);

      // Privilege leak assertions.
      expect(scriptContent).toContain(
        "atlas_ops can execute"
      );

      // Application audit log append-only assertion.
      expect(scriptContent).toContain(
        "audit_logs must allow atlas_app INSERT only."
      );

      // Transaction safety.
      expect(scriptContent).toContain(
        "await client.query('BEGIN')"
      );

      expect(scriptContent).toContain(
        "await client.query('ROLLBACK')"
      );

      expect(scriptContent).toContain(
        "await client.query('COMMIT')"
      );
    });
  });

  // ==========================================================================
  // 3. /api/health Endpoint Metric Protection
  // ==========================================================================

  describe("Health endpoint metric exposure security", () => {
    it("returns HTTP 200 without exposing userCount or metrics to unauthenticated callers", async () => {
      const request = new Request(
        "http://localhost:3000/api/health"
      );

      const response = await healthRoute(request);

      expect(response.status).toBe(200);

      const json = await response.json();

      expect(json.status).toBe("healthy");
      expect(json.services.database.status).toBe("connected");

      // Critical security assertion:
      // Metrics and userCount must NOT be exposed.
      expect(json.metrics).toBeUndefined();
      expect(json.userCount).toBeUndefined();
    });

    it("rejects unauthenticated callers requesting ?metrics=true with HTTP 401", async () => {
      const request = new Request(
        "http://localhost:3000/api/health?metrics=true"
      );

      const response = await healthRoute(request);

      expect(response.status).toBe(401);

      const json = await response.json();

      expect(json.error).toContain("Authentication required");
      expect(json.metrics).toBeUndefined();
    });

    it("allows authorized operators with CRON_SECRET bearer token to access metrics", async () => {
      const cronSecret =
        process.env.CRON_SECRET ||
        "atlas-test-cron-secret-32-characters-long";

      process.env.CRON_SECRET = cronSecret;

      const request = new Request(
        "http://localhost:3000/api/health?metrics=true",
        {
          headers: {
            authorization: `Bearer ${cronSecret}`,
          },
        }
      );

      const response = await healthRoute(request);

      expect(response.status).toBe(200);

      const json = await response.json();

      expect(json.status).toBe("healthy");
      expect(json.metrics).toBeDefined();
      expect(typeof json.metrics.userCount).toBe("number");
    });
  });
});
