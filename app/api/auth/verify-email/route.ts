import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { validateAndConsumeToken, checkAuthRateLimit } from "@/lib/tokens";
import { z } from "zod";

const verifySchema = z.object({
  token: z.string().trim().min(1, "Verification token is required").max(256, "Invalid verification token"),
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
    const rateCheck = await checkAuthRateLimit(`verify-ip:${clientIp}`, 20, 15 * 60 * 1000);
    if (!rateCheck.allowed) {
      return NextResponse.json(
        {
          message: `Too many verification attempts. Please try again in ${rateCheck.retryAfterSeconds} seconds.`,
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

    const parsed = verifySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { message: parsed.error.issues[0]?.message ?? "Verification token is required" },
        { status: 400 },
      );
    }

    const result = await validateAndConsumeToken(parsed.data.token, "email_verification");

    if (!result.success) {
      if (result.error === "EXPIRED_TOKEN") {
        return NextResponse.json(
          {
            code: "EXPIRED_TOKEN",
            message: "Your verification link has expired. Please request a new verification link.",
          },
          { status: 400 },
        );
      }

      return NextResponse.json(
        {
          code: "INVALID_TOKEN",
          message: "Invalid or already used verification token.",
        },
        { status: 400 },
      );
    }

    const updatedUser = await prisma.user.update({
      where: { email: result.identifier },
      data: { emailVerified: new Date() },
      select: { id: true, email: true, name: true },
    });

    return NextResponse.json({
      success: true,
      message: "Your email has been successfully verified. You can now sign in to ATLAS Analytics.",
      user: {
        id: updatedUser.id,
        email: updatedUser.email,
      },
    });
  } catch (error) {
    console.error("Email verification error:", error);
    return NextResponse.json(
      { message: "An unexpected error occurred while verifying your email." },
      { status: 500 },
    );
  }
}

export async function GET(request: Request) {
  const clientIp = getClientIp(request);
  const rateCheck = await checkAuthRateLimit(`verify-ip:${clientIp}`, 20, 15 * 60 * 1000);
  if (!rateCheck.allowed) {
    return NextResponse.redirect(new URL("/verify-email?error=RateLimited", request.url));
  }

  const { searchParams } = new URL(request.url);
  const token = searchParams.get("token");

  if (!token || token.trim().length === 0 || token.trim().length > 256) {
    return NextResponse.redirect(new URL("/login?error=InvalidVerificationToken", request.url));
  }

  const result = await validateAndConsumeToken(token.trim(), "email_verification");

  if (!result.success) {
    const errorParam = result.error === "EXPIRED_TOKEN" ? "ExpiredVerificationToken" : "InvalidVerificationToken";
    return NextResponse.redirect(new URL(`/verify-email?error=${errorParam}`, request.url));
  }

  try {
    await prisma.user.update({
      where: { email: result.identifier },
      data: { emailVerified: new Date() },
    });
  } catch (err) {
    console.error("Failed to update emailVerified on GET:", err);
    return NextResponse.redirect(new URL("/verify-email?error=VerificationFailed", request.url));
  }

  return NextResponse.redirect(new URL("/login?verified=true", request.url));
}
