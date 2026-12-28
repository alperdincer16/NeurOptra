/** Exact surfaces for the analyses of a step. */
import type { StageObject } from '@/lib/api/types';
import { transformMesh, type MeshData } from '@/lib/geometry/mesh';
import { isIdentity } from '@/lib/vec';
import { session } from '../session';

/**
 * Exact geometry of an object where the step shows it, loaded when it is not in memory: a
 * structure that is hidden, or one of a step that was not shown since the page was loaded.
 */
export async function placedMesh(object: Pick<StageObject, 'version_id' | 'transform'>): Promise<MeshData> {
  const { meshes } = session();
  const data = meshes.exact(object.version_id) ?? (await meshes.load({ id: object.version_id, triangle_count: 0 }, 2));
  return isIdentity(object.transform) ? data : transformMesh(data, object.transform);
}

/** What to tell the user when something could not be compared. */
export const reasonOf = (error: unknown, fallback: string): string => (error instanceof Error && error.message ? error.message : fallback);
