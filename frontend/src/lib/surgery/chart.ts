/**
 * A map of the surface around an outline, seen from a point below it.
 *
 * Every direction from the apex is one point of the map, at (angle from the axis) × (mean
 * radius), so distances near the middle are millimetres and outlines may span more than half a
 * sphere (a bicoronal incision). A solid between an upper and a lower radius over a region of the
 * map has walls that run towards the apex: perpendicular to a surface that curves around it.
 */
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import { partsOf, wallsAmong } from '@/lib/geometry/walls';
import { bvhOf } from '@/workstation/engine/mesh-prep';
import { add, along, centroid, cross, dist, dot, normalize, norm, perpendicular, scale, sub } from '@/lib/vec';
import * as THREE from 'three';

export type Point2 = [number, number];

export interface Chart {
  apex: Vec3;
  /** Axis through the middle of the outline, pointing outwards */
  axis: Vec3;
  x: Vec3;
  y: Vec3;
  /** Mean distance of the outline from the apex */
  radius: number;
}
const FLAT_RADIUS = 400;

/** `points` lie on the surface, `normals` point outwards there. `flattest`: how far below a flat surface the apex lies at most, in mm. */
export function chartFor(points: Vec3[], normals: Vec3[], flattest = FLAT_RADIUS): Chart {
  const middle = centroid(points);
  const axis = normalize(centroid(normals), normalize(normals[0]));
  // Tilt of the normals against distance from the axis gives the curvature of the surface.
  let tilt = 0;
  let spread = 0;
  for (let i = 0; i < points.length; i++) {
    const d = sub(points[i], middle);
    const lateral = sub(d, scale(axis, dot(d, axis)));
    tilt += dot(normals[i], lateral);
    spread += dot(lateral, lateral);
  }
  const curvature = spread > 1e-9 ? tilt / spread : 0;
  const radius = Math.max(12, Math.sqrt(spread / points.length) * 0.75, 1 / Math.max(curvature, 1 / flattest));
  const height = Math.max(0.05, normals.reduce((sum, n) => sum + dot(n, axis), 0) / normals.length);
  const apex = along(middle, axis, -radius * height);
  const x = perpendicular(axis, [1, 0, 0]);
  return { apex, axis, x, y: cross(axis, x), radius: points.reduce((sum, p) => sum + dist(p, apex), 0) / points.length };
}

export function toChart(chart: Chart, p: Vec3): { u: number; v: number; r: number } {
  const q = sub(p, chart.apex);
  const r = norm(q);
  const a = dot(q, chart.x);
  const b = dot(q, chart.y);
  const lateral = Math.hypot(a, b);
  const angle = Math.atan2(lateral, dot(q, chart.axis)) * chart.radius;
  return lateral < 1e-9 ? { u: 0, v: 0, r } : { u: (a / lateral) * angle, v: (b / lateral) * angle, r };
}
export function directionAt(chart: Chart, u: number, v: number): Vec3 {
  const l = Math.hypot(u, v);
  if (l < 1e-9) return chart.axis;
  const angle = Math.min(l / chart.radius, Math.PI * 0.98);
  const s = Math.sin(angle) / l;
  return add(add(scale(chart.x, u * s), scale(chart.y, v * s)), scale(chart.axis, Math.cos(angle)));
}
export const fromChart = (chart: Chart, u: number, v: number, r: number): Vec3 => along(chart.apex, directionAt(chart, u, v), r);

const ray = new THREE.Ray();
/** A stretch of a ray inside a closed surface, by distance from the origin, with the triangles through which the ray enters it, null when it begins inside, and leaves it */
export interface Stretch { from: number; to: number; entry: number | null; face: number }
/**
 * Parts that overlap have walls inside of each other. They do not end a stretch: it begins where the
 * line enters the first part and ends where it leaves the last one. A cavity takes one off.
 */
