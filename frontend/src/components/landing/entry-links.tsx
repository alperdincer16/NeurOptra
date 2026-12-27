'use client';
import Link from 'next/link';
import { buttonClass } from '@/components/ui';
import { useAuth } from '@/lib/auth';

/** Registration and sign-in for visitors, the case list for people who are signed in. */
export function EntryLinks({ className }: { className?: string }) {
  const signedIn = useAuth((s) => s.auth?.status === 'authenticated');
  return (
    <div className={className}>
      {signedIn ? (
        <Link href="/cases" className={buttonClass('primary', 'lg')}>Open your cases</Link>
      ) : (
        <>
          <Link href="/register" className={buttonClass('primary', 'lg')}>Create account</Link>
          <Link href="/login" className={buttonClass('secondary', 'lg')}>Sign in</Link>
        </>
      )}
    </div>
  );
}
