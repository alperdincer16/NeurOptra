'use client';
import { useSearchParams } from 'next/navigation';

/**
 * State that belongs into the address: filters, tabs, pages. Reloading, sharing a link and the
 * Back button keep it. Next.js follows the native history calls without asking the server.
 */
export function useUrlState() {
  const params = useSearchParams();
  return { get: (name: string) => params.get(name) ?? '', set: setUrlState };
}

export function setUrlState(changes: Record<string, string | null | undefined>, { push = false }: { push?: boolean } = {}): void {
  const next = new URLSearchParams(window.location.search);
  for (const [name, value] of Object.entries(changes)) {
    if (value) next.set(name, value);
    else next.delete(name);
  }
  const text = next.toString();
  const url = window.location.pathname + (text && `?${text}`) + window.location.hash;
  if (push) window.history.pushState(null, '', url);
  else window.history.replaceState(null, '', url);
}
