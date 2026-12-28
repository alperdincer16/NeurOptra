/**
 * A map of the surface around an outline, seen from a point below it.
 *
 * Every direction from the apex is one point of the map, at (angle from the axis) × (mean
 * radius), so distances near the middle are millimetres and outlines may span more than half a
 * sphere (a bicoronal incision). A solid between an upper and a lower radius over a region of the
 * map has walls that run towards the apex: perpendicular to a surface that curves around it.
 */
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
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

/** `points` lie on the surface, `normals` point outwards there. */
export function chartFor(points: Vec3[], normals: Vec3[]): Chart {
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
  const radius = Math.max(12, Math.sqrt(spread / points.length) * 0.75, 1 / Math.max(curvature, 1 / FLAT_RADIUS));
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
/** A stretch of a ray inside a closed surface, by distance from the origin, with the triangle through which the ray leaves it */
export interface Stretch { from: number; to: number; face: number }
export function solidStretches(mesh: MeshData, origin: Vec3, direction: Vec3, limit = Infinity): Stretch[] {
  ray.origin.set(...origin);
  ray.direction.set(...direction);
  const hits = bvhOf(mesh)
    .raycast(ray, THREE.DoubleSide)
    .map((h) => ({ t: h.distance, face: h.faceIndex!, enter: normalAt(mesh, h.faceIndex!, direction) < 0 }))
    .sort((a, b) => a.t - b.t);
  const out: Stretch[] = [];
  let from: number | null = null;
  for (let i = 0; i < hits.length; i++) {
    const { t, face, enter } = hits[i];
    // A ray through an edge meets both triangles.
    if (i && t - hits[i - 1].t < 1e-5 && enter === hits[i - 1].enter) continue;
    if (enter) from ??= t;
    else {
      // Leaving without having entered: the origin lies inside.
      if (from !== null || !out.length) out.push({ from: from ?? 0, to: t, face });
      from = null;
    }
    if (t > limit) break;
  }
  return out;
}
/** Stretches of a ray inside a closed surface, by distance from the origin. */
export const solidIntervals = (mesh: MeshData, origin: Vec3, direction: Vec3, limit = Infinity): [number, number][] =>
  solidStretches(mesh, origin, direction, limit).map(({ from, to }) => [from, to]);
function normalAt({ positions: p, indices: t }: MeshData, face: number, direction: Vec3): number {
  const [a, b, c] = [t[face * 3] * 3, t[face * 3 + 1] * 3, t[face * 3 + 2] * 3];
  const [ux, uy, uz] = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
  const [vx, vy, vz] = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
  return (uy * vz - uz * vy) * direction[0] + (uz * vx - ux * vz) * direction[1] + (ux * vy - uy * vx) * direction[2];
}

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
  inner: Float32Array;
  /** Share of the cells where the layer was found */
  coverage: number;
}
export interface LayerOptions {
  /** Air cells up to this size inside the layer do not end it */
  gapMm: number;
  /** The layer is not followed deeper than this */
  maxDepthMm: number;
  /** Uses this constant thickness from the outer surface instead of the layer's own */
  thicknessMm?: number;
  /** The layer ends where this structure begins, e.g. the scalp at the skull */
  floor?: MeshData;
  stepMm?: number;
}

/**
 * Measures the layer that carries the outline by casting rays from the apex. Where a ray misses
 * (an earlier opening) or ends on the floor of the layer (an earlier cut in a filled body), the
 * values of the neighborhood are used.
 */
export function measureLayer(mesh: MeshData, chart: Chart, outline: Vec3[], options: LayerOptions): LayerMap {
  const flat = outline.map((p) => toChart(chart, p));
  const margin = 6;
  const lo = [Math.min(...flat.map((p) => p.u)) - margin, Math.min(...flat.map((p) => p.v)) - margin];
  const hi = [Math.max(...flat.map((p) => p.u)) + margin, Math.max(...flat.map((p) => p.v)) + margin];
  const step = Math.max(options.stepMm ?? 2, Math.sqrt(((hi[0] - lo[0]) * (hi[1] - lo[1])) / 12_000));
  const nu = Math.ceil((hi[0] - lo[0]) / step) + 1;
  const nv = Math.ceil((hi[1] - lo[1]) / step) + 1;
  const outer = new Float32Array(nu * nv).fill(NaN);
  const inner = new Float32Array(nu * nv).fill(NaN);
  let found = 0;
  for (let j = 0, at = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++, at++) {
      const u = lo[0] + i * step;
      const v = lo[1] + j * step;
      // Radius expected from the outline, weighted by closeness.
      let sum = 0;
      let weight = 0;
      for (const p of flat) {
        const w = 1 / ((p.u - u) ** 2 + (p.v - v) ** 2 + 4);
        sum += p.r * w;
        weight += w;
      }
      const expected = sum / weight;
      const intervals = solidIntervals(mesh, chart.apex, directionAt(chart, u, v));
      let best = -1;
      for (let k = 0; k < intervals.length; k++) if (best < 0 || Math.abs(intervals[k][1] - expected) < Math.abs(intervals[best][1] - expected)) best = k;
      if (best < 0 || Math.abs(intervals[best][1] - expected) > Math.max(20, chart.radius * 0.25)) continue;
      const top = intervals[best][1];
      let bottom = intervals[best][0];
      while (best > 0 && bottom - intervals[best - 1][1] <= options.gapMm) bottom = intervals[--best][0];
      if (options.floor) {
        let opened = false;
        for (const [inside, outside] of solidIntervals(options.floor, chart.apex, directionAt(chart, u, v))) {
          if (outside < top) bottom = Math.max(bottom, outside);
          // The surface found lies in the floor or right under it: the layer was cut open here before, down to its floor.
          // Like a ray that misses, this is no measure of the layer. A floor further out is another part of the body.
          else if (inside - top < options.gapMm) opened = true;
        }
        if (opened) continue;
      }
      outer[at] = top;
      inner[at] = Math.max(top - (options.thicknessMm ?? options.maxDepthMm), options.thicknessMm === undefined ? bottom : 0, 0.5);
      found++;
    }
  }
  if (found) for (const field of [outer, inner]) fillGaps(field, nu, nv);
  return { chart, u0: lo[0], v0: lo[1], step, nu, nv, outer, inner, coverage: found / (nu * nv) };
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

/** Area of the layer's outer or inner surface inside shapes on the chart. Where shapes overlap, the surface counts once. */
export function openingArea(map: LayerMap, shapes: Shape[], field: 'outer' | 'inner' = 'outer'): number {
  const h = map.step / 2;
  const values = map[field];
  let area = 0;
  for (let v = map.v0; v < map.v0 + (map.nv - 1) * map.step; v += h) {
    for (let u = map.u0; u < map.u0 + (map.nu - 1) * map.step; u += h) {
      if (!shapes.some((shape) => insideShape(shape, u + h / 2, v + h / 2))) continue;
      const at = (a: number, b: number) => fromChart(map.chart, a, b, sampleLayer(map, values, a, b));
      const [p, q, r, s] = [at(u, v), at(u + h, v), at(u + h, v + h), at(u, v + h)];
      area += (norm(cross(sub(q, p), sub(r, p))) + norm(cross(sub(r, p), sub(s, p)))) / 2;
    }
  }
  return area;
}
