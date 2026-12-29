import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { confirm, toast, type MenuItem } from '@/components/ui';
import type { Member } from '@/lib/api/types';
import { dropResources, loadResource, peekResource, setResource } from '@/lib/resource';
import { entriesOf, signIn, textOf } from '../page.fixtures';
import { Members } from './members';

const menus = vi.hoisted((): MenuItem[][] => []);
vi.mock('@/lib/resource', async (original) => (await import('../page.fixtures')).storeOnly(await original()));
vi.mock('@/components/ui', async (original) => ({
  ...(await original<object>()),
  Menu: ({ items }: { items: MenuItem[] }) => void menus.push(items),
  confirm: vi.fn(async () => true),
  toast: { success: vi.fn(), error: vi.fn() },
}));

const member = (more: Partial<Member>): Member => ({
  id: 'quinn', email: 'quinn@hospital.example', full_name: 'Quinn Adler', title: null, specialty: null, affiliation: null, role: 'resident', institution: { id: 'i1', name: 'University Hospital' }, email_verified: true, mfa_enabled: false,
  created_at: '2026-01-05T08:00:00Z', disabled: false, last_login_at: null, case_count: 0, ...more,
});
/** The menu of the only member that the page lists. */
async function menuOf(more: Partial<Member>, settings: { require_mfa: boolean } = { require_mfa: false }) {
  await loadResource({ key: '/institution', load: async () => ({ settings }) });
  await loadResource({ key: '/institution/members', load: async () => [member(more)] });
  await loadResource({ key: '/system/capabilities', load: async () => ({ features: { email: { available: true, reason: '' } } }) });
  menus.length = 0;
  textOf(createElement(Members));
  return entriesOf(menus[0]);
}

beforeEach(() => {
  signIn({ id: 'petra', role: 'admin' });
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

describe('handing over the cases of a member', () => {
  it('is offered only for an account that was disabled, as the server demands', async () => {
    expect((await menuOf({ case_count: 3, disabled: true }))['Transfer cases']).toMatchObject({ disabled: false });
    const active = (await menuOf({ case_count: 3 }))['Transfer cases'];
    expect(active).toMatchObject({ disabled: true });
    expect(textOf(active?.description)).toBe('Disable the account first.');
  });

  it('does not tell administrators to disable their own account, which they cannot', async () => {
    const own = (await menuOf({ id: 'petra', case_count: 3 }))['Transfer cases'];
    expect(own).toMatchObject({ disabled: true });
    expect(textOf(own?.description)).toBe('Another administrator can do this after disabling your account.');
  });

  it('needs cases, whatever the state of the account', async () => {
    for (const disabled of [true, false]) {
      const entry = (await menuOf({ disabled }))['Transfer cases'];
      expect(entry).toMatchObject({ disabled: true });
      expect(entry?.description).toBeUndefined(); // the row says that there are none
    }
  });
});

describe('the second factor of a member who lost it', () => {
  const answer = (status: number, body: unknown) => {
    const spy = vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', spy);
    return spy;
  };
  const question = () => vi.mocked(confirm).mock.calls[0][0];

  it('can be removed only where one is set up, and not by oneself', async () => {
    expect((await menuOf({ mfa_enabled: true }))['Remove second factor']).toBeDefined();
    expect((await menuOf({ mfa_enabled: false }))['Remove second factor']).toBeUndefined();
    expect((await menuOf({ id: 'petra', mfa_enabled: true }))['Remove second factor']).toBeUndefined();
  });

  it('is removed after a question that says what happens', async () => {
    const menu = await menuOf({ mfa_enabled: true });
    const spy = answer(200, member({ mfa_enabled: false }));
    menu['Remove second factor']!.onSelect();
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalled());
    const body = textOf(question().body);
    expect(body).toMatch(/Quinn Adler is signed out everywhere/);
    expect(body).toMatch(/An email tells them about it\./);
    expect(body).toMatch(/password alone/);
    expect(body).toMatch(/recovery codes stop working/);
    expect(body).not.toMatch(/requires/);
    expect(spy).toHaveBeenCalledExactlyOnceWith('/api/institution/members/quinn/reset-mfa', expect.objectContaining({ method: 'POST' }));
    expect(peekResource<Member[]>('/institution/members')?.[0].mfa_enabled).toBe(false);
  });

  it('has to be set up again where the institution requires it, and the question says so', async () => {
    const menu = await menuOf({ mfa_enabled: true }, { require_mfa: true });
    answer(200, member({}));
    menu['Remove second factor']!.onSelect();
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(textOf(question().body)).toMatch(/Your institution requires a second factor, so they have to set up a new one/);
  });

  it('opens no account that is disabled, and the question does not say so', async () => {
    const menu = await menuOf({ mfa_enabled: true, disabled: true });
    answer(200, member({ disabled: true }));
    menu['Remove second factor']!.onSelect();
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalled());
    const body = textOf(question().body);
    expect(body).toMatch(/^The recovery codes of Quinn Adler stop working\. The account stays disabled; once it is enabled again, the password alone is enough to sign in\. They can set up a new one/);
    expect(body).not.toMatch(/signed out/);
  });

  it('stays when the question is declined', async () => {
    const menu = await menuOf({ mfa_enabled: true });
    const spy = answer(200, member({}));
    vi.mocked(confirm).mockResolvedValueOnce(false);
    menu['Remove second factor']!.onSelect();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalled());
    await Promise.resolve();
    expect(spy).not.toHaveBeenCalled();
  });

  it('shows the refusal of the server as it is, and reads the list again when somebody else was first', async () => {
    const menu = await menuOf({ mfa_enabled: true });
    const spy = vi.fn(async (url: string) => (url.endsWith('/reset-mfa')
      ? new Response(JSON.stringify({ detail: 'This member does not use two-factor authentication.', code: 'mfa_not_enabled' }), { status: 409, headers: { 'Content-Type': 'application/json' } })
      : new Response(JSON.stringify([member({ mfa_enabled: false })]), { status: 200, headers: { 'Content-Type': 'application/json' } })));
    vi.stubGlobal('fetch', spy);
    menu['Remove second factor']!.onSelect();
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(vi.mocked(toast.error).mock.calls[0]).toEqual(['The second factor was not removed', expect.objectContaining({ message: 'This member does not use two-factor authentication.' })]);
    await vi.waitFor(() => expect(peekResource<Member[]>('/institution/members')?.[0].mfa_enabled).toBe(false));
  });

  it('promises an email only where one can be sent', async () => {
    for (const [email, expected] of [[{ available: false, reason: 'No mail server is configured.' }, /No mail server is set up here, so tell them yourself\./], [undefined, /in their settings\. This is for/]] as const) {
      const menu = await menuOf({ mfa_enabled: true });
      setResource<unknown>('/system/capabilities', () => ({ features: { email } }));
      answer(200, member({}));
      vi.mocked(confirm).mockClear();
      menu['Remove second factor']!.onSelect();
      await vi.waitFor(() => expect(confirm).toHaveBeenCalled());
      expect(textOf(question().body)).toMatch(expected);
      expect(textOf(question().body)).not.toMatch(/An email tells them/);
    }
  });

  it('says nothing about a new one while the rule of the institution is not known', async () => {
    const menu = await menuOf({ mfa_enabled: true });
    dropResources('/institution');
    answer(200, member({}));
    menu['Remove second factor']!.onSelect();
    await vi.waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(textOf(question().body)).toMatch(/to sign in again\. An email tells them about it\./);
  });
});