export function solidStretches(mesh: MeshData, origin: Vec3, direction: Vec3, limit = Infinity): Stretch[] {
  ray.origin.set(...origin);
  ray.direction.set(...direction);
  const walls = wallsAmong(mesh, bvhOf(mesh)
    .raycast(ray, THREE.DoubleSide)
    .map((h) => ({ distance: h.distance, face: h.faceIndex!, back: normalAt(mesh, h.faceIndex!, direction) >= 0 }))
    .sort((a, b) => a.distance - b.distance));
  // Where no walls lie inside, the line enters and leaves in turn until it is out. Anywhere else they are counted. It leaves
  // a closed surface as often as it enters it, so the walls ahead tell how many more solids than cavities it begins in.
  const takesTurns = walls.every(({ back }, i) => back !== (walls[i + 1]?.back ?? false));
  const counts = !takesTurns && isClosed(mesh);
  let times = counts ? walls.reduce((sum, { back }) => sum + (back ? 1 : -1), 0) : Number(walls.length > 0 && walls[0].back);
  const out: Stretch[] = [];
  let from: { t: number; face: number | null } | null = times > 0 ? { t: 0, face: null } : null;
  for (const { distance: t, face, back } of walls) {
    times = counts ? times + (back ? -1 : 1) : Number(!back);
    if (times > 0) from ??= { t, face };
    else if (from) {
      out.push({ from: from.t, to: t, entry: from.face, face });
      from = null;
    }
    if (t > limit) break;
  }
  return out;
}
/** A surface with an open part has no inside that could be counted */
const isClosed = (mesh: MeshData): boolean => !partsOf(mesh).closed.includes(0);
/** Stretches of a ray inside a closed surface, by distance from the origin. */
export const solidIntervals = (mesh: MeshData, origin: Vec3, direction: Vec3, limit = Infinity): [number, number][] =>
  solidStretches(mesh, origin, direction, limit).map(({ from, to }) => [from, to]);
function normalAt({ positions: p, indices: t }: MeshData, face: number, direction: Vec3): number {
  const [a, b, c] = [t[face * 3] * 3, t[face * 3 + 1] * 3, t[face * 3 + 2] * 3];
  const [ux, uy, uz] = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
  const [vx, vy, vz] = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
  return (uy * vz - uz * vy) * direction[0] + (uz * vx - ux * vz) * direction[1] + (ux * vy - uy * vx) * direction[2];
}

function faceNormal({ positions: p, indices: t }: MeshData, face: number): Vec3 {
  const [a, b, c] = [0, 1, 2].map((k): Vec3 => { const v = t[face * 3 + k] * 3; return [p[v], p[v + 1], p[v + 2]]; });
  return normalize(cross(sub(b, a), sub(c, a)));
}

/** The two surfaces of a layer */
export type Side = 'outer' | 'inner';
/** Outer and inner radius of a tissue layer over a region of the chart. */
export interface LayerMap {
  chart: Chart;
  /** Lower left corner and cell size of the grid */
  u0: number;
  v0: number;
  step: number;
  nu: number;
  nv: number;
  outer: Float32Array;
  /** How deep a cut goes: to the inner surface, or not as deep where the layer is thicker than it is followed */
  inner: Float32Array;
  /** Where the layer itself ends, also where that is deeper than `inner`. 0 where it has no inner surface: a body that is filled */
  end: Float32Array;
  /** 1 where that surface was found, 0 where the layer is open already and the radius is that of the neighborhood */
  found: Record<Side, Float32Array>;
  /** Grid points where the layer is open and something else of the same structure lies below it, with the height where that begins. No cut of the layer reaches it. */
  below: ReadonlyMap<number, number>;
  /** Whether that surface of the layer is there, looked up at this very place */
  has(side: Side, u: number, v: number): boolean;
  /** Share of the grid points around the outline where the layer was found */
  coverage: number;
}
export interface LayerOptions {
  /** Air cells up to this size inside the layer do not end it */
  gapMm: number;
  /** The layer is not followed deeper than this */
  maxDepthMm: number;
  /** Uses this constant thickness from the outer surface instead of the layer's own */
  thicknessMm?: number;
  /** The layer is a wall this thick around a narrow sac, such as the dural one */
  wallMm?: number;
  /** The layer ends where this structure begins, e.g. the scalp at the skull */
  floor?: MeshData;
  /** The line lies on another layer above this one: its height does not tell where this one is */
  lineAbove?: boolean;
  stepMm?: number;
  /** The map reaches as far beyond these points as beyond the outline */
  beside?: Vec3[];
  /** Where a flap stays attached, which can be far from the outline: the map reaches there as well */
  base?: Vec3[];
}

