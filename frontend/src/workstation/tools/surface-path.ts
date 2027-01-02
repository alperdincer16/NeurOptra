/** Curves that follow a surface between clicked points, and what such a curve encloses. */
import * as THREE from 'three';
import type { Vec3 } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import { topologyOf } from '@/lib/geometry/topology';
import { add, along, centroid, cross, dist, dot, invertAffine, lerp, norm, normalize, pathLength, perpendicular, resample, scale, sub, transformDirection, transformPoint } from '@/lib/vec';
import { bvhOf } from '../engine/mesh-prep';
import { hasSession, session } from '../session';
import { tissueOf } from '../state/anatomy';
import { findMesh, fromImages } from '../state/case';
import { beganWith } from '../state/kept';
import { isSimulated, stageObjectOf } from '../state/plan';

const target = new THREE.Vector3();
interface Surface {
  data: MeshData;
  toWorld: number[];
  toLocal: number[];
  closest: (p: Vec3) => { point: Vec3; face: number; normal: Vec3 };
  /** Where the line through a point along `normal` meets faces that look the same way: on the way along it, and on the way back */
  facing: (p: Vec3, normal: Vec3) => [Vec3[], Vec3[]];
  /** For each wall that a ray meets within `reach` mm, in the coordinates of `data`: whether it leaves the structure there */
  leaves: (from: Vec3, way: Vec3, reach: number) => boolean[];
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
      return [ahead, bvh.raycast(line, THREE.FrontSide)].map((hits) => hits.map((hit) => transformPoint(object.transform, hit.point.toArray() as Vec3))) as [Vec3[], Vec3[]];
    },
    leaves(from, way, reach) {
      const line = new THREE.Ray(new THREE.Vector3(...from), new THREE.Vector3(...way));
      return bvh.raycast(line, THREE.DoubleSide, 0, reach).map((hit) => hit.face!.normal.dot(line.direction) > 0);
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
  /**
   * The straight line between two clicks runs below a curved surface, and can be nearer to the other side of a thin wall. The curve
   * stays on the side it was clicked on, which lies above it there. Much higher, or beside the walls of a furrow, it is something else.
   */
  const pulled = (p: Vec3, normal: Vec3, length: number): Vec3 => {
    const nearest = surface.closest(p);
    const side = dot(nearest.normal, normal);
    if (side >= 0) return nearest.point;
    const last = out[out.length - 1];
    const [ahead, behind] = surface.facing(p, normal);
    const above = side < -0.2 ? ahead.filter((q) => dist(p, q) < length / 4) : [];
    return (above.length ? above : [nearest.point, ...ahead, ...behind]).reduce((best, q) => (dist(q, last) < dist(best, last) ? q : best));
  };
  for (let i = 1; i < list.length; i++) {
    const length = dist(list[i - 1], list[i]);
    const steps = Math.max(1, Math.round(length / spacing));
    for (let s = 1; s < steps; s++) out.push(pulled(lerp(list[i - 1], list[i], s / steps), lerp(normals[i - 1], normals[i], s / steps), length));
    if (!closed || i < list.length - 1) out.push(list[i]);
  }
  return out;
}

/** Triangles with a longer edge are divided where an outline crosses them. Surfaces made from images have few of them, imported ones can have nothing else. */
const LARGE_MM = 3;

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

const isLeft = (a: Flat, b: Flat, c: Flat): boolean => (b[0] - a[0]) * (c[1] - a[1]) > (b[1] - a[1]) * (c[0] - a[0]);
/** Whether two lines cross each other */
const cut = (a: Flat, b: Flat, c: Flat, d: Flat): boolean => isLeft(a, b, c) !== isLeft(a, b, d) && isLeft(c, d, a) !== isLeft(c, d, b);

/** A loop of an outline that encloses less than this share of it comes from a line drawn by hand that runs over its own beginning */
const LOOP = 0.05;
/** An outline without such loops, as seen along `up`. Null where it crosses itself otherwise. */
function untangled(outline: Vec3[], up: Vec3): Vec3[] | null {
  const x = perpendicular(up);
  const y = cross(up, x);
  const flat = (p: Vec3): Flat => [dot(p, x), dot(p, y)];
  const map = outline.map(flat);
  for (let i = 0; i < map.length; i++) for (let j = i + 2; j < map.length - (i ? 0 : 1); j++) {
    if (!cut(map[i], map[i + 1], map[j], map[(j + 1) % map.length])) continue;
    const loops = [outline.slice(i + 1, j + 1), [...outline.slice(0, i + 1), ...outline.slice(j + 1)]];
    const [inner, outer] = loops.map((loop) => Math.abs(twiceArea(loop.map(flat))));
    return Math.min(inner, outer) < LOOP * (inner + outer) ? untangled(loops[inner < outer ? 1 : 0], up) : null;
  }
  return outline;
}

