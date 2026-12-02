'use client';

import React from 'react';
import Link from 'next/link';
import { Bell, CheckCircle, Activity, Key, Settings, X } from 'lucide-react';

interface NotificationsPopoverProps {
  isOpen: boolean;
  onClose: () => void;
}

export function NotificationsPopover({ isOpen, onClose }: NotificationsPopoverProps) {
  if (!isOpen) return null;

  return (
    <div className="absolute right-0 top-12 z-50 w-[calc(100vw-2rem)] sm:w-96 max-w-sm rounded-xl border border-slate-700 bg-[#0F172A] shadow-2xl overflow-hidden">
      <div className="flex items-center justify-between px-4 py-3 border-b border-slate-800">
        <div className="flex items-center gap-2">
          <Bell className="h-4 w-4 text-indigo-400" />
          <h4 className="text-sm font-semibold text-white">Notifications</h4>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close notifications"
          className="text-slate-400 hover:text-white p-1 rounded-md hover:bg-slate-800"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="p-6 text-center space-y-2">
        <div className="mx-auto flex h-9 w-9 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-400">
          <CheckCircle className="h-4 w-4" />
        </div>
        <div className="text-xs font-semibold text-slate-200">
          No unread workspace notifications
        </div>
        <p className="text-[11px] text-slate-400 leading-relaxed">
          Check the Live Event Stream or Settings Alerts tab to monitor workspace activity and quotas.
        </p>
      </div>

      <div className="bg-[#090D16] px-4 py-2.5 flex items-center justify-between border-t border-slate-800 text-[11px]">
        <Link
          href="/dashboard/live"
          onClick={onClose}
          className="flex items-center gap-1.5 text-slate-300 hover:text-white transition-colors"
        >
          <Activity className="h-3.5 w-3.5 text-indigo-400" />
          <span>Live Feed</span>
        </Link>
        <Link
          href="/dashboard/api-keys"
          onClick={onClose}
          className="flex items-center gap-1.5 text-slate-300 hover:text-white transition-colors"
        >
          <Key className="h-3.5 w-3.5 text-indigo-400" />
          <span>API Keys</span>
        </Link>
        <Link
          href="/dashboard/settings"
          onClick={onClose}
          className="flex items-center gap-1.5 text-slate-300 hover:text-white transition-colors"
        >
          <Settings className="h-3.5 w-3.5 text-indigo-400" />
          <span>Settings</span>
        </Link>
      </div>
    </div>
  );
}

