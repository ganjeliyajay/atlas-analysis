import { timingSafeEqual } from "node:crypto";
import { NextResponse, connection } from "next/server";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

function isMetricsAuthorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET;
  const authorization = request.headers.get("authorization");
  if (!secret || !authorization?.startsWith("Bearer ")) return false;

  const supplied = Buffer.from(authorization.slice(7));
  const expected = Buffer.from(secret);
  return (
    supplied.length === expected.length &&
    timingSafeEqual(supplied, expected)
  );
}

export async function GET(request: Request) {
  try {
    await connection();
  } catch {
    // connection() throws when executed outside Next.js request scope in test runners
  }

  const startTime = Date.now();

  try {
    const { searchParams } = new URL(request.url);
    const wantsMetrics = searchParams.get("metrics") === "true";

    // If sensitive metrics are explicitly requested, require operator authorization
    if (wantsMetrics && !isMetricsAuthorized(request)) {
      return NextResponse.json(
        { error: "Authentication required to access system metrics." },
        { status: 401 }
      );
    }

    // Check database connectivity and query execution capability
    await prisma.$connect();
    await prisma.$queryRaw`SELECT 1`;

    const responseTime = Date.now() - startTime;

    // Only query business metrics when authenticated operator explicitly requests it
    let metrics: { userCount: number } | undefined;
    if (wantsMetrics) {
      const userCount = await prisma.user.count();
      metrics = { userCount };
    }

    return NextResponse.json({
      status: "healthy",
      services: {
        api: {
          status: "operational",
          responseTime: `${responseTime}ms`,
        },
        database: {
          status: "connected",
        },
      },
      ...(metrics ? { metrics } : {}),
      checkedAt: new Date().toISOString(),
    });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "digest" in error &&
      (error as { digest?: string }).digest ===
        "NEXT_PRERENDER_INTERRUPTED"
    ) {
      throw error;
    }

    console.error("Health check failed:", error);

    return NextResponse.json(
      {
        status: "unhealthy",
        services: {
          api: {
            status: "operational",
          },
          database: {
            status: "disconnected",
          },
        },
        checkedAt: new Date().toISOString(),
      },
      { status: 503 }
    );
  }
}
