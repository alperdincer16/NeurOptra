'use client';
import { useState } from 'react';
import { Button, toast } from '@/components/ui';
import { AuditTable } from '@/components/shell/audit-table';
import { api } from '@/lib/api/client';
import type { AuditEntry, Page } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { queries } from '@/lib/queries';
import { useResource, type Query } from '@/lib/resource';
import { Block, Loaded, type CaseTabProps } from './parts';

const PAGE = 50;

export function ActivityTab({ item }: CaseTabProps) {
  const institution = useAuth((s) => s.auth?.user?.institution);
  const query: Query<Page<AuditEntry>> = { key: `/cases/${item.id}/audit`, load: () => api.cases.audit(item.id, { limit: PAGE }) };
  const first = useResource(query);
  const { data: shares } = useResource(queries.shares(item.id));
  const people = new Map([item.owner, ...(shares ?? []).map((share) => share.user)].map((person) => [person.id, person.full_name]));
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
            <AuditTable entries={entries} people={people} />
            {entries.length < total && <Button className="mt-4" loading={loading} onClick={() => void more()}>Show older entries</Button>}
          </>
        )}
      </Loaded>
    </Block>
  );
}

/** Newest first, every entry once, whichever request brought it. */
export function merge(a: AuditEntry[], b: AuditEntry[]): AuditEntry[] {
  const all = new Map([...a, ...b].map((entry) => [entry.id, entry]));
  return [...all.values()].sort((x, y) => y.created_at.localeCompare(x.created_at));
}