/** Of the map inside an outline, a surface that closes covers all but this share */
const OPEN = 0.01;
/** No furrow is deeper. A surface that goes on further has found a narrow way into another part of the structure */
export const DEEP_MM = 60;
/** As seen from so far below, the fence around an outline goes straight down */
const FAR_MM = 1000;
/**
 * More than this share of an outline lies below other parts of the structure only where it runs around
 * it, like a ring around a neck, or around the widest place of something uneven. Gyri hang over as well,
 * but there the surface lies within the outline and not beside it: its normals agree with the axis by
 * more than `BESIDE`.
 */
const BELOW = { brain: 0.25, other: 0.05 };
const BESIDE = 0.35;
/** Half of something round has two to three times the area straight across it. What goes on like a tube has more than this */
const TALL = 4;
/** Around a neck, the structure goes on beyond the outline and above it. Elsewhere it is less than this share of the surface */
const BEYOND = 0.1;
/** An outline around the widest place divides a closed surface in two. A part with more than this share of it is larger than the other one by more than a tenth */
const HALF = 0.525;
/** With an opening larger than this share of what the outline spans, a surface has no second part that closes. Smaller ones are holes in it. */
const HOLE = 0.5;
/** What lies nearer to a surface than this is as it was reconstructed there */
const UNCHANGED_MM = 0.5;
/** Roofs of cavities look more than 30 degrees downwards. Less than this share of a surface is its uneven edge */
const ROOF = -0.5;
const SPECK = 0.005;

/** The surfaces that a structure was reconstructed as: the one that the plan began with, the one that the case has, and the one shown if no step has changed it */
function reconstructed(meshId: string): string[] {
  const root = fromImages(findMesh(meshId)!);
  const shown = stageObjectOf(meshId)?.version_id;
  return root ? [...new Set([beganWith(root), root.current_version.id, shown])].filter((id) => id !== undefined && root.reconstruction_ids.includes(id)) as string[] : [];
}
/**
 * Reads what `patch` compares a brain with that a step has changed. Null if nothing has to be read, otherwise whether the
 * case is still open when that is done. What cannot be read counts as changed everywhere.
 */
export function prepareOutline(meshId: string): Promise<boolean> | null {
  const object = stageObjectOf(meshId);
  if (!object || !isSimulated(object) || tissueOf(findMesh(meshId)?.structure ?? '') !== 'brain') return null;
  const opened = session();
  const missing = reconstructed(meshId).filter((id) => !opened.meshes.exact(id));
  if (!missing.length) return null;
  return Promise.allSettled(missing.map((id) => opened.meshes.load({ id, triangle_count: 0 }, 0))).then(() => hasSession() && session() === opened);
}

/** Why the area of a surface inside an outline cannot be told */
export type Across = 'open' | 'deep' | 'folded' | 'ring';
/**
 * What an outline encloses. It has the area of the surface where that closes: seen from outside, it
 * covers the inside of the outline once. What lies in a furrow is part of it, overhanging walls as
 * well: beneath each of them the surface comes back. In every other case `across` says why not, and
 * only the area straight across the outline can be told. Null where it encloses nothing.
 */
export type Patch = { outline: Vec3[]; areaMm2: number; across?: undefined } | { outline: Vec3[]; across: Across };

/**
 * What an outline encloses of a surface as the step shows it now, also when the answer is taken later: what `prepareOutline`
 * reads can still be on its way, and the user can have gone on to another step.
 */
export function outlined(meshId: string, points: Vec3[]): () => Patch | 'crosses' | null {
  const surface = surfaceOf(meshId);
  if (!surface || points.length < 3) return () => null;
  const drawn = follow(meshId, points, true);
  const tissue = tissueOf(findMesh(meshId)?.structure ?? '');
  const compared = isSimulated(stageObjectOf(meshId)!) ? reconstructed(meshId) : null;
  return () => patchOf(surface, drawn, tissue, compared);
}
export const patch = (meshId: string, points: Vec3[]): Patch | 'crosses' | null => outlined(meshId, points)();
/**
 * The surface are the triangles reached from the outline on the inside without crossing the "fence"
 * that goes down from it to a point below it. Triangles on the fence count by the share that lies inside.
 * `compared`: the reconstructions of a surface that a step has changed
 */
