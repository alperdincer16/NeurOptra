/** What a stored measurement was taken on, as far as the open step can still tell. */
import type { Mesh } from '@/lib/api/types';

export interface MeasuredOn {
  /** Structures that the measured shapes belong to. A shape that is neither shown nor the reconstruction of a structure has no name here. */
  names: string[];
  /** At least one of the measured shapes is not what the step shows now */
  changed: boolean;
}

/**
 * A measurement names the shape below each of its points. The number only fits what is on screen
 * while the step shows every one of these shapes; `shown` gives the version of a structure in the step.
 */
export function measuredOn(versionIds: string[], meshes: Mesh[], shown: (meshId: string) => string | undefined): MeasuredOn {
  const names: string[] = [];
  let changed = false;
  for (const id of versionIds) {
    const asMeasured = meshes.find((mesh) => shown(mesh.id) === id);
    // Also known when the step moved on: the reconstruction of a structure, now or at first.
    const mesh = asMeasured ?? meshes.find((other) => other.current_version.id === id || other.original_version.id === id);
    if (!asMeasured) changed = true;
    if (mesh && !names.includes(mesh.name)) names.push(mesh.name);
  }
  return { names, changed };
}
