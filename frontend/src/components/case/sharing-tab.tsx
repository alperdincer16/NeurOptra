'use client';
import { Users } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { refreshCaseLists } from '@/components/cases/case-parts';
import { Badge, Banner, Button, confirm, EmptyState, SelectField, TextField, toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Case, Share } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { formatDate } from '@/lib/format';
import { initials } from '@/lib/labels';
import { queries } from '@/lib/queries';
import { dropResources, setResource, useResource } from '@/lib/resource';
import { isEmail, useSubmit } from '@/lib/use-submit';
import { Block, Loaded, PhiReminder, type CaseTabProps } from './parts';

const permissions = [
  { value: 'view', label: 'Can view', description: 'Opens the case and the workstation, comments, exports' },
  { value: 'edit', label: 'Can edit', description: 'Also changes imaging, structures, models and plans' },
];
type Expiry = '7' | '30' | '90' | 'never' | 'date';
const expiries: { value: Expiry; label: string }[] = [
  { value: '7', label: 'In 7 days' },
  { value: '30', label: 'In 30 days' },
  { value: '90', label: 'In 90 days' },
  { value: 'never', label: 'Never' },
  { value: 'date', label: 'On a date' },
];

/** The end of the chosen day where the user is, so that "until 5 May" includes 5 May. */
const endOfDay = (date: string): string => new Date(`${date}T23:59:59`).toISOString();
const inDays = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString();
const localDate = (iso: string): string => {
  const date = new Date(iso);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
};

export function SharingTab({ item, isOwner }: CaseTabProps) {
  const shares = useResource(queries.shares(item.id));
  return (
    <div className="max-w-4xl">
      {isOwner && <Invite item={item} />}
      <Block title="People with access">
        <Loaded resource={shares} what="list of people">
          {(list) => (
            <ul className="border-t border-line">
              <li className="flex items-center gap-3 border-b border-line py-2.5">
                <Avatar name={item.owner.full_name} />
                <p className="min-w-0 flex-1 truncate font-medium">{item.owner.full_name}{isOwner && <span className="font-normal text-dim"> (you)</span>}</p>
                <Badge tone="accent">Owner</Badge>
              </li>
              {list.map((share) => <Row key={share.id} share={share} item={item} isOwner={isOwner} />)}
              {!list.length && isOwner && (
                <li><EmptyState icon={<Users size={22} aria-hidden />} title="Only you can open this case">Share it with a colleague to plan together or to get a second opinion.</EmptyState></li>
              )}
            </ul>
          )}
        </Loaded>
        {!isOwner && <p className="mt-3 text-[13px] text-dim">Only the owner can share this case or change permissions.</p>}
      </Block>
    </div>
  );
}

const Avatar = ({ name }: { name: string }) => <span aria-hidden className="flex size-8 shrink-0 items-center justify-center rounded-md bg-raised text-xs font-semibold text-dim">{initials(name)}</span>;

function Invite({ item }: Pick<CaseTabProps, 'item'>) {
  const [email, setEmail] = useState('');
  const [permission, setPermission] = useState<'view' | 'edit'>('view');
  const [expiry, setExpiry] = useState<Expiry>('30');
  const [date, setDate] = useState('');
  const { pending, message, fieldError, submit } = useSubmit();
  const share = () => submit(
    async () => {
      const expires_at = expiry === 'never' ? null : expiry === 'date' ? endOfDay(date) : inDays(Number(expiry));
      const created = await api.collaboration.share(item.id, { email: email.trim(), permission, expires_at });
      setResource<Share[]>(queries.shares(item.id).key, (list) => [...list.filter((entry) => entry.id !== created.id), created]);
      setEmail('');
      // The institution may allow less time than was asked for, so say what the server made of it.
      const until = created.expires_at ? ` until ${formatDate(created.expires_at)}` : '';
      toast.success('Case shared', { description: `${created.user.full_name} can ${created.permission} it${until}. ${created.notified ? 'An email tells them.' : 'No email was sent, so tell them yourself.'}` });
    },
    { email: !isEmail(email) && 'Enter the email address of a NeurOptra user.', expires_at: expiry === 'date' && !date && 'Choose a date.' },
  );
  return (
    <Block title="Share this case" description="The person needs a NeurOptra account with this address. They see the case in their list at once. An email tells them about a new case, without its name or any other detail.">
      <div className="space-y-3">
        <PhiReminder item={item} action="share it" />
        {message && <Banner tone="danger">{message}</Banner>}
        <form noValidate className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1.6fr)_10rem_10rem_auto]" onSubmit={(event) => { event.preventDefault(); void share(); }}>
          <TextField label="Email" type="email" autoComplete="off" value={email} onChange={(event) => setEmail(event.target.value)} error={fieldError('email')} />
          <SelectField label="Permission" value={permission} onChange={(value) => setPermission(value as typeof permission)} options={permissions} />
          <div>
            <SelectField label="Access ends" value={expiry} onChange={(value) => setExpiry(value as Expiry)} options={expiries} error={expiry === 'date' ? undefined : fieldError('expires_at')} />
            {expiry === 'date' && <TextField className="mt-2" type="date" aria-label="Last day of access" value={date} onChange={(event) => setDate(event.target.value)} error={fieldError('expires_at')} />}
          </div>
          <Button type="submit" variant="primary" className="sm:mt-[1.45rem]" loading={pending}>Share case</Button>
        </form>
      </div>
    </Block>
  );
}

