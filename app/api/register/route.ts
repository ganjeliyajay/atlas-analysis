import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import { z } from "zod";
import { createToken, checkAuthRateLimit } from "@/lib/tokens";
import { emailService } from "@/lib/email";

const registerSchema = z.object({
  fullName: z
    .string()
    .trim()
    .min(2, "Name must be at least 2 characters")
    .max(100, "Name must be 100 characters or fewer"),
  workEmail: z
    .string()
    .trim()
    .email("Invalid email address")
    .max(254, "Email address is too long"),
  password: z
    .string()
    .min(8, "Password must be at least 8 characters")
    .max(128, "Password must be 128 characters or fewer")
    .regex(/[A-Z]/, "Password must contain at least one uppercase letter")
    .regex(/[0-9]/, "Password must contain at least one number"),
});

function getClientIp(request: Request): string {
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const forwardedFor = request.headers.get("x-forwarded-for");
  return forwardedFor?.split(",")[0]?.trim() || "127.0.0.1";
}

export async function POST(request: Request) {
  try {
    const clientIp = getClientIp(request);
    const rateCheck = await checkAuthRateLimit(`reg:${clientIp}`, 10, 60 * 60 * 1000);

    if (!rateCheck.allowed) {
      return NextResponse.json(
        {
          message: `Too many registration attempts. Please try again in ${rateCheck.retryAfterSeconds} seconds.`,
        },
        { status: 429 },
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { message: "Invalid JSON request body" },
        { status: 400 },
      );
    }

    const validation = registerSchema.safeParse(body);

    if (!validation.success) {
      return NextResponse.json(
        {
          message: validation.error.issues[0]?.message ?? "Invalid input",
        },
        { status: 400 },
      );
    }

    const { fullName, workEmail, password } = validation.data;
    const email = workEmail.toLowerCase().trim();
    const emailConfigured = emailService.isConfigured?.() ?? true;

    const genericSuccessResponse = {
      message: emailConfigured
        ? "If this email address is eligible, a verification link has been sent. Please check your email to verify your account before logging in."
        : "Registration received. Email service is not configured, so verification email delivery is currently disabled.",
      requiresVerification: true,
      emailConfigured,
    };

    const existingUser = await prisma.user.findUnique({
      where: { email },
      select: {
        id: true,
        name: true,
        emailVerified: true,
      },
    });

    if (existingUser) {
      // Equalize bcrypt work cost to avoid email-existence timing side-channel.
      await bcrypt.hash(password, 12);

      // If existing user is still unverified and email delivery is enabled,
      // quietly re-issue verification email without exposing account existence.
      if (!existingUser.emailVerified && emailConfigured) {
        try {
          const emailRate = await checkAuthRateLimit(`reg-email:${email}`, 3, 60 * 60 * 1000);
          if (emailRate.allowed) {
            const tokenResult = await createToken(email, "email_verification", 24 * 60);
            const emailRes = await emailService.sendVerificationEmail({
              to: email,
              name: existingUser.name,
              token: tokenResult.rawToken,
              expiresAt: tokenResult.expiresAt,
            });
            if (!emailRes.success) {
              console.warn("[REGISTRATION] Verification email delivery failed:", emailRes.error);
            }
          }
        } catch (err) {
          console.error("[REGISTRATION] Verification token dispatch error:", err);
        }
      }

      return NextResponse.json(genericSuccessResponse, { status: 201 });
    }

    const hashedPassword = await bcrypt.hash(password, 12);

    const organizationName = `${fullName}'s Workspace`;

    const baseSlug = fullName
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");

    const uniqueSlug = `${baseSlug || "workspace"}-${crypto.randomUUID().slice(0, 8)}`;

    // Create user, organization and owner membership atomically.
    // emailVerified remains null until confirmed via email verification token.
    await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          name: fullName,
          email,
          password: hashedPassword,
          emailVerified: null,
        },
      });

      // Set transaction-local user context for RLS.
      await tx.$queryRaw`
        SELECT set_config('app.user_id', ${user.id}, true)
      `;

      const organization = await tx.organization.create({
        data: {
          name: organizationName,
          slug: uniqueSlug,
          ownerId: user.id,
        },
      });

      await tx.organizationMember.create({
        data: {
          userId: user.id,
          organizationId: organization.id,
          role: "owner",
        },
      });
    });

    // Generate verification token and dispatch email only when email delivery is configured.
    if (emailConfigured) {
      try {
        const tokenResult = await createToken(email, "email_verification", 24 * 60);

        const emailRes = await emailService.sendVerificationEmail({
          to: email,
          name: fullName,
          token: tokenResult.rawToken,
          expiresAt: tokenResult.expiresAt,
        });

        if (!emailRes.success) {
          console.warn("[REGISTRATION] Verification email delivery failed:", emailRes.error);
        }
      } catch (tokenErr) {
        console.error("[REGISTRATION] Error generating verification token:", tokenErr);
      }
    } else {
      console.info(
        "[REGISTRATION] Account created with email delivery disabled (email service not configured).",
      );
    }

    return NextResponse.json(genericSuccessResponse, { status: 201 });
  } catch (error) {
    console.error("Registration error:", error);

    return NextResponse.json(
      { message: "Something went wrong while creating your account" },
      { status: 500 },
    );
  }
}
