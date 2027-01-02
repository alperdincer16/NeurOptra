/** What a distance says of itself once it is kept in a step, and whether the step still shows what it was taken on. */
import type { Measurement, Mesh, MeshVersion, PlanStage, SegmentationMethod, StageObject } from '@/lib/api/types';
import { formatCount } from '@/lib/format';
import { IDENTITY } from '@/lib/vec';
import type { PlaceNote } from './alignment';
import { findMesh, fromImages, useCase } from './case';
import { isSimulated, localVersions, planData } from './plan';

/**
 * The stored reconstruction that the open plan began with: what its first step shows of a structure, or showed of it
 * before it was cut. The case can have another one by now.
 */
export function beganWith({ id, current_version: current }: Mesh): string {
  const first = planData().stages.at(0);
  const cut = first?.operations.flatMap((operation) => operation.changes).find((change) => change.mesh_id === id);
  let version = cut?.before_version_id ?? first?.objects.find((o) => o.mesh_id === id)?.version_id ?? current.id;
  for (let local = localVersions.get(version); local; local = localVersions.get(version)) version = local.parent ?? current.id;
  return version;
}

const builtBy = (version: MeshVersion): SegmentationMethod | undefined => (version.quality?.built_from as { method?: SegmentationMethod } | undefined)?.method;
/** How the voxels behind a reconstruction were found. What the case says of a structure holds for its current surface, and an estimate that was corrected by hand and built again is none any more. */
function methodOf(mesh: Mesh, version: string): SegmentationMethod | null {
  const { original_version: first, current_version: current, source_method: last } = mesh;
  if (version === current.id) return last;
  if (version === first.id) return builtBy(first) ?? last;
  // One in between. As long as nothing tells more, it is called an estimate where one of the two that are known is one.
  return builtBy(first) === 'estimated' ? 'estimated' : last;
}
/**
 * How the voxels were found that a structure goes back to, as it is shown: `object`, or else what the open plan works with.
 * What a step has made goes back to the structure it was cut from. Null for an imported model.
 */
export function methodBehind(mesh: Mesh, object?: StageObject): SegmentationMethod | null {
  const root = fromImages(mesh);
  if (root) return methodOf(root, object && root === mesh && !isSimulated(object) ? object.version_id : beganWith(root));
  // Once that structure is gone, a piece of it still keeps what it was cut from.
  return (mesh.original_version.quality?.cut_from as { method?: SegmentationMethod } | undefined)?.method ?? null;
}
/** Inferred from an atlas or a geometric rule, not seen in the images */
export function isEstimated(meshId: string, object?: StageObject): boolean {
  const mesh = findMesh(meshId);
  return !!mesh && methodBehind(mesh, object) === 'estimated';
}

/** Reports and exports show no more of a label. */
const LABEL_LENGTH = 200;

/**
 * The label that a distance is kept with. The panel it comes from is not there where it is read
 * later, in a report or a table, so what limits the figure stands in brackets behind its name.
 * Long names are shortened, never that.
 */
export function keptLabel(name: string, { estimated, open, place, passing, fibers }: { estimated: boolean; open: boolean; place?: PlaceNote | null; passing?: string; fibers?: { total: number; inFile: number } }): string {
  const limits = [
    estimated && 'estimated structure',
    open && 'open surface',
    place?.label.toLowerCase(),
    passing,
    fibers && fibers.inFile > fibers.total && `${formatCount(fibers.total)} of ${formatCount(fibers.inFile)} fibers analyzed`,
  ].filter(Boolean).join('; ');
  const end = limits && ` (${limits})`;
  const room = LABEL_LENGTH - end.length;
  return (name.length > room ? `${name.slice(0, room - 1)}…` : name) + end;
}

type Surfaces = Pick<Measurement, 'mesh_version_ids' | 'mesh_transforms'>;
type Step = Pick<PlanStage, 'objects' | 'trajectories'>;
/** What was done since a number was measured, to a path, to a surface it was taken on, or to one that can be in the way of it. */
export interface Since {
  of: 'path' | 'structure' | 'cover';
  /** 'moved?': it is moved, and nothing tells whether that was before or after. 'hidden' and 'shown' only of what can be in the way */
  how: 'deleted' | 'changed' | 'moved' | 'moved?' | 'hidden' | 'shown';
  /** The surface, as it was measured, or the one that is shown since */
  versionId?: string;
}

