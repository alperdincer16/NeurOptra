/** Curves that follow a surface between clicked points, and the patch such a curve encloses. */
import * as THREE from 'three';
import type { Vec3 } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import { topologyOf } from '@/lib/geometry/topology';
import { add, along, cross, dist, dot, invertAffine, lerp, norm, normalize, scale, sub, transformDirection, transformPoint } from '@/lib/vec';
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

/** Of the map inside an outline, a surface that closes covers all but this share */
const OPEN = 0.005;
/** No furrow is deeper. A surface that goes on further has found a narrow way into another part of the structure */
const DEEP_MM = 60;
/** Less than this share of a surface is its uneven edge, and no other side of a wall */
const SPECK = 0.02;
/** As seen from so far below, the fence around an outline goes straight down */
const FAR_MM = 1000;
/** The wall of an opening turns away from the surface around it, and at its edge from the face before it, by more than this, in degrees */
const WALL_DEG = 35;

/**
 * Surface enclosed by an outline: triangles reached from it on the inside without crossing the
 * "fence" that goes down from the outline to a point below it. Triangles on the fence count by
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
  const local = outline.map((p) => transformPoint(surface.toLocal, p));
  const middle = transformPoint(surface.toLocal, center);
  // Square to the outline, on the side where it was drawn. The walls of furrows would turn the mean of the normals aside.
  const outwards = normals.map((n) => normalize(transformDirection(surface.toLocal, n)));
  const mean = normalize(outwards.reduce(add));
  const spanned = local.reduce((sum, p, i) => add(sum, cross(sub(p, middle), sub(local[(i + 1) % count], middle))), [0, 0, 0] as Vec3);
  const axis = normalize(scale(spanned, Math.sign(dot(spanned, mean)) || 1), mean);
  // Flatten around the middle: angle and distance, so that strongly curved patches do not fold.
  const x = normalize(cross(Math.abs(axis[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0], axis));
  const y = cross(axis, x);
  const reach = Math.max(...local.map((p) => dist(p, middle)));
  const beside = (d: Vec3): Vec3 => sub(d, scale(axis, dot(d, axis)));
  let pole: Vec3;
  let polygon: Flat[];
  let shares: Map<number, number>;
  const flat = (p: Vec3): Flat => {
    const d = sub(p, pole);
    const h = Math.max(1e-3, dot(d, axis));
    const lateral = beside(d);
    const r = Math.atan2(norm(lateral), h);
    const l = norm(lateral) || 1;
    return [(dot(lateral, x) / l) * r, (dot(lateral, y) / l) * r];
  };
  const inside = (p: Vec3): boolean => {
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
  const middleOf = (f: number): Vec3 => scale(cornersOf(f).reduce(add), 1 / 3);
  const neighborsOf = (f: number): number[] => [0, 1, 2].map((k) => triangleNeighbors[f * 3 + k]).filter((n) => n !== 0xffffffff);
  const encloses = (f: number): boolean => {
    if (!shares.has(f)) shares.set(f, shareOf(cornersOf(f)));
    return shares.get(f)! > 0;
  };
  /** The faces that count and hang together with others that do, without going over an edge that is too sharp */
  const reached = (starts: readonly number[], counts: (f: number) => boolean, goesOver: (from: number, to: number) => boolean = () => true): Set<number> => {
    const found = new Set(starts.filter(counts));
    for (const f of found) for (const n of neighborsOf(f)) if (!found.has(n) && counts(n) && goesOver(f, n)) found.add(n);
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
  /** What the outline encloses, with the pole this far below it, and whether the surface closes there */
  const fenced = (depth: number): { faces: Set<number>; closes: boolean } => {
    pole = add(middle, scale(axis, -depth));
    polygon = local.map(flat);
    shares = new Map();
    let faces = reached(under, encloses);
    if (!faces.size) faces = reached([surface.closest(center).face], encloses);
    const lowest = Math.min(...local.map((p) => dist(p, pole))) - DEEP_MM;
    let covered = 0;
    let deep = false;
    for (const f of faces) {
      covered += twiceArea(cornersOf(f).map(flat)) * shares.get(f)!;
      deep ||= dist(middleOf(f), pole) < lowest;
    }
    return { faces, closes: !deep && Math.abs(1 - covered / Math.abs(twiceArea(polygon))) < OPEN };
  };
  // Straight down, unless the surface bends away like a ball or a tube: then towards the point around which it bends.
  // Where it does not close, a fence that comes together sooner can keep out a way around that lies at its edge.
  const bend = local.reduce((sum, p, i) => sum + dot(outwards[i], beside(sub(p, middle))), 0);
  const round = local.reduce((sum, p, i) => sum + Math.max(0, dot(outwards[i], axis)) * norm(beside(sub(p, middle))) ** 2, 0) / bend;
  const ball = bend > 0 ? Math.min(FAR_MM, Math.max(round, reach / 20)) : FAR_MM;
  const depths = [...(ball < reach ? [ball, FAR_MM] : [FAR_MM, ball]), reach * 4, reach * 2, reach];
  let view = fenced(depths[0]);
  for (let i = 1; i < depths.length && !view.closes; i++) view = fenced(depths[i]);
  let gap: 'opening' | 'edge' | null = null;
  let inner = view.faces;
  if (!view.closes) {
    inner = fenced(depths[0]).faces;
    const normalOf = (f: number): Vec3 => { const [a, b, c] = cornersOf(f); return normalize(cross(sub(b, a), sub(c, a))); };
    // An outline that goes over an edge lies on other sides as well.
    const most = Math.max(...outwards.map((n) => dot(n, axis)));
    const around = local.flatMap((p, i) => (dot(outwards[i], axis) > most * 0.5 ? [{ p, n: outwards[i] }] : []));
    // How much its normal turns for each millimeter, as on a ball
    const [p0, n0] = [around.map(({ p }) => p), around.map(({ n }) => n)].map((all) => scale(all.reduce(add), 1 / all.length));
    const turn = around.reduce((sum, { p, n }) => sum + dot(sub(n, n0), sub(p, p0)), 0) / around.reduce((sum, { p }) => sum + dist(p, p0) ** 2, 0);
    const alike = (a: Vec3, b: Vec3): boolean => dot(a, b) > Math.cos((WALL_DEG * Math.PI) / 180);
    /** Faces as the surface around it does */
    const isOuter = (f: number): boolean => {
      const [n, at] = [normalOf(f), middleOf(f)];
      const level = around.reduce((sum, one) => add(sum, scale(along(one.n, sub(at, one.p), turn), 1 / (dist(at, one.p) ** 2 + 25))), [0, 0, 0] as Vec3);
      return dot(n, sub(at, pole)) > 0 && alike(n, normalize(level, axis));
    };
    /** Looks down with nothing of the surface beneath. Beneath an overhanging wall of a furrow comes its other wall or its floor. */
    const isOtherSide = (f: number): boolean => {
      const at = middleOf(f);
      if (dot(normalOf(f), sub(at, pole)) >= 0) return false;
      const beneath = surface.between(at, pole).find(({ face }) => inner.has(face));
      return !beneath || beneath.out;
    };
    const outer = reached(under, (f) => inner.has(f) && isOuter(f), (from, to) => alike(normalOf(from), normalOf(to)));
    const least = areaOf(inner) * SPECK;
    /** Hollows that lead to the other side, and free edges of a surface without thickness */
    const open = new Set<number>();
    const seen = new Set(outer);
    for (const f of inner) {
      if (seen.has(f)) continue;
      const hollow = reached([f], (g) => inner.has(g) && !outer.has(g));
      hollow.forEach((g) => seen.add(g));
      if (areaOf([...hollow].filter(isOtherSide)) > least) hollow.forEach((g) => open.add(g));
    }
    const ends = [...inner].filter((f) => open.has(f) || neighborsOf(f).length < 3);
    if (ends.length) gap = ends.some((f) => under.includes(f)) ? 'edge' : 'opening';
    inner = reached(under, (f) => inner.has(f) && !open.has(f));
  }
  const areaMm2 = areaOf(inner);
  return areaMm2 ? { areaMm2, outline, faces: new Uint32Array([...inner].filter((f) => shares.get(f)! > 0.5)).sort(), gap } : null;
}
export const SURFACE_PATHS = { follow, patch };
