'use client';
/** Right panel while segmenting: the masks of the active image, how they were made, and tools to correct them. */
import clsx from 'clsx';
import { AlertCircle, Check, ChevronRight, Eye, EyeOff, MoreHorizontal, Plus, Wand2, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  Badge, Banner, Button, Checkbox, ColorPicker, confirm, Datum, Dialog, Menu, MethodBadge, NumberField, ReviewBadge, Section, Segmented, SelectField, Slider, Spinner, Switch, TextField, toast, Tooltip,
} from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Job, MeshVersion, Segmentation, SegmentationCapability, SegmentationVersion, Series } from '@/lib/api/types';
import { formatDateTime, formatExtent, formatMeasure, formatMm, formatPercent, plural } from '@/lib/format';
import { replacedCorrection } from '@/lib/labels';
import { surfaceToleranceMm } from '@/lib/masks/measure';
import { threshold } from '@/lib/masks/ops';
import { seriesName } from '@/lib/series';
import { useMasks } from '../hooks';
import { refusal } from '../masks/uploads';
import { session } from '../session';
import { alignmentWarning } from '../state/alignment';
import { caseId, findSeries, isBuilt, ofOpenCase, putSegmentation, structureInfo, track, useCase } from '../state/case';
import { listed } from '../state/complete';
import {
  alignSlices, combineMasks, describeSegmentation, discardMaskEdits, dropSegmentation, editsNotStored, imageValues, interpolateMask, keepMaskAsNew, liveVolumeMl, maskReady, partAtCrosshair, putAnswer, replaceMask, restoreMaskVersion, runMaskOperation, saveMasks, sayNotReady,
  sliceDrift, useMaskEdit,
} from '../state/masks';
import { usePlan } from '../state/plan';
import { whyNotCorrect } from '../state/protected';
import { setOptions, useOptions, valueDecimals, valueRange } from '../state/tool-options';
import { setView, useView, view } from '../state/view';
import { EditableName } from './anatomy';

export function SegmentPanel() {
  const { segmentations, readOnly } = useCase(useShallow((s) => ({ segmentations: s.segmentations, readOnly: s.readOnly })));
  const seriesId = useView((s) => s.seriesId);
  const series = findSeries(seriesId);
  const selected = useView((s) => s.selectedSegmentation);
  const [dialog, setDialog] = useState<'auto' | 'new' | null>(null);
  const here = segmentations.filter((s) => s.series_id === seriesId);
  const elsewhere = segmentations.filter((s) => s.series_id !== seriesId);
  const current = segmentations.find((s) => s.id === selected);
  return (
    <>
      <BrushSettings />
      <Section title="Segmentations" id="ws-masks" actions={
        !readOnly && series ? (
          <>
            <Button size="sm" variant="ghost" icon={<Wand2 size={14} />} onClick={() => setDialog('auto')}>Automatic</Button>
            <Button size="sm" variant="ghost" icon={<Plus size={14} />} onClick={() => setDialog('new')}>New</Button>
          </>
        ) : undefined
      }>
        <SegmentationJobs />
        {here.map((s) => <SegmentationRow key={s.id} segmentation={s} selected={s.id === selected} />)}
        {!here.length && <p className="text-[13px] text-dim">{series ? `Nothing is outlined on “${series.description}” yet. Start with automatic segmentation, or create an empty one and paint.` : 'Choose an image on the left first.'}</p>}
        {elsewhere.length > 0 && <Elsewhere list={elsewhere} selected={selected} />}
      </Section>
      {current && <Details key={current.id} segmentation={current} readOnly={readOnly} />}
      {/* The limits of a threshold typed for one image say nothing about another. */}
      {current && !readOnly && <Operations key={current.series_id} segmentation={current} all={segmentations} />}
      {dialog === 'auto' && series && <AutoDialog series={series} onClose={() => setDialog(null)} />}
      {dialog === 'new' && series && <NewDialog series={series} onClose={() => setDialog(null)} />}
    </>
  );
}

function SegmentationJobs() {
  const jobs = useCase((s) => s.jobs).filter((j) => j.kind === 'segment' || j.kind === 'mesh');
  return jobs.map((job) => (
    <div key={job.id} className="mb-2 rounded-md border border-line bg-raised px-2.5 py-2 text-[13px]">
      {job.status === 'failed' ? (
        <div className="flex items-start gap-2 text-danger">
          <AlertCircle size={14} className="mt-0.5 shrink-0" />
          <span className="flex-1">{job.error}</span>
          <button type="button" aria-label="Dismiss" onClick={() => useCase.setState((s) => ({ jobs: s.jobs.filter((j) => j.id !== job.id) }))}><X size={14} /></button>
        </div>
      ) : (
        <div className="flex items-center gap-2"><Spinner size={13} /> <span className="flex-1 truncate">{job.stage || 'Waiting to start'}</span><span className="num text-dim">{Math.round(job.progress * 100)}%</span>
          <button type="button" aria-label="Cancel" title="Cancel" onClick={() => void api.jobs.cancel(job.id).catch((e: unknown) => toast.error('The job was not canceled', e))} className="text-dim hover:text-text"><X size={14} /></button></div>
      )}
    </div>
  ));
}

