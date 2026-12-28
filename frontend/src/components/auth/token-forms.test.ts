import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { textOf } from '../page.fixtures';
import { AcceptInvite } from './token-forms';

/** What the first states of the next form hold, in the order in which it declares them. */
const states = vi.hoisted((): unknown[] => []);
vi.mock('react', async (original) => {
  const react = await original<typeof import('react')>();
  return { ...react, useState: (initial: unknown) => react.useState(states.length ? states.shift() : initial) };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }));

describe('moving an account into an institution', () => {
  /** The form of an invitation that was found, for a new colleague or for somebody who has an account. */
  const form = (existing: boolean, archived_retention_days: number | null) => {
    states.push({ email: 'quinn@hospital.example', institution_name: 'University Hospital', role: 'resident', expires_at: '2026-01-12T08:00:00Z', archived_retention_days }, null, existing);
    return textOf(createElement(AcceptInvite, { token: 'token' }));
  };

  it('says before that the institution deletes archived cases, also those that come along', () => {
    const text = form(true, 90);
    expect(text).toMatch(/Join University Hospital/);
    expect(text).toMatch(/Archived cases are deleted after 90 days This rule of the institution also applies to the cases you bring along\..*Your current password.*Move my account/);
    expect(text).toMatch(/For those that are archived already, the days count from the day you join\./);
    expect(form(true, 1)).toMatch(/Archived cases are deleted after 1 day /);
  });

  it('says so in the form for a new account as well: the right password moves an account from there too', () => {
    const text = form(false, 90);
    expect(text).toMatch(/Archived cases are deleted after 90 days.*If you already have an account with this address, it also applies to the cases you bring along\..*Create account/);
    expect(text).toMatch(/For those that are archived already, the days count from the day you join\./);
  });

  it('says that a case has to be active before: a viewer can no longer change it afterwards', () => {
    for (const existing of [true, false]) expect(form(existing, 90)).toMatch(/To keep a case, sign in and move it back to active before you join\./);
  });

  it('does not promise that the cases stay as they are', () => {
    const text = form(true, 90);
    expect(text).not.toMatch(/Your cases[^.]* stay as they are/);
    expect(text).toMatch(/your cases come along\. From then on the rules of the institution apply to them\./);
  });

  it('warns of nothing where archived cases are kept', () => {
    for (const existing of [true, false]) {
      const text = form(existing, null);
      expect(text).toMatch(/Join University Hospital/);
      expect(text).not.toMatch(/Archived cases/);
    }
  });
});
