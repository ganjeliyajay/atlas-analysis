import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import bcrypt from "bcryptjs";
import { validateAndConsumeToken, checkAuthRateLimit } from "@/lib/tokens";
import { z } from "zod";

const resetPasswordSchema = z
  .object({
    token: z.string().trim().min(1, "Reset token is required").max(256, "Invalid reset token"),
    password: z
      .string()
      .min(8, "Password must be at least 8 characters")
      .max(128, "Password must be 128 characters or fewer")
      .regex(/[A-Z]/, "Password must contain at least one uppercase letter")
      .regex(/[0-9]/, "Password must contain at least one number"),
    confirmPassword: z.string().min(1, "Password confirmation is required").max(128),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: "Passwords do not match",
    path: ["confirmPassword"],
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
    const rateCheck = await checkAuthRateLimit(`reset-ip:${clientIp}`, 10, 15 * 60 * 1000);
    if (!rateCheck.allowed) {
      return NextResponse.json(
        {
          message: `Too many password reset attempts. Please try again in ${rateCheck.retryAfterSeconds} seconds.`,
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

    const validation = resetPasswordSchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        { message: validation.error.issues[0]?.message ?? "Invalid input" },
        { status: 400 },
      );
    }

    const { token, password } = validation.data;

    // Atomically validate and consume the token (prevents concurrent reuse)
    const consumeResult = await validateAndConsumeToken(token, "password_reset");

    if (!consumeResult.success) {
      if (consumeResult.error === "EXPIRED_TOKEN") {
        return NextResponse.json(
          {
            code: "EXPIRED_TOKEN",
            message: "Your password reset link has expired. Please request a new one.",
          },
          { status: 400 },
        );
      }

      return NextResponse.json(
        {
          code: "INVALID_TOKEN",
          message: "Invalid or already used password reset link.",
        },
        { status: 400 },
      );
    }

    const email = consumeResult.identifier;
    const hashedPassword = await bcrypt.hash(password, 12);

    // Update password AND increment sessionVersion to invalidate all active JWT sessions.
    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { email },
        data: {
          password: hashedPassword,
          sessionVersion: { increment: 1 },
        },
      });

      await tx.verificationToken.deleteMany({
        where: {
          identifier: email,
          type: "password_reset",
        },
      });
    });

    return NextResponse.json({
      success: true,
      message: "Your password has been successfully reset. You can now log in with your new password.",
    });
  } catch (error) {
    console.error("Reset password error:", error);
    return NextResponse.json(
      { message: "An unexpected error occurred while resetting your password." },
      { status: 500 },
    );
  }
}
