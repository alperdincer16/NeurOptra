/**
 * Editing of segmentation masks: strokes and whole-mask operations with their own undo history,
 * stored on the server as new versions shortly after the user stops.
 *
 * Edits are never dropped without the user's word. Voxels with edits the server does not have are
 * not replaced by what the server has, and edits the server refuses can be kept as a new segmentation.
 */
import { create } from 'zustand';
import { toast } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Segmentation, Series, Vec3 } from '@/lib/api/types';
import { plural } from '@/lib/format';
import { changeText, voxelVolumeMl } from '@/lib/masks/measure';
import { pack, partsRemoved, unpack, type Axis } from '@/lib/masks/ops';
import { gridAxes, layerDrift, voxelCenterNear } from '@/lib/masks/slice';
import type { MaskOperation } from '@/lib/surgery/worker-ops';
import { boxVoxels, unionBox, type Box, type MaskVolume } from '../engine/mask-volume';
import { gridOf } from '../engine/volume';
import { hasSession, maskEdits, session } from '../session';
import { redrawSlices } from '../views/panes';
import { findSeries, putSegmentation, useCase } from './case';
import { maskHistory, useMaskHistory } from './history';
import { busy } from './operations';
import { setView, sliceAxes, view, type SliceKind } from './view';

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
  /** Masks with edits the server refused because it holds a newer version, with the number of that version. They are not sent again: the user decides. */
  conflicts: Record<string, number>;
  /** Masks that are being stored as a new segmentation */
  keeping: Record<string, true>;
}
const EMPTY: MaskEditState = { counts: {}, unsaved: {}, saving: false, error: null, failure: null, conflicts: {}, keeping: {} };
export const useMaskEdit = create<MaskEditState>(() => EMPTY);

let past: Edit[] = [];
let future: Edit[] = [];
let stroke: { id: string; box: Box | null; before: Uint8Array; volume: MaskVolume } | null = null;
let timer = 0;
let retry = 0;
/** The mask that is on its way to the server */
let sending: string | null = null;
/** The attempt to store that is running. Others wait for it. */
let running: Promise<void> | null = null;
/** Why the last attempt to store failed; null after one that worked */
let failure: string | null = null;
/** Uploads whose answer never came, so the server may hold them: the version they were based on and the voxels, packed */
const unconfirmed = new Map<string, { base: number; bits: Uint8Array }>();
/** Counts the edits of each mask, to tell whether one happened while something was on its way */
const edits = new Map<string, number>();
/** Names of the masks with edits, for what is said when one is gone from the list */
const names = new Map<string, string>();
const HISTORY_BYTES = 256e6;
const without = <V>(record: Record<string, V>, id: string): Record<string, V> => Object.fromEntries(Object.entries(record).filter(([key]) => key !== id));
const row = (id: string): Segmentation | undefined => useCase.getState().segmentations.find((s) => s.id === id);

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
  unconfirmed.clear();
  edits.clear();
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
export const maskReady = (id: string): boolean => [...session().masks.volumes.values()].some((v) => v.has(id)) && session().masks.loadedVersion(id) !== null;

