'use client';
import { CircleAlert, CircleCheck, FileMinus2, FileX2, TriangleAlert } from 'lucide-react';
import { Fragment, useCallback, useEffect, useState, type ReactNode } from 'react';
import { CancelJob, JobProgress } from '@/components/cases/jobs';
import { Banner, Button, confirm, Progress } from '@/components/ui';
import type { IngestResult, Job, Upload } from '@/lib/api/types';
import { formatBytes, formatDateTime, plural } from '@/lib/format';
import { baseName, type PickedFile, type Selection } from '@/lib/files';
import { describeFiles, importResult, needsAttention, shortNames, sortRejected } from '@/lib/import-report';
import { detachUpload, discardInterrupted, findInterrupted, isTransferring, matchFiles, pauseUpload, removeUpload, resumeInterrupted, resumeUpload, type UploadView } from '@/lib/uploads';
import { FileList } from './file-list';
import { WarningList } from './parts';
import { ChooseFiles } from './upload-zone';

function duration(seconds: number): string {
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${Math.floor(seconds / 3600)} h ${Math.round((seconds % 3600) / 60)} min`;
}

/** Seconds until a point in time, counted down. */
function useCountdown(until: number | null): number {
  const [now, setNow] = useState(0);
  useEffect(() => {
    if (until === null) return;
    const tick = () => setNow(Date.now());
    const first = window.setTimeout(tick);
    const timer = window.setInterval(tick, 500);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [until]);
  return until === null || !now ? 0 : Math.max(0, Math.ceil((until - now) / 1000));
}

const outcomeIcon = {
  ok: <CircleCheck size={16} aria-hidden className="text-ok" />,
  warn: <TriangleAlert size={16} aria-hidden className="text-warn" />,
  danger: <CircleAlert size={16} aria-hidden className="text-danger" />,
};

/** How an upload or import ended, with room for the details below. */
export function Outcome({ tone, title, text, action, children }: { tone: keyof typeof outcomeIcon; title: string; text?: ReactNode; action?: ReactNode; children?: ReactNode }) {
  return (
    <section role={tone === 'danger' ? 'alert' : undefined} aria-label={title} className="rounded-lg border border-line bg-surface p-4">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 shrink-0">{outcomeIcon[tone]}</span>
        <div className="min-w-0 flex-1">
          <h3 className="font-medium">{title}</h3>
          {text && <p className="mt-0.5 text-[13px] text-dim">{text}</p>}
        </div>
        {action && <div className="flex shrink-0 gap-2">{action}</div>}
      </div>
      {children && <div className="mt-3 border-t border-line pt-3">{children}</div>}
    </section>
  );
}

/** An import that is under way can only be canceled by those who may change the case, which can have been archived since. */
export function UploadCard({ view, mayCancel, onInterrupted }: { view: UploadView; mayCancel: boolean; onInterrupted: () => void }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const wait = useCountdown(view.retryAt);
  const count = plural(view.files.length, 'file');
  const listed = open ?? (view.files.length > 1 && view.files.length <= 6);

  const cancel = async () => {
    const ok = await confirm({ title: 'Cancel this upload?', body: 'The files that have already arrived are deleted from the server.', confirmLabel: 'Cancel upload', danger: true });
    if (ok) void removeUpload(view.key);
  };

  const sent = () => shortNames(view.files.map(({ name }) => name));
  if (view.state === 'done' && view.result) return <ImportReport result={view.result} names={sent()} onDismiss={() => void removeUpload(view.key)} />;
  if (view.state === 'failed' && view.job) return <ImportFailure title="The files could not be imported" error={view.error} job={view.job} names={sent()} onDismiss={() => void removeUpload(view.key)} />;
  if (view.state === 'failed') {
    return (
      <Outcome
        tone="danger"
        title="The upload stopped"
        text={<>{view.error} <span className="whitespace-nowrap">{count}, {formatBytes(view.sentBytes)} of {formatBytes(view.totalBytes)} arrived.</span></>}
        action={(
          <>
            <Button size="sm" onClick={() => void removeUpload(view.key)}>{view.recovery ? 'Discard' : 'Dismiss'}</Button>
            {view.recovery === 'retry' && <Button size="sm" variant="primary" onClick={() => resumeUpload(view.key)}>Try again</Button>}
            {view.recovery === 'choose_again' && <Button size="sm" variant="primary" onClick={() => { detachUpload(view.key); onInterrupted(); }}>Choose the files again</Button>}
          </>
        )}
      />
    );
  }

  const left = view.speed ? (view.totalBytes - view.sentBytes) / view.speed : null;
  const title = {
    starting: `Preparing ${count}`,
    uploading: `Uploading ${count}`,
    waiting: 'Connection lost',
    paused: 'Upload paused',
    finishing: 'Checking the files',
    processing: `Importing ${count}`,
    done: 'Imported',
  }[view.state];

  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h3 className="font-medium" aria-live="polite">{title}</h3>
        <div className="flex gap-2">
          {view.files.length > 1 && view.state !== 'processing' && <Button size="sm" variant="ghost" aria-expanded={listed} onClick={() => setOpen(!listed)}>{listed ? 'Hide files' : 'Show files'}</Button>}
          {(view.state === 'uploading' || view.state === 'waiting') && <Button size="sm" onClick={() => pauseUpload(view.key)}>Pause</Button>}
          {view.state === 'paused' && <Button size="sm" variant="primary" onClick={() => resumeUpload(view.key)}>Resume</Button>}
          {isTransferring(view) && view.state !== 'finishing' && <Button size="sm" onClick={() => void cancel()}>Cancel</Button>}
          {view.state === 'processing' && view.job && mayCancel && <CancelJob job={view.job} />}
        </div>
      </div>

      {view.state === 'processing' && view.job ? (
        <div className="mt-3">
          <JobProgress job={view.job} compact />
          <p className="mt-2 text-[13px] text-dim">Everything has arrived. You can leave this page; the import goes on.</p>
        </div>
      ) : (
        <div className="mt-3">
          <Progress value={view.totalBytes ? view.sentBytes / view.totalBytes : 0} label={title} tone={view.state === 'waiting' ? 'warn' : 'accent'} />
          <p className="mt-1.5 flex flex-wrap justify-between gap-x-4 text-[13px] text-dim">
            <span>{plural(view.filesDone, 'file')} complete, <span className="num text-xs">{formatBytes(view.sentBytes)}</span> of <span className="num text-xs">{formatBytes(view.totalBytes)}</span></span>
            {view.speed !== null && <span><span className="num text-xs">{formatBytes(view.speed)}/s</span>{left !== null && left > 1 && `, about ${duration(left)} left`}</span>}
          </p>
        </div>
      )}

      {view.mustDeidentify && <p className="mt-2 text-[13px] text-warn">Identifying header fields are removed after all, because the institution this case belongs to requires it.</p>}
      {view.state === 'waiting' && (
        <Banner tone="warn" className="mt-3" action={<Button size="sm" onClick={() => resumeUpload(view.key)}>Try now</Button>}>
          {view.error} {wait > 0 ? `The next attempt is in ${wait} s.` : 'Trying again.'} Nothing that has arrived is sent twice.
        </Banner>
      )}
      {view.state === 'paused' && view.error && <Banner tone="warn" className="mt-3">{view.error}</Banner>}
      {listed && view.state !== 'processing' && <FileList files={view.files} />}
    </div>
  );
}

const LISTED = 8;

/** A file with its folders, because these often hold files of the same names. Long paths break after a slash. */
function FileName({ path }: { path: string }) {
  const name = baseName(path);
  const folders = path.slice(0, path.length - name.length).match(/[^/]*\//g) ?? [];
  return (
    <span className="[overflow-wrap:anywhere]" dir="auto">
      {folders.map((folder, index) => <Fragment key={index}><span className="text-dim">{folder}</span><wbr /></Fragment>)}
      {name}
    </span>
  );
}

/** Files that are not part of the case, and why. One line can stand for many of them: "1,240 .jpg files". */
function FileNotes({ title, icon, entries, names }: { title: string; icon: ReactNode; entries: IngestResult['rejected']; names?: string[] }) {
  const [all, setAll] = useState(false);
  const shown = all || entries.length <= LISTED ? entries : entries.slice(0, LISTED - 2);
  if (!entries.length) return null;
  return (
    <div className="mt-4 text-[13px] first:mt-0">
      <h4 className="flex items-center gap-2 font-medium">{icon}{title}</h4>
      <ul className="mt-1">
        {shown.map((item, index) => (
          <li key={`${item.file}-${index}`} className="grid grid-cols-1 gap-x-4 border-t border-line py-1.5 sm:grid-cols-[minmax(0,16rem)_minmax(0,1fr)]">
            <span>{describeFiles(item, names).map((part, place) => (typeof part === 'string' ? part : <FileName key={place} path={part.file} />))}</span>
            <span className="text-dim">{item.reason}</span>
          </li>
        ))}
      </ul>
      {entries.length > LISTED && <Button size="sm" variant="ghost" className="mt-1" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${entries.length}`}</Button>}
    </div>
  );
}

