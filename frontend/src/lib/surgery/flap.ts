/** Folding a flap about its base. Lengths are kept in the plane of the hinge; what lies beside it is stretched or pressed together by the bend. */
import type { FlapPose } from '@/lib/api/types';
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import { add, cross, dot, lerp, normalize, scale, sub } from '@/lib/vec';

export type FlapFold = Omit<FlapPose, 'rest_version_id'>;

/** Fold that turns a flap outwards. `towards` is any point on the free side of the hinge. */
export function foldFor(hinge: [Vec3, Vec3], outward: Vec3, towards: Vec3, angleDeg: number, bendRadiusMm: number): FlapFold {
  const line = normalize(sub(hinge[1], hinge[0]), [1, 0, 0]);
  const flat = sub(outward, scale(line, dot(outward, line)));
  let normal = normalize(flat);
  const middle = lerp(hinge[0], hinge[1], 0.5);
  // Direction in the surface, square to the hinge, pointing to the free edge.
  let direction = normalize(cross(line, normal));
  if (dot(direction, sub(towards, middle)) < 0) direction = scale(direction, -1);
  // A strongly curved flap starts along its own slope rather than along the tangent at the hinge.
  const slope = sub(towards, middle);
  const rise = dot(slope, normal);
  const run = Math.max(1e-6, dot(slope, direction));
  const pitch = Math.max(-0.6, Math.min(0.6, Math.atan2(rise, run) * 0.5));
  const tilted = add(scale(direction, Math.cos(pitch)), scale(normal, Math.sin(pitch)));
  normal = add(scale(normal, Math.cos(pitch)), scale(direction, -Math.sin(pitch)));
  direction = tilted;
  return { hinge, normal: normalize(normal), direction: normalize(direction), angle_deg: angleDeg, bend_radius_mm: bendRadiusMm };
}

/** Rolls the flap around a cylinder above the hinge; what lies beyond the bend turns rigidly. */
export function foldFlap(rest: MeshData, fold: FlapFold): MeshData {
  const { positions: source, indices } = rest;
  const positions = new Float32Array(source.length);
  const { normal: n, direction: t, bend_radius_mm: R } = fold;
  const theta = (fold.angle_deg * Math.PI) / 180;
  const u = cross(t, n);
  const o = lerp(fold.hinge[0], fold.hinge[1], 0.5);
  for (let i = 0; i < source.length; i += 3) {
    const x = source[i] - o[0];
    const y = source[i + 1] - o[1];
    const z = source[i + 2] - o[2];
    const s = x * t[0] + y * t[1] + z * t[2];
    // Tissue above the bend's axis would turn inside out.
    const h = Math.min(x * n[0] + y * n[1] + z * n[2], R * 0.95);
    const w = x * u[0] + y * u[1] + z * u[2];
    const a = Math.min(theta, Math.max(0, s / R));
    const rest_ = s < 0 ? s : Math.max(0, s - R * theta);
    const c = Math.cos(a);
    const d = Math.sin(a);
    // Position along t and n after rolling.
    const along = d * (R - h) + c * rest_;
    const up = R - c * (R - h) + d * rest_;
    for (let k = 0; k < 3; k++) positions[i + k] = o[k] + u[k] * w + t[k] * along + n[k] * up;
  }
  return { positions, indices };
}

/** Shading data (normals as 16-bit integers, four per vertex) of the folded shape. */
export function foldShading(rest: MeshData, shading: Int16Array, fold: FlapFold, out: Int16Array): void {
  const { normal: n, direction: t, bend_radius_mm: R } = fold;
  const theta = (fold.angle_deg * Math.PI) / 180;
  const u = cross(t, n);
  const o = lerp(fold.hinge[0], fold.hinge[1], 0.5);
  for (let v = 0; v < rest.positions.length / 3; v++) {
    const p = v * 3;
    const q = v * 4;
    const s = (rest.positions[p] - o[0]) * t[0] + (rest.positions[p + 1] - o[1]) * t[1] + (rest.positions[p + 2] - o[2]) * t[2];
    const a = Math.min(theta, Math.max(0, s / R));
    const [c, d] = [Math.cos(a), Math.sin(a)];
    const [x, y, z] = [shading[q], shading[q + 1], shading[q + 2]];
    const nu = x * u[0] + y * u[1] + z * u[2];
    const nt = x * t[0] + y * t[1] + z * t[2];
    const nn = x * n[0] + y * n[1] + z * n[2];
    for (let k = 0; k < 3; k++) out[q + k] = u[k] * nu + (t[k] * c + n[k] * d) * nt + (n[k] * c - t[k] * d) * nn;
    out[q + 3] = shading[q + 3];
  }
}
