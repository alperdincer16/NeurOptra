/**
 * Where the surfaces lie that a step shows. A surface stays where its series lay when it was built. Once that was moved, the
 * case can have another surface at the new place while a plan still shows the one from before. So each version speaks for
 * itself here: what the case says of a structure (`Mesh.left_behind`) holds for the surface that it has now.
 */
import type { Mesh } from '@/lib/api/types';
import { findMesh, fromImages } from './case';
import { finalId } from './ids';
import { beganWith } from './kept';
import { currentStage, localVersions, planData, uploaded } from './plan';

/** Whether a version of a structure lies where its series lay before: it was built there, or made from one that was. */
export function isLeftBehind(mesh: Mesh, versionId: string): boolean {
  const passed = new Set<string>();
  for (let id = finalId(versionId); id && !passed.has(id); ) {
    if (id === mesh.current_version.id) return mesh.left_behind;
    if (mesh.left_behind_ids.includes(id)) return true;
    passed.add(id);
    // What was made here since the case was read is not in that list.
    id = finalId((localVersions.get(id) ?? uploaded.get(id))?.parent ?? '');
  }
  return false;
}

/** The version of a structure from the images that a piece goes back to: the one that it was cut from. Where the plan does not tell that, what it began with. */
function cutFrom(piece: Mesh, root: Mesh): string {
  let version: string | undefined;
  for (let one: Mesh | undefined = piece; one && one.id !== root.id; one = findMesh(one.parent_mesh_id ?? '')) {
    const [id, from] = [one.id, one.parent_mesh_id];
    const made = planData().stages.flatMap(({ operations, objects }) => operations.map(({ changes }) => ({ changes, objects })))
      .find(({ changes }) => changes.some((change) => change.mesh_id === id && !change.before_version_id));
    version = made?.changes.find((change) => change.mesh_id === from)?.before_version_id ?? made?.objects.find((o) => o.mesh_id === from)?.version_id;
  }
  return version ?? beganWith(root);
}

/**
 * The structure from the images behind what is shown of a structure, as far as its place is concerned: with what holds for the
 * version that is shown or that a piece was cut from. `versionId` is the one that the current step shows if nothing is said.
 */
export function sourceOf(mesh: Mesh, versionId?: string | null): Mesh {
  const root = fromImages(mesh) ?? mesh;
  const shown = () => versionId ?? currentStage().objects.find((o) => o.mesh_id === mesh.id)?.version_id ?? beganWith(mesh);
  const left_behind = isLeftBehind(root, root.id === mesh.id ? shown() : cutFrom(mesh, root));
  return left_behind === root.left_behind ? root : { ...root, left_behind, outdated: left_behind || (root.outdated && !root.left_behind) };
}
