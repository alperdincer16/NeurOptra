'use client';
import { MonitorSmartphone } from 'lucide-react';
import { useState } from 'react';
import { CodeField, MfaEnrollment, RecoveryCodes, type MfaSetup } from '@/components/auth/mfa';
import { PASSWORD_HINT, PasswordField } from '@/components/auth/password-field';
import { Loaded } from '@/components/case/parts';
import { DialogActions } from '@/components/shell/dialog-actions';
import { SettingsBlock } from '@/components/shell/section-page';
import { Badge, Banner, Button, confirm, Dialog, TextField, toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { SessionInfo, User } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { formatDateTime, formatRelative } from '@/lib/format';
import { queries } from '@/lib/queries';
import { setResource, useResource } from '@/lib/resource';
import { passwordProblem, useSubmit } from '@/lib/use-submit';

export function SecuritySettings({ user }: { user: User }) {
  return (
    <>
      <SettingsBlock title="Password" description="Changing it signs you out on all other devices."><ChangePassword user={user} /></SettingsBlock>
      <SettingsBlock title="Second factor" description="Besides the password, signing in then needs a code from an app on your phone. A stolen password alone is no longer enough."><SecondFactor user={user} /></SettingsBlock>
      <SettingsBlock title="Where you are signed in" description="End every session that you do not recognize, then change your password."><Sessions /></SettingsBlock>
    </>
  );
}

function ChangePassword({ user }: { user: User }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const { pending, message, fieldError, submit } = useSubmit();
  const change = () => submit(async () => {
    const result = await api.account.changePassword(current, next);
    setCurrent('');
    setNext('');
    toast.success('Password changed', { description: result.message });
    // The server may have renewed this session, and the token for changes with it.
    await useAuth.getState().refresh();
    void api.account.sessions().then((list) => setResource<SessionInfo[]>(queries.sessions().key, () => list)).catch(() => undefined);
  }, { current_password: !current && 'Enter your current password.', new_password: passwordProblem(next, user.email) });
  return (
    <form noValidate className="grid max-w-md gap-4" onSubmit={(event) => { event.preventDefault(); void change(); }}>
      {message && <Banner tone="danger">{message}</Banner>}
      {/* Lets password managers update the right entry */}
      <input type="email" autoComplete="username" value={user.email} readOnly hidden />
      <PasswordField label="Current password" autoComplete="current-password" value={current} onChange={(event) => setCurrent(event.target.value)} error={fieldError('current_password')} />
      <PasswordField label="New password" autoComplete="new-password" hint={PASSWORD_HINT} value={next} onChange={(event) => setNext(event.target.value)} error={fieldError('new_password')} />
      <div><Button type="submit" variant="primary" loading={pending}>Change password</Button></div>
    </form>
  );
}

function SecondFactor({ user }: { user: User }) {
  const [dialog, setDialog] = useState<'enroll' | 'disable' | 'codes' | null>(null);
  const [setup, setSetup] = useState<MfaSetup | null>(null);
  const [locked, setLocked] = useState(false);
  const start = useSubmit();
  const enroll = () => start.submit(async () => {
    setSetup(await api.account.mfaSetup());
    setDialog('enroll');
  });
  const close = () => {
    setDialog(null);
    setLocked(false);
  };
  return (
    <div>
      {user.mfa_enabled ? (
        <>
          <p className="flex items-center gap-2"><Badge tone="ok">On</Badge> Signing in needs your authenticator app or a recovery code.</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <Button onClick={() => setDialog('codes')}>New recovery codes</Button>
            <Button onClick={() => setDialog('disable')}>Turn off</Button>
          </div>
        </>
      ) : (
        <>
          <p className="flex items-center gap-2"><Badge tone="warn">Off</Badge> Your account is protected by the password alone.</p>
          <Button variant="primary" className="mt-3" loading={start.pending} onClick={() => void enroll()}>Set up second factor</Button>
          {start.message && <Banner tone="danger" className="mt-3">{start.message}</Banner>}
        </>
      )}
      <Dialog open={dialog === 'enroll'} onOpenChange={(open) => !open && close()} title="Set up second factor" preventClose={locked}>
        <Enroll setup={setup} onLock={setLocked} onClose={close} />
      </Dialog>
      <Dialog open={dialog === 'disable'} onOpenChange={(open) => !open && close()} title="Turn off the second factor?" size="sm"><Disable onClose={close} /></Dialog>
      <Dialog open={dialog === 'codes'} onOpenChange={(open) => !open && close()} title="New recovery codes" size="sm" preventClose={locked}><NewCodes onLock={setLocked} onClose={close} /></Dialog>
    </div>
  );
}

function Enroll({ setup, onClose, onLock }: { setup: MfaSetup | null; onClose: () => void; onLock: (locked: boolean) => void }) {
  return (
    <MfaEnrollment
      dialog
      initial={setup}
      onCancel={onClose}
      onConfirmed={() => onLock(true)}
      onDone={(auth) => {
        onClose();
        useAuth.getState().apply(auth);
        toast.success('Second factor is on');
      }}
    />
  );
}

function Disable({ onClose }: { onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const { pending, message, fieldError, submit } = useSubmit();
  return (
    <form
      noValidate
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(async () => {
          const result = await api.account.mfaDisable(password, code.trim());
          onClose();
          toast.success('Second factor is off', { description: result.message });
          await useAuth.getState().refresh();
        }, { password: !password && 'Enter your password.', code: !code.trim() && 'Enter a code.' });
      }}
    >
      {message && <Banner tone="danger">{message}</Banner>}
      <PasswordField label="Password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} error={fieldError('password')} />
      <TextField label="Code from the app, or a recovery code" autoComplete="one-time-code" className="[&_input]:num" value={code} onChange={(event) => setCode(event.target.value)} error={fieldError('code')} />
      <DialogActions><Button onClick={onClose}>Keep it on</Button><Button type="submit" variant="danger" loading={pending}>Turn off</Button></DialogActions>
    </form>
  );
}