const missedIcon = <FileX2 size={14} aria-hidden className="text-warn" />;

/** What became of the uploaded files, including those that were refused and why. `names`: see `describeFiles`. */
export function ImportReport({ result, names, onDismiss, title }: { result: IngestResult; names?: string[]; onDismiss?: () => void; title?: string }) {
  const made = [
    result.series_ids.length && plural(result.series_ids.length, 'series', 'series'),
    result.segmentation_ids.length && plural(result.segmentation_ids.length, 'segmentation'),
    result.mesh_ids.length && plural(result.mesh_ids.length, 'model'),
    result.tractogram_ids.length && plural(result.tractogram_ids.length, 'tractogram'),
  ].filter(Boolean);
  const { missed, notNeeded } = sortRejected(result.rejected);
  const serious = needsAttention(result);
  return (
    <Outcome
      tone={serious ? 'warn' : 'ok'}
      title={title ?? `Imported ${made.join(', ')}`}
      text={serious && 'Read the notes below before you rely on the result.'}
      action={onDismiss && <Button size="sm" onClick={onDismiss}>Dismiss</Button>}
    >
      {(result.rejected.length > 0 || result.warnings.length > 0) && (
        <>
          {result.warnings.length > 0 && <WarningList warnings={result.warnings} />}
          <FileNotes title="Not imported" icon={missedIcon} entries={missed} names={names} />
          <FileNotes title="Left out, not needed for planning" icon={<FileMinus2 size={14} aria-hidden className="text-dim" />} entries={notNeeded} names={names} />
        </>
      )}
    </Outcome>
  );
}

