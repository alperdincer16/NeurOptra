'use client';
import clsx from 'clsx';
import { Box, Check, ChevronRight, Copy, Download, MoreVertical, Pencil, SquareDashedMousePointer, Trash2, X } from 'lucide-react';
import { useRef, useState } from 'react';
import { JobProgress, trackJob, useCaseJobs } from '@/components/cases/jobs';
import { Badge, Button, Checkbox, confirm, Dialog, EmptyState, IconButton, Menu, MethodBadge, ReviewBadge, SelectField, Switch, toast, type MenuItem } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Job, ReviewStatus, Segmentation, Series } from '@/lib/api/types';
import { formatDateTime, formatExtent, formatMeasure, formatRelative, plural } from '@/lib/format';
import { algorithmKindLabel, OWNER_ONLY, replacedCorrection } from '@/lib/labels';
import { queries } from '@/lib/queries';
import { loadResource, refreshResources, setResource, useResource, type Query } from '@/lib/resource';
import { describeSeries } from '@/lib/series';
import { useStructures } from '@/lib/structures';
import { useDownload } from '@/lib/use-download';
import { AutoSegmentation, SegmentationReport } from './auto-segmentation';
import { NameDialog } from './name-dialog';
import { Block, Fact, GroupedList, Loaded, PhiReminder, Swatch, type CaseTabProps } from './parts';

const replace = (saved: Segmentation) => setResource<Segmentation[]>(queries.segmentations(saved.case_id).key, (list) => list.map((entry) => (entry.id === saved.id ? saved : entry)));

export function SegmentationTab(props: CaseTabProps) {
  const { item, mayEdit, isOwner } = props;
  const series = useResource(queries.series(item.id));
  const segmentations = useResource(queries.segmentations(item.id));
  const { data: models } = useResource(queries.meshes(item.id));
  const [report, setReport] = useState<Job | null>(null);
  const active = useCaseJobs(item.id, {
    onFinished: (job) => {
      if (job.kind === 'segment') setReport(job);
      else if (job.kind === 'mesh' && job.status === 'done') toast.success('Model built', { description: replacedCorrection(job) });
    },
  }).filter((job) => job.kind === 'segment' || job.kind === 'mesh');
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [exporting, setExporting] = useState<Segmentation[] | null>(null);
  const list = segmentations.data ?? [];
  const chosen = list.filter((entry) => selected.has(entry.id));
  const waiting = list.filter((entry) => entry.review_status === 'unreviewed').length;
  const seriesOf = (entry: Segmentation) => series.data?.find((candidate) => candidate.id === entry.series_id);
  const top = useRef<HTMLDivElement>(null);
  // Progress and results are shown above the list, the form that starts a job is below it.
  const showProgress = () => top.current?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });

  return (
    <div ref={top} className="scroll-mt-28">
      {(active.length > 0 || report) && (
        <div className="mt-5 space-y-3">
          {active.map((job) => <div key={job.id} className="rounded-lg border border-line bg-surface p-4"><JobProgress job={job} mayCancel={mayEdit} /></div>)}
          {report && <SegmentationReport job={report} onDismiss={() => setReport(null)} />}
        </div>
      )}

      <Block
        title="Segmentations"
        description={waiting > 0 ? `${plural(waiting, 'segmentation')} not reviewed yet. Compare them with the images before you use them for planning.` : undefined}
        actions={list.length > 0 && (
          <>
            {list.length > 1 && <Button size="sm" variant="ghost" onClick={() => setSelected(chosen.length === list.length ? new Set() : new Set(list.map((entry) => entry.id)))}>{chosen.length === list.length ? 'Select none' : 'Select all'}</Button>}
            <Button size="sm" icon={<Download size={14} aria-hidden />} onClick={() => setExporting(chosen.length ? chosen : list)}>{chosen.length ? `Export ${chosen.length} selected` : 'Export all'}</Button>
          </>
        )}
      >
        <Loaded resource={segmentations} what="segmentations">
          {(entries) => entries.length ? (
            <GroupedList entries={entries} titleOf={(entry) => { const images = seriesOf(entry); return images ? `On ${describeSeries(images)}` : ''; }}>
              {(entry) => (
                <Row
                  key={entry.id}
                  segmentation={entry}
                  series={seriesOf(entry)}
                  mayEdit={mayEdit}
                  keptModel={!isOwner && !!models?.find((model) => model.id === entry.mesh_id)?.owner_only}
                  selected={selected.has(entry.id)}
                  onSelect={(on) => setSelected((current) => { const next = new Set(current); if (on) next.add(entry.id); else next.delete(entry.id); return next; })}
                  onExport={() => setExporting([entry])}
                />
              )}
            </GroupedList>
          ) : (
            <EmptyState icon={<SquareDashedMousePointer size={22} aria-hidden />} title="No segmentations yet">
              {!series.data?.length ? 'Add imaging first. Structures are segmented on the images of a series.' : mayEdit ? 'Let the software suggest structures below, or draw them by hand in the workstation.' : 'Nobody has segmented structures in this case.'}
            </EmptyState>
          )}
        </Loaded>
      </Block>

      {mayEdit && !!series.data?.length && <AutoSegmentation {...props} series={series.data} present={list} busy={active.some((job) => job.kind === 'segment')} onStarted={showProgress} />}
      <ExportDialog {...props} items={exporting} series={series.data ?? []} onClose={() => setExporting(null)} />
    </div>
  );
}

