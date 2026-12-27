/** Area and volume of triangle meshes. */
import { closedForm, signedVolume } from './audit';
import type { MeshData } from './mesh';

export function surfaceArea(mesh: MeshData): number {
  const { positions, indices } = mesh;
  let doubled = 0;
  for (let c = 0; c < indices.length; c += 3) {
    const a = 3 * indices[c];
    const b = 3 * indices[c + 1];
    const d = 3 * indices[c + 2];
    const ux = positions[b] - positions[a];
    const uy = positions[b + 1] - positions[a + 1];
    const uz = positions[b + 2] - positions[a + 2];
    const vx = positions[d] - positions[a];
    const vy = positions[d + 1] - positions[a + 1];
    const vz = positions[d + 2] - positions[a + 2];
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    doubled += Math.sqrt(nx * nx + ny * ny + nz * nz);
  }
  return doubled / 2;
}

/** Volume enclosed by a closed surface, cavities subtracted; null when the surface is open, 0 when it is empty */
export function enclosedVolume(mesh: MeshData): number | null {
  if (mesh.indices.length === 0) return 0;
  const closed = closedForm(mesh);
  return closed ? Math.abs(signedVolume(closed)) : null;
}

export function measureMesh(mesh: MeshData): { areaMm2: number; volumeMm3: number | null } {
  return { areaMm2: surfaceArea(mesh), volumeMm3: enclosedVolume(mesh) };
}
