'use client';

import React, { useState, useEffect, Suspense } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Activity, CheckCircle2, AlertCircle } from 'lucide-react';
import { Button } from '@/components/ui/Button';

function VerifyEmailContent() {
  const searchParams = useSearchParams();
  const token = searchParams.get('token');
  const errorParam = searchParams.get('error');

  const [status, setStatus] = useState<'verifying' | 'success' | 'error'>(
    errorParam ? 'error' : token ? 'verifying' : 'error'
  );
  const [errorMessage, setErrorMessage] = useState<string>(
    errorParam === 'ExpiredVerificationToken'
      ? 'Your verification link has expired. Please request a new one.'
      : errorParam === 'RateLimited'
        ? 'Too many verification attempts. Please wait a few minutes and try again.'
        : errorParam === 'VerificationFailed'
          ? 'Could not complete verification. Please request a new verification link.'
          : errorParam
            ? 'Invalid or expired verification link.'
            : !token
              ? 'Missing verification token.'
              : ''
  );

  useEffect(() => {
    if (!token || errorParam) return;

    let isMounted = true;

    async function verify() {
      try {
        const res = await fetch('/api/auth/verify-email', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token }),
        });

        const data = await res.json().catch(() => ({}));

        if (!isMounted) return;

        if (res.ok) {
          setStatus('success');
        } else {
          setStatus('error');
          setErrorMessage(data.message || 'Verification failed. The link may have expired or been used already.');
        }
      } catch (err) {
        if (!isMounted) return;
        console.error('Verification error:', err);
        setStatus('error');
        setErrorMessage('An unexpected error occurred during verification.');
      }
    }

    verify();

    return () => {
      isMounted = false;
    };
  }, [token, errorParam]);

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-[#090D16] p-4 sm:p-6 text-slate-100">
      <div className="w-full max-w-md space-y-8">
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
            Email Verification
          </h2>
        </div>

        <div className="rounded-2xl border border-slate-800 bg-[#0F172A]/90 p-6 sm:p-8 shadow-2xl backdrop-blur-md">
          {status === 'verifying' && (
            <div className="text-center space-y-4 py-4">
              <div className="mx-auto h-10 w-10 rounded-full border-2 border-indigo-500 border-t-transparent animate-spin" />
              <h3 className="text-sm font-semibold text-white">Verifying your email...</h3>
              <p className="text-xs text-slate-400">
                Please wait while we confirm your email address.
              </p>
            </div>
          )}

          {status === 'success' && (
            <div className="text-center space-y-4 py-2">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/20 text-emerald-400">
                <CheckCircle2 className="h-6 w-6" />
              </div>
              <h3 className="text-base font-semibold text-white">Email verified successfully!</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Your email address has been confirmed and your analytics workspace is now active.
              </p>
              <div className="pt-4">
                <Link href="/login">
                  <Button className="w-full justify-center py-2.5 text-xs font-semibold">
                    Sign In to Dashboard
                  </Button>
                </Link>
              </div>
            </div>
          )}

          {status === 'error' && (
            <div className="text-center space-y-4 py-2">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-rose-500/20 text-rose-400">
                <AlertCircle className="h-6 w-6" />
              </div>
              <h3 className="text-sm font-semibold text-white">Verification Failed</h3>
              <p className="text-xs text-rose-300 leading-relaxed">
                {errorMessage}
              </p>
              <div className="pt-4 space-y-2">
                <Link href="/resend-verification">
                  <Button className="w-full justify-center py-2.5 text-xs font-semibold">
                    Request New Verification Link
                  </Button>
                </Link>
                <Link href="/login" className="block text-xs text-slate-400 hover:text-white pt-1">
                  Return to Login
                </Link>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default function VerifyEmailPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[#090D16]" />}>
      <VerifyEmailContent />
    </Suspense>
  );
}
