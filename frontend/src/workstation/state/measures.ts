/** Size and quality of surfaces, computed once per version in the background. */
import { useEffect } from 'react';
import { create } from 'zustand';
import { toast } from '@/components/ui';
import type { Mesh, MeshVersion, PlanData, PlanStage, StageObject } from '@/lib/api/types';
import { formatVolume } from '@/lib/format';
import type { MeshQuality } from '@/lib/geometry/contract';
import { transformMesh, type MeshData } from '@/lib/geometry/mesh';
import { IDENTITY } from '@/lib/vec';
import { live, type HeatMap } from '../engine/live';
import { hasSession, session } from '../session';
import { redrawScenes } from '../views/panes';
import { tissueOf } from './anatomy';
import { useCase } from './case';
import { finalId } from './ids';
import { baseVersion } from './operations';
import { onFinalIds, planData, stageObjectOf, usePlan } from './plan';
import { referencedIds } from './plan-data';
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
}
export interface DeviationResult { versionId: string; referenceId: string; maxMm: number; meanMm: number; p95Mm: number; perVertex: Float32Array }
interface MeasureState {
  sizes: Record<string, Size>;
  quality: Record<string, MeshQuality>;
  deviation: DeviationResult | null;
  heat: boolean;
}
export const useMeasures = create<MeasureState>(() => ({ sizes: {}, quality: {}, deviation: null, heat: false }));
export const resetMeasures = (): void => {
  running.clear();
  useMeasures.setState({ sizes: {}, quality: {}, deviation: null, heat: false }, true);
  live.heat = null;
};

