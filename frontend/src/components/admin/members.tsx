'use client';
import { MoreVertical } from 'lucide-react';
import { useState } from 'react';
import { Loaded } from '@/components/case/parts';
import { DevelopmentMail } from '@/components/auth/development-mail';
import { DialogActions } from '@/components/shell/dialog-actions';
import { ScrollBox } from '@/components/shell/scroll-box';
import { SettingsBlock } from '@/components/shell/section-page';
import { Badge, Banner, Button, confirm, Dialog, IconButton, Menu, SelectField, TextField, toast } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Institution, Invitation, Member, Role, SystemCapabilities } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { formatDate, formatRelative, plural } from '@/lib/format';
import { roleInfo, roleOptions } from '@/lib/labels';
import { queries } from '@/lib/queries';
import { loadResource, peekResource, refreshResources, setResource, useResource } from '@/lib/resource';
import { isEmail, useSubmit } from '@/lib/use-submit';

const membersKey = queries.members().key;
const invitationsKey = queries.invitations().key;

/** Whether this installation can send emails; undefined until the server has said so. */
const sendsEmail = (system: SystemCapabilities | undefined): boolean | undefined => system?.features.email?.available;

export function Members() {
  const members = useResource(queries.members());
  const mail = sendsEmail(useResource(queries.capabilitiesOfSystem()).data);
  const [transfer, setTransfer] = useState<Member | null>(null);
  return (
    <>
      <SettingsBlock title="Members" description="Administrators manage accounts and policy. They open the cases of others only when a case is shared with them, or transferred to them after its owner left. A transfer is recorded in the audit log.">
        <Loaded resource={members} what="members">
          {(list) => (
            <ScrollBox label="Members" className="border-b-0">
              <table className="w-full min-w-[43rem] text-[13px]">
                <thead className="border-b border-line text-left text-faint">
                  <tr>
                    <th scope="col" className="py-2 pr-4 font-medium">Person</th>
                    <th scope="col" className="w-40 py-2 pr-4 font-medium">Role</th>
                    <th scope="col" className="py-2 pr-4 font-medium">Second factor</th>
                    <th scope="col" className="py-2 pr-4 text-right font-medium">Cases</th>
                    <th scope="col" className="py-2 pr-4 font-medium">Last sign-in</th>
                    <th scope="col" className="w-10"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>{list.map((member) => <MemberRow key={member.id} member={member} onTransfer={() => setTransfer(member)} />)}</tbody>
              </table>
            </ScrollBox>
          )}
        </Loaded>
      </SettingsBlock>
      <Invitations />
      <Dialog open={transfer !== null} onOpenChange={(open) => !open && setTransfer(null)} title="Transfer cases" description={transfer ? `${transfer.case_count === 1 ? `The case of ${transfer.full_name} gets` : `All ${plural(transfer.case_count, 'case')} of ${transfer.full_name} get`} a new owner. Shares stay as they are.${mail === undefined ? '' : mail ? ` ${transfer.full_name} is told by email.` : ` No mail server is set up here, so tell ${transfer.full_name} yourself.`}` : undefined}>
        {transfer && <TransferForm member={transfer} members={members.data ?? []} onDone={() => setTransfer(null)} />}
      </Dialog>
    </>
  );
}

