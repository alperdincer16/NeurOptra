'use client';
import { useState } from 'react';
import { Button, toast } from '@/components/ui';
import { AuditTable } from '@/components/shell/audit-table';
import { api } from '@/lib/api/client';
import type { AuditEntry, Case, Page } from '@/lib/api/types';
import type { Names } from '@/lib/audit';
import { useAuth } from '@/lib/auth';
import { queries } from '@/lib/queries';
import { useResource, type Query } from '@/lib/resource';
import { Block, Loaded, type CaseTabProps } from './parts';
import { describeSeries } from './upload-zone';

const PAGE = 50;

export function ActivityTab({ item }: CaseTabProps) {
  const institution = useAuth((s) => s.auth?.user?.institution);
  const query: Query<Page<AuditEntry>> = { key: `/cases/${item.id}/audit`, load: () => api.cases.audit(item.id, { limit: PAGE }) };
  const first = useResource(query);
  const names = useNames(item);
  const [older, setOlder] = useState<AuditEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const entries = merge(first.data?.items ?? [], older);
  const total = first.data?.total ?? 0;

  const more = async () => {
    setLoading(true);
    try {
      const page = await api.cases.audit(item.id, { before: entries[entries.length - 1]?.created_at, limit: PAGE });
      setOlder(merge(older, page.items));
    } catch (cause) {
      toast.error('Older entries could not be loaded', cause);
    } finally {
      setLoading(false);
    }
  };
  return (
    <Block title="Activity" description={`Who opened, changed, shared or exported this case. Entries cannot be edited or deleted. ${institution ? `Besides you, the administrators of ${institution.name} can see them.` : 'Only you can see them.'}`}>
      <Loaded resource={first} what="activity">
        {() => (
          <>
            <AuditTable entries={entries} names={names} />
            {entries.length < total && <Button className="mt-4" loading={loading} onClick={() => void more()}>Show older entries</Button>}
          </>
        )}
      </Loaded>
    </Block>
  );
}

/** What the identifiers in the log stand for, as far as it still exists. */
function useNames(item: Case): Names {
  const { data: shares = [] } = useResource(queries.shares(item.id));
  const { data: series = [] } = useResource(queries.series(item.id));
  const { data: registrations = [] } = useResource(queries.registrations(item.id));
  const { data: segmentations = [] } = useResource(queries.segmentations(item.id));
  const { data: meshes = [] } = useResource(queries.meshes(item.id));
  const { data: tracts = [] } = useResource(queries.tractograms(item.id));
  const { data: plans = [] } = useResource(queries.plans(item.id));
  const people = [item.owner, ...shares.map((share) => share.user)].map((person) => [person.id, person.full_name] as const);
  const images = new Map(series.map((entry) => [entry.id, describeSeries(entry)]));
  return new Map([
    ...people,
    ...images,
    ...shares.map((share) => [share.id, share.user.full_name] as const),
    ...registrations.map((entry) => [entry.id, `${images.get(entry.moving_series_id) ?? 'A deleted series'} onto ${images.get(entry.fixed_series_id) ?? 'a deleted series'}`] as const),
    ...[...segmentations, ...meshes, ...tracts, ...plans].map((entry) => [entry.id, entry.name] as const),
  ]);
}

/** Newest first, every entry once, whichever request brought it. */
export function merge(a: AuditEntry[], b: AuditEntry[]): AuditEntry[] {
  const all = new Map([...a, ...b].map((entry) => [entry.id, entry]));
  return [...all.values()].sort((x, y) => y.created_at.localeCompare(x.created_at));
}
