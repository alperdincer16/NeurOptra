/** What a stored measurement was taken on, as far as the open step can still tell. */
import type { Measurement, Mesh, PlanStage, StageObject } from '@/lib/api/types';
import { changedSince, structureOf, type Since } from '../state/kept';

export interface MeasuredOn {
  /** Structures that the measured shapes belong to. A shape that nothing in the case or the plan tells about has no name here. */
  names: string[];
  /** Why the number is not, or may not be, that of what the step shows now. Null while it is. */
  doubt: string | null;
}

/** What a measurement on the model keeps of the structures it is taken on: which shape each one had, and where it stood. */
export function takenOn(objects: Pick<StageObject, 'version_id' | 'transform'>[]): Required<Pick<Measurement, 'mesh_version_ids' | 'mesh_transforms'>> {
  const places = new Map(objects.map((object) => [object.version_id, object.transform]));
  return { mesh_version_ids: [...places.keys()], mesh_transforms: [...places.values()].map((transform) => [...transform]) };
}

const WORDS: Record<Since['how'], string> = { deleted: 'was deleted', changed: 'has changed', moved: 'has been moved', 'moved?': 'has been moved', hidden: 'was hidden', shown: 'was shown' };

/**
 * A measurement names the shape below each of its points. The number only fits what is on screen
 * while the step shows every one of these shapes where it stood. The panel says otherwise in the
 * words that a report adds to the name of a distance.
 */
export function measuredOn(m: Measurement, step: Pick<PlanStage, 'objects' | 'trajectories'>, meshes: Mesh[]): MeasuredOn {
  const nameOf = (versionId: string): string | undefined => {
    const id = structureOf(versionId, step);
    return meshes.find((mesh) => mesh.id === id)?.name;
  };
  const names = [...new Set(m.mesh_version_ids.map(nameOf).filter((name) => name !== undefined))];
  const since = changedSince(m, step);
  if (!since) return { names, doubt: null };
  const name = since.versionId && nameOf(since.versionId);
  const which = name ? ` (${name})` : '';
  const what = since.of === 'path' ? 'the path' : since.of === 'cover' ? `a structure that can be in the way${which}` : m.mesh_version_ids.length > 1 ? `a structure${which}` : 'the structure';
  return { names, doubt: since.how === 'moved?' ? `May be out of date: ${what} ${WORDS[since.how]}.` : `Out of date: ${what} ${WORDS[since.how]} since.` };
}
