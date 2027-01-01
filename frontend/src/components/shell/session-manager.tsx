'use client';
import { useEffect, useState } from 'react';
import { Button, Dialog } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import { endSession, lastSessionActivity, markActivity, useAuth } from '@/lib/auth';

const WARN_BEFORE_MS = 120_000;
/** Somebody who works without causing requests, e.g. drawing, must not be signed out. */
const KEEPALIVE_AFTER_MS = 60_000;

/** An outage must not end the session of somebody who is at work. Whether the server has ended it shows when it answers again. */
function workGoesOn(error: unknown): boolean {
  const unanswered = error instanceof ApiError && (error.status === 0 || error.status >= 500);
  if (unanswered) markActivity();
  return unanswered;
}

interface Warning {
  secondsLeft: number;
  /** The absolute limit of a session was reached: staying signed in is not possible. */
  final: boolean;
}

/** One instance for the whole application, mounted in the providers. */
export function SessionManager() {
  const auth = useAuth((s) => s.auth);
  const signOut = useAuth((s) => s.signOut);
  const [warning, setWarning] = useState<Warning | null>(null);
  const [extending, setExtending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);

  const covered = useAuth((s) => s.covered);
  const authenticated = auth?.status === 'authenticated' && !covered;
  const idleMs = (auth?.idle_timeout_seconds ?? 1800) * 1000;
  const expiresAt = auth?.expires_at ?? null;

  useEffect(() => {
    void useAuth.getState().refresh();
    // A page restored by the Back button shows the state of an earlier moment.
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) void useAuth.getState().refresh({ background: true });
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  useEffect(() => {
    if (!authenticated) return;
    const absolute = expiresAt ? Date.parse(expiresAt) : Infinity;

    const check = () => {
      const idleEnd = lastSessionActivity() + idleMs;
      const end = Math.min(idleEnd, absolute);
      const left = end - Date.now();
      if (left <= 0) {
        // Nobody answered. End it on the server as well, whatever its own clock says.
        void api.auth.logout().catch(() => undefined);
        endSession('expired');
      } else {
        setWarning(left <= WARN_BEFORE_MS ? { secondsLeft: Math.ceil(left / 1000), final: absolute < idleEnd } : null);
      }
    };
    const timer = window.setInterval(check, 1000);
    document.addEventListener('visibilitychange', check); // timers are paused while a laptop sleeps

    let asking = false;
    const onInput = () => {
      const since = Date.now() - lastSessionActivity();
      if (asking || since < KEEPALIVE_AFTER_MS || since > idleMs - WARN_BEFORE_MS) return;
      asking = true;
      void api.auth.session().catch(workGoesOn).finally(() => { asking = false; });
    };
    const options = { passive: true, capture: true } as const;
    const inputs = ['pointerdown', 'keydown', 'wheel'] as const;
    inputs.forEach((name) => window.addEventListener(name, onInput, options));

    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
      inputs.forEach((name) => window.removeEventListener(name, onInput, options));
      setWarning(null);
      setProblem(null);
      setAcknowledged(false);
    };
  }, [authenticated, idleMs, expiresAt]);

  const clock = warning ? `${Math.floor(warning.secondsLeft / 60)}:${String(warning.secondsLeft % 60).padStart(2, '0')}` : '';
  useEffect(() => {
    if (!warning) return;
    // Visible in the tab strip when another window is in front.
    const title = document.title.replace(/^\(\d+:\d\d\) /, '');
    document.title = `(${clock}) ${title}`;
    return () => { document.title = title; };
  }, [clock, warning]);

  const stay = async () => {
    setExtending(true);
    setProblem(null);
    try {
      useAuth.getState().apply(await api.auth.session());
      setWarning(null);
    } catch (cause) {
      if (workGoesOn(cause)) setWarning(null);
      else setProblem(cause instanceof Error ? cause.message : 'The session could not be extended.');
    } finally {
      setExtending(false);
    }
  };

  return (
    <Dialog
      open={authenticated && warning !== null && !(warning.final && acknowledged)}
      onOpenChange={() => undefined}
      preventClose
      size="sm"
      title={warning?.final ? 'This session is about to end' : 'Are you still working?'}
      footer={
        <>
          <Button onClick={() => void signOut()}>Sign out now</Button>
          {warning?.final ? (
            // The page must stay usable, or nobody could save in the time that is left.
            <Button variant="primary" autoFocus onClick={() => setAcknowledged(true)}>Continue for now</Button>
          ) : (
            <Button variant="primary" autoFocus loading={extending} onClick={() => void stay()}>Stay signed in</Button>
          )}
        </>
      }
    >
      <p className="text-dim">
        {warning?.final
          ? 'A session lasts 12 hours at most and cannot be extended. Save your work now, then sign in again.'
          : 'There has been no activity for a while. To protect patient data you will be signed out automatically.'}
      </p>
      <p className="mt-3 flex items-baseline justify-between border-t border-line pt-3">
        <span className="text-dim">Signing out in</span>
        <span className="num text-lg font-medium" role="timer">{clock}</span>
      </p>
      {problem && <p role="alert" className="mt-2 text-[13px] text-danger">{problem}</p>}
    </Dialog>
  );
}
