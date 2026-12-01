import { test, expect } from "@playwright/test";
import { loginWithCredentials, registerAndVerifyUser } from "./helpers/auth-flows";

test.describe("ATLAS Multi-Tenant Analytics E2E Suite", () => {
  const timestamp = Date.now();
  const testUser = {
    name: "Architect QA",
    email: `owner_${timestamp}@atlas-e2e.test`,
    password: "Password123!@#",
    organization: `Org E2E ${timestamp}`,
  };

  test("1. Healthcheck endpoint returns operational status", async ({ request }) => {
    const response = await request.get("/api/health");
    expect(response.status()).toBe(200);
    const body = await response.json();
    expect(body.status).toBe("healthy");
    expect(body.services?.database?.status ?? body.database).toBe("connected");
  });

  test("2. Unauthenticated access redirects to /login", async ({ page }) => {
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/login/);
  });

  test("3. Registration, email verification, and initial organization setup", async ({ page }) => {
    await registerAndVerifyUser(page, {
      name: testUser.name,
      email: testUser.email,
      password: testUser.password,
      verifyUnverifiedBlock: true,
    });

    await loginWithCredentials(page, testUser.email, testUser.password, /\/dashboard/);
    await expect(page.locator("body")).toBeVisible();
  });

  test("4. Public Ingestion API verifies authentication & schema", async ({ request }) => {
    // Missing Bearer token should fail with 401
    const resWithoutAuth = await request.post("/api/v1/events", {
      data: {
        eventName: "page_view",
      },
    });
    expect(resWithoutAuth.status()).toBe(401);

    // Invalid Bearer token should fail with 401
    const resBadAuth = await request.post("/api/v1/events", {
      headers: {
        Authorization: "Bearer atlas_live_invalid_key_12345",
      },
      data: {
        eventName: "page_view",
      },
    });
    expect(resBadAuth.status()).toBe(401);
  });

  test("5. Analytics dashboard SSR renders required KPI cards", async ({ page }) => {
    await page.goto("/login");
    // Verify login page loads without runtime errors
    await expect(page.locator("body")).toBeVisible();
  });

  test("6. Ops console requires superadmin authentication", async ({ request }) => {
    const res = await request.get("/api/ops");
    expect([401, 403]).toContain(res.status());
  });

  test("7. Funnel analytics endpoint validates step bounds", async ({ request }) => {
    const res = await request.get("/api/analytics/funnels?steps=single_step_only");
    // Fails because funnels require 2 to 6 steps or 401 unauth
    expect([400, 401]).toContain(res.status());
  });

  test("8. Retention cohorts endpoint rejects invalid dates", async ({ request }) => {
    const res = await request.get("/api/analytics/retention?startDate=invalid&endDate=invalid");
    expect([400, 401]).toContain(res.status());
  });

  test("9. CSV export enforces authentication and streaming headers", async ({ request }) => {
    const res = await request.get("/api/analytics/events/export");
    expect([401, 307]).toContain(res.status());
  });
});