function Elsewhere({ list, selected }: { list: Segmentation[]; selected: string | null }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-2">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex items-center gap-1 text-xs text-dim hover:text-text"><ChevronRight size={12} className={clsx(open && 'rotate-90')} />On other images ({list.length})</button>
      {open && list.map((s) => <SegmentationRow key={s.id} segmentation={s} selected={s.id === selected} />)}
    </div>
  );
}

/**
 * Stores the edits before something is done that works on the stored mask. False, with a message,
 * when edits remain that the server does not have: the action would then be about other voxels than those on screen.
 */
async function storedFirst(s: Segmentation, refused: string): Promise<boolean> {
  await saveMasks();
  const reason = editsNotStored(s.id);
  if (reason) toast.warn(`${refused}: your edits to “${s.name}” are not stored`, { description: reason });
  return !reason;
}
/** Drops the edits that are not stored, after asking. */
async function discard(s: Segmentation): Promise<void> {
  const deleted = useMaskEdit.getState().conflicts[s.id] === 'deleted';
  const body = deleted ? 'The segmentation was deleted elsewhere or is no longer shared with you. It leaves the list, with your edits.' : 'The edits that are not stored are dropped, and the stored version is loaded in their place.';
  // Storing goes on while the question is open.
  const asked = session().masks.loadedVersion(s.id);
  const ok = await confirm({ title: `Discard your edits to “${s.name}”?`, body, confirmLabel: 'Discard edits', danger: true });
  if (ok) await discardMaskEdits(s.id, asked).catch((error: unknown) => toast.error('The stored version could not be loaded. Your edits are still here', error));
}
/** A copy of what the server holds. Edits it refused go into the copy; edits it does not have yet for another reason would be missing, so there is no copy then. */
async function duplicate(s: Segmentation): Promise<void> {
  await saveMasks();
  if (s.id in useMaskEdit.getState().conflicts) return keepMaskAsNew(s.id);
  const reason = editsNotStored(s.id);
  if (reason) return void toast.warn(`Not duplicated: your edits to “${s.name}” are not stored`, { description: reason });
  try {
    const copy = await api.segmentations.duplicate(s.id);
    if (!ofOpenCase(copy)) return;
    putSegmentation(copy);
    setView({ selectedSegmentation: copy.id });
  } catch (error) {
    toast.error('The segmentation was not duplicated', error);
  }
}

/** Builds the surface of a mask, and says what became of it. */
export async function buildSurface(s: Segmentation, smoothing: 'none' | 'light' | 'standard'): Promise<void> {
  const job = await api.segmentations.buildMesh(s.id, { smoothing }).catch((e: unknown) => void toast.error('The surface was not built', e));
  if (!job) return;
  const done = await track(job).catch((e: unknown) => void toast.error('It is not known whether the surface was built', e));
  if (!done || !ofOpenCase(done)) return;
  if (done.status === 'failed') toast.error('The surface was not built', new Error(done.error ?? ''));
  else if (done.status === 'cancelled') toast.info(`Building the surface of “${s.name}” was canceled`, { description: 'Nothing was changed.' });
  else toast.success(`Surface of “${s.name}” is ready`, { description: replacedCorrection(done) });
}

