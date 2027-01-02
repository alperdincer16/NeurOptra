/**
 * Where the surfaces lie that a step shows. A surface stays where its series lay when it was built. Once that was moved, the
 * case can have another surface at the new place while a plan still shows the one from before. So each version speaks for
 * itself here: what the case says of a structure (`Mesh.left_behind`) holds for the surface that it has now, and for a piece
 * that a plan has made, it holds for the first version. An updated step cuts the piece again, from another surface.
 */
import type { Mesh, PlanStage } from '@/lib/api/types';
import { outdatedNote, placeNote, placesItself, seriesBehind, tractNote, unalignedNote, type PlaceNote } from './alignment';
import { findMesh, fromImages, useCase } from './case';
import { finalId } from './ids';
import { beganWith } from './kept';
import { currentStage, lineage, localVersions, planData, uploaded } from './plan';

/**
 * The structure that a piece was made from, by the version of it. Of a piece of a piece, that can be known of the one from the images
 * only. And one that no step shows any more is not stored: the piece then has the nearest one behind it as its parent.
 */
function wholeOf(piece: Mesh, from: string): Mesh | undefined {
  const root = fromImages(piece);
  if (root?.reconstruction_ids.includes(from)) return root;
  const made = localVersions.get(from) ?? uploaded.get(from);
  return (made && findMesh(made.mesh_id)) ?? findMesh(piece.parent_mesh_id ?? '');
}
/** Whether a version lies where its series lay before: it was built there, or it was made or cut from one that was. */
export function isLeftBehind(mesh: Mesh, versionId: string): boolean {
  for (const id of lineage(versionId)) {
    const { from } = localVersions.get(id) ?? uploaded.get(id) ?? {};
    const whole = from && wholeOf(mesh, finalId(from));
    if (whole) return isLeftBehind(whole, from);
    if (id === mesh.current_version.id) return mesh.left_behind || goesWithWhole(mesh);
    // What was made here since the case was read is not in this list.
    if (mesh.left_behind_ids?.includes(id)) return true;
  }
  return goesWithWhole(mesh);
}
/** What the steps of a plan tell of the surface that a piece was made from: the version that the operation began with which made the piece, or this version of it. */
export function madeFromInPlan({ id, parent_mesh_id: from }: Mesh, versionId?: string, stages: readonly PlanStage[] = planData().stages): string | undefined {
  for (const { operations, objects } of stages) {
    const made = operations.find(({ changes }) => changes.some((change) => change.mesh_id === id && !change.before_version_id && (!versionId || change.after_version_id === versionId)));
    if (made) return made.changes.find((change) => change.mesh_id === from)?.before_version_id ?? objects.find((o) => o.mesh_id === from)?.version_id;
  }
  return undefined;
}
/**
 * For a piece that does not tell where it was cut. That is so if nobody knew it when the piece was stored, and its structure
 * had been built in several places by then. It counts as made from what the plan tells, and otherwise from what that began with.
 */
function goesWithWhole(piece: Mesh): boolean {
  const root = fromImages(piece);
  if (!root || root.id === piece.id || placesItself(piece)) return false;
  let from: string | undefined;
  for (let one: Mesh | undefined = piece; one && one.id !== root.id; one = findMesh(one.parent_mesh_id ?? '')) from = madeFromInPlan(one);
  return isLeftBehind(root, from ?? beganWith(root));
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
/** Whether it is older than its mask or than the place of its series. `noteOf` says first that a series is not aligned, and then nothing of this. */
export const ageOf = (mesh: Mesh, versionId?: string | null): PlaceNote | null => outdatedNote(pieceAs(mesh, versionId), sourceOf(mesh, versionId));

/** A structure or a tract, as far as its place is concerned: why it may not be in the right one, and the series that it lies with, wherever that is. */
export function standing(id: string, versionId?: string | null): { doubt: PlaceNote | null; series?: string | null } {
  const { segmentations, series, tractograms } = useCase.getState();
  const tract = tractograms.find((t) => t.id === id);
  if (tract) return { doubt: tractNote(tract), series: tract.outdated ? null : tract.series_id };
  const found = findMesh(id);
  if (!found) return { doubt: null };
  const mesh = pieceAs(found, versionId);
  // A piece speaks for itself, and has to once the structure is gone that it was cut from.
  const source = placesItself(mesh) ? mesh : sourceOf(found, versionId);
  // "Out of date" can also mean that only the mask has changed, which moves nothing.
  const doubt = source.left_behind ? placeNote(mesh, source, segmentations, series) : unalignedNote(source, segmentations, series);
  return { doubt, series: source.left_behind ? null : seriesBehind(source, segmentations) };
}
