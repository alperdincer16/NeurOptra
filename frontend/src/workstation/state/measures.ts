/** Size and quality of surfaces, computed once per version in the background. */
import { useEffect } from 'react';
import { create } from 'zustand';
import { toast } from '@/components/ui';
import type { MeshVersion, PlanData, PlanStage, StageObject } from '@/lib/api/types';
import { formatVolume } from '@/lib/format';
import type { MeshQuality } from '@/lib/geometry/contract';
import { transformMesh, type MeshData } from '@/lib/geometry/mesh';
import { IDENTITY } from '@/lib/vec';
import { live, type HeatMap } from '../engine/live';
import { hasSession, session, type MeshStore } from '../session';
import { redrawScenes } from '../views/panes';
import { useCase } from './case';
import { finalId } from './ids';
import { baseVersion } from './operations';
import { onFinalIds, planData, stageObjectOf, usePlan } from './plan';
import { isReshaped, referencedIds } from './plan-data';
import { reasonOf } from './surfaces';
import { nameOf, tumorsLeft, type Part, type TumorsLeft } from './tissue';
import { useView, view } from './view';

export interface Size {
  areaMm2: number;
  volumeMm3: number | null;
  /**
   * What is wrong in the volume: taken off it gives the space inside the surface. Not 0 when parts are inside out, and
   * when the server has counted more than once what parts share. Missing until it was looked for
   */
  overlapMm3?: number;
  /** Parts are inside out and subtract from the volume */
  insideOut?: boolean;
  /** What parts of the surface share, where the volume counts it once. An estimate */
  sharedMm3?: number;
  /** What cavities share or have outside of the surface, where the volume allows for it. An estimate */
  sharedCavityMm3?: number;
  /** What the server has taken off the volume because of both */
  takenOffMm3?: number;
  /** The volume was measured here. The server gives none for a closed surface whose parts share edges */
  onlyHere?: boolean;
}
export interface DeviationResult { versionId: string; referenceId: string; maxMm: number; meanMm: number; p95Mm: number; perVertex: Float32Array }
interface MeasureState {
  sizes: Record<string, Size>;
  /** Why a size could not be computed, by the keys of `sizes`. `missing`: the surface could not be loaded. Once it is in memory it is measured */
  failed: Record<string, { reason: string; missing: Placed | null }>;
  quality: Record<string, MeshQuality>;
  deviation: DeviationResult | null;
  heat: boolean;
}
export const useMeasures = create<MeasureState>(() => ({ sizes: {}, failed: {}, quality: {}, deviation: null, heat: false }));
export const resetMeasures = (): void => {
  running.clear();
  useMeasures.setState({ sizes: {}, failed: {}, quality: {}, deviation: null, heat: false }, true);
  live.heat = null;
};

onFinalIds((map) => {
  const keys = <T,>(record: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(record).map(([key, value]) => { const [id, ...rest] = key.split('|'); return [[map.get(id) ?? id, ...rest].join('|'), value]; }));
  // What failed is asked for again under its new id.
  useMeasures.setState((s) => ({ sizes: keys(s.sizes), failed: {}, quality: keys(s.quality), deviation: s.deviation && { ...s.deviation, versionId: map.get(s.deviation.versionId) ?? s.deviation.versionId, referenceId: map.get(s.deviation.referenceId) ?? s.deviation.referenceId } }));
  if (live.heat) showHeat();
});

const running = new Set<string>();
/** Rigid movements keep the size; scaled objects are measured as they are shown. */
const scaled = (m: number[]): boolean => {
  const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);
  return Math.abs(det - 1) > 1e-6 || [0, 4, 8].some((c) => Math.abs(Math.hypot(m[c], m[c + 1], m[c + 2]) - 1) > 1e-6);
};
/** By how much a transform changes volumes: nothing for a movement, as the report counts it. */
export function volumeScale(m: number[]): number {
  const det = Math.abs(m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]));
  return Math.abs(det - 1) < 1e-6 ? 1 : det;
}
type Placed = Pick<StageObject, 'version_id' | 'transform'>;
/**
 * A flap as it was cut, whose size is given: the fold stretches one side of it and changes its volume.
 * Null for what is no flap, and for a flap whose folded shape an operation has changed since.
 */
