'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { Activity, User, Mail, Lock, ArrowRight, CheckCircle2, AlertCircle } from 'lucide-react';
import { Button } from '@/components/ui/Button';

export default function RegisterPage() {
  const [fullName, setFullName] = useState('');
  const [workEmail, setWorkEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [registeredEmail, setRegisteredEmail] = useState<string | null>(null);
  const [emailConfigured, setEmailConfigured] = useState(true);
  const [confirmationMessage, setConfirmationMessage] = useState<string | null>(null);

  const handleRegister = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setErrorMessage('');

    if (fullName.trim().length < 2 || fullName.trim().length > 100) {
      setErrorMessage("Name must be between 2 and 100 characters");
      return;
    }

    if (password.length < 8 || password.length > 128) {
      setErrorMessage("Password must be between 8 and 128 characters long");
      return;
    }

    if (!/[A-Z]/.test(password)) {
      setErrorMessage("Password must contain at least one uppercase letter");
      return;
    }

    if (!/[0-9]/.test(password)) {
      setErrorMessage("Password must contain at least one number");
      return;
    }

    if (password !== confirmPassword) {
      setErrorMessage("Passwords do not match");
      return;
    }

    setLoading(true);

    try {
      const response = await fetch("/api/register", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          fullName,
          workEmail,
          password,
        }),
      });

      const data = await response.json();

      if (!response.ok) {
        setErrorMessage(data.message || "Registration failed");
        return;
      }

      // Do NOT automatically authenticate unverified user.
      // Display verification instructions matching email configuration status.
      setEmailConfigured(data.emailConfigured !== false);
      setConfirmationMessage(
        typeof data.message === 'string' && data.message.trim()
          ? data.message
          : null,
      );
      setRegisteredEmail(workEmail.trim().toLowerCase());
    } catch (error) {
      console.error("Registration error:", error);
      setErrorMessage("Something went wrong. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-[#090D16] p-4 sm:p-6 text-slate-100">
      <div className="w-full max-w-md space-y-8">
        {/* Logo and Header */}
        <div className="text-center">
          <Link
            href="/"
            className="inline-flex items-center gap-2.5 transition-transform hover:scale-105"
          >
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-lg shadow-indigo-600/30">
              <Activity className="h-6 w-6" />
            </div>
            <div className="text-left">
              <span className="text-xl font-bold tracking-tight text-white">Atlas</span>
              <span className="text-xl font-semibold text-indigo-400 ml-1">Analytics</span>
            </div>
          </Link>
          <h2 className="mt-6 text-xl font-bold tracking-tight text-white sm:text-2xl">
            Create your analytics tenant
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            Start ingesting event streams with full multi-tenant security
          </p>
        </div>

        {/* Register Card */}
        <div className="rounded-2xl border border-slate-800 bg-[#0F172A]/90 p-6 sm:p-8 shadow-2xl backdrop-blur-md">
          {registeredEmail ? (
            <div className="text-center space-y-4 py-2">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/20 text-emerald-400">
                <CheckCircle2 className="h-6 w-6" />
              </div>
              {emailConfigured ? (
                <>
                  <h3 className="text-base font-semibold text-white">Check your email</h3>
                  <p className="text-xs text-slate-300 leading-relaxed">
                    {confirmationMessage ? (
                      <>
                        {confirmationMessage}{' '}
                        <span className="block mt-1.5 font-semibold text-white">
                          {registeredEmail}
                        </span>
                      </>
                    ) : (
                      <>
                        We have sent a verification link to{' '}
                        <span className="font-semibold text-white">{registeredEmail}</span>.
                        Please verify your email address to activate your workspace.
                      </>
                    )}
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Didn&apos;t receive the email? Check your spam folder or request a new link.
                  </p>
                  <div className="pt-4 space-y-2">
                    <Link href="/login">
                      <Button className="w-full justify-center py-2.5 text-xs font-semibold">
                        Return to Login
                      </Button>
                    </Link>
                    <Link
                      href={`/resend-verification?email=${encodeURIComponent(registeredEmail)}`}
                      className="block text-xs text-indigo-400 hover:text-indigo-300 pt-1"
                    >
                      Resend verification email
                    </Link>
                  </div>
                </>
              ) : (
                <>
                  <h3 className="text-base font-semibold text-white">Account &amp; Workspace Created</h3>
                  <p className="text-xs text-slate-300 leading-relaxed">
                    {confirmationMessage ||
                      'Registration received. Email service is not configured, so verification email delivery is currently disabled.'}
                  </p>
                  <p className="text-[11px] text-slate-400">
                    Account <span className="font-semibold text-slate-200">{registeredEmail}</span> has been registered. Email verification will remain pending until outbound email is configured.
                  </p>
                  <div className="pt-4">
                    <Link href="/login">
                      <Button className="w-full justify-center py-2.5 text-xs font-semibold">
                        Return to Login
                      </Button>
                    </Link>
                  </div>
                </>
              )}
            </div>
          ) : (
            <>
              {errorMessage && (
                <div className="mb-4 rounded-xl border border-rose-500/30 bg-rose-950/40 p-3 text-xs text-rose-300 flex items-start gap-2.5">
                  <AlertCircle className="h-4 w-4 text-rose-400 shrink-0 mt-0.5" />
                  <span>{errorMessage}</span>
                </div>
              )}
              <form onSubmit={handleRegister} className="space-y-4">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Full Name
                  </label>
                  <div className="relative">
                    <User className="absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
                    <input
                      type="text"
                      required
                      placeholder="Jay Vora"
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      className="w-full rounded-lg border border-slate-700 bg-slate-900/80 pl-9 pr-3 py-2 text-xs text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Work Email Address
                  </label>
                  <div className="relative">
                    <Mail className="absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
                    <input
                      type="email"
                      required
                      placeholder="jay@company.io"
                      value={workEmail}
                      onChange={(e) => setWorkEmail(e.target.value)}
                      className="w-full rounded-lg border border-slate-700 bg-slate-900/80 pl-9 pr-3 py-2 text-xs text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Password
                  </label>
                  <div className="relative">
                    <Lock className="absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
                    <input
                      type="password"
                      required
                      placeholder="At least 8 characters (1 uppercase, 1 number)"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="w-full rounded-lg border border-slate-700 bg-slate-900/80 pl-9 pr-3 py-2 text-xs text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Confirm Password
                  </label>
                  <div className="relative">
                    <Lock className="absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
                    <input
                      type="password"
                      required
                      placeholder="Repeat your password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      className="w-full rounded-lg border border-slate-700 bg-slate-900/80 pl-9 pr-3 py-2 text-xs text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
                    />
                  </div>
                </div>

                <div className="pt-1">
                  <Button
                    type="submit"
                    disabled={loading}
                    className="w-full justify-center py-2.5 text-xs font-semibold"
                  >
                    {loading ? (
                      <span className="flex items-center gap-2">
                        <span className="h-3.5 w-3.5 rounded-full border-2 border-white border-t-transparent animate-spin" />
                        <span>Provisioning tenant...</span>
                      </span>
                    ) : (
                      <span className="flex items-center gap-1.5">
                        <span>Create Account & Workspace</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </span>
                    )}
                  </Button>
                </div>
              </form>

              <div className="mt-6 text-center text-xs text-slate-400 pt-4 border-t border-slate-800">
                Already have an account?{' '}
                <Link
                  href="/login"
                  className="font-semibold text-indigo-400 hover:text-indigo-300"
                >
                  Sign in
                </Link>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
