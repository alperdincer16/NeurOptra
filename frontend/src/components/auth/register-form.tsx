'use client';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Banner, Button, Checkbox, Segmented, Spinner, TextField } from '@/components/ui';
import { api } from '@/lib/api/client';
import { useAuth } from '@/lib/auth';
import { isEmail, passwordProblem, useSubmit } from '@/lib/use-submit';
import { AuthHeading, authLink } from './auth-heading';
import { CheckYourEmail } from './check-your-email';
import { PASSWORD_HINT, PasswordField } from './password-field';

type Kind = 'individual' | 'institutional' | 'invited';

export function RegisterForm() {
  // Whether everybody may register here is known once the server has answered. What is typed before would be lost.
  const waiting = useAuth((s) => !s.auth && !s.error);
  return waiting ? <div className="py-10 text-faint"><Spinner size={20} label="Loading" /></div> : <Registration />;
}

function Registration() {
  const router = useRouter();
  const byInvitation = useAuth((s) => s.auth?.registration === 'invitation');
  const [chosen, setKind] = useState<Kind>('individual');
  const kind = byInvitation ? 'invited' : chosen;
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [institution, setInstitution] = useState('');
  const [invitation, setInvitation] = useState('');
  const [agreed, setAgreed] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const { pending, message, fieldError, submit, reset } = useSubmit();

  if (sentTo) {
    return (
      <CheckYourEmail email={sentTo} title="Confirm your email address" onChangeAddress={() => setSentTo(null)}>
        We sent an email to <strong className="font-medium text-text">{sentTo}</strong>. Open the link in it to activate the account. If the address already has an account, the email says so instead.
      </CheckYourEmail>
    );
  }

  return (
    <>
      <AuthHeading title="Create an account">Already registered? <Link href="/login" className={authLink}>Sign in</Link></AuthHeading>
      {byInvitation ? (
        <p className="text-[13px] text-dim">This server creates accounts by invitation only. Open the link in the email with your invitation, or paste it here.</p>
      ) : (
        <fieldset>
          <legend className="mb-1.5 text-[13px] font-medium">Who will use it?</legend>
          <Segmented
            ariaLabel="Type of account"
            className="w-full"
            value={kind}
            onChange={(value) => { setKind(value); reset(); }}
            options={[
              { value: 'individual', label: 'Only me' },
              { value: 'institutional', label: 'My institution' },
              { value: 'invited', label: 'I was invited' },
            ]}
          />
          <p className="mt-2 text-[13px] text-dim">
            {kind === 'individual' && 'A personal account. You can share cases with other users later.'}
            {kind === 'institutional' && 'Registers a new institution with you as its administrator. You can then invite colleagues and set the security policy.'}
            {kind === 'invited' && 'An institution can only be joined by invitation. Open the link in the email, or paste it here.'}
          </p>
        </fieldset>
      )}

      {kind === 'invited' ? (
        <form
          noValidate
          className="mt-5 space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            const token = tokenOf(invitation);
            void submit(async () => router.push(`/accept-invite?token=${encodeURIComponent(token)}`), { invitation: !token && 'Paste the link or the code from the invitation.' });
          }}
        >
          <TextField label="Invitation link or code" value={invitation} onChange={(event) => setInvitation(event.target.value)} error={fieldError('invitation')} autoComplete="off" spellCheck={false} />
          <Button type="submit" variant="primary" size="lg" className="w-full">Continue</Button>
        </form>
      ) : (
        <form
          noValidate
          className="mt-5 space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(
              async () => {
                await api.auth.register({
                  email: email.trim(),
                  password,
                  full_name: name.trim(),
                  account_type: kind,
                  ...(kind === 'institutional' ? { institution_name: institution.trim() } : {}),
                });
                setSentTo(email.trim());
              },
              {
                institution_name: kind === 'institutional' && !institution.trim() && 'Enter the name of your institution.',
                full_name: !name.trim() && 'Enter your name.',
                email: !isEmail(email) && 'Enter a valid email address.',
                password: passwordProblem(password, email),
                agreed: !agreed && 'Please confirm this before you continue.',
              },
            );
          }}
        >
          {message && <Banner tone="danger">{message}</Banner>}
          {kind === 'institutional' && <TextField label="Institution" name="organization" autoComplete="organization" placeholder="University hospital, department" value={institution} onChange={(event) => setInstitution(event.target.value)} error={fieldError('institution_name')} />}
          <TextField label="Full name" name="name" autoComplete="name" value={name} onChange={(event) => setName(event.target.value)} error={fieldError('full_name')} />
          <TextField label="Work email" type="email" name="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} error={fieldError('email')} />
          <PasswordField label="Password" name="new-password" autoComplete="new-password" hint={PASSWORD_HINT} value={password} onChange={(event) => setPassword(event.target.value)} error={fieldError('password')} />
          <Agreement checked={agreed} onChange={setAgreed} error={fieldError('agreed')} />
          <Button type="submit" variant="primary" size="lg" className="w-full" loading={pending}>Create account</Button>
        </form>
      )}
    </>
  );
}

export function Agreement({ checked, onChange, error }: { checked: boolean; onChange: (checked: boolean) => void; error?: string }) {
  return (
    <div>
      <Checkbox
        checked={checked}
        onChange={onChange}
        label={<>I will use NeurOptra for research and education only, not for clinical decisions, and I accept the <Link href="/terms" target="_blank" className={authLink}>terms of use</Link> and the <Link href="/privacy" target="_blank" className={authLink}>privacy notice</Link>.</>}
      />
      {error && <p role="alert" className="mt-1 pl-[26px] text-[13px] text-danger">{error}</p>}
    </div>
  );
}

/** People paste the whole link, with or without the text around it. */
function tokenOf(text: string): string {
  const inLink = /[?&](?:token|invite)=([^&\s]+)/.exec(text)?.[1];
  return inLink ? decodeURIComponent(inLink) : text.trim().split(/\s+/)[0] ?? '';
}