export function beforeFolding(object: StageObject, { stages }: PlanData = planData()): Placed | null {
  return object.flap && !isReshaped(stages, object.version_id) ? { version_id: object.flap.rest_version_id, transform: object.transform } : null;
}
const sizeKey = (o: Placed): string => (scaled(o.transform) ? `${o.version_id}|${o.transform.map((v) => v.toFixed(5)).join(',')}` : o.version_id);

/** Known size of a surface, without starting to compute it. The server measured what it stores. */
export function sizeOf(object: Placed, sizes = useMeasures.getState().sizes): Size | null {
  const known = sizes[sizeKey(object)];
  if (known || scaled(object.transform)) return known ?? null;
  for (const mesh of useCase.getState().meshes) {
    const version = [mesh.current_version, mesh.original_version].find((v) => v.id === object.version_id);
    if (version && version.sha256) return fromVersion(version);
  }
  return null;
}
export function fromVersion({ area_cm2, volume_ml, quality }: Pick<MeshVersion, 'area_cm2' | 'volume_ml' | 'quality'>): Size {
  const shared = quality?.overlap_mm3;
  return { areaMm2: area_cm2 * 100, volumeMm3: volume_ml === null ? null : volume_ml * 1000, ...(typeof shared === 'number' && { takenOffMm3: shared }) };
}
/** Whether the surface was examined here. */
export const isComplete = (size: Size | null): boolean => size !== null && size.overlapMm3 !== undefined;

/**
 * What is still wrong in a volume of the server that had to lose `shared` and has lost `takenOff`. Both are estimates,
 * and the grid here can miss what the server found. So a small difference between them is none.
 */
const stillCounted = (shared: number, { volumeMm3, takenOffMm3: takenOff = 0 }: Size): number =>
  takenOff && Math.abs(shared - takenOff) < Math.max(0.1 * Math.abs(takenOff), (volumeMm3 ?? 0) / 1000) ? 0 : shared - takenOff;

/** Why the size of an object is not known. Null while it is being loaded or measured. */
export const whyNotMeasured = (object: Placed, failed = useMeasures.getState().failed): string | null => failed[sizeKey(object)]?.reason ?? null;
const setFailure = (key: string, failure: MeasureState['failed'][string] | null): void => {
  const { [key]: before, ...failed } = useMeasures.getState().failed;
  if (before || failure) useMeasures.setState({ failed: failure ? { ...failed, [key]: failure } : failed });
};
const followed = new WeakSet<MeshStore>();
/** Measures what could not be loaded as soon as it is there: whatever else shows or measures the surface can have asked for it again. */
function follow(meshes: MeshStore): void {
  if (followed.has(meshes)) return;
  followed.add(meshes);
  meshes.subscribe(() => Object.values(useMeasures.getState().failed).forEach(({ missing }) => missing && meshes.exact(missing.version_id) && void measureObject(missing)));
}

/** Computes what is not known yet about the size of an object. */
export async function measureObject(object: Placed): Promise<Size | null> {
  const known = sizeOf(object);
  const key = sizeKey(object);
  if (isComplete(known) || running.has(key) || !hasSession()) return known;
  running.add(key);
  setFailure(key, null);
  const { meshes, background, signal } = session();
  try {
    // Versions of other steps may not be in memory.
    const data = meshes.exact(object.version_id) ?? (await meshes.load({ id: object.version_id, triangle_count: 0 }, 2));
    const measured = await background.measure(scaled(object.transform) ? transformMesh(data, object.transform) : data);
    // The figures of the server stay. They count what parts share once as well, unless the server could not tell.
    const { overlapMm3, insideOut, sharedMm3, sharedCavityMm3 } = measured;
    const wrong = known ? stillCounted(sharedMm3 - sharedCavityMm3, known) : 0;
    const size = known?.volumeMm3 === null ? { ...measured, areaMm2: known.areaMm2, onlyHere: measured.volumeMm3 !== null }
      : known ? { ...known, overlapMm3: overlapMm3 + wrong, insideOut, ...(!wrong && { sharedMm3, sharedCavityMm3 }) } : measured;
    useMeasures.setState((s) => ({ sizes: { ...s.sizes, [key]: size } }));
    return size;
  } catch (error) {
    if (!signal.aborted) {
      setFailure(key, { reason: reasonOf(error, 'The surface could not be measured.'), missing: meshes.exact(object.version_id) ? null : object });
      follow(meshes);
    }
    return known;
  } finally {
    running.delete(key);
  }
}
/** Size of an object, computed when it is not known yet. */
export function useSize(object: Placed | null): Size | null {
  const sizes = useMeasures((s) => s.sizes);
  const size = object ? sizeOf(object, sizes) : null;
  const complete = isComplete(size);
  useEffect(() => {
    if (object && !complete) void measureObject(object);
  }, [object, complete]);
  return size;
}

