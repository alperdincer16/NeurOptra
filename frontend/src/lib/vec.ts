/** Small vector helpers on plain tuples. Pure; nothing is modified in place. */
import type { Matrix4Elements, Matrix4Rows, Vec3 } from './api/types';

export type { Vec3 };

export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
/** a + b·s */
export const along = (a: Vec3, b: Vec3, s: number): Vec3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const norm = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
export const dist = (a: Vec3, b: Vec3): number => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export const lerp = (a: Vec3, b: Vec3, t: number): Vec3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
export const negate = (a: Vec3): Vec3 => [-a[0], -a[1], -a[2]];

/** Unit vector; `fallback` when the input has no direction. */
export function normalize(a: Vec3, fallback: Vec3 = [0, 0, 1]): Vec3 {
  const length = norm(a);
  return length > 1e-12 ? [a[0] / length, a[1] / length, a[2] / length] : fallback;
}

/** Some unit vector perpendicular to `n`, as close as possible to `hint`. */
export function perpendicular(n: Vec3, hint: Vec3 = [0, 0, 1]): Vec3 {
  for (const candidate of [hint, [0, 1, 0], [1, 0, 0]] as Vec3[]) {
    const p = along(candidate, n, -dot(candidate, n));
    if (norm(p) > 1e-4) return normalize(p);
  }
  return [1, 0, 0];
}

export function centroid(points: readonly Vec3[]): Vec3 {
  let sum: Vec3 = [0, 0, 0];
  for (const p of points) sum = add(sum, p);
  return points.length ? scale(sum, 1 / points.length) : sum;
}

/** Rotates `v` around the unit axis by an angle in radians. */
export function rotate(v: Vec3, axis: Vec3, angle: number): Vec3 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const k = dot(axis, v) * (1 - c);
  const x = cross(axis, v);
  return [v[0] * c + x[0] * s + axis[0] * k, v[1] * c + x[1] * s + axis[1] * k, v[2] * c + x[2] * s + axis[2] * k];
}

/** Angle at `vertex` in degrees. */
export function angleAt(a: Vec3, vertex: Vec3, b: Vec3): number {
  const u = normalize(sub(a, vertex));
  const v = normalize(sub(b, vertex));
  return (Math.acos(Math.min(1, Math.max(-1, dot(u, v)))) * 180) / Math.PI;
}

export function pathLength(points: readonly Vec3[]): number {
  let length = 0;
  for (let i = 1; i < points.length; i++) length += dist(points[i - 1], points[i]);
  return length;
}

/** Point at an arc length from the first point; extrapolates beyond both ends. */
export function pointAlong(points: readonly Vec3[], mm: number): { point: Vec3; direction: Vec3 } {
  let rest = mm;
  for (let i = 1; i < points.length; i++) {
    const segment = dist(points[i - 1], points[i]);
    const direction = normalize(sub(points[i], points[i - 1]));
    if (rest <= segment || i === points.length - 1) return { point: along(points[i - 1], direction, rest), direction };
    rest -= segment;
  }
  return { point: points[0], direction: [0, 0, 1] };
}

/** Evenly spaced points along a polyline, both ends included. */
export function resample(points: readonly Vec3[], spacing: number, closed = false): Vec3[] {
  const source = closed && points.length > 1 ? [...points, points[0]] : [...points];
  const total = pathLength(source);
  if (source.length < 2 || total < 1e-9) return source.slice(0, 1);
  const count = Math.max(1, Math.round(total / spacing));
  const result: Vec3[] = [];
  let segment = 1;
  let start = 0;
  let length = dist(source[0], source[1]);
  for (let i = 0; i <= count; i++) {
    const target = (total * i) / count;
    while (segment < source.length - 1 && start + length < target) {
      start += length;
      segment += 1;
      length = dist(source[segment - 1], source[segment]);
    }
    result.push(lerp(source[segment - 1], source[segment], length > 0 ? Math.min(1, (target - start) / length) : 0));
  }
  if (closed) result.pop();
  return result;
}

/** Catmull-Rom spline (centripetal) through control points. */
export function spline(points: readonly Vec3[], closed: boolean, segments = 12): Vec3[] {
  const n = points.length;
  if (n < 3) return [...points];
  const at = (i: number): Vec3 => (closed ? points[((i % n) + n) % n] : points[Math.min(n - 1, Math.max(0, i))]);
  const result: Vec3[] = [];
  const spans = closed ? n : n - 1;
  for (let i = 0; i < spans; i++) {
    const p1 = at(i);
    const p2 = at(i + 1);
    const p0 = !closed && i === 0 ? sub(scale(p1, 2), p2) : at(i - 1);
    const p3 = !closed && i === n - 2 ? sub(scale(p2, 2), p1) : at(i + 2);
    const t0 = 0;
    const t1 = t0 + Math.sqrt(Math.max(dist(p0, p1), 1e-6));
    const t2 = t1 + Math.sqrt(Math.max(dist(p1, p2), 1e-6));
    const t3 = t2 + Math.sqrt(Math.max(dist(p2, p3), 1e-6));
    for (let k = 0; k < segments; k++) {
      const t = t1 + ((t2 - t1) * k) / segments;
      const mix = (a: Vec3, b: Vec3, ta: number, tb: number): Vec3 => lerp(a, b, (t - ta) / (tb - ta));
      const a1 = mix(p0, p1, t0, t1);
      const a2 = mix(p1, p2, t1, t2);
      const a3 = mix(p2, p3, t2, t3);
      result.push(mix(mix(a1, a2, t0, t2), mix(a2, a3, t1, t3), t1, t2));
    }
  }
  if (!closed) result.push(points[n - 1]);
  return result;
}

