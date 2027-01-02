/**
 * Where the surfaces lie that a step shows. A surface stays where its series lay when it was built. Once that was moved, the
 * case can have another surface at the new place while a plan still shows the one from before. So each version speaks for
 * itself here: what the case says of a structure (`Mesh.left_behind`) holds for the surface that it has now, and for a piece
 * that a plan has made, it holds for the first version. An updated step cuts the piece again, from another surface.
 */
import type { Mesh } from '@/lib/api/types';
import { placeNote, placesItself, type PlaceNote } from './alignment';
import { findMesh, fromImages, useCase } from './case';
import { finalId } from './ids';
import { beganWith } from './kept';
import { currentStage, lineage, localVersions, uploaded } from './plan';

/** The structure that a piece was made from, by the version of it. Of a piece of a piece, that can be known of the one from the images only. */
function madeFrom(piece: Mesh, from: string): Mesh | undefined {
  const root = fromImages(piece);
  return root?.reconstruction_ids.includes(from) ? root : findMesh(piece.parent_mesh_id ?? '');
}
/** Whether a version lies where its series lay before: it was built there, or it was made or cut from one that was. */
export function isLeftBehind(mesh: Mesh, versionId: string): boolean {
  for (const id of lineage(versionId)) {
    const { from } = localVersions.get(id) ?? uploaded.get(id) ?? {};
    const whole = from && madeFrom(mesh, finalId(from));
    if (whole) return isLeftBehind(whole, from);
    if (id === mesh.current_version.id) return mesh.left_behind || goesWithWhole(mesh);
    // What was made here since the case was read is not in this list.
    if (mesh.left_behind_ids?.includes(id)) return true;
  }
  return goesWithWhole(mesh);
}
/**
 * For a piece that does not tell where it was cut. That is so if it was stored by a workstation from before pieces kept it,
 * and its structure had been built in several places by then. It counts as made from what the plan began with.
 */
function goesWithWhole(piece: Mesh): boolean {
  const root = fromImages(piece);
  return !!root && root.id !== piece.id && !placesItself(piece) && isLeftBehind(root, beganWith(root));
}
/** The version of a structure that counts: `versionId`, or the one that the current step shows if nothing is said. */
const shownVersion = (mesh: Mesh, versionId?: string | null): string => versionId ?? currentStage().objects.find((o) => o.mesh_id === mesh.id)?.version_id ?? beganWith(mesh);
/** What is known of a structure, with the place of another version than the one that this was said of */
const placedAs = (mesh: Mesh, left_behind: boolean): Mesh => (left_behind === mesh.left_behind ? mesh : { ...mesh, left_behind, outdated: left_behind || (mesh.outdated && !mesh.left_behind) });

/**
 * The structure from the images behind what is shown of a structure, as far as its place is concerned: with what holds for the
 * version that is shown, or for the one that the shown version of a piece was cut from.
 */
export const sourceOf = (mesh: Mesh, versionId?: string | null): Mesh => placedAs(fromImages(mesh) ?? mesh, isLeftBehind(mesh, shownVersion(mesh, versionId)));
/** A piece that a plan has made, with the place of the version that is shown. Everything else is given back as it is. */
export const pieceAs = (mesh: Mesh, versionId?: string | null): Mesh => (mesh.plan_id === null ? mesh : placedAs(mesh, isLeftBehind(mesh, shownVersion(mesh, versionId))));

/** What there is to say about the place of a structure as it is shown, see `placeNote`. */
export function noteOf(mesh: Mesh, versionId?: string | null): PlaceNote | null {
  const { segmentations, series } = useCase.getState();
  return placeNote(pieceAs(mesh, versionId), sourceOf(mesh, versionId), segmentations, series);
}