/** Voxels of a mask were changed here: views read it again, and it is stored soon. */
function touched(id: string): void {
  edits.set(id, (edits.get(id) ?? 0) + 1);
  names.set(id, row(id)?.name ?? 'A segmentation');
  useMaskEdit.setState((s) => ({ counts: { ...s.counts, [id]: volumeOf(id).count(id) }, unsaved: { ...s.unsaved, [id]: true } }));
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
function restore(edit: Edit, bits: Uint8Array): void {
  volumeOf(edit.id).write(edit.id, unpack(bits, boxVoxels(edit.box)), edit.box);
  touched(edit.id);
  showHistory();
}
/** A step can be taken back or repeated only on the voxels it was made on. */
const fits = (edit: Edit): boolean => hasSession() && maskReady(edit.id);
maskHistory.undo = () => {
  past = past.filter(fits);
  const edit = past.pop();
  if (edit) {
    future.push(edit);
    restore(edit, edit.before);
  } else showHistory();
};
maskHistory.redo = () => {
  future = future.filter(fits);
  const edit = future.pop();
  if (edit) {
    past.push(edit);
    restore(edit, edit.after);
  } else showHistory();
};

// The mask store asks before it replaces or drops voxels, and tells when it did.
maskEdits.holds = (id) => !!useMaskEdit.getState().unsaved[id] || stroke?.id === id || sending === id;
maskEdits.spare = (ids) => ids.find((id) => view().hiddenMasks[id] && id !== view().selectedSegmentation && !maskEdits.holds(id)) ?? null;
maskEdits.replaced = (id) => {
  // A segmentation that left the list was deleted, and its mask goes with it. When that was not done here, the user learns what became of the edits.
  const lost = !row(id) && !!useMaskEdit.getState().unsaved[id];
  if (lost) toast.warn(`“${names.get(id) ?? 'A segmentation'}” was deleted elsewhere`, { description: 'Your edits to it that were not stored yet are gone with it.' });
  names.delete(id);
  // Steps made on the earlier voxels would paste boxes of them into the new ones.
  past = past.filter((e) => e.id !== id);
  future = future.filter((e) => e.id !== id);
  if (stroke?.id === id) stroke = null;
  unconfirmed.delete(id);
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
  const frame = Math.min(view().frame, series.frames - 1);
  const image = session().images.peek(series.id, frame);
  if (!image) void session().images.load(series, frame).catch(() => undefined);
  return image?.volume.data ?? null;
}

/** Volume of one voxel of a mask in mL, as the server measures it. */
export function maskVoxelMl(segmentation: Pick<Segmentation, 'series_id'>): number {
  const series = findSeries(segmentation.series_id);
  return series ? voxelVolumeMl(series.affine) : 0;
}

export async function runMaskOperation(label: string, operation: MaskOperation): Promise<void> {
  const target = selectedSegmentation();
  if (!target) return void toast.info('Select a segmentation first.');
  if (!maskReady(target.id)) return void toast.info('The mask is still loading.');
  const { dims, spacing } = volumeOf(target.id).grid;
  await busy(label, async () => {
    const before = volumeOf(target.id).read(target.id);
    const result = await session().background.editMask(before, dims, spacing, operation);
    if (!result) return void toast.info('Nothing to do', { description: operation.kind === 'interpolate' ? 'There are no empty slices between outlined ones in this direction.' : undefined });
    const change = replaceMask(target.id, label, result);
    // Where a mask is made smoother or smaller, whole parts can go. That is said, not left to be found.
    const gone = operation.kind === 'smooth' || operation.kind === 'erode' ? partsRemoved(before, result, dims) : 0;
    toast.success(`${label}: ${changeText(change, maskVoxelMl(target))}`, gone ? { description: `${plural(gone, 'separate part')} of the mask ${gone === 1 ? 'is' : 'are'} gone completely. Undo brings ${gone === 1 ? 'it' : 'them'} back.` } : undefined);
  });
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
 * drawn there lies in several of them, and nothing sensible lies between two such outlines.
 */
export async function interpolateMask(plane: SliceKind): Promise<void> {
  const target = selectedSegmentation();
  const series = findSeries(target?.series_id ?? null);
  if (!target || !series) return void toast.info('Select a segmentation first.');
  if (!maskReady(target.id)) return void toast.info('The mask is still loading.');
  const { axis, inLayers } = sliceDrift(series, plane);
  if (!inLayers) {
    return void toast.warn('Not filled: the slices on screen cut through the layers of this image', {
      description: 'Filling works from one layer of voxels to the next, and an outline drawn on such a slice need not lie in one layer. Align the slices with the image and draw the outlines on them.',
      action: { label: 'Align slices', run: () => alignSlices(series, plane) },
    });
  }
  await runMaskOperation('Interpolate', { kind: 'interpolate', axis });
}

// ------------------------------------------------------------------- saving

export const hasUnsavedMasks = (): boolean => Object.keys(useMaskEdit.getState().unsaved).length > 0;

/** What the state says about edits that are not stored: the last failure, or else the masks that wait for a decision. */
function publish(): void {
  const { unsaved, conflicts } = useMaskEdit.getState();
  // A failure is over when nothing is left that it kept from being stored.
  if (failure && !Object.keys(unsaved).some((id) => !(id in conflicts))) {
    failure = null;
    retry = 0;
  }
  const waiting = Object.keys(conflicts).map((id) => row(id)?.name ?? 'a segmentation');
  const refused = !waiting.length ? null
    : waiting.length === 1 ? `“${waiting[0]}” was changed elsewhere in the meantime, so your edits to it cannot be stored in it. Select it in the list of segmentations to keep them as a new one or to discard them.`
    : `${waiting.length} segmentations were changed elsewhere in the meantime, so your edits to them cannot be stored in them. Select each in the list of segmentations to keep them as a new one or to discard them.`;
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
  if (!hasSession() || useCase.getState().readOnly) return;
  if (stroke) {
    timer = window.setTimeout(() => void saveMasks(), 1500);
    return;
  }
  const waiting = () => {
    const { unsaved, conflicts, keeping } = useMaskEdit.getState();
    return Object.keys(unsaved).filter((id) => !(id in conflicts) && !keeping[id]);
  };
  if (!waiting().length) return;
  useMaskEdit.setState({ saving: true });
  failure = null;
  for (const id of waiting()) {
    try {
      await storeMask(id);
    } catch (error) {
      if (!hasSession()) return;
      failure = error instanceof Error && error.message ? error.message : 'The mask was not saved.';
      // Without a connection the others would only wait for the same answer.
      if (!(error instanceof ApiError) || error.status === 0) break;
    }
  }
  if (!hasSession()) return;
  useMaskEdit.setState({ saving: false });
  publish();
  if (failure) timer = window.setTimeout(() => void saveMasks(), Math.min(60_000, 4000 * 2 ** retry++));
  else retry = 0;
}

/** Sends one mask. A refusal because the server holds a newer version is recorded and not an error; everything else that fails is thrown, and the mask stays unsaved. */
async function storeMask(id: string): Promise<void> {
  const forget = () => useMaskEdit.setState(({ unsaved }) => ({ unsaved: without(unsaved, id) }));
  // A mask that was deleted, or whose voxels are no longer here, has nothing to send.
  if (!row(id) || !maskReady(id)) return forget();
  // The version these voxels were loaded as or last stored as. The one in the list may be newer, and to send that would make the server replace it.
  const base = session().masks.loadedVersion(id)!;
  const label = past.findLast((e) => e.id === id)?.label;
  const voxels = volumeOf(id).read(id);
  forget(); // edits made while this is on its way mark it again
  sending = id;
  try {
    const stored = await api.segmentations.saveMask(id, voxels, base, label);
    if (!hasSession()) return;
    unconfirmed.delete(id);
    session().masks.markSaved(id, stored.version);
    putSegmentation(stored);
  } catch (error) {
    if (!hasSession()) throw error;
    useMaskEdit.setState(({ unsaved }) => ({ unsaved: { ...unsaved, [id]: true } }));
    const current = error instanceof ApiError && error.status === 409 ? Number((error.body as { current_version?: unknown } | null)?.current_version) : NaN;
    if (Number.isNaN(current)) {
      // No answer, or one from a server in trouble: it may have stored the upload all the same.
      if (!(error instanceof ApiError) || error.status === 0 || error.status >= 500) unconfirmed.set(id, { base, bits: pack(voxels) });
      throw error;
    }
    if (await isOwnUpload(id, base, current)) {
      // The newer version is this very mask: it arrived, only the answer did not. Go on from it.
      unconfirmed.delete(id);
      session().masks.markSaved(id, current);
      sending = null;
      await api.segmentations.get(id).then((fresh) => hasSession() && putSegmentation(fresh), () => undefined);
      if (hasSession()) await storeMask(id);
      return;
    }
    useMaskEdit.setState(({ conflicts }) => ({ conflicts: { ...conflicts, [id]: current } }));
  } finally {
    if (sending === id) sending = null;
  }
}
/** Whether the version the server holds is an upload of ours whose answer never arrived. */
async function isOwnUpload(id: string, base: number, current: number): Promise<boolean> {
  const sent = unconfirmed.get(id);
  if (!sent || sent.base !== base) return false;
  const theirs = pack(await api.segmentations.mask(id, current));
  return theirs.length === sent.bits.length && theirs.every((byte, i) => byte === sent.bits[i]);
}

/** Why something that needs the stored mask cannot be done now: it has edits the server does not have. Null when all of it is stored. */
export function editsNotStored(id: string): string | null {
  const { unsaved, conflicts } = useMaskEdit.getState();
  if (id in conflicts) return 'A newer version of it was stored elsewhere in the meantime. Keep your edits as a new segmentation or discard them first.';
  if (unsaved[id] || stroke?.id === id || sending === id) return `${failure ?? 'They are still on their way to the server.'} Your edits are kept here. Try again in a moment.`;
  return null;
}

const KEPT_NOTE = 'Edits that could not be added to the segmentation they were made in';
/** Stores voxels as a new segmentation: a copy of the one they were drawn in, with them as its newest version. */
async function storeAsCopy(id: string, voxels: Uint8Array): Promise<Segmentation> {
  const copy = await api.segmentations.duplicate(id);
  try {
    return await api.segmentations.saveMask(copy.id, voxels, copy.version, KEPT_NOTE);
  } catch (error) {
    // Without the edits the copy would only repeat what the server has, under a name that promises more.
    await api.segmentations.remove(copy.id).catch(() => undefined);
    throw error;
  }
}

/**
 * Keeps the edits the server refused: the mask as it is on screen becomes a new segmentation, and
 * this one goes back to what the server holds. Until that has worked, the edits stay here.
 */
export async function keepMaskAsNew(id: string): Promise<void> {
  const source = row(id);
  if (!source || !maskReady(id) || stroke?.id === id || useMaskEdit.getState().keeping[id]) return;
  const voxels = volumeOf(id).read(id);
  const mark = edits.get(id) ?? 0;
  useMaskEdit.setState((s) => ({ keeping: { ...s.keeping, [id]: true } }));
  try {
    const copy = await storeAsCopy(id, voxels);
    const title = `Your version is stored as “${copy.name}”`;
    if (!hasSession() || useCase.getState().case?.id !== copy.case_id) return void toast.success(title);
    putSegmentation(copy);
    setView({ selectedSegmentation: copy.id });
    if ((edits.get(id) ?? 0) !== mark) return void toast.success(title, { description: `“${source.name}” was edited again since. Those edits are still there and not stored.` });
    try {
      await discardMaskEdits(id);
      toast.success(title, { description: `“${source.name}” shows the version that was stored elsewhere.` });
    } catch {
      toast.success(title, { description: `“${source.name}” still shows your edits, because the stored version could not be loaded. Discard them there to see it.` });
    }
  } catch (error) {
    toast.error('Your edits were not stored as a new segmentation. They are still here', error);
  } finally {
    useMaskEdit.setState((s) => ({ keeping: without(s.keeping, id) }));
  }
}

/**
 * The workspace closes with edits that could not be stored. They are sent once more, and what the
 * server refuses because it holds a newer version becomes a new segmentation. The user is told
 * what became of them.
 */
function rescueEdits(): void {
  if (!hasSession() || useCase.getState().readOnly) return;
  const { unsaved, conflicts } = useMaskEdit.getState();
  for (const id of Object.keys(unsaved)) {
    const source = row(id);
    if (!source || !maskReady(id)) continue;
    const voxels = volumeOf(id).read(id);
    const base = session().masks.loadedVersion(id)!;
    const label = past.findLast((e) => e.id === id)?.label;
    const direct = () => api.segmentations.saveMask(id, voxels, base, label).catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 409) return storeAsCopy(id, voxels);
      throw error;
    });
    void (id in conflicts ? storeAsCopy(id, voxels) : direct()).then(
      (stored) => {
        if (useCase.getState().case?.id === stored.case_id) putSegmentation(stored);
        if (stored.id !== id) toast.info(`Your edits to “${source.name}” are stored as “${stored.name}”`, { description: 'The segmentation itself was changed elsewhere in the meantime and holds that version.' });
      },
      (error: unknown) => toast.error(`Your last edits to “${source.name}” were not stored`, error),
    );
  }
}

