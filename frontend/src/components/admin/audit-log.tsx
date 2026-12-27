'use client';
import { Download, ShieldCheck } from 'lucide-react';
import { useState } from 'react';
import { merge } from '@/components/case/activity-tab';
import { Loaded } from '@/components/case/parts';
import { AuditTable } from '@/components/shell/audit-table';
import { SettingsBlock } from '@/components/shell/section-page';
import { Banner, Button, EmptyState, SelectField, TextField, toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { AuditEntry, Page } from '@/lib/api/types';
import { actionChoices } from '@/lib/audit';
import { formatCount } from '@/lib/format';
import { queries } from '@/lib/queries';
import { useResource, type Query } from '@/lib/resource';
import { useDownload } from '@/lib/use-download';

const PAGE = 100;
const actionOptions = [{ value: 'all', label: 'All actions' }, ...actionChoices];

/** Midnight after the given day where the user is: the server returns what came before it. */
const dayAfter = (date: string): string => {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year, month - 1, day + 1).toISOString();
};

export function AuditLog() {
  const [action, setAction] = useState('all');
  const [person, setPerson] = useState('all');
  const [until, setUntil] = useState('');
  const { data: members } = useResource(queries.members());
  const { busy, run } = useDownload();
  const filter = {
    action: action === 'all' ? undefined : action,
    user_id: person === 'all' ? undefined : person,
    before: until ? dayAfter(until) : undefined,
  };
  return (
    <>
      <SettingsBlock title="Integrity"><Integrity /></SettingsBlock>
      <SettingsBlock
        title="Audit log"
        description="Every sign-in, access, change, share, export and deletion in this institution. Cases appear by their internal number, without names or patient data."
        action={<Button icon={<Download size={15} aria-hidden />} loading={busy !== null} onClick={() => void run('csv', () => api.institution.auditCsv())}>Download all as CSV</Button>}
      >
        <div className="mb-4 flex flex-wrap items-end gap-3">
          <SelectField className="w-56" label="Action" value={action} onChange={setAction} options={actionOptions} />
          <SelectField className="w-56" label="Person" value={person} onChange={setPerson} options={[{ value: 'all', label: 'Everyone' }, ...(members ?? []).map((member) => ({ value: member.id, label: member.full_name }))]} />
          <TextField className="w-40" label="Up to and including" type="date" value={until} onChange={(event) => setUntil(event.target.value)} />
        </div>
        <Entries key={JSON.stringify(filter)} filter={filter} people={new Map((members ?? []).map((member) => [member.id, member.full_name]))} />
      </SettingsBlock>
    </>
  );
}

function Entries({ filter, people }: { filter: { action?: string; user_id?: string; before?: string }; people: Map<string, string> }) {
  const query: Query<Page<AuditEntry>> = { key: `/institution/audit?${JSON.stringify(filter)}`, load: () => api.institution.audit({ ...filter, limit: PAGE }) };
  const first = useResource(query);
  const [older, setOlder] = useState<AuditEntry[]>([]);
  const [end, setEnd] = useState(false);
  const [loading, setLoading] = useState(false);
  const entries = merge(first.data?.items ?? [], older);
  const more = async () => {
    setLoading(true);
    try {
      const page = await api.institution.audit({ ...filter, before: entries[entries.length - 1]?.created_at, limit: PAGE });
      setOlder(merge(older, page.items));
      if (page.items.length < PAGE) setEnd(true);
    } catch (cause) {
      toast.error('Older entries could not be loaded', cause);
    } finally {
      setLoading(false);
    }
  };
  return (
    <Loaded resource={first} what="audit log">
      {(page) => entries.length ? (
        <>
          <AuditTable entries={entries} people={people} institution />
          <div className="mt-4 flex flex-wrap items-center gap-3 text-[13px] text-dim">
            {!end && page.items.length === PAGE && <Button loading={loading} onClick={() => void more()}>Show older entries</Button>}
            <span>{formatCount(entries.length)} of {formatCount(page.total)} entries shown</span>
          </div>
        </>
      ) : <EmptyState title="No entries">Nothing matches these filters.</EmptyState>}
    </Loaded>
  );
}

function Integrity() {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.institution.verifyAudit>> | null>(null);
  const check = async () => {
    setChecking(true);
    try {
      setResult(await api.institution.verifyAudit());
    } catch (cause) {
      toast.error('The check could not be completed', cause);
    } finally {
      setChecking(false);
    }
  };
  return (
    <div className="max-w-3xl">
      <p className="text-dim">Each entry is sealed together with the one before it. The check recomputes the whole chain and finds entries that were changed, inserted or removed.</p>
      <Button className="mt-3" icon={<ShieldCheck size={16} aria-hidden />} loading={checking} onClick={() => void check()}>Check integrity</Button>
      {result && (
        result.ok
          ? <Banner tone="ok" className="mt-3" title="The log is intact">{formatCount(result.checked)} entries checked.</Banner>
          : <Banner tone="danger" className="mt-3" title="The log was tampered with or damaged">The chain breaks after {formatCount(result.checked)} checked entries{result.first_broken_id && <>, at entry <span className="num break-all text-xs">{result.first_broken_id}</span></>}. Preserve the database as it is and inform your security officer.</Banner>
      )}
    </div>
  );
}
