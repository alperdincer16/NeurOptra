/**
 * Geometric yes/no questions answered without rounding errors. A floating-point filter settles
 * almost every case; the rest is computed with integers, which is possible because every
 * single-precision number is a multiple of 2^-149. All coordinates must therefore be
 * representable in single precision (Math.fround for values that do not come from a mesh).
 */

const TO_INTEGER = 2 ** 149;
const EPSILON = 2 ** -53;
const FILTER_3D = (7 + 56 * EPSILON) * EPSILON;
const FILTER_2D = (3 + 16 * EPSILON) * EPSILON;

/**
 * Where d lies relative to the plane of the triangle abc: positive in front (the side from which
 * abc is counter-clockwise), negative behind, 0 exactly on it.
 */
export function sideOfPlane(
  ax: number, ay: number, az: number,
  bx: number, by: number, bz: number,
  cx: number, cy: number, cz: number,
  dx: number, dy: number, dz: number,
): number {
  const adx = ax - dx;
  const ady = ay - dy;
  const adz = az - dz;
  const bdx = bx - dx;
  const bdy = by - dy;
  const bdz = bz - dz;
  const cdx = cx - dx;
  const cdy = cy - dy;
  const cdz = cz - dz;
  const bdxcdy = bdx * cdy;
  const cdxbdy = cdx * bdy;
  const cdxady = cdx * ady;
  const adxcdy = adx * cdy;
  const adxbdy = adx * bdy;
  const bdxady = bdx * ady;
  const determinant = adz * (bdxcdy - cdxbdy) + bdz * (cdxady - adxcdy) + cdz * (adxbdy - bdxady);
  const magnitude =
    (Math.abs(bdxcdy) + Math.abs(cdxbdy)) * Math.abs(adz) +
    (Math.abs(cdxady) + Math.abs(adxcdy)) * Math.abs(bdz) +
    (Math.abs(adxbdy) + Math.abs(bdxady)) * Math.abs(cdz);
  const uncertainty = FILTER_3D * magnitude;
  if (determinant > uncertainty || -determinant > uncertainty) return -determinant;
  if (magnitude === 0) return 0;
  return exactSideOfPlane(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz);
}

function exactSideOfPlane(...values: number[]): number {
  const [ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz] = values.map((value) => BigInt(value * TO_INTEGER));
  const determinant =
    (az - dz) * ((bx - dx) * (cy - dy) - (cx - dx) * (by - dy)) +
    (bz - dz) * ((cx - dx) * (ay - dy) - (ax - dx) * (cy - dy)) +
    (cz - dz) * ((ax - dx) * (by - dy) - (bx - dx) * (ay - dy));
  return determinant > 0n ? -1 : determinant < 0n ? 1 : 0;
}

/** Positive when a, b, c turn counter-clockwise, negative when clockwise, 0 when on one line */
export function turn(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  const left = (ax - cx) * (by - cy);
  const right = (ay - cy) * (bx - cx);
  const determinant = left - right;
  const uncertainty = FILTER_2D * (Math.abs(left) + Math.abs(right));
  if (determinant > uncertainty || -determinant > uncertainty) return determinant;
  if (left === 0 && right === 0) return 0;
  const [iax, iay, ibx, iby, icx, icy] = [ax, ay, bx, by, cx, cy].map((value) => BigInt(value * TO_INTEGER));
  const exact = (iax - icx) * (iby - icy) - (iay - icy) * (ibx - icx);
  return exact > 0n ? 1 : exact < 0n ? -1 : 0;
}

/** Side of point `p` (offset in `q`) relative to the triangle at offset `t` of `corners` */
const side = (corners: Float32Array, t: number, q: Float32Array, p: number): number =>
  sideOfPlane(
    corners[t], corners[t + 1], corners[t + 2],
    corners[t + 3], corners[t + 4], corners[t + 5],
    corners[t + 6], corners[t + 7], corners[t + 8],
    q[p], q[p + 1], q[p + 2],
  );

/**
 * Whether the line through p and q, whose ends lie on different sides of the plane of a
 * triangle, passes through the triangle, its border included.
 */
function lineHits(corners: Float32Array, t: number, line: Float32Array, p: number, q: number): boolean {
  let positive = false;
  let negative = false;
  for (let k = 0; k < 9; k += 3) {
    const a = t + k;
    const b = t + ((k + 3) % 9);
    const turning = sideOfPlane(
      line[p], line[p + 1], line[p + 2],
      line[q], line[q + 1], line[q + 2],
      corners[a], corners[a + 1], corners[a + 2],
      corners[b], corners[b + 1], corners[b + 2],
    );
    if (turning > 0) positive = true;
    else if (turning < 0) negative = true;
    if (positive && negative) return false;
  }
  return true;
}

/**
 * Whether two triangles have a point in common. Both are given as nine coordinates in an array
 * and must not be degenerate.
 */
export function trianglesIntersect(a: Float32Array, s: number, b: Float32Array, t: number): boolean {
  const a0 = side(b, t, a, s);
  const a1 = side(b, t, a, s + 3);
  const a2 = side(b, t, a, s + 6);
  if ((a0 > 0 && a1 > 0 && a2 > 0) || (a0 < 0 && a1 < 0 && a2 < 0)) return false;
  if (a0 === 0 && a1 === 0 && a2 === 0) return coplanarTrianglesIntersect(a, s, b, t);
  const b0 = side(a, s, b, t);
  const b1 = side(a, s, b, t + 3);
  const b2 = side(a, s, b, t + 6);
  if ((b0 > 0 && b1 > 0 && b2 > 0) || (b0 < 0 && b1 < 0 && b2 < 0)) return false;
  // The common part ends where an edge of one triangle passes through the other. Edges inside
  // the other's plane need no test: their ends belong to edges that leave the plane.
  return (
    (differ(a0, a1) && lineHits(b, t, a, s, s + 3)) ||
    (differ(a1, a2) && lineHits(b, t, a, s + 3, s + 6)) ||
    (differ(a2, a0) && lineHits(b, t, a, s + 6, s)) ||
    (differ(b0, b1) && lineHits(a, s, b, t, t + 3)) ||
    (differ(b1, b2) && lineHits(a, s, b, t + 3, t + 6)) ||
    (differ(b2, b0) && lineHits(a, s, b, t + 6, t))
  );
}

