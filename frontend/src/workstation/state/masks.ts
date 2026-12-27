/**
 * Editing of segmentation masks: strokes and whole-mask operations with their own undo history,
 * stored on the server as new versions shortly after the user stops.
 */
import { create } from 'zustand';
import { toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import { ApiError } from '@/lib/api/client';
import type { Segmentation, Vec3 } from '@/lib/api/types';
import { pack, unpack } from '@/lib/masks/ops';
import type { MaskOperation } from '@/lib/surgery/worker-ops';
import { boxVoxels, unionBox, type Box, type MaskVolume } from '../engine/mask-volume';
import { hasSession, session } from '../session';
import { redrawSlices } from '../views/panes';
import { findSeries, putSegmentation, useCase } from './case';
import { maskHistory, useMaskHistory } from './history';
import { busy } from './operations';
import { view } from './view';

interface Edit { id: string; label: string; box: Box; before: Uint8Array; after: Uint8Array }
export interface MaskEditState {
  /** Voxels per segmentation, updated while editing */
  counts: Record<string, number>;
  unsaved: Record<string, true>;
  saving: boolean;
  error: string | null;
}
const EMPTY: MaskEditState = { counts: {}, unsaved: {}, saving: false, error: null };
export const useMaskEdit = create<MaskEditState>(() => EMPTY);

let past: Edit[] = [];
let future: Edit[] = [];
let stroke: { id: string; box: Box | null; before: Uint8Array; volume: MaskVolume } | null = null;
let timer = 0;
let retry = 0;
const HISTORY_BYTES = 256e6;

export function resetMaskEdits(): void {
  window.clearTimeout(timer);
  past = [];
  future = [];
  stroke = null;
  useMaskEdit.setState(EMPTY, true);
  useMaskHistory.setState({ undo: null, redo: null });
}
const showHistory = () => useMaskHistory.setState({ undo: past.at(-1)?.label ?? null, redo: future.at(-1)?.label ?? null });

export const selectedSegmentation = (): Segmentation | null => useCase.getState().segmentations.find((s) => s.id === view().selectedSegmentation) ?? null;
const volumeOf = (id: string): MaskVolume => {
  const volume = [...session().masks.volumes.values()].find((v) => v.has(id));
  if (!volume) throw new Error('This mask is still loading.');
  return volume;
};
export const maskReady = (id: string): boolean => [...session().masks.volumes.values()].some((v) => v.has(id)) && session().masks.loadedVersion(id) !== null;

function touched(id: string): void {
  useMaskEdit.setState((s) => ({ counts: { ...s.counts, [id]: volumeOf(id).count(id) }, unsaved: { ...s.unsaved, [id]: true }, error: null }));
  redrawSlices();
  window.clearTimeout(timer);
  timer = window.setTimeout(() => void saveMasks(), 6000);
}

// ------------------------------------------------------------------ strokes

/** Remembers the mask as it is, so that everything until `endStroke` is one undo step. */
export function beginStroke(id: string): boolean {
  if (!maskReady(id)) {
    toast.info('The mask is still loading.');
    return false;
  }
  const volume = volumeOf(id);
  // The whole mask is copied once per stroke: strokes may go anywhere, and one bit per voxel is cheap.
  stroke = { id, volume, box: null, before: volume.read(id) };
  return true;
}
export function paint(box: Box, value: boolean, test: (i: number, j: number, k: number, index: number) => boolean): void {
  if (!stroke) return;
  if (boxVoxels(box) <= 0 || !stroke.volume.paint(stroke.id, box, value, test)) return;
  stroke.box = unionBox(stroke.box, box);
  useMaskEdit.setState((s) => ({ counts: { ...s.counts, [stroke!.id]: stroke!.volume.count(stroke!.id) } }));
  redrawSlices();
}
export function endStroke(label: string): void {
  const done = stroke;
  stroke = null;
  if (!done?.box) return;
  const { dims } = done.volume.grid;
  const { min, max } = done.box;
  const before = new Uint8Array(boxVoxels(done.box));
  let o = 0;
  for (let k = min[2]; k < max[2]; k++) for (let j = min[1]; j < max[1]; j++) for (let i = min[0]; i < max[0]; i++) before[o++] = done.before[i + dims[0] * (j + dims[1] * k)];
  remember({ id: done.id, label, box: done.box, before: pack(before), after: pack(done.volume.read(done.id, done.box)) });
  touched(done.id);
}
/** Puts the mask back to where the stroke began. */
export function cancelStroke(): void {
  if (!stroke) return;
  if (stroke.box) stroke.volume.write(stroke.id, stroke.before);
  stroke = null;
  redrawSlices();
}

function remember(edit: Edit): void {
  past.push(edit);
  future = [];
  let bytes = 0;
  for (let i = past.length - 1; i >= 0; i--) {
    bytes += past[i].before.length + past[i].after.length;
    if (bytes > HISTORY_BYTES) {
      past = past.slice(i + 1);
      break;
    }
  }
  showHistory();
}
function restore(edit: Edit, bits: Uint8Array): void {
  volumeOf(edit.id).write(edit.id, unpack(bits, boxVoxels(edit.box)), edit.box);
  touched(edit.id);
  showHistory();
}
maskHistory.undo = () => {
  const edit = past.pop();
  if (!edit) return;
  future.push(edit);
  restore(edit, edit.before);
};
maskHistory.redo = () => {
  const edit = future.pop();
  if (!edit) return;
  past.push(edit);
  restore(edit, edit.after);
};

// --------------------------------------------------------------- operations

/** Replaces a mask by a computed one as a single undo step. Returns the change in voxels. */
export function replaceMask(id: string, label: string, mask: Uint8Array): number {
  const volume = volumeOf(id);
  const before = volume.read(id);
  const { dims } = volume.grid;
  const min: Vec3 = [...dims];
  const max: Vec3 = [0, 0, 0];
  let change = 0;
  for (let k = 0, at = 0; k < dims[2]; k++)
    for (let j = 0; j < dims[1]; j++)
      for (let i = 0; i < dims[0]; i++, at++) {
        if (before[at] === mask[at]) continue;
        change += mask[at] - before[at];
        min[0] = Math.min(min[0], i); min[1] = Math.min(min[1], j); min[2] = Math.min(min[2], k);
        max[0] = Math.max(max[0], i + 1); max[1] = Math.max(max[1], j + 1); max[2] = Math.max(max[2], k + 1);
      }
  if (max[0] === 0) return 0;
  const box = { min, max };
  const old = pack(volume.read(id, box));
  const next = new Uint8Array(boxVoxels(box));
  let o = 0;
  for (let k = min[2]; k < max[2]; k++) for (let j = min[1]; j < max[1]; j++) for (let i = min[0]; i < max[0]; i++) next[o++] = mask[i + dims[0] * (j + dims[1] * k)];
  volume.write(id, next, box);
  remember({ id, label, box, before: old, after: pack(next) });
  touched(id);
  return change;
}

export async function runMaskOperation(label: string, operation: MaskOperation): Promise<void> {
  const target = selectedSegmentation();
  if (!target) return void toast.info('Select a segmentation first.');
  if (!maskReady(target.id)) return void toast.info('The mask is still loading.');
  const { dims, spacing } = volumeOf(target.id).grid;
  await busy(label, async () => {
    const result = await session().background.editMask(volumeOf(target.id).read(target.id), dims, spacing, operation);
    if (!result) return void toast.info('Nothing to do', { description: operation.kind === 'interpolate' ? 'There are no empty slices between outlined ones in this direction.' : undefined });
    const change = replaceMask(target.id, label, result);
    const ml = (Math.abs(change) * spacing[0] * spacing[1] * spacing[2]) / 1000;
    toast.success(change ? `${label}: ${ml.toFixed(2)} mL ${change > 0 ? 'added' : 'removed'}` : `${label}: the volume did not change`);
  });
}

// ------------------------------------------------------------------- saving

export const hasUnsavedMasks = (): boolean => Object.keys(useMaskEdit.getState().unsaved).length > 0;

/** Stores every changed mask as a new version. */
export async function saveMasks(): Promise<void> {
  window.clearTimeout(timer);
  if (!hasSession() || useMaskEdit.getState().saving || !hasUnsavedMasks()) return;
  if (useCase.getState().readOnly) return;
  if (stroke) {
    timer = window.setTimeout(() => void saveMasks(), 1500);
    return;
  }
  useMaskEdit.setState({ saving: true });
  try {
    for (const id of Object.keys(useMaskEdit.getState().unsaved)) {
      const segmentation = useCase.getState().segmentations.find((s) => s.id === id);
      const drop = () => useMaskEdit.setState(({ unsaved }) => ({ unsaved: Object.fromEntries(Object.entries(unsaved).filter(([key]) => key !== id)) }));
      if (!segmentation) {
        drop();
        continue;
      }
      const label = past.findLast((e) => e.id === id)?.label;
      drop(); // edits made while this is on its way mark it again
      try {
        const stored = await api.segmentations.saveMask(id, volumeOf(id).read(id), segmentation.version, label);
        session().masks.markSaved(id, stored.version);
        putSegmentation(stored);
      } catch (error) {
        useMaskEdit.setState(({ unsaved }) => ({ unsaved: { ...unsaved, [id]: true } }));
        throw error;
      }
    }
    retry = 0;
    useMaskEdit.setState({ saving: false, error: null });
  } catch (error) {
    if (!hasSession()) return;
    const conflict = error instanceof ApiError && error.status === 409;
    useMaskEdit.setState({ saving: false, error: conflict ? 'Someone else changed this segmentation. Duplicate it to keep your version, or discard your edits.' : error instanceof Error ? error.message : 'The mask was not saved.' });
    if (!conflict) timer = window.setTimeout(() => void saveMasks(), Math.min(60_000, 4000 * 2 ** retry++));
  }
}

/** Drops unsaved edits of one mask and loads the stored version again. */
export async function discardMaskEdits(id: string): Promise<void> {
  const segmentation = await api.segmentations.get(id);
  past = past.filter((e) => e.id !== id);
  future = future.filter((e) => e.id !== id);
  showHistory();
  useMaskEdit.setState(({ unsaved }) => ({ error: null, unsaved: Object.fromEntries(Object.entries(unsaved).filter(([key]) => key !== id)) }));
  session().masks.markSaved(id, -1);
  putSegmentation(segmentation);
  const series = findSeries(segmentation.series_id);
  if (series) await session().masks.load(segmentation, series);
  redrawSlices();
}
export const liveVolumeMl = (segmentation: Segmentation, counts: Record<string, number>): number => {
  const count = counts[segmentation.id];
  const series = findSeries(segmentation.series_id);
  return count === undefined || !series ? segmentation.volume_ml : (count * series.spacing[0] * series.spacing[1] * series.spacing[2]) / 1000;
};
