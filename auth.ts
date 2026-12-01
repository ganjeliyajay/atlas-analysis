import NextAuth, { CredentialsSignin } from "next-auth";
import Credentials from "next-auth/providers/credentials";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { checkAuthRateLimit } from "@/lib/tokens";

class EmailNotVerifiedError extends CredentialsSignin {
  code = "EMAIL_NOT_VERIFIED";
}

class LoginRateLimitedError extends CredentialsSignin {
  code = "RATE_LIMITED";
}

function getClientIp(request?: Request): string {
  if (!request) return "unknown";
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const forwarded = request.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  return first || "unknown";
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  trustHost: true,
  session: {
    strategy: "jwt",
  },

  providers: [
    Credentials({
      name: "Credentials",

      credentials: {
        email: {
          label: "Email",
          type: "email",
        },
        password: {
          label: "Password",
          type: "password",
        },
      },

      async authorize(credentials, request) {
        const email = credentials?.email;
        const password = credentials?.password;

        if (
          typeof email !== "string" ||
          typeof password !== "string" ||
          !email.trim() ||
          !password
        ) {
          return null;
        }

        const normalizedEmail = email.toLowerCase().trim();
        const clientIp = getClientIp(request);

        const [emailRateCheck, ipRateCheck] = await Promise.all([
          checkAuthRateLimit(`login-email:${normalizedEmail}`, 10, 15 * 60 * 1000),
          clientIp !== "unknown"
            ? checkAuthRateLimit(`login-ip:${clientIp}`, 25, 15 * 60 * 1000)
            : Promise.resolve({ allowed: true, retryAfterSeconds: 0 }),
        ]);

        if (!emailRateCheck.allowed || !ipRateCheck.allowed) {
          throw new LoginRateLimitedError();
        }

        const user = await prisma.user.findUnique({
          where: {
            email: normalizedEmail,
          },
          select: {
            id: true,
            name: true,
            email: true,
            password: true,
            role: true,
            emailVerified: true,
            sessionVersion: true,
          },
        });

        if (!user) {
          return null;
        }

        const isPasswordValid = await bcrypt.compare(
          password,
          user.password,
        );

        if (!isPasswordValid) {
          return null;
        }

        // Enforce email verification only after password matches (prevents enumeration).
        if (!user.emailVerified) {
          throw new EmailNotVerifiedError();
        }

        return {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          sessionVersion: user.sessionVersion,
        };
      },
    }),
  ],

  pages: {
    signIn: "/login",
  },

  callbacks: {
    async jwt({ token, user }) {
      if (user) {
        token.id = user.id;
        token.role = user.role;
        token.sessionVersion = user.sessionVersion;
        return token;
      }

      if (typeof token.id === "string" && token.id.length > 0) {
        try {
          const dbUser = await prisma.user.findUnique({
            where: { id: token.id },
            select: {
              role: true,
              emailVerified: true,
              sessionVersion: true,
            },
          });

          if (
            !dbUser ||
            !dbUser.emailVerified ||
            typeof token.sessionVersion !== "number" ||
            dbUser.sessionVersion !== token.sessionVersion
          ) {
            return null;
          }

          token.role = dbUser.role;
        } catch (err) {
          console.error(
            "[AUTH] Failed to validate session version:",
            err instanceof Error ? err.message : "Unknown error",
          );
          return null;
        }
      }

      return token;
    },

    async session({ session, token }) {
      if (session.user && token?.id) {
        session.user.id = token.id as string;
        session.user.role = token.role as string;
      }

      return session;
    },
  },
});
