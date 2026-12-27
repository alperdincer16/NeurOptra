'use client';
import './globals.css';
import Link from 'next/link';
import { useEffect } from 'react';
import { StatusPage } from '@/components/shell/status-page';
import { Button, buttonClass } from '@/components/ui';

/** Shown when even the root layout fails. It replaces the whole document, styles and theme included. */
export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
    try {
      document.documentElement.classList.toggle('dark', localStorage.getItem('neuroptra.theme') !== 'light');
    } catch {
      // No access to the storage: dark is the default.
    }
  }, [error]);
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <head><title>NeurOptra stopped working</title></head>
      <body>
        <StatusPage
          title="NeurOptra stopped working"
          actions={
            <>
              <Button variant="primary" onClick={retry}>Try again</Button>
              <Link href="/" className={buttonClass('secondary')}>Go to the start page</Link>
            </>
          }
        >
          <p>An error interrupted the application. What was saved before is not affected. If it happens again, contact your support.</p>
        </StatusPage>
      </body>
    </html>
  );
}
