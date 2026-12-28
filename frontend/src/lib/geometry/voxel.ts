/** Conversion between surfaces and voxel masks. */
import { requireClosed } from './audit';
import { GeometryError, type VoxelGrid } from './contract';
import { extractSurface } from './isosurface';
import { emptyMesh, type MeshData } from './mesh';
import { smoothMesh } from './smooth';
import { assertMesh } from './validate';
import { windingOnGrid } from './winding';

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
