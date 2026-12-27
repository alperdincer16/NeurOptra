/** Conversion between surfaces and voxel masks. */
import { requireClosed } from './audit';
import { GeometryError, type VoxelGrid } from './contract';
import { extractSurface } from './isosurface';
import { emptyMesh, type MeshData, type Vec3 } from './mesh';
import { smoothMesh } from './smooth';
import { assertMesh } from './validate';

const DEFAULT_SMOOTHING = 20;
/** Smoothing keeps every vertex between the voxel centers it separates */
const LARGEST_SHIFT = 0.49;

/** Rows of worldFromVoxel, checked */
function gridTransform(grid: VoxelGrid): { m: number[][]; determinant: number; voxels: number } {
  const { dims, worldFromVoxel: m } = grid;
  if (!dims.every((n) => Number.isInteger(n) && n > 0)) throw new GeometryError('invalid_input', 'The image has no valid size.');
  if (m.length < 3 || m.slice(0, 3).some((row) => row.length < 4 || !row.every(Number.isFinite))) {
    throw new GeometryError('invalid_input', 'The position of the image in space is unknown.');
  }
  const determinant =
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
    m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
    m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  if (!(Math.abs(determinant) > 1e-12)) throw new GeometryError('invalid_input', 'The position of the image in space is unknown.');
  return { m, determinant, voxels: dims[0] * dims[1] * dims[2] };
}

/**
 * Surface around the marked voxels, closed and manifold. Smoothing removes the steps between
 * voxels but never moves a vertex past a voxel center, so thin structures survive.
 */
export function meshFromMask(mask: Uint8Array, grid: VoxelGrid, smoothIterations = DEFAULT_SMOOTHING): MeshData {
  const { m, determinant, voxels } = gridTransform(grid);
  if (mask.length !== voxels) throw new GeometryError('invalid_input', 'The marked area does not belong to this image.');
  const { points, indices } = extractSurface(mask, grid.dims);
  if (indices.length === 0) return emptyMesh();
  const raw = { positions: points.finish(), indices };
  const { positions } = smoothIterations > 0 ? smoothMesh(raw, { method: 'taubin', iterations: smoothIterations, strength: 1 }) : raw;
  for (let i = 0; i < positions.length; i++) {
    const shift = positions[i] - raw.positions[i];
    if (shift > LARGEST_SHIFT) positions[i] = raw.positions[i] + LARGEST_SHIFT;
    else if (shift < -LARGEST_SHIFT) positions[i] = raw.positions[i] - LARGEST_SHIFT;
  }
  for (let v = 0; v < positions.length; v += 3) {
    const x = positions[v];
    const y = positions[v + 1];
    const z = positions[v + 2];
    for (let k = 0; k < 3; k++) positions[v + k] = m[k][0] * x + m[k][1] * y + m[k][2] * z + m[k][3];
  }
  if (determinant < 0) {
    for (let c = 0; c < indices.length; c += 3) {
      const swap = indices[c + 1];
      indices[c + 1] = indices[c + 2];
      indices[c + 2] = swap;
    }
  }
  return { positions, indices };
}

/** Marks the voxels whose centers lie inside a closed surface; parts of the surface may overlap */
export function maskFromMesh(mesh: MeshData, grid: VoxelGrid): Uint8Array {
  assertMesh(mesh, 'This object');
  const { m, determinant, voxels } = gridTransform(grid);
  const mask = new Uint8Array(voxels);
  if (mesh.indices.length === 0) return mask;
  const { positions, indices } = requireClosed(mesh, 'This object');

  // Voxel coordinates of the vertices, by the inverse matrix
  const cofactor = (r: number, c: number): number => {
    const [r1, r2, c1, c2] = [(r + 1) % 3, (r + 2) % 3, (c + 1) % 3, (c + 2) % 3];
    return (m[r1][c1] * m[r2][c2] - m[r1][c2] * m[r2][c1]) / determinant;
  };
  const inverse = [0, 1, 2].map((row) => [0, 1, 2].map((column) => cofactor(column, row)));
  const points = new Float64Array(positions.length);
  for (let v = 0; v < positions.length; v += 3) {
    const x = positions[v] - m[0][3];
    const y = positions[v + 1] - m[1][3];
    const z = positions[v + 2] - m[2][3];
    for (let k = 0; k < 3; k++) points[v + k] = inverse[k][0] * x + inverse[k][1] * y + inverse[k][2] * z;
  }

  const winding = windingOnGrid(points, indices, grid.dims);
  for (let i = 0; i < voxels; i++) if (winding[i] !== 0) mask[i] = 1;
  return mask;
}