function Row({ segmentation, series, mayEdit, keptModel, selected, onSelect, onExport }: { segmentation: Segmentation; series: Series | undefined; mayEdit: boolean; /** Only the owner of the case may change the model that was built from it */ keptModel: boolean; selected: boolean; onSelect: (on: boolean) => void; onExport: () => void }) {
  const { label } = useStructures();
  const [open, setOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const structure = label(segmentation.structure);

  const review = async (review_status: ReviewStatus) => {
    try {
      // What this row says about the segmentation. The server takes a review only while it is still true.
      replace(await api.segmentations.update(segmentation.id, { review_status, reviewed_version: segmentation.version, reviewed_structure: segmentation.structure }));
      void refreshResources(queries.meshes(segmentation.case_id).key);
      toast.success(review_status === 'approved' ? 'Segmentation approved' : review_status === 'rejected' ? 'Segmentation rejected' : 'Review withdrawn', { description: segmentation.name });
    } catch (cause) {
      toast.error('The review was not saved', cause);
      if (cause instanceof ApiError && cause.status === 409) void loadResource(queries.segmentations(segmentation.case_id), true);
    }
  };
  const duplicate = async () => {
    try {
      const copy = await api.segmentations.duplicate(segmentation.id);
      setResource<Segmentation[]>(queries.segmentations(segmentation.case_id).key, (list) => [...list, copy]);
      toast.success('Segmentation duplicated', { description: copy.name });
    } catch (cause) {
      toast.error('The segmentation was not duplicated', cause);
    }
  };
  const buildModel = async () => {
    try {
      trackJob(await api.segmentations.buildMesh(segmentation.id));
    } catch (cause) {
      toast.error('The model could not be started', cause);
    }
  };
  const remove = async () => {
    const ok = await confirm({
      title: 'Delete this segmentation?',
      danger: true,
      confirmLabel: 'Delete segmentation',
      body: `${segmentation.name} and its ${plural(segmentation.version, 'version')} are deleted. A model that was built from it stays in the case.`,
    });
    if (!ok) return;
    try {
      await api.segmentations.remove(segmentation.id);
      setResource<Segmentation[]>(queries.segmentations(segmentation.case_id).key, (list) => list.filter((entry) => entry.id !== segmentation.id));
      void refreshResources(`/cases/${segmentation.case_id}`);
      toast.success('Segmentation deleted', { description: segmentation.name });
    } catch (cause) {
      toast.error('The segmentation was not deleted', cause);
    }
  };

  const items: MenuItem[] = [
    { label: 'Export', icon: <Download size={15} aria-hidden />, onSelect: onExport },
    { label: 'Rename', icon: <Pencil size={15} aria-hidden />, disabled: !mayEdit, onSelect: () => setRenaming(true) },
    { label: 'Duplicate', icon: <Copy size={15} aria-hidden />, disabled: !mayEdit, onSelect: () => void duplicate() },
    { label: segmentation.mesh_id ? 'Rebuild 3D model' : 'Build 3D model', icon: <Box size={15} aria-hidden />, disabled: !mayEdit || !segmentation.voxel_count || keptModel, description: mayEdit && keptModel ? OWNER_ONLY : undefined, onSelect: () => void buildModel() },
    ...(segmentation.review_status === 'unreviewed' ? [] : [{ label: 'Withdraw the review', disabled: !mayEdit, onSelect: () => void review('unreviewed') }]),
    { kind: 'separator' },
    { label: 'Delete segmentation', icon: <Trash2 size={15} aria-hidden />, danger: true, disabled: !mayEdit, onSelect: () => void remove() },
  ];

  return (
    <li className="border-b border-line py-2.5">
      <div className="flex items-center gap-3">
        <Checkbox checked={selected} onChange={onSelect} label={<span className="sr-only">Select {segmentation.name}</span>} />
        <Swatch color={segmentation.color} />
        <div className={clsx('grid min-w-0 flex-1 items-center gap-x-6 gap-y-1', mayEdit ? 'md:grid-cols-[minmax(0,1fr)_10rem_11.5rem] lg:grid-cols-[minmax(0,1fr)_15.5rem_11.5rem]' : 'md:grid-cols-[minmax(0,1fr)_15.5rem]')}>
          <div className="min-w-0">
            <button type="button" aria-expanded={open} className="flex max-w-full items-center gap-1 text-left font-medium hover:underline" onClick={() => setOpen(!open)}>
              <ChevronRight size={14} aria-hidden className={clsx('shrink-0 text-faint transition-transform', open && 'rotate-90')} />
              <span className="truncate">{segmentation.name}</span>
            </button>
            <p className="pl-[18px] text-[13px] text-dim">
              {structure !== segmentation.name && `${structure}, `}
              {segmentation.voxel_count ? <span className="num whitespace-nowrap text-xs">{formatMeasure(segmentation.volume_ml, 'mL')}</span> : 'empty'}
              {`, version ${segmentation.version}`}
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5 max-md:pl-[18px]">
            <MethodBadge method={segmentation.method} />
            <ReviewBadge status={segmentation.review_status} />
            {segmentation.mesh_outdated && <Badge tone="warn">Model outdated</Badge>}
          </div>
          {mayEdit && segmentation.review_status === 'unreviewed' && (
            <div className="flex gap-1 max-md:pl-[8px] md:justify-end">
              <Button size="sm" variant="ghost" icon={<Check size={14} aria-hidden />} onClick={() => void review('approved')} aria-label={`Approve ${segmentation.name}`}>Approve</Button>
              <Button size="sm" variant="ghost" icon={<X size={14} aria-hidden />} onClick={() => void review('rejected')} aria-label={`Reject ${segmentation.name}`}>Reject</Button>
            </div>
          )}
        </div>
        <Menu align="end" trigger={<IconButton label={`Actions for ${segmentation.name}`}><MoreVertical size={16} aria-hidden /></IconButton>} items={items} />
      </div>
      {open && <Details segmentation={segmentation} series={series} mayEdit={mayEdit} onRebuild={segmentation.mesh_outdated && mayEdit && !keptModel ? () => void buildModel() : undefined} />}
      <NameDialog
        open={renaming}
        onOpenChange={setRenaming}
        title="Rename segmentation"
        name={segmentation.name}
        onSave={async (name) => replace(await api.segmentations.update(segmentation.id, { name }))}
      />
    </li>
  );
}

export function Details({ segmentation, series, mayEdit, onRebuild }: { segmentation: Segmentation; series: Series | undefined; mayEdit: boolean; onRebuild?: () => void }) {
  const { algorithm, confidence, quality, limitations } = segmentation;
  return (
    <div className="mt-3 grid grid-cols-1 gap-x-10 gap-y-5 pb-2 md:pl-[3.7rem] xl:grid-cols-2">
      <div className="space-y-3">
        {onRebuild && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[13px]">
            <p>The 3D model was built before the segmentation was changed, or before its series was moved.</p>
            <Button size="sm" icon={<Box size={14} aria-hidden />} onClick={onRebuild}>Rebuild 3D model</Button>
          </div>
        )}
        <dl className="grid grid-cols-2 gap-x-6 gap-y-2.5 sm:grid-cols-3">
          {series && <Fact label="Images">{describeSeries(series)}</Fact>}
          {algorithm && <Fact label="Method">{algorithm.name} <span className="num text-xs text-dim">{algorithm.version}</span></Fact>}
          {algorithm && <Fact label="Kind of method">{algorithmKindLabel[algorithm.kind]}</Fact>}
          {segmentation.edited_fraction !== null && <Fact label="Changed by hand">{formatExtent(segmentation.edited_fraction, false)}</Fact>}
          {quality && <Fact label="Separate parts">{quality.components}{quality.components > 1 && `, the largest holds ${formatExtent(quality.largest_component_fraction, true)}`}</Fact>}
          {quality && <Fact label="Holes">{quality.holes}</Fact>}
          {quality && <Fact label="Reaches the edge of the images">{quality.touches_border ? 'Yes, it may be cut off' : 'No'}</Fact>}
          <Fact label="Last change">{formatDateTime(segmentation.updated_at)}</Fact>
          {segmentation.reviewed_by && segmentation.reviewed_at && <Fact label="Reviewed by">{segmentation.reviewed_by.full_name}, {formatRelative(segmentation.reviewed_at)}</Fact>}
          {confidence && <Fact label="Self-assessment of the method" className="col-span-2 sm:col-span-3"><span className="num text-xs">{confidence.score.toFixed(2)}</span> of 1. {confidence.basis}</Fact>}
        </dl>
        {(limitations.length > 0 || (quality?.notes.length ?? 0) > 0) && (
          <div className="text-[13px]">
            <p className="font-medium">Know before you use it</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-dim">{[...(quality?.notes ?? []), ...limitations].map((text) => <li key={text}>{text}</li>)}</ul>
          </div>
        )}
      </div>
      <Versions segmentation={segmentation} mayEdit={mayEdit} />
    </div>
  );
}

