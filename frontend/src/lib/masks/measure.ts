/** What a mask measures. Pure. */
import type { Matrix4Rows } from '@/lib/api/types';
import { formatMeasure } from '@/lib/format';

type Rows = Matrix4Rows | number[][];
const IDENTITY: Rows = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const determinant = ([a, b, c]: Rows): number =>
  a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);

/**
 * Volume of one voxel in mL as it lies in the case, from the image's own voxel-to-patient matrix
 * and the matrix that places it there: what the server answers, and what a surface made from the
 * mask measures. On a sheared grid the product of the three spacings is too large, and a
 * registration that adjusts the scale changes the size of an image.
 */
export const voxelVolumeMl = (affine: Rows, toWorld: Rows = IDENTITY): number => Math.abs(determinant(affine) * determinant(toWorld)) / 1000;

/**
 * How far from the voxels of a mask its surface may lie, however much it is smoothed: 0.6 of the
 * longest voxel edge in the case (DEFAULT_TOLERANCE_VOXELS in backend/neuroptra/meshing/build.py).
 * Rounded up to the one decimal it is written with, so that it never promises more than is kept.
 */
export function surfaceToleranceMm(affine: Rows, toWorld: Rows = IDENTITY): number {
  const edges = [0, 1, 2].map((axis) => Math.hypot(...[0, 1, 2].map((r) => toWorld[r][0] * affine[0][axis] + toWorld[r][1] * affine[1][axis] + toWorld[r][2] * affine[2][axis])));
  return Math.ceil(6 * Math.max(...edges) - 1e-6) / 10;
}

/**
 * What an edit did to a mask, in words. Voxels added and voxels removed are named separately: a
 * mask that lost in one place what it gained in another has changed, although its volume has not.
 */
export function changeText(change: { added: number; removed: number }, voxelMl: number): string {
  const ml = (voxels: number): string => {
    const value = voxels * voxelMl;
    return value < 0.005 ? `less than ${formatMeasure(0.01, 'mL')}` : formatMeasure(value, 'mL');
  };
  const parts = [change.added ? `${ml(change.added)} added` : '', change.removed ? `${ml(change.removed)} removed` : ''].filter(Boolean);
  return parts.length ? parts.join(', ') : 'nothing changed';
}
