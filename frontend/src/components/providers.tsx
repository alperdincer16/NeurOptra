'use client';
import type { ReactNode } from 'react';
import { SessionManager } from './shell/session-manager';
import { UploadNotices } from './shell/upload-indicator';
import { ConfirmHost, Toaster, TooltipProvider } from './ui';

/** Session handling, notices of uploads, and the hosts for tooltips, confirmations and toasts. */
export function Providers({ children }: { children: ReactNode }) {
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
