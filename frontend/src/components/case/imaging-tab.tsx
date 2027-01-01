'use client';
import { Layers } from 'lucide-react';
import { useState } from 'react';
import { archivedReason } from '@/components/cases/case-parts';
import { JobProgress, useCaseJobs } from '@/components/cases/jobs';
import { Button, confirm, EmptyState } from '@/components/ui';
import type { Case, IngestResult, Job, Series } from '@/lib/api/types';
import { formatDateTime, plural } from '@/lib/format';
import { importResult, needsAttention } from '@/lib/import-report';
import { queries } from '@/lib/queries';
import { useResource } from '@/lib/resource';
import { canContinue, discardInterrupted, isInterrupted, removeUpload, useUploads } from '@/lib/uploads';
import { Block, Loaded, type CaseTabProps } from './parts';
import { RegisterDialog, RegistrationList } from './registration';
import { needsRegistration, SeriesList } from './series-list';
import { ImportFailure, ImportReport, InterruptedUpload, Outcome, UploadCard, useInterruptedUploads } from './upload-card';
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
  const archived = item.status === 'archived';
  const mayAdd = mayEdit && !archived;
  // The upload area already says that there is nothing yet.
  const showList = list.length > 0 || !series.data || !mayAdd;
  const lastImport = jobs?.find((job) => job.kind === 'ingest');
  const old = lastImport && lastImport.id !== dismissed && !uploads.length ? lastImport : null;
  const report = old && reportOf(old);
  // An interrupted upload leaves the page when it goes on in this window or was deleted. If the server could not delete it, it stays.
  const leave = (id: string) => { if (!isInterrupted(id)) interrupted.drop(id); };

  return (
    <div>
      <div className="mt-5 space-y-3">
        {mayAdd && interrupted.uploads.map((upload) => <InterruptedUpload key={upload.id} upload={upload} onGone={() => leave(upload.id)} />)}
        {archived && interrupted.uploads.map(({ id, files }) => (
          <UploadOnHold key={id} item={item} arrived={files.filter((file) => file.received.length >= file.chunks).length} files={files.length} onDiscard={() => void discardInterrupted(id).then(() => leave(id))} />
        ))}
        {uploads.map((view) => (archived && canContinue(view)
          ? <UploadOnHold key={view.key} item={item} arrived={view.filesDone} files={view.files.length} onDiscard={() => void removeUpload(view.key)} />
          : <UploadCard key={view.key} view={view} mayCancel={mayEdit} onInterrupted={interrupted.look} />))}
        {active.map((job) => <div key={job.id} className="rounded-lg border border-line bg-surface p-4"><JobProgress job={job} mayCancel={mayEdit} /></div>)}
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
                {archived ? 'This case was archived without images.' : 'The owner has not added images to this case.'}
              </EmptyState>
            )}
          </Loaded>
        </Block>
      )}

      {list.length > 1 && (
        <Block
          title="Registrations"
          description="Series from different examinations have different coordinate systems. A registration aligns them. It takes effect when you accept it. Then compare both series in the workstation; you can still reject it. Imported surfaces and fiber tracts stay where they are."
          actions={mayEdit && <Button size="sm" onClick={() => setMoving(toRegister(list, item.reference_series_id))}>Register two series</Button>}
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

/** The series that a registration is most likely for. Copies that one has deformed are not. */
export const toRegister = (list: Series[], referenceId: string | null): Series =>
  list.find(needsRegistration) ?? list.find((entry) => entry.id !== referenceId && !entry.derived_from) ?? list[0];

/** An upload that had not ended when the case was archived. The server takes nothing more of it until the case is active again. */
function UploadOnHold({ item, arrived, files, onDiscard }: { item: Case; arrived: number; files: number; onDiscard: () => void }) {
  const discard = async () => {
    const ok = await confirm({ title: 'Discard this upload?', body: 'The files that have already arrived are deleted from the server.', confirmLabel: 'Discard upload', danger: true });
    if (ok) onDiscard();
  };
  return (
    <Outcome
      tone="warn"
      title="Upload on hold"
      text={<>{archivedReason(item)} <span className="whitespace-nowrap">{arrived} of {plural(files, 'file')} arrived.</span></>}
      action={<Button size="sm" onClick={() => void discard()}>Discard</Button>}
    />
  );
}

/** The last import is worth showing after a reload only if something in it needs attention. */
function reportOf(job: Job): IngestResult | null {
  const result = job.status === 'done' ? importResult(job) : null;
  return result && needsAttention(result) ? result : null;
}
