import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { Client } from "pg";
import { testFixturePrisma } from "@/tests/test-client";
import { prisma } from "@/lib/prisma";
import { createToken, hashToken } from "@/lib/tokens";
import { POST as registerPOST } from "@/app/api/register/route";
import { POST as verifyEmailPOST } from "@/app/api/auth/verify-email/route";
import { POST as resetPasswordPOST } from "@/app/api/auth/reset-password/route";
import { POST as forgotPasswordPOST } from "@/app/api/auth/forgot-password/route";
import { POST as resendVerificationPOST } from "@/app/api/auth/resend-verification/route";

describe("Authentication & Account Security Lifecycle Integration Tests", () => {
  const ts = Date.now();
  const createdUserEmails: string[] = [];
  const createdOrgIds: string[] = [];

  const opsClient = new Client({
    connectionString: process.env.DATABASE_URL_OPS,
  });

  beforeAll(async () => {
    await opsClient.connect();
  });

  afterAll(async () => {
    await opsClient.end().catch(() => {});

    for (const orgId of createdOrgIds) {
      await testFixturePrisma.invitation.deleteMany({ where: { organizationId: orgId } }).catch(() => {});
      await testFixturePrisma.organizationMember.deleteMany({ where: { organizationId: orgId } }).catch(() => {});
      await testFixturePrisma.organization.deleteMany({ where: { id: orgId } }).catch(() => {});
    }

    if (createdUserEmails.length > 0) {
      await testFixturePrisma.verificationToken.deleteMany({
        where: { identifier: { in: createdUserEmails } },
      }).catch(() => {});
      await testFixturePrisma.user.deleteMany({
        where: { email: { in: createdUserEmails } },
      }).catch(() => {});
    }
  });

  it("registers user unverified, prevents email enumeration on duplicate signup, and verifies email single-use", async () => {
    const email = `auth-life-${ts}@atlas.test`;
    createdUserEmails.push(email);

    const req1 = new Request("http://localhost:3000/api/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": `10.10.1.${ts % 200}`,
      },
      body: JSON.stringify({
        fullName: "Lifecycle Tester",
        workEmail: email,
        password: "StrongPassword123",
      }),
    });

    const res1 = await registerPOST(req1);
    expect(res1.status).toBe(201);
    const body1 = await res1.json();
    expect(body1.requiresVerification).toBe(true);
    expect(body1.user).toBeUndefined();

    const dbUser = await testFixturePrisma.user.findUnique({
      where: { email },
      include: { memberships: true },
    });
    expect(dbUser).not.toBeNull();
    expect(dbUser!.emailVerified).toBeNull();
    expect(dbUser!.memberships).toHaveLength(1);
    createdOrgIds.push(dbUser!.memberships[0]!.organizationId);

    // Duplicate registration must return identical generic response (no 409 enumeration)
    const req2 = new Request("http://localhost:3000/api/register", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": `10.10.2.${ts % 200}`,
      },
      body: JSON.stringify({
        fullName: "Lifecycle Tester",
        workEmail: email,
        password: "StrongPassword123",
      }),
    });
    const res2 = await registerPOST(req2);
    expect(res2.status).toBe(201);
    const body2 = await res2.json();
    expect(body2.message).toBe(body1.message);

    // Create explicit verification token & verify stored hash is NOT raw token
    const tokenRes = await createToken(email, "email_verification", 60);
    const storedToken = await testFixturePrisma.verificationToken.findUnique({
      where: { tokenHash: tokenRes.tokenHash },
    });
    expect(storedToken).not.toBeNull();
    expect(storedToken!.tokenHash).not.toBe(tokenRes.rawToken);

    // Consume token via POST /api/auth/verify-email
    const verifyReq = new Request("http://localhost:3000/api/auth/verify-email", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": `10.10.3.${ts % 200}`,
      },
      body: JSON.stringify({ token: tokenRes.rawToken }),
    });
    const verifyRes = await verifyEmailPOST(verifyReq);
    expect(verifyRes.status).toBe(200);

    const verifiedUser = await testFixturePrisma.user.findUnique({ where: { email } });
    expect(verifiedUser?.emailVerified).not.toBeNull();

    // Replay of same token must fail
    const replayRes = await verifyEmailPOST(
      new Request("http://localhost:3000/api/auth/verify-email", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": `10.10.4.${ts % 200}`,
        },
        body: JSON.stringify({ token: tokenRes.rawToken }),
      }),
    );
    expect(replayRes.status).toBe(400);
    const replayJson = await replayRes.json();
    expect(replayJson.code).toBe("INVALID_TOKEN");
  });

  it("resets password single-use and increments sessionVersion to invalidate prior JWT sessions", async () => {
    const email = `reset-life-${ts}@atlas.test`;
    createdUserEmails.push(email);

    const user = await testFixturePrisma.user.create({
      data: {
        name: "Reset Tester",
        email,
        password: await bcrypt.hash("OldPassword123", 10),
        emailVerified: new Date(),
      },
    });

    const initialVersion = user.sessionVersion;
    const resetToken = await createToken(email, "password_reset", 60);

    const resetRes = await resetPasswordPOST(
      new Request("http://localhost:3000/api/auth/reset-password", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": `10.10.5.${ts % 200}`,
        },
        body: JSON.stringify({
          token: resetToken.rawToken,
          password: "NewPassword456",
          confirmPassword: "NewPassword456",
        }),
      }),
    );
    expect(resetRes.status).toBe(200);

    const updatedUser = await testFixturePrisma.user.findUnique({ where: { id: user.id } });
    expect(updatedUser!.sessionVersion).toBe(initialVersion + 1);
    expect(await bcrypt.compare("NewPassword456", updatedUser!.password)).toBe(true);

    // Token cannot be reused
    const replayReset = await resetPasswordPOST(
      new Request("http://localhost:3000/api/auth/reset-password", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": `10.10.6.${ts % 200}`,
        },
        body: JSON.stringify({
          token: resetToken.rawToken,
          password: "AnotherPassword789",
          confirmPassword: "AnotherPassword789",
        }),
      }),
    );
    expect(replayReset.status).toBe(400);
  });

  it("enforces invitation verification, email matching, single-use acceptance via NOBYPASSRLS atlas_function_owner", async () => {
    const ownerEmail = `inv-owner-${ts}@atlas.test`;
    const inviteeEmail = `inv-target-${ts}@atlas.test`;
    const otherEmail = `inv-other-${ts}@atlas.test`;
    createdUserEmails.push(ownerEmail, inviteeEmail, otherEmail);

    const owner = await testFixturePrisma.user.create({
      data: { name: "Owner", email: ownerEmail, password: "pw", emailVerified: new Date() },
    });
    const invitee = await testFixturePrisma.user.create({
      data: { name: "Invitee", email: inviteeEmail, password: "pw", emailVerified: null },
    });
    const otherUser = await testFixturePrisma.user.create({
      data: { name: "Other", email: otherEmail, password: "pw", emailVerified: new Date() },
    });

    const org = await testFixturePrisma.organization.create({
      data: { name: "Invite Org", slug: `invite-org-${ts}`, ownerId: owner.id },
    });
    createdOrgIds.push(org.id);

    await testFixturePrisma.organizationMember.create({
      data: { userId: owner.id, organizationId: org.id, role: "owner" },
    });

    const rawToken = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashToken(rawToken);
    await testFixturePrisma.invitation.create({
      data: {
        organizationId: org.id,
        email: inviteeEmail,
        role: "admin",
        tokenHash,
        status: "pending",
        invitedById: owner.id,
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });

    // 1. Unverified invitee must be rejected
    const unverifiedRes = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.user_id', ${invitee.id}, true);`;
      return tx.$queryRaw<Array<{ success: boolean; error_code: string }>>`
        SELECT success, error_code FROM public.accept_organization_invitation(${tokenHash});
      `;
    });
    expect(unverifiedRes[0]).toEqual({ success: false, error_code: "EMAIL_NOT_VERIFIED" });

    // 2. Wrong user email must be rejected
    const mismatchRes = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.user_id', ${otherUser.id}, true);`;
      return tx.$queryRaw<Array<{ success: boolean; error_code: string }>>`
        SELECT success, error_code FROM public.accept_organization_invitation(${tokenHash});
      `;
    });
    expect(mismatchRes[0]).toEqual({ success: false, error_code: "EMAIL_MISMATCH" });

    // 3. Verify invitee email, then accept succeeds cleanly under NOBYPASSRLS function owner
    await testFixturePrisma.user.update({
      where: { id: invitee.id },
      data: { emailVerified: new Date() },
    });

    const acceptRes = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.user_id', ${invitee.id}, true);`;
      return tx.$queryRaw<Array<{ success: boolean; error_code: string; organization_role: string }>>`
        SELECT success, error_code, organization_role FROM public.accept_organization_invitation(${tokenHash});
      `;
    });
    expect(acceptRes[0]).toEqual({
      success: true,
      error_code: "SUCCESS",
      organization_role: "admin",
    });

    // 4. Replay of invitation token must fail
    const replayRes = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.user_id', ${invitee.id}, true);`;
      return tx.$queryRaw<Array<{ success: boolean; error_code: string }>>`
        SELECT success, error_code FROM public.accept_organization_invitation(${tokenHash});
      `;
    });
    expect(replayRes[0]).toEqual({ success: false, error_code: "ALREADY_ACCEPTED" });
  });

  it("forbids atlas_ops from reading verification_tokens and auth_rate_limits", async () => {
    let vtErr: (Error & { code?: string }) | null = null;
    try {
      await opsClient.query('SELECT * FROM public."verification_tokens" LIMIT 1;');
    } catch (err) {
      vtErr = err as Error & { code?: string };
    }
    expect(vtErr?.code).toBe("42501");

    let rlErr: (Error & { code?: string }) | null = null;
    try {
      await opsClient.query('SELECT * FROM public."auth_rate_limits" LIMIT 1;');
    } catch (err) {
      rlErr = err as Error & { code?: string };
    }
    expect(rlErr?.code).toBe("42501");
  });

  it("allows registration while safely disabling email-only endpoints in production without Resend", async () => {
    const email = `no-email-${ts}@atlas.test`;
    createdUserEmails.push(email);

    const origVitest = process.env.VITEST;
    const origVercelEnv = process.env.VERCEL_ENV;
    const origResend = process.env.RESEND_API_KEY;
    const origFrom = process.env.EMAIL_FROM;
    const origOutbox = process.env.ATLAS_TEST_EMAIL_OUTBOX_PATH;

    try {
      delete process.env.VITEST;
      vi.stubEnv("NODE_ENV", "production");
      process.env.VERCEL_ENV = "production";
      delete process.env.RESEND_API_KEY;
      delete process.env.EMAIL_FROM;
      delete process.env.ATLAS_TEST_EMAIL_OUTBOX_PATH;

      // 1. Registration still creates user + org without throwing or auto-verifying
      const regRes = await registerPOST(
        new Request("http://localhost:3000/api/register", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": `10.10.9.${ts % 200}`,
          },
          body: JSON.stringify({
            fullName: "No Email User",
            workEmail: email,
            password: "StrongPassword123",
          }),
        }),
      );
      expect(regRes.status).toBe(201);
      const regBody = await regRes.json();
      expect(regBody.requiresVerification).toBe(true);
      expect(regBody.emailConfigured).toBe(false);

      const created = await testFixturePrisma.user.findUnique({
        where: { email },
        include: { memberships: true },
      });
      expect(created).not.toBeNull();
      expect(created!.emailVerified).toBeNull();
      expect(created!.memberships).toHaveLength(1);
      createdOrgIds.push(created!.memberships[0]!.organizationId);

      // 2. Email-dependent actions return controlled 503 EMAIL_NOT_CONFIGURED
      const forgotRes = await forgotPasswordPOST(
        new Request("http://localhost:3000/api/auth/forgot-password", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": `10.10.10.${ts % 200}`,
          },
          body: JSON.stringify({ email }),
        }),
      );
      expect(forgotRes.status).toBe(503);
      await expect(forgotRes.json()).resolves.toMatchObject({
        code: "EMAIL_NOT_CONFIGURED",
        error: "Email service not configured",
      });

      const resendRes = await resendVerificationPOST(
        new Request("http://localhost:3000/api/auth/resend-verification", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": `10.10.11.${ts % 200}`,
          },
          body: JSON.stringify({ email }),
        }),
      );
      expect(resendRes.status).toBe(503);
      await expect(resendRes.json()).resolves.toMatchObject({
        code: "EMAIL_NOT_CONFIGURED",
        error: "Email service not configured",
      });
    } finally {
      vi.unstubAllEnvs();
      if (origVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = origVitest;
      if (origVercelEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = origVercelEnv;
      if (origResend === undefined) delete process.env.RESEND_API_KEY;
      else process.env.RESEND_API_KEY = origResend;
      if (origFrom === undefined) delete process.env.EMAIL_FROM;
      else process.env.EMAIL_FROM = origFrom;
      if (origOutbox === undefined) delete process.env.ATLAS_TEST_EMAIL_OUTBOX_PATH;
      else process.env.ATLAS_TEST_EMAIL_OUTBOX_PATH = origOutbox;
    }
  });
});
