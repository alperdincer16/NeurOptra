/**
 * What the editing of masks tells those who hold masks or list them (the mask store in session.ts,
 * the list in state/case.ts). The editing state fills it in (state/masks.ts); until then they behave
 * as if nothing was ever edited.
 */
export const maskEdits = {
  /** The loaded voxels of this mask hold edits that are not stored yet. They are never replaced by what the server has. */
  holds: (_id: string): boolean => false,
  /** Of these loaded masks, one that is hidden and has no such edits, so that it can make room for another; null when there is none */
  spare: (_ids: string[]): string | null => null,
  /** The voxels of this mask were replaced by a stored version, or dropped: steps of undo made on the earlier ones no longer fit */
  replaced: (_id: string): void => undefined,
};
