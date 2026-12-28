import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api/client';
import { buttonIn, signIn, textOf } from '../page.fixtures';
import { LoginForm } from './login-form';

/** The two forms of the page: signing in, and asking for a new link. */
const forms = vi.hoisted(() => ({ next: 0, states: [] as { error: unknown; submit: ReturnType<typeof vi.fn> }[] }));
const banners = vi.hoisted((): ReactNode[] => []);
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock('@/lib/use-submit', async (original) => ({
  ...(await original<object>()),
  useSubmit: () => {
    const { error, submit } = forms.states[forms.next++];
    const refusal = error as ApiError | null;
    return { pending: false, error, message: refusal && !refusal.fields.length ? refusal.message : null, fieldError: (name: string) => refusal?.fields.find((field) => field.field === name)?.message, submit, reset: vi.fn() };
  },
}));
vi.mock('@/components/ui', async (original) => ({ ...(await original<object>()), Banner: ({ children }: { children: ReactNode }) => { banners.push(children); return createElement('div', null, children); } }));

const refused = new ApiError(401, 'invalid_credentials', 'The email address or the password is not correct.');
/** The page after a refused sign-in, and after what the server said to the request for a new link. */
function show(answer: ApiError | null) {
  const submit = vi.fn();
  forms.next = 0;
  forms.states = [{ error: refused, submit: vi.fn() }, { error: answer, submit }];
  banners.length = 0;
  return { text: textOf(createElement(LoginForm)), submit, again: buttonIn(banners[0], 'Send a new link')! };
}

beforeEach(() => signIn(null));

describe('asking for a new link after a refused sign-in', () => {
  it('says so when the server does not accept the address', () => {
    expect(show(null).text).not.toMatch(/Enter a valid email address/);
    expect(show(new ApiError(422, 'validation_error', 'Some fields need attention.', [{ field: 'email', message: 'Enter a valid email address.' }])).text).toMatch(/Enter a valid email address\./);
  });

  it('says so when the request failed as a whole', () => {
    expect(show(new ApiError(503, 'email_unavailable', 'No email can be sent at the moment.')).text).toMatch(/No email can be sent at the moment\./);
  });

  it('asks for the address if the field was emptied', () => {
    const { again, submit } = show(null);
    again.onClick();
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.any(Function), { email: 'Enter your email address.' });
  });
});
