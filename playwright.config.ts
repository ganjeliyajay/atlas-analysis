import fs from "node:fs";
import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

function loadLocalEnvTestDefaults(): Record<string, string> {
  if (process.env.CI) return {};
  const envTestPath = path.resolve(process.cwd(), ".env.test");
  if (!fs.existsSync(envTestPath)) return {};

  const loaded: Record<string, string> = {};
  const raw = fs.readFileSync(envTestPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    loaded[key] = val;
  }
  return loaded;
}

const localTestEnv = loadLocalEnvTestDefaults();
const getEnv = (key: string, fallback: string): string =>
  process.env[key] || localTestEnv[key] || fallback;

const outboxPath =
  process.env.ATLAS_TEST_EMAIL_OUTBOX_PATH ||
  path.resolve(process.cwd(), "test-results", "e2e-email-outbox.ndjson");
process.env.ATLAS_TEST_EMAIL_OUTBOX_PATH = outboxPath;

const baseUrl = process.env.PLAYWRIGHT_BASE_URL || "http://localhost:3000";

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: [["html", { open: "never" }], ["list"]],
  use: {
    baseURL: baseUrl,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        ...(process.env.PLAYWRIGHT_CHANNEL
          ? { channel: process.env.PLAYWRIGHT_CHANNEL }
          : process.platform === "win32" && !process.env.CI
          ? { channel: "msedge" }
          : {}),
      },
    },
  ],
  webServer: {
    command: "npm run start",
    url: baseUrl,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: {
      DATABASE_URL_APP: getEnv("DATABASE_URL_APP", "postgresql://atlas_app@localhost:5432/atlas_analytics_test"),
      DATABASE_URL_OPS: getEnv("DATABASE_URL_OPS", "postgresql://atlas_ops@localhost:5432/atlas_analytics_test"),
      DATABASE_URL: getEnv("DATABASE_URL", "postgresql://atlas_app@localhost:5432/atlas_analytics_test"),
      AUTH_SECRET: getEnv("AUTH_SECRET", "test_auth_secret_minimum_32_characters_long_2026"),
      NEXTAUTH_SECRET: getEnv("NEXTAUTH_SECRET", "test_auth_secret_minimum_32_characters_long_2026"),
      RATE_LIMIT_SECRET: getEnv("RATE_LIMIT_SECRET", "test_rate_limit_secret_minimum_32_chars_2026"),
      CRON_SECRET: getEnv("CRON_SECRET", "test_cron_secret_minimum_32_characters_long_2026"),
      NEXTAUTH_URL: getEnv("NEXTAUTH_URL", baseUrl),
      AUTH_URL: getEnv("AUTH_URL", baseUrl),
      RESEND_API_KEY: "",
      ATLAS_TEST_EMAIL_OUTBOX_PATH: outboxPath,
    },
  },
});
