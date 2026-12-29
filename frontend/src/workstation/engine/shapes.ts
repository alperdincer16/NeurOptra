/** Small exact surfaces for trajectories, implants and tools, and their display geometry. */
import * as THREE from 'three';
import type { Implant, Trajectory, Vec3 } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import { corridorShape } from '@/lib/surgery/corridor';
import { add, along, cross, dot, normalize, pathLength, perpendicular, pointAlong, scale, sub } from '@/lib/vec';

/**
 * Closed surface swept along a path. `radii` gives the radius at every point; rings are mitered
 * at bends, so a customized path makes one connected corridor.
 */
export function sweep(points: Vec3[], radii: number[], sides = 40): MeshData {
  const n = points.length;
  const positions = new Float32Array((n * sides + 2) * 3);
  const indices: number[] = [];
  const directions = points.slice(1).map((p, i) => normalize(sub(p, points[i])));
  let side = perpendicular(directions[0]);
  for (let i = 0; i < n; i++) {
    const before = directions[Math.max(0, i - 1)];
    const after = directions[Math.min(n - 2, i)];
    const miter = normalize(add(before, after), after);
    // Carry the ring's starting direction along without twisting it.
    side = perpendicular(before, side);
    const other = cross(before, side);
    for (let s = 0; s < sides; s++) {
      const a = (s / sides) * Math.PI * 2;
      const radial = add(scale(side, Math.cos(a) * radii[i]), scale(other, Math.sin(a) * radii[i]));
      // Slide along the incoming direction onto the miter plane.
      const p = add(points[i], along(radial, before, -dot(radial, miter) / Math.max(0.2, dot(before, miter))));
      positions.set(p, (i * sides + s) * 3);
    }
  }
  positions.set(points[0], n * sides * 3);
  positions.set(points[n - 1], (n * sides + 1) * 3);
  for (let i = 0; i + 1 < n; i++) {
    for (let s = 0; s < sides; s++) {
      const a = i * sides + s;
      const b = i * sides + ((s + 1) % sides);
      indices.push(a, b, b + sides, a, b + sides, a + sides);
    }
  }
  for (let s = 0; s < sides; s++) {
    const next = (s + 1) % sides;
    indices.push(n * sides, next, s, n * sides + 1, (n - 1) * sides + s, (n - 1) * sides + next);
  }
  return { positions, indices: new Uint32Array(indices) };
}

export function sphereMesh(center: Vec3, radius: number, detail = 2): MeshData {
  const geometry = new THREE.IcosahedronGeometry(radius, detail);
  const source = geometry.getAttribute('position');
  const seen = new Map<string, number>();
  const positions: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i < source.count; i++) {
    const p = [source.getX(i), source.getY(i), source.getZ(i)];
    const key = p.map((v) => Math.round(v * 1e4)).join();
    let at = seen.get(key);
    if (at === undefined) {
      at = positions.length / 3;
      seen.set(key, at);
      positions.push(p[0] + center[0], p[1] + center[1], p[2] + center[2]);
    }
    indices.push(at);
  }
  geometry.dispose();
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

export function joinMeshes(meshes: MeshData[]): MeshData {
  const positions = new Float32Array(meshes.reduce((sum, m) => sum + m.positions.length, 0));
  const indices = new Uint32Array(meshes.reduce((sum, m) => sum + m.indices.length, 0));
  let v = 0;
  let t = 0;
  for (const mesh of meshes) {
    positions.set(mesh.positions, v * 3);
    for (let i = 0; i < mesh.indices.length; i++) indices[t + i] = mesh.indices[i] + v;
    v += mesh.positions.length / 3;
    t += mesh.indices.length;
  }
  return { positions, indices };
}

// ----------------------------------------------------------- trajectories

/** Radius of the access corridor at a distance from the entry point. */
export function corridorRadius(trajectory: Trajectory, at: number, length = pathLength(trajectory.points)): number {
  const { shape, entry_radius_mm: a, target_radius_mm: b } = trajectory.corridor;
  return shape === 'none' ? 0 : shape === 'cylinder' ? a : a + (b - a) * Math.min(1, Math.max(0, at / Math.max(length, 1e-6)));
}

/** The corridor as it is opened and as margins are measured to it: it starts in front of the entry. */
export function corridorMesh({ points, corridor: { shape, entry_radius_mm: entryRadiusMm, target_radius_mm: target } }: Trajectory): MeshData | null {
  if (shape === 'none' || points.length < 2) return null;
  const { path, radii } = corridorShape({ path: points, entryRadiusMm, targetRadiusMm: shape === 'cylinder' ? entryRadiusMm : target });
  return sweep(path, radii.map((radius) => Math.max(0.05, radius)), 48);
}

