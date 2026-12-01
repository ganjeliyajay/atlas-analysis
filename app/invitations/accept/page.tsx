'use client';

import React, { useState, Suspense } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Activity, CheckCircle2, AlertCircle, Building2, ArrowRight } from 'lucide-react';
import { Button } from '@/components/ui/Button';

function AcceptInvitationContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const token = searchParams.get('token')?.trim() || '';

  const [status, setStatus] = useState<'idle' | 'submitting' | 'success' | 'needs_auth' | 'error'>(
    token ? 'idle' : 'error',
  );
  const [errorMessage, setErrorMessage] = useState(
    token ? '' : 'Missing invitation token. Please open the full link from your invitation email.',
  );
  const [joinedOrgName, setJoinedOrgName] = useState('');
  const [joinedRole, setJoinedRole] = useState('');

  const handleAccept = async () => {
    if (!token) return;
    setStatus('submitting');
    setErrorMessage('');

    try {
      const res = await fetch('/api/organization/invitations/accept', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });

      const data = await res.json().catch(() => ({}));

      if (res.status === 401 || data.requiresAuth) {
        setStatus('needs_auth');
        return;
      }

      if (!res.ok) {
        setStatus('error');
        setErrorMessage(data.message || 'Could not accept invitation.');
        return;
      }

      setJoinedOrgName(data.organization?.name || 'the organization');
      setJoinedRole(data.organization?.role || 'member');
      setStatus('success');
    } catch (err) {
      console.error('Invitation accept error:', err);
      setStatus('error');
      setErrorMessage('An unexpected error occurred while accepting the invitation.');
    }
  };

  const loginUrl = `/login?callbackUrl=${encodeURIComponent(`/invitations/accept?token=${token}`)}`;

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
            Workspace Invitation
          </h2>
        </div>

        <div className="rounded-2xl border border-slate-800 bg-[#0F172A]/90 p-6 sm:p-8 shadow-2xl backdrop-blur-md">
          {status === 'idle' || status === 'submitting' ? (
            <div className="text-center space-y-4 py-2">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-indigo-500/20 text-indigo-400">
                <Building2 className="h-6 w-6" />
              </div>
              <h3 className="text-base font-semibold text-white">Accept Organization Invitation</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Confirm below to join this organization workspace. Your signed-in email must match the invited address and be verified.
              </p>
              <div className="pt-3 space-y-2">
                <Button
                  type="button"
                  onClick={handleAccept}
                  disabled={status === 'submitting'}
                  className="w-full justify-center py-2.5 text-xs font-semibold gap-1.5"
                >
                  <span>{status === 'submitting' ? 'Joining workspace...' : 'Accept Invitation'}</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </Button>
                <Link href="/dashboard" className="block text-xs text-slate-400 hover:text-white pt-1">
                  Cancel
                </Link>
              </div>
            </div>
          ) : null}

          {status === 'needs_auth' ? (
            <div className="text-center space-y-4 py-2">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-amber-500/20 text-amber-400">
                <AlertCircle className="h-6 w-6" />
              </div>
              <h3 className="text-sm font-semibold text-white">Sign In Required</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                Please sign in with the verified account matching this invitation email address to continue.
              </p>
              <div className="pt-3 space-y-2">
                <Link href={loginUrl}>
                  <Button className="w-full justify-center py-2.5 text-xs font-semibold">
                    Sign In to Accept Invitation
                  </Button>
                </Link>
                <Link href="/register" className="block text-xs text-indigo-400 hover:text-indigo-300 pt-1">
                  Need an account? Create one first
                </Link>
              </div>
            </div>
          ) : null}

          {status === 'success' ? (
            <div className="text-center space-y-4 py-2">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/20 text-emerald-400">
                <CheckCircle2 className="h-6 w-6" />
              </div>
              <h3 className="text-base font-semibold text-white">Invitation Accepted</h3>
              <p className="text-xs text-slate-300 leading-relaxed">
                You have joined <span className="font-semibold text-white">{joinedOrgName}</span> as{' '}
                <span className="font-semibold text-indigo-300">{joinedRole}</span>.
              </p>
              <div className="pt-3">
                <Button
                  type="button"
                  onClick={() => {
                    router.push('/dashboard');
                    router.refresh();
                  }}
                  className="w-full justify-center py-2.5 text-xs font-semibold"
                >
                  Open Workspace Dashboard
                </Button>
              </div>
            </div>
          ) : null}

          {status === 'error' ? (
            <div className="text-center space-y-4 py-2">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-rose-500/20 text-rose-400">
                <AlertCircle className="h-6 w-6" />
              </div>
              <h3 className="text-sm font-semibold text-white">Unable to Accept Invitation</h3>
              <p className="text-xs text-rose-300 leading-relaxed">{errorMessage}</p>
              <div className="pt-3 space-y-2">
                <Link href="/dashboard">
                  <Button variant="secondary" className="w-full justify-center py-2.5 text-xs font-semibold">
                    Go to Dashboard
                  </Button>
                </Link>
                <Link href={loginUrl} className="block text-xs text-slate-400 hover:text-white pt-1">
                  Switch account / Sign in
                </Link>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export default function AcceptInvitationPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[#090D16]" />}>
      <AcceptInvitationContent />
    </Suspense>
  );
}
