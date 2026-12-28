'use client';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Banner, buttonClass, Button, Spinner, TextField } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import { formatDate, plural } from '@/lib/format';
import { roleInfo } from '@/lib/labels';
import { isEmail, passwordProblem, useSubmit } from '@/lib/use-submit';
import { AuthHeading, authLink } from './auth-heading';
import { DevelopmentMail } from './development-mail';
import { PASSWORD_HINT, PasswordField } from './password-field';
import { Agreement } from './register-form';

/** Links work once; keep them out of the history of a shared computer. */
const forgetToken = () => window.history.replaceState(null, '', window.location.pathname);

/** The link from the confirmation email. A button, because mail scanners open every link by themselves. */
export function VerifyEmail({ token }: { token?: string }) {
  const [done, setDone] = useState(false);
  const [email, setEmail] = useState('');
  const [requested, setRequested] = useState<string | null>(null);
  const verify = useSubmit();
  const resend = useSubmit();

  if (done) {
    return (
      <>
        <AuthHeading title="Email address confirmed">Your account is active. Sign in to open your first case.</AuthHeading>
        <Link href="/login" className={buttonClass('primary', 'lg', 'w-full')}>Sign in</Link>
      </>
    );
  }
  if (token && !verify.error) {
    return (
      <>
        <AuthHeading title="Confirm your email address">One click, and your account is active.</AuthHeading>
        <Button variant="primary" size="lg" className="w-full" loading={verify.pending} onClick={() => void verify.submit(async () => { await api.auth.verifyEmail(token); forgetToken(); setDone(true); })}>
          Confirm email address
        </Button>
      </>
    );
  }
  return (
    <>
      <AuthHeading title={token ? 'This link does not work' : 'Get a new confirmation link'}>
        {token ? 'It was used before or has expired. If you confirmed your address already, just sign in. Otherwise request a new link.' : 'Enter the address you registered with.'}
      </AuthHeading>
      {verify.error?.status === 0 && <Banner tone="danger" className="mb-5">{verify.error.message}</Banner>}
      {requested ? (
        <Banner tone="ok">{requested}</Banner>
      ) : (
        <form
          noValidate
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void resend.submit(async () => setRequested((await api.auth.resendVerification(email.trim())).message), { email: !isEmail(email) && 'Enter your email address.' });
          }}
        >
          {resend.message && <Banner tone="danger">{resend.message}</Banner>}
          <TextField label="Email" type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} error={resend.fieldError('email')} />
          <Button type="submit" variant="primary" size="lg" className="w-full" loading={resend.pending}>Send a new link</Button>
        </form>
      )}
      <p className="mt-5 text-sm text-dim">Already confirmed? <Link href="/login" className={authLink}>Sign in</Link></p>
      {requested && <DevelopmentMail to={email} />}
    </>
  );
}

export function ForgotPassword() {
  const [email, setEmail] = useState('');
  const [answer, setAnswer] = useState<string | null>(null);
  const { pending, message, fieldError, submit } = useSubmit();
  return (
    <>
      <AuthHeading title="Reset your password">We send a link to your email address. It lets you choose a new password.</AuthHeading>
      {answer ? (
        <>
          <Banner tone="ok" title="Check your email">{answer}</Banner>
          <Button className="mt-4" onClick={() => setAnswer(null)}>Use another address</Button>
        </>
      ) : (
        <form
          noValidate
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(async () => setAnswer((await api.auth.forgotPassword(email.trim())).message), { email: !isEmail(email) && 'Enter your email address.' });
          }}
        >
          {message && <Banner tone="danger">{message}</Banner>}
          <TextField label="Email" type="email" autoComplete="username" autoFocus value={email} onChange={(event) => setEmail(event.target.value)} error={fieldError('email')} />
          <Button type="submit" variant="primary" size="lg" className="w-full" loading={pending}>Send link</Button>
        </form>
      )}
      <p className="mt-5 text-sm text-dim">Remembered it? <Link href="/login" className={authLink}>Sign in</Link></p>
      {answer && <DevelopmentMail to={email} />}
    </>
  );
}

