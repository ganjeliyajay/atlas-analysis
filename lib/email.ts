import fs from "node:fs";
import path from "node:path";
import {
  getAppBaseUrl,
  isLocalhostUrl,
  isProductionEmailRuntime,
  isVerifiedSenderEmail,
} from "@/lib/env";

export interface SendInvitationEmailParams {
  to: string;
  organizationName: string;
  inviterName: string;
  role: string;
  inviteToken: string;
  expiresAt: Date;
}

export interface SendVerificationEmailParams {
  to: string;
  name: string;
  token: string;
  expiresAt: Date;
}

export interface SendPasswordResetEmailParams {
  to: string;
  name: string;
  token: string;
  expiresAt: Date;
}

export interface EmailResult {
  success: boolean;
  messageId?: string;
  error?: string;
  code?: "EMAIL_NOT_CONFIGURED" | "EMAIL_DELIVERY_FAILED";
}

export interface EmailProvider {
  name: string;
  isConfigured?(): boolean;
  sendInvitationEmail(params: SendInvitationEmailParams): Promise<EmailResult>;
  sendVerificationEmail(params: SendVerificationEmailParams): Promise<EmailResult>;
  sendPasswordResetEmail(params: SendPasswordResetEmailParams): Promise<EmailResult>;
}

/**
 * Resend Email Provider (via Resend REST API)
 * Requires RESEND_API_KEY and EMAIL_FROM.
 */
export class ResendEmailProvider implements EmailProvider {
  readonly name = "resend";
  private apiKey: string;
  private from: string;

  constructor(apiKey: string, from?: string) {
    this.apiKey = apiKey;
    const configuredFrom = from?.trim() || process.env.EMAIL_FROM?.trim();
    if (configuredFrom) {
      this.from = configuredFrom;
    } else if (isProductionEmailRuntime()) {
      this.from = "";
    } else {
      this.from = "ATLAS Analytics <onboarding@resend.dev>";
    }
  }

  async sendInvitationEmail(params: SendInvitationEmailParams): Promise<EmailResult> {
    let appUrl: string;
    try {
      appUrl = getAppBaseUrl();
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : "Invalid application URL configuration",
      };
    }

