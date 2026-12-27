'use client';
import { useState } from 'react';
import { ApiError } from './api/client';
import { noteAuthError } from './auth';

/** State of one form submission: pending, the error as a sentence, and errors that belong to a field. */
export function useSubmit() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [local, setLocal] = useState<Record<string, string>>({});

  /** Runs the action unless `problems` names a field that must be corrected first. */
  const submit = async (action: () => Promise<void>, problems: Record<string, string | false | undefined> = {}) => {
    const found = Object.fromEntries(Object.entries(problems).filter((entry): entry is [string, string] => !!entry[1]));
    setLocal(found);
    setError(null);
    if (Object.keys(found).length) {
      focusFirstInvalid();
      return;
    }
    setPending(true);
    try {
      await action();
    } catch (cause) {
      noteAuthError(cause);
      setError(cause instanceof ApiError ? cause : new ApiError(0, 'client_error', cause instanceof Error ? cause.message : 'Something went wrong. Try again.'));
      if (cause instanceof ApiError && cause.fields.length) focusFirstInvalid();
    } finally {
      setPending(false);
    }
  };

  const fieldError = (name: string): string | undefined => local[name] ?? error?.fields.find((field) => field.field.split('.').pop() === name)?.message;
  /** The general message, unless it only repeats what is already shown at a field. */
  const message = error && !error.fields.length ? error.message : null;
  const reset = () => {
    setError(null);
    setLocal({});
  };
  return { pending, error, message, fieldError, submit, reset };
}

function focusFirstInvalid() {
  // After React has marked the fields
  requestAnimationFrame(() => document.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
}

export const isEmail = (value: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());

/** The part of the password policy that can be checked without the server. */
export function passwordProblem(password: string, email = ''): string | undefined {
  if (password.length < 12) return 'Use at least 12 characters.';
  const local = email.split('@')[0]?.toLowerCase();
  if (local && local.length >= 3 && password.toLowerCase().includes(local)) return 'Do not use your email address in the password.';
  return undefined;
}