// --------------------------------------------------------------- matrices

export const IDENTITY: Matrix4Elements = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
export const isIdentity = (m: Matrix4Elements): boolean => m.every((v, i) => Math.abs(v - IDENTITY[i]) < 1e-9);

/** Row-major rows → column-major elements. */
export const fromRows = (rows: Matrix4Rows | number[][]): Matrix4Elements => [0, 1, 2, 3].flatMap((c) => [0, 1, 2, 3].map((r) => rows[r][c]));

/** a·b, column-major. */
export function multiply(a: Matrix4Elements, b: Matrix4Elements): Matrix4Elements {
  const out = new Array<number>(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

/** Inverse of an affine matrix (last row 0 0 0 1), column-major. */
export function invertAffine(m: Matrix4Elements): Matrix4Elements {
  const [a, b, c, , d, e, f, , g, h, i] = m;
  const A = e * i - f * h;
  const B = f * g - d * i;
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) throw new Error('The matrix cannot be inverted.');
  const s = 1 / det;
  const r = [A * s, (c * h - b * i) * s, (b * f - c * e) * s, B * s, (a * i - c * g) * s, (c * d - a * f) * s, C * s, (b * g - a * h) * s, (a * e - b * d) * s];
  const [x, y, z] = [m[12], m[13], m[14]];
  return [
    r[0], r[1], r[2], 0,
    r[3], r[4], r[5], 0,
    r[6], r[7], r[8], 0,
    -(r[0] * x + r[3] * y + r[6] * z), -(r[1] * x + r[4] * y + r[7] * z), -(r[2] * x + r[5] * y + r[8] * z), 1,
  ];
}

export const transformPoint = (m: Matrix4Elements, p: Vec3): Vec3 => [
  m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
  m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
  m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
];
export const transformDirection = (m: Matrix4Elements, v: Vec3): Vec3 => [
  m[0] * v[0] + m[4] * v[1] + m[8] * v[2],
  m[1] * v[0] + m[5] * v[1] + m[9] * v[2],
  m[2] * v[0] + m[6] * v[1] + m[10] * v[2],
];

export const translation = (t: Vec3): Matrix4Elements => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, t[0], t[1], t[2], 1];

/** Rotation by radians about an axis through `pivot`. */
export function rotationAbout(pivot: Vec3, axis: Vec3, angle: number): Matrix4Elements {
  const x = rotate([1, 0, 0], axis, angle);
  const y = rotate([0, 1, 0], axis, angle);
  const z = rotate([0, 0, 1], axis, angle);
  const linear: Matrix4Elements = [...x, 0, ...y, 0, ...z, 0, 0, 0, 0, 1];
  const t = sub(pivot, transformDirection(linear, pivot));
  linear[12] = t[0];
  linear[13] = t[1];
  linear[14] = t[2];
  return linear;
}

/** Matrix with the given columns and origin. */
export const frameMatrix = (x: Vec3, y: Vec3, z: Vec3, origin: Vec3): Matrix4Elements => [...x, 0, ...y, 0, ...z, 0, ...origin, 1];

// --------------------------------------------------------------- anatomy

const AXIS_LETTERS: [string, string][] = [['R', 'L'], ['A', 'P'], ['S', 'I']];
/** Radiological letters of a direction in RAS, dominant first: "A", "RA", "SRA". */
export function directionLetters(direction: Vec3, threshold = 0.3): string {
  const d = normalize(direction);
  return [0, 1, 2]
    .filter((axis) => Math.abs(d[axis]) > threshold)
    .sort((a, b) => Math.abs(d[b]) - Math.abs(d[a]))
    .map((axis) => AXIS_LETTERS[axis][d[axis] > 0 ? 0 : 1])
    .join('');
}

/** "R 24.1  A 12.0  S 8.5": signed coordinates written the way clinicians read them. */
export function formatPoint(p: Vec3): string {
  return p.map((value, axis) => `${AXIS_LETTERS[axis][value >= 0 ? 0 : 1]} ${Math.abs(value).toFixed(1)}`).join('  ');
}