export function ResetPassword({ token }: { token?: string }) {
  const [password, setPassword] = useState('');
  const [done, setDone] = useState(false);
  const { pending, error, message, fieldError, submit } = useSubmit();

  if (!token) {
    return (
      <>
        <AuthHeading title="This link is incomplete">Open the link from the email again, or request a new one.</AuthHeading>
        <Link href="/forgot-password" className={buttonClass('primary', 'lg', 'w-full')}>Request a new link</Link>
      </>
    );
  }
  if (done) {
    return (
      <>
        <AuthHeading title="Password changed">All sessions of your account were ended. Sign in with the new password.</AuthHeading>
        <Link href="/login" className={buttonClass('primary', 'lg', 'w-full')}>Sign in</Link>
      </>
    );
  }
  return (
    <>
      <AuthHeading title="Choose a new password">You will be signed out on all devices.</AuthHeading>
      <form
        noValidate
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit(async () => { await api.auth.resetPassword(token, password); forgetToken(); setDone(true); }, { password: passwordProblem(password) });
        }}
      >
        {message && (
          <Banner tone="danger">
            {message}
            {error && error.status !== 0 && <Link href="/forgot-password" className={`${authLink} mt-1 block`}>Request a new link</Link>}
          </Banner>
        )}
        <PasswordField label="New password" autoComplete="new-password" autoFocus hint={PASSWORD_HINT} value={password} onChange={(event) => setPassword(event.target.value)} error={fieldError('password')} />
        <Button type="submit" variant="primary" size="lg" className="w-full" loading={pending}>Change password</Button>
      </form>
    </>
  );
}

type Invited = Awaited<ReturnType<typeof api.auth.invitation>>;

/**
 * What becomes of archived cases that move into an institution with their owner, if it deletes them.
 * The form for a new account says it too: with the right password it moves an account that exists.
 */
function RetentionNotice({ days, existing }: { days: number | null; existing: boolean }) {
  if (!days) return null;
  return (
    <Banner tone={existing ? 'warn' : 'info'} title={`Archived cases are deleted after ${plural(days, 'day')}`}>
      {existing ? 'This rule of the institution also applies to the cases you bring along.' : 'This is a rule of the institution. If you already have an account with this address, it also applies to the cases you bring along.'} For those that are archived already, the days count from the day you join. To keep a case, sign in and move it back to active before you join.
    </Banner>
  );
}

/**
 * Joins an institution. A new colleague creates an account; somebody who already uses NeurOptra
 * with the invited address moves that account by confirming its password and, where the account
 * has one, its second factor.
 */
