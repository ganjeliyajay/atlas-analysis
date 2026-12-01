import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

describe("Phase 2 & Phase 3 Security Invariant Verification", () => {
  const rootDir = process.cwd();

  describe("Phase 2: Invitation Acceptance Security", () => {
    const acceptRoutePath = path.resolve(
      rootDir,
      "app/api/organization/invitations/accept/route.ts"
    );

    it("verifies prismaOps is completely eliminated from invitation acceptance", () => {
      const content = fs.readFileSync(acceptRoutePath, "utf8");

      // Critical requirement: prismaOps must NEVER be used by authenticated users accepting an invite
      expect(content).not.toContain("prismaOps");
      expect(content).not.toContain("lib/prisma-ops");

      // Uses standard application prisma client
      expect(content).toContain("@/lib/prisma");

      // Delegates to secure atomic database function
      expect(content).toContain("accept_organization_invitation");
    });

    it("verifies SHA-256 token hashing and secure session validation", () => {
      const content = fs.readFileSync(acceptRoutePath, "utf8");

      expect(content).toContain('crypto.createHash("sha256")');
      expect(content).toContain("session?.user?.id");
      expect(content).toContain("ACTIVE_ORG_COOKIE_NAME");
    });
  });

  describe("Phase 3: Database Security & Corrective Migrations", () => {
    const migrationPath = path.resolve(
      rootDir,
      "prisma/migrations/20261124110000_harden_ops_rls_and_invitation_accept/migration.sql"
    );

    it("verifies accept_organization_invitation SECURITY DEFINER specification", () => {
      const content = fs.readFileSync(migrationPath, "utf8");

      expect(content).toContain("CREATE OR REPLACE FUNCTION public.accept_organization_invitation");
      expect(content).toContain("SECURITY DEFINER");
      expect(content).toContain("SET search_path = pg_catalog");
      expect(content).toContain("REVOKE ALL ON FUNCTION public.accept_organization_invitation(TEXT) FROM PUBLIC;");
      expect(content).toContain("REVOKE ALL ON FUNCTION public.accept_organization_invitation(TEXT) FROM atlas_ops;");
      expect(content).toContain("GRANT EXECUTE ON FUNCTION public.accept_organization_invitation(TEXT) TO atlas_app;");
    });

    it("verifies update_organization_member_role strictly enforces NULL requested_role validation", () => {
      const content = fs.readFileSync(migrationPath, "utf8");

      expect(content).toContain("requested_role IS NULL OR requested_role NOT IN ('admin', 'member', 'viewer')");
      expect(content).toContain("RAISE EXCEPTION 'Invalid role assignment'");
    });

    it("verifies all 13 broad ops_all_* policies are dropped", () => {
      const content = fs.readFileSync(migrationPath, "utf8");

      const droppedPolicies = [
        "ops_all_analyticsevent",
        "ops_all_organization",
        "ops_all_organizationmember",
        "ops_all_organizationusage",
        "ops_all_project",
        "ops_all_api_keys",
        "ops_all_event_daily_rollups",
        "ops_all_event_hourly_rollups",
        "ops_all_ingestion_error_logs",
        "ops_all_ingestion_idempotency_keys",
        "ops_all_ingestion_rate_limit_buckets",
        "ops_all_ingestion_token_buckets",
        "ops_all_invitations",
      ];

      for (const policy of droppedPolicies) {
        expect(content).toContain(`DROP POLICY IF EXISTS ${policy}`);
      }
    });

    it("verifies least-privilege ops policies are established on approved tables only", () => {
      const content = fs.readFileSync(migrationPath, "utf8");

      expect(content).toContain("CREATE POLICY ops_select_organization");
      expect(content).toContain("CREATE POLICY ops_update_organization");
      expect(content).toContain("CREATE POLICY ops_select_organization_member");
      expect(content).toContain("CREATE POLICY ops_select_project");
      expect(content).toContain("CREATE POLICY ops_select_analytics_event");
      expect(content).toContain("CREATE POLICY ops_select_organization_usage");
      expect(content).toContain("CREATE POLICY ops_select_ingestion_error_logs");

      // Sensitive tables must have ZERO policies for atlas_ops
      expect(content).not.toContain("CREATE POLICY ops_all_api_keys");
      expect(content).not.toContain("CREATE POLICY ops_all_invitations");
      expect(content).not.toContain("CREATE POLICY ops_all_ingestion_token_buckets");
    });
  });

  describe("Tier 3 Normalization Script Assertions", () => {
    const tier3ScriptPath = path.resolve(
      rootDir,
      "scripts/db-tier3-normalize-ownership.mjs"
    );

    const tier3SqlPath = path.resolve(
      rootDir,
      "scripts/db-tier3-normalize-ownership.sql"
    );

    it("verifies FORCE RLS assertion is active in Tier 3 script", () => {
      const content = fs.readFileSync(tier3ScriptPath, "utf8");

      expect(content).toContain("forcerowsecurity");
      expect(content).toContain("RLS is not forced on");
    });

    it("verifies ingestion_rate_limit_buckets is included in TENANT_RLS_TABLES", () => {
      const content = fs.readFileSync(tier3ScriptPath, "utf8");

      expect(content).toContain("'ingestion_rate_limit_buckets'");
    });

    it("verifies _prisma_migrations access isolation assertion for atlas_app", () => {
      const content = fs.readFileSync(tier3ScriptPath, "utf8");

      expect(content).toContain("_prisma_migrations");
      expect(content).toContain("atlas_app must have zero privileges on _prisma_migrations");
    });

    it("verifies forbidden table isolation assertion for atlas_ops", () => {
      const content = fs.readFileSync(tier3ScriptPath, "utf8");

      expect(content).toContain("forbiddenOpsTables");
      expect(content).toContain("atlas_ops must not have SELECT access to");
    });

    it("verifies audit_logs append-only assertions for both atlas_app and atlas_ops", () => {
      const content = fs.readFileSync(tier3ScriptPath, "utf8");

      expect(content).toContain("audit_logs must allow atlas_app INSERT only");
      expect(content).toContain("audit_logs must allow atlas_ops INSERT only");
    });

    it("verifies function ownership includes accept_organization_invitation and isolates token buckets", () => {
      const scriptContent = fs.readFileSync(tier3ScriptPath, "utf8");
      const sqlContent = fs.readFileSync(tier3SqlPath, "utf8");

      expect(scriptContent).toContain("public.accept_organization_invitation(text)");
      expect(sqlContent).toContain("accept_organization_invitation");
      expect(scriptContent).toContain("atlas_function_owner must not have SELECT access to ingestion_token_buckets");
    });
  });

  describe("Phase 1.5 UI Hardcoded Credentials Removal", () => {
    const loginPagePath = path.resolve(
      rootDir,
      "app/(auth)/login/page.tsx"
    );

    it("verifies no demo account buttons or hardcoded credentials exist in login UI", () => {
      const content = fs.readFileSync(loginPagePath, "utf8");

      expect(content).not.toContain("fillDemoAccount");
      expect(content).not.toContain("Fill Demo Login");
      expect(content).not.toContain("jay@atlasanalytics.io");
      expect(content).not.toContain("AtlasAnalytics2026!");
    });
  });
});
