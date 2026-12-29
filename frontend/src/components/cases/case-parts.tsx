'use client';
import clsx from 'clsx';
import { TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { Badge } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Case } from '@/lib/api/types';
import { nameModality, regionLabel } from '@/lib/labels';
import { refreshResources } from '@/lib/resource';
import { JobProgress, useCaseJobs } from './jobs';

export const casePath = (id: string) => `/cases/${id}`;
/** The workstation, with a certain plan, or where a comment leads to. */
export function workstationPath(id: string, planId?: string, commentId?: string): string {
  const query = new URLSearchParams({ ...(planId && { plan: planId }), ...(commentId && { comment: commentId }) }).toString();
  return `/cases/${id}/workstation${query && `?${query}`}`;
}

/** Something to look at in the workstation. */
export const hasContent = (item: Case) => item.counts.series + item.counts.meshes > 0;

export const refreshCaseLists = () => void refreshResources('/cases?', '/cases/facets', '/account/storage');

/** Why nothing in the case can be changed at the moment, for those who could change it otherwise. */
export const archivedReason = (item: Case): string | undefined =>
  item.status === 'archived' ? `Archived cases cannot be changed. ${item.permission === 'owner' ? 'Move the case back to active first.' : 'The owner can make this one active again.'}` : undefined;

/** Medical images sit on black in both themes. */
export function CaseThumbnail({ item, className, sizes = 'large' }: { item: Case; className?: string; sizes?: 'large' | 'small' }) {
  const [failed, setFailed] = useState<string | null>(null);
  const url = api.cases.thumbnailUrl(item);
  if (item.has_thumbnail && failed !== url) {
    return (
      <span className={clsx('block overflow-hidden bg-black', className)}>
        <img src={url} alt="" loading="lazy" decoding="async" className="size-full object-contain" onError={() => setFailed(url)} />
      </span>
    );
  }
  return (
    <span className={clsx('flex items-center justify-center overflow-hidden bg-sunken text-line-strong', className)}>
      <svg viewBox="0 0 64 40" aria-hidden className={sizes === 'large' ? 'w-28' : 'w-9'} fill="none" stroke="currentColor" strokeWidth="1">
        <path d="M32 6c9.500 0 15 6.500 15 14.500S41 34 32 34s-15-5.500-15-13.500S22.500 6 32 6Z" />
        <path d="M32 2v36M10 20h44" strokeDasharray="2 2" />
      </svg>
    </span>
  );
}

/** Region and pathology in one line. */
export function caseSubject(item: Case): string {
  return [item.region && regionLabel[item.region], item.pathology].filter(Boolean).join(', ') || 'No region or pathology set';
}

export function Modalities({ item }: { item: Case }) {
  if (!item.modalities.length) return <span className="text-faint">No imaging</span>;
  return <span className="flex flex-wrap gap-1">{item.modalities.map((modality) => <Badge key={modality}>{nameModality(modality)}</Badge>)}</span>;
}

export function CaseBadges({ item }: { item: Case }) {
  return (
    <>
      {item.contains_phi && <Badge tone="warn">Identifying data</Badge>}
      {item.status === 'archived' && <Badge>Archived</Badge>}
      {item.is_sample && <Badge tone="accent">Sample</Badge>}
      {item.permission !== 'owner' && <Badge tone="auto">{item.permission === 'edit' ? 'Shared, can edit' : 'Shared, view only'}</Badge>}
    </>
  );
}

/** Live progress of whatever is being computed for the case. */
export function CaseProcessing({ caseId, className }: { caseId: string; className?: string }) {
  const [job] = useCaseJobs(caseId, { idleMs: 4000, onFinished: refreshCaseLists });
  return (
    <div className={className}>
      {job ? <JobProgress job={job} compact /> : <p className="text-[13px] text-dim">Processing</p>}
    </div>
  );
}

export function CaseStatusText({ item }: { item: Case }) {
  switch (item.processing_status) {
    case 'processing': return <CaseProcessing caseId={item.id} className="min-w-36" />;
    case 'error': return <span className="inline-flex items-center gap-1.5 text-danger"><TriangleAlert size={14} aria-hidden />{item.is_sample ? 'Preparation failed' : 'Import failed'}</span>;
    case 'empty': return <span className="text-faint">Waiting for imaging</span>;
    case 'ready': return <span className="text-dim">Ready</span>;
  }
}
