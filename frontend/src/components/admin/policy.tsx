'use client';
import Link from 'next/link';
import { useState } from 'react';
import { Loaded } from '@/components/case/parts';
import { SettingsBlock } from '@/components/shell/section-page';
import { Banner, Button, confirm, NumberField, Switch, toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Institution, InstitutionSettings } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { plural } from '@/lib/format';
import { queries } from '@/lib/queries';
import { setResource, useResource } from '@/lib/resource';
import { useSubmit } from '@/lib/use-submit';

export function Policy() {
  const institution = useResource(queries.institution());
  return <Loaded resource={institution} what="policy">{(data) => <PolicyForm settings={data.settings} />}</Loaded>;
}

function PolicyForm({ settings }: { settings: InstitutionSettings }) {
  /** Only what was changed here, so that a refresh in the background never touches it */
  const [changes, setChanges] = useState<Partial<InstitutionSettings>>({});
  const { pending, message, submit, reset } = useSubmit();
  const value: InstitutionSettings = { ...settings, ...changes };
  const set = (change: Partial<InstitutionSettings>) => setChanges((current) => {
    const next = { ...current, ...change };
    return Object.fromEntries(Object.entries(next).filter(([key, entry]) => entry !== settings[key as keyof InstitutionSettings]));
  });
  const dirty = Object.keys(changes).length > 0;
  /** The server refuses the rule to an administrator who has none. */
  const lacksFactor = useAuth((s) => s.auth?.user?.mfa_enabled === false) && !settings.require_mfa;

  const save = async () => {
    if (changes.archived_retention_days && !(await confirm({
      title: 'Delete archived cases automatically?',
      danger: true,
      confirmLabel: 'Turn on retention',
      body: `Cases that have been archived for ${plural(changes.archived_retention_days, 'day')} are destroyed for good, including cases that were archived before today. There is no way to get them back.`,
    }))) return;
    await submit(async () => {
      const saved = await api.institution.saveSettings(value);
      setResource<Institution>(queries.institution().key, () => saved);
      setChanges({});
      toast.success('Policy saved');
      await useAuth.getState().refresh(); // the idle timeout applies to this session as well
    });
  };

  return (
    <>
      <div>
        <SettingsBlock title="Signing in">
          <div className="max-w-2xl space-y-5">
            <Switch checked={value.require_mfa} onChange={(require_mfa) => set({ require_mfa })} label="Require a second factor" disabled={lacksFactor} description={lacksFactor
              ? <>Set up your own first, under <Link href="/settings?section=security" className="text-accent hover:underline">Settings, Security</Link>. Then you can require one from every member.</>
              : 'Members without one have to set it up before they can go on, also in sessions that are open now.'} />
            <div className="grid grid-cols-[minmax(0,1fr)_7rem] items-start gap-4">
              <div>
                <p className="text-sm font-medium">Sign out after inactivity</p>
                <p className="text-[13px] text-dim">Between 5 and 240 minutes. A warning appears two minutes before.</p>
              </div>
              <NumberField small={false} ariaLabel="Minutes of inactivity" value={value.idle_timeout_minutes} min={5} max={240} step={5} decimals={0} unit="min" onChange={(idle_timeout_minutes) => set({ idle_timeout_minutes: Math.round(idle_timeout_minutes) })} />
            </div>
          </div>
        </SettingsBlock>
        <SettingsBlock title="Sharing">
          <div className="max-w-2xl space-y-5">
            <Switch checked={value.allow_external_sharing} onChange={(allow_external_sharing) => set({ allow_external_sharing })} label="Allow sharing outside the institution" description="Members can then share cases with any NeurOptra user of this installation. Turning it off blocks existing external access at once; turning it on again restores the shares that have not expired." />
            <OptionalDays label="Limit how long shares last" description="New shares, and shares that somebody changes, cannot last longer than this." unitHint="Days a share can last" value={value.max_share_days} fallback={90} max={3650} onChange={(max_share_days) => set({ max_share_days })} />
          </div>
        </SettingsBlock>
        <SettingsBlock title="Patient data">
          <div className="max-w-2xl space-y-5">
            <Switch checked={value.force_deidentification} onChange={(force_deidentification) => set({ force_deidentification })} label="Always remove identifying header fields" description="Members can then no longer turn de-identification off when they upload. Files that are already stored are not changed." />
            <OptionalDays label="Delete archived cases automatically" description="Cases are destroyed when they have been archived for this long." unitHint="Days until an archived case is deleted" value={value.archived_retention_days} fallback={365} max={36500} onChange={(archived_retention_days) => set({ archived_retention_days })} />
          </div>
        </SettingsBlock>
      </div>
      <div className="sticky bottom-0 -mx-1 flex flex-wrap items-center gap-2 border-t border-line bg-bg px-1 py-3">
        <Button variant="primary" disabled={!dirty} loading={pending} onClick={() => void save()}>Save policy</Button>
        <Button disabled={!dirty || pending} onClick={() => { setChanges({}); reset(); }}>Discard changes</Button>
        <span className="text-[13px] text-dim" aria-live="polite">{dirty ? 'You have changes that are not saved.' : ''}</span>
        {message && <Banner tone="danger" className="w-full">{message}</Banner>}
      </div>
    </>
  );
}

function OptionalDays({ label, description, unitHint, value, fallback, max, onChange }: { label: string; description: string; unitHint: string; value: number | null; fallback: number; max: number; onChange: (days: number | null) => void }) {
  return (
    <div>
      <Switch checked={value !== null} onChange={(on) => onChange(on ? fallback : null)} label={label} description={description} />
      {value !== null && <NumberField className="mt-2 w-32" small={false} ariaLabel={unitHint} value={value} min={1} max={max} decimals={0} unit="days" onChange={(days) => onChange(Math.round(days))} />}
    </div>
  );
}