/** Whether a volume would be another figure with so much more or less. */
const isSeen = (volumeMm3: number | null, mm3: number): boolean => volumeMm3 !== null && formatVolume(volumeMm3) !== formatVolume(volumeMm3 - mm3);
/** Whether the volume is another figure than the space inside the surface. */
export const isInexact = ({ volumeMm3, overlapMm3 = 0 }: Size): boolean => isSeen(volumeMm3, overlapMm3);

/** Whether the area includes walls that parts have inside of each other, or between each other where they share edges. The first cut takes them out. */
export const hasWallsInside = ({ sharedMm3 = 0, sharedCavityMm3 = 0, takenOffMm3, overlapMm3 = 0, insideOut, onlyHere }: Size): boolean =>
  !!onlyHere || (takenOffMm3 === undefined ? sharedMm3 > 0 || sharedCavityMm3 > 0 : takenOffMm3 !== 0) || (overlapMm3 !== 0 && !insideOut);

/** What to say next to a volume about parts that overlap or are inside out, as far as that changes the figure: what changes it most comes first. Only with `isInexact` something is wrong. */
export function overlapNote({ volumeMm3, overlapMm3 = 0, insideOut, sharedMm3 = 0, sharedCavityMm3 = 0 }: Size): string | null {
  const about = (mm3: number): string => `about ${Math.abs(mm3) < 10 ? `${Math.abs(mm3).toFixed(1)} mm³` : formatVolume(Math.abs(mm3))}`;
  const wrong = insideOut ? 'Parts of this surface are inside out, or cavities lie largely outside of it. They subtract from the volume. If they are parts, use Repair to turn them the right way.'
    : overlapMm3 > 0 ? `Parts of this surface overlap: ${about(overlapMm3)} counts more than once in the volume.`
    : `Cavities of this surface overlap or reach out of it: the volume is ${about(overlapMm3)} too small.`;
  const notes: [number, string][] = [
    [overlapMm3, wrong],
    [sharedMm3, `Parts of this surface overlap by ${about(sharedMm3)}. This space is counted once.`],
    [sharedCavityMm3, `Cavities of this surface overlap or reach out of it by ${about(sharedCavityMm3)}. The volume takes this into account.`],
  ];
  return notes.filter(([mm3]) => isSeen(volumeMm3, mm3)).sort(([a], [b]) => Math.abs(b) - Math.abs(a)).map(([, text]) => text).join(' ') || null;
}

// ---------------------------------------------------------- extent of resection

