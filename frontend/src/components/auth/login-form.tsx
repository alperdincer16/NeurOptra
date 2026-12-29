'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Banner, Button, Spinner, TextField } from '@/components/ui';
import { api } from '@/lib/api/client';
import { safeReturnPath, useAuth } from '@/lib/auth';
import { isEmail, useSubmit } from '@/lib/use-submit';
import { AuthHeading, authLink } from './auth-heading';
import { DevelopmentMail } from './development-mail';
import { CodeField, MfaEnrollment } from './mfa';
import { PasswordField } from './password-field';

/** Sign-in with everything that may stand between the password and the case list. */
export function LoginForm({ next }: { next?: string }) {
  const router = useRouter();
  const auth = useAuth((s) => s.auth);
  const error = useAuth((s) => s.error);
  const status = auth?.status;

  useEffect(() => {
    if (status === 'authenticated') router.replace(safeReturnPath(next));
  }, [status, next, router]);

  if (status === 'mfa_required') return <CodeStep />;
  if (status === 'mfa_enrollment_required') return <EnrollmentStep />;
  if (status === 'authenticated' || (!auth && !error)) return <div className="py-10 text-faint"><Spinner size={20} label="Loading" /></div>;
  return <CredentialsStep />;
}

function CredentialsStep() {
  const ended = useAuth((s) => s.ended);
  const apply = useAuth((s) => s.apply);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [resent, setResent] = useState<string | null>(null);
  const { pending, error, message, fieldError, submit } = useSubmit();
  const resend = useSubmit();
  // The server answers the same for a wrong password, an unknown address and an address that is
  // not confirmed yet, so that nobody can find out which addresses have an account. The way out
  // for somebody who has not confirmed theirs is therefore offered with every such answer.
  const refused = error?.code === 'invalid_credentials';
  const byInvitation = useAuth((s) => s.auth?.registration === 'invitation');
  const sendLink = () => resend.submit(async () => setResent((await api.auth.resendVerification(email.trim())).message), { email: !isEmail(email) && 'Enter your email address.' });

  return (
    <>
      <AuthHeading title="Sign in">
        {byInvitation ? 'New here? This server creates accounts by invitation only. ' : 'New here? '}
        <Link href="/register" className={authLink}>{byInvitation ? 'I have an invitation' : 'Create an account'}</Link>
      </AuthHeading>
      {ended === 'expired' && !error && <Banner className="mb-5" title="Your session has ended">Sign in to continue where you left off.</Banner>}
      {ended === 'signed_out' && !error && <Banner tone="ok" className="mb-5">You are signed out.</Banner>}
      {message && (
        <Banner tone="danger" className="mb-5">
          {message}
          {refused && (
            <span className="mt-2 block">
              {resent ?? 'Registered a short time ago? Confirm your email address first. The link is in the message we sent you.'}
              {!resent && (
                <button type="button" disabled={resend.pending} className="mt-1 block font-medium text-accent hover:underline" onClick={() => void sendLink()}>
                  Send a new link
                </button>
              )}
              {resend.message && <span className="block">{resend.message}</span>}
            </span>
          )}
        </Banner>
      )}
      <form
        noValidate
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          setResent(null);
          resend.reset();
          void submit(async () => apply(await api.auth.login(email.trim(), password)), {
            email: !isEmail(email) && 'Enter your email address.',
            password: !password && 'Enter your password.',
          });
        }}
      >
        <TextField label="Email" type="email" name="email" autoComplete="username" autoFocus value={email} onChange={(event) => setEmail(event.target.value)} error={fieldError('email') ?? resend.fieldError('email')} />
        <div>
          <PasswordField label="Password" name="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} error={fieldError('password')} />
          <p className="mt-1.5 text-right text-[13px]"><Link href="/forgot-password" className={authLink}>Forgot password?</Link></p>
        </div>
        <Button type="submit" variant="primary" size="lg" className="w-full" loading={pending}>Sign in</Button>
      </form>
      {resent && <DevelopmentMail to={email} />}
    </>
  );
}

function CodeStep() {
  const apply = useAuth((s) => s.apply);
  const signOut = useAuth((s) => s.signOut);
  const [mode, setMode] = useState<'app' | 'recovery'>('app');
  const [code, setCode] = useState('');
  const { pending, message, fieldError, submit, reset } = useSubmit();
  const send = (value: string) =>
    void submit(async () => {
      try {
        apply(await api.auth.mfa(value.trim()));
      } catch (cause) {
        setCode('');
        throw cause;
      }
    }, { code: !value.trim() && 'Enter the code.' });
  const problem = fieldError('code') ?? message ?? undefined;

  return (
    <>
      <AuthHeading title="Enter your code">
        {mode === 'app' ? 'Open your authenticator app and enter the six digits it shows for NeurOptra.' : 'Enter one of the recovery codes you saved when you set up the second factor. Each works once.'}
      </AuthHeading>
      <form
        noValidate
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          send(code);
        }}
      >
        {mode === 'app' ? (
          <CodeField autoFocus value={code} onChange={setCode} onComplete={send} error={problem} />
        ) : (
          <TextField key="recovery" autoFocus label="Recovery code" value={code} onChange={(event) => setCode(event.target.value)} error={problem} autoComplete="off" spellCheck={false} autoCapitalize="none" className="[&_input]:num" />
        )}
        <Button type="submit" variant="primary" size="lg" className="w-full" loading={pending}>Continue</Button>
      </form>
      <div className="mt-5 flex justify-between gap-4 text-sm">
        <button type="button" className={authLink} onClick={() => { setMode(mode === 'app' ? 'recovery' : 'app'); setCode(''); reset(); }}>
          {mode === 'app' ? 'Use a recovery code' : 'Use the authenticator app'}
        </button>
        <button type="button" className={authLink} onClick={() => void signOut()}>Use another account</button>
      </div>
    </>
  );
}

function EnrollmentStep() {
  const apply = useAuth((s) => s.apply);
  const signOut = useAuth((s) => s.signOut);
  return (
    <>
      <AuthHeading title="Set up a second factor">Your institution requires it for every account.</AuthHeading>
      <MfaEnrollment onDone={apply} />
      <button type="button" className={`${authLink} mt-6 text-sm`} onClick={() => void signOut()}>Sign out and do this later</button>
    </>
  );
}
