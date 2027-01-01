/** Area and volume of triangle meshes. */
import { closedForm, signedVolume } from './audit';
import type { EnclosedSpace } from './contract';
import type { MeshData } from './mesh';
import { miscountedVolume } from './overlap';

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

/** The space inside a surface. An empty one encloses nothing. */
export function enclosedSpace(mesh: MeshData, closed = closedForm(mesh)): EnclosedSpace {
  if (!closed) return { volumeMm3: mesh.indices.length === 0 ? 0 : null, overlapMm3: 0, sharedMm3: 0, sharedCavityMm3: 0 };
  const { doubleMm3, missingMm3, insideOutMm3 } = miscountedVolume(closed);
  return { volumeMm3: Math.abs(signedVolume(closed)) - doubleMm3 + missingMm3, overlapMm3: 0 - insideOutMm3, sharedMm3: doubleMm3, sharedCavityMm3: missingMm3 };
}

export const enclosedVolume = (mesh: MeshData): number | null => enclosedSpace(mesh).volumeMm3;

export function measureMesh(mesh: MeshData): EnclosedSpace & { areaMm2: number; insideOut: boolean } {
  const space = enclosedSpace(mesh);
  return { areaMm2: surfaceArea(mesh), ...space, insideOut: space.overlapMm3 < 0 };
}