function Versions({ segmentation, mayEdit }: { segmentation: Segmentation; mayEdit: boolean }) {
  // The version belongs to the key: a new one means the list has grown.
  const query: Query<Awaited<ReturnType<typeof api.segmentations.versions>>> = { key: `/segmentations/${segmentation.id}/versions?${segmentation.version}`, load: () => api.segmentations.versions(segmentation.id) };
  const versions = useResource(query);
  const [restoring, setRestoring] = useState<number | null>(null);
  const restore = async (version: number) => {
    setRestoring(version);
    try {
      const saved = await api.segmentations.revert(segmentation.id, version);
      replace(saved);
      toast.success(`Version ${version} restored`, { description: `It continues as version ${saved.version}. Nothing was deleted.` });
    } catch (cause) {
      toast.error('The version was not restored', cause);
      void loadResource(query, true);
    } finally {
      setRestoring(null);
    }
  };
  return (
    <div>
      <p className="text-[13px] font-medium">Versions</p>
      <Loaded resource={versions} what="versions">
        {(list) => (
          <ul className="mt-1 text-[13px]">
            {list.map((entry) => (
              <li key={entry.version} className="flex items-center gap-3 border-t border-line py-1.5 first:border-t-0">
                <span className="num w-6 shrink-0 text-xs text-faint">{entry.version}</span>
                <span className="min-w-0 flex-1">
                  {entry.voxel_count ? <span className="num whitespace-nowrap text-xs">{formatMeasure(entry.volume_ml, 'mL')}</span> : 'empty'}
                  <span className="text-dim">{entry.note && `, ${entry.note}`}, {entry.created_by?.full_name ?? 'automatic'}, {formatRelative(entry.created_at)}</span>
                </span>
                {entry.version === segmentation.version ? <Badge>Current</Badge> : mayEdit && <Button size="sm" variant="ghost" loading={restoring === entry.version} disabled={restoring !== null} onClick={() => void restore(entry.version)}>Restore</Button>}
              </li>
            ))}
          </ul>
        )}
      </Loaded>
    </div>
  );
}

