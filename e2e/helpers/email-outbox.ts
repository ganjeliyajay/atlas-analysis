import fs from "node:fs";
import path from "node:path";

export type CapturedEmailType = "verification" | "invitation" | "password_reset";

export interface CapturedEmail {
  type: CapturedEmailType;
  to: string;
  subject: string;
  url: string;
  createdAt: string;
  expiresAt?: string;
}

export function getOutboxFilePath(): string {
  return (
    process.env.ATLAS_TEST_EMAIL_OUTBOX_PATH?.trim() ||
    path.resolve(process.cwd(), "test-results", "e2e-email-outbox.ndjson")
  );
}

export async function waitForCapturedEmail(options: {
  to: string;
  type: CapturedEmailType;
  afterTimestampMs?: number;
  timeoutMs?: number;
}): Promise<CapturedEmail> {
  const targetEmail = options.to.toLowerCase().trim();
  const timeoutMs = options.timeoutMs ?? 15_000;
  const deadline = Date.now() + timeoutMs;
  const outboxPath = getOutboxFilePath();

  while (Date.now() < deadline) {
    if (fs.existsSync(outboxPath)) {
      const content = fs.readFileSync(outboxPath, "utf8");
      const lines = content
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

      for (let i = lines.length - 1; i >= 0; i--) {
        const rawLine = lines[i];
        if (!rawLine) continue;
        try {
          const parsed = JSON.parse(rawLine) as CapturedEmail;
          if (
            parsed.to?.toLowerCase() === targetEmail &&
            parsed.type === options.type
          ) {
            if (options.afterTimestampMs === undefined) {
              return parsed;
            }
            const createdMs =
              typeof parsed.createdAt === "string"
                ? Date.parse(parsed.createdAt)
                : Number.NaN;
            if (!Number.isNaN(createdMs) && createdMs >= options.afterTimestampMs - 1000) {
              return parsed;
            }
          }
        } catch {
          // Ignore incomplete line during concurrent append
        }
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${options.type} email to ${targetEmail} in ${outboxPath}`,
  );
}
