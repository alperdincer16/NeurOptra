'use client';
import { useSyncExternalStore } from 'react';

export type Theme = 'dark' | 'light';
const KEY = 'neuroptra.theme';
const listeners = new Set<() => void>();

/** Runs before first paint (inlined in the document head) so the page never flashes. */
export const themeScript = `try{var t=localStorage.getItem('${KEY}');document.documentElement.classList.toggle('dark',t!=='light')}catch(e){document.documentElement.classList.add('dark')}`;

/** The same for pages that are built in the browser after an error, where scripts in the document do not run. */
export function restoreTheme(): void {
  try {
    document.documentElement.classList.toggle('dark', localStorage.getItem(KEY) !== 'light');
  } catch {
    // No access to the storage: dark is the default.
  }
  listeners.forEach((listener) => listener());
}

const read = (): Theme => (document.documentElement.classList.contains('dark') ? 'dark' : 'light');

export function setTheme(theme: Theme): void {
  document.documentElement.classList.toggle('dark', theme === 'dark');
  try {
    localStorage.setItem(KEY, theme);
  } catch {
    // Private browsing: the choice lasts for this page only.
  }
  listeners.forEach((listener) => listener());
}

export function useTheme(): Theme {
  return useSyncExternalStore(
    (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    read,
    () => 'dark',
  );
}
