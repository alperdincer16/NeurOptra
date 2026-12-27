/** Line segments against triangles and other segments. */

/** Where along the segment from p to q the plane of the triangle lies, clamped to 0..1 */
export function planeParameter(
  corners: Float32Array, t: number,
  px: number, py: number, pz: number, qx: number, qy: number, qz: number,
): number {
  const ux = corners[t + 3] - corners[t];
  const uy = corners[t + 4] - corners[t + 1];
  const uz = corners[t + 5] - corners[t + 2];
  const vx = corners[t + 6] - corners[t];
  const vy = corners[t + 7] - corners[t + 1];
  const vz = corners[t + 8] - corners[t + 2];
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const from = nx * (px - corners[t]) + ny * (py - corners[t + 1]) + nz * (pz - corners[t + 2]);
  const to = nx * (qx - corners[t]) + ny * (qy - corners[t + 1]) + nz * (qz - corners[t + 2]);
  const at = from / (from - to);
  return at >= 0 ? Math.min(1, at) : 0;
}

/** Squared distance of the segments pq and rs; the nearest points are written to `out` (Ericson, 5.1.9) */
export function segmentDistance(
  a: Float32Array | Float64Array, p: number, q: number,
  b: Float32Array, r: number, s: number,
  out: Float64Array,
): number {
  const d1x = a[q] - a[p];
  const d1y = a[q + 1] - a[p + 1];
  const d1z = a[q + 2] - a[p + 2];
  const d2x = b[s] - b[r];
  const d2y = b[s + 1] - b[r + 1];
  const d2z = b[s + 2] - b[r + 2];
  const rx = a[p] - b[r];
  const ry = a[p + 1] - b[r + 1];
  const rz = a[p + 2] - b[r + 2];
  const aa = d1x * d1x + d1y * d1y + d1z * d1z;
  const ee = d2x * d2x + d2y * d2y + d2z * d2z;
  const f = d2x * rx + d2y * ry + d2z * rz;
  let u = 0;
  let v = 0;
  if (aa <= 0) {
    v = ee > 0 ? clamp(f / ee) : 0;
  } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (ee <= 0) {
      u = clamp(-c / aa);
    } else {
      const bb = d1x * d2x + d1y * d2y + d1z * d2z;
      const denominator = aa * ee - bb * bb;
      u = denominator > 0 ? clamp((bb * f - c * ee) / denominator) : 0;
      v = (bb * u + f) / ee;
      if (v < 0) {
        v = 0;
        u = clamp(-c / aa);
      } else if (v > 1) {
        v = 1;
        u = clamp((bb - c) / aa);
      }
    }
  }
  out[0] = a[p] + u * d1x;
  out[1] = a[p + 1] + u * d1y;
  out[2] = a[p + 2] + u * d1z;
  out[3] = b[r] + v * d2x;
  out[4] = b[r + 1] + v * d2y;
  out[5] = b[r + 2] + v * d2z;
  const x = out[0] - out[3];
  const y = out[1] - out[4];
  const z = out[2] - out[5];
  return x * x + y * y + z * z;
}

const clamp = (value: number): number => (value < 0 ? 0 : value > 1 ? 1 : value);
