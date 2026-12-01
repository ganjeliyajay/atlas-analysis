import crypto from "node:crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  checkAuthRateLimit,
  cleanupExpiredAuthRateLimits,
} from "@/lib/tokens";
import { prisma } from "@/lib/prisma";

describe("Distributed PostgreSQL Auth Rate Limiter Integration Tests", () => {
  const testRunId = `test_rl_${Date.now()}`;

  beforeAll(async () => {
    await prisma.$executeRaw`
      DELETE FROM public.auth_rate_limits
      WHERE "key" LIKE ${`%${testRunId}%`};
    `.catch(() => {});
  });

  afterAll(async () => {
    await prisma.$executeRaw`
      DELETE FROM public.auth_rate_limits
      WHERE "key" LIKE ${`%${testRunId}%`};
    `.catch(() => {});
  });

  it("stores keyed HMAC-SHA-256 digests so raw email, IP, and plain SHA-256 hashes never appear in auth_rate_limits", async () => {
    const rawEmail = `confidential.executive.${Date.now()}@fortune500.com`;
    const clientIp = "198.51.100.42";
    const rawKey = `forgot:${clientIp}:${rawEmail}`;

    const plainShaFull = crypto
      .createHash("sha256")
      .update(rawKey.toLowerCase())
      .digest("hex");

    const res = await checkAuthRateLimit(rawKey, 5, 60000);
    expect(res.allowed).toBe(true);

    const records = await prisma.$queryRaw<Array<{ key: string }>>`
      SELECT "key" FROM public.auth_rate_limits;
    `;

    const keys = records.map((r) => r.key);
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) {
      expect(k).not.toContain(rawEmail);
      expect(k).not.toContain(clientIp);
      expect(k).not.toContain(plainShaFull);
    }
  });

  it("atomically handles concurrent requests without lost updates or race conditions", async () => {
    const concurrentKey = `concurrent_test_${Date.now()}_${Math.random()}`;
    const maxRequests = 10;
    const windowMs = 30000;

    const promises = Array.from({ length: 15 }, () =>
      checkAuthRateLimit(concurrentKey, maxRequests, windowMs),
    );

    const results = await Promise.all(promises);

    const allowedCount = results.filter((r) => r.allowed).length;
    const throttledCount = results.filter((r) => !r.allowed).length;

    expect(allowedCount).toBe(10);
    expect(throttledCount).toBe(5);

    for (const throttled of results.filter((r) => !r.allowed)) {
      expect(throttled.retryAfterSeconds).toBeGreaterThan(0);
    }
  });

  it("resets counters automatically when the sliding expiration window lapses", async () => {
    const expireKey = `expire_test_${Date.now()}_${Math.random()}`;
    const maxRequests = 2;
    const shortWindowMs = 800;

    const r1 = await checkAuthRateLimit(expireKey, maxRequests, shortWindowMs);
    expect(r1.allowed).toBe(true);

    const r2 = await checkAuthRateLimit(expireKey, maxRequests, shortWindowMs);
    expect(r2.allowed).toBe(true);

    const r3 = await checkAuthRateLimit(expireKey, maxRequests, shortWindowMs);
    expect(r3.allowed).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 1000));

    const r4 = await checkAuthRateLimit(expireKey, maxRequests, shortWindowMs);
    expect(r4.allowed).toBe(true);
    expect(r4.retryAfterSeconds).toBe(0);
  });

  it("safely cleans up expired rate-limit records via cleanupExpiredAuthRateLimits", async () => {
    const expiredKey = `cleanup_test:${Date.now()}:${Math.random()}`;
    await checkAuthRateLimit(expiredKey, 5, 300);

    await new Promise((resolve) => setTimeout(resolve, 450));

    const deleted = await cleanupExpiredAuthRateLimits(100);
    expect(deleted).toBeGreaterThanOrEqual(1);
  });
});