const differ = (p: number, q: number): boolean => (p <= 0 && q >= 0 && p !== q) || (p >= 0 && q <= 0 && p !== q);

function coplanarTrianglesIntersect(a: Float32Array, s: number, b: Float32Array, t: number): boolean {
  // Dropping the coordinate along which the plane is steepest keeps the picture undistorted
  const ux = a[s + 3] - a[s];
  const uy = a[s + 4] - a[s + 1];
  const uz = a[s + 5] - a[s + 2];
  const vx = a[s + 6] - a[s];
  const vy = a[s + 7] - a[s + 1];
  const vz = a[s + 8] - a[s + 2];
  const nx = Math.abs(uy * vz - uz * vy);
  const ny = Math.abs(uz * vx - ux * vz);
  const nz = Math.abs(ux * vy - uy * vx);
  const dropped = nx >= ny && nx >= nz ? 0 : ny >= nz ? 1 : 2;
  const x = dropped === 0 ? 1 : 0;
  const y = dropped === 2 ? 1 : 2;
  for (let i = 0; i < 9; i += 3) {
    const p = s + i;
    const q = s + ((i + 3) % 9);
    for (let j = 0; j < 9; j += 3) {
      const u = t + j;
      const v = t + ((j + 3) % 9);
      if (segmentsIntersect(a[p + x], a[p + y], a[q + x], a[q + y], b[u + x], b[u + y], b[v + x], b[v + y])) return true;
    }
  }
  return contains(a, s, b[t + x], b[t + y], x, y) || contains(b, t, a[s + x], a[s + y], x, y);
}

function contains(corners: Float32Array, t: number, px: number, py: number, x: number, y: number): boolean {
  const first = turn(corners[t + x], corners[t + y], corners[t + 3 + x], corners[t + 3 + y], px, py);
  const second = turn(corners[t + 3 + x], corners[t + 3 + y], corners[t + 6 + x], corners[t + 6 + y], px, py);
  const third = turn(corners[t + 6 + x], corners[t + 6 + y], corners[t + x], corners[t + y], px, py);
  return (first >= 0 && second >= 0 && third >= 0) || (first <= 0 && second <= 0 && third <= 0);
}

function segmentsIntersect(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): boolean {
  const c = turn(ax, ay, bx, by, cx, cy);
  const d = turn(ax, ay, bx, by, dx, dy);
  if ((c > 0 && d > 0) || (c < 0 && d < 0)) return false;
  const a = turn(cx, cy, dx, dy, ax, ay);
  const b = turn(cx, cy, dx, dy, bx, by);
  if ((a > 0 && b > 0) || (a < 0 && b < 0)) return false;
  if (a !== 0 || b !== 0 || c !== 0 || d !== 0) return true;
  return (
    Math.max(ax, bx) >= Math.min(cx, dx) && Math.max(cx, dx) >= Math.min(ax, bx) &&
    Math.max(ay, by) >= Math.min(cy, dy) && Math.max(cy, dy) >= Math.min(ay, by)
  );
}

/** Results of `segmentCrossing` */
export const MISSES = 0;
/** Passes through the inside of the triangle towards its front */
export const LEAVES = 1;
/** Passes through the inside of the triangle towards its back */
export const ENTERS = 2;
/** Meets the border of the triangle or ends on it */
export const TOUCHES = 3;
/** Runs in the plane of the triangle, through it or beside it */
export const IN_PLANE = 4;

/** How the segment from p to q meets the triangle at offset t of `corners` */
export function segmentCrossing(
  corners: Float32Array, t: number,
  px: number, py: number, pz: number,
  qx: number, qy: number, qz: number,
): number {
  const ax = corners[t];
  const ay = corners[t + 1];
  const az = corners[t + 2];
  const bx = corners[t + 3];
  const by = corners[t + 4];
  const bz = corners[t + 5];
  const cx = corners[t + 6];
  const cy = corners[t + 7];
  const cz = corners[t + 8];
  const from = sideOfPlane(ax, ay, az, bx, by, bz, cx, cy, cz, px, py, pz);
  const to = sideOfPlane(ax, ay, az, bx, by, bz, cx, cy, cz, qx, qy, qz);
  if ((from > 0 && to > 0) || (from < 0 && to < 0)) return MISSES;
  if (from === 0 && to === 0) return IN_PLANE;
  const u = sideOfPlane(px, py, pz, qx, qy, qz, ax, ay, az, bx, by, bz);
  const v = sideOfPlane(px, py, pz, qx, qy, qz, bx, by, bz, cx, cy, cz);
  const w = sideOfPlane(px, py, pz, qx, qy, qz, cx, cy, cz, ax, ay, az);
  if ((u > 0 || v > 0 || w > 0) && (u < 0 || v < 0 || w < 0)) return MISSES;
  if (from === 0 || to === 0 || u === 0 || v === 0 || w === 0) return TOUCHES;
  return to > 0 ? LEAVES : ENTERS;
}
