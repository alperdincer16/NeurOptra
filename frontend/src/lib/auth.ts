'use client';
/**
 * Who is signed in, for this tab and in step with the other tabs of the same browser.
 *
 * The session itself is an HttpOnly cookie that JavaScript never sees. This store only mirrors
 * what the server says about it, hands the CSRF token to the API client, and remembers when the
 * server last extended the session so that the interface can warn before it ends.
 */
import { create } from 'zustand';
import { toast } from '@/components/ui/feedback';
import { api, ApiError, onSecondFactorNeeded, onSessionActivity, onSessionLost, setCsrfToken } from './api/client';
import type { AuthState } from './api/types';
import { hasWork } from './leaving';

export type SessionEnd = 'expired' | 'signed_out';

interface AuthStore {
  /** Null until the server has answered once. */
  auth: AuthState | null;
  /** True only while nothing is known yet. A later refresh never hides the page. */
  loading: boolean;
  /** Set when the first request failed, e.g. because the server is down. */
  error: string | null;
  /** Why the previous session ended. The sign-in page explains it. */
  ended: SessionEnd | null;
  /** The session has ended while the page had work that is not stored. The page stays, out of sight, until the same person has signed in again. */
  covered: boolean;
  refresh(options?: { background?: boolean }): Promise<void>;
  apply(state: AuthState): void;
  signOut(): Promise<void>;
}

/** Nobody is signed in any more. How this server creates accounts stays known, for the sign-in page that follows. */
const anonymous = (last: AuthState | null): AuthState =>
  ({ status: 'anonymous', user: null, csrf_token: null, idle_timeout_seconds: 1800, expires_at: null, registration: last?.registration });

/** Only work that would be lost keeps its page when the session has ended. */
const keepsPage = ({ auth, covered }: AuthStore): boolean => covered || (auth?.status === 'authenticated' && hasWork());
const COVERED = { covered: true, loading: false, error: null };
const without = (state: AuthStore, reason: SessionEnd): Partial<AuthStore> =>
  reason === 'expired' && keepsPage(state) ? COVERED : { auth: anonymous(state.auth), covered: false, loading: false, error: null, ended: reason };

// ----------------------------------------------------------- other tabs

type TabMessage = { type: 'activity'; at: number } | { type: 'changed' } | { type: 'ended'; reason: SessionEnd };
const channel = typeof window !== 'undefined' && 'BroadcastChannel' in window ? new BroadcastChannel('neuroptra.session') : null;
const tell = (message: TabMessage) => channel?.postMessage(message);

let activityAt = 0;
let announcedAt = 0;
/** When the server last extended this session, as far as any tab knows (client clock). */
export const lastSessionActivity = (): number => activityAt;
/** Somebody is at work. The server says so with every answer; while it cannot be reached, what the person does counts. */
export function markActivity(): void {
  activityAt = Date.now();
  // Every request counts, but telling the other tabs every few seconds is enough.
  if (activityAt - announcedAt > 5000) {
    announcedAt = activityAt;
    tell({ type: 'activity', at: activityAt });
  }
}

// ---------------------------------------------------------------- store

/** Raised by every definite change, so that an older answer cannot overwrite a newer state. */
let generation = 0;
let inFlight: Promise<void> | null = null;

export const useAuth = create<AuthStore>((set, get) => {
  const end = (reason: SessionEnd) => {
    generation += 1;
    setCsrfToken(null);
    set((state) => without(state, reason));
  };

  if (typeof window !== 'undefined') {
    onSessionActivity(markActivity);
    onSessionLost(() => {
      // Only somebody who was signed in can lose a session.
      if (!get().auth || get().auth?.status === 'anonymous' || get().covered) return;
      end('expired');
      tell({ type: 'ended', reason: 'expired' });
    });
    // An open session can suddenly need a second factor, because an administrator made it mandatory
    // or it was turned on from another device. Asking for the state again leads to the right page,
    // wherever the refused request came from.
    let asked = 0;
    onSecondFactorNeeded(() => {
      if (Date.now() - asked < 3000) return;
      asked = Date.now();
      void get().refresh({ background: true });
    });
    channel?.addEventListener('message', ({ data }: MessageEvent<TabMessage>) => {
      if (data.type === 'activity') activityAt = Math.max(activityAt, data.at);
      else if (data.type === 'ended') {
        if (get().auth && get().auth?.status !== 'anonymous') end(data.reason);
      } else void get().refresh({ background: true });
    });
  }

  return {
    auth: null,
    loading: true,
    error: null,
    ended: null,
    covered: false,

    refresh({ background = false } = {}) {
      inFlight ??= (async () => {
        const started = generation;
        try {
          const state = await api.auth.session(background);
          if (generation !== started) return;
          const before = get().auth;
          setCsrfToken(state.csrf_token);
          // Also when the second factor is missing now.
          if (state.status !== 'authenticated' && keepsPage(get())) return set(COVERED);
          if (get().covered) markActivity(); // somebody has just signed in
          const expired = state.status === 'anonymous' && !!before && before.status !== 'anonymous';
          set({ auth: state, covered: false, loading: false, error: null, ended: expired ? 'expired' : get().ended });
        } catch (cause) {
          if (generation !== started) return;
          // Keep what is known: a short outage must not throw anybody out of their work.
          set({ loading: false, error: cause instanceof ApiError ? cause.message : 'The session could not be checked.' });
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    },

    apply(state) {
      generation += 1;
      const before = get().auth;
      setCsrfToken(state.csrf_token);
      if (state.status !== 'authenticated' && keepsPage(get())) set(COVERED);
      else set({ auth: state, covered: false, loading: false, error: null, ended: state.status === 'anonymous' ? get().ended : null });
      if (state.status !== 'anonymous') markActivity();
      if (before?.csrf_token !== state.csrf_token || before?.status !== state.status) tell({ type: 'changed' });
    },

    async signOut() {
      try {
        await api.auth.logout();
      } catch (cause) {
        if (!(cause instanceof ApiError) || cause.status !== 401) {
          // The cookie can only be ended by the server, so claiming success would be wrong.
          toast.error('You are still signed in', cause);
          return;
        }
      }
      end('signed_out');
      tell({ type: 'ended', reason: 'signed_out' });
    },
  };
});

/** Ends the session in the interface without asking the server, e.g. when the time is up. */
export function endSession(reason: SessionEnd): void {
  generation += 1;
  setCsrfToken(null);
  useAuth.setState((state) => without(state, reason));
}
/** The person gives up what is not stored on a page that is covered. */
export const uncover = (): void => useAuth.setState(({ auth }) => ({ auth: anonymous(auth), covered: false, ended: 'expired' }));

// ---------------------------------------------------------- return paths

export { loginPath, safeReturnPath } from './return-path';
