import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Share } from '@/lib/api/types';
import { formatDate } from '@/lib/format';
import { loadResource } from '@/lib/resource';
import { caseOf, signIn, textOf } from '../page.fixtures';
import { SharingTab } from './sharing-tab';

type Select = { ariaLabel?: string; onChange: (value: string) => void };
const selects = vi.hoisted((): Select[] => []);
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@/lib/resource', async (original) => (await import('../page.fixtures')).storeOnly(await original()));
vi.mock('@/components/ui', async (original) => ({
  ...(await original<object>()),
  SelectField: (props: Select) => void selects.push(props),
  toast: { success: vi.fn(), error: vi.fn() },
}));

const share: Share = { id: 's1', user: { id: 'quinn', full_name: 'Quinn Adler', email: 'quinn@hospital.example' }, permission: 'view', expires_at: null, blocked: false, created_at: '2026-01-05T08:00:00Z' } as Share;

/** Lets the owner change the permission, and returns what the page says about it. */
async function change(before: string | null, after: string | null): Promise<string> {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...share, permission: 'edit', expires_at: after }), { status: 200, headers: { 'Content-Type': 'application/json' } })));
  await loadResource({ key: '/cases/c1/shares', load: async () => [{ ...share, expires_at: before }] }, true);
  selects.length = 0;
  textOf(createElement(SharingTab, { item: caseOf(), mayEdit: true, isOwner: true }));
  selects.find((select) => select.ariaLabel === 'Permission of Quinn Adler')!.onChange('edit');
  await vi.waitFor(() => expect(toast.success).toHaveBeenCalled());
  return String(vi.mocked(toast.success).mock.calls[0][1]?.description);
}

beforeEach(() => {
  signIn({});
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

describe('changing the access of somebody', () => {
  const day = '2030-03-04T22:59:59Z';
  it('says until when it lasts if the rules of the institution moved the end', async () => {
    expect(await change(null, day)).toBe(`Quinn Adler, until ${formatDate(day)}`);
  });

  it('says nothing about an end that stayed as it was', async () => {
    expect(await change(day, day)).toBe('Quinn Adler');
    vi.clearAllMocks();
    expect(await change(null, null)).toBe('Quinn Adler');
  });
});

describe('access that the rules of an institution block', () => {
  const list = async (blocked: boolean, isOwner: boolean) => {
    await loadResource({ key: '/cases/c1/shares', load: async () => [{ ...share, blocked }] }, true);
    return textOf(createElement(SharingTab, { item: caseOf(), mayEdit: isOwner, isOwner }));
  };

  it('is not listed as if the person could open the case', async () => {
    expect(await list(true, true)).toContain('Cannot open the case: your institution does not allow sharing outside of it.');
    expect(await list(true, false)).toContain('Cannot open the case: the owner’s institution does not allow sharing outside of it.');
    expect(await list(false, true)).not.toContain('Cannot open the case');
  });
});