function SegmentationRow({ segmentation: s, selected }: { segmentation: Segmentation; selected: boolean }) {
  const [editing, setEditing] = useState(false);
  const hidden = useView((v) => v.hiddenMasks[s.id]);
  const readOnly = useCase((c) => c.readOnly);
  // The number of voxels is read from the mask itself; its change here only says when to read again.
  const { unsaved, refused } = useMaskEdit(useShallow((m) => ({ unsaved: m.unsaved[s.id], refused: m.conflicts[s.id], voxels: m.counts[s.id] })));
  const masks = useMasks();
  const failed = masks.error(s.id);
  // A volume shows 32 masks. One that is neither hidden nor loaded while all places are taken is not on the slices.
  const notShown = !hidden && !failed && s.voxel_count > 0 && !masks.isLoaded(s) && (masks.volumes.get(s.series_id)?.slots.filter(Boolean).length ?? 0) >= 32;
  const remove = async () => {
    const ok = await confirm({ title: `Delete “${s.name}”?`, body: 'The mask and all its versions are deleted. A surface made from it is kept.', confirmLabel: 'Delete segmentation', danger: true });
    if (!ok) return;
    try {
      await api.segmentations.remove(s.id);
    } catch (error) {
      // Deleted elsewhere already, it only has to leave the list.
      if (refusal(error) !== 'deleted') return void toast.error('The segmentation was not deleted', error);
    }
    // Deleted on purpose, with whatever was not stored yet.
    dropSegmentation(s.id);
  };
  return (
    <div onClick={() => setView({ selectedSegmentation: s.id })} className={clsx('group/row -mx-2 flex h-8 cursor-default items-center gap-1.5 rounded-md px-2 text-[13px]', selected ? 'bg-accent-soft' : 'hover:bg-raised')}>
      <button type="button" aria-label={`${hidden ? 'Show' : 'Hide'} ${s.name}`} aria-pressed={!hidden} onClick={(e) => { e.stopPropagation(); setView({ hiddenMasks: { ...view().hiddenMasks, [s.id]: !hidden } }); }} className={clsx('flex size-5 items-center justify-center rounded-sm hover:text-text', hidden ? 'text-faint' : 'text-dim')}>{hidden ? <EyeOff size={14} /> : <Eye size={14} />}</button>
      <span onClick={(e) => e.stopPropagation()} className="flex items-center"><ColorPicker value={s.color} disabled={readOnly} label={`Color of ${s.name}`} onChange={(color) => void describeSegmentation(s.id, { color })} /></span>
      {editing ? <EditableName value={s.name} editing onEditing={setEditing} onChange={(name) => void describeSegmentation(s.id, { name })} /> : (
        // For the keyboard and for screen readers. The row handles the click, which the mouse can make anywhere on it.
        <button type="button" aria-pressed={selected} title={s.name} onDoubleClick={() => !readOnly && setEditing(true)} className="min-w-0 flex-1 cursor-default truncate rounded-sm text-left">{s.name}</button>
      )}
      {failed && <Tooltip title="Mask not loaded" description={failed}><AlertCircle size={13} className="text-danger" /></Tooltip>}
      {notShown && <Tooltip title="Not shown" description="32 masks of this image are shown, which is the most at one time. Hide one of them to see this one."><EyeOff size={13} className="text-warn" aria-label="Not shown" /></Tooltip>}
      {refused ? <Tooltip title="Edits not stored" description={`${refused === 'deleted' ? 'It was deleted elsewhere or is no longer shared with you.' : 'A newer version was stored elsewhere.'} Select this segmentation to keep your edits as a new one or to discard them.`}><AlertCircle size={13} className="text-danger" aria-label="Edits not stored" /></Tooltip> : unsaved && <span className="size-1.5 rounded-full bg-warn" title="Not stored yet" />}
      {s.review_status === 'approved' && <Check size={13} className="text-ok" aria-label="Approved" />}
      {s.review_status === 'rejected' && <X size={13} className="text-danger" aria-label="Rejected" />}
      <span className="num shrink-0 text-xs text-dim">{formatMeasure(liveVolumeMl(s), 'mL')}</span>
      {/* A click on an entry reaches the row as well, although the menu is not drawn inside it. It must not choose the mask. */}
      <span onClick={(e) => e.stopPropagation()} className="flex shrink-0"><Menu align="end" trigger={<button type="button" aria-label={`Actions for ${s.name}`} className="flex size-5 items-center justify-center rounded-sm text-faint opacity-0 hover:text-text focus-visible:opacity-100 group-hover/row:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"><MoreHorizontal size={14} /></button>} items={[
        { label: 'Rename', disabled: readOnly, onSelect: () => setTimeout(() => setEditing(true), 30) },
        { label: 'Duplicate', disabled: readOnly, onSelect: () => void duplicate(s) },
        { kind: 'separator' },
        { label: 'Delete', danger: true, disabled: readOnly, onSelect: () => void remove() },
      ]} /></span>
    </div>
  );
}

// ------------------------------------------------------------------ details

/** The versions of a mask that the server keeps, with a way back to the earlier ones. */
export function VersionList({ versions, current, onRestore }: { versions: SegmentationVersion[]; current: number; onRestore?: (version: number) => void }) {
  return (
    <ul className="mt-2 space-y-1">
      {versions.map((v) => (
        <li key={v.version} className="flex items-center gap-2">
          <span className="num w-6 text-dim">{v.version}</span>
          <span className="min-w-0 flex-1 truncate" title={v.note ?? undefined}>{v.note ?? (v.version === 1 ? 'Created' : 'Edited')} <span className="text-faint">{formatDateTime(v.created_at)}</span></span>
          <span className="num text-xs text-dim">{formatMeasure(v.volume_ml, 'mL')}</span>
          {onRestore && v.version !== current && <button type="button" className="text-xs text-accent hover:underline" onClick={() => onRestore(v.version)}>Restore</button>}
        </li>
      ))}
    </ul>
  );
}

