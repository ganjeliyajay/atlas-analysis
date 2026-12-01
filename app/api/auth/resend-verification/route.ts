import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { createToken, checkAuthRateLimit } from "@/lib/tokens";
import { emailService } from "@/lib/email";
import { z } from "zod";

const resendSchema = z.object({
  email: z.string().trim().email("Invalid email address").max(254, "Email address is too long"),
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

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { message: "Invalid JSON request body" },
        { status: 400 },
      );
    }

    const validation = resendSchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        { message: validation.error.issues[0]?.message ?? "Invalid email address" },
        { status: 400 },
      );
    }

    const email = validation.data.email.toLowerCase().trim();

    // Enforce both per-IP and per-email rate limits.
    const [ipRateCheck, emailRateCheck] = await Promise.all([
      checkAuthRateLimit(`resend-ip:${clientIp}`, 10, 15 * 60 * 1000),
      checkAuthRateLimit(`resend-email:${email}`, 3, 15 * 60 * 1000),
    ]);

    if (!ipRateCheck.allowed || !emailRateCheck.allowed) {
      const retryAfter = Math.max(ipRateCheck.retryAfterSeconds, emailRateCheck.retryAfterSeconds);
      return NextResponse.json(
        { message: `Too many resend attempts. Please wait ${retryAfter} seconds before requesting another email.` },
        { status: 429 },
      );
    }

    if (emailService.isConfigured?.() === false) {
      return NextResponse.json(
        {
          error: "Email service not configured",
          message: "Email service not configured. Verification emails are currently unavailable.",
          code: "EMAIL_NOT_CONFIGURED",
        },
        { status: 503 },
      );
    }

    // Generic success message to completely prevent email enumeration
    const genericResponse = {
      success: true,
      message: "If an unverified account exists with that email address, a new verification link has been sent.",
    };

    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, name: true, email: true, emailVerified: true },
    });

    // If user does not exist or is already verified, return generic success without sending
    if (!user || user.emailVerified !== null) {
      return NextResponse.json(genericResponse, { status: 200 });
    }

    // Generate token and send email
    try {
      const tokenResult = await createToken(email, "email_verification", 24 * 60);
      const emailRes = await emailService.sendVerificationEmail({
        to: email,
        name: user.name,
        token: tokenResult.rawToken,
        expiresAt: tokenResult.expiresAt,
      });

      if (!emailRes.success) {
        if (emailRes.code === "EMAIL_NOT_CONFIGURED") {
          return NextResponse.json(
            {
              error: "Email service not configured",
              message: "Email service not configured. Verification emails are currently unavailable.",
              code: "EMAIL_NOT_CONFIGURED",
            },
            { status: 503 },
          );
        }
        console.warn("[RESEND_VERIFICATION] Email delivery failed:", emailRes.error);
      }
    } catch (err) {
      console.error("Failed to send resend-verification email:", err);
    }

    return NextResponse.json(genericResponse, { status: 200 });
  } catch (error) {
    console.error("Resend verification error:", error);
    return NextResponse.json(
      { message: "An unexpected error occurred while processing your request." },
      { status: 500 },
    );
  }
}