    const inviteUrl = `${appUrl}/invitations/accept?token=${encodeURIComponent(params.inviteToken)}`;
    const expiresFormatted = params.expiresAt.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    });

    const subject = `Invitation to join ${params.organizationName} on ATLAS Analytics`;
    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #1e293b;">
        <h2 style="color: #0f172a; margin-bottom: 16px;">You've been invited to ATLAS</h2>
        <p style="font-size: 15px; line-height: 1.6; margin-bottom: 16px;">
          <strong>${escapeHtml(params.inviterName)}</strong> has invited you to join <strong>${escapeHtml(params.organizationName)}</strong> as a <strong>${escapeHtml(params.role)}</strong>.
        </p>
        <div style="margin: 32px 0;">
          <a href="${inviteUrl}" style="background-color: #4f46e5; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 14px; display: inline-block;">
            Accept Invitation
          </a>
        </div>
        <p style="font-size: 13px; color: #64748b; line-height: 1.5;">
          This invitation link will expire on <strong>${expiresFormatted} (UTC)</strong>.
          If you were not expecting this invitation, you can safely ignore this email.
        </p>
        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;" />
        <p style="font-size: 11px; color: #94a3b8;">
          ATLAS — Multi-Tenant Product Analytics Platform
        </p>
      </div>
    `;

    return this.sendWithResend(params.to, subject, html);
  }

  async sendVerificationEmail(params: SendVerificationEmailParams): Promise<EmailResult> {
    let appUrl: string;
    try {
      appUrl = getAppBaseUrl();
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : "Invalid application URL configuration",
      };
    }

    const verifyUrl = `${appUrl}/verify-email?token=${encodeURIComponent(params.token)}`;
    const expiresFormatted = params.expiresAt.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    });

    const subject = `Verify your email address on ATLAS Analytics`;
    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #1e293b;">
        <h2 style="color: #0f172a; margin-bottom: 16px;">Verify your email address</h2>
        <p style="font-size: 15px; line-height: 1.6; margin-bottom: 16px;">
          Hi ${escapeHtml(params.name)}, welcome to ATLAS Analytics. Please confirm your email address to complete your account setup.
        </p>
        <div style="margin: 32px 0;">
          <a href="${verifyUrl}" style="background-color: #4f46e5; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 14px; display: inline-block;">
            Verify Email Address
          </a>
        </div>
        <p style="font-size: 13px; color: #64748b; line-height: 1.5;">
          This verification link will expire on <strong>${expiresFormatted} (UTC)</strong>.
          If you did not sign up for an ATLAS account, you can safely ignore this email.
        </p>
        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;" />
        <p style="font-size: 11px; color: #94a3b8;">
          ATLAS — Multi-Tenant Product Analytics Platform
        </p>
      </div>
    `;

    return this.sendWithResend(params.to, subject, html);
  }

  async sendPasswordResetEmail(params: SendPasswordResetEmailParams): Promise<EmailResult> {
    let appUrl: string;
    try {
      appUrl = getAppBaseUrl();
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : "Invalid application URL configuration",
      };
    }

    const resetUrl = `${appUrl}/reset-password?token=${encodeURIComponent(params.token)}`;
    const expiresFormatted = params.expiresAt.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    });

    const subject = `Reset your ATLAS Analytics password`;
    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #1e293b;">
        <h2 style="color: #0f172a; margin-bottom: 16px;">Reset your password</h2>
        <p style="font-size: 15px; line-height: 1.6; margin-bottom: 16px;">
          Hi ${escapeHtml(params.name)}, we received a request to reset your password for your ATLAS Analytics account.
        </p>
        <div style="margin: 32px 0;">
          <a href="${resetUrl}" style="background-color: #4f46e5; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: 600; font-size: 14px; display: inline-block;">
            Reset Password
          </a>
        </div>
        <p style="font-size: 13px; color: #64748b; line-height: 1.5;">
          This password reset link will expire on <strong>${expiresFormatted} (UTC)</strong>.
          If you did not request a password reset, no action is needed — your account remains secure.
        </p>
        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;" />
        <p style="font-size: 11px; color: #94a3b8;">
          ATLAS — Multi-Tenant Product Analytics Platform
        </p>
      </div>
    `;

    return this.sendWithResend(params.to, subject, html);
  }

  private async sendWithResend(to: string, subject: string, html: string): Promise<EmailResult> {
    if (isProductionEmailRuntime() && !isVerifiedSenderEmail(this.from)) {
      return {
        success: false,
        code: "EMAIL_NOT_CONFIGURED",
        error:
          "Email service not configured: EMAIL_FROM must use a verified sender domain in production (onboarding@resend.dev is not allowed).",
      };
    }

    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: this.from,
          to: [to],
          subject,
          html,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({ message: response.statusText }));
        return {
          success: false,
          code: "EMAIL_DELIVERY_FAILED",
          error: `Resend API error (${response.status}): ${JSON.stringify(errorData)}`,
        };
      }

      const data = await response.json();
      return {
        success: true,
        messageId: data.id,
      };
    } catch (err) {
      return {
        success: false,
        code: "EMAIL_DELIVERY_FAILED",
        error: err instanceof Error ? err.message : "Unknown error sending via Resend",
      };
    }
  }
}

/**
 * Controlled disabled provider used in production when email delivery is not configured.
 * Prevents crashing startup and returns clear non-configured results to email actions.
 */
export class UnconfiguredProductionEmailProvider implements EmailProvider {
  readonly name = "unconfigured-production";
  private readonly reason: string;

  constructor(
    reason = "Email service not configured: RESEND_API_KEY is not configured in production.",
  ) {
    this.reason = reason;
  }

  isConfigured(): boolean {
    return false;
  }

  private fail(): EmailResult {
    return {
      success: false,
      code: "EMAIL_NOT_CONFIGURED",
      error: this.reason,
    };
  }

  async sendInvitationEmail(): Promise<EmailResult> {
    return this.fail();
  }

  async sendVerificationEmail(): Promise<EmailResult> {
    return this.fail();
  }

  async sendPasswordResetEmail(): Promise<EmailResult> {
    return this.fail();
  }
}

/**
 * Development Safe Console Provider (non-production / tests only).
 * Never leaks full raw tokens in logs.
 */
export class DevelopmentEmailProvider implements EmailProvider {
  readonly name = "development";

  async sendInvitationEmail(params: SendInvitationEmailParams): Promise<EmailResult> {
    const appUrl = getAppBaseUrl();
    const maskedToken = `${params.inviteToken.slice(0, 8)}...[REDACTED]`;
    const inviteUrl = `${appUrl}/invitations/accept?token=${encodeURIComponent(params.inviteToken)}`;

    if (process.env.NODE_ENV !== "test") {
      console.info("==================================================");
      console.info("📧 [EMAIL SERVICE - DEV PROVIDER] INVITATION DISPATCHED");
      console.info("--------------------------------------------------");
      console.info(`To:               ${params.to}`);
      console.info(`Organization:     ${params.organizationName}`);
      console.info(`Invited By:       ${params.inviterName}`);
      console.info(`Assigned Role:    ${params.role}`);
      console.info(`Token (Masked):   ${maskedToken}`);
      console.info(`Expires At:       ${params.expiresAt.toISOString()}`);
      if (process.env.NODE_ENV === "development") {
        console.info(`Invitation Link:  ${inviteUrl}`);
      }
      console.info("==================================================");
    }

    return {
      success: true,
      messageId: `dev-msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    };
  }

  async sendVerificationEmail(params: SendVerificationEmailParams): Promise<EmailResult> {
    const appUrl = getAppBaseUrl();
    const maskedToken = `${params.token.slice(0, 8)}...[REDACTED]`;
    const verifyUrl = `${appUrl}/verify-email?token=${encodeURIComponent(params.token)}`;

    if (process.env.NODE_ENV !== "test") {
      console.info("==================================================");
      console.info("📧 [EMAIL SERVICE - DEV PROVIDER] VERIFICATION DISPATCHED");
      console.info("--------------------------------------------------");
      console.info(`To:               ${params.to}`);
      console.info(`Name:             ${params.name}`);
      console.info(`Token (Masked):   ${maskedToken}`);
      console.info(`Expires At:       ${params.expiresAt.toISOString()}`);
      if (process.env.NODE_ENV === "development") {
        console.info(`Verify Link:      ${verifyUrl}`);
      }
      console.info("==================================================");
    }

    return {
      success: true,
      messageId: `dev-verify-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    };
  }

  async sendPasswordResetEmail(params: SendPasswordResetEmailParams): Promise<EmailResult> {
    const appUrl = getAppBaseUrl();
    const maskedToken = `${params.token.slice(0, 8)}...[REDACTED]`;
    const resetUrl = `${appUrl}/reset-password?token=${encodeURIComponent(params.token)}`;

    if (process.env.NODE_ENV !== "test") {
      console.info("==================================================");
      console.info("📧 [EMAIL SERVICE - DEV PROVIDER] PASSWORD RESET DISPATCHED");
      console.info("--------------------------------------------------");
      console.info(`To:               ${params.to}`);
      console.info(`Name:             ${params.name}`);
      console.info(`Token (Masked):   ${maskedToken}`);
      console.info(`Expires At:       ${params.expiresAt.toISOString()}`);
      if (process.env.NODE_ENV === "development") {
        console.info(`Reset Link:       ${resetUrl}`);
      }
      console.info("==================================================");
    }

    return {
      success: true,
      messageId: `dev-reset-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    };
  }
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export class LocalFileEmailCaptureProvider implements EmailProvider {
  readonly name = "local-file-capture";
  private readonly outboxPath: string;

  constructor(outboxPath: string) {
    this.outboxPath = outboxPath;
  }

  private writeRecord(record: Record<string, unknown>): EmailResult {
    try {
      fs.mkdirSync(path.dirname(this.outboxPath), { recursive: true });
      fs.appendFileSync(this.outboxPath, `${JSON.stringify(record)}\n`, "utf8");
      return {
        success: true,
        messageId: `local-capture-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : "Failed to write local email capture",
      };
    }
  }

  async sendInvitationEmail(params: SendInvitationEmailParams): Promise<EmailResult> {
    const appUrl = getAppBaseUrl();
    const url = `${appUrl}/invitations/accept?token=${encodeURIComponent(params.inviteToken)}`;
    return this.writeRecord({
      type: "invitation",
      to: params.to.toLowerCase(),
      subject: `Invitation to join ${params.organizationName} on ATLAS Analytics`,
      url,
      organizationName: params.organizationName,
      inviterName: params.inviterName,
      role: params.role,
      expiresAt: params.expiresAt.toISOString(),
      createdAt: new Date().toISOString(),
    });
  }

  async sendVerificationEmail(params: SendVerificationEmailParams): Promise<EmailResult> {
    const appUrl = getAppBaseUrl();
    const url = `${appUrl}/verify-email?token=${encodeURIComponent(params.token)}`;
    return this.writeRecord({
      type: "verification",
      to: params.to.toLowerCase(),
      subject: "Verify your email address on ATLAS Analytics",
      url,
      name: params.name,
      expiresAt: params.expiresAt.toISOString(),
      createdAt: new Date().toISOString(),
    });
  }

  async sendPasswordResetEmail(params: SendPasswordResetEmailParams): Promise<EmailResult> {
    const appUrl = getAppBaseUrl();
    const url = `${appUrl}/reset-password?token=${encodeURIComponent(params.token)}`;
    return this.writeRecord({
      type: "password_reset",
      to: params.to.toLowerCase(),
      subject: "Reset your ATLAS Analytics password",
      url,
      name: params.name,
      expiresAt: params.expiresAt.toISOString(),
      createdAt: new Date().toISOString(),
    });
  }
}

export function isLocalFileEmailCaptureEnabled(): boolean {
  const outboxPath = process.env.ATLAS_TEST_EMAIL_OUTBOX_PATH?.trim();
  if (!outboxPath) return false;
  if (process.env.VERCEL_ENV) return false;

  try {
    const appUrl = getAppBaseUrl();
    if (!isLocalhostUrl(appUrl)) return false;
  } catch {
    return false;
  }

  const dbAppUrl = process.env.DATABASE_URL_APP?.trim();
  if (dbAppUrl && !isLocalhostUrl(dbAppUrl)) {
    return false;
  }

  return true;
}

export function createEmailProvider(): EmailProvider {
  const resendApiKey = process.env.RESEND_API_KEY?.trim();
  if (resendApiKey) {
    if (isProductionEmailRuntime() && !isVerifiedSenderEmail(process.env.EMAIL_FROM)) {
      return new UnconfiguredProductionEmailProvider(
        "Email service not configured: EMAIL_FROM must use a verified sender domain in production (onboarding@resend.dev is not allowed).",
      );
    }
    return new ResendEmailProvider(resendApiKey, process.env.EMAIL_FROM);
  }

  if (isLocalFileEmailCaptureEnabled()) {
    return new LocalFileEmailCaptureProvider(
      process.env.ATLAS_TEST_EMAIL_OUTBOX_PATH!.trim(),
    );
  }

  if (isProductionEmailRuntime()) {
    return new UnconfiguredProductionEmailProvider();
  }

  return new DevelopmentEmailProvider();
}

export const emailService: EmailProvider = {
  get name() {
    return createEmailProvider().name;
  },
  isConfigured() {
    return !(createEmailProvider() instanceof UnconfiguredProductionEmailProvider);
  },
  sendInvitationEmail(params) {
    return createEmailProvider().sendInvitationEmail(params);
  },
  sendVerificationEmail(params) {
    return createEmailProvider().sendVerificationEmail(params);
  },
  sendPasswordResetEmail(params) {
    return createEmailProvider().sendPasswordResetEmail(params);
  },
};