const formats = [
  { value: 'nifti', label: 'NIfTI', description: 'For research software and further processing' },
  { value: 'nrrd', label: 'NRRD', description: 'Keeps names and colors, e.g. for 3D Slicer' },
  { value: 'dicom-seg', label: 'DICOM segmentation', description: 'For archives and viewers that read DICOM SEG' },
] as const;

function ExportDialog({ item, items, series, onClose }: CaseTabProps & { items: Segmentation[] | null; series: Series[]; onClose: () => void }) {
  const [wanted, setFormat] = useState<(typeof formats)[number]['value']>('nifti');
  const [combined, setCombined] = useState(false);
  const { busy, run } = useDownload();
  const list = items ?? [];
  // A DICOM segmentation refers to the images it was drawn on, so those have to be DICOM as well.
  const onDicom = list.every((entry) => series.find((candidate) => candidate.id === entry.series_id)?.source_format === 'dicom');
  const format = wanted === 'dicom-seg' && !onDicom ? 'nifti' : wanted;
  const unreviewed = list.filter((entry) => entry.review_status !== 'approved').length;
  const severalSeries = new Set(list.map((entry) => entry.series_id)).size > 1;
  const start = async () => {
    const done = await run('export', () => api.exports.segmentations(item.id, { segmentation_ids: list.map((entry) => entry.id), format, combined: combined && list.length > 1 }));
    if (done) onClose();
  };
  return (
    <Dialog
      open={items !== null}
      onOpenChange={(open) => !open && onClose()}
      title={list.length === 1 ? `Export ${list[0].name}` : `Export ${plural(list.length, 'segmentation')}`}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy !== null} onClick={() => void start()}>Export</Button></>}
    >
      <div className="space-y-4">
        <PhiReminder item={item} action="export it" />
        <SelectField label="Format" value={format} onChange={(value) => setFormat(value as typeof format)} options={formats.map((entry) => (entry.value === 'dicom-seg' && !onDicom ? { ...entry, description: 'Only for structures that were drawn on DICOM images', disabled: true } : { ...entry }))} />
        {list.length > 1 && <Switch checked={combined} onChange={setCombined} label={severalSeries ? 'One file per series' : 'One file with all structures'} description={!combined ? 'Each structure becomes a file of its own in a ZIP archive.' : format === 'nifti' ? 'A label map holds one structure per voxel. Where structures overlap, the later one is kept.' : 'Each structure stays a segment of its own, also where structures overlap.'} />}
        {unreviewed > 0 && <p className="text-[13px] text-warn">{unreviewed === list.length ? 'None of these segmentations has been approved.' : `${unreviewed} of these segmentations ${unreviewed === 1 ? 'has' : 'have'} not been approved.`}</p>}
      </div>
    </Dialog>
  );
}