function Details({ segmentation: s, readOnly }: { segmentation: Segmentation; readOnly: boolean }) {
  const { unsaved, failure, refused, keeping, replacing } = useMaskEdit(useShallow((m) => ({ unsaved: !!m.unsaved[s.id], failure: m.failure, refused: m.conflicts[s.id], keeping: !!m.keeping[s.id], replacing: !!m.replacing[s.id], voxels: m.counts[s.id] })));
  // Loaded masks are counted, so the volume follows every version that arrives.
  const masks = useMasks();
  const [versions, setVersions] = useState<SegmentationVersion[] | null>(null);
  const [smoothing, setSmoothing] = useState<'none' | 'light' | 'standard'>('light');
  const busy = useCase((c) => c.jobs.some((j) => j.kind === 'mesh' && (j.status === 'running' || j.status === 'queued')));
  const info = structureInfo(s.structure);
  const series = findSeries(s.series_id);
  const mesh = useCase((c) => c.meshes.find((m) => m.id === s.mesh_id));
  const kept = usePlan(() => (mesh ? whyNotCorrect(mesh) : null)); // building again replaces the reconstruction
  // What the plan has chosen can still be on its way to the case.
  const chosen = usePlan((p) => (mesh && p.document.corrected[mesh.id]) || mesh?.current_version.id);
  const corrected = !!mesh && !isBuilt(chosen === mesh.current_version.id ? mesh : { ...mesh, current_version: { id: chosen } as MeshVersion });
  const [surface, builds] = !s.mesh_id ? ['No surface has been made from this mask.', 'Build surface']
    : s.mesh_outdated || unsaved ? ['The mask was changed, or its series was moved, after the surface was made.', 'Update surface']
    : corrected ? ['The surface was made from this mask and corrected by hand since.', 'Build again without corrections']
    : ['The surface matches this mask.', 'Build again'];
  const review = async (review_status: Segmentation['review_status']) => {
    if (!(await storedFirst(s, 'Not reviewed'))) return;
    // A review is a statement about voxels: about the version that is loaded here. The server takes it only while that is the newest one.
    const seen = masks.loadedVersion(s.id);
    const loaded = seen !== null && seen > 0;
    if (review_status === 'approved' && !loaded) return void toast.warn('Not approved: this mask is not loaded', { description: masks.error(s.id) ?? 'Show it on the slices first.' });
    try {
      putAnswer(await api.segmentations.update(s.id, { review_status, reviewed_structure: s.structure, ...(loaded ? { reviewed_version: seen } : {}) }));
    } catch (e) {
      toast.error('The review was not saved', e);
      // Refused because the mask or what it stands for was changed elsewhere: show what it is now.
      if (e instanceof ApiError && e.status === 409) void api.segmentations.get(s.id).then(putAnswer, () => undefined);
    }
  };
  const listVersions = () => api.segmentations.versions(s.id).then(setVersions, (err: unknown) => toast.error('The versions could not be loaded', err));
  const restore = async (version: number) => {
    if (!(await storedFirst(s, 'Not restored'))) return;
    try {
      await restoreMaskVersion(s.id, version);
    } catch (err) {
      return void toast.error('The version was not restored', err);
    }
    await listVersions();
  };
  const build = async () => {
    if (await storedFirst(s, 'Surface not built')) await buildSurface(s, smoothing);
  };
  return (
    <Section title={s.name} id="ws-mask-details">
      {refused ? (
        <div className="mb-3">
          <Banner tone="danger" title="Your edits are not stored">
            <p>{refused === 'deleted' ? 'This segmentation was deleted in the meantime, or it is no longer shared with you.' : 'A newer version of this segmentation was stored in the meantime, by someone else or in another window.'} Your edits are kept here until you decide.</p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              <Button size="sm" variant="primary" loading={keeping} disabled={replacing} onClick={() => void keepMaskAsNew(s.id)}>Keep as new segmentation</Button>
              <Button size="sm" loading={replacing} disabled={keeping} onClick={() => void discard(s)}>Discard edits</Button>
            </div>
          </Banner>
        </div>
      ) : failure && unsaved ? (
        <div className="mb-3"><Banner tone="danger" title="Your edits are not stored" action={<Button size="sm" loading={replacing} onClick={() => void discard(s)}>Discard edits</Button>}>{failure} They are kept here, and storing them is tried again.</Banner></div>
      ) : null}
      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        <MethodBadge method={s.method} />
        <ReviewBadge status={s.review_status} />
        {s.edited_fraction ? <Badge tone="neutral">{formatExtent(s.edited_fraction, false)} edited</Badge> : null}
      </div>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-2">
        <Datum label="Volume">{formatMeasure(liveVolumeMl(s), 'mL')}</Datum>
        <Datum label="Structure">{info?.label ?? s.structure}</Datum>
        {s.confidence && <Datum label="Confidence" title={s.confidence.basis}>{formatPercent(s.confidence.score)}</Datum>}
        {s.quality && <Datum label="Separate parts">{s.quality.components}</Datum>}
      </dl>
      {s.confidence && <p className="mt-2 text-xs text-dim">{s.confidence.basis}</p>}
      {s.algorithm && <p className="mt-2 text-xs text-dim">Made by {s.algorithm.name}, version {s.algorithm.version} ({s.algorithm.kind === 'ai_model' ? 'trained model' : s.algorithm.kind === 'atlas' ? 'atlas registration' : 'image processing'}).</p>}
      {[...s.limitations, ...(s.quality?.notes ?? [])].length > 0 && (
        <ul className="mt-2 space-y-1 text-xs text-dim">{[...s.limitations, ...(s.quality?.notes ?? [])].map((note) => <li key={note} className="flex gap-1.5"><span aria-hidden className="text-warn">•</span>{note}</li>)}</ul>
      )}
      {!readOnly && (
        <div className="mt-3 flex gap-1.5">
          <Button size="sm" variant={s.review_status === 'approved' ? 'secondary' : 'primary'} icon={<Check size={14} />} disabled={s.review_status === 'approved' && !unsaved} onClick={() => void review('approved')}>Approve</Button>
          <Button size="sm" onClick={() => void review(s.review_status === 'rejected' ? 'unreviewed' : 'rejected')}>{s.review_status === 'rejected' ? 'Back to unreviewed' : 'Reject'}</Button>
        </div>
      )}

      <div className="mt-4 border-t border-line pt-3">
        <p className="mb-2 text-[13px] text-dim">{surface}</p>
        {!readOnly && (
          <>
            <div className="flex flex-wrap items-end gap-2">
              <SelectField small label="Smoothing" value={smoothing} onChange={(v) => setSmoothing(v as typeof smoothing)} options={[{ value: 'none', label: 'None', description: 'Voxel steps stay visible' }, { value: 'light', label: 'Light', description: 'Steps rounded off' }, { value: 'standard', label: 'Standard', description: 'Smoothest' }]} />
              <Button size="sm" loading={busy} disabled={!!kept || (s.voxel_count === 0 && !unsaved)} onClick={() => void build()}>{builds}</Button>
            </div>
            {kept && <p className="mt-1.5 text-xs text-dim">{kept}</p>}
            {series && <p className="mt-1.5 text-xs text-faint">At every setting the surface stays within {formatMm(surfaceToleranceMm(series.affine, series.to_world))} of the voxels. If that is not possible, the model says so on the page of the case.</p>}
          </>
        )}
      </div>

      <details className="mt-3 text-[13px]" onToggle={(e) => e.currentTarget.open && void listVersions()}>
        <summary className="cursor-pointer text-dim hover:text-text">Versions ({s.version})</summary>
        <VersionList versions={versions ?? []} current={s.version} onRestore={readOnly ? undefined : (version) => void restore(version)} />
      </details>
    </Section>
  );
}

