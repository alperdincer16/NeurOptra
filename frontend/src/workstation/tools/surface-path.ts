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
interface Surface {
  data: MeshData;
  toWorld: number[];
  toLocal: number[];
  closest: (p: Vec3) => { point: Vec3; face: number; normal: Vec3 };
  /** Where the line through a point along `normal` meets faces that look the same way */
  facing: (p: Vec3, normal: Vec3) => Vec3[];
  /** The walls that a line meets on its way from one point to another, in the coordinates of `data`; `out`: it leaves the structure there */
  between: (from: Vec3, to: Vec3) => { face: number; out: boolean }[];
}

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
    facing(world, normal) {
      const line = new THREE.Ray(new THREE.Vector3(...transformPoint(toLocal, world)), new THREE.Vector3(...normalize(transformDirection(toLocal, normal))));
      const ahead = bvh.raycast(line, THREE.BackSide);
      line.direction.negate();
      return [...ahead, ...bvh.raycast(line, THREE.FrontSide)].map((hit) => transformPoint(object.transform, hit.point.toArray() as Vec3));
    },
    between(from, to) {
      const way = new THREE.Vector3(...normalize(sub(to, from)));
      return bvh.raycast(new THREE.Ray(new THREE.Vector3(...from), way), THREE.DoubleSide, 1e-4, dist(from, to)).sort((a, b) => a.distance - b.distance)
        .map((hit) => ({ face: hit.faceIndex!, out: hit.face!.normal.dot(way) > 0 }));
    },
  };
}

/** Points every `spacing` mm between the given ones, pulled onto the surface. */
export function follow(meshId: string, points: Vec3[], closed: boolean, spacing = 1.5): Vec3[] {
  const surface = surfaceOf(meshId);
  const list = closed ? [...points, points[0]] : points;
  if (!surface || list.length < 2) return points;
  const out: Vec3[] = [list[0]];
  const normals = list.map((p) => surface.closest(p).normal);
  /** The straight line between two clicks runs below a curved surface, and can be nearer to the other side of a thin wall. The curve stays on the side it was clicked on. */
  const pulled = (p: Vec3, normal: Vec3): Vec3 => {
    const nearest = surface.closest(p);
    const last = out[out.length - 1];
    return dot(nearest.normal, normal) >= 0 ? nearest.point : surface.facing(p, normal).reduce((best, q) => (dist(q, last) < dist(best, last) ? q : best), nearest.point);
  };
  for (let i = 1; i < list.length; i++) {
    const steps = Math.max(1, Math.round(dist(list[i - 1], list[i]) / spacing));
    for (let s = 1; s < steps; s++) out.push(pulled(lerp(list[i - 1], list[i], s / steps), lerp(normals[i - 1], normals[i], s / steps)));
    if (!closed || i < list.length - 1) out.push(list[i]);
  }
  return out;
}

/** Triangles with a longer edge are divided where an outline crosses them, into parts of this size. Surfaces made from images have few of them, imported ones can have nothing else. */
const LARGE_MM = 3;
const PART_MM = 1.5;

type Flat = [number, number];
const twiceArea = (p: Flat[]): number => p.reduce((sum, [x, y], i) => { const [u, v] = p[(i + 1) % p.length]; return sum + x * v - u * y; }, 0);
/** Share of a flat triangle that lies inside of an outline: what is left of the outline between the three sides. */
function enclosed(triangle: Flat[], outline: Flat[]): number {
  const whole = twiceArea(triangle);
  if (!whole) return 0;
  let rest = outline;
  triangle.forEach((from, i) => {
    const to = triangle[(i + 1) % 3];
    const side = (p: Flat) => ((to[0] - from[0]) * (p[1] - from[1]) - (to[1] - from[1]) * (p[0] - from[0])) * Math.sign(whole);
    rest = rest.flatMap((p, k) => {
      const q = rest[(k + 1) % rest.length];
      const [at, next] = [side(p), side(q)];
      const t = at / (at - next);
      return [...(at >= 0 ? [p] : []), ...(at >= 0 !== next >= 0 ? [[p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t] as Flat] : [])];
    });
  });
  return Math.min(1, Math.abs(twiceArea(rest) / whole));
}

