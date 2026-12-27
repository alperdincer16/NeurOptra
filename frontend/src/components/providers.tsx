'use client';
import type { ReactNode } from 'react';
import { SessionManager } from './shell/session-manager';
import { ConfirmHost, Toaster, TooltipProvider } from './ui';

/** Session handling and the hosts for tooltips, confirmations and toasts. */
export function Providers({ children }: { children: ReactNode }) {
  return (
    <TooltipProvider>
      {children}
      <ConfirmHost />
      <SessionManager />
      <Toaster />
    </TooltipProvider>
  );
}