// ------------------------------------------------------- settings and actions

function BrushSettings() {
  const tool = useView((s) => s.tool);
  const seriesId = useView((s) => s.seriesId);
  const selected = useView((s) => s.selectedSegmentation);
  const { brush, grow } = useOptions(useShallow((s) => ({ brush: s.brush, grow: s.grow })));
  // The tools compare with the values of the image the mask belongs to, which need not be the one in view.
  const series = findSeries(useCase((c) => c.segmentations.find((s) => s.id === selected)?.series_id) ?? seriesId);
  const range = series && valueRange(series);
  const limitTo = (change: Partial<NonNullable<typeof range>>) => series && range && setOptions('brush', { ranges: { ...brush.ranges, [series.id]: { ...range, ...change } } });
  if (!['brush', 'eraser', 'contour', 'polygon', 'grow'].includes(tool)) return null;
  const painting = tool === 'brush' || tool === 'eraser';
  return (
    <Section title={{ brush: 'Brush', eraser: 'Eraser', contour: 'Freehand contour', polygon: 'Polygon', grow: 'Region growing' }[tool]!} id="ws-brush">
      <div className="space-y-3">
        {painting && <Slider label="Diameter" value={brush.diameterMm} min={0.5} max={60} step={0.5} format={(v) => `${v.toFixed(1)} mm`} onChange={(v) => setOptions('brush', { diameterMm: v })} />}
        {painting && <Segmented size="sm" ariaLabel="Brush shape" value={brush.shape} onChange={(shape) => setOptions('brush', { shape })} options={[{ value: 'disc', label: 'This slice', tooltip: 'Disc', description: 'Paints only on the slice you see.' }, { value: 'ball', label: 'Across slices', tooltip: 'Ball', description: 'Paints a sphere through neighboring slices.' }]} />}
        {tool === 'grow' ? (
          <>
            {series?.unit === 'HU'
              ? <Slider label="Tolerance" value={grow.toleranceHu} min={5} max={500} step={5} format={(v) => `± ${v} HU`} onChange={(v) => setOptions('grow', { toleranceHu: v })} />
              : <Slider label="Tolerance" value={grow.tolerance} min={0.01} max={0.5} step={0.01} format={(v) => `± ${Math.round(v * 100)}%`} onChange={(v) => setOptions('grow', { tolerance: v })} />}
            <Slider label="Stay within" value={grow.radiusMm} min={2} max={150} step={1} format={(v) => `${v} mm`} onChange={(v) => setOptions('grow', { radiusMm: v })} />
            <Switch label="Only this slice" checked={grow.flat} onChange={(flat) => setOptions('grow', { flat })} />
          </>
        ) : tool !== 'eraser' ? (
          <>
            <Switch label="Only values in a range" checked={brush.limit} onChange={(limit) => setOptions('brush', { limit })} />
            {brush.limit && series && range && (
              <div>
                <div className="flex items-center gap-2 text-[13px]">
                  <NumberField value={range.low} min={series.intensity.min} max={range.high} step={1} decimals={valueDecimals(series)} ariaLabel="Lowest value" onChange={(low) => limitTo({ low })} />
                  <span className="text-dim">to</span>
                  <NumberField value={range.high} min={range.low} max={series.intensity.max} step={1} decimals={valueDecimals(series)} ariaLabel="Highest value" onChange={(high) => limitTo({ high })} />
                  {series.unit === 'HU' && <span className="text-dim">HU</span>}
                </div>
                {series.id !== seriesId && <p className="mt-1.5 text-xs text-dim">Values of “{series.description}”, the image this mask belongs to, not of the one in view.</p>}
              </div>
            )}
            <Switch label="Leave other masks untouched" checked={brush.protect} onChange={(protect) => setOptions('brush', { protect })} />
          </>
        ) : null}
      </div>
    </Section>
  );
}

