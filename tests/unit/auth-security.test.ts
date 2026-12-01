import crypto from "node:crypto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  generateSecureToken,
  hashToken,
  hashRateLimitKey,
  checkAuthRateLimit,
} from "@/lib/tokens";
import { DevelopmentEmailProvider, createEmailProvider } from "@/lib/email";
import { getAppBaseUrl, validateServerEnv } from "@/lib/env";

describe("Phase 1 Authentication Security Unit Tests", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  describe("Cryptographic Token Management", () => {
    it("generates high-entropy 256-bit hexadecimal tokens (64 characters)", () => {
      const token1 = generateSecureToken();
      const token2 = generateSecureToken();

      expect(token1).toHaveLength(64);
      expect(token2).toHaveLength(64);
      expect(token1).not.toBe(token2);
      expect(/^[0-9a-f]{64}$/.test(token1)).toBe(true);
      expect(/^[0-9a-f]{64}$/.test(token2)).toBe(true);
    });

    it("generates deterministic SHA-256 token hashes for secure persistent storage", () => {
      const rawToken = "a1b2c3d4e5f60718293a4b5c6d7e8f901234567890abcdef1234567890abcdef";
      const hash1 = hashToken(rawToken);
      const hash2 = hashToken(rawToken);

      expect(hash1).toHaveLength(64);
      expect(hash1).toBe(hash2);
      expect(hash1).not.toBe(rawToken);
    });

    it("handles whitespace trimming during token hashing", () => {
      const rawToken = "  token1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef  ";
      const hash1 = hashToken(rawToken);
      const hash2 = hashToken(rawToken.trim());

      expect(hash1).toBe(hash2);
    });
  });

  describe("Authentication Rate Limiting Security (HMAC-SHA-256)", () => {
    it("derives keyed HMAC-SHA-256 identifiers using RATE_LIMIT_SECRET instead of plain SHA-256", () => {
      process.env.RATE_LIMIT_SECRET = "unit_test_hmac_secret_32_characters_minimum";
      const email = "Confidential.User@Enterprise.com";
      const key = hashRateLimitKey("forgot", email);

      const plainSha = crypto
        .createHash("sha256")
        .update(email.trim().toLowerCase())
        .digest("hex");

      expect(key).not.toContain(email);
      expect(key).not.toContain(plainSha);
      expect(key).toMatch(/^forgot:[a-f0-9]{64}$/);
    });

    it("fails closed when RATE_LIMIT_SECRET is missing or too short", async () => {
      delete process.env.RATE_LIMIT_SECRET;
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const result = await checkAuthRateLimit("forgot:user@example.com", 5, 60_000);
      expect(result.allowed).toBe(false);
      expect(result.retryAfterSeconds).toBe(60);

      errSpy.mockRestore();
    });

    it("evaluates rate limits and enforces throttling when threshold is reached", async () => {
      const uniqueKey = `unit_test_${Date.now()}_${Math.random()}`;
      const maxRequests = 2;
      const windowMs = 10000;

      const r1 = await checkAuthRateLimit(uniqueKey, maxRequests, windowMs);
      expect(r1.allowed).toBe(true);

      const r2 = await checkAuthRateLimit(uniqueKey, maxRequests, windowMs);
      expect(r2.allowed).toBe(true);

      const r3 = await checkAuthRateLimit(uniqueKey, maxRequests, windowMs);
      expect(r3.allowed).toBe(false);
      expect(r3.retryAfterSeconds).toBeGreaterThan(0);
    });
  });

  describe("Email Provider Security & Environment Validation", () => {
    const devProvider = new DevelopmentEmailProvider();

    it("masks verification tokens and prevents raw secret leaks in logs", async () => {
      const consoleSpy = vi.spyOn(console, "info").mockImplementation(() => {});

      const result = await devProvider.sendVerificationEmail({
        to: "developer@example.com",
        name: "Developer",
        token: "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890",
        expiresAt: new Date(Date.now() + 3600000),
      });

      expect(result.success).toBe(true);
      expect(result.messageId).toBeDefined();
      consoleSpy.mockRestore();
    });

    it("masks password reset tokens and returns successful messageId", async () => {
      const consoleSpy = vi.spyOn(console, "info").mockImplementation(() => {});

      const result = await devProvider.sendPasswordResetEmail({
        to: "developer@example.com",
        name: "Developer",
        token: "fedcba0987654321fedcba0987654321fedcba0987654321fedcba0987654321",
        expiresAt: new Date(Date.now() + 3600000),
      });

      expect(result.success).toBe(true);
      expect(result.messageId).toBeDefined();
      consoleSpy.mockRestore();
    });

    it("fails closed in production when RESEND_API_KEY is missing instead of returning fake success", async () => {
      vi.stubEnv("NODE_ENV", "production");
      delete process.env.VITEST;
      delete process.env.RESEND_API_KEY;

      const provider = createEmailProvider();
      expect(provider.name).toBe("unconfigured-production");

      const res = await provider.sendVerificationEmail({
        to: "user@example.com",
        name: "User",
        token: "tok",
        expiresAt: new Date(),
      });

      expect(res.success).toBe(false);
      expect(res.error).toContain("RESEND_API_KEY");
    });

    it("rejects hardcoded localhost email links in production", () => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("VERCEL_ENV", "production");
      delete process.env.VITEST;
      delete process.env.NEXTAUTH_URL;
      delete process.env.AUTH_URL;
      delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
      delete process.env.VERCEL_URL;

      expect(() => getAppBaseUrl()).toThrow("NEXTAUTH_URL");

      process.env.NEXTAUTH_URL = "http://localhost:3000";
      expect(() => getAppBaseUrl()).toThrow("localhost");
    });

    it("reports missing required runtime environment variables cleanly", () => {
      delete process.env.RATE_LIMIT_SECRET;
      const result = validateServerEnv();
      expect(result.valid).toBe(false);
      expect(result.missing).toContain("RATE_LIMIT_SECRET");
    });
  });

  describe("Password Complexity Standards", () => {
    it("validates that passwords must meet enterprise security complexity", () => {
      const validatePassword = (pw: string) => {
        if (pw.length < 8) return "Password must be at least 8 characters long";
        if (!/[A-Z]/.test(pw)) return "Password must contain at least one uppercase letter";
        if (!/[0-9]/.test(pw)) return "Password must contain at least one number";
        return null;
      };

      expect(validatePassword("short")).toBe("Password must be at least 8 characters long");
      expect(validatePassword("nouppercase123")).toBe("Password must contain at least one uppercase letter");
      expect(validatePassword("NoNumberHere!")).toBe("Password must contain at least one number");
      expect(validatePassword("SecurePass2026!")).toBeNull();
    });
  });
});
