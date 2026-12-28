'use client';
import { Layers } from 'lucide-react';
import { useState } from 'react';
import { JobProgress, useCaseJobs } from '@/components/cases/jobs';
import { Button, EmptyState } from '@/components/ui';
import type { IngestResult, Job, Series } from '@/lib/api/types';
import { formatDateTime } from '@/lib/format';
import { importResult, needsAttention } from '@/lib/import-report';
import { queries } from '@/lib/queries';
import { useResource } from '@/lib/resource';
import { useUploads } from '@/lib/uploads';
import { Block, Loaded, type CaseTabProps } from './parts';
import { RegisterDialog, RegistrationList } from './registration';
import { alignmentWarning, SeriesList } from './series-list';
import { ImportFailure, ImportReport, InterruptedUpload, UploadCard, useInterruptedUploads } from './upload-card';
import { UploadZone } from './upload-zone';

export function ImagingTab(props: CaseTabProps) {
  const { item, mayEdit } = props;
  const series = useResource(queries.series(item.id));
  const registrations = useResource(queries.registrations(item.id));
  const { data: jobs } = useResource(queries.jobs(item.id));
  const uploads = useUploads((state) => state.uploads).filter((view) => view.caseId === item.id);
  const interrupted = useInterruptedUploads(item.id);
  const active = useCaseJobs(item.id).filter((job) => (job.kind === 'ingest' || job.kind === 'register') && !uploads.some((view) => view.job?.id === job.id));
  const [moving, setMoving] = useState<Series | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);

  const list = series.data ?? [];
  const mayAdd = mayEdit && item.status === 'active';
  // The upload area already says that there is nothing yet.
  const showList = list.length > 0 || !series.data || !mayAdd;
  const lastImport = jobs?.find((job) => job.kind === 'ingest');
  const old = lastImport && lastImport.id !== dismissed && !uploads.length ? lastImport : null;
  const report = old && reportOf(old);

  return (
    <div>
      <div className="mt-5 space-y-3">
        {interrupted.uploads.map((upload) => <InterruptedUpload key={upload.id} upload={upload} onGone={() => interrupted.drop(upload.id)} />)}
        {uploads.map((view) => <UploadCard key={view.key} view={view} onInterrupted={interrupted.look} />)}
        {active.map((job) => <div key={job.id} className="rounded-lg border border-line bg-surface p-4"><JobProgress job={job} /></div>)}
        {report && <ImportReport title={`Import of ${formatDateTime(old.created_at)}`} result={report} onDismiss={() => setDismissed(old.id)} />}
        {old?.status === 'failed' && <ImportFailure title={`The import of ${formatDateTime(old.created_at)} failed`} error={old.error} job={old} onDismiss={() => setDismissed(old.id)} />}
        {mayAdd && series.data && <UploadZone item={item} series={list} busy={active.length > 0 || uploads.some((view) => view.state !== 'done' && view.state !== 'failed')} />}
      </div>

      {showList && (
        <Block title="Series" description={list.length > 1 ? 'The reference series defines the coordinate system of the case. Everything else is shown in relation to it.' : undefined}>
          <Loaded resource={series} what="series">
            {(entries) => entries.length ? (
              <SeriesList {...props} series={entries} onRegister={setMoving} />
            ) : (
              <EmptyState icon={<Layers size={22} aria-hidden />} title="No imaging">
                {item.status === 'archived' ? 'This case was archived without images.' : 'The owner has not added images to this case.'}
              </EmptyState>
            )}
          </Loaded>
        </Block>
      )}

      {list.length > 1 && (
        <Block
          title="Registrations"
          description="Series from different examinations have different coordinate systems. A registration aligns them. It takes effect when you accept it. Then compare both series in the workstation; you can still reject it."
          actions={mayEdit && <Button size="sm" onClick={() => setMoving(list.find(alignmentWarning) ?? list.find((entry) => entry.id !== item.reference_series_id) ?? list[0])}>Register two series</Button>}
        >
          <Loaded resource={registrations} what="registrations">
            {(entries) => entries.length ? <RegistrationList registrations={entries} series={list} mayEdit={mayEdit} /> : <p className="border-t border-line py-4 text-[13px] text-dim">Nothing has been registered yet.</p>}
          </Loaded>
        </Block>
      )}
      <RegisterDialog moving={moving} series={list} referenceId={item.reference_series_id} onClose={() => setMoving(null)} />
    </div>
  );
}

/** The last import is worth showing after a reload only if something in it needs attention. */
function reportOf(job: Job): IngestResult | null {
  const result = job.status === 'done' ? importResult(job) : null;
  return result && needsAttention(result) ? result : null;
}
