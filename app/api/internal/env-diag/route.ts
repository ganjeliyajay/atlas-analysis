import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { diagnoseServerDatabaseEnv } from "@/lib/env";

export const dynamic = "force-dynamic";

function isAuthorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  const authorization = request.headers.get("authorization");
  if (!secret || !authorization?.startsWith("Bearer ")) {
    return false;
  }

  const supplied = Buffer.from(authorization.slice(7));
  const expected = Buffer.from(secret);
  return (
    supplied.length === expected.length &&
    timingSafeEqual(supplied, expected)
  );
}

/**
 * Temporary protected runtime diagnostic endpoint.
 * Inspects sanitized PostgreSQL URL shape metadata from process.env without
 * ever returning usernames, passwords, hostnames, query strings, or secrets.
 */
export async function GET(request: Request) {
  if (!isAuthorized(request)) {
    return NextResponse.json(
      { error: "Unauthorized" },
      {
        status: 401,
        headers: { "Cache-Control": "no-store, max-age=0" },
      },
    );
  }

  return NextResponse.json(diagnoseServerDatabaseEnv(), {
    status: 200,
    headers: { "Cache-Control": "no-store, max-age=0" },
  });
}
