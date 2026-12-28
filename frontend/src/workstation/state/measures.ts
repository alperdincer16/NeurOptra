/** Size and quality of surfaces, computed once per version in the background. */
import { useEffect } from 'react';
import { create } from 'zustand';
import { toast } from '@/components/ui';
import type { MeshVersion, PlanData, PlanStage, StageObject } from '@/lib/api/types';
import type { MeshQuality } from '@/lib/geometry/contract';
import { transformMesh } from '@/lib/geometry/mesh';
import { live, type HeatMap } from '../engine/live';
import { hasSession, session } from '../session';
import { redrawScenes } from '../views/panes';
import { tissueOf } from './anatomy';
import { findMesh, useCase } from './case';
import { finalId } from './ids';
import { baseVersion } from './operations';
import { onFinalIds, planData, stageObjectOf } from './plan';

export interface Size { areaMm2: number; volumeMm3: number | null }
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
type Placed = Pick<StageObject, 'version_id' | 'transform'>;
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
export const fromVersion = (version: Pick<MeshVersion, 'area_cm2' | 'volume_ml'>): Size => ({ areaMm2: version.area_cm2 * 100, volumeMm3: version.volume_ml === null ? null : version.volume_ml * 1000 });

export async function measureObject(object: Placed): Promise<Size | null> {
  const known = sizeOf(object);
  if (known) return known;
  const key = sizeKey(object);
  if (running.has(key) || !hasSession()) return null;
  running.add(key);
  const { meshes, background } = session();
  try {
    // Versions of other steps may not be in memory.
    const data = meshes.exact(object.version_id) ?? (await meshes.load({ id: object.version_id, triangle_count: 0 }, 2));
    const size = await background.measure(scaled(object.transform) ? transformMesh(data, object.transform) : data);
    useMeasures.setState((s) => ({ sizes: { ...s.sizes, [key]: size } }));
    return size;
  } catch {
    return null; // The loading error is shown where the surface is listed.
  } finally {
    running.delete(key);
  }
}
/** Size of an object, computed when it is not known yet. */
export function useSize(object: Placed | null): Size | null {
  const sizes = useMeasures((s) => s.sizes);
  const size = object ? sizeOf(object, sizes) : null;
  useEffect(() => {
    if (object && !size) void measureObject(object);
  }, [object, size]);
  return size;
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
}
/** Said with original and extent of a tumor that is marked as `replaced`, and with the figures of such a plan in the comparison. */
export const REPLACED_NOTICE = 'The first step of this plan shows another tumor surface than the case has now. Original and extent of resection refer to the surface in the first step.';

/**
 * Reconstructed tumors, with what is left of them in a step. Separated parts count until they are
 * taken out. The original is what the plan started from, the surface in its first step; the report
 * and the comparison of plans use the same one, so the three agree for a plan whose tumor was
 * rebuilt or corrected elsewhere since.
 */
export function resections(data: PlanData, stage: PlanStage, sizes: Record<string, Size>): { rows: Resection[]; needed: Placed[] } {
  const meshes = useCase.getState().meshes;
  const needed: Placed[] = [];
  const volume = (object: Placed): number | null => {
    const size = sizeOf(object, sizes);
    if (!size) needed.push(object);
    return size?.volumeMm3 ?? null;
  };
  const rows = data.stages[0].objects.flatMap((first): Resection[] => {
    const mesh = meshes.find((m) => m.id === first.mesh_id);
    if (!mesh || mesh.origin === 'simulation' || tissueOf(mesh.structure) !== 'tumor') return [];
    const family = new Set([mesh.id]);
    for (const m of meshes) if (m.origin === 'simulation' && m.parent_mesh_id && family.has(m.parent_mesh_id) && tissueOf(m.structure) === 'tumor') family.add(m.id);
    const parts = stage.objects.filter((o) => family.has(o.mesh_id) && (o.visible || o.mesh_id === mesh.id));
    // The residual was made from the surface in the first step, not from whatever the case shows by now.
    const originalMm3 = volume(first);
    const volumes = parts.map(volume);
    const residualMm3 = volumes.some((v) => v === null) ? null : volumes.reduce<number>((sum, v) => sum + v!, 0);
    const extent = originalMm3 && residualMm3 !== null ? Math.min(1, Math.max(0, 1 - residualMm3 / originalMm3)) : null;
    const current = baseVersion(mesh.id);
    return [{ meshId: mesh.id, name: mesh.name, color: first.color, originalMm3, residualMm3, extent, replaced: current !== null && finalId(current) !== finalId(first.version_id) }];
  });
  return { rows, needed };
}

// ----------------------------------------------------- quality and deviation

export async function checkQuality(versionId: string): Promise<void> {
  const { background, meshes } = session();
  const quality = await background.quality(await meshes.data(versionId), { selfIntersections: true });
  useMeasures.setState((s) => ({ quality: { ...s.quality, [versionId]: quality } }));
}

/** Difference between what is shown and a reference version of the same structure. */
export async function compareWith(meshId: string, referenceId: string): Promise<void> {
  const object = stageObjectOf(meshId);
  if (!object) return;
  const { background, meshes } = session();
  try {
    const reference = meshes.exact(referenceId) ?? (await meshes.load({ id: referenceId, triangle_count: 0 }, 0));
    const now = await meshes.data(object.version_id);
    // Compared in the coordinates of the patient: moving a structure is a deviation, too.
    const { maxMm, meanMm, p95Mm, perVertex } = await background.deviation(scaled(object.transform) || object.transform.some((v, i) => v !== (i % 5 ? 0 : 1)) ? transformMesh(now, object.transform) : now, reference);
    useMeasures.setState({ deviation: { versionId: object.version_id, referenceId, maxMm, meanMm, p95Mm, perVertex }, heat: true });
    showHeat();
  } catch (error) {
    if (hasSession()) toast.error('The versions could not be compared', error);
  }
}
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

/** Reconstruction a structure is compared with: always the version derived from the images. */
export const originalVersion = (meshId: string): MeshVersion | null => findMesh(meshId)?.original_version ?? null;
export const isCurrent = (meshId: string, versionId: string): boolean => baseVersion(meshId) === versionId;
export const stagesWith = (meshId: string): PlanStage[] => planData().stages.filter((s) => s.objects.some((o) => o.mesh_id === meshId));