/**
 * How a ray passes the layer: the radius of each surface and its normal there, null where the layer is given another limit; `end` as in the map.
 * `lower`: how far below the height of the line
 */
interface Passage { outer: number; inner: number; end: number; lower: number; normals: Record<Side, Vec3 | null> }
/** Around a place this far, the surfaces of the layer tell the wall of a cut */
const AROUND_MM = 6;
/** Less than half the width of a dural sac */
export const WITHIN_SAC_MM = 6;

/** Where the surface of a layer goes on, a ray meets it as near as this to the plane in which the ray beside it has met it, in mm */
const JUMP_MM = 4;
/** What ends this far below the layer is not what an earlier cut has left of it */
const LEFT_MM = 1;
/** Where the layer is thicker than this many times its usual thickness, something else hangs on it */
const THICKER = 1.5;
/** The grid points where only something below the layer was met, with its height, and whether a ray near a grid point has met it */
interface Below { at: Map<number, number>; has(passage: Passage, at: number): boolean }
/**
 * Something else that lies below the layer and is seen through an earlier opening, such as the sphenoid wing: at the edge of the
 * opening the surface jumps down to it, and it lies below the inner surface that the layer has there.
 * `onLayer`: places where the layer is known to be, with its height, if anything tells that
 */
function belowLayer(met: (Passage | null)[], { nu, nv, direction }: { nu: number; nv: number; direction(at: number): Vec3 }, onLayer: { at: number; r: number }[] | null): Below | null {
  if (!onLayer) return null;
  const directions = met.map((_, at) => direction(at));
  const beside = (at: number): number[] => {
    const [i, j] = [at % nu, Math.floor(at / nu)];
    return [-1, 0, 1].flatMap((dj) => [-1, 0, 1].map((di) => [i + di, j + dj])).filter(([a, b]) => a >= 0 && a < nu && b >= 0 && b < nv).map(([a, b]) => a + b * nu);
  };
  /** How far the surface at `b` lies from the plane of the surface at `a`, along the ray */
  const off = (a: number, b: number): number => {
    const normal = met[a]!.normals.outer!;
    const slope = dot(directions[b], normal);
    return slope > 0.05 ? Math.abs((met[a]!.outer * dot(directions[a], normal)) / slope - met[b]!.outer) : Infinity;
  };
  const goesOn = (a: number, b: number): boolean => {
    const upper = met[a]!.outer > met[b]!.outer ? met[a]! : met[b]!;
    const most = Math.min(JUMP_MM, Math.max(1, (upper.outer - upper.inner) / 2));
    return off(a, b) < most && off(b, a) < most;
  };
  const reached = new Set(onLayer.flatMap(({ at, r }) => beside(at).filter((near) => met[near] && Math.abs(met[near].outer - r) < JUMP_MM)));
  for (const at of reached) for (const next of beside(at)) if (met[next] && !reached.has(next) && goesOn(at, next)) reached.add(next);
  // An outline that lies wholly over an opening: what is met below its height is not the layer.
  const those = (which: (passage: Passage, at: number) => boolean) => new Map(met.flatMap((passage, at): [number, number][] => (passage && which(passage, at) ? [[at, passage.outer]] : [])));
  if (!reached.size) return { at: those((passage) => passage.lower > JUMP_MM), has: (passage) => passage.lower > JUMP_MM };
  if (met.every((passage, at) => !passage || reached.has(at))) return null;

  // Each surface of the layer, and over an opening its level around it. The wall of a cut is none.
  const level = (side: Side): Float32Array => {
    const field = Float32Array.from(met, (passage, at) => (passage && reached.has(at) && Math.abs(dot(passage.normals[side] ?? directions[at], directions[at])) > 0.5 ? passage[side] : NaN));
    fillGaps(field, nu, nv);
    return field;
  };
  const [outer, inner] = [level('outer'), level('inner')];
  const thickness = [...reached].map((at) => outer[at] - inner[at]).sort((a, b) => a - b)[reached.size >> 1];
  const lowest = inner.map((r, at) => Math.max(r, outer[at] - THICKER * thickness));
  const isBelow = (passage: Passage, at: number): boolean => passage.outer < lowest[at] + LEFT_MM && passage.inner < lowest[at] - LEFT_MM;
  const others = those((passage, at) => !reached.has(at) && isBelow(passage, at));
  const near = new Set([...others.keys()].flatMap(beside));
  return others.size ? { at: others, has: (passage, at) => near.has(at) && isBelow(passage, at) } : null;
}

