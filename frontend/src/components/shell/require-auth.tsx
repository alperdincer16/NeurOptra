'use client';
import { useRouter } from 'next/navigation';
import { Fragment, useEffect, type ReactNode } from 'react';
import { Button, Spinner } from '@/components/ui';
import type { Role } from '@/lib/api/types';
import { loginPath, useAuth } from '@/lib/auth';

/**
 * Renders its children only for a signed-in user. Everybody else goes to the sign-in page, which
 * also completes the second factor and its enrollment, and comes back here afterwards.
 */
export function RequireAuth({ children, role }: { children: ReactNode; role?: Role }) {
  const auth = useAuth((s) => s.auth);
  const error = useAuth((s) => s.error);
  const ended = useAuth((s) => s.ended);
  const router = useRouter();
  const status = auth?.status;

  useEffect(() => {
    if (!status || status === 'authenticated') return;
    const { pathname, search, hash } = window.location;
    // After signing out on purpose nobody expects to be led back into the last case.
    router.replace(ended === 'signed_out' ? '/login' : loginPath(pathname + search + hash));
  }, [status, ended, router]);

  if (status === 'authenticated' && auth?.user) {
    if (role && auth.user.role !== role) {
      return (
        <FullPageMessage title="This page is for administrators">
          Your account does not administer an institution. Ask an administrator if you need access.
        </FullPageMessage>
      );
    }
    // A different user in another tab must not inherit state from this one.
    return <Fragment key={auth.user.id}>{children}</Fragment>;
  }
  if (!auth && error) {
    return (
      <FullPageMessage title="NeurOptra cannot reach its server" action={<Button onClick={() => void useAuth.getState().refresh()}>Try again</Button>}>
        {error} Nothing you saved is affected.
      </FullPageMessage>
    );
  }
  return (
    <div className="flex min-h-[60dvh] items-center justify-center text-faint">
      <Spinner size={20} label="Loading" />
    </div>
  );
}

function FullPageMessage({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <main className="mx-auto flex min-h-[60dvh] max-w-md flex-col justify-center px-6">
      <h1 className="text-lg font-semibold">{title}</h1>
      <p className="mt-1 text-dim">{children}</p>
      {action && <div className="mt-4">{action}</div>}
    </main>
  );
}
