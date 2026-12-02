import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { getCurrentOrganization } from "@/lib/organization";
import { withTenantContext } from "@/lib/db-context";
import { requireOrgPermission } from "@/lib/permissions";
import { createAuditLog } from "@/lib/audit";
import { z } from "zod";

const ALLOWED_TIMEZONES = new Set([
  "UTC",
  "Asia/Kolkata",
  "America/New_York",
  "America/Los_Angeles",
  "Europe/London",
]);

function isSupportedTimezone(value: string): boolean {
  if (ALLOWED_TIMEZONES.has(value)) {
    return true;
  }
  try {
    Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

const updateOrganizationSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, "Organization name must be at least 2 characters")
      .max(80, "Organization name must be at most 80 characters")
      .optional(),
    timezone: z
      .string()
      .trim()
      .min(1, "Timezone is required")
      .max(64, "Timezone is too long")
      .refine(isSupportedTimezone, "Unsupported reporting timezone")
      .optional(),
  })
  .refine(
    (data) => data.name !== undefined || data.timezone !== undefined,
    "At least one field (name or timezone) must be provided",
  );

export const GET = auth(async function GET(req) {
  try {
    const session = req.auth;

    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const org = await getCurrentOrganization();
    if (!org) {
      return NextResponse.json({ organization: null });
    }

    const details = await withTenantContext(
      session.user.id,
      org.id,
      async (tx) => {
        const organization = await tx.organization.findUnique({
          where: { id: org.id },
          select: {
            id: true,
            name: true,
            slug: true,
            timezone: true,
            eventQuota: true,
          },
        });

        const members = await tx.organizationMember.findMany({
          where: { organizationId: org.id },
          select: {
            id: true,
            userId: true,
            role: true,
            createdAt: true,
            user: {
              select: {
                id: true,
                name: true,
                email: true,
              },
            },
          },
          orderBy: {
            createdAt: "asc",
          },
        });

        return { organization, members };
      },
    );

    if (!details.organization) {
      return NextResponse.json({ organization: null });
    }

    return NextResponse.json({
      organization: {
        id: details.organization.id,
        name: details.organization.name,
        slug: details.organization.slug,
        timezone: details.organization.timezone,
        eventQuota: details.organization.eventQuota,
        role: org.role,
        members: details.members.map((member) => ({
          id: member.id,
          userId: member.userId,
          role: member.role,
          createdAt: member.createdAt.toISOString(),
          user: member.user,
        })),
      },
    });
  } catch (error) {
    console.error("Current organization error:", error);

    return NextResponse.json(
      { message: "Unable to load organization" },
      { status: 500 }
    );
  }
});

export const PATCH = auth(async function PATCH(req) {
  try {
    const session = req.auth;

    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const org = await getCurrentOrganization();
    if (!org) {
      return NextResponse.json(
        { message: "No active organization" },
        { status: 400 },
      );
    }

    const perm = await requireOrgPermission(
      session.user.id,
      org.id,
      "org:update",
    );
    if (!perm.allowed || perm.role !== "owner") {
      return NextResponse.json(
        {
          message: perm.allowed
            ? "Forbidden: only the organization owner can update organization settings"
            : perm.error,
        },
        { status: 403 },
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

    const parsed = updateOrganizationSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          message:
            parsed.error.issues[0]?.message || "Invalid organization payload",
        },
        { status: 400 },
      );
    }

    const { name, timezone } = parsed.data;
    const updatedFields = [
      ...(name !== undefined ? ["name"] : []),
      ...(timezone !== undefined ? ["timezone"] : []),
    ];

    const updated = await withTenantContext(
      session.user.id,
      org.id,
      async (tx) => {
        const updatedOrg = await tx.organization.update({
          where: { id: org.id },
          data: {
            ...(name !== undefined ? { name } : {}),
            ...(timezone !== undefined ? { timezone } : {}),
          },
          select: {
            id: true,
            name: true,
            slug: true,
            timezone: true,
            eventQuota: true,
          },
        });

        await createAuditLog(tx, {
          actorId: session.user.id,
          action: "organization:update",
          targetType: "organization",
          targetId: org.id,
          details: {
            organizationId: org.id,
            updatedFields,
            ...(timezone !== undefined ? { timezone } : {}),
          },
        });

        return updatedOrg;
      },
    );

    return NextResponse.json({
      organization: {
        ...updated,
        role: org.role,
      },
    });
  } catch (error) {
    console.error("Update organization error:", error);

    return NextResponse.json(
      { message: "Unable to update organization" },
      { status: 500 },
    );
  }
});
