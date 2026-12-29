'use client';
import Link from 'next/link';
import { Loaded } from '@/components/case/parts';
import { casePath } from '@/components/cases/case-parts';
import { SettingsBlock } from '@/components/shell/section-page';
import { Progress } from '@/components/ui';
import { formatBytes, formatPercent } from '@/lib/format';
import { queries } from '@/lib/queries';
import { useResource } from '@/lib/resource';

export function StorageSettings() {
  const storage = useResource(queries.storage());
  return (
    <Loaded resource={storage} what="storage use">
      {(usage) => {
        const share = usage.quota_bytes ? usage.used_bytes / usage.quota_bytes : 0;
        const cases = [...usage.by_case].sort((a, b) => b.bytes - a.bytes);
        const largest = cases[0]?.bytes || 1;
        return (
          <>
            <SettingsBlock title="Storage" description="Counts the cases you own: original files, images, segmentations and models, also those of simulated steps. The documents of plans are small and have room of their own, as much again.">
              <p className="mb-2"><span className="text-xl font-medium">{formatBytes(usage.used_bytes)}</span> <span className="text-dim">of {formatBytes(usage.quota_bytes)} used{share >= 0.01 && ` (${formatPercent(share)})`}</span></p>
              <Progress value={share} label="Storage used" tone={share > 0.95 ? 'danger' : share > 0.8 ? 'warn' : 'accent'} />
              {share > 0.8 && <p className="mt-2 text-[13px] text-warn">Once the storage is full, uploads, copies of cases, and new or changed masks and models are refused. Delete cases you no longer need. Archiving does not free space.</p>}
            </SettingsBlock>
            <SettingsBlock title="By case">
              {cases.length ? (
                <ul className="border-t border-line">
                  {cases.map((entry) => (
                    <li key={entry.case_id} className="grid grid-cols-1 items-center gap-x-6 gap-y-1 border-b border-line py-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,12rem)_5rem]">
                      <Link href={casePath(entry.case_id)} className="truncate font-medium hover:underline">{entry.name}</Link>
                      <span aria-hidden className="h-1.5 rounded-full bg-accent max-sm:hidden" style={{ width: entry.bytes ? `${Math.max(1, (entry.bytes / largest) * 100)}%` : 0 }} />
                      <span className="num text-xs text-dim sm:text-right">{formatBytes(entry.bytes)}</span>
                    </li>
                  ))}
                </ul>
              ) : <p className="text-dim">You do not own any cases yet.</p>}
            </SettingsBlock>
          </>
        );
      }}
    </Loaded>
  );
}
