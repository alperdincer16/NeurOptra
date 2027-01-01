'use client';
import { useLayoutEffect, type ReactNode } from 'react';
import '@/lib/history-steps'; // listens before the router does
import { restoreTheme } from '@/lib/theme';
import { SessionManager } from './shell/session-manager';
import { UploadNotices } from './shell/upload-indicator';
import { ConfirmHost, Toaster, TooltipProvider } from './ui';

/** Session handling, notices of uploads, and the hosts for tooltips, confirmations and toasts. */
export function Providers({ children }: { children: ReactNode }) {
  useLayoutEffect(restoreTheme, []);
  return (
    <TooltipProvider>
      {children}
      <ConfirmHost />
      <SessionManager />
      <UploadNotices />
      <Toaster />
    </TooltipProvider>
  );
}
