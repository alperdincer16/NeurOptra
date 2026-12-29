'use client';
import { useState } from 'react';
import { Fact } from '@/components/case/parts';
import { SettingsBlock } from '@/components/shell/section-page';
import { Banner, Button, TextField, toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { User } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { formatDate } from '@/lib/format';
import { roleInfo } from '@/lib/labels';
import { useSubmit } from '@/lib/use-submit';

export function ProfileSettings({ user }: { user: User }) {
  const [name, setName] = useState(user.full_name);
  const [title, setTitle] = useState(user.title ?? '');
  const [specialty, setSpecialty] = useState(user.specialty ?? '');
  const [affiliation, setAffiliation] = useState(user.affiliation ?? '');
  const { pending, message, fieldError, submit } = useSubmit();
  const changed = name.trim() !== user.full_name || title.trim() !== (user.title ?? '') || specialty.trim() !== (user.specialty ?? '') || affiliation.trim() !== (user.affiliation ?? '');
  const save = () => submit(async () => {
    const saved = await api.account.update({ full_name: name.trim(), title: title.trim() || null, specialty: specialty.trim() || null, affiliation: affiliation.trim() || null });
    const { auth, apply } = useAuth.getState();
    if (auth) apply({ ...auth, user: saved });
    setName(saved.full_name);
    setTitle(saved.title ?? '');
    setSpecialty(saved.specialty ?? '');
    setAffiliation(saved.affiliation ?? '');
    toast.success('Profile saved');
  }, { full_name: !name.trim() && 'Enter your name.' });

  return (
    <>
      <SettingsBlock title="Profile" description="Your name appears next to your plans, comments and reviews, and in reports.">
        <form noValidate className="grid grid-cols-1 max-w-xl gap-4 sm:grid-cols-2" onSubmit={(event) => { event.preventDefault(); void save(); }}>
          {message && <Banner tone="danger" className="sm:col-span-2">{message}</Banner>}
          <TextField className="sm:col-span-2" label="Full name" autoComplete="name" maxLength={200} value={name} onChange={(event) => setName(event.target.value)} error={fieldError('full_name')} />
          <TextField label="Title" required={false} maxLength={100} placeholder="MD, PhD" value={title} onChange={(event) => setTitle(event.target.value)} error={fieldError('title')} />
          <TextField label="Specialty" required={false} maxLength={100} placeholder="Neurosurgery" value={specialty} onChange={(event) => setSpecialty(event.target.value)} error={fieldError('specialty')} />
          <TextField className="sm:col-span-2" label="Affiliation" required={false} maxLength={200} placeholder="Department and hospital" hint="Where you work, in your own words. It gives nobody access to anything." value={affiliation} onChange={(event) => setAffiliation(event.target.value)} error={fieldError('affiliation')} />
          <div className="sm:col-span-2"><Button type="submit" variant="primary" loading={pending} disabled={!changed}>Save profile</Button></div>
        </form>
      </SettingsBlock>
      <SettingsBlock title="Account">
        <dl className="grid grid-cols-1 max-w-xl gap-x-8 gap-y-3 sm:grid-cols-2">
          <Fact label="Email">{user.email}</Fact>
          <Fact label="Role">{roleInfo[user.role].label}. {roleInfo[user.role].description}</Fact>
          <Fact label="Institution">{user.institution?.name ?? 'None, individual account'}</Fact>
          <Fact label="Member since">{formatDate(user.created_at)}</Fact>
        </dl>
        <p className="mt-4 max-w-xl text-[13px] text-dim">
          {user.institution ? 'An administrator of your institution can change your role.' : 'To join an institution, ask its administrator for an invitation to this email address. Your cases move with you.'}
        </p>
      </SettingsBlock>
    </>
  );
}
