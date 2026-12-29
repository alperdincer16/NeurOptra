import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useAuth } from '@/lib/auth';
import { signIn, textOf } from '../page.fixtures';
import { RegisterForm } from './register-form';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
const page = () => textOf(createElement(RegisterForm));

describe('creating an account', () => {
  it('is open to everybody unless the server says otherwise', () => {
    for (const registration of ['open', undefined] as const) {
      signIn(null, { registration });
      expect(page()).toMatch(/Who will use it\? Only me My institution I was invited/);
      expect(page()).toMatch(/Full name.*Work email.*Password/);
    }
  });

  it('waits for the answer of the server, because the form can become another one with it', () => {
    signIn(null);
    Object.assign(useAuth.getInitialState(), { auth: null, error: null });
    expect(page()).toBe(''); // a sign that it is loading, without words
    Object.assign(useAuth.getInitialState(), { error: 'The server cannot be reached.' });
    expect(page()).toMatch(/Who will use it\?/);
    Object.assign(useAuth.getInitialState(), { error: null });
  });

  it('asks only for the invitation where nobody can register without one', () => {
    signIn(null, { registration: 'invitation' });
    expect(page()).toMatch(/This server creates accounts by invitation only\..*Invitation link or code Continue/);
    expect(page()).not.toMatch(/Who will use it|My institution|Work email/);
  });
});
