'use client';
import { SectionPage } from '@/components/shell/section-page';
import { formatBytes, formatDate, plural } from '@/lib/format';
import { queries } from '@/lib/queries';
import { useResource } from '@/lib/resource';
import { AuditLog } from './audit-log';
import { Members } from './members';
import { Policy } from './policy';

export function AdminPage() {
  const { data } = useResource(queries.institution());
  return (
    <SectionPage
      wide
      title={data?.name ?? 'Administration'}
      subtitle={data && `${plural(data.member_count, 'member')}, ${plural(data.case_count, 'case')}, ${formatBytes(data.storage_bytes)} stored, since ${formatDate(data.created_at)}`}
      sections={[
        { id: 'members', label: 'Members', content: <Members /> },
        { id: 'policy', label: 'Policy', content: <Policy /> },
        { id: 'audit', label: 'Audit log', content: <AuditLog /> },
      ]}
    />
  );
}
