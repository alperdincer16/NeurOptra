'use client';
import type { AuditEntry } from '@/lib/api/types';
import { describeAction, describeDetail, shortId, type Names } from '@/lib/audit';
import { formatDateTime } from '@/lib/format';
import { ScrollBox } from './scroll-box';

/** Entries of the audit log. For a whole institution they also say which case and which address. */
export function AuditTable({ entries, institution, names }: { entries: AuditEntry[]; institution?: boolean; names?: Names }) {
  const head = 'py-2 pr-6 text-left font-medium text-faint';
  return (
    <ScrollBox label="Audit entries">
      <table className="w-full min-w-[40rem] text-[13px]">
        <thead className="border-b border-line">
          <tr>
            <th scope="col" className={head}>Time</th>
            <th scope="col" className={head}>Person</th>
            <th scope="col" className={head}>Action</th>
            <th scope="col" className={head}>Details</th>
            {institution && <th scope="col" className={head}>Case</th>}
            {institution && <th scope="col" className={head}>Address</th>}
          </tr>
        </thead>
        <tbody>
          {entries.map((entry) => (
            <tr key={entry.id} className="border-b border-line align-top last:border-b-0">
              <td className="num whitespace-nowrap py-2 pr-6 text-xs leading-5 text-dim"><time dateTime={entry.created_at}>{formatDateTime(entry.created_at)}</time></td>
              <td className="max-w-52 truncate py-2 pr-6" title={entry.user?.email}>{entry.user?.full_name ?? <span className="text-faint">System</span>}</td>
              <td className="whitespace-nowrap py-2 pr-6 font-medium">{describeAction(entry.action)}</td>
              <Details entry={entry} names={names} />
              {institution && <td className="num whitespace-nowrap py-2 pr-6 text-xs leading-5 text-dim" title={entry.case_id ?? undefined}>{entry.case_id ? shortId(entry.case_id) : ''}</td>}
              {institution && <td className="num whitespace-nowrap py-2 pr-6 text-xs leading-5 text-dim">{entry.ip ?? ''}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </ScrollBox>
  );
}

function Details({ entry, names }: { entry: AuditEntry; names?: Names }) {
  const { subject, details } = describeDetail(entry, names);
  return (
    <td className="w-full min-w-48 break-words py-2 pr-6 text-dim">
      {subject && <span className="text-text">{subject}</span>}
      {subject && details && ', '}
      {details}
    </td>
  );
}