/**
 * How often a closed surface winds around each grid point, up to 127 times: 1 inside, 2 where
 * parts overlap, negative inside parts that are inside out. Works slice by slice: along each row
 * of points, every triangle crossed changes the number of solids around the points behind it.
 */
export function windingOnGrid(points: Float32Array | Float64Array, indices: Uint32Array, [nx, ny, nz]: Vec3): Int8Array {
  const winding = new Int8Array(nx * ny * nz);
  // Triangles crossing each slice
  const start = new Uint32Array(nz + 1);
  const range = new Int32Array(2 * (indices.length / 3));
  for (let c = 0, t = 0; c < indices.length; c += 3, t += 2) {
    const a = points[3 * indices[c] + 2];
    const b = points[3 * indices[c + 1] + 2];
    const d = points[3 * indices[c + 2] + 2];
    range[t] = Math.max(0, Math.ceil(Math.min(a, b, d)));
    range[t + 1] = Math.min(nz - 1, Math.floor(Math.max(a, b, d)));
    for (let k = range[t]; k <= range[t + 1]; k++) start[k + 1]++;
  }
  for (let k = 0; k < nz; k++) start[k + 1] += start[k];
  const cursor = start.slice(0, nz);
  const crossing = new Uint32Array(start[nz]);
  for (let t = 0; t < range.length; t += 2) for (let k = range[t]; k <= range[t + 1]; k++) crossing[cursor[k]++] = 1.5 * t;

  const change = new Int32Array(nx * ny);
  for (let k = 0; k < nz; k++) {
    if (start[k] === start[k + 1]) continue;
    for (let i = start[k]; i < start[k + 1]; i++) {
      const c = crossing[i];
      addTriangle(points, 3 * indices[c], 3 * indices[c + 1], 3 * indices[c + 2], k, nx, ny, change);
    }
    for (let j = 0, at = 0; j < ny; j++) {
      let around = 0;
      for (let i = 0; i < nx; i++, at++) {
        around += change[at];
        change[at] = 0;
        if (around !== 0) winding[at + nx * ny * k] = around > 127 ? 127 : around < -127 ? -127 : around;
      }
    }
  }
  return winding;
}

/** Notes, for every row of slice k that passes through the triangle, a step at the first voxel behind it */
function addTriangle(
  p: Float32Array | Float64Array, a: number, b: number, c: number,
  k: number, nx: number, ny: number, change: Int32Array,
): void {
  const from = Math.max(0, Math.ceil(Math.min(p[a + 1], p[b + 1], p[c + 1])));
  const to = Math.min(ny - 1, Math.floor(Math.max(p[a + 1], p[b + 1], p[c + 1])));
  for (let j = from; j <= to; j++) {
    const ab = rowSide(p, a, b, j, k);
    const bc = rowSide(p, b, c, j, k);
    const ca = rowSide(p, c, a, j, k);
    // the row runs along x: it enters through triangles whose front faces -x
    const passes = ab > 0 && bc > 0 && ca > 0 ? -1 : ab < 0 && bc < 0 && ca < 0 ? 1 : 0;
    if (passes === 0) continue;
    // the products are proportional to the weights of the opposite corners
    const [wa, wb, wc] = [Math.abs(bc), Math.abs(ca), Math.abs(ab)];
    const x = (wa * p[a] + wb * p[b] + wc * p[c]) / (wa + wb + wc);
    const i = Math.max(0, Math.ceil(x));
    if (i < nx) change[i + nx * j] += passes;
  }
}

const TINY = Number.MIN_VALUE;

/**
 * On which side of the edge pq the row at y = j, z = k passes, never 0. The value depends only on
 * the edge, not on the triangle asking, and rows that hit it exactly are pushed to one side
 * consistently, so a row can neither slip through between two triangles nor count twice.
 */
function rowSide(points: Float32Array | Float64Array, p: number, q: number, j: number, k: number): number {
  if (p > q) return -rowSide(points, q, p, j, k);
  const py = points[p + 1] - j;
  const pz = points[p + 2] - k;
  const qy = points[q + 1] - j;
  const qz = points[q + 2] - k;
  const side = py * qz - pz * qy;
  if (side !== 0) return side;
  // As if the row passed at (j + e, k + e²) for a vanishingly small e
  const first = pz - qz;
  if (first !== 0) return first > 0 ? TINY : -TINY;
  return qy - py >= 0 ? TINY : -TINY;
}
