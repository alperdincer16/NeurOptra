/**
 * The surface of a structure as it was before drilling began. The depth limit of the drill is
 * measured from it, and the area of removed surface refers to it.
 */
import * as THREE from 'three';
import type { Matrix4Elements, PlanStage } from '@/lib/api/types';
import { transformMesh, type MeshData } from '@/lib/geometry/mesh';
import { areaOn } from '@/lib/surgery/removal';
import { IDENTITY, isIdentity } from '@/lib/vec';
import { bvhOf } from '../engine/mesh-prep';
import { session } from '../session';

export interface DrillReference {
  versionId: string;
  transform: Matrix4Elements;
  /** Drill operations of the step have worked on the structure since */
  resumed: boolean;
}

/**
 * Where drilling began on a structure in a step: the surface before the first of the drill
 * operations that followed one another on it. A pause between strokes does not begin anew.
 * Another operation on the structure does, and so does anything set by hand, a position or
 * another version: after those the bone is not what the drill left. Null when the step does not
 * hold the structure.
 */
export function drillReference(stage: Pick<PlanStage, 'objects' | 'operations' | 'adjusted'>, meshId: string): DrillReference | null {
  const object = stage.objects.find((o) => o.mesh_id === meshId);
  if (!object) return null;
  let reference: DrillReference = { versionId: object.version_id, transform: object.transform, resumed: false };
  // Whether the surface the reference names was set by hand: then no operation of the drill left it.
  let byHand = !isIdentity(object.transform) || !!stage.adjusted?.some((mark) => mark.mesh_id === meshId);
  for (let i = stage.operations.length - 1; i >= 0 && !byHand; i--) {
    const operation = stage.operations[i];
    const { versionId } = reference;
    const change = operation.changes.find((c) => c.mesh_id === meshId && c.after_version_id === versionId);
    if (!change) continue;
    if (operation.type !== 'carve' || !change.before_version_id) break;
    // What the operation worked on: the version before it, where it had been put by hand.
    const hand = operation.hand?.find((state) => state.mesh_id === meshId);
    reference = { versionId: change.before_version_id, transform: hand?.transform ?? IDENTITY, resumed: true };
    byHand = !!hand;
  }
  return reference;
}

/** A point nearer to a surface than this lies on it: far more than coordinates are rounded by, far less than a tool leaves behind */
const ON_SURFACE_MM = 1e-3;

/**
 * Area in mm² of a surface that a removed part took along, or of the surfaces of the structures it
 * was part of. The faces of the removed part that a tool made lie inside the structures, not on a
 * surface, and do not count.
 */
export function surfaceRemoved(removed: MeshData, ...surfaces: MeshData[]): number {
  const trees = surfaces.map((surface) => bvhOf(surface));
  const point = new THREE.Vector3();
  const hit = { point: new THREE.Vector3(), distance: 0, faceIndex: 0 };
  return areaOn(removed, (p) => trees.some((bvh) => {
    const found = bvh.closestPointToPoint(point.set(...p), hit, 0, ON_SURFACE_MM);
    return !!found && found.distance <= ON_SURFACE_MM;
  }));
}

/** References that had been put somewhere by hand, in the world; the last few */
const placed = new Map<string, MeshData>();
function inWorld(reference: DrillReference, data: MeshData): MeshData {
  if (isIdentity(reference.transform)) return data;
  const key = JSON.stringify([reference.versionId, reference.transform]);
  let mesh = placed.get(key);
  if (!mesh) {
    if (placed.size >= 4) placed.clear();
    placed.set(key, (mesh = transformMesh(data, reference.transform)));
  }
  return mesh;
}
/** The search tree that was prepared with a surface serves here as well; building another takes a moment for a skull. */
function prime(reference: DrillReference): void {
  const shown = session().meshes.peek(reference.versionId);
  if (shown && !shown.preview) bvhOf(shown.data, shown.gpu.prepared);
}

/** The reference surface in the world, exact. Rejects when it cannot be loaded. */
export async function referenceMesh(reference: DrillReference): Promise<MeshData> {
  const data = await session().meshes.load({ id: reference.versionId, triangle_count: 0 }, 0);
  prime(reference);
  return inWorld(reference, data);
}

const RETRY_MS = 3000;
const asked = new Map<string, { at: number; failed: boolean }>();
/**
 * The reference surface in the world if it is in memory. Otherwise it is fetched: 'loading', or
 * 'failed' when the last attempt did not work; another one is made every few seconds.
 */
export function referenceSurface(reference: DrillReference): MeshData | 'loading' | 'failed' {
  const { meshes } = session();
  const data = meshes.exact(reference.versionId);
  if (data) {
    asked.delete(reference.versionId);
    prime(reference);
    return inWorld(reference, data);
  }
  const now = performance.now();
  let request = asked.get(reference.versionId);
  if (!request || now - request.at > RETRY_MS) {
    const next = { at: now, failed: request?.failed ?? false };
    asked.set(reference.versionId, (request = next));
    meshes.load({ id: reference.versionId, triangle_count: 0 }, 0).then(
      () => (next.failed = false),
      () => (next.failed = true),
    );
  }
  return request.failed ? 'failed' : 'loading';
}
