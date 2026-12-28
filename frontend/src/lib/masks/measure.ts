/** What a mask measures. Pure. */
import type { Matrix4Rows } from '@/lib/api/types';

/**
 * Volume of one voxel in mL, from the image's own voxel-to-patient matrix, as the server measures
 * it. On a sheared grid the product of the three spacings is too large.
 */
export function voxelVolumeMl(affine: Matrix4Rows | number[][]): number {
  const [a, b, c] = affine;
  const determinant = a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
  return Math.abs(determinant) / 1000;
}

/**
 * What an edit did to a mask, in words. Voxels added and voxels removed are named separately: a
 * mask that lost in one place what it gained in another has changed, although its volume has not.
 */
export function changeText(change: { added: number; removed: number }, voxelMl: number): string {
  const ml = (voxels: number): string => {
    const value = voxels * voxelMl;
    return value < 0.005 ? 'less than 0.01 mL' : `${value.toFixed(2)} mL`;
  };
  const parts = [change.added ? `${ml(change.added)} added` : '', change.removed ? `${ml(change.removed)} removed` : ''].filter(Boolean);
  return parts.length ? parts.join(', ') : 'nothing changed';
}