function Operations({ segmentation, all }: { segmentation: Segmentation; all: Segmentation[] }) {
  const series = findSeries(segmentation.series_id);
  const images = useCase((s) => s.series);
  const [mm, setMm] = useState(1);
  const [sigma, setSigma] = useState(1);
  const [low, setLow] = useState<number | null>(null);
  const [high, setHigh] = useState<number | null>(null);
  const [parts, setParts] = useState(1);
  const [plane, setPlane] = useState<'axial' | 'coronal' | 'sagittal'>('axial');
  const [other, setOther] = useState('');
  // Filling between outlines works from layer to layer of voxels. Slices that cut through the layers are told before the user outlines on them.
  const axes = useView((v) => v.axes);
  const tilted = !!series && !!axes && !sliceDrift(series, plane).inLayers;
  if (!series) return null;
  // A mask of another series only belongs to the same place when both are aligned.
  const aligned = (id: string) => images.some((s) => s.id === id && !alignmentWarning(s));
  const others = all.filter((s) => s.id !== segmentation.id);
  const partners = others.filter((s) => s.series_id === segmentation.series_id || (aligned(segmentation.series_id) && aligned(s.series_id)));
  const leftOut = [...new Set(others.filter((s) => !partners.includes(s)).map((s) => s.series_id))];
  const apart = aligned(segmentation.series_id) ? leftOut : [segmentation.series_id];
  const row = 'flex items-center gap-1.5 text-[13px]';
  const label = 'min-w-0 flex-1 text-dim';
  const field = 'w-20 shrink-0';
  // On a CT bone and contrast agent, which are what a threshold finds there
  const lo = low ?? (series.unit === 'HU' ? Math.min(150, series.intensity.max) : series.intensity.p50);
  const hi = high ?? series.intensity.max;
  return (
    <Section title="Refine" id="ws-mask-ops">
      <div className="space-y-3">
        <div>
          <p className="mb-1.5 text-[13px] text-dim">Threshold {series.unit === 'HU' ? '(HU)' : ''}</p>
          <div className={row}>
            <NumberField value={lo} step={1} decimals={valueDecimals(series)} ariaLabel="From" onChange={setLow} />
            <span className="text-dim">to</span>
            <NumberField value={hi} step={1} decimals={valueDecimals(series)} ariaLabel="To" onChange={setHigh} />
          </div>
          <div className="mt-1.5 flex gap-1.5">
            <Button size="sm" onClick={() => thresholdMask(segmentation, lo, hi, 'replace')}>Replace</Button>
            <Button size="sm" onClick={() => thresholdMask(segmentation, lo, hi, 'within')}>Keep only in range</Button>
          </div>
        </div>
        <div className={row}><NumberField className={`${field} mr-auto`} value={mm} min={0.2} max={30} step={0.5} decimals={1} unit="mm" ariaLabel="Distance" onChange={setMm} />
          <Button size="sm" onClick={() => void runMaskOperation('Grow', { kind: 'dilate', mm })}>Grow</Button><Button size="sm" onClick={() => void runMaskOperation('Shrink', { kind: 'erode', mm })}>Shrink</Button></div>
        <div className={row}><span className={label}>Smooth surface</span><NumberField className={field} value={sigma} min={0.3} max={5} step={0.25} decimals={2} unit="mm" ariaLabel="Smoothing width" onChange={setSigma} /><Button size="sm" onClick={() => void runMaskOperation('Smooth', { kind: 'smooth', sigmaMm: sigma })}>Smooth</Button></div>
        <div className={row}><span className={label}>Largest parts</span><NumberField className={field} value={parts} min={1} max={20} step={1} decimals={0} ariaLabel="Number of parts" onChange={(v) => setParts(Math.round(v))} /><Button size="sm" onClick={() => void runMaskOperation('Keep largest parts', { kind: 'largest', count: parts })}>Keep</Button></div>
        <div className={row}><span className={label}>Part at the crosshair</span><Button size="sm" aria-label="Keep the part at the crosshair" onClick={() => void partAtCrosshair(false)}>Keep</Button><Button size="sm" aria-label="Remove the part at the crosshair" onClick={() => void partAtCrosshair(true)}>Remove</Button></div>
        <div className={row}><span className={label}>Enclosed holes</span><Button size="sm" onClick={() => void runMaskOperation('Fill holes', { kind: 'fill-holes', axis: null })}>Fill</Button></div>
        <div className={row}>
          <span className={label}><Tooltip title="Interpolate between slices" description="Outline a structure on every few slices, then fill the slices in between."><span className="underline decoration-line-strong decoration-dotted underline-offset-2">Interpolate slices</span></Tooltip></span>
          <SelectField small ariaLabel="Direction" value={plane} onChange={(v) => setPlane(v as typeof plane)} options={[{ value: 'axial', label: 'Axial' }, { value: 'coronal', label: 'Coronal' }, { value: 'sagittal', label: 'Sagittal' }]} />
          <Button size="sm" onClick={() => void interpolateMask(plane)}>Fill</Button>
        </div>
        {tilted && (
          <p className="text-xs text-dim">
            The {plane} slices on screen cut through the layers of this image, so an outline can lie in several of them. <button type="button" className="text-accent hover:underline" onClick={() => alignSlices(series, plane)}>Align slices</button> before you outline, and erase what you outlined before.
          </p>
        )}
        {others.length > 0 && (
          <div>
            <p className="mb-1.5 text-[13px] text-dim">Combine with another mask</p>
            {partners.length > 0 && (
              <>
                <SelectField small ariaLabel="Other mask" placeholder="Choose a mask" value={other} onChange={setOther} options={partners.map((s) => ({ value: s.id, label: s.series_id === segmentation.series_id ? s.name : `${s.name} (${nameOfSeries(s.series_id)})` }))} />
                <div className="mt-1.5 flex gap-1.5">
                  {([['union', 'Add'], ['subtract', 'Subtract'], ['intersect', 'Overlap only']] as const).map(([kind, text]) => (
                    <Button key={kind} size="sm" disabled={!partners.some((s) => s.id === other)} onClick={() => void combineMasks(other, kind, text)}>{text}</Button>
                  ))}
                </div>
              </>
            )}
            {leftOut.length > 0 && <p className="mt-1.5 text-xs text-dim">Masks on {listed(leftOut.map(nameOfSeries))} are not offered, because {listed(apart.map(nameOfSeries))} {apart.length === 1 ? 'is' : 'are'} not aligned with the reference series.</p>}
          </div>
        )}
      </div>
    </Section>
  );
}