function MemberRow({ member, onTransfer }: { member: Member; onTransfer: () => void }) {
  const me = useAuth((s) => s.auth?.user?.id) === member.id;
  const [saving, setSaving] = useState(false);
  const run = async (request: () => Promise<Member>, done: string, refused: string) => {
    setSaving(true);
    try {
      const saved = await request();
      setResource<Member[]>(membersKey, (list) => list.map((entry) => (entry.id === saved.id ? saved : entry)));
      toast.success(done, { description: member.full_name });
      if (me) await useAuth.getState().refresh();
    } catch (cause) {
      toast.error(refused, cause);
      // Somebody else may have changed the member meanwhile, for example removed the second factor.
      if (cause instanceof ApiError && cause.status === 409) void loadResource(queries.members(), true);
    } finally {
      setSaving(false);
    }
  };
  const update = (change: { role?: Role; disabled?: boolean }, done: string) => run(() => api.institution.updateMember(member.id, change), done, 'The member was not changed');
  const changeRole = async (role: Role) => {
    if (role === member.role) return;
    if (role === 'admin' || member.role === 'admin') {
      const ok = await confirm({
        title: role === 'admin' ? 'Make this person an administrator?' : me ? 'Give up your administrator role?' : 'Remove the administrator role?',
        body: role === 'admin' ? `${member.full_name} will be able to manage members, policy and the audit log.` : me ? 'You will lose access to this page at once. Only another administrator can give the role back.' : `${member.full_name} will no longer be able to manage this institution.`,
        confirmLabel: 'Change role',
        danger: role !== 'admin',
      });
      if (!ok) return;
    }
    await update({ role }, `Role changed to ${roleInfo[role].label.toLowerCase()}`);
  };
  const disable = async () => {
    const ok = await confirm({
      title: 'Disable this account?',
      body: <>{member.full_name} is signed out everywhere and cannot sign in again. {member.case_count > 0 && `Their ${plural(member.case_count, 'case')} are kept; transfer them if somebody else should continue. `}You can enable the account at any time.</>,
      confirmLabel: 'Disable account',
      danger: true,
    });
    if (ok) await update({ disabled: true }, 'Account disabled');
  };
  const removeSecondFactor = async () => {
    const required = peekResource<Institution>(queries.institution().key)?.settings.require_mfa;
    const again = required === undefined ? '' : required ? 'Your institution requires a second factor, so they have to set up a new one then. ' : 'They can set up a new one in their settings. ';
    const effect = member.disabled
      ? `The recovery codes of ${member.full_name} stop working. The account stays disabled; once it is enabled again, the password alone is enough to sign in.`
      : `${member.full_name} is signed out everywhere, the recovery codes stop working, and the password alone is enough to sign in again.`;
    const mail = sendsEmail(peekResource<SystemCapabilities>(queries.capabilitiesOfSystem().key));
    const told = mail === undefined ? '' : mail ? 'An email tells them about it. ' : 'No mail server is set up here, so tell them yourself. ';
    const ok = await confirm({
      title: 'Remove the second factor of this member?',
      body: `${effect} ${again}${told}This is for somebody who lost both the phone and the recovery codes. Make sure first that the request really comes from them.`,
      confirmLabel: 'Remove second factor',
      danger: true,
    });
    if (ok) await run(() => api.institution.resetSecondFactor(member.id), 'Second factor removed', 'The second factor was not removed');
  };
  return (
    <tr className="border-b border-line last:border-b-0">
      <td className="max-w-0 py-2 pr-4 [width:36%]">
        <p className="truncate font-medium">{member.full_name}{me && <span className="font-normal text-dim"> (you)</span>}{member.disabled && <Badge tone="danger" className="ml-2">Disabled</Badge>}</p>
        <p className="truncate text-dim">{member.email}</p>
        {!member.email_verified && <p className="text-xs text-warn">Address not confirmed</p>}
      </td>
      <td className="py-2 pr-4"><SelectField small ariaLabel={`Role of ${member.full_name}`} value={member.role} disabled={saving} onChange={(value) => void changeRole(value as Role)} options={roleOptions} /></td>
      <td className="py-2 pr-4">{member.mfa_enabled ? <Badge tone="ok">On</Badge> : <Badge>Off</Badge>}</td>
      <td className="num py-2 pr-4 text-right text-xs">{member.case_count}</td>
      <td className="whitespace-nowrap py-2 pr-4 text-dim">{member.last_login_at ? formatRelative(member.last_login_at) : 'Never'}</td>
      <td className="py-2 text-right">
        <Menu
          align="end"
          trigger={<IconButton label={`Actions for ${member.full_name}`}><MoreVertical size={16} aria-hidden /></IconButton>}
          items={[
            {
              label: 'Transfer cases',
              // The server refuses it for a colleague who still works with the cases.
              disabled: !member.case_count || !member.disabled,
              description: !member.case_count || member.disabled ? undefined : me ? 'Another administrator can do this after disabling your account.' : 'Disable the account first.',
              onSelect: onTransfer,
            },
            ...(member.mfa_enabled && !me ? [{ label: 'Remove second factor', onSelect: () => void removeSecondFactor() }] : []),
            { kind: 'separator' },
            member.disabled
              ? { label: 'Enable account', onSelect: () => void update({ disabled: false }, 'Account enabled') }
              : { label: 'Disable account', danger: true, disabled: me, onSelect: () => void disable() },
          ]}
        />
      </td>
    </tr>
  );
}

