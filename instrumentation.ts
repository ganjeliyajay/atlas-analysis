import {
  diagnoseServerDatabaseEnv,
  isEmailConfigured,
  validateServerEnv,
} from "@/lib/env";

export async function register() {
  if (
    process.env.NEXT_RUNTIME !== "nodejs" ||
    process.env.NEXT_PHASE === "phase-production-build"
  ) {
    return;
  }

  const result = validateServerEnv();
  if (!result.valid) {
    const details = [
      ...(result.missing.length > 0
        ? [`Missing variables: ${result.missing.join(", ")}`]
        : []),
      ...result.errors,
    ].join(" | ");

    if (process.env.NODE_ENV === "production" && process.env.CI !== "true") {
      console.error(
        "[ATLAS ENV URL DIAGNOSTIC]",
        JSON.stringify(diagnoseServerDatabaseEnv()),
      );
      throw new Error(`[ATLAS ENV VALIDATION FAILED] ${details}`);
    }

    console.warn(`[ATLAS ENV WARNING] ${details}`);
  }

  if (
    process.env.NODE_ENV === "production" &&
    process.env.CI !== "true" &&
    !isEmailConfigured()
  ) {
    console.info(
      "[ATLAS EMAIL] Email service not configured (RESEND_API_KEY/EMAIL_FROM absent or unverified); email delivery is safely disabled.",
    );
  }
}
