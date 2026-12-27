/**
 * Surgical geometry that runs next to the geometry engine, in the same worker.
 * `geometry.worker.ts` exposes these functions beside GeometryApi.
 */
import { prepareMesh as prepare, type PreparedMesh } from '@/workstation/engine/mesh-prep';
import type { MeshData } from '@/lib/geometry/mesh';

export const surgeryOps = {
  async prepareMesh(mesh: MeshData): Promise<PreparedMesh> {
    return prepare(mesh);
  },
};
export type SurgeryApi = typeof surgeryOps;
