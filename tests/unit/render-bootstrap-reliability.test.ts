import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  buildPrismaSafeMigrationUrl,
  isMigrationRecordedApplied,
  isTransientP1001Error,
  redactDatabaseUrls,
  runPrismaCommandWithP1001Retry,
  runRenderBootstrap,
} from "../../scripts/db-render-bootstrap-migrations.mjs";

describe("Render Bootstrap Prisma P1001 Reliability & Security Guards", () => {
  describe("buildPrismaSafeMigrationUrl", () => {
    it("enforces sslmode=verify-full and connect_timeout=30 while preserving URL parts and unrelated query params", () => {
      const input =
        "postgresql://render_admin:s3cr3t%2Bpw@dpg-prod-123.oregon-postgres.render.com:5432/atlas_synthetic_test_db?schema=public&application_name=bootstrap";

      const result = new URL(buildPrismaSafeMigrationUrl(input));

      expect(result.protocol).toBe("postgresql:");
      expect(result.username).toBe("render_admin");
      expect(result.password).toBe("s3cr3t%2Bpw");
      expect(result.hostname).toBe("dpg-prod-123.oregon-postgres.render.com");
      expect(result.port).toBe("5432");
      expect(result.pathname).toBe("/atlas_synthetic_test_db");
      expect(result.searchParams.get("schema")).toBe("public");
      expect(result.searchParams.get("application_name")).toBe("bootstrap");
      expect(result.searchParams.get("sslmode")).toBe("verify-full");
      expect(result.searchParams.get("connect_timeout")).toBe("30");
    });

    it("upgrades weaker sslmode=require or sslmode=prefer to sslmode=verify-full", () => {
      const requireUrl = buildPrismaSafeMigrationUrl(
        "postgresql://u:p@dpg-prod.oregon-postgres.render.com:5432/db?sslmode=require"
      );
      expect(new URL(requireUrl).searchParams.get("sslmode")).toBe("verify-full");

      const preferUrl = buildPrismaSafeMigrationUrl(
        "postgresql://u:p@dpg-prod.oregon-postgres.render.com:5432/db?sslmode=prefer"
      );
      expect(new URL(preferUrl).searchParams.get("sslmode")).toBe("verify-full");
    });

    it("refuses insecure sslmode settings without weakening TLS verification", () => {
      for (const mode of ["disable", "no-verify", "allow"]) {
        expect(() =>
          buildPrismaSafeMigrationUrl(
            `postgresql://u:p@dpg-prod.oregon-postgres.render.com:5432/db?sslmode=${mode}`
          )
        ).toThrow(/Refusing insecure sslmode/);
      }
    });

    it("raises connect_timeout < 30 or invalid values to 30 and preserves >= 30 values", () => {
      const lowTimeout = new URL(
        buildPrismaSafeMigrationUrl(
          "postgresql://u:p@dpg-prod.oregon-postgres.render.com:5432/db?connect_timeout=5"
        )
      );
      expect(lowTimeout.searchParams.get("connect_timeout")).toBe("30");

      const badTimeout = new URL(
        buildPrismaSafeMigrationUrl(
          "postgresql://u:p@dpg-prod.oregon-postgres.render.com:5432/db?connect_timeout=abc"
        )
      );
      expect(badTimeout.searchParams.get("connect_timeout")).toBe("30");

      const highTimeout = new URL(
        buildPrismaSafeMigrationUrl(
          "postgresql://u:p@dpg-prod.oregon-postgres.render.com:5432/db?connect_timeout=60"
        )
      );
      expect(highTimeout.searchParams.get("connect_timeout")).toBe("60");
    });
  });

  describe("P1001-only retry classification and execution", () => {
    it("retries transient P1001 up to 3 attempts with bounded backoff and succeeds", async () => {
      const delays: number[] = [];
      const logs: string[] = [];
      const errors: string[] = [];
      let attempts = 0;

      const execCommand = vi.fn(() => {
        attempts += 1;
        if (attempts < 3) {
          return {
            status: 1,
            stdout: "",
            stderr:
              "Error: P1001: Can't reach database server at `dpg-prod.oregon-postgres.render.com:5432`",
          };
        }
        return {
          status: 0,
          stdout: "Migration 20261112110000_normalize_legacy_member_roles marked as applied.",
          stderr: "",
        };
      });

      const res = await runPrismaCommandWithP1001Retry({
        args: [
          "prisma",
          "migrate",
          "resolve",
          "--applied",
          "20261112110000_normalize_legacy_member_roles",
          "--config",
          "prisma7.config.ts",
        ],
        env: { DATABASE_URL_MIGRATION: "postgresql://u:secret@host:5432/db?sslmode=verify-full&connect_timeout=30" },
        backoffMs: [10, 20],
        sleep: async (ms: number) => {
          delays.push(ms);
        },
        execCommand,
        log: (m: string) => logs.push(m),
        logError: (m: string) => errors.push(m),
      });

      expect(res).toEqual({ status: 0, attempts: 3 });
      expect(execCommand).toHaveBeenCalledTimes(3);
      expect(delays).toEqual([10, 20]);
    });

    it("fails after maximum 3 P1001 attempts", async () => {
      const delays: number[] = [];
      const execCommand = vi.fn(() => ({
        status: 1,
        stdout: "",
        stderr: "Error: P1001: Can't reach database server at Render PostgreSQL port 5432",
      }));

      await expect(
        runPrismaCommandWithP1001Retry({
          args: ["prisma", "migrate", "deploy", "--config", "prisma7.config.ts"],
          env: {},
          backoffMs: [5, 10],
          sleep: async (ms: number) => {
            delays.push(ms);
          },
          execCommand,
          log: () => {},
          logError: () => {},
        })
      ).rejects.toThrow(/P1001/);

      expect(execCommand).toHaveBeenCalledTimes(3);
      expect(delays).toEqual([5, 10]);
    });

    it("does NOT retry authentication, permission, SQL, or migration state errors", async () => {
      const nonTransientErrors = [
        "Error: P1000: Authentication failed against database server",
        "Database error: 42501: permission denied for schema public",
        "Error: P3018: A migration failed to apply",
        "Error: P3009: migrate found failed migrations in the target database",
        "ERROR: syntax error at or near \"SELECT\"",
      ];

      for (const msg of nonTransientErrors) {
        expect(isTransientP1001Error(msg)).toBe(false);
        const execCommand = vi.fn(() => ({ status: 1, stdout: "", stderr: msg }));
        await expect(
          runPrismaCommandWithP1001Retry({
            args: ["prisma", "migrate", "deploy"],
            env: {},
            backoffMs: [5, 10],
            sleep: async () => {},
            execCommand,
            log: () => {},
            logError: () => {},
          })
        ).rejects.toThrow();
        expect(execCommand).toHaveBeenCalledTimes(1);
      }
    });
  });

  describe("Already-recorded migration handling & SQL non-reexecution", () => {
    it("checks _prisma_migrations and detects already-applied migration cleanly", async () => {
      const mockClient = {
        query: vi
          .fn()
          .mockResolvedValueOnce({ rows: [{ exists: true }] })
          .mockResolvedValueOnce({ rowCount: 1, rows: [{ "?column?": 1 }] }),
      };

      const applied = await isMigrationRecordedApplied(
        mockClient,
        "20261112110000_normalize_legacy_member_roles"
      );

      expect(applied).toBe(true);
      expect(mockClient.query).toHaveBeenCalledTimes(2);
    });

    it("skips retrying migrate resolve if _prisma_migrations already recorded the migration without rerunning SQL", async () => {
      const runMigrationSqlOnce = vi.fn(async () => {});
      const checkRecorded = vi.fn(async () => true);

      let resolveAttempt = 0;
      const execCommand = vi.fn(() => {
        resolveAttempt += 1;
        return {
          status: 1,
          stdout: "",
          stderr: "Error: P1001: Can't reach database server",
        };
      });

      await runMigrationSqlOnce();

      const res = await runPrismaCommandWithP1001Retry({
        args: [
          "prisma",
          "migrate",
          "resolve",
          "--applied",
          "20261112110000_normalize_legacy_member_roles",
        ],
        env: {},
        backoffMs: [1, 2],
        sleep: async () => {},
        beforeAttempt: checkRecorded,
        execCommand,
        log: () => {},
        logError: () => {},
      });

      expect(res).toEqual({ status: 0, skippedAlreadyRecorded: true });
      expect(resolveAttempt).toBe(1);
      expect(checkRecorded).toHaveBeenCalledTimes(1);
      expect(runMigrationSqlOnce).toHaveBeenCalledTimes(1);
    });
  });

  describe("Credential redaction and safety guards", () => {
    it("redacts PostgreSQL URLs and passwords from logs and thrown errors", async () => {
      const rawSecretUrl =
        "postgresql://admin_user:TopSecretPass99@dpg-prod.oregon-postgres.render.com:5432/atlas_db?sslmode=verify-full";

      expect(redactDatabaseUrls(`Failed connecting to ${rawSecretUrl}`)).toBe(
        "Failed connecting to [REDACTED_POSTGRES_URL]"
      );

      const capturedLogs: string[] = [];
      const capturedErrors: string[] = [];
      const execCommand = vi.fn(() => ({
        status: 1,
        stdout: `Connecting with ${rawSecretUrl}`,
        stderr: `Error: P1000 auth failed for ${rawSecretUrl}`,
      }));

      await expect(
        runPrismaCommandWithP1001Retry({
          args: ["prisma", "migrate", "deploy"],
          env: { DATABASE_URL_MIGRATION: rawSecretUrl },
          execCommand,
          log: (m: string) => capturedLogs.push(m),
          logError: (m: string) => capturedErrors.push(m),
        })
      ).rejects.toSatisfy((err: Error) => !err.message.includes("TopSecretPass99"));

      expect(capturedLogs.join("\n")).not.toContain("TopSecretPass99");
      expect(capturedErrors.join("\n")).not.toContain("TopSecretPass99");
    });

    it("enforces bootstrap confirmation and remote database guards without connecting", async () => {
      const origConfirm = process.env.ATLAS_RENDER_BOOTSTRAP_CONFIRM;
      const origUrl = process.env.DATABASE_URL_MIGRATION;
      const origAllowRemote = process.env.ATLAS_ALLOW_REMOTE_DB;
      const origDb = process.env.ATLAS_EXPECTED_DATABASE;

      try {
        delete process.env.ATLAS_RENDER_BOOTSTRAP_CONFIRM;
        await expect(runRenderBootstrap()).rejects.toThrow(
          /ATLAS_RENDER_BOOTSTRAP_CONFIRM/
        );

        process.env.ATLAS_RENDER_BOOTSTRAP_CONFIRM = "I_CONFIRM_RENDER_MIGRATION_BOOTSTRAP";
        process.env.DATABASE_URL_MIGRATION =
          "postgresql://u:p@dpg-prod.oregon-postgres.render.com:5432/atlas_synthetic_test_db?sslmode=verify-full";
        process.env.ATLAS_EXPECTED_DATABASE = "atlas_synthetic_test_db";
        delete process.env.ATLAS_ALLOW_REMOTE_DB;

        await expect(runRenderBootstrap()).rejects.toThrow(/must target a loopback host/);
      } finally {
        if (origConfirm === undefined) delete process.env.ATLAS_RENDER_BOOTSTRAP_CONFIRM;
        else process.env.ATLAS_RENDER_BOOTSTRAP_CONFIRM = origConfirm;
        if (origUrl === undefined) delete process.env.DATABASE_URL_MIGRATION;
        else process.env.DATABASE_URL_MIGRATION = origUrl;
        if (origAllowRemote === undefined) delete process.env.ATLAS_ALLOW_REMOTE_DB;
        else process.env.ATLAS_ALLOW_REMOTE_DB = origAllowRemote;
        if (origDb === undefined) delete process.env.ATLAS_EXPECTED_DATABASE;
        else process.env.ATLAS_EXPECTED_DATABASE = origDb;
      }
    });

    it("passes prismaSafeUrl to both migrate resolve and migrate deploy in bootstrap script source", () => {
      const scriptSource = fs.readFileSync(
        path.resolve(process.cwd(), "scripts/db-render-bootstrap-migrations.mjs"),
        "utf8"
      );
      expect(scriptSource).toContain("DATABASE_URL_MIGRATION: prismaSafeUrl");
      expect(scriptSource).toContain("'prisma', 'migrate', 'resolve'");
      expect(scriptSource).toContain("'prisma', 'migrate', 'deploy'");
      expect(scriptSource.match(/env:\s*childEnv/g)?.length).toBe(2);
    });
  });
});
