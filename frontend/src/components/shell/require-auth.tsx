'use client';
import { useRouter } from 'next/navigation';
import { Fragment, useEffect, useRef, type ReactNode } from 'react';
import { Button, Spinner } from '@/components/ui';
import type { Role } from '@/lib/api/types';
import { loginPath, uncover, useAuth } from '@/lib/auth';

/**
 * Renders its children only for a signed-in user. Everybody else goes to the sign-in page, which
 * also completes the second factor and its enrollment, and comes back here afterwards.
 */
export function RequireAuth({ children, role }: { children: ReactNode; role?: Role }) {
  const auth = useAuth((s) => s.auth);
  const error = useAuth((s) => s.error);
  const ended = useAuth((s) => s.ended);
  const covered = useAuth((s) => s.covered);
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
    return (
      <>
        {covered && <Covered name={auth.user.full_name} />}
        {/* A different user in another tab must not inherit state from this one. */}
        <Fragment key={auth.user.id}>{children}</Fragment>
      </>
    );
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

/** Lies over a page whose work is not stored when the session has ended. Nothing of the page can be seen or used until the same person is back. */
function Covered({ name }: { name: string }) {
  const cover = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    cover.current?.showModal(); // above everything, also what the page has open
    // A dialog that is open below would take Escape for its own, and a press on the cover for one beside it, and close.
    const keep = (event: KeyboardEvent) => {
      if (event.key === 'Escape' || !(event.target instanceof Node && cover.current?.contains(event.target))) event.stopImmediatePropagation();
    };
    const press = (event: Event) => event.stopImmediatePropagation();
    // The tab in which the person signs in tells the others. This is for a browser in which it cannot.
    const look = () => void useAuth.getState().refresh({ background: true });
    window.addEventListener('keydown', keep, true);
    window.addEventListener('pointerdown', press, true);
    window.addEventListener('focus', look);
    return () => {
      window.removeEventListener('keydown', keep, true);
      window.removeEventListener('pointerdown', press, true);
      window.removeEventListener('focus', look);
    };
  }, []);
  return (
    <dialog
      ref={cover}
      aria-label="Sign in again"
      // An open dialog of the page takes the pointer away from everything else, also from what lies above it.
      className="pointer-events-auto fixed inset-0 m-0 size-full max-h-none max-w-none bg-bg text-text"
      onCancel={(event) => event.preventDefault()}
      onClose={(event) => event.currentTarget.showModal()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <FullPageMessage
        title="Sign in again to go on"
        action={
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" onClick={() => window.open('/login', '_blank', 'noopener')}>Sign in in a new tab</Button>
            <Button onClick={uncover}>Give up these changes</Button>
          </div>
        }
      >
        Your session has ended. Your latest changes on this page are not stored yet, and they are still here. Sign in as {name}, then come back to this tab: they are sent to the server again, and you can go on. They are lost when you close this page.
      </FullPageMessage>
    </dialog>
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
