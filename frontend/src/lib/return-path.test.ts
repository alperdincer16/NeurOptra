import { describe, expect, it } from 'vitest';
import { loginPath, safeReturnPath } from './return-path';

/** The address of the sign-in page, as the browser has it when the router resolves the path. */
const PAGE = 'https://plan.hospital.example/login?next=x';
const leavesTheSite = (path: string) => new URL(path, PAGE).origin !== new URL(PAGE).origin;

describe('the path to return to after signing in', () => {
  it('keeps a path of the application, with its query and its fragment', () => {
    for (const path of ['/cases/abc', '/cases/abc?tab=plans#notes', '/settings?section=security', '/admin', '/cases/abc/workstation?plan=1']) {
      expect(safeReturnPath(path)).toBe(path);
    }
    expect(safeReturnPath('/cases/./abc/../def')).toBe('/cases/def');
  });

  it('falls back to the case list where there is nothing to return to', () => {
    for (const next of [null, undefined, '', '/', 'cases', '/login', '/login?next=/cases/1', '/register', '/api/cases', '/x/../login']) {
      expect(safeReturnPath(next), String(next)).toBe('/cases');
    }
  });

  it('refuses another site written as an address', () => {
    for (const next of ['https://example.org/', '//example.org', '/\\example.org', '\\\\example.org', 'javascript:alert(1)', '/\t/example.org', '//internal.invalid:81/x']) {
      expect(safeReturnPath(next), next).toBe('/cases');
    }
  });

  it('refuses another site that only appears once dots and backslashes are resolved', () => {
    for (const next of [
      '/.//example.org/login',
      '/%2e//example.org',
      '/%2E/%2e//example.org/',
      '/x/..//example.org',
      '/x/%2e%2e//example.org',
      '/..//example.org',
      '/./\\example.org',
      '/.\\/example.org',
      '/.\t//example.org',
      '/;/../..//example.org',
      '/.//example.org?x=1#y',
    ]) {
      const path = safeReturnPath(next);
      expect(leavesTheSite(path), `${next} became ${path}`).toBe(false);
      expect(path, next).toBe('/cases');
    }
  });

  it('never returns what a browser reads as another host, however the parts are combined', () => {
    const parts = ['.', '..', '%2e', '%2E%2e', '', 'x', ';', '\\', '\t', '.\\', '\\.'];
    let tried = 0;
    for (const first of parts) {
      for (const second of parts) {
        for (const separator of ['/', '\\', '//', '/\\', '\\/']) {
          for (const end of ['', '/', '/login', '?a=1', '#b']) {
            const next = `/${first}/${second}${separator}example.org${end}`;
            const path = safeReturnPath(next);
            tried += 1;
            expect(path.startsWith('/') && !path.startsWith('//'), `${JSON.stringify(next)} became ${path}`).toBe(true);
            expect(leavesTheSite(path), `${JSON.stringify(next)} became ${path}`).toBe(false);
          }
        }
      }
    }
    expect(tried).toBe(parts.length * parts.length * 5 * 5);
  });
});

describe('the address of the sign-in page', () => {
  it('names the page to come back to, except for the case list', () => {
    expect(loginPath('/cases')).toBe('/login');
    expect(loginPath('/cases/abc?tab=plans')).toBe('/login?next=%2Fcases%2Fabc%3Ftab%3Dplans');
    expect(safeReturnPath(new URL(loginPath('/cases/abc?tab=plans'), PAGE).searchParams.get('next'))).toBe('/cases/abc?tab=plans');
  });
});
