/**
 * Editing of segmentation masks: strokes and whole-mask operations with their own undo history,
 * stored on the server as new versions shortly after the user stops.
 *
 * The mask store (session.ts) holds the voxels, the stored version they are based on and what is on
 * its way here. This file holds the rest: the edits the server does not have, the uploads on their
 * way to it, and what waits for the user. However these overlap, an edit ends in one of three ways:
 * it is stored, it is kept here with a message that says why, or the user gives it up. Voxels with
 * edits are not replaced by what the server has, and edits that it refuses can be kept as a new
 * segmentation.
 */
import { create } from 'zustand';
import { toast } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Segmentation, Series, Vec3 } from '@/lib/api/types';
import { plural } from '@/lib/format';
import { changeText, voxelVolumeMl } from '@/lib/masks/measure';
import { gapBetweenSteps, pack, packMask, partsRemoved, samePacked, sameVoxels, unpack, type Axis, type MaskBoolean, type PackedMask } from '@/lib/masks/ops';
import { gridAxes, layerDrift, voxelCenterNear } from '@/lib/masks/slice';
import { seriesName } from '@/lib/series';
import type { MaskOperation } from '@/lib/surgery/worker-ops';
import { multiply, transformPoint } from '@/lib/vec';
import { boxSize, boxVoxels, unionBox, type Box, type MaskVolume } from '../engine/mask-volume';
import { gridOf } from '../engine/volume';
import { maskEdits } from '../masks/edits';
import { holdsAll, noCopy, removeCopy, storeAsCopy, withLeftover, type Copy } from '../masks/copies';
import { removedHere } from '../masks/rows';
import { refusal, unsure, upload, type Refusal } from '../masks/uploads';
import { hasSession, session } from '../session';
import { redrawSlices } from '../views/panes';
import { findMesh, findSeries, putMesh, putSegmentation, useCase } from './case';
import { maskHistory, useMaskHistory } from './history';
import { busy } from './operations';
import { frameOf, setView, sliceAxes, view, type SliceKind } from './view';

interface Edit { id: string; label: string; box: Box; before: Uint8Array; after: Uint8Array }
export interface MaskEditState {
  /** Voxels per segmentation after its last edit. A change tells views to read the mask again. */
  counts: Record<string, number>;
  unsaved: Record<string, true>;
  saving: boolean;
  /** Why edits are not stored, in words: the last failed attempt, or else the masks that wait for a decision */
  error: string | null;
  /** Why the last attempt to store failed; null after one that worked. Masks that wait for a decision are not a failure. */
  failure: string | null;
  /** Masks with edits the server refused, and why. They are not sent again: the user decides. */
  conflicts: Record<string, Refusal>;
  /** Masks that are being stored as a new segmentation */
  keeping: Record<string, true>;
  /** Masks for which the user chose a stored version that is still on its way here. They take no edits until it has come. */
  replacing: Record<string, true>;
}
const EMPTY: MaskEditState = { counts: {}, unsaved: {}, saving: false, error: null, failure: null, conflicts: {}, keeping: {}, replacing: {} };
export const useMaskEdit = create<MaskEditState>(() => EMPTY);

let past: Edit[] = [];
let future: Edit[] = [];
let stroke: { id: string; box: Box | null; before: Uint8Array; volume: MaskVolume } | null = null;
/** Whether a stroke is being drawn on a mask at this moment */
const drawing = (id: string): boolean => stroke?.id === id;
let timer = 0;
let retry = 0;
/** The mask that is on its way to the server, as it was sent, and the version it was stored as once the answer is here */
let sending: { id: string; stored: number | null } | null = null;
/** The attempt to store that is running. Others wait for it. */
let running: Promise<void> | null = null;
/** Why the last attempt to store failed; null after one that worked */
let failure: string | null = null;
/** Uploads of each mask whose answer never came, sent since the version its voxels are based on. The server may hold any of them. */
const unanswered = new Map<string, PackedMask[]>();
/** Names of the masks with edits, for what is said when one is gone from the list */
const names = new Map<string, string>();
const HISTORY_BYTES = 256e6;
const without = <V>(record: Record<string, V>, id: string): Record<string, V> => Object.fromEntries(Object.entries(record).filter(([key]) => key !== id));
const row = (id: string): Segmentation | undefined => useCase.getState().segmentations.find((s) => s.id === id);
/** Whether the workstation that was open then still is. What arrives later belongs to a case that was closed. */
const stillOpen = (opened: ReturnType<typeof session>): boolean => hasSession() && session() === opened;
/**
 * Takes the row of an answer into the list. One that is not in it any more was deleted meanwhile, or its
 * case was closed, and does not come back. A newer version that the list knows already stays and is loaded.
 */