export function AcceptInvite({ token }: { token?: string }) {
  const [invitation, setInvitation] = useState<Invited | null>(null);
  const [problem, setProblem] = useState<ApiError | null>(null);
  const [existing, setExisting] = useState(false);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [needsCode, setNeedsCode] = useState(false);
  const [code, setCode] = useState('');
  const [agreed, setAgreed] = useState(false);
  const [answer, setAnswer] = useState<string | null>(null);
  const { pending, error, message, fieldError, submit, reset } = useSubmit();

  useEffect(() => {
    if (!token) return;
    let current = true;
    api.auth.invitation(token).then(
      (found) => current && setInvitation(found),
      (cause) => current && setProblem(cause instanceof ApiError ? cause : new ApiError(0, 'client_error', 'The invitation could not be checked.')),
    );
    return () => { current = false; };
  }, [token]);

  if (!token || problem) {
    const offline = problem?.status === 0;
    return (
      <>
        <AuthHeading title={offline ? 'The invitation could not be checked' : 'This invitation is not valid'}>
          {offline ? problem.message : 'It was used, withdrawn or has expired. Ask the administrator who invited you for a new one.'}
        </AuthHeading>
        {offline ? <Button onClick={() => window.location.reload()}>Try again</Button> : <Link href="/login" className={buttonClass('secondary', 'lg', 'w-full')}>Go to sign-in</Link>}
      </>
    );
  }
  if (!invitation) return <div className="py-10 text-faint"><Spinner size={20} label="Checking the invitation" /></div>;
  if (answer) {
    return (
      <>
        <AuthHeading title={existing ? 'Your account was moved' : 'Account created'}>{answer}</AuthHeading>
        <Link href="/login" className={buttonClass('primary', 'lg', 'w-full')}>Sign in</Link>
      </>
    );
  }

  return (
    <>
      <AuthHeading title={`Join ${invitation.institution_name}`}>
        You were invited as {roleInfo[invitation.role].label.toLowerCase()}. The invitation is valid until {formatDate(invitation.expires_at)}.
      </AuthHeading>
      <form
        noValidate
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void submit(
            async () => {
              // For an existing account the server keeps the stored name and only checks the password.
              try {
                const result = await api.auth.register({ email: invitation.email, password, full_name: existing ? invitation.email : name.trim(), invite_token: token, code: (needsCode && code.trim()) || undefined });
                forgetToken();
                setAnswer(result.message);
              } catch (cause) {
                // The message asks for the password of that account, so the form has to do the same.
                if (cause instanceof ApiError && cause.code === 'account_exists') {
                  setExisting(true);
                  setPassword('');
                }
                // The password was right, and the account has a second factor: the form asks for that as well.
                if (cause instanceof ApiError && cause.fields.some((field) => field.field === 'code')) {
                  setExisting(true);
                  setNeedsCode(true);
                  setCode('');
                }
                throw cause;
              }
            },
            existing
              ? { password: !password && 'Enter the password of your account.', code: needsCode && !code.trim() && 'Enter a code.' }
              : {
                  full_name: !name.trim() && 'Enter your name.',
                  password: passwordProblem(password, invitation.email),
                  agreed: !agreed && 'Please confirm this before you continue.',
                },
          );
        }}
      >
        {message && (
          <Banner tone="danger">
            {message}
            {error?.code === 'already_member' && <Link href="/login" className={`${authLink} mt-1 block`}>Sign in</Link>}
            {error?.code === 'account_exists' && <Link href="/forgot-password" className={`${authLink} mt-1 block`}>Reset password</Link>}
          </Banner>
        )}
        <TextField label="Email" type="email" value={invitation.email} readOnly hint="The invitation is tied to this address." autoComplete="username" />
        <RetentionNotice days={invitation.archived_retention_days} existing={existing} />
        {existing ? (
          <>
            <PasswordField key="current" label="Your current password" autoComplete="current-password" autoFocus hint="Your settings and password stay as they are, and your cases come along. From then on the rules of the institution apply to them. Its administrators can disable your account and then transfer your cases to another member." value={password} onChange={(event) => setPassword(event.target.value)} error={fieldError('password')} />
            {needsCode && (
              <TextField label="Code from the app, or a recovery code" autoComplete="one-time-code" autoFocus className="[&_input]:num" value={code} onChange={(event) => setCode(event.target.value)} error={fieldError('code')} />
            )}
          </>
        ) : (
          <>
            <TextField label="Full name" autoComplete="name" autoFocus value={name} onChange={(event) => setName(event.target.value)} error={fieldError('full_name')} />
            <PasswordField key="new" label="Password" autoComplete="new-password" hint={PASSWORD_HINT} value={password} onChange={(event) => setPassword(event.target.value)} error={fieldError('password')} />
            <Agreement checked={agreed} onChange={setAgreed} error={fieldError('agreed')} />
          </>
        )}
        <Button type="submit" variant="primary" size="lg" className="w-full" loading={pending}>{existing ? 'Move my account' : 'Create account'}</Button>
      </form>
      <p className="mt-5 text-sm text-dim">
        {existing ? 'No account with this address yet? ' : 'Already use NeurOptra with this address? '}
        <button type="button" className={authLink} onClick={() => { setExisting(!existing); setPassword(''); setNeedsCode(false); setCode(''); reset(); }}>
          {existing ? 'Create one' : 'Move your account'}
        </button>
      </p>
    </>
  );
}