function TransferForm({ member, members, onDone }: { member: Member; members: Member[]; onDone: () => void }) {
  const [to, setTo] = useState<string | null>(null);
  const { pending, message, fieldError, submit } = useSubmit();
  // A viewer could own the cases but not change anything in them.
  const candidates = members.filter((entry) => entry.id !== member.id && !entry.disabled && entry.role !== 'viewer');
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit(async () => {
          const { transferred } = await api.institution.transferCases(member.id, to ?? '');
          toast.success(`${plural(transferred, 'case')} transferred`, { description: `New owner: ${members.find((entry) => entry.id === to)?.full_name}` });
          void refreshResources('/institution', '/cases?');
          onDone();
        }, { to_user_id: !to && 'Choose the new owner.' });
      }}
    >
      {message && <Banner tone="danger">{message}</Banner>}
      {candidates.length ? (
        <SelectField label="New owner" value={to} onChange={setTo} placeholder="Choose a member" error={fieldError('to_user_id')} options={candidates.map((entry) => ({ value: entry.id, label: entry.full_name, description: `${entry.email}, ${roleInfo[entry.role].label.toLowerCase()}` }))} />
      ) : <p className="text-dim">No other active member can take over cases. Invite somebody first.</p>}
      <DialogActions>
        <Button onClick={onDone}>Cancel</Button>
        <Button type="submit" variant="primary" loading={pending} disabled={!candidates.length}>Transfer cases</Button>
      </DialogActions>
    </form>
  );
}

const hasExpired = (invitation: Invitation) => Date.parse(invitation.expires_at) <= Date.now();

function Invitations() {
  const invitations = useResource(queries.invitations());
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('surgeon');
  const { pending, message, fieldError, submit } = useSubmit();
  const invite = () => submit(async () => {
    const created = await api.institution.invite(email.trim(), role);
    setResource<Invitation[]>(invitationsKey, (list) => [created, ...list.filter((entry) => entry.id !== created.id && entry.email !== created.email)]);
    setEmail('');
    toast.success('Invitation sent', { description: created.email });
  }, { email: !isEmail(email) && 'Enter an email address.' });
  const withdraw = async (invitation: Invitation) => {
    try {
      await api.institution.revokeInvitation(invitation.id);
      setResource<Invitation[]>(invitationsKey, (list) => list.filter((entry) => entry.id !== invitation.id));
      toast.success(hasExpired(invitation) ? 'Invitation removed' : 'Invitation withdrawn', { description: invitation.email });
    } catch (cause) {
      toast.error('The invitation was not withdrawn', cause);
    }
  };
  return (
    <SettingsBlock title="Invitations" description="Only invited people can join. The link in the email works once and is tied to the address.">
      {message && <Banner tone="danger" className="mb-3">{message}</Banner>}
      <form noValidate className="grid grid-cols-1 max-w-3xl items-start gap-3 sm:grid-cols-[minmax(0,1fr)_12rem_auto]" onSubmit={(event) => { event.preventDefault(); void invite(); }}>
        <TextField label="Email" type="email" autoComplete="off" value={email} onChange={(event) => setEmail(event.target.value)} error={fieldError('email')} />
        <SelectField label="Role" value={role} onChange={(value) => setRole(value as Role)} options={roleOptions} />
        <Button type="submit" variant="primary" className="sm:mt-[1.45rem]" loading={pending}>Send invitation</Button>
      </form>
      <div className="mt-5 max-w-3xl">
        <Loaded resource={invitations} what="invitations">
          {(list) => list.length ? (
            <ul className="border-t border-line">
              {list.map((invitation) => (
                <li key={invitation.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-line py-2.5">
                  <div className="min-w-0">
                    <p className="truncate font-medium">{invitation.email}</p>
                    <p className="text-[13px] text-dim">
                      {roleInfo[invitation.role].label}, sent {formatRelative(invitation.created_at)}, {hasExpired(invitation) ? <span className="text-warn">expired on {formatDate(invitation.expires_at)}. Send a new one.</span> : `valid until ${formatDate(invitation.expires_at)}`}
                    </p>
                  </div>
                  <Button size="sm" onClick={() => void withdraw(invitation)}>{hasExpired(invitation) ? 'Remove' : 'Withdraw'}</Button>
                </li>
              ))}
            </ul>
          ) : <p className="text-[13px] text-dim">No invitation is waiting for an answer.</p>}
        </Loaded>
        <DevelopmentMail />
      </div>
    </SettingsBlock>
  );
}
