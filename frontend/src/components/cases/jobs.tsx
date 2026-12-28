'use client';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Button, Progress, toast } from '@/components/ui';
import { api, isJobActive } from '@/lib/api/client';
import type { Job } from '@/lib/api/types';
import { formatPercent } from '@/lib/format';
import { jobLabel } from '@/lib/labels';
import { queries } from '@/lib/queries';
import { setResource, useResource } from '@/lib/resource';

/**
 * The running jobs of a case, whoever started them. Asks often while something runs and rarely
 * otherwise. `onFinished` receives the final state of every job that was seen running.
 */
export function useCaseJobs(caseId: string, { idleMs = 15_000, onFinished }: { idleMs?: number | false; onFinished?: (job: Job) => void } = {}): Job[] {
  const { data } = useResource(queries.activeJobs(caseId), { pollMs: (jobs) => (jobs?.some(isJobActive) ? 1500 : idleMs) });
  const seen = useRef<string[]>([]);
  const report = useEffectEvent((job: Job) => onFinished?.(job));

  useEffect(() => {
    if (!data) return;
    const now = data.filter(isJobActive).map((job) => job.id);
    const ended = seen.current.filter((id) => !now.includes(id));
    seen.current = now;
    for (const id of ended) {
      api.jobs.get(id).then((job) => { if (!isJobActive(job)) report(job); }, () => undefined);
    }
  }, [data]);

  return data?.filter(isJobActive) ?? [];
}

/** Shows a job at once that was just started from this page. */
export function trackJob(job: Job): void {
  setResource<Job[]>(queries.activeJobs(job.case_id).key, (jobs) => [job, ...jobs.filter((other) => other.id !== job.id)]);
}

export function CancelJob({ job, onCancelled, variant }: { job: Job; onCancelled?: () => void; variant?: 'ghost' }) {
  const [cancelling, setCancelling] = useState(false);
  const cancel = async () => {
    setCancelling(true);
    try {
      await api.jobs.cancel(job.id);
      onCancelled?.();
    } catch (cause) {
      toast.error('The job could not be canceled', cause);
      setCancelling(false);
    }
  };
  return <Button size="sm" variant={variant} loading={cancelling} onClick={() => void cancel()}>Cancel</Button>;
}

/**
 * `compact` leaves out what kind of job it is and the button, for places that show both themselves.
 * Only somebody who may change the case can cancel a job, and nobody while the case is archived.
 */
export function JobProgress({ job, compact, mayCancel = true, onCancelled }: { job: Job; compact?: boolean; mayCancel?: boolean; onCancelled?: () => void }) {
  const stage = job.status === 'queued' ? 'Waiting for a free worker' : job.stage || jobLabel[job.kind];
  return (
    <div className="min-w-0" aria-live="off">
      <div className="mb-1.5 flex items-baseline justify-between gap-3 text-[13px]">
        <span className="min-w-0 truncate">{!compact && <span className="font-medium">{jobLabel[job.kind]}: </span>}<span className="text-dim">{stage}</span></span>
        <span className="num shrink-0 text-xs text-dim">{formatPercent(job.progress)}</span>
      </div>
      <div className="flex items-center gap-3">
        <Progress value={job.progress} label={`${jobLabel[job.kind]}, ${stage}`} />
        {!compact && mayCancel && <CancelJob job={job} variant="ghost" onCancelled={onCancelled} />}
      </div>
    </div>
  );
}