/** The structure that a surface belongs to, as far as this step, the other ones and the case still tell */
export function structureOf(versionId: string, { objects }: Pick<Step, 'objects'>): string | undefined {
  const { stages } = planData();
  return [...objects, ...stages.flatMap((stage) => stage.objects)].find((o) => o.version_id === versionId)?.mesh_id
    ?? useCase.getState().meshes.find((mesh) => mesh.current_version.id === versionId || mesh.original_version.id === versionId)?.id
    ?? localVersions.get(versionId)?.mesh_id
    ?? stages.flatMap((stage) => stage.operations.flatMap((o) => o.changes)).find((c) => c.before_version_id === versionId || c.after_version_id === versionId)?.mesh_id;
}

/**
 * What was done to the first of these surfaces that a step does not show any more as it was. Where
 * they lay is not stored with older measurements: one of the original anatomy was taken where that
 * was reconstructed, any other can have been taken before a surface was moved, or after that.
 */
function surfaceSince({ mesh_version_ids: versions, mesh_transforms: places }: Surfaces, step: Pick<Step, 'objects'>, original: boolean, structure?: string): Omit<Since, 'of'> | null {
  const { objects } = step;
  const shown = versions.map((id) => objects.find((o) => o.version_id === id));
  const known = places?.length === versions.length;
  for (const [i, versionId] of versions.entries()) {
    if (shown[i]) continue;
    const meshId = structureOf(versionId, step) ?? structure;
    return { how: meshId && !objects.some((o) => o.mesh_id === meshId) ? 'deleted' : 'changed', versionId };
  }
  const moved = shown.findIndex((o, i) => o!.transform.some((value, k) => Math.abs(value - (known ? places[i] : IDENTITY)[k]) > 1e-6));
  return moved < 0 ? null : { how: known || original ? 'moved' : 'moved?', versionId: versions[moved] };
}

/**
 * Whether a step shows the surfaces that a distance was taken on, and where they lay then. One that
 * was kept before their places were stored holds only while none of them is moved.
 */
export const onSameSurfaces = (surfaces: Surfaces, step: Pick<Step, 'objects'>): boolean => !surfaceSince(surfaces, step, true);

/** What can be in the way of an exposure. Hidden structures count as removed; translucent ones are still in the way, and a cavity is in the way of nothing. */
export const canHide = (object: StageObject): boolean => object.visible && findMesh(object.mesh_id)?.structure !== 'cavity';
/** Whether a step shows more or less than was in the way: the first structure that was hidden since, or else one that is shown since. */
function hiddenOrShown(target: string[], around: string[], { objects }: Pick<Step, 'objects'>): Omit<Since, 'of'> | null {
  const hidden = objects.find((o) => !o.visible && around.includes(o.version_id));
  if (hidden) return { how: 'hidden', versionId: hidden.version_id };
  const shown = objects.find((o) => canHide(o) && !target.includes(o.version_id) && !around.includes(o.version_id));
  return shown ? { how: 'shown', versionId: shown.version_id } : null;
}

type Kept = Surfaces & Pick<Measurement, 'basis' | 'in_the_way' | 'trajectory_id' | 'structure_id' | 'trajectory_shape'>;
type Shape = NonNullable<Measurement['trajectory_shape']>;
/** By value, in whatever order the parts were written */
const shapeText = ({ points, corridor, implant }: Shape): string => JSON.stringify([points, ...[corridor, implant].map((part) => part && Object.entries(part).sort())]);

/**
 * What a step shows otherwise by now than when a number was measured in it, or null while that is
 * the same, whatever the figure would be by now. This is the rule by which reports and tables mark
 * a distance or an exposure as out of date (`_since` and `_doubt` in plan_content.py).
 */
export function changedSince(m: Kept, step: Step): Since | null {
  if (m.trajectory_id) {
    const path = step.trajectories.find((t) => t.id === m.trajectory_id);
    if (!path) return { of: 'path', how: 'deleted' };
    if (!m.trajectory_shape || shapeText(m.trajectory_shape) !== shapeText(path)) return { of: 'path', how: 'changed' };
  }
  const original = m.basis === 'original';
  const surface = surfaceSince(m, step, original, m.structure_id);
  if (surface) return { of: 'structure', ...surface };
  const cover = m.in_the_way && (surfaceSince(m.in_the_way, step, original) ?? hiddenOrShown(m.mesh_version_ids, m.in_the_way.mesh_version_ids, step));
  return cover ? { of: 'cover', ...cover } : null;
}
