/** Small measurements on single triangles. Points are given as an array and an offset into it. */
import type { MeshData } from './mesh';

type Coordinates = Float32Array | Float64Array;

/**
 * Distances below this are lost in the rounding of single-precision coordinates: 1.5e-5 mm for
 * a head-sized object. Triangles flatter than this count as degenerate.
 */
export function resolutionOf(positions: Float32Array): number {
  let largest = 0;
  for (let i = 0; i < positions.length; i++) {
    const size = Math.abs(positions[i]);
    if (size > largest) largest = size;
  }
  return largest * 2 ** -23;
}

/** Twice the area of the triangle */
export function doubleArea(p: Coordinates, a: number, q: Coordinates, b: number, r: Coordinates, c: number): number {
  const ux = q[b] - p[a];
  const uy = q[b + 1] - p[a + 1];
  const uz = q[b + 2] - p[a + 2];
  const vx = r[c] - p[a];
  const vy = r[c + 1] - p[a + 1];
  const vz = r[c + 2] - p[a + 2];
  const x = uy * vz - uz * vy;
  const y = uz * vx - ux * vz;
  const z = ux * vy - uy * vx;
  return Math.sqrt(x * x + y * y + z * z);
}

export function squaredLength(p: Coordinates, a: number, q: Coordinates, b: number): number {
  const x = q[b] - p[a];
  const y = q[b + 1] - p[a + 1];
  const z = q[b + 2] - p[a + 2];
  return x * x + y * y + z * z;
}

/** Whether the smallest height of the triangle is not above the resolution */
export function isDegenerate(
  p: Coordinates, a: number, q: Coordinates, b: number, r: Coordinates, c: number, resolution: number,
): boolean {
  const longest = Math.sqrt(Math.max(squaredLength(p, a, q, b), squaredLength(q, b, r, c), squaredLength(r, c, p, a)));
  return doubleArea(p, a, q, b, r, c) <= longest * resolution;
}

/** One flag per triangle that uses a vertex twice or is flat within the resolution */
export function degenerateFlags(mesh: MeshData): Uint8Array {
  const { positions, indices } = mesh;
  const resolution = resolutionOf(positions);
  const flags = new Uint8Array(indices.length / 3);
  for (let t = 0, c = 0; t < flags.length; t++, c += 3) {
    if (isDegenerate(positions, 3 * indices[c], positions, 3 * indices[c + 1], positions, 3 * indices[c + 2], resolution)) flags[t] = 1;
  }
  return flags;
}