/**
 * Measures the layer that carries the outline by casting rays from the apex. Where a ray misses
 * (an earlier opening), ends on the floor of the layer (an earlier cut in a filled body) or meets
 * the wall of such a cut, the values of the neighborhood are used.
 */
export function measureLayer(mesh: MeshData, chart: Chart, outline: Vec3[], options: LayerOptions): LayerMap {
  const onChart = (points: Vec3[] = []) => points.map((p) => toChart(chart, p));
  const flat = onChart(outline);
  const around = [...flat, ...onChart(options.beside)];
  const base = onChart(options.base);
  const onSurface = [...flat, ...base];
  const margin = 6;
  const boxAround = (points: { u: number; v: number }[]) => ({ lo: [Math.min(...points.map((p) => p.u)) - margin, Math.min(...points.map((p) => p.v)) - margin], hi: [Math.max(...points.map((p) => p.u)) + margin, Math.max(...points.map((p) => p.v)) + margin] });
  const { lo } = boxAround(flat);
  const near = boxAround(around);
  const { lo: least, hi } = boxAround([...around, ...base]);
  const step = Math.max(options.stepMm ?? 2, Math.sqrt(((hi[0] - least[0]) * (hi[1] - least[1])) / 12_000));
  // By whole cells: what lies beside the outline does not move the places where the layer is measured inside it.
  for (const c of [0, 1]) lo[c] -= Math.ceil((lo[c] - least[c]) / step) * step;
  const nu = Math.ceil((hi[0] - lo[0]) / step) + 1;
  const nv = Math.ceil((hi[1] - lo[1]) / step) + 1;
  // How far from the height of the outline the layer is looked for. The point below the outline lies deep under a flat surface; the
  // floor of an earlier cut in a filled body, which is as far down as a cut goes, is not the surface of the layer for that.
  // Through an opening of a sac, its opposite wall is no more than the width of the sac away.
  const tolerance = options.wallMm ? WITHIN_SAC_MM : Math.max(20, Math.min(chart.radius * 0.25, options.maxDepthMm * 0.8));
  /** Null where a ray does not meet the layer */
  const pass = (u: number, v: number): Passage | null => {
    // Radius expected from the points on the surface, weighted by closeness.
    let sum = 0;
    let weight = 0;
    for (const p of onSurface) {
      const w = 1 / ((p.u - u) ** 2 + (p.v - v) ** 2 + 4);
      sum += p.r * w;
      weight += w;
    }
    const expected = sum / weight;
    const stretches = solidStretches(mesh, chart.apex, directionAt(chart, u, v));
    let best = -1;
    for (let k = 0; k < stretches.length; k++) if (best < 0 || Math.abs(stretches[k].to - expected) < Math.abs(stretches[best].to - expected)) best = k;
    if (best < 0 || Math.abs(stretches[best].to - expected) > tolerance) return null;
    const { to: top, face } = stretches[best];
    let { from: bottom, entry } = stretches[best];
    while (best > 0 && bottom - stretches[best - 1].to <= options.gapMm) ({ from: bottom, entry } = stretches[--best]);
    if (options.floor) {
      for (const [inside, outside] of solidIntervals(options.floor, chart.apex, directionAt(chart, u, v))) {
        if (outside < top) [bottom, entry] = outside > bottom ? [outside, null] : [bottom, entry];
        // The surface found lies in the floor or right under it: the layer was cut open here before, down to its floor.
        // Like a ray that misses, this is no measure of the layer. A floor further out is another part of the body.
        else if (inside - top < options.gapMm) return null;
      }
    }
    const end = bottom;
    const least = Math.max(top - (options.thicknessMm ?? options.maxDepthMm), 0.5);
    if (options.thicknessMm !== undefined || bottom < least) [bottom, entry] = [least, null];
    return { outer: top, inner: bottom, end, lower: expected - top, normals: { outer: faceNormal(mesh, face), inner: entry === null ? null : faceNormal(mesh, entry) } };
  };
  const met = Array.from({ length: nu * nv }, (_, at) => pass(lo[0] + (at % nu) * step, lo[1] + Math.floor(at / nu) * step));
  const nearest = (u: number, v: number): number => Math.min(nu - 1, Math.max(0, Math.round((u - lo[0]) / step))) + Math.min(nv - 1, Math.max(0, Math.round((v - lo[1]) / step))) * nu;
  const below = belowLayer(met, { nu, nv, direction: (at) => directionAt(chart, lo[0] + (at % nu) * step, lo[1] + Math.floor(at / nu) * step) }, options.lineAbove ? null : onSurface.map((p) => ({ at: nearest(p.u, p.v), r: p.r })));
  const passages = met.map((passage, at) => (below?.at.has(at) ? null : passage));
  const count = passages.filter(Boolean).length;
  // The base of a flap does not tell whether the outline lies on the layer.
  const nearby = passages.filter((_, at) => [at % nu, Math.floor(at / nu)].every((i, c) => lo[c] + i * step > near.lo[c] - step && lo[c] + i * step < near.hi[c] + step));

  const reach = Math.ceil(AROUND_MM / step);
  const facings = { outer: new Map<number, Vec3 | null>(), inner: new Map<number, Vec3 | null>() };
  /** Which way a surface faces around a grid point. Null where the layer is whole: only an opening has walls. */
  const facing = (side: Side, at: number): Vec3 | null => {
    const known = facings[side].get(at);
    if (known !== undefined) return known;
    const [i, j] = [at % nu, Math.floor(at / nu)];
    const sum: Vec3 = [0, 0, 0];
    let whole = true;
    for (let b = Math.max(0, j - reach); b <= Math.min(nv - 1, j + reach); b++)
      for (let a = Math.max(0, i - reach); a <= Math.min(nu - 1, i + reach); a++) {
        const passage = passages[a + b * nu];
        whole &&= !!passage;
        for (let c = 0; c < 3; c++) sum[c] += passage?.normals[side]?.[c] ?? 0;
      }
    const result = whole ? null : sum;
    facings[side].set(at, result);
    return result;
  };
  /**
   * Whether a ray passes the wall of a cut instead of that surface of the layer. At the edge of an opening it can leave the layer
   * there, below the outer surface, or enter it, above the inner one. A wall stands across the surface around it.
   */
  const onWall = (passage: Passage, side: Side, at: number): boolean => {
    const normal = passage.normals[side];
    const mean = normal && facing(side, at);
    return !!mean && dot(normal, normalize(mean, normal)) <= 0.5;
  };
  const measured = (side: Side) => {
    // Where nothing but walls is left of the layer, they are its surface.
    const walls = passages.some((passage, at) => passage && !onWall(passage, side, at));
    const counts = (passage: Passage | null, at: number): boolean => !!passage && !(walls && onWall(passage, side, at));
    const found = Float32Array.from(passages, (passage, at) => Number(counts(passage, at)));
    const radii = (of: Side | 'end'): Float32Array => {
      const field = Float32Array.from(passages, (passage, at) => (found[at] ? passage![of] : NaN));
      if (count) fillGaps(field, nu, nv);
      // No cut reaches what lies below, also where the layer beside the opening goes deeper than that begins.
      if (of !== 'outer') for (const [at, top] of below?.at ?? []) field[at] = Math.max(field[at], top + LEFT_MM);
      return field;
    };
    const has = (u: number, v: number): boolean => {
      const [passage, at] = [pass(u, v), nearest(u, v)];
      return counts(passage && below?.has(passage, at) ? null : passage, at);
    };
    return { radii, found, has };
  };
  const sides = { outer: measured('outer'), inner: measured('inner') };
  return {
    chart, u0: lo[0], v0: lo[1], step, nu, nv, outer: sides.outer.radii('outer'), inner: sides.inner.radii('inner'), end: sides.inner.radii('end'),
    found: { outer: sides.outer.found, inner: sides.inner.found },
    below: below?.at ?? new Map<number, number>(), has: (side, u, v) => sides[side].has(u, v), coverage: nearby.filter(Boolean).length / nearby.length,
  };
}