onFinalIds((map) => {
  const keys = <T,>(record: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(record).map(([key, value]) => { const [id, ...rest] = key.split('|'); return [[map.get(id) ?? id, ...rest].join('|'), value]; }));
  useMeasures.setState((s) => ({ sizes: keys(s.sizes), quality: keys(s.quality), deviation: s.deviation && { ...s.deviation, versionId: map.get(s.deviation.versionId) ?? s.deviation.versionId, referenceId: map.get(s.deviation.referenceId) ?? s.deviation.referenceId } }));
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
/**
 * An operation takes a tumor as it is shown, and what it leaves has that size. By how much each surface that the plan
 * shows of a tumor and its parts (`family`) is larger than it was reconstructed, because somebody had resized it by hand
 * before an operation. Null where the plan does not tell.
 */
export function resizedBefore({ stages }: PlanData, meshes: Mesh[], family: ReadonlySet<string>): (versionId: string) => number | null {
  const placed = stages.flatMap((stage) => [...stage.objects, ...stage.operations.flatMap((operation) => operation.hand ?? [])]);
  if (!placed.some((o) => family.has(o.mesh_id) && o.transform && volumeScale(o.transform) !== 1)) return () => 1;
  const known = new Map<string, number | null>(meshes.flatMap((m) => m.reconstruction_ids.map((id) => [id, 1] as const)));
  for (const first of stages[0].objects) known.set(first.version_id, 1);
  // What no step has made can come from another size.
  const made = (versionId: string): number | null => known.get(versionId) ?? null;
  const parents = new Map(meshes.map((m) => [m.id, m.parent_mesh_id]));
  for (const [i, stage] of stages.entries()) {
    if (!i) continue;
    const base = stages.find((s) => s.id === stage.based_on?.stage_id) ?? stages[i - 1];
    // A size that was changed since is not the one that the operations found.
    const isSame = !stage.based_on || stage.based_on.updated_at === base.updated_at;
    const shown = new Map(base.objects.map((o) => {
      const scale = volumeScale(o.transform);
      return [o.mesh_id, { made: made(o.version_id), scale: isSame || scale === 1 ? scale : null }];
    }));
    for (const { hand, changes } of stage.operations) {
      for (const { mesh_id, reconstruction, version_id, transform } of hand ?? []) {
        if (reconstruction || version_id) shown.set(mesh_id, { made: version_id ? made(version_id) : 1, scale: 1 });
        const now = shown.get(mesh_id);
        if (now && transform) shown.set(mesh_id, { ...now, scale: volumeScale(transform) });
      }
      const sizeNow = (meshId = ''): number | null => {
        const now = shown.get(meshId);
        return now?.made != null && now.scale !== null ? now.made * now.scale : null;
      };
      const [left, gone] = [true, false].map((stays) => changes.filter((c) => family.has(c.mesh_id) && !!c.after_version_id === stays));
      // A part is as large as what it comes from. Parts that are joined have one size only if it was the same.
      const sizes = left.map((c) => [c.before_version_id ? c.mesh_id : (parents.get(c.mesh_id) ?? ''), ...gone.map((other) => other.mesh_id)].map(sizeNow));
      for (const [k, { mesh_id, after_version_id }] of left.entries()) {
        const [size] = sizes[k];
        const result = size !== null && sizes[k].every((other) => other !== null && Math.abs(other / size - 1) < 1e-6) ? size : null;
        known.set(after_version_id!, result);
        shown.set(mesh_id, { made: result, scale: 1 });
      }
    }
  }
  return made;
}
type Placed = Pick<StageObject, 'version_id' | 'transform'>;
/**
 * A flap as it was cut, whose size is given: the fold stretches one side of it and changes its volume.
 * Null for what is no flap, and for a flap whose folded shape an operation has changed since.
 */
export function beforeFolding(object: StageObject, { stages }: PlanData = planData()): Placed | null {
  const reshaped = (stage: PlanStage) => stage.operations.some(({ changes }) => changes.some((c) => c.after_version_id === object.version_id && c.before_version_id !== null));
  return object.flap && !stages.some(reshaped) ? { version_id: object.flap.rest_version_id, transform: object.transform } : null;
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
/** An open surface has no volume that could be wrong. */
const isComplete = (size: Size | null): boolean => size !== null && (size.volumeMm3 === null || size.overlapMm3 !== undefined);

/**
 * What is still wrong in a volume of the server that had to lose `shared` and has lost `takenOff`. Both are estimates,
 * and the grid here can miss what the server found. So a small difference between them is none.
 */
const stillCounted = (shared: number, { volumeMm3, takenOffMm3: takenOff = 0 }: Size): number =>
  takenOff && Math.abs(shared - takenOff) < Math.max(0.1 * Math.abs(takenOff), (volumeMm3 ?? 0) / 1000) ? 0 : shared - takenOff;

/** Computes what is not known yet about the size of an object. */
export async function measureObject(object: Placed): Promise<Size | null> {
  const known = sizeOf(object);
  const key = sizeKey(object);
  if (isComplete(known) || running.has(key) || !hasSession()) return known;
  running.add(key);
  const { meshes, background } = session();
  try {
    // Versions of other steps may not be in memory.
    const data = meshes.exact(object.version_id) ?? (await meshes.load({ id: object.version_id, triangle_count: 0 }, 2));
    const measured = await background.measure(scaled(object.transform) ? transformMesh(data, object.transform) : data);
    // The figures of the server stay. They count what parts share once as well, unless the server could not tell.
    const { overlapMm3, insideOut, sharedMm3, sharedCavityMm3 } = measured;
    const wrong = known ? stillCounted(sharedMm3 - sharedCavityMm3, known) : 0;
    const size = known ? { ...known, overlapMm3: overlapMm3 + wrong, insideOut, ...(!wrong && { sharedMm3, sharedCavityMm3 }) } : measured;
    useMeasures.setState((s) => ({ sizes: { ...s.sizes, [key]: size } }));
    return size;
  } catch {
    return known; // The loading error is shown where the surface is listed.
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

/** Whether the area includes walls that parts have inside of each other. The first cut takes them out. */
export const hasWallsInside = ({ sharedMm3 = 0, sharedCavityMm3 = 0, takenOffMm3 }: Size): boolean =>
  takenOffMm3 === undefined ? sharedMm3 > 0 || sharedCavityMm3 > 0 : takenOffMm3 !== 0;

/** What to say next to a volume about parts that overlap or are inside out, as far as that changes the figure: what changes it most comes first. Only with `isInexact` something is wrong. */
export function overlapNote({ volumeMm3, overlapMm3 = 0, insideOut, sharedMm3 = 0, sharedCavityMm3 = 0 }: Size): string | null {
  const about = (mm3: number): string => `about ${Math.abs(mm3) < 10 ? `${Math.abs(mm3).toFixed(1)} mm³` : formatVolume(Math.abs(mm3))}`;
  const wrong = insideOut ? 'Parts of this surface are inside out and subtract from the volume. Use Repair to turn them the right way.'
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
  meshId: string;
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
}
/** Said with original and extent of a tumor that is marked as `replaced`, and with the figures of such a plan in the comparison. */
export const REPLACED_NOTICE = 'The first step of this plan shows another tumor surface than the case has now. Original and extent of resection refer to the surface in the first step.';
/** Said with original, residual and extent of a tumor that is marked as `overlapping`. */
export const OVERLAP_NOTICE = 'Parts of this tumor surface overlap or are inside out. Its volumes are not exact, and neither is the extent of resection.';
/** Said with original, residual and extent of a tumor that was resized by hand. */
export const RESIZED_NOTICE = 'This tumor was resized by hand, which is no resection. Original and residual volume are given in the size that was reconstructed.';
/** Said instead of residual and extent when the plan does not tell in which size the tumor was operated on. */
export const SIZE_UNKNOWN_NOTICE = 'This tumor was resized by hand, and the plan does not tell in which size it was operated on. Its residual volume and the extent of resection are not known.';

/**
 * Reconstructed tumors, with what is left of them in a step. Separated parts count until they are
 * taken out. The original is what the plan started from, the surface in its first step; the report
 * and the comparison of plans use the same one, so the three agree for a plan whose tumor was
 * rebuilt or corrected elsewhere since. All figures are in the size that was reconstructed: a tumor
 * that somebody has made smaller by hand is not resected.
 */
export function resections(data: PlanData, stage: PlanStage, sizes: Record<string, Size>): { rows: Resection[]; needed: Placed[] } {
  const meshes = useCase.getState().meshes;
  const needed: Placed[] = [];
  const sized = (object: Placed): Size | null => {
    const size = sizeOf(object, sizes);
    if (!isComplete(size)) needed.push(object);
    return size;
  };
  const rows = data.stages[0].objects.flatMap((first): Resection[] => {
    const mesh = meshes.find((m) => m.id === first.mesh_id);
    if (!mesh || mesh.origin === 'simulation' || tissueOf(mesh.structure) !== 'tumor') return [];
    const family = new Set([mesh.id]);
    for (const m of meshes) if (m.origin === 'simulation' && m.parent_mesh_id && family.has(m.parent_mesh_id) && tissueOf(m.structure) === 'tumor') family.add(m.id);
    const parts = stage.objects.filter((o) => family.has(o.mesh_id) && (o.visible || o.mesh_id === mesh.id));
    // The residual was made from the surface in the first step, not from whatever the case shows by now.
    const original = sized({ ...first, transform: IDENTITY });
    const left = parts.map((o) => sized({ ...o, transform: IDENTITY }));
    const before = resizedBefore(data, meshes, family);
    const by = parts.map((o) => before(o.version_id));
    const originalMm3 = original?.volumeMm3 ?? null;
    const residualMm3 = left.reduce<number | null>((sum, size, i) => (sum === null || size?.volumeMm3 == null || by[i] === null ? null : sum + size.volumeMm3 / by[i]), 0);
    const extent = originalMm3 && residualMm3 !== null ? Math.min(1, Math.max(0, 1 - residualMm3 / originalMm3)) : null;
    const current = baseVersion(mesh.id);
    return [{
      meshId: mesh.id, name: mesh.name, color: first.color, originalMm3, residualMm3, extent,
      replaced: current !== null && finalId(current) !== finalId(first.version_id), overlapping: [original, ...left].some((size) => size && isInexact(size)),
      ...(parts.some((o, i) => volumeScale(o.transform) !== 1 || by[i] !== 1) && { resized: by.includes(null) ? SIZE_UNKNOWN_NOTICE : RESIZED_NOTICE }),
    }];
  });
  return { rows, needed };
}

// --------------------------------------------------------------- deviation

/** Exact geometry of a version to look at now. A hidden structure may not have been loaded yet. */
const surface = (versionId: string): Promise<MeshData> => session().meshes.load({ id: versionId, triangle_count: 0 }, 0);

/** Difference between what is shown and a reference version of the same structure. */
export async function compareWith(meshId: string, referenceId: string): Promise<void> {
  const object = stageObjectOf(meshId);
  if (!object) return;
  const { background } = session();
  try {
    const reference = await surface(referenceId);
    const now = await surface(object.version_id);
    // Compared in the coordinates of the patient: moving a structure is a deviation, too.
    const { maxMm, meanMm, p95Mm, perVertex } = await background.deviation(scaled(object.transform) || object.transform.some((v, i) => v !== (i % 5 ? 0 : 1)) ? transformMesh(now, object.transform) : now, reference);
    useMeasures.setState({ deviation: { versionId: object.version_id, referenceId, maxMm, meanMm, p95Mm, perVertex }, heat: true });
    showHeat();
    dropHeat(); // Something else may have been chosen meanwhile.
  } catch (error) {
    if (hasSession()) toast.error('The versions could not be compared', error);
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
