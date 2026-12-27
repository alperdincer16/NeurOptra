/** Curves that follow a surface between clicked points, and the patch such a curve encloses. */
import * as THREE from 'three';
import type { Vec3 } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import { topologyOf } from '@/lib/geometry/topology';
import { add, cross, dist, dot, invertAffine, lerp, norm, normalize, scale, sub, transformDirection, transformPoint } from '@/lib/vec';
import { bvhOf } from '../engine/mesh-prep';
import { session } from '../session';
import { stageObjectOf } from '../state/plan';

const target = new THREE.Vector3();
interface Surface { data: MeshData; toWorld: number[]; toLocal: number[]; closest: (p: Vec3) => { point: Vec3; face: number; normal: Vec3 } }

export function surfaceOf(meshId: string): Surface | null {
  const object = stageObjectOf(meshId);
  const surface = object && session().meshes.peek(object.version_id);
  if (!object || !surface) return null;
  const { data, gpu } = surface;
  const toLocal = invertAffine(object.transform);
  const bvh = bvhOf(data, gpu.prepared);
  const { positions: p, indices: t } = data;
  return {
    data, toWorld: object.transform, toLocal,
    closest(world) {
      const local = transformPoint(toLocal, world);
      const hit = bvh.closestPointToPoint(target.set(...local), {} as never) as unknown as { point: THREE.Vector3; faceIndex: number };
      const v = (c: number): Vec3 => { const i = t[hit.faceIndex * 3 + c] * 3; return [p[i], p[i + 1], p[i + 2]]; };
      const n = cross(sub(v(1), v(0)), sub(v(2), v(0)));
      return { point: transformPoint(object.transform, hit.point.toArray() as Vec3), face: hit.faceIndex, normal: normalize(transformDirection(object.transform, n)) };
    },
  };
}

/** Points every `spacing` mm between the given ones, pulled onto the surface. */
export function follow(meshId: string, points: Vec3[], closed: boolean, spacing = 1.5): Vec3[] {
  const surface = surfaceOf(meshId);
  const list = closed ? [...points, points[0]] : points;
  if (!surface || list.length < 2) return points;
  const out: Vec3[] = [list[0]];
  for (let i = 1; i < list.length; i++) {
    const steps = Math.max(1, Math.round(dist(list[i - 1], list[i]) / spacing));
    for (let s = 1; s < steps; s++) out.push(surface.closest(lerp(list[i - 1], list[i], s / steps)).point);
    if (!closed || i < list.length - 1) out.push(list[i]);
  }
  return out;
}

/**
 * Surface enclosed by an outline: triangles reached from its middle without crossing the
 * "fence" that stands on the outline along the surface normals. Triangles on the fence count by
 * the share of their corners inside, which is accurate to about half an edge length.
 */
export function patch(meshId: string, points: Vec3[]): { areaMm2: number; outline: Vec3[]; faces: Uint32Array } | null {
  const surface = surfaceOf(meshId);
  if (!surface) return null;
  const outline = follow(meshId, points, true);
  const count = outline.length;
  if (count < 3) return null;
  const center = scale(outline.reduce(add), 1 / count);
  const normals = outline.map((p) => surface.closest(p).normal);
  const mean = normalize(normals.reduce(add));
  const local = outline.map((p) => transformPoint(surface.toLocal, p));
  const axis = normalize(transformDirection(surface.toLocal, mean));
  const middle = transformPoint(surface.toLocal, center);
  // Flatten around the middle: angle and distance, so that strongly curved patches do not fold.
  const x = normalize(cross(Math.abs(axis[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0], axis));
  const y = cross(axis, x);
  const reach = Math.max(...local.map((p) => dist(p, middle)));
  const pole = add(middle, scale(axis, -Math.max(30, reach * 1.4)));
  const flat = (p: Vec3): [number, number] => {
    const d = sub(p, pole);
    const h = Math.max(1e-3, dot(d, axis));
    const lateral = sub(d, scale(axis, dot(d, axis)));
    const r = Math.atan2(norm(lateral), h);
    const l = norm(lateral) || 1;
    return [(dot(lateral, x) / l) * r, (dot(lateral, y) / l) * r];
  };
  const polygon = local.map(flat);
  const inside = (p: Vec3): boolean => {
    const [u, v] = flat(p);
    let hit = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      if (polygon[i][1] > v !== polygon[j][1] > v && u < ((polygon[j][0] - polygon[i][0]) * (v - polygon[i][1])) / (polygon[j][1] - polygon[i][1]) + polygon[i][0]) hit = !hit;
    }
    return hit;
  };
  const { positions, indices } = surface.data;
  const { triangleNeighbors } = topologyOf(surface.data);
  const vertex = (i: number): Vec3 => [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]];
  const seed = surface.closest(center).face;
  const seen = new Set<number>([seed]);
  const stack = [seed];
  const faces: number[] = [];
  let area = 0;
  while (stack.length) {
    const f = stack.pop()!;
    const [a, b, c] = [0, 1, 2].map((k) => vertex(indices[f * 3 + k]));
    const share = (Number(inside(a)) + Number(inside(b)) + Number(inside(c))) / 3;
    if (!share) continue;
    // Never wrap around to the far side of the head.
    if (dist(a, middle) > reach * 2.5) continue;
    const m = (p: Vec3) => transformPoint(surface.toWorld, p);
    area += (norm(cross(sub(m(b), m(a)), sub(m(c), m(a)))) / 2) * share;
    if (share > 0.5) faces.push(f);
    for (let k = 0; k < 3; k++) {
      const n = triangleNeighbors[f * 3 + k];
      if (n !== 0xffffffff && !seen.has(n)) {
        seen.add(n);
        stack.push(n);
      }
    }
  }
  return faces.length ? { areaMm2: area, outline, faces: new Uint32Array(faces).sort() } : null;
}
export const SURFACE_PATHS = { follow, patch };