/** An import that brought nothing. The server names the reason, unless there are several. */
export function ImportFailure({ title, error, job, names, onDismiss }: { title: string; error: string | null; job: Job; names?: string[]; onDismiss: () => void }) {
  const result = importResult(job);
  const files = result?.rejected ?? [];
  const nothingToRead = result !== null && !sortRejected(files).missed.length;
  return (
    <Outcome
      tone="danger"
      title={title}
      text={<>{error ?? 'The server gave no reason.'}{nothingToRead && ' NeurOptra reads DICOM, NIfTI, NRRD, surfaces, tracts and diffusion tables, but no text files or documents.'}</>}
      action={<Button size="sm" onClick={onDismiss}>Dismiss</Button>}
    >
      {files.length > 1 && <FileNotes title="Not imported" icon={missedIcon} entries={files} names={names} />}
    </Outcome>
  );
}

/** Uploads that a reload cut off. The browser has forgotten the files, the server has not. */
export function useInterruptedUploads(caseId: string) {
  const [uploads, setUploads] = useState<Upload[]>([]);
  const look = useCallback(() => {
    findInterrupted(caseId).then(setUploads, () => undefined);
  }, [caseId]);
  useEffect(() => {
    look();
  }, [look]);
  const drop = (id: string) => setUploads((current) => current.filter((upload) => upload.id !== id));
  return { uploads, look, drop };
}

export function InterruptedUpload({ upload, onGone }: { upload: Upload; onGone: () => void }) {
  const [chosen, setChosen] = useState<PickedFile[]>([]);
  const [missing, setMissing] = useState<string[] | null>(null);
  const chunksDone = upload.files.reduce((sum, file) => sum + file.received.length, 0);
  const chunks = upload.files.reduce((sum, file) => sum + file.chunks, 0);
  const filesDone = upload.files.filter((file) => file.received.length >= file.chunks).length;

  const take = (selection: Selection) => {
    const files = [...chosen, ...selection.files];
    const match = matchFiles(upload, files);
    if (match.missing.length) {
      setChosen(files);
      setMissing(match.missing);
      return;
    }
    resumeInterrupted(upload, match.sources);
    onGone();
  };
  const discard = async () => {
    const ok = await confirm({ title: 'Discard this upload?', body: 'The files that have already arrived are deleted from the server.', confirmLabel: 'Discard upload', danger: true });
    if (!ok) return;
    await discardInterrupted(upload.id);
    onGone();
  };

  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0 max-w-2xl">
          <h3 className="font-medium">An upload was interrupted</h3>
          <p className="mt-0.5 text-[13px] text-dim">
            {filesDone} of {plural(upload.files.length, 'file')} arrived. Choose the same files or the same folder again to continue; only what is missing is sent. What has arrived is kept until {formatDateTime(upload.expires_at)}.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <ChooseFiles onFiles={take} primary />
          <Button variant="ghost" onClick={() => void discard()}>Discard</Button>
        </div>
      </div>
      <div className="mt-3"><Progress value={chunks ? chunksDone / chunks : 0} label="Part of the upload that arrived" /></div>
      {missing && (
        <Banner tone="warn" className="mt-3" title={`${plural(missing.length, 'file')} still missing`}>
          {missing.slice(0, 3).map(baseName).join(', ')}{missing.length > 3 && ` and ${missing.length - 3} more`}. Name and size must be the same as before. Choose them as well, or discard this upload and start a new one.
        </Banner>
      )}
    </div>
  );
}