function NewCodes({ onClose, onLock }: { onClose: () => void; onLock: (locked: boolean) => void }) {
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const { pending, message, fieldError, submit } = useSubmit();
  if (codes) return <RecoveryCodes dialog codes={codes} onSaved={onClose} action="Done" />;
  const create = (value: string) => void submit(async () => {
    const result = await api.account.mfaRecoveryCodes(value);
    setCodes(result.recovery_codes);
    onLock(true);
  }, { code: value.length !== 6 && 'Enter the six digits that the app shows now.' });
  return (
    <form noValidate className="space-y-4" onSubmit={(event) => { event.preventDefault(); create(code); }}>
      <p className="text-dim">The codes you have now stop working as soon as the new ones are created.</p>
      <CodeField autoFocus value={code} onChange={setCode} error={fieldError('code') ?? message ?? undefined} />
      <DialogActions><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" loading={pending}>Create new codes</Button></DialogActions>
    </form>
  );
}

function describeDevice(agent: string | null): string {
  if (!agent) return 'Unknown device';
  const browser = /Edg\//.test(agent) ? 'Edge' : /OPR\//.test(agent) ? 'Opera' : /Firefox\//.test(agent) ? 'Firefox' : /Chrome\//.test(agent) ? 'Chrome' : /Safari\//.test(agent) ? 'Safari' : 'Unknown browser';
  const system = /iPhone|iPad/.test(agent) ? 'iOS' : /Android/.test(agent) ? 'Android' : /Windows/.test(agent) ? 'Windows' : /Mac OS X/.test(agent) ? 'macOS' : /CrOS/.test(agent) ? 'ChromeOS' : /Linux/.test(agent) ? 'Linux' : null;
  return system ? `${browser} on ${system}` : browser;
}

function Sessions() {
  const sessions = useResource(queries.sessions());
  const key = queries.sessions().key;
  const end = async (session: SessionInfo) => {
    try {
      await api.account.revokeSession(session.id);
      setResource<SessionInfo[]>(key, (list) => list.filter((entry) => entry.id !== session.id));
      toast.success('Session ended', { description: describeDevice(session.user_agent) });
    } catch (cause) {
      toast.error('The session was not ended', cause);
    }
  };
  const endOthers = async () => {
    if (!(await confirm({ title: 'Sign out everywhere else?', body: 'All other browsers and devices have to sign in again. Work that is not saved there is lost.', confirmLabel: 'Sign out others' }))) return;
    try {
      await api.account.revokeOtherSessions();
      setResource<SessionInfo[]>(key, (list) => list.filter((entry) => entry.current));
      toast.success('Signed out everywhere else');
    } catch (cause) {
      toast.error('The other sessions were not ended', cause);
    }
  };
  return (
    <Loaded resource={sessions} what="sessions">
      {(list) => (
        <>
          <ul className="border-t border-line">
            {[...list].sort((a, b) => Number(b.current) - Number(a.current)).map((session) => (
              <li key={session.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line py-2.5">
                <MonitorSmartphone size={18} aria-hidden className="shrink-0 text-faint" />
                <div className="min-w-0 flex-1">
                  <p className="font-medium">{describeDevice(session.user_agent)}{session.current && <Badge tone="accent" className="ml-2">This session</Badge>}</p>
                  <p className="text-[13px] text-dim">{session.ip && <><span className="num text-xs">{session.ip}</span>, </>}signed in {formatDateTime(session.created_at)}, active {formatRelative(session.last_seen)}</p>
                </div>
                {!session.current && <Button size="sm" onClick={() => void end(session)}>End session</Button>}
              </li>
            ))}
          </ul>
          {list.some((session) => !session.current) && <Button className="mt-4" onClick={() => void endOthers()}>Sign out everywhere else</Button>}
        </>
      )}
    </Loaded>
  );
}