export interface Resection {
  /** The tumor, or the first of several that one surface holds together */
  meshId: string;
  /** The others of them: they cannot be told apart */
  joined?: string[];
  name: string;
  color: string;
  /** The tumor as the first step of the plan shows it. Null while a volume is being computed or cannot be determined */
  originalMm3: number | null;
  residualMm3: number | null;
  /** 0..1 */
  extent: number | null;
  /** The first step shows another surface of the tumor than the case has now, so the original is not the current reconstruction */
  replaced: boolean;
  /** Parts of the tumor are inside out, or overlap and count more than once, so that original or residual is not the space inside it */
  overlapping: boolean;
  /** What to say of a tumor that was resized by hand, in this step or before */
  resized?: string;
  /** Why it is not known how much of it is left */
  unknown?: string;
  /** A volume was measured here, and the server gives none for that surface */
  onlyHere?: boolean;
  /** A volume lacks because its surface is open */
  open?: boolean;
  /** Surfaces that have to be measured for figures that lack */
  lacking?: Placed[];
}
/** Said with original and extent of a tumor that is marked as `replaced`, and with the figures of such a plan in the comparison. */
export const REPLACED_NOTICE = 'The first step of this plan shows another tumor surface than the case has now. Original and extent of resection refer to the surface in the first step.';
/** Said with the original when the plan starts with a model of what a simulated surgery has left, and with no reconstructed tumor. */
export const SIMULATED_START_NOTICE = 'This plan starts with a model of a simulated surface. The original volume is that of this surface, not of the reconstructed tumor.';
/** Said with original, residual and extent of a tumor that is marked as `overlapping`. */
export const OVERLAP_NOTICE = 'Parts of this tumor surface overlap or are inside out. Its volumes are not exact, and neither is the extent of resection.';
/** Said with original, residual and extent of a tumor that is marked as `onlyHere`. */
export const ONLY_HERE_NOTICE = 'Parts of this tumor surface share edges. Its volumes were measured here. The report and the comparison of plans give no extent of resection for it. “Rebuild closed” makes one closed surface of its parts.';
/** Said with a tumor of which the original, the residual or both lack because of an open surface. */
export const OPEN_NOTICE = 'A surface of this tumor is open, and an open surface has no volume. “Fill holes” closes it.';
/** Said with original, residual and extent of a tumor that was resized by hand. */
export const RESIZED_NOTICE = 'This tumor was resized by hand, which is no resection. Original and residual volume are given in the size that was reconstructed.';
/** Whether figures of a tumor leave out that somebody has resized it by hand: in the step, or before an operation. */
export const isResized = ({ start, left }: TumorsLeft): boolean =>
  [...(start ?? []), ...(left ?? [])].some(({ scale }) => scale !== 1) || (left ?? []).some(({ object }) => volumeScale(object.transform) !== 1);
/** What is gone of a volume, 0..1. What joining and moving a surface rounds off is not. */
export function shareGone(original: number, residual: number): number {
  const share = Math.min(1, Math.max(0, 1 - residual / original));
  return share < 1e-5 ? 0 : share;
}

/**
 * Reconstructed tumors, with what is left of them in a step, see `tumorsLeft`. The original is what
 * the plan started from, the surface in its first step; the report and the comparison of plans use
 * the same one, so the three agree for a plan whose tumor was rebuilt or corrected elsewhere since.
 * All figures are in the size that was reconstructed: a tumor that somebody has made smaller by hand
 * is not resected. `needed` and `unread` are what has to be measured and read for figures that lack.
 */
export function resections(data: PlanData, stage: PlanStage, sizes: Record<string, Size>): { rows: Resection[]; needed: Placed[] } & Pick<ReturnType<typeof tumorsLeft>, 'unread' | 'leftOut'> {
  const needed: Placed[] = [];
  const sized = ({ object }: Part, lacking: Placed[]): Size | null => {
    const reconstructed = { ...object, transform: IDENTITY };
    const size = sizeOf(reconstructed, sizes);
    if (!isComplete(size)) {
      needed.push(reconstructed);
      if (size?.volumeMm3 == null) lacking.push(reconstructed);
    }
    return size;
  };
  const { groups, unread, leftOut } = tumorsLeft(data, stage, useCase.getState().meshes);
  const rows = groups.map((group): Resection => {
    const { tumors: [tumor, ...others], start, left, why } = group;
    const lacking: Placed[] = [];
    const [began, remain] = [start, left].map((parts) => parts && parts.map((part) => ({ size: sized(part, lacking), scale: part.scale })));
    const total = (parts: typeof began): number | null =>
      parts && parts.reduce<number | null>((sum, { size, scale }) => (sum === null || size?.volumeMm3 == null ? null : sum + size.volumeMm3 / scale), 0);
    const [originalMm3, residualMm3] = [total(began), total(remain)];
    const measured = [...(began ?? []), ...(remain ?? [])].flatMap(({ size }) => size ?? []);
    const first = (meshId: string) => data.stages[0].objects.find((o) => o.mesh_id === meshId);
    return {
      meshId: tumor.id, joined: others.length ? others.map((mesh) => mesh.id) : undefined, name: nameOf(group), color: first(tumor.id)?.color ?? tumor.color,
      originalMm3, residualMm3, extent: originalMm3 && residualMm3 !== null ? shareGone(originalMm3, residualMm3) : null,
      replaced: [tumor, ...others].some(({ id }) => {
        const [shown, current] = [first(id), baseVersion(id)];
        return !!shown && current !== null && finalId(current) !== finalId(shown.version_id);
      }),
      overlapping: measured.some(isInexact),
      ...(why ? { unknown: why } : isResized(group) && { resized: RESIZED_NOTICE }),
      ...(measured.some(({ onlyHere }) => onlyHere) && { onlyHere: true }),
      ...(measured.some((size) => isComplete(size) && size.volumeMm3 === null) && { open: true }),
      ...(lacking.length > 0 && { lacking }),
    };
  });
  return { rows, needed, unread, leftOut };
}

