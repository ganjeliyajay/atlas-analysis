import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { rebuildEventRollups, RollupInProgressError } from "@/lib/analytics/rollups";

export const dynamic = "force-dynamic";

const bodySchema = z.object({}).strict();

function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  const authorization = request.headers.get("authorization");
  if (!secret || !authorization?.startsWith("Bearer ")) return false;

  const supplied = Buffer.from(authorization.slice(7));
  const expected = Buffer.from(secret);
  return (
    supplied.length === expected.length &&
    timingSafeEqual(supplied, expected)
  );
}

async function handleRollupRequest(request: Request, validateEmptyJsonBody: boolean) {
  if (!authorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (validateEmptyJsonBody) {
    const rawBody: unknown = await request.json().catch(() => ({}));
    const parsed = bodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request body", details: parsed.error.issues },
        { status: 400 },
      );
    }
  }

  try {
    const result = await rebuildEventRollups();
    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof RollupInProgressError) {
      return NextResponse.json(
        { error: "Rollup job is already in progress", code: "ROLLUP_IN_PROGRESS" },
        { status: 409 },
      );
    }

    console.error("Rollup job failed", error);
    return NextResponse.json({ error: "Rollup job failed" }, { status: 500 });
  }
}

export async function GET(request: Request) {
  return handleRollupRequest(request, false);
}

export async function POST(request: Request) {
  return handleRollupRequest(request, true);
}