function fillGaps(field: Float32Array, nu: number, nv: number): void {
  for (let missing = true, round = 0; missing && round < nu + nv; round++) {
    missing = false;
    const before = field.slice();
    for (let j = 0, at = 0; j < nv; j++)
      for (let i = 0; i < nu; i++, at++) {
        if (!Number.isNaN(before[at])) continue;
        let sum = 0;
        let count = 0;
        for (let dj = -1; dj <= 1; dj++)
          for (let di = -1; di <= 1; di++) {
            if (i + di < 0 || i + di >= nu || j + dj < 0 || j + dj >= nv) continue;
            const value = before[at + di + dj * nu];
            if (!Number.isNaN(value)) {
              sum += value;
              count++;
            }
          }
        if (count) field[at] = sum / count;
        else missing = true;
      }
  }
}

/** Value between grid points. `envelope` takes the largest or smallest value around instead. */
export function sampleLayer(map: LayerMap, field: Float32Array, u: number, v: number, envelope: 'max' | 'min' | null = null): number {
  const x = Math.min(map.nu - 1.001, Math.max(0, (u - map.u0) / map.step));
  const y = Math.min(map.nv - 1.001, Math.max(0, (v - map.v0) / map.step));
  const i = Math.floor(x);
  const j = Math.floor(y);
  const at = i + j * map.nu;
  if (envelope) {
    const pick = envelope === 'max' ? Math.max : Math.min;
    let value = pick(field[at], field[at + 1], field[at + map.nu], field[at + map.nu + 1]);
    const middle = sampleLayer(map, field, u, v);
    // A jump next to this point belongs to another structure (sinus wall, ridge), not to the slope.
    if (Math.abs(value - middle) > 4) value = middle + Math.sign(value - middle) * 4;
    return value;
  }
  const s = x - i;
  const t = y - j;
  return (field[at] * (1 - s) + field[at + 1] * s) * (1 - t) + (field[at + map.nu] * (1 - s) + field[at + map.nu + 1] * s) * t;
}

