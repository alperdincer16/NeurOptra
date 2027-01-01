'use client';
import clsx from 'clsx';
import { CircleAlert, CirclePause, Upload } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useEffectEvent } from 'react';
import { toast } from '@/components/ui';
import type { Case } from '@/lib/api/types';
import { formatPercent } from '@/lib/format';
import { needsAttention } from '@/lib/import-report';
import { leaveFor } from '@/lib/leaving';
import { queries } from '@/lib/queries';
import { peekResource } from '@/lib/resource';
import { useUploads, type UploadState, type UploadView } from '@/lib/uploads';

/** What needs attention comes first when several uploads run. */
const order: UploadState[] = ['failed', 'waiting', 'paused', 'uploading', 'starting', 'finishing', 'processing'];

const casePath = (view: UploadView) => `/cases/${view.caseId}`;

/** Keeps a running upload in sight on every page and leads back to its case. */
export function UploadIndicator() {
  const uploads = useUploads((state) => state.uploads);
  const open = uploads.filter((view) => order.includes(view.state)).sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state));
  const first = open[0];
  if (!first) return null;

  const importing = first.state === 'processing';
  const share = importing ? (first.job?.progress ?? 0) : first.totalBytes ? first.sentBytes / first.totalBytes : 0;
  const troubled = first.state === 'failed' || first.state === 'waiting';
  const label = {
    failed: first.job ? 'Import failed' : 'Upload stopped',
    waiting: 'Connection lost',
    paused: 'Upload paused',
    uploading: 'Uploading',
    starting: 'Uploading',
    finishing: 'Uploading',
    processing: 'Importing',
    done: '',
  }[first.state];
  const more = open.length > 1 ? ` and ${open.length - 1} more` : '';
  const Icon = troubled ? CircleAlert : first.state === 'paused' ? CirclePause : Upload;

  return (
    <Link
      href={casePath(first)}
      aria-label={`${label}, ${formatPercent(share)}${more}. Open the case.`}
      className={clsx('relative flex h-9 items-center gap-2 rounded-md px-2 text-[13px] font-medium transition-colors hover:bg-raised', troubled ? 'text-warn' : 'text-dim hover:text-text')}
    >
      <Icon size={15} aria-hidden />
      <span className="hidden sm:inline">{label}{more}</span>
      {first.state !== 'failed' && <span className="num text-xs">{formatPercent(share)}</span>}
      <span aria-hidden className="absolute inset-x-2 bottom-1 h-0.5 overflow-hidden rounded-full bg-sunken">
        <span className={clsx('block h-full transition-[width] duration-300', troubled ? 'bg-warn' : 'bg-accent')} style={{ width: `${Math.round(share * 100)}%` }} />
      </span>
    </Link>
  );
}

/** Says when an upload ends while its case is not on the screen. */
export function UploadNotices() {
  const router = useRouter();
  const report = useEffectEvent((view: UploadView) => {
    if (window.location.pathname === casePath(view)) return;
    const action = { label: 'Open case', run: () => void leaveFor(() => router.push(casePath(view))) };
    const name = peekResource<Case>(queries.case(view.caseId).key)?.name;
    const where = name ? ` for ${name}` : '';
    if (view.state === 'done') {
      if (view.result && needsAttention(view.result)) toast.warn(`Import finished with notes${where}`, { description: 'Read them before you rely on the images.', action, durationMs: 12_000 });
      else toast.success(`Import finished${where}`, { action });
    } else {
      toast.warn(`${view.job ? 'Import failed' : 'Upload stopped'}${where}`, { description: view.error ?? undefined, action, durationMs: 30_000 });
    }
  });
  useEffect(() => useUploads.subscribe(({ uploads }, { uploads: before }) => {
    if (uploads === before) return;
    for (const view of uploads) {
      const earlier = before.find((other) => other.key === view.key);
      if (earlier && earlier.state !== view.state && (view.state === 'done' || view.state === 'failed')) report(view);
    }
  }), []);
  return null;
}
