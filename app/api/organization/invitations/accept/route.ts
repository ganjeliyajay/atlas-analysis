import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { ACTIVE_ORG_COOKIE_NAME } from "@/lib/organization";
import { cookies } from "next/headers";
import crypto from "node:crypto";
import { z } from "zod";

const acceptSchema = z.object({
  token: z.string().trim().min(1, "Invitation token is required"),
});

interface AcceptInvitationRow {
  success: boolean;
  error_code: string;
  organization_id: string | null;
  organization_name: string | null;
  organization_slug: string | null;
  organization_role: string | null;
}

export const POST = auth(async function POST(req) {
  try {
    const session = req.auth;

    if (!session?.user?.id) {
      return NextResponse.json(
        {
          message: "Authentication required to accept invitation",
          requiresAuth: true,
        },
        { status: 401 },
      );
    }

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { message: "Invalid JSON request body" },
        { status: 400 },
      );
    }

    const validation = acceptSchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        {
          message: validation.error.issues[0]?.message ?? "Invalid invitation token",
        },
        { status: 400 },
      );
    }

    const { token } = validation.data;
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

    // Execute atomic invitation acceptance via SECURITY DEFINER function under atlas_app
    const rows = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.user_id', ${session.user.id}, true);`;
      return await tx.$queryRaw<AcceptInvitationRow[]>`
        SELECT * FROM public.accept_organization_invitation(${tokenHash});
      `;
    });

    const result = rows[0];

    if (!result || !result.success) {
      const code = result?.error_code ?? "UNKNOWN_ERROR";

      switch (code) {
        case "UNAUTHORIZED":
          return NextResponse.json(
            { message: "Authentication required" },
            { status: 401 },
          );
        case "EMAIL_NOT_VERIFIED":
          return NextResponse.json(
            { message: "Your account does not have a verified email address. Please verify your email first." },
            { status: 403 },
          );
        case "EMAIL_MISMATCH":
          return NextResponse.json(
            { message: "This invitation was sent to a different email address. Please sign in with the invited account." },
            { status: 403 },
          );
        case "NOT_FOUND":
        case "INVALID_TOKEN":
          return NextResponse.json(
            { message: "Invalid or nonexistent invitation token" },
            { status: 404 },
          );
        case "EXPIRED":
          return NextResponse.json(
            { message: "This invitation has expired. Please ask for a new invitation." },
            { status: 410 },
          );
        case "ALREADY_ACCEPTED":
        case "ALREADY_CLAIMED":
          return NextResponse.json(
            { message: "This invitation has already been accepted" },
            { status: 400 },
          );
        case "ALREADY_REVOKED":
          return NextResponse.json(
            { message: "This invitation has already been revoked" },
            { status: 400 },
          );
        case "ALREADY_MEMBER":
          return NextResponse.json(
            { message: "You are already a member of this organization" },
            { status: 409 },
          );
        default:
          return NextResponse.json(
            { message: `Invitation processing failed: ${code}` },
            { status: 400 },
          );
      }
    }

    // Set active organization cookie upon successful acceptance
    const cookieStore = await cookies();
    cookieStore.set(
      ACTIVE_ORG_COOKIE_NAME,
      result.organization_id!,
      {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/",
        maxAge: 30 * 24 * 60 * 60,
      },
    );

    return NextResponse.json({
      success: true,
      message: `Successfully joined ${result.organization_name}`,
      organization: {
        id: result.organization_id,
        name: result.organization_name,
        slug: result.organization_slug,
        role: result.organization_role,
      },
    });
  } catch (error) {
    console.error("Accept invitation error:", error);

    return NextResponse.json(
      { message: "Failed to accept invitation" },
      { status: 500 },
    );
  }
});
