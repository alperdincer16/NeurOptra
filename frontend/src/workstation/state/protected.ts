// Stand-in. The state/protected.ts of the worker who changes the tools replaces this file.
/** Why the reconstruction of a structure cannot be corrected here. Simulated steps can change it all the same, unless it is locked. */
import type { Mesh } from '@/lib/api/types';
import { isReserved, OWNER_ONLY } from './case';
import { stageObjectOf } from './plan';

export function whyNotCorrect(mesh: Mesh): string | null {
  if (stageObjectOf(mesh.id)?.locked) return 'This structure is locked in this step. Unlock it to change it.';
  return isReserved(mesh) ? OWNER_ONLY : null;
}
