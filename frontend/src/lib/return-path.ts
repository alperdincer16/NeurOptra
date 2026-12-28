/**
 * Where a person goes after signing in. Kept apart from the session store, so that it can be
 * tested without a browser.
 */

/** Stands for this application while an address is read. No request ever goes there. */
const HERE = 'http://internal.invalid';

/** A path inside this application, or the case list. Never another site. */
export function safeReturnPath(next: string | null | undefined): string {
  if (!next || !next.startsWith('/')) return '/cases';
  try {
    const url = new URL(next, HERE);
    if (url.origin !== HERE) return '/cases';
    const path = url.pathname + url.search + url.hash;
    // Reading the address resolves "." and ".." and takes "\" for "/". What is left can itself
    // begin like the address of another site: "/.//example.org" has become "//example.org".
    // So the result is read once more, the way the router will read it.
    if (path.startsWith('//') || new URL(path, HERE).origin !== HERE) return '/cases';
    if (url.pathname === '/' || /^\/(login|register|api)(\/|$)/.test(url.pathname)) return '/cases';
    return path;
  } catch {
    return '/cases';
  }
}

export function loginPath(from: string): string {
  return from === '/cases' ? '/login' : `/login?next=${encodeURIComponent(from)}`;
}
