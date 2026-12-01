import { expect, Page } from "@playwright/test";
import { waitForCapturedEmail } from "./email-outbox";

export async function loginWithCredentials(
  page: Page,
  email: string,
  password: string,
  expectedUrlRegex: RegExp = /\/dashboard/,
): Promise<void> {
  if (!page.url().includes("/login")) {
    await page.goto("/login");
  }
  await page.locator('input[placeholder="name@company.com"]').fill(email);
  await page.locator('input[placeholder="••••••••••••"]').fill(password);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(expectedUrlRegex, { timeout: 20_000 });
}

export async function registerAndVerifyUser(
  page: Page,
  options: {
    name: string;
    email: string;
    password: string;
    verifyUnverifiedBlock?: boolean;
  },
): Promise<void> {
  const startedAt = Date.now();
  await page.goto("/register");
  await expect(page.locator("h2, h1")).toContainText(/Create|Register|Get Started/i);

  await page.locator('input[placeholder="Jay Vora"]').fill(options.name);
  await page.locator('input[placeholder="jay@company.io"]').fill(options.email);
  await page.locator('input[placeholder*="At least 8 characters"]').fill(options.password);
  await page.locator('input[placeholder="Repeat your password"]').fill(options.password);

  await page.locator('button[type="submit"]').click();

  await expect(page.locator("body")).toContainText(/Check your email/i, {
    timeout: 15_000,
  });
  await expect(page.locator("body")).toContainText(options.email.toLowerCase());
  await expect(page).toHaveURL(/\/register/);

  if (options.verifyUnverifiedBlock) {
    await page.goto("/login");
    await page.locator('input[placeholder="name@company.com"]').fill(options.email);
    await page.locator('input[placeholder="••••••••••••"]').fill(options.password);
    await page.locator('button[type="submit"]').click();
    await expect(page.locator("body")).toContainText(/verify your email/i, {
      timeout: 10_000,
    });
    await expect(page).toHaveURL(/\/login/);
  }

  const verificationEmail = await waitForCapturedEmail({
    to: options.email,
    type: "verification",
    afterTimestampMs: startedAt,
  });

  await page.goto(verificationEmail.url);
  await expect(page.locator("body")).toContainText(/Email verified successfully/i, {
    timeout: 15_000,
  });
}
