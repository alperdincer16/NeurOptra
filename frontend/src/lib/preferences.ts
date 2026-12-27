'use client';
/**
 * Per-user preferences, stored on the server so that they follow the user to another computer.
 * PUT /account/preferences replaces the whole document; always change it through `update`, which
 * keeps the keys written by other parts of the application.
 */
import { create } from 'zustand';
import { api } from './api/client';
import { useAuth } from './auth';
import { setTheme, type Theme } from './theme';

export type DefaultLayout = 'quad' | '3d' | 'slices';
export interface Preferences {
  theme?: Theme;
  /** Arrangement of the views when a case is opened in the workstation for the first time */
  default_layout?: DefaultLayout;
  /** Case list as cards or as a table */
  case_view?: 'grid' | 'table';
  [other: string]: unknown;
}

interface PreferencesStore {
  /** Null until loaded */
  preferences: Preferences | null;
  load(): Promise<void>;
  update(change: Partial<Preferences>): Promise<void>;
}

/** Saves run one after another, so that two quick changes cannot overwrite each other. */
let queue: Promise<void> = Promise.resolve();

export const usePreferences = create<PreferencesStore>((set, get) => ({
  preferences: null,
  async load() {
    const preferences = (await api.account.preferences()) as Preferences;
    set({ preferences });
    if (preferences.theme === 'dark' || preferences.theme === 'light') setTheme(preferences.theme);
  },
  update(change) {
    const before = get().preferences;
    set({ preferences: { ...before, ...change } });
    const save = queue.then(async () => {
      try {
        const stored = (await api.account.preferences()) as Preferences;
        const next = { ...stored, ...change };
        await api.account.savePreferences(next);
        set({ preferences: { ...next, ...get().preferences } });
      } catch (cause) {
        set({ preferences: before });
        throw cause;
      }
    });
    queue = save.catch(() => undefined);
    return save;
  },
}));

if (typeof window !== 'undefined') {
  let user: string | undefined;
  useAuth.subscribe(({ auth }) => {
    const next = auth?.status === 'authenticated' ? auth.user?.id : undefined;
    if (next === user) return;
    user = next;
    usePreferences.setState({ preferences: null });
    // Not essential: the page works with the defaults of this browser.
    if (next) void usePreferences.getState().load().catch(() => undefined);
  });
}

/** Applies a theme at once and remembers it for signed-in users. */
export function chooseTheme(theme: Theme): void {
  setTheme(theme);
  if (useAuth.getState().auth?.status === 'authenticated') void usePreferences.getState().update({ theme }).catch(() => undefined);
}