const nameOfSeries = (id: string): string => seriesName(findSeries(id)!);
function thresholdMask(target: Segmentation, low: number, high: number, how: 'replace' | 'within'): void {
  const series = findSeries(target.series_id);
  if (!series) return;
  if (!maskReady(target.id)) return sayNotReady(target.id);
  // The values of the frame that is shown. They are fetched when they are not in memory.
  const data = imageValues(series);
  if (!data) return toast.info('The image of this mask is still loading', { description: 'Try again in a moment.' });
  const volume = session().masks.volumes.get(target.series_id)!;
  const mask = threshold(data, low, high, how === 'within' ? volume.read(target.id) : undefined);
  replaceMask(target.id, how === 'within' ? 'Keep range' : 'Threshold', mask);
}

// ------------------------------------------------------------------ dialogs

function NewDialog({ series, onClose }: { series: Series; onClose: () => void }) {
  const structures = useCase((s) => s.structures);
  const spinal = useCase((s) => s.case?.region?.startsWith('spine') ?? false);
  const list = structures.filter((s) => s.region === 'any' || (s.region === 'spinal') === spinal);
  const [structure, setStructure] = useState(spinal ? 'spinal_tumor' : 'tumor');
  const info = list.find((s) => s.key === structure);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    try {
      const made = await api.segmentations.create(caseId(), { series_id: series.id, structure, name: name.trim() || info?.label || 'Segmentation' });
      if (!ofOpenCase(made)) return;
      putSegmentation(made);
      setView({ selectedSegmentation: made.id });
      onClose();
    } catch (error) {
      toast.error('The segmentation was not created', error);
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={onClose} title="New segmentation" description={`An empty mask on “${series.description}”, to paint by hand.`} size="sm" footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} onClick={() => void create()}>Create</Button></>}>
      <div className="space-y-4">
        <SelectField label="Structure" value={structure} onChange={setStructure} options={list.map((s) => ({ value: s.key, label: s.label, description: s.group }))} />
        <TextField label="Name" value={name} placeholder={info?.label} onChange={(e) => setName(e.target.value)} />
      </div>
    </Dialog>
  );
}

/** What an automatic segmentation has made, and what it had to leave out. Nothing else in the workstation tells. */
export function sayFound({ result }: Job): void {
  const made = Array.isArray(result?.segmentation_ids) ? result.segmentation_ids.length : 0;
  const skipped = (Array.isArray(result?.skipped) ? result.skipped : []) as { structure: string; reason: string }[];
  const compare = 'Compare every structure with the images before you use it.';
  if (made && !skipped.length) return void toast.success('Automatic segmentation is ready', { description: compare });
  // Many structures share one reason, so the reason is said once.
  const reasons = [...new Set(skipped.map(({ reason }) => reason))];
  const why = reasons.map((reason) => `${skipped.filter((s) => s.reason === reason).map(({ structure }) => structureInfo(structure)?.label ?? structure).join(', ')}: ${reason}`).join(' ');
  if (!made) return void toast.warn('Nothing could be segmented', { description: why || 'The server gave no reason.', durationMs: 0 });
  toast.warn(`${plural(made, 'structure')} segmented`, { description: `${plural(skipped.length, 'structure was', 'structures were')} left out. ${why} ${compare}`, durationMs: 0 });
}

