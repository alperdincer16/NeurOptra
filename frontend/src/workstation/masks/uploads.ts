/**
 * Sending the voxels of a mask to the server, and what its answers mean. What was edited, and what
 * waits for the user, is kept in state/masks.ts.
 */
import { api, ApiError } from '@/lib/api/client';
import type { Segmentation } from '@/lib/api/types';
import { packMask, samePacked, type PackedMask } from '@/lib/masks/ops';

/** Why the server does not take edits, however often they are sent: it holds this newer version, or the segmentation is gone. */
export type Refusal = number | 'deleted';
/** Null for everything that can pass: no connection, no room, a server in trouble. */
export function refusal(error: unknown): Refusal | null {
  if (!(error instanceof ApiError)) return null;
  // Every other 404, for example from a proxy, says nothing about the segmentation.
  if (error.status === 404 && error.code === 'not_found') return 'deleted';
  const current = error.status === 409 ? Number((error.body as { current_version?: unknown } | null)?.current_version) : NaN;
  return Number.isNaN(current) ? null : current;
}
/** No answer came, or one from a server in trouble: what was asked for may have been done all the same. */
export const unsure = (error: unknown): boolean => !(error instanceof ApiError) || error.status === 0 || error.status >= 500;

/** The one of our uploads without an answer that a version is: it arrived although its answer did not. Null when it is none of them. */
export async function arrived(id: string, version: number, sent: PackedMask[]): Promise<PackedMask | null> {
  if (!sent.length) return null;
  const theirs = packMask(await api.segmentations.mask(id, version));
  return sent.find((mask) => samePacked(mask, theirs)) ?? null;
}
/** Of uploads without an answer, this many bytes are remembered. Of more, the oldest go: should one of those have arrived, the user decides. */
const REMEMBERED_BYTES = 64e6;
/**
 * Stores voxels as the next version of a segmentation. A newer version than the one they are based
 * on is a refusal, unless it is one of our own uploads that arrived although its answer did not
 * (`sent`, which is kept up to date here): then the voxels go on from it.
 */
export async function upload(id: string, voxels: Uint8Array, base: number, label: string | undefined, sent: PackedMask[]): Promise<Segmentation> {
  try {
    return await api.segmentations.saveMask(id, voxels, base, label);
  } catch (error) {
    const newer = refusal(error);
    if (newer === null) {
      if (unsure(error)) {
        const mask = packMask(voxels);
        if (!sent.some((other) => samePacked(other, mask))) sent.push(mask);
        while (sent.length > 1 && sent.reduce((sum, { bits }) => sum + bits.length, 0) > REMEMBERED_BYTES) sent.shift();
      }
      throw error;
    }
    if (newer === 'deleted' || newer <= base || !(await arrived(id, newer, sent))) throw error;
    return upload(id, voxels, newer, label, sent);
  }
}