// --------------------------------------------------------------- deviation

/** Exact geometry of a version to look at now. A hidden structure may not have been loaded yet. */
const surface = (versionId: string): Promise<MeshData> => session().meshes.load({ id: versionId, triangle_count: 0 }, 0);

/** Difference between what is shown and a reference version of the same structure. */
export async function compareWith(meshId: string, referenceId: string): Promise<void> {
  const object = stageObjectOf(meshId);
  if (!object) return;
  const { background, signal } = session();
  try {
    const reference = await surface(referenceId);
    const now = await surface(object.version_id);
    // Compared in the coordinates of the patient: moving a structure is a deviation, too.
    const { maxMm, meanMm, p95Mm, perVertex } = await background.deviation(scaled(object.transform) || object.transform.some((v, i) => v !== (i % 5 ? 0 : 1)) ? transformMesh(now, object.transform) : now, reference);
    if (signal.aborted) return; // another case can be open by now
    useMeasures.setState({ deviation: { versionId: object.version_id, referenceId, maxMm, meanMm, p95Mm, perVertex }, heat: true });
    showHeat();
    dropHeat(); // Something else may have been chosen meanwhile.
  } catch (error) {
    if (!signal.aborted) toast.error('The versions could not be compared', error);
  }
}
/** Colors belong to the structure that was compared: they go when another one is chosen, and when the plan has lost one of the two versions. */
function dropHeat(): void {
  const { heat, deviation } = useMeasures.getState();
  if (!heat || !deviation) return;
  const { data, corrected } = usePlan.getState().document;
  const [shown, reference] = [deviation.versionId, deviation.referenceId].map(finalId);
  const compared = data.stages.flatMap((stage) => stage.objects).find((o) => o.version_id === shown);
  const chosen = view().selectedMesh;
  // What the server has stays in the list of versions, also when no step refers to it.
  const listed = !reference.startsWith('local-') || referencedIds(data).versions.has(reference) || Object.values(corrected).includes(reference);
  if (!compared || !listed || (chosen && finalId(chosen) !== compared.mesh_id)) showHeat(false);
}
useView.subscribe((now, before) => void (now.selectedMesh !== before.selectedMesh && dropHeat()));
usePlan.subscribe((now, before) => void (now.document !== before.document && dropHeat()));
/** Tolerance above which a change counts as clinically relevant and is pointed out. */
export const TOLERANCE_MM = 1;
/** Distance at which the colors are full. */
export const heatScale = ({ p95Mm }: Pick<DeviationResult, 'p95Mm'>): number => Math.max(TOLERANCE_MM, p95Mm * 1.5);
export function showHeat(on = useMeasures.getState().heat): void {
  const { deviation } = useMeasures.getState();
  useMeasures.setState({ heat: on });
  const map: HeatMap | null = on && deviation
    ? { versionId: deviation.versionId, values: deviation.perVertex, range: [heatScale(deviation), TOLERANCE_MM], title: 'Distance to the reference in mm' }
    : null;
  live.heat = map;
  redrawScenes();
}