export function insidePolygon(polygon: Point2[], u: number, v: number): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [a, b] = polygon[i];
    const [c, d] = polygon[j];
    if (b > v !== d > v && u < ((c - a) * (v - b)) / (d - b) + a) inside = !inside;
  }
  return inside;
}

/** Loops of one shape on the chart: its outlines and the holes in it. */
export type Shape = Point2[][];
const insideShape = (shape: Shape, u: number, v: number): boolean => shape.reduce((count, loop) => count + (insidePolygon(loop, u, v) ? 1 : 0), 0) % 2 === 1;
/** A shape that a cut covers. `reaches`: where in it the cut gets as deep as the surface in question; everywhere when that is not said */
export interface Covered { shape: Shape; reaches?: (u: number, v: number) => boolean }
/** Whether any of the cuts opens a place */
function openedBy(cuts: Covered[]): (u: number, v: number) => boolean {
  const bounded = cuts.map(({ shape, reaches }) => {
    const [us, vs] = [0, 1].map((c) => shape.flat().map((p) => p[c]));
    return { shape, reaches, u0: Math.min(...us), u1: Math.max(...us), v0: Math.min(...vs), v1: Math.max(...vs) };
  });
  return (u, v) => bounded.some(({ shape, reaches, u0, u1, v0, v1 }) => u >= u0 && u <= u1 && v >= v0 && v <= v1 && insideShape(shape, u, v) && (!reaches || reaches(u, v)));
}

