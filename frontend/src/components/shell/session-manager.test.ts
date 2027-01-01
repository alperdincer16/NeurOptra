/** When a session ends in the page, and what stays on the screen then. */
import { createElement, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '@/lib/api/client';
import type { AuthState } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { askBeforeLeaving } from '@/lib/leaving';
import { markupOf, wordsOf } from '@/workstation/panels/panel.fixtures';
import { RequireAuth } from './require-auth';
import { SessionManager } from './session-manager';

const page = vi.hoisted(() => ({ effects: [] as (() => unknown)[], listeners: {} as Record<string, () => void>, made: [] as unknown[] }));
// Rendering to text runs no effects. They are kept, to run them as a browser does.
vi.mock('react', async (original) => {
  const real = await original<typeof import('react')>();
  return { ...real, useEffect: (run: () => unknown) => void page.effects.push(run) };
});
vi.mock('react/jsx-dev-runtime', async (original) => {
  const real = await original<{ jsxDEV: (...given: unknown[]) => unknown }>();
  return { ...real, jsxDEV: (...given: unknown[]) => {
    const element = real.jsxDEV(...given);
    page.made.push(element);
    return element;
  } };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: () => undefined }) }));

const MINUTE = 60_000;
const SIGNED_IN = { status: 'authenticated', user: { id: 'me', full_name: 'Dr. Reed', role: 'surgeon' }, idle_timeout_seconds: 1800, expires_at: null, csrf_token: 'x' } as unknown as AuthState;
const offline = () => Promise.reject(new ApiError(0, 'network_error', 'The server cannot be reached. Check the connection.'));
const status = () => useAuth.getState().auth?.status;
let unsaved: boolean;
let stop: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  page.listeners = {};
  const listen = { addEventListener: (name: string, run: () => void) => void (page.listeners[name] = run), removeEventListener: () => undefined };
  const timers = { setInterval: (run: () => void, ms: number) => setInterval(run, ms), clearInterval: (id: number) => clearInterval(id) };
  vi.stubGlobal('window', { ...listen, ...timers });
  vi.stubGlobal('document', { ...listen, title: 'NeurOptra' });
  vi.spyOn(api.auth, 'session').mockResolvedValue(SIGNED_IN);
  vi.spyOn(api.auth, 'logout').mockResolvedValue(undefined as never);
  useAuth.getState().apply(SIGNED_IN);
  unsaved = false;
  stop = askBeforeLeaving(async () => !unsaved, () => unsaved);
  page.effects.length = 0;
  markupOf(createElement(SessionManager));
  page.effects.forEach((run) => run());
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
/** Time passes, and the person does something every minute. */
async function work(minutes: number): Promise<void> {
  for (let i = 0; i < minutes; i++) {
    page.listeners.pointerdown();
    await vi.advanceTimersByTimeAsync(MINUTE);
  }
}

describe('a session', () => {
  it('goes on while somebody works and the server cannot be reached', async () => {
    vi.mocked(api.auth.session).mockImplementation(offline);
    await work(90);
    expect([status(), vi.mocked(api.auth.logout).mock.calls.length]).toEqual(['authenticated', 0]);
  });

  it('ends after half an hour in which nobody did anything, also without a connection', async () => {
    vi.mocked(api.auth.session).mockImplementation(offline);
    await work(10);
    await vi.advanceTimersByTimeAsync(28 * MINUTE);
    expect(status()).toBe('authenticated');
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect([status(), useAuth.getState().ended]).toEqual(['anonymous', 'expired']);
  });

  it('is not prolonged here when the server refuses to', async () => {
    vi.mocked(api.auth.session).mockRejectedValue(new ApiError(403, 'refused', 'No.'));
    await work(31);
    expect(status()).toBe('anonymous');
  });
});

describe('the page when the session has ended', () => {
  const shown = () => {
    page.made.length = 0;
    return wordsOf(markupOf(createElement(RequireAuth, null, 'THE PAGE')));
  };
  const COVER = 'Sign in again to go on Your session has ended. Your latest changes on this page are not stored yet, and they are still here. Sign in as Dr. Reed, then come back to this tab: they are sent to the server again, and you can go on. They are lost when you close this page.';
  const idle = () => vi.advanceTimersByTimeAsync(31 * MINUTE);

  it('is gone when nothing would be lost with it', async () => {
    await idle();
    expect(shown()).not.toContain('THE PAGE');
  });

  it('stays below a cover with work that is not stored, until the same person is back', async () => {
    unsaved = true;
    await idle();
    expect([shown(), status()]).toEqual([`${COVER} Sign in in a new tab Give up these changes THE PAGE`, 'authenticated']);
    // The sign-in waits for the second factor: nobody is back yet.
    vi.mocked(api.auth.session).mockResolvedValue({ ...SIGNED_IN, status: 'mfa_required' } as never);
    await useAuth.getState().refresh({ background: true });
    expect(shown()).toContain(COVER);
    vi.mocked(api.auth.session).mockResolvedValue(SIGNED_IN);
    await useAuth.getState().refresh({ background: true });
    expect(shown()).toBe('THE PAGE');
    // Somebody has just signed in, so the time starts anew.
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(status()).toBe('authenticated');
  });

  it('hears of no key and no press on the cover', async () => {
    unsaved = true;
    await idle();
    page.effects.length = 0;
    shown();
    page.effects.forEach((run) => run());
    const heard: string[] = [];
    const send = (name: string, event: object) => (page.listeners[name] as unknown as (event: unknown) => void)({ ...event, stopImmediatePropagation: () => heard.push(name) });
    // Both would close a dialog of the page that is open below.
    send('keydown', { key: 'Escape' });
    send('pointerdown', {});
    vi.stubGlobal('Node', class {});
    send('keydown', { key: 'z', target: {} });
    expect(heard).toEqual(['keydown', 'pointerdown', 'keydown']);
  });

  it('stays as well when "Stay signed in" comes too late for the server', () => {
    unsaved = true;
    useAuth.getState().apply({ ...SIGNED_IN, status: 'anonymous', user: null });
    expect(shown()).toContain(COVER);
  });

  it('goes with that work when the person gives it up', async () => {
    unsaved = true;
    await idle();
    shown();
    const button = (page.made as ReactElement<{ children: unknown; onClick: () => void }>[]).find(({ props }) => props.children === 'Give up these changes')!;
    button.props.onClick();
    expect([shown().includes('THE PAGE'), status(), useAuth.getState().ended]).toEqual([false, 'anonymous', 'expired']);
  });
});
