import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { RequireAuth } from '@/components/shell/require-auth';
import { AppFooter } from '@/components/shell/site-footer';
import { SiteHeader, SkipLink } from '@/components/shell/site-header';

export const metadata: Metadata = { robots: { index: false, follow: false } };

export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col">
      <SkipLink />
      <SiteHeader />
      <div className="flex-1"><RequireAuth>{children}</RequireAuth></div>
      <AppFooter />
    </div>
  );
}