/** Inside the cuts, where something else of the structure lies below the layer, in mm² */
export function areaBelow({ below, u0, v0, nu, step }: LayerMap, cuts: Covered[]): number {
  const covered = openedBy(cuts);
  return [...below.keys()].filter((at) => covered(u0 + (at % nu) * step, v0 + Math.floor(at / nu) * step)).length * step ** 2;
}

/** Whether a surface of the layer is at a place, and not open */
export function isThere(map: LayerMap, side: Side, u: number, v: number): boolean {
  const found = sampleLayer(map, map.found[side], u, v);
  // Between a place where the layer was found and one where it was not, its edge can be anywhere.
  return found > 0.999 || (found > 0.001 && map.has(side, u, v));
}

/** At the edge of a shape a cell is looked at in this many parts each way */
const PARTS = 5;
/**
 * Area of the layer's outer or inner surface inside the shapes of cuts on the chart. Where they
 * overlap, the surface counts once. With `opened`, only where the layer is there and where these
 * other cuts have not opened it: a cut opens nothing where the layer is open already.
 */
export function openingArea(map: LayerMap, cuts: Covered[], side: Side = 'outer', opened?: { before?: Covered[] }): number {
  const h = map.step / 2;
  const [nx, ny] = [2 * (map.nu - 1), 2 * (map.nv - 1)];
  const [inside, before] = [openedBy(cuts), openedBy(opened?.before ?? [])];
  const counts = (u: number, v: number): boolean => inside(u, v) && (!opened || (!before(u, v) && isThere(map, side, u, v)));
  const row = (j: number): number[] => Array.from({ length: nx + 1 }, (_, i) => (counts(map.u0 + i * h, map.v0 + j * h) ? 1 : 0));
  /** Share of a cell that counts, from its lower left corner */
  const share = (u: number, v: number): number => {
    let sum = 0;
    for (let k = 0; k < PARTS * PARTS; k++) if (counts(u + (((k % PARTS) + 0.5) / PARTS) * h, v + ((Math.floor(k / PARTS) + 0.5) / PARTS) * h)) sum++;
    return sum / (PARTS * PARTS);
  };
  const at = (a: number, b: number) => fromChart(map.chart, a, b, sampleLayer(map, map[side], a, b));
  let area = 0;
  for (let j = 0, below = row(0); j < ny; j++) {
    const above = row(j + 1);
    for (let i = 0; i < nx; i++) {
      const corners = below[i] + below[i + 1] + above[i] + above[i + 1];
      if (!corners) continue;
      const [u, v] = [map.u0 + i * h, map.v0 + j * h];
      const [p, q, r, s] = [at(u, v), at(u + h, v), at(u + h, v + h), at(u, v + h)];
      area += ((norm(cross(sub(q, p), sub(r, p))) + norm(cross(sub(r, p), sub(s, p)))) / 2) * (corners === 4 ? 1 : share(u, v));
    }
    below = above;
  }
  return area;
}