export function putAnswer(answer: Segmentation): void {
  const known = row(answer.id);
  if (!known) return;
  if (known.version <= answer.version) {
    putSegmentation(answer);
    const { mesh_id } = answer;
    if (known.version === answer.version || !mesh_id) return;
    // Whether the surface that the case has now shows these voxels, which need not be the one that was built last
    const isListed = findMesh(mesh_id) !== undefined;
    void api.meshes.get(mesh_id).then((mesh) => {
      const isDeleted = isListed && !findMesh(mesh_id); // here, while its record was on the way
      if (row(answer.id)?.version === answer.version && !isDeleted) putMesh(mesh);
    }, () => undefined);
    return;
  }
  const series = findSeries(known.series_id);
  if (series) void session().masks.load(known, series).catch(() => undefined);
}

/**
 * Empties the editing state, when a workspace opens and when it closes. Edits that are still not
 * stored when it closes are not dropped silently: see `rescueEdits`.
 */
export function resetMaskEdits(): void {
  rescueEdits();
  window.clearTimeout(timer);
  past = [];
  future = [];
  stroke = null;
  sending = null;
  failure = null;
  retry = 0;
  unanswered.clear();
  copies.clear();
  removedHere.clear();
  names.clear();
  useMaskEdit.setState(EMPTY, true);
  useMaskHistory.setState({ undo: null, redo: null });
}
const showHistory = () => useMaskHistory.setState({ undo: past.at(-1)?.label ?? null, redo: future.at(-1)?.label ?? null });

export const selectedSegmentation = (): Segmentation | null => row(view().selectedSegmentation ?? '') ?? null;
const volumeOf = (id: string): MaskVolume => {
  const volume = [...session().masks.volumes.values()].find((v) => v.has(id));
  if (!volume) throw new Error('This mask is still loading.');
  return volume;
};
/** The voxels of a mask are here. */
const maskLoaded = (id: string): boolean => session().masks.loadedVersion(id) !== null && [...session().masks.volumes.values()].some((v) => v.has(id));
/** Whether a mask can be edited now: its voxels are here, and no stored version is about to take their place. */
export function maskReady(id: string): boolean {
  const { masks } = session();
  if (!maskLoaded(id) || masks.arriving(id) || useMaskEdit.getState().replacing[id]) return false;
  // The list names a newer version than the one on screen. Edits made on this one would only be refused.
  return maskEdits.holds(id) || (row(id)?.version ?? 0) <= masks.loadedVersion(id)!;
}
/** Says why a mask cannot be edited now, and has it loaded when nothing is on its way. */
export function sayNotReady(id: string): void {
  const { masks } = session();
  // A mask that could not be loaded says why, for example that 32 others of this image are shown.
  const failed = masks.arriving(id) ? null : masks.error(id);
  if (failed) toast.warn('This mask is not loaded', { description: failed });
  else toast.info('The mask is still loading.');
  const segmentation = row(id);
  const series = findSeries(segmentation?.series_id ?? null);
  if (segmentation && series) void masks.load(segmentation, series).catch(() => undefined);
}

/** Voxels of a mask were changed here: views read it again, and it is stored soon. */
function touched(id: string): void {
  names.set(id, row(id)?.name ?? 'A segmentation');
  useMaskEdit.setState((s) => ({ counts: { ...s.counts, [id]: volumeOf(id).count(id) }, unsaved: { ...s.unsaved, [id]: true } }));
  redrawSlices();
  saveSoon();
}

// ------------------------------------------------------------------ strokes

