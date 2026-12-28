'use client';
import { Check, Copy, Download } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { DialogActions } from '@/components/shell/dialog-actions';
import { Banner, Button, Checkbox, TextField, toast } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { AuthState } from '@/lib/api/types';
import { useSubmit } from '@/lib/use-submit';
import { PasswordField } from './password-field';

/** One field for the six digits of an authenticator app. Submits by itself when they are complete. */
export function CodeField({ value, onChange, onComplete, error, autoFocus, label = 'Code from your authenticator app' }: { value: string; onChange: (value: string) => void; onComplete?: (code: string) => void; error?: string; autoFocus?: boolean; label?: string }) {
  return (
    <TextField
      label={label}
      value={value}
      error={error}
      autoFocus={autoFocus}
      inputMode="numeric"
      autoComplete="one-time-code"
      placeholder="000000"
      maxLength={7}
      onChange={(event) => {
        const digits = event.target.value.replace(/\D/g, '').slice(0, 6);
        onChange(digits);
        if (digits.length === 6 && digits !== value) onComplete?.(digits);
      }}
      className="[&_input]:num [&_input]:h-11 [&_input]:text-lg [&_input]:tracking-[0.35em]"
    />
  );
}

export interface MfaSetup { secret: string; otpauth_uri: string; qr_svg: string }

/** On a page the main button comes first, on the left. In a dialog the buttons are where every dialog has them. */
function Actions({ dialog, main, cancel }: { dialog?: boolean; main: ReactNode; cancel?: () => void }) {
  const other = cancel && <Button onClick={cancel}>Cancel</Button>;
  return dialog ? <DialogActions>{other}{main}</DialogActions> : <div className="mt-5 flex gap-2">{main}{other}</div>;
}

/**
 * Sets up the second factor: scan, confirm with a code, save the recovery codes.
 * `onDone` receives the new session state only after the codes were saved, because they are
 * shown once and applying the state may lead to another page. `onConfirmed` is called as soon as
 * the second factor is active.
 *
 * Turning the second factor on takes the password, so that nobody at an unattended screen can
 * lock the owner out with another phone. `askPassword` asks for it at once. Without it the
 * password is asked for only when the server wants it: it does not, right after signing in where
 * an institution requires the second factor.
 */
export function MfaEnrollment({ onDone, onCancel, onConfirmed, askPassword = false, dialog }: { onDone: (auth: AuthState) => void; onCancel?: () => void; onConfirmed?: () => void; askPassword?: boolean; dialog?: boolean }) {
  const [setup, setSetup] = useState<MfaSetup | null>(null);
  const [needsPassword, setNeedsPassword] = useState(askPassword);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [finished, setFinished] = useState<{ codes: string[]; auth: AuthState } | null>(null);
  const start = useSubmit();
  const confirm = useSubmit();

  if (finished) return <RecoveryCodes dialog={dialog} codes={finished.codes} onSaved={() => onDone(finished.auth)} />;

  if (!setup) {
    const begin = () =>
      void start.submit(async () => {
        try {
          setSetup(await api.account.mfaSetup(needsPassword ? password : undefined));
          setPassword('');
        } catch (cause) {
          // Signed in too long ago to go on without the password
          if (!needsPassword && cause instanceof ApiError && cause.fields.some((field) => field.field === 'password')) setNeedsPassword(true);
          else throw cause;
        }
      }, { password: needsPassword && !password && 'Enter your password.' });
    return (
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          begin();
        }}
      >
        <p className="text-dim">
          Besides your password you will enter a code from an authenticator app on your phone, such as the one built into your password manager. The app works without an internet connection.
        </p>
        {start.message && <Banner tone="danger" className="mt-4">{start.message}</Banner>}
        {needsPassword && (
          <PasswordField label="Password" hint="Enter it to confirm that it is you who turns this on." autoComplete="current-password" autoFocus className="mt-4" value={password} onChange={(event) => setPassword(event.target.value)} error={start.fieldError('password')} />
        )}
        <Actions dialog={dialog} cancel={onCancel} main={<Button type="submit" variant="primary" loading={start.pending}>{needsPassword ? 'Continue' : 'Set up second factor'}</Button>} />
      </form>
    );
  }

  const verify = (value: string) =>
    void confirm.submit(async () => {
      const result = await api.account.mfaConfirm(value);
      setFinished({ codes: result.recovery_codes, auth: result.auth });
      onConfirmed?.();
    }, { code: value.length !== 6 && 'Enter the six digits that the app shows now.' });

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        verify(code);
      }}
    >
      <ol className="space-y-5">
        <li>
          <p className="font-medium">1. Scan this code with the app</p>
          {/* An image rather than markup, so that nothing in it could run. */}
          <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(setup.qr_svg)}`} alt="QR code with the key for your authenticator app" width={176} height={176} className="mt-2 size-44 rounded-md bg-white p-2" />
          <p className="mt-2 text-[13px] text-dim">Cannot scan it? Enter this key in the app:</p>
          <p className="mt-1 flex items-center gap-2">
            <code className="num break-all text-[13px]">{setup.secret.match(/.{1,4}/g)?.join(' ')}</code>
            <CopyButton text={setup.secret} label="Copy key" />
          </p>
        </li>
        <li>
          <CodeField label="2. Enter the code that the app shows" value={code} onChange={setCode} onComplete={verify} error={confirm.fieldError('code') ?? confirm.message ?? undefined} />
        </li>
      </ol>
      <Actions dialog={dialog} cancel={onCancel} main={<Button type="submit" variant="primary" loading={confirm.pending}>Confirm</Button>} />
    </form>
  );
}

/** Shown once. The person has to say that they are stored before going on. */
export function RecoveryCodes({ codes, onSaved, action = 'Continue', dialog }: { codes: string[]; onSaved: () => void; action?: string; dialog?: boolean }) {
  const [saved, setSaved] = useState(false);
  const text = codes.join('\n');
  const download = () => {
    const url = URL.createObjectURL(new Blob([`NeurOptra recovery codes\nEach code works once.\n\n${text}\n`], { type: 'text/plain' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'neuroptra-recovery-codes.txt';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };
  return (
    <div>
      <h2 className="font-medium">Save your recovery codes</h2>
      <p className="mt-1 text-dim">If you lose your phone, each of these codes lets you sign in once. They will not be shown again. Keep them where your phone is not.</p>
      <ul aria-label="Recovery codes" className="num mt-4 grid grid-cols-2 gap-x-6 gap-y-1.5 border-y border-line py-3 text-[13px]">
        {codes.map((code) => <li key={code}>{code}</li>)}
      </ul>
      <div className="mt-3 flex gap-2">
        <CopyButton text={text} label="Copy codes" wide />
        <Button size="sm" icon={<Download size={14} aria-hidden />} onClick={download}>Download</Button>
      </div>
      <div className="mt-5"><Checkbox checked={saved} onChange={setSaved} label="I have saved these codes" /></div>
      <Actions dialog={dialog} main={<Button variant="primary" disabled={!saved} onClick={onSaved}>{action}</Button>} />
    </div>
  );
}

export function CopyButton({ text, label, wide }: { text: string; label: string; wide?: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.warn('Copying is blocked by the browser', { description: 'Select the text and copy it by hand.' });
    }
  };
  const icon = copied ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />;
  return (
    <Button size="sm" variant={wide ? 'secondary' : 'ghost'} icon={icon} onClick={() => void copy()} aria-label={wide ? undefined : label} title={wide ? undefined : label}>
      {wide && (copied ? 'Copied' : label)}
      {!wide && copied && 'Copied'}
    </Button>
  );
}
