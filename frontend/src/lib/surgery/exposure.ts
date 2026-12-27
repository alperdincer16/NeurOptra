/** What an opening makes visible, and how much room it leaves for instruments. */
import * as THREE from 'three';
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import { add, along, cross, dot, normalize, perpendicular, scale, sub, norm } from '@/lib/vec';
import { bvhOf } from '@/workstation/engine/mesh-prep';

const ray = new THREE.Ray();
/** `limit` is measured along the unit direction. */
function blocked(meshes: MeshData[], origin: Vec3, direction: Vec3, limit: number): boolean {
  ray.origin.set(...origin);
  ray.direction.set(...direction);
  return meshes.some((mesh) => !!bvhOf(mesh).raycastFirst(ray, THREE.DoubleSide, 0, limit));
}

export interface Visibility {
  /** Seen from the viewpoint with nothing in between */
  visibleMm2: number;
  /** Would be seen if nothing were in the way */
  facingMm2: number;
  totalMm2: number;
}
/**
 * Area of a surface seen from a point, or along a direction for a viewer far away. Judged at the
 * center of up to `samples` triangles, each standing for its share of the surface.
 */
export function visibleArea(target: MeshData, blockers: MeshData[], from: { eye: Vec3 } | { direction: Vec3 }, samples = 6000): Visibility {
  const { positions: p, indices: t } = target;
  const faces = t.length / 3;
  const step = Math.max(1, Math.floor(faces / samples));
  const all = [target, ...blockers];
  const result = { visibleMm2: 0, facingMm2: 0, totalMm2: 0 };
  let sampled = 0;
  for (let f = 0; f < faces; f++) {
    const [a, b, c] = [0, 1, 2].map((k): Vec3 => { const i = t[f * 3 + k] * 3; return [p[i], p[i + 1], p[i + 2]]; });
    const n = cross(sub(b, a), sub(c, a));
    const area = norm(n) / 2;
    result.totalMm2 += area;
    if (f % step || area < 1e-9) continue;
    sampled += area;
    const middle = scale(add(add(a, b), c), 1 / 3);
    const toEye = 'eye' in from ? sub(from.eye, middle) : scale(from.direction, -1);
    const reach = 'eye' in from ? norm(toEye) : 1000;
    const direction = normalize(toEye);
    if (dot(direction, n) <= 0) continue;
    result.facingMm2 += area;
    if (!blocked(all, along(middle, direction, 0.05), direction, reach - 0.1)) result.visibleMm2 += area;
  }
  // Scale the sample to the whole surface.
  const factor = sampled > 0 ? result.totalMm2 / sampled : 0;
  return { visibleMm2: result.visibleMm2 * factor, facingMm2: result.facingMm2 * factor, totalMm2: result.totalMm2 };
}

export interface WorkingAngles {
  /** Largest and smallest opening angle through the axis, in degrees; 0 when the axis itself is blocked */
  widestDeg: number;
  narrowestDeg: number;
  /** Free angle from the axis for every 10 degrees around it */
  profile: number[];
  /** Plane of the widest angle: a direction square to the axis */
  widest: Vec3;
}
/** How far an instrument aimed at a point can be tilted before it meets one of the blockers. */
export function workingAngles(target: Vec3, axis: Vec3, blockers: MeshData[], reachMm = 160): WorkingAngles {
  const x = perpendicular(axis);
  const y = cross(axis, x);
  const free = (theta: number, phi: number): boolean => {
    const lateral = add(scale(x, Math.cos(phi)), scale(y, Math.sin(phi)));
    return !blocked(blockers, target, normalize(add(scale(axis, Math.cos(theta)), scale(lateral, Math.sin(theta)))), reachMm);
  };
  const step = Math.PI / 180;
  const profile = Array.from({ length: 36 }, () => 0);
  if (!free(0, 0)) return { widestDeg: 0, narrowestDeg: 0, profile, widest: x };
  for (let i = 0; i < 36; i++) {
    const phi = (i / 36) * Math.PI * 2;
    let theta = 1;
    while (theta < 85 && free(theta * step, phi)) theta++;
    profile[i] = theta - 1;
  }
  let [widest, narrowest] = [0, 0];
  for (let i = 0; i < 18; i++) {
    const angle = (k: number) => profile[k] + profile[k + 18];
    if (angle(i) > angle(widest)) widest = i;
    if (angle(i) < angle(narrowest)) narrowest = i;
  }
  const phi = (widest / 36) * Math.PI * 2;
  return {
    widestDeg: profile[widest] + profile[widest + 18], narrowestDeg: profile[narrowest] + profile[narrowest + 18], profile,
    widest: add(scale(x, Math.cos(phi)), scale(y, Math.sin(phi))),
  };
}