/** Remembers the mask as it is, so that everything until `endStroke` is one undo step. */
export function beginStroke(id: string): boolean {
  if (!maskReady(id)) {
    sayNotReady(id);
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
  const { id, volume, box, before } = stroke;
  stroke = null;
  if (box && volume.has(id)) {
    volume.write(id, before);
    // The number of voxels goes back with them.
    useMaskEdit.setState((s) => ({ counts: { ...s.counts, [id]: volume.count(id) } }));
  }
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
/**
 * Takes back or repeats the last step. The steps of a mask go when its voxels are replaced, so the
 * step fits what is here, unless other voxels are about to come or a stroke is being drawn.
 */
function step(from: Edit[], to: Edit[], bits: 'before' | 'after'): void {
  const edit = hasSession() && !stroke ? from.at(-1) : undefined;
  if (!edit) return showHistory();
  if (!maskReady(edit.id)) return sayNotReady(edit.id);
  to.push(from.pop()!);
  volumeOf(edit.id).write(edit.id, unpack(edit[bits], boxVoxels(edit.box)), edit.box);
  touched(edit.id);
  showHistory();
}
maskHistory.undo = () => step(past, future, 'before');
maskHistory.redo = () => step(future, past, 'after');

// The mask store and the list of the case ask before they replace or drop voxels, and the store tells when it did.
maskEdits.holds = (id) => !!useMaskEdit.getState().unsaved[id] || drawing(id) || sending?.id === id;
maskEdits.spare = (ids) => ids.find((id) => view().hiddenMasks[id] && id !== view().selectedSegmentation && !maskEdits.holds(id)) ?? null;
maskEdits.replaced = (id) => {
  // A segmentation that left the list was deleted, and its mask goes with it. When that was not done here, the user learns what became of the edits.
  const { unsaved, keeping } = useMaskEdit.getState();
  if (!row(id) && unsaved[id] && !keeping[id]) toast.warn(`“${names.get(id) ?? 'A segmentation'}” was deleted elsewhere`, { description: 'Your edits to it that were not stored yet are gone with it.' });
  names.delete(id);
  // Steps made on the earlier voxels would paste boxes of them into the new ones.
  past = past.filter((e) => e.id !== id);
  future = future.filter((e) => e.id !== id);
  if (drawing(id)) stroke = null;
  unanswered.delete(id);
  copies.delete(id);
  useMaskEdit.setState((s) => ({ counts: without(s.counts, id), unsaved: without(s.unsaved, id), conflicts: without(s.conflicts, id) }));
  publish();
  showHistory();
};

// --------------------------------------------------------------- operations

/** Replaces a mask by a computed one as a single undo step. Returns how many voxels were added and how many removed. */
export function replaceMask(id: string, label: string, mask: Uint8Array): { added: number; removed: number } {
  const volume = volumeOf(id);
  const before = volume.read(id);
  const { dims } = volume.grid;
  const min: Vec3 = [...dims];
  const max: Vec3 = [0, 0, 0];
  let added = 0;
  let removed = 0;
  for (let k = 0, at = 0; k < dims[2]; k++)
    for (let j = 0; j < dims[1]; j++)
      for (let i = 0; i < dims[0]; i++, at++) {
        if (before[at] === mask[at]) continue;
        if (mask[at]) added++;
        else removed++;
        min[0] = Math.min(min[0], i); min[1] = Math.min(min[1], j); min[2] = Math.min(min[2], k);
        max[0] = Math.max(max[0], i + 1); max[1] = Math.max(max[1], j + 1); max[2] = Math.max(max[2], k + 1);
      }
  if (!added && !removed) return { added, removed };
  const box = { min, max };
  const old = pack(volume.read(id, box));
  const next = new Uint8Array(boxVoxels(box));
  let o = 0;
  for (let k = min[2]; k < max[2]; k++) for (let j = min[1]; j < max[1]; j++) for (let i = min[0]; i < max[0]; i++) next[o++] = mask[i + dims[0] * (j + dims[1] * k)];
  volume.write(id, next, box);
  remember({ id, label, box, before: old, after: pack(next) });
  touched(id);
  return { added, removed };
}

/** The image values under a mask: those of its own series, in the frame that is shown. Null while they are not in memory; they are fetched then. */
export function imageValues(series: Series): ArrayLike<number> | null {
  const frame = frameOf(series);
  const image = session().images.peek(series.id, frame);
  if (!image) void session().images.load(series, frame).catch(() => undefined);
  return image?.volume.data ?? null;
}

/** Volume of one voxel of a mask in mL as it lies in the case: what the server answers and what a surface made from the mask measures. */
export function maskVoxelMl(segmentation: Pick<Segmentation, 'series_id'>): number {
  const series = findSeries(segmentation.series_id);
  return series ? voxelVolumeMl(series.affine, series.to_world) : 0;
}

export async function runMaskOperation(label: string, operation: MaskOperation): Promise<void> {
  const target = selectedSegmentation();
  if (!target) return void toast.info('Select a segmentation first.');
  const { id } = target;
  if (!maskReady(id)) return sayNotReady(id);
  const { dims, spacing } = volumeOf(id).grid;
  await busy(label, async () => {
    const opened = session();
    const before = volumeOf(id).read(id);
    // The user waits for it, and can stop it like every other calculation of this engine.
    const result = await opened.geometry.editMask(before, dims, spacing, operation);
    if (!stillOpen(opened)) return;
    if (!row(id)) return void toast.info(`Not applied: “${target.name}” was deleted while the operation ran`);
    // The slices are not blocked meanwhile. A result computed from other voxels than those that are here now would wipe out what changed them.
    if (!maskReady(id) || drawing(id) || !sameVoxels(volumeOf(id).read(id), before)) {
      return void toast.warn('Not applied: the mask was changed while the operation ran', { description: `Run “${label}” again on the mask as it is now.` });
    }
    if (!result && operation.kind === 'component-at') return void toast.info('The crosshair is not inside this mask.', { description: 'Choose Navigate and click the part on a slice first.' });
    if (!result) return void toast.info('Nothing to do', { description: operation.kind === 'interpolate' ? 'There are no empty slices between outlined ones in this direction.' : undefined });
    const change = replaceMask(id, label, result);
    // Where a mask is made smoother or smaller, whole parts can go. That is said, not left to be found.
    const gone = operation.kind === 'smooth' || operation.kind === 'erode' ? partsRemoved(before, result, dims) : 0;
    toast.success(`${label}: ${changeText(change, maskVoxelMl(target))}`, gone ? { description: `${plural(gone, 'separate part')} of the mask ${gone === 1 ? 'is' : 'are'} gone completely. Undo brings ${gone === 1 ? 'it' : 'them'} back.` } : undefined);
  });
}

/** Puts another mask together with the selected one. One of another series is brought onto these voxels; both series have to be aligned for that. */
export async function combineMasks(otherId: string, kind: MaskBoolean, label: string): Promise<void> {
  const [target, other] = [selectedSegmentation(), row(otherId)];
  const [series, from] = [findSeries(target?.series_id ?? null), findSeries(other?.series_id ?? null)];
  if (!target || !other || !series || !from) return void toast.info('Select a segmentation first.');
  const opened = session();
  await opened.masks.load(other, from).catch(() => undefined);
  if (!stillOpen(opened)) return;
  if (view().selectedSegmentation !== target.id) return void toast.info('Not applied: another segmentation was selected while this one was loading');
  if (!maskReady(otherId)) return sayNotReady(otherId);
  const voxels = volumeOf(otherId).read(otherId);
  if (from.id === series.id) return runMaskOperation(label, { kind, other: voxels });
  const grid = { dims: from.dims, fromTarget: multiply(gridOf(from).voxelFromWorld, gridOf(series).worldFromVoxel) };
  await runMaskOperation(`${label} “${other.name}” (${seriesName(from)})`, { kind, other: voxels, grid });
}
/** Keeps or removes the part of the selected mask that the crosshair is in. */
export async function partAtCrosshair(remove: boolean): Promise<void> {
  const series = findSeries(selectedSegmentation()?.series_id ?? null);
  if (!series) return void toast.info('Select a segmentation first.');
  const { dims, voxelFromWorld } = gridOf(series);
  const voxel = transformPoint(voxelFromWorld, view().cursor).map(Math.round);
  const inside = voxel.every((v, axis) => v >= 0 && v < dims[axis]);
  await runMaskOperation(remove ? 'Remove part' : 'Keep part', { kind: 'component-at', index: inside ? voxel[0] + dims[0] * (voxel[1] + dims[1] * voxel[2]) : -1, remove });
}

/** The slices of one kind as they are on screen, against the layers of voxels of an image: the axis the nearest layers are stacked along, and how many voxels the slices run out of them across a box. */
export function sliceDrift(series: Series, plane: SliceKind): { axis: Axis; voxels: number; inLayers: boolean } {
  return layerDrift(gridOf(series), sliceAxes(plane).normal);
}
/** Turns the slices so that those of one kind show whole layers of voxels of an image, with the crosshair on a voxel. */
export function alignSlices(series: Series, plane: SliceKind): void {
  const grid = gridOf(series);
  setView({ axes: gridAxes(grid.worldFromVoxel, ({ sagittal: 0, coronal: 1, axial: 2 } as const)[plane]), cursor: voxelCenterNear(grid, view().cursor) });
}
/**
 * Fills the slices between outlined ones of the selected mask. The filling works from layer to
 * layer of voxels, so it is refused where the slices on screen cut through the layers: an outline
 * drawn there lies in several of them, and nothing sensible lies between two such outlines. They
 * are still in the mask after the slices were aligned or straightened, so the outlines are checked, too.
 */
export async function interpolateMask(plane: SliceKind): Promise<void> {
  const target = selectedSegmentation();
  const series = findSeries(target?.series_id ?? null);
  if (!target || !series) return void toast.info('Select a segmentation first.');
  if (!maskReady(target.id)) return sayNotReady(target.id);
  const { axis, inLayers } = sliceDrift(series, plane);
  if (!inLayers) {
    return void toast.warn('Not filled: the slices on screen cut through the layers of this image', {
      description: 'Filling works from one layer of voxels to the next, and an outline drawn on such a slice can lie in several of them. Align the slices with the image, erase the outlines you drew before, and draw them again.',
      action: { label: 'Align slices', run: () => alignSlices(series, plane) },
    });
  }
  const volume = volumeOf(target.id);
  const box = volume.boundsOf(target.id);
  if (box && gapBetweenSteps(volume.read(target.id, box), boxSize(box), volume.grid.spacing, axis)) {
    return void toast.warn('Not filled: the outlines beside a gap look as if they were drawn on tilted slices', {
      description: 'Such an outline lies in several layers of the image, with a strip of it in each, and what would be filled between two strips is not the structure. Erase these outlines and draw them again on the slices as they are now.',
    });
  }
  await runMaskOperation('Interpolate', { kind: 'interpolate', axis });
}

// ------------------------------------------------------------------- saving

/** Whether something drawn here is not known to be stored. What is on its way counts: leaving the page would stop it. */
export function hasUnsavedMasks(): boolean {
  const { unsaved, keeping } = useMaskEdit.getState();
  return !!stroke?.box || sending !== null || Object.keys(unsaved).length > 0 || Object.keys(keeping).length > 0;
}
/** Masks whose edits can be sent now. The others wait for the user, or for the stored version the user chose. */
function sendable(): string[] {
  const { unsaved, conflicts, keeping, replacing } = useMaskEdit.getState();
  return Object.keys(unsaved).filter((id) => !(id in conflicts) && !keeping[id] && !replacing[id]);
}
function saveSoon(ms = 6000): void {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => void saveMasks(), ms);
}

/** What the state says about edits that are not stored: the last failure, or else the masks that wait for a decision. */
function publish(): void {
  const { unsaved, conflicts } = useMaskEdit.getState();
  // A failure is over when nothing is left that it kept from being stored.
  if (failure && !Object.keys(unsaved).some((id) => !(id in conflicts))) {
    failure = null;
    retry = 0;
  }
  const waiting = Object.keys(conflicts);
  const gone = waiting.some((id) => conflicts[id] === 'deleted');
  const refused = !waiting.length ? null
    : waiting.length > 1 ? `${waiting.length} segmentations were changed ${gone ? 'or deleted ' : ''}elsewhere in the meantime, so your edits to them cannot be stored in them. Select each in the list of segmentations to keep them as a new one or to discard them.`
    : `“${row(waiting[0])?.name ?? 'A segmentation'}” was ${gone ? 'deleted elsewhere or is no longer shared with you' : 'changed elsewhere in the meantime'}, so your edits to it cannot be stored in it. Select it in the list of segmentations to keep them as a new one or to discard them.`;
  const error = failure ?? refused;
  const shown = useMaskEdit.getState();
  if (shown.error !== error || shown.failure !== failure) useMaskEdit.setState({ error, failure });
}

/**
 * Stores every changed mask as a new version, except those the server refused: they wait for the
 * user. Resolves when the attempt is over; what could not be stored is still in `unsaved` then.
 */
export function saveMasks(): Promise<void> {
  // Whoever asks while an attempt runs gets one that includes the edits made since it began.
  if (running) return running.then(() => (running ? running : saveMasks()));
  running = attempt().finally(() => {
    running = null;
  });
  return running;
}
async function attempt(): Promise<void> {
  window.clearTimeout(timer);
  if (!hasSession()) return;
  const opened = session();
  if (stroke) return saveSoon(1500);
  const waiting = sendable();
  if (!waiting.length) return;
  useMaskEdit.setState({ saving: true });
  failure = null;
  for (const id of waiting) {
    // While the ones before it were on their way, a stroke can have begun on this one, or the user can have decided about it.
    if (drawing(id) || !sendable().includes(id)) continue;
    try {
      await storeMask(id);
    } catch (error) {
      if (!stillOpen(opened)) return;
      failure = error instanceof Error && error.message ? error.message : 'The mask was not saved.';
      // Without a connection the others would only wait for the same answer.
      if (!(error instanceof ApiError) || error.status === 0) break;
    }
    if (!stillOpen(opened)) return;
  }
  useMaskEdit.setState({ saving: false });
  publish();
  if (failure) saveSoon(Math.min(60_000, 4000 * 2 ** retry++));
  else {
    retry = 0;
    if (sendable().length) saveSoon();
  }
}

const uploadsOf = (id: string): PackedMask[] => {
  const sent = unanswered.get(id) ?? [];
  unanswered.set(id, sent);
  return sent;
};
const lastLabel = (id: string): string | undefined => past.findLast((e) => e.id === id)?.label;

/** Sends one mask. A refusal for good is recorded and not an error; everything else that fails is thrown, and the mask stays unsaved. */
async function storeMask(id: string): Promise<void> {
  const opened = session();
  const forget = () => useMaskEdit.setState(({ unsaved }) => ({ unsaved: without(unsaved, id) }));
  // The segmentation left the list, and its voxels with it: there is nothing to send.
  if (!row(id) || !maskLoaded(id)) return dropMaskEdits(id);
  // The version these voxels were loaded as or last stored as. The one in the list may be newer, and to send that would make the server replace it.
  const base = opened.masks.loadedVersion(id)!;
  const voxels = volumeOf(id).read(id);
  forget(); // edits made while this is on its way mark it again
  const mine: NonNullable<typeof sending> = { id, stored: null };
  sending = mine;
  try {
    const stored = await upload(id, voxels, base, lastLabel(id), uploadsOf(id));
    mine.stored = stored.version;
    // Deleted here in the meantime: it does not come back into the list.
    if (!stillOpen(opened) || !row(id)) return;
    unanswered.delete(id);
    opened.masks.markSaved(id, stored.version);
    // Over now: should somebody else have stored a newer version since, that one may take the place of this one.
    sending = null;
    putAnswer(stored);
  } catch (error) {
    if (!stillOpen(opened)) throw error;
    if (!row(id)) return;
    useMaskEdit.setState(({ unsaved }) => ({ unsaved: { ...unsaved, [id]: true } }));
    const refused = refusal(error);
    if (refused === null) throw error;
    useMaskEdit.setState(({ conflicts }) => ({ conflicts: { ...conflicts, [id]: refused } }));
  } finally {
    if (sending === mine) sending = null;
  }
}

/** Why something that needs the stored mask cannot be done now: it has edits the server does not have. Null when all of it is stored. */
export function editsNotStored(id: string): string | null {
  const { unsaved, conflicts, replacing } = useMaskEdit.getState();
  if (conflicts[id] === 'deleted') return 'It was deleted elsewhere in the meantime. Keep your edits as a new segmentation or discard them first.';
  if (id in conflicts) return 'A newer version of it was stored elsewhere in the meantime. Keep your edits as a new segmentation or discard them first.';
  if (!unsaved[id] && !drawing(id) && sending?.id !== id) return null;
  if (replacing[id]) return 'The stored version is still loading in their place. Try again in a moment.';
  return `${failure ?? 'They are still on their way to the server.'} Your edits are kept here. Try again in a moment.`;
}

// ---------------------------------------------- edits that the server refused

/** What takes the edits of a mask that the server refused, until the mask shows a stored version again */
const copies = new Map<string, Copy>();
const copyFor = (id: string): Copy => {
  const copy = copies.get(id) ?? noCopy();
  copies.set(id, copy);
  return copy;
};
/** The attempts to keep edits that are running, by mask */
const keeps = new Map<string, Promise<unknown>>();
/** Takes a copy that does not hold the edits out of the case and out of the list. One that holds them stays, and so does one that somebody worked in. */
async function tidyUp(copy: Copy): Promise<void> {
  const gone = await removeCopy(copy);
  if (!gone) return;
  removedHere.add(gone);
  // Strokes drawn in it a moment ago are kept: the user decides about them.
  if (row(gone) && !maskEdits.holds(gone)) dropSegmentation(gone);
}
/** Stores edits in a copy of their segmentation. When it fails, the error also says what the attempt left in the case. */
async function storeInCopy(source: Segmentation, voxels: Uint8Array, copy: Copy): Promise<Segmentation> {
  try {
    return await storeAsCopy(source, voxels, copy);
  } catch (error) {
    const { unknown } = copy;
    await tidyUp(copy).catch(() => undefined);
    // They arrived, and only the answer did not.
    if (unknown && !copy.unknown && copy.row && holdsAll(copy, voxels)) return copy.row;
    throw withLeftover(error, copy);
  }
}
/** Takes the segmentation that keeps edits into the list. A refresh can have put it there already, in a newer version. */
const putCopy = (kept: Segmentation): void => (row(kept.id) ? putAnswer(kept) : putSegmentation(kept));
/** For what is said when edits were kept: an earlier attempt may have left another copy. */
const besides = ({ lost }: Copy): string => (lost ? ` Another “${lost}” from an earlier attempt may be in the case, without your edits.` : '');

/**
 * Puts what the server holds in place of the edits of a mask. Nothing changes here before its
 * voxels have arrived. A segmentation that was deleted leaves the list: there is nothing to go back
 * to. 'closed' when the workstation was closed or the mask went away meanwhile.
 */
async function showStored(id: string): Promise<'shown' | 'deleted' | 'closed'> {
  const opened = session();
  try {
    const stored = await api.segmentations.get(id);
    const series = findSeries(stored.series_id);
    if (!stillOpen(opened) || !series || !(await opened.masks.replace(stored, series)) || !stillOpen(opened)) return 'closed';
    putAnswer(stored);
    redrawSlices();
    return 'shown';
  } catch (error) {
    if (!stillOpen(opened)) return 'closed';
    if (refusal(error) !== 'deleted') throw error;
    dropSegmentation(id);
    return 'deleted';
  }
}
/** Runs what brings a stored version of a mask here. Until it is over the mask takes no edits, and those it has are not sent. */
async function whileReplacing<R>(id: string, task: () => Promise<R>): Promise<R> {
  const opened = session();
  useMaskEdit.setState((s) => ({ replacing: { ...s.replacing, [id]: true } }));
  try {
    return await task();
  } finally {
    if (stillOpen(opened)) {
      useMaskEdit.setState((s) => ({ replacing: without(s.replacing, id) }));
      // Edits that are still here are stored as before.
      if (sendable().includes(id)) saveSoon();
    }
  }
}

/**
 * Keeps the edits the server refused: the mask as it is on screen becomes a new segmentation, and
 * this one goes back to what the server holds. Until that has worked, the edits stay here.
 */
export async function keepMaskAsNew(id: string): Promise<void> {
  const source = row(id);
  const { keeping, replacing } = useMaskEdit.getState();
  if (!source || !maskLoaded(id) || drawing(id) || keeping[id] || replacing[id]) return;
  const opened = session();
  const voxels = volumeOf(id).read(id);
  const copy = copyFor(id);
  useMaskEdit.setState((s) => ({ keeping: { ...s.keeping, [id]: true } }));
  const work = storeInCopy(source, voxels, copy);
  keeps.set(id, work);
  try {
    const stored = await work;
    // Closed meanwhile: `rescueEdits` says what became of them.
    if (!stillOpen(opened)) return;
    const title = `Your version is stored as “${stored.name}”`;
    putCopy(stored);
    if (view().selectedSegmentation === id) setView({ selectedSegmentation: stored.id });
    if (maskLoaded(id) && (drawing(id) || !sameVoxels(volumeOf(id).read(id), voxels))) return void toast.success(title, { description: `“${source.name}” was edited again since. Those edits are still there and not stored.${besides(copy)}` });
    try {
      const now = await whileReplacing(id, () => showStored(id));
      if (stillOpen(opened)) toast.success(title, { description: `${now === 'shown' ? `“${source.name}” shows the version that was stored elsewhere.` : `“${source.name}” was deleted elsewhere and is no longer in the list.`}${besides(copy)}` });
    } catch {
      toast.success(title, { description: `“${source.name}” still shows your edits, because the stored version could not be loaded. Discard them there to see it.${besides(copy)}` });
    }
  } catch (error) {
    if (stillOpen(opened)) toast.error(maskLoaded(id) ? 'Your edits were not stored as a new segmentation. They are still here' : `Your last edits to “${source.name}” were not stored`, error);
  } finally {
    if (keeps.get(id) === work) keeps.delete(id);
    if (stillOpen(opened)) useMaskEdit.setState((s) => ({ keeping: without(s.keeping, id) }));
  }
}

/**
 * The workspace closes with edits that could not be stored. They are sent once more, and what the
 * server refuses for good becomes a new segmentation. The user is told what became of them.
 */
function rescueEdits(): void {
  if (!hasSession()) return;
  // A stroke that is still being drawn counts as far as it got.
  endStroke('Last stroke');
  const { unsaved, conflicts, keeping, replacing } = useMaskEdit.getState();
  const underway = sending;
  for (const id of new Set([...Object.keys(unsaved), ...(underway ? [underway.id] : [])])) {
    const source = row(id);
    // Edits that a stored version is about to replace were given up, unless they are being kept.
    if (!source || !maskLoaded(id) || (replacing[id] && !keeping[id])) continue;
    const voxels = volumeOf(id).read(id);
    const base = session().masks.loadedVersion(id)!;
    const [label, sent, refused] = [lastLabel(id), uploadsOf(id), id in conflicts || keeping[id]];
    // A copy with strokes that are not stored either is not for these edits any more. Nobody knows of those strokes once this is closed.
    const earlier = copyFor(id);
    const copy = earlier.row && maskEdits.holds(earlier.row.id) ? noCopy() : earlier;
    // What is on its way already comes first: this goes on from it.
    const before = Promise.allSettled([underway?.id === id ? running : null, keeps.get(id)]);
    const store = async (): Promise<Segmentation> => {
      await before;
      if (refused) return storeInCopy(source, voxels, copy);
      try {
        return await upload(id, voxels, (underway?.id === id && underway.stored) || base, label, sent);
      } catch (error) {
        if (refusal(error) === null) throw error;
        return storeInCopy(source, voxels, copy);
      }
    };
    // Leaving the page would stop it.
    const stay = (event: BeforeUnloadEvent): void => event.preventDefault();
    window.addEventListener('beforeunload', stay);
    void store().then(
      (stored) => {
        if (hasSession() && useCase.getState().case?.id === stored.case_id) (stored.id === id ? putAnswer : putCopy)(stored);
        if (stored.id !== id) toast.info(`Your edits to “${source.name}” are stored as “${stored.name}”`, { description: `${copy.alone ? 'The segmentation itself was deleted elsewhere in the meantime.' : 'The segmentation itself was changed elsewhere in the meantime and holds that version.'}${besides(copy)}` });
      },
      (error: unknown) => toast.error(`Your last edits to “${source.name}” were not stored`, error),
    ).finally(() => window.removeEventListener('beforeunload', stay));
  }
}

/** Forgets the edits of a mask that are not stored, and loads nothing: for a segmentation that is deleted on purpose, or a workspace that is left without them. */
export function dropMaskEdits(id: string): void {
  maskEdits.replaced(id);
}
/** A segmentation that no longer exists leaves the list, with whatever of it was not stored. */
export function dropSegmentation(id: string): void {
  dropMaskEdits(id);
  useCase.setState((c) => ({ segmentations: c.segmentations.filter((other) => other.id !== id) }));
  if (view().selectedSegmentation === id) setView({ selectedSegmentation: null });
}

/** Changes the name or the color of a segmentation, in the list at once. */
export async function describeSegmentation(id: string, change: Partial<Pick<Segmentation, 'name' | 'color'>>): Promise<void> {
  const before = row(id);
  if (!before) return;
  const opened = session();
  putSegmentation({ ...before, ...change });
  try {
    const saved = await api.segmentations.update(id, change);
    if (stillOpen(opened)) putAnswer(saved);
  } catch (error) {
    if (!stillOpen(opened)) return;
    // Only what was changed here goes back: the row may name a newer version of the mask by now.
    const now = row(id);
    if (now) putSegmentation({ ...now, ...Object.fromEntries((Object.keys(change) as (keyof typeof change)[]).filter((key) => now[key] === change[key]).map((key) => [key, before[key]])) });
    toast.error('The change was not saved', error);
  }
}

/**
 * Drops the edits of one mask that are not stored and shows the stored version again. Nothing is
 * dropped before that one is here, or when it cannot be had. `asked` is the version the mask was
 * based on when the user was asked: what was stored since then is not dropped, and that is said.
 */
export async function discardMaskEdits(id: string, asked = session().masks.loadedVersion(id)): Promise<void> {
  const { replacing, keeping } = useMaskEdit.getState();
  if (replacing[id] || keeping[id] || !maskLoaded(id)) return;
  const opened = session();
  const { masks } = opened;
  const name = row(id)?.name ?? 'The segmentation';
  const back = 'Restore an earlier version to go back.';
  await whileReplacing(id, async () => {
    // What is on its way to the server can still get through.
    if (sending?.id === id) await running;
    if (!stillOpen(opened) || !maskLoaded(id)) return;
    const { unsaved, conflicts } = useMaskEdit.getState();
    if (!unsaved[id] && !(id in conflicts)) return void toast.info(`Your edits to “${name}” were stored in the meantime`, { description: back });
    const [base, sent, copy] = [masks.loadedVersion(id)!, uploadsOf(id), copyFor(id)];
    const dropped = volumeOf(id).read(id);
    const now = await showStored(id);
    if (now === 'closed') return;
    if (now === 'deleted') toast.info(`“${name}” was deleted elsewhere and is no longer in the list`);
    else {
      const stored = volumeOf(id).read(id);
      const came = sent.length && masks.loadedVersion(id)! > base ? packMask(stored) : null;
      // An upload got through since the user was asked, or one whose answer never came did arrive.
      if (base > (asked ?? base) || (came && sent.some((mask) => samePacked(mask, came)))) {
        if (sameVoxels(stored, dropped)) toast.info(`Your edits to “${name}” had been stored already`, { description: back });
        else toast.info(`Some of your edits to “${name}” had been stored already`, { description: `The later ones were discarded. ${back}` });
      }
    }
    await discardCopy(copy, name, dropped);
  });
}
/** Edits were given up: the copy that an attempt to keep them left behind goes as well. When it holds them after all, it stays, and the user hears of it. */
async function discardCopy(copy: Copy, name: string, dropped: Uint8Array): Promise<void> {
  const left = copy.row;
  // One that is known to hold edits was named when they were kept.
  if (!left || copy.holds) return;
  try {
    await tidyUp(copy);
  } catch {
    return void toast.warn(`“${left.name}” could not be deleted`, { description: `It was made to keep your edits to “${name}”${copy.unknown ? '. The server did not say whether it holds them.' : ' and does not hold them.'}` });
  }
  if (!copy.row || !copy.holds) return;
  if (useCase.getState().case?.id === copy.row.case_id) putCopy(copy.row);
  toast.info(holdsAll(copy, dropped) ? `Your edits to “${name}” are still in “${left.name}”` : `An earlier state of your edits to “${name}” is still in “${left.name}”`, { description: 'Storing them there had worked, although the answer did not arrive. Delete that segmentation if you do not need it.' });
}

/** Makes an earlier version the current one again and shows it. Refused while the mask has edits the server does not have: they would be based on the version before. */
export async function restoreMaskVersion(id: string, version: number): Promise<void> {
  const reason = editsNotStored(id) ?? (useMaskEdit.getState().replacing[id] ? 'Another version of it is still loading. Try again in a moment.' : null);
  if (reason) throw new Error(reason);
  const opened = session();
  const known = row(id)?.version ?? 0;
  await whileReplacing(id, async () => {
    let current: Segmentation;
    let failed: unknown = null;
    try {
      current = await api.segmentations.revert(id, version);
    } catch (error) {
      // Without an answer it can have worked all the same. Strokes on the version before would end in a conflict with that.
      const now = unsure(error) ? await api.segmentations.get(id).catch(() => null) : null;
      if (!now || now.version <= known) throw error;
      current = now;
      // The newer version can also be one that somebody else stored. It is shown, but it is not what was asked for.
      if (!(await sameVersion(id, version, now.version))) failed = error;
    }
    if (!stillOpen(opened) || !row(id)) return;
    putAnswer(current);
    const series = findSeries(current.series_id);
    // One that is not on the slices is loaded when it is shown.
    if (series && opened.masks.isLoaded(current)) {
      await opened.masks.load(current, series).catch((error: unknown) => !failed && stillOpen(opened) && toast.error('The restored version could not be loaded', error));
      redrawSlices();
    }
    if (failed) throw failed;
  });
}
/** Whether two stored versions have the same voxels. False when the server cannot be asked. */
async function sameVersion(id: string, a: number, b: number): Promise<boolean> {
  try {
    const [one, other] = await Promise.all([api.segmentations.mask(id, a), api.segmentations.mask(id, b)]);
    return sameVoxels(one, other);
  } catch {
    return false;
  }
}

/**
 * Volume of a mask in mL as it is on screen. While it holds edits, or is loaded in the version the
 * list names, the voxels are counted; otherwise the server's figure for that version stands.
 */
export function liveVolumeMl(segmentation: Segmentation): number {
  const { id, version, volume_ml } = segmentation;
  if (!hasSession() || !maskLoaded(id)) return volume_ml;
  // After a save the list can still name the version before it. What is on screen is newer then.
  if (session().masks.loadedVersion(id)! < version && !maskEdits.holds(id)) return volume_ml;
  return volumeOf(id).count(id) * maskVoxelMl(segmentation);
}