/** Of the map inside an outline, a surface that closes covers this much at least */
const CLOSES = 0.95;
/** Less than this share of a surface is its uneven edge, and no other side of a wall */
const SPECK = 0.02;
/** Other depths to look from, as parts of the first one */
const POLES = [1.5, 2.2, 0.7];

/**
 * Surface enclosed by an outline: triangles reached from it on the inside without crossing the
 * "fence" that stands on the outline along the surface normals. Triangles on the fence count by
 * the share that lies inside.
 *
 * What lies in a furrow is part of it, overhanging walls as well: beneath each of them the surface
 * comes back, so that seen from outside it covers the inside of the outline once. Through an
 * opening, or over an edge, it goes on to the other side of the wall and does not come back. There
 * the area ends, and `gap` says so: neither the other side counts nor the wall of the opening.
 */
export function patch(meshId: string, points: Vec3[]): { areaMm2: number; outline: Vec3[]; faces: Uint32Array; gap: 'opening' | 'edge' | null } | null {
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
  let pole = add(middle, scale(axis, -Math.max(30, reach * 1.4)));
  const flat = (p: Vec3): Flat => {
    const d = sub(p, pole);
    const h = Math.max(1e-3, dot(d, axis));
    const lateral = sub(d, scale(axis, dot(d, axis)));
    const r = Math.atan2(norm(lateral), h);
    const l = norm(lateral) || 1;
    return [(dot(lateral, x) / l) * r, (dot(lateral, y) / l) * r];
  };
  let polygon = local.map(flat);
  const inside = (p: Vec3): boolean => {
    // Never wrap around to the far side of the head.
    if (dist(p, middle) > reach * 2.5) return false;
    const [u, v] = flat(p);
    let hit = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      if (polygon[i][1] > v !== polygon[j][1] > v && u < ((polygon[j][0] - polygon[i][0]) * (v - polygon[i][1])) / (polygon[j][1] - polygon[i][1]) + polygon[i][0]) hit = !hit;
    }
    return hit;
  };
  /** Share of a triangle inside. A large one is halved along the outline, until its parts are small enough to be cut by it. */
  const shareOf = (corners: [Vec3, Vec3, Vec3], whole = true): number => {
    const share = corners.filter(inside).length / 3;
    const [a, b, c] = corners;
    const lengths = [dist(b, c), dist(c, a), dist(a, b)];
    const longest = Math.max(...lengths);
    if (whole && !(longest > LARGE_MM)) return share % 1 ? enclosed(corners.map(flat), polygon) : share;
    const mid = scale(add(add(a, b), c), 1 / 3);
    // The points of the outline are 1.5 mm apart.
    const around = Math.max(...corners.map((p) => dist(p, mid))) + 1;
    if (share % 1 === 0 && inside(mid) === (share === 1) && local.every((p) => dist(p, mid) > around)) return share;
    if (!(longest > PART_MM)) return enclosed(corners.map(flat), polygon);
    const k = lengths.indexOf(longest);
    const [tip, from, to] = [corners[k], corners[(k + 1) % 3], corners[(k + 2) % 3]];
    const half = lerp(from, to, 0.5);
    return (shareOf([tip, from, half], false) + shareOf([tip, half, to], false)) / 2;
  };
  const { positions, indices } = surface.data;
  const { triangleNeighbors } = topologyOf(surface.data);
  const vertex = (i: number): Vec3 => [positions[i * 3], positions[i * 3 + 1], positions[i * 3 + 2]];
  const cornersOf = (f: number) => [0, 1, 2].map((k) => vertex(indices[f * 3 + k])) as [Vec3, Vec3, Vec3];
  let shares = new Map<number, number>();
  const encloses = (f: number): boolean => {
    if (!shares.has(f)) shares.set(f, shareOf(cornersOf(f)));
    return shares.get(f)! > 0;
  };
  /** The faces that count and hang together with others that do */
  const reached = (starts: readonly number[], counts: (f: number) => boolean): Set<number> => {
    const found = new Set(starts.filter(counts));
    for (const f of found) {
      for (let k = 0; k < 3; k++) {
        const n = triangleNeighbors[f * 3 + k];
        if (n !== 0xffffffff && !found.has(n) && counts(n)) found.add(n);
      }
    }
    return found;
  };
  const areaOf = (faces: Iterable<number>): number => {
    let area = 0;
    for (const f of faces) {
      const [a, b, c] = cornersOf(f).map((p) => transformPoint(surface.toWorld, p));
      area += (norm(cross(sub(b, a), sub(c, a))) / 2) * shares.get(f)!;
    }
    return area;
  };
  // The points of the outline lead to what it encloses, on the side where it was drawn. Its middle lies inside a curved structure, where the other side of a thin wall is nearer, and that of a crescent lies outside of it.
  const under = outline.map((p) => surface.closest(p).face);
  const enclosedFaces = (): Set<number> => {
    const faces = reached(under, encloses);
    return faces.size ? faces : reached([surface.closest(center).face], encloses);
  };
  let inner = enclosedFaces();
  let areaMm2 = areaOf(inner);
  let gap: 'opening' | 'edge' | null = null;
  const closes = (faces: Set<number>): boolean => {
    let covered = 0;
    for (const f of faces) covered += twiceArea(cornersOf(f).map(flat)) * shares.get(f)!;
    return covered >= CLOSES * Math.abs(twiceArea(polygon));
  };
  const first = { pole, polygon, shares };
  // The pole can lie in a deep furrow, with the surface all around it. From another one it is seen to close.
  const closesFrom = (depth: number): boolean => {
    pole = add(middle, scale(sub(first.pole, middle), depth));
    polygon = local.map(flat);
    shares = new Map();
    return closes(enclosedFaces());
  };
  const isOpen = !closes(inner) && !POLES.some(closesFrom);
  ({ pole, polygon, shares } = first);
  if (isOpen) {
    const normalOf = (f: number): Vec3 => { const [a, b, c] = cornersOf(f); return normalize(cross(sub(b, a), sub(c, a))); };
    const middleOf = (f: number): Vec3 => scale(cornersOf(f).reduce(add), 1 / 3);
    const otherSide = [...inner].filter((f) => {
      const at = middleOf(f);
      if (dot(normalOf(f), sub(at, pole)) >= 0) return false;
      // Beneath an overhanging wall of a furrow comes its other wall or its floor.
      const beneath = surface.between(at, pole).find(({ face }) => inner.has(face));
      return !beneath || beneath.out;
    });
    if (areaOf(otherSide) > SPECK * areaMm2) {
      const outwards = normals.map((n) => normalize(transformDirection(surface.toLocal, n)));
      /** More than 60 degrees from where the surface around it faces */
      const isSteep = (f: number): boolean => {
        const at = middleOf(f);
        const around = outwards.reduce((sum, n, i) => add(sum, scale(n, 1 / (dist(at, local[i]) ** 2 + 25))), [0, 0, 0] as Vec3);
        return dot(normalOf(f), normalize(around, axis)) < 0.5;
      };
      const beyond = new Set(otherSide);
      const left = reached(otherSide, (f) => beyond.has(f) || (inner.has(f) && isSteep(f)));
      gap = under.some((f) => left.has(f)) ? 'edge' : 'opening';
      inner = reached(under, (f) => inner.has(f) && !left.has(f));
      areaMm2 = areaOf(inner);
    }
  }
  return areaMm2 ? { areaMm2, outline, faces: new Uint32Array([...inner].filter((f) => shares.get(f)! > 0.5)).sort(), gap } : null;
}
export const SURFACE_PATHS = { follow, patch };
