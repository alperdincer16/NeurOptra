/**
 * The rows of the segmentations when the case is read again. That takes a moment, in which masks are
 * stored here, and segmentations made, renamed or deleted.
 */
import type { Segmentation } from '@/lib/api/types';

/** Segmentations that were made and removed here without ever being in the list (masks/copies.ts). A list that was read in between names them. */
export const removedHere = new Set<string>();

/**
 * The list of the server, without going back behind what happened here since it was asked for.
 * `before` and `now` are the rows here at that time and now. A segmentation that was deleted
 * elsewhere leaves the list, unless `keep` says that it holds something the user has to decide about.
 */
export function refreshRows(list: readonly Segmentation[], before: readonly Segmentation[], now: readonly Segmentation[], keep: (row: Segmentation) => boolean): Segmentation[] {
  const earlier = new Map(before.map((row) => [row.id, row]));
  const here = new Map(now.map((row) => [row.id, row]));
  const listed = new Set(list.map((row) => row.id));
  const rows = list
    // Deleted here since
    .filter(({ id }) => here.has(id) || !earlier.has(id))
    .map((row) => {
      const known = here.get(row.id);
      // Versions only grow: a row with an earlier one was read before the mask was stored here.
      if (known && known.version > row.version) return known;
      if (!known || known.version < row.version || known === earlier.get(row.id)) return row;
      // Changed here since, for example its name. The list knows more about the surface, which a job may just have made.
      return { ...known, mesh_id: row.mesh_id, mesh_outdated: row.mesh_outdated };
    });
  return [...rows, ...now.filter((row) => !listed.has(row.id) && (!earlier.has(row.id) || keep(row)))];
}