/** Screw or electrode in its planned position, in parts with their own appearance. */
export function implantParts(points: Vec3[], implant: Implant): { mesh: MeshData; color: string }[] {
  const length = pathLength(points);
  if (length < 0.1) return [];
  if (implant.kind === 'screw') {
    const entry = points[0];
    const axis = normalize(sub(points[points.length - 1], entry));
    const r = implant.diameter_mm / 2;
    const at = (mm: number) => along(entry, axis, mm);
    const shaft: MeshData[] = [sweep([at(0), at(implant.length_mm - r * 1.6), at(implant.length_mm)], [r * 0.82, r * 0.82, r * 0.15], 28), thread(entry, axis, r, implant.length_mm - r * 1.6)];
    return [
      { mesh: joinMeshes(shaft), color: '#c3ccd6' },
      { mesh: sweep([at(-implant.head_length_mm), at(0)], [implant.head_diameter_mm / 2, implant.head_diameter_mm / 2], 36), color: '#8f9bab' },
    ];
  }
  // An electrode's tip lies at the target; the lead leaves through the entry point.
  const r = implant.diameter_mm / 2;
  const reversed = [...points].reverse();
  const outside = along(reversed[reversed.length - 1], normalize(sub(reversed[reversed.length - 1], reversed[reversed.length - 2])), 15);
  const path = [...reversed, outside];
  const parts = [{ mesh: joinMeshes([sweep(path, path.map(() => r * 0.96), 20), sphereMesh(points[points.length - 1], r * 0.96)]), color: '#d7dbe2' }];
  for (let c = 0; c < implant.contacts; c++) {
    const from = implant.tip_length_mm + c * (implant.contact_length_mm + implant.contact_spacing_mm);
    if (from + implant.contact_length_mm > length) break;
    const ends = [pointAlong(reversed, from).point, pointAlong(reversed, from + implant.contact_length_mm).point];
    parts.push({ mesh: sweep(ends, [r * 1.08, r * 1.08], 20), color: '#e0b04a' });
  }
  return parts;
}

/** Helical ridge of a screw; appearance only, clearance uses the outer diameter. */
function thread(origin: Vec3, axis: Vec3, radius: number, length: number): MeshData {
  const pitch = Math.max(1.6, radius * 0.9);
  const steps = Math.max(8, Math.round((length / pitch) * 18));
  const x = perpendicular(axis);
  const y = cross(axis, x);
  const positions: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i <= steps; i++) {
    const at = (length * i) / steps;
    const a = ((at / pitch) * Math.PI * 2);
    const radial = add(scale(x, Math.cos(a)), scale(y, Math.sin(a)));
    const taper = Math.min(1, (length - at) / (pitch * 2) + 0.35);
    for (const [r, shift] of [[0.8, -0.28], [taper, 0], [0.8, 0.28]] as const) positions.push(...along(along(origin, axis, Math.max(0, at + shift * pitch)), radial, radius * Math.max(0.8, r)));
    if (i) {
      const v = i * 3;
      indices.push(v - 3, v, v - 2, v, v + 1, v - 2, v - 2, v + 1, v - 1, v + 1, v + 2, v - 1);
    }
  }
  return { positions: new Float32Array(positions), indices: new Uint32Array(indices) };
}

/** Contact centers of an electrode, tip first. */
export function contactCenters(points: Vec3[], implant: Extract<Implant, { kind: 'electrode' }>): Vec3[] {
  const reversed = [...points].reverse();
  return Array.from({ length: implant.contacts }, (_, c) => pointAlong(reversed, implant.tip_length_mm + c * (implant.contact_length_mm + implant.contact_spacing_mm) + implant.contact_length_mm / 2).point);
}

// ---------------------------------------------------------------- display

/** Geometry with the packed normals that the scene's materials expect. */
export function shadedGeometry(mesh: MeshData): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(mesh.positions, 3));
  geometry.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
  const flat = geometry.toNonIndexed();
  geometry.dispose();
  smoothNormals(flat, 42);
  return flat;
}

/** Vertex normals that keep edges sharper than `angle` degrees. */
function smoothNormals(geometry: THREE.BufferGeometry, angle: number): void {
  const p = geometry.getAttribute('position');
  const faces: Vec3[] = [];
  const around = new Map<string, number[]>();
  const key = (i: number) => `${Math.round(p.getX(i) * 1e3)},${Math.round(p.getY(i) * 1e3)},${Math.round(p.getZ(i) * 1e3)}`;
  for (let i = 0; i < p.count; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k): Vec3 => [p.getX(i + k), p.getY(i + k), p.getZ(i + k)]);
    faces.push(cross(sub(b, a), sub(c, a)));
    for (let k = 0; k < 3; k++) {
      const id = key(i + k);
      const list = around.get(id);
      if (list) list.push(i / 3);
      else around.set(id, [i / 3]);
    }
  }
  const limit = Math.cos((angle * Math.PI) / 180);
  const shading = new Int16Array(p.count * 4);
  for (let i = 0; i < p.count; i++) {
    const own = normalize(faces[Math.floor(i / 3)]);
    let sum: Vec3 = [0, 0, 0];
    for (const face of around.get(key(i))!) if (dot(normalize(faces[face]), own) >= limit) sum = add(sum, faces[face]);
    const n = normalize(sum, own);
    shading.set([n[0] * 32767, n[1] * 32767, n[2] * 32767, 0], i * 4);
  }
  geometry.setAttribute('aShade', new THREE.BufferAttribute(shading, 4, true));
}

export function lineGeometry(points: Vec3[], closed = false): THREE.BufferGeometry {
  const list = closed && points.length > 2 ? [...points, points[0]] : points;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(list.flat()), 3));
  return geometry;
}

/** Outline of a small mesh on a plane, as segments in world space. */
export function smallContour(mesh: MeshData, normal: Vec3, offset: number): [Vec3, Vec3][] {
  const out: [Vec3, Vec3][] = [];
  const { positions, indices } = mesh;
  const vertex = (i: number): Vec3 => [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]];
  for (let t = 0; t < indices.length; t += 3) {
    const v = [vertex(indices[t]), vertex(indices[t + 1]), vertex(indices[t + 2])];
    const d = v.map((p) => dot(p, normal) - offset);
    const cuts: Vec3[] = [];
    for (let k = 0; k < 3; k++) {
      const next = (k + 1) % 3;
      if (d[k] >= 0 !== d[next] >= 0) cuts.push(along(v[k], sub(v[next], v[k]), d[k] / (d[k] - d[next])));
    }
    if (cuts.length === 2) out.push([cuts[0], cuts[1]]);
  }
  return out;
}