/** Forgets the edits of a mask that are not stored, and loads nothing: for a segmentation that is deleted on purpose. */
export function dropMaskEdits(id: string): void {
  maskEdits.replaced(id);
}

/** Drops the edits of one mask that are not stored and loads the stored version again. Nothing is dropped when the server cannot be reached. */
export async function discardMaskEdits(id: string): Promise<void> {
  let segmentation: Segmentation;
  try {
    segmentation = await api.segmentations.get(id);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404 || !hasSession()) throw error;
    // It was deleted elsewhere: there is no stored version to go back to, and it leaves the list.
    const name = row(id)?.name;
    dropMaskEdits(id);
    useCase.setState((c) => ({ segmentations: c.segmentations.filter((other) => other.id !== id) }));
    if (view().selectedSegmentation === id) setView({ selectedSegmentation: null });
    if (name) toast.info(`“${name}” was deleted elsewhere and is no longer in the list`);
    return;
  }
  if (!hasSession()) return;
  maskEdits.replaced(id);
  session().masks.markSaved(id, -1);
  putSegmentation(segmentation);
  const series = findSeries(segmentation.series_id);
  if (series) await session().masks.load(segmentation, series);
  redrawSlices();
}

/**
 * Volume of a mask in mL as it is on screen. While it holds edits, or is loaded in the version the
 * list names, the voxels are counted; otherwise the server's figure for that version stands.
 */
export function liveVolumeMl(segmentation: Segmentation): number {
  const { id } = segmentation;
  if (!hasSession() || !maskReady(id)) return segmentation.volume_ml;
  if (session().masks.loadedVersion(id) !== segmentation.version && !maskEdits.holds(id)) return segmentation.volume_ml;
  return volumeOf(id).count(id) * maskVoxelMl(segmentation);
}