function Row({ share, item, isOwner }: { share: Share; item: Case; isOwner: boolean }) {
  const key = queries.shares(item.id).key;
  const router = useRouter();
  const mine = useAuth((s) => s.auth?.user?.id) === share.user.id;
  /** The date being edited, null when the plain text is shown */
  const [ending, setEnding] = useState<string | null>(null);
  // Compared once per rendering of the list; it is refreshed whenever the tab gets the focus.
  const [now] = useState(() => Date.now());
  const expired = share.expires_at !== null && Date.parse(share.expires_at) < now;
  const update = async (change: { permission?: 'view' | 'edit'; expires_at?: string | null }) => {
    try {
      const saved = await api.collaboration.updateShare(share.id, change);
      setResource<Share[]>(key, (list) => list.map((entry) => (entry.id === saved.id ? saved : entry)));
      // The rules of the institution can move the end when anything about the access changes.
      const end = saved.expires_at ? `, until ${formatDate(saved.expires_at)}` : ', without an end date';
      toast.success('Access changed', { description: `${share.user.full_name}${saved.expires_at === share.expires_at ? '' : end}` });
      setEnding(null);
    } catch (cause) {
      toast.error('The access was not changed', cause);
    }
  };
  const revoke = async () => {
    if (!(await confirm({ title: 'Remove access?', body: `${share.user.full_name} can no longer open this case. Copies they exported are not affected.`, confirmLabel: 'Remove access', danger: true }))) return;
    try {
      await api.collaboration.revokeShare(share.id);
      setResource<Share[]>(key, (list) => list.filter((entry) => entry.id !== share.id));
      toast.success('Access removed', { description: share.user.full_name });
    } catch (cause) {
      toast.error('The access was not removed', cause);
    }
  };
  const leave = async () => {
    if (!(await confirm({ title: 'Leave this case?', body: `It disappears from your list. Only ${item.owner.full_name} can share it with you again.`, confirmLabel: 'Leave case', danger: true }))) return;
    try {
      await api.collaboration.revokeShare(share.id);
      router.replace('/cases');
      dropResources(`/cases/${item.id}`);
      refreshCaseLists();
      toast.success('You left the case', { description: item.name });
    } catch (cause) {
      toast.error('Your access was not ended', cause);
    }
  };
  const until = share.expires_at ? `${expired ? 'Ended' : 'Until'} ${formatDate(share.expires_at)}` : 'No end date';
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line py-2.5">
      <Avatar name={share.user.full_name} />
      <div className="min-w-40 flex-1">
        <p className="truncate font-medium">{share.user.full_name}{mine && <span className="font-normal text-dim"> (you)</span>}</p>
        <p className="truncate text-[13px] text-dim">{share.user.email}</p>
        {share.blocked && <p className="text-[13px] text-danger">Cannot open the case: {isOwner ? 'your' : 'the owner’s'} institution does not allow sharing outside of it.</p>}
      </div>
      {isOwner ? (
        <div className="flex flex-wrap items-center gap-2">
          {ending !== null ? (
            <form className="flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); if (ending) void update({ expires_at: endOfDay(ending) }); }}>
              <TextField small type="date" autoFocus aria-label={`Last day of access for ${share.user.full_name}`} value={ending} className="w-36" onChange={(event) => setEnding(event.target.value)} />
              <Button size="sm" type="submit" variant="primary" disabled={!ending}>Save date</Button>
              {share.expires_at && <Button size="sm" onClick={() => void update({ expires_at: null })}>No end date</Button>}
              <Button size="sm" variant="ghost" onClick={() => setEnding(null)}>Cancel</Button>
            </form>
          ) : (
            <button type="button" className={`text-[13px] hover:underline ${expired ? 'text-danger' : 'text-dim'}`} title="Change the end date" onClick={() => setEnding(share.expires_at ? localDate(share.expires_at) : '')}>{until}</button>
          )}
          <SelectField small ariaLabel={`Permission of ${share.user.full_name}`} className="w-28" value={share.permission} onChange={(value) => void update({ permission: value as 'view' | 'edit' })} options={permissions} />
          <Button size="sm" variant="ghost" onClick={() => void revoke()}>Remove</Button>
        </div>
      ) : (
        <div className="flex items-center gap-3">
          <span className="text-[13px] text-dim">{share.permission === 'edit' ? 'Can edit' : 'Can view'}, {until[0].toLowerCase() + until.slice(1)}</span>
          {mine && <Button size="sm" onClick={() => void leave()}>Leave case</Button>}
        </div>
      )}
    </li>
  );
}