/** Waits for an automatic segmentation, and says how it ended. */
export async function followAuto(job: Job): Promise<void> {
  const done = await track(job).catch((e: unknown) => void toast.error('It is not known how the automatic segmentation ended', e));
  if (!done || !ofOpenCase(done)) return;
  if (done.status === 'failed') toast.error('Automatic segmentation failed', new Error(done.error ?? ''));
  else if (done.status === 'cancelled') toast.info('The segmentation was canceled', { description: 'Nothing was added to the case.' });
  else sayFound(done);
}

const KIND_TEXT: Record<SegmentationCapability['kind'], string> = { classical: 'Image processing', atlas: 'Atlas', ai_model: 'Trained model', manual: 'By hand' };
function AutoDialog({ series, onClose }: { series: Series; onClose: () => void }) {
  const [list, setList] = useState<SegmentationCapability[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [showAll, setShowAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const spinal = useCase((s) => s.case?.region?.startsWith('spine') ?? false);
  const structures = useCase((s) => s.structures);
  useEffect(() => {
    let open = true;
    api.series.capabilities(series.id).then(
      (all) => {
        if (!open) return;
        setList(all);
        setChosen(new Set(all.filter((c) => c.supported && !/_lobe_|hemisphere_/.test(c.structure)).map((c) => c.structure)));
      },
      (e: unknown) => open && setError(e instanceof Error ? e.message : 'The list could not be loaded.'),
    );
    return () => {
      open = false;
    };
  }, [series.id]);
  const groups = useMemo(() => {
    const region = new Map(structures.map((s) => [s.key, s.region]));
    const out = new Map<string, SegmentationCapability[]>();
    for (const c of list ?? []) {
      const r = region.get(c.structure);
      if (!c.supported && r !== 'any' && (r === 'spinal') !== spinal) continue;
      if (!c.supported && !showAll) continue;
      out.set(c.group, [...(out.get(c.group) ?? []), c]);
    }
    return [...out];
  }, [list, showAll, spinal, structures]);
  const start = async () => {
    setBusy(true);
    try {
      const job = await api.segmentations.auto(caseId(), series.id, [...chosen]);
      void followAuto(job);
      onClose();
    } catch (e) {
      toast.error('Automatic segmentation did not start', e);
      setBusy(false);
    }
  };
  const supported = list?.filter((c) => c.supported).length ?? 0;
  return (
    <Dialog open onOpenChange={onClose} size="lg" title="Automatic segmentation" description={`On “${series.description}”. Results are drafts: review each one against the images.`}
      footer={<><span className="mr-auto text-[13px] text-dim">{plural(chosen.size, 'structure')} selected</span><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={!chosen.size} onClick={() => void start()}>Start</Button></>}>
      {error && <Banner tone="danger">{error}</Banner>}
      {!list && !error && <div className="flex items-center gap-2 py-8 text-dim"><Spinner size={16} /> Checking what this image supports</div>}
      {list && supported === 0 && <Banner tone="info" title="Nothing can be segmented automatically on this image">Use the drawing tools, or choose another series. The reasons are listed below.</Banner>}
      <div className="space-y-4">
        {groups.map(([group, items]) => (
          <fieldset key={group}>
            <legend className="mb-1 text-xs font-medium text-dim">{group}</legend>
            <div className="divide-y divide-line rounded-md border border-line">
              {items.map((c) => (
                <div key={c.structure} className="flex items-start gap-3 px-3 py-2">
                  <div className="w-56 shrink-0 pt-0.5">
                    <Checkbox label={c.label} checked={chosen.has(c.structure)} disabled={!c.supported} onChange={(on) => setChosen((s) => { const next = new Set(s); if (on) next.add(c.structure); else next.delete(c.structure); return next; })} />
                  </div>
                  <div className="min-w-0 flex-1 text-[13px]">
                    {c.supported ? <span className="mr-2 inline-flex gap-1.5"><Badge tone={c.yields === 'estimated' ? 'warn' : 'auto'}>{c.yields === 'estimated' ? 'Estimated' : 'Automated'}</Badge><Badge tone="neutral">{KIND_TEXT[c.kind]}</Badge></span> : <span className="mr-2"><Badge tone="neutral">Not available</Badge></span>}
                    <span className="text-dim">{c.reason}</span>
                    {!c.supported && c.requires.length > 0 && <span className="block text-xs text-faint">Needs: {c.requires.join(', ')}</span>}
                  </div>
                </div>
              ))}
            </div>
          </fieldset>
        ))}
      </div>
      {list && <button type="button" className="mt-3 text-[13px] text-accent hover:underline" onClick={() => setShowAll(!showAll)}>{showAll ? 'Hide unavailable structures' : 'Show structures that are not available, and why'}</button>}
    </Dialog>
  );
}