function patchOf(surface: Surface, drawn: Vec3[], tissue: ReturnType<typeof tissueOf>, compared: string[] | null): Patch | 'crosses' | null {
  const around = (line: Vec3[]): Vec3 => { const o = centroid(line); return line.reduce((sum, p, i) => add(sum, cross(sub(p, o), sub(line[(i + 1) % line.length], o))), [0, 0, 0] as Vec3); };
  // Loops that run the other way take away from the sum over the sides. Around a neck it is the normals that cancel out.
  const facing = centroid(drawn.map((p) => surface.closest(p).normal));
  const outline = untangled(drawn, normalize(norm(facing) > 0.3 ? facing : around(drawn)));
  if (!outline) return 'crosses';
  const hits = outline.map((p) => surface.closest(p));
  // Across a furrow the points of the outline lie farther apart.
  const local = outline.flatMap((p, i) => resample([p, outline[(i + 1) % outline.length]], 1.5).slice(0, -1)).map((p) => transformPoint(surface.toLocal, p));
  const outwards = hits.map(({ normal }) => normalize(transformDirection(surface.toLocal, normal)));
  const middle = centroid(local);
  // Square to the outline, on the side where it was drawn. The walls of furrows would turn the mean of the normals aside.
  const spanned = around(local);
  if (!(norm(spanned) > 2)) return null; // less than 1 mm²: a line drawn there and back
  let axis = normalize(scale(spanned, Math.sign(dot(spanned, centroid(outwards))) || 1));
  const reach = Math.max(...local.map((p) => dist(p, middle)));
  const isBelow = ({ point }: { point: Vec3 }, i: number): boolean => {
    // Just inside, also at a sharp edge
    const leaves = surface.leaves(along(lerp(transformPoint(surface.toLocal, point), middle, 0.001), outwards[i], -0.05), axis, reach);
    return !leaves.length || !leaves.every(Boolean);
  };
  // As long as the outline runs where no step has changed it. What a step has opened can have a cavity, which goes on beyond an outline as well.
  const isUnchanged = (): boolean => !compared || compared.some((id) => {
    const from = session().meshes.peek(id);
    if (!from || from.preview) return false;
    const bvh = bvhOf(from.data, from.gpu.prepared);
    return hits.every(({ point }) => (bvh.closestPointToPoint(target.set(...transformPoint(surface.toLocal, point)), {} as never, 0, UNCHANGED_MM)?.distance ?? Infinity) < UNCHANGED_MM);
  });
  const isFurrowed = tissue === 'brain' && isUnchanged();
  const below = hits.filter(isBelow).length / hits.length;
  const isBeside = dot(centroid(outwards), axis) < BESIDE;

  // Everything is looked at from the point below, where a fence is a line and a straight edge stays straight.
  const x = perpendicular(axis);
  let y = cross(axis, x);
  let pole: Vec3;
  let polygon: Flat[];
  /** Whether the fence has met the surface somewhere else than at the outline */
  let isCutFarOff: boolean;
  const flat = (p: Vec3): Flat => { const d = sub(p, pole); const h = Math.max(1e-3, dot(d, axis)); return [dot(d, x) / h, dot(d, y) / h]; };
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
  // Asked for every triangle, so without a root
  const isNear = (p: Vec3, mm: number): boolean => local.some((q) => (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2 < mm * mm);
  /** Area of a triangle inside, in space and on the map. A large one is halved along the outline, until its parts are small enough to be cut by it. */
  const partOf = (corners: [Vec3, Vec3, Vec3], within = corners.filter(inside).length): [number, number] => {
    const [a, b, c] = corners;
    const mid = centroid(corners);
    const lengths = [dist(b, c), dist(c, a), dist(a, b)];
    const longest = Math.max(...lengths);
    // The points of the outline are 1.5 mm apart.
    const isCut = within % 3 !== 0 || isNear(mid, longest + 1);
    if (isCut && longest > LARGE_MM) {
      const k = lengths.indexOf(longest);
      const half = lerp(corners[(k + 1) % 3], corners[(k + 2) % 3], 0.5);
      const halves = [partOf([corners[k], corners[(k + 1) % 3], half]), partOf([corners[k], half, corners[(k + 2) % 3]])];
      return [halves[0][0] + halves[1][0], halves[0][1] + halves[1][1]];
    }
    if (within % 3 !== 0 && !isNear(mid, longest + 1)) isCutFarOff = true;
    const map = corners.map(flat);
    const share = isCut ? enclosed(map, polygon) : within / 3;
    const [p, q, r] = corners.map((v) => transformPoint(surface.toWorld, v));
    return [(share * norm(cross(sub(q, p), sub(r, p)))) / 2, share * twiceArea(map)];
  };
  const height = (p: Vec3): number => dot(sub(p, middle), axis);
  const lowest = (): number => Math.min(...local.map(height));
  /** What the outline encloses with the pole this far below it, whether the surface closes there or goes on beyond the fence, and the area of roofs in it */
  const fenced = (depth: number): { areaMm2: number; closes: boolean; deep: boolean; roofMm2: number; goesOn: boolean } => {
    const deepest = lowest() - DEEP_MM;
    pole = along(middle, axis, -depth);
    polygon = local.map(flat);
    isCutFarOff = false;
    const known = new Map<number, boolean>();
    const isInside = (i: number): boolean => { if (!known.has(i)) known.set(i, inside(vertex(i))); return known.get(i)!; };
    const parts = new Map<number, [number, number]>();
    const reached = new Set<number>();
    const enter = (f: number): void => {
      if (!parts.has(f)) { const t = [0, 1, 2].map((k) => indices[f * 3 + k]); parts.set(f, partOf(t.map(vertex) as [Vec3, Vec3, Vec3], t.filter(isInside).length)); }
      if (parts.get(f)![0]) reached.add(f);
    };
    // The points of the outline lead to what it encloses, on the side where it was drawn. Its middle lies inside a curved structure, where the other side of a thin wall is nearer, and that of a crescent lies outside of it.
    hits.forEach(({ face }) => enter(face));
    const onFence: number[] = [];
    let [areaMm2, covered, roofMm2] = [0, 0, 0];
    for (const f of reached) {
      const corners = [0, 1, 2].map((k) => vertex(indices[f * 3 + k]));
      const within = corners.filter((_, k) => isInside(indices[f * 3 + k])).length;
      const mid = centroid(corners);
      // A fence that comes together soon must not cut furrows off: it may meet the surface at the outline only.
      if (depth === FAR_MM ? height(mid) < deepest : isCutFarOff) return { areaMm2, closes: false, deep: depth === FAR_MM, roofMm2, goesOn: false };
      if (within < 3) onFence.push(f);
      const [size, onMap] = parts.get(f)!;
      areaMm2 += size;
      covered += onMap;
      const out = normalize(cross(sub(corners[1], corners[0]), sub(corners[2], corners[0])));
      // Down as well as towards the pole, which the wall of a pit does next to a pole that is near
      if (Math.max(dot(out, axis), dot(out, normalize(sub(mid, pole)))) < ROOF) roofMm2 += size;
      // Two that meet beyond the fence are not connected: the other one belongs to something else, such as the furrow beside it.
      const map = corners.map(flat);
      const isOpen = (k: number, next = (k + 1) % 3): boolean => within === 3 || isInside(indices[f * 3 + k]) || isInside(indices[f * 3 + next]) || polygon.some((p, i) => cut(map[k], map[next], p, polygon[(i + 1) % polygon.length]));
      for (let k = 0; k < 3; k++) if (triangleNeighbors[f * 3 + k] !== 0xffffffff && isOpen(k)) enter(triangleNeighbors[f * 3 + k]);
    }
    return { areaMm2, closes: Math.abs(1 - covered / Math.abs(twiceArea(polygon))) < OPEN, deep: false, roofMm2, goesOn: depth === FAR_MM && goesOn(onFence, parts, areaMm2 * BEYOND) };
  };
  /** Whether more than this area lies beyond the fence and above the outline next to it, joined to what lies within. Where the outline dips into a furrow, the gyrus beside it is no neck that goes on: there, its highest point counts. */
  const goesOn = (onFence: number[], parts: Map<number, [number, number]>, limitMm2: number): boolean => {
    const beyond = new Set<number>();
    const highest = Math.max(...local.map(height));
    const levelAt = (p: Vec3): number => (isFurrowed ? highest : height(local.reduce((best, q) => (dist(q, p) < dist(best, p) ? q : best))));
    let areaMm2 = 0;
    const enter = (f: number): void => {
      const corners = [0, 1, 2].map((k) => vertex(indices[f * 3 + k]));
      const mid = centroid(corners);
      if (beyond.has(f) || height(mid) < levelAt(mid) + 1) return;
      const [p, q, r] = corners.map((v) => transformPoint(surface.toWorld, v));
      areaMm2 += norm(cross(sub(q, p), sub(r, p))) / 2 - (parts.get(f)?.[0] ?? 0);
      beyond.add(f);
    };
    onFence.forEach(enter);
    for (const f of beyond) for (let k = 0; k < 3 && areaMm2 <= limitMm2; k++) {
      const next = triangleNeighbors[f * 3 + k];
      if (next !== 0xffffffff && !parts.get(next)?.[0]) enter(next);
    }
    return areaMm2 > limitMm2;
  };
  // Towards a point as far below as the outline is wide, or first a fifth of that where the surface beside it stands upright. Where this fence meets the surface at the outline only, nothing else is counted with it.
  const near = (): ReturnType<typeof fenced> => {
    const at = (share: number): ReturnType<typeof fenced> => fenced((share * norm(spanned)) / pathLength([...local, local[0]]) - lowest());
    const first = at(isBeside ? 0.2 : 1);
    return first.closes || !isBeside ? first : at(1);
  };
  /** The area of the whole surface that the outline is on. An open one has no second part that closes, however much lies on this side. */
  const whole = (): number => {
    const all = new Set(hits.map(({ face }) => face));
    let areaMm2 = 0;
    let opening: Vec3 = [0, 0, 0]; // across its edges, as `spanned`. Of an edge where two parts touch, the two directions cancel each other out
    for (const f of all) {
      const [p, q, r] = [0, 1, 2].map((k) => transformPoint(surface.toWorld, vertex(indices[f * 3 + k])));
      areaMm2 += norm(cross(sub(q, p), sub(r, p))) / 2;
      for (let k = 0; k < 3; k++) {
        const next = triangleNeighbors[f * 3 + k];
        if (next !== 0xffffffff) all.add(next);
        else opening = add(opening, cross(sub(vertex(indices[f * 3 + k]), middle), sub(vertex(indices[f * 3 + (k + 1) % 3]), middle)));
      }
    }
    return norm(opening) > HOLE * norm(spanned) ? Infinity : areaMm2;
  };
  /** The smaller part, where the outline runs around the widest place and only this side can be measured. Of two that are nearly equal, this one and the whole tell the other. Null where this is the larger one. */
  const smaller = (view: ReturnType<typeof fenced>): ReturnType<typeof fenced> | null => {
    const all = isBeside ? whole() : Infinity;
    return view.areaMm2 > HALF * all ? null : { ...view, areaMm2: Math.min(view.areaMm2, all - view.areaMm2) };
  };
  /** Whether it goes on like a tube, or has a vessel, which folds back beneath itself */
  const isPart = ({ areaMm2, roofMm2 }: ReturnType<typeof fenced>): boolean => areaMm2 > (TALL * norm(around(outline))) / 2 || roofMm2 > areaMm2 * SPECK;
  let view: ReturnType<typeof fenced> | null = near();
  if (view.closes) {
    if (isPart(view) ? below > BELOW.other : !isBeside && below > BELOW.brain) return { outline, across: 'ring' };
    if (isBeside) {
      // Around the widest place of something uneven, the normals can favor either side. The outline encloses the smaller one.
      [axis, y] = [scale(axis, -1), scale(y, -1)];
      const other = near();
      if (!other.closes) view = smaller(view);
      else if (other.areaMm2 < view.areaMm2) view = other;
      if (!view || (isPart(view) && below > BELOW.other)) return { outline, across: 'ring' };
    }
  } else {
    if (tissue === 'brain' ? below > BELOW.brain && isBeside : below > BELOW.other) return { outline, across: 'ring' };
    // It cuts deep furrows off. Straight down, they belong to it.
    view = fenced(FAR_MM);
    if (!view.closes) return { outline, across: view.deep ? 'deep' : 'open' };
    view = view.goesOn ? null : smaller(view);
    if (!view) return { outline, across: 'ring' };
  }
  const hasCavities = ['skin', 'bone', 'dura'].includes(tissue);
  return hasCavities && view.roofMm2 > view.areaMm2 * SPECK ? { outline, across: 'folded' } : { outline, areaMm2: view.areaMm2 };
}
export const SURFACE_PATHS = { follow, outlined, prepareOutline };
