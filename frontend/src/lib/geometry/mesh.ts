/** Indexed triangle mesh in case-world millimetres; the common currency of all geometry code. */
export type Vec3 = [number, number, number];

export interface MeshData {
  /** xyz per vertex */
  readonly positions: Float32Array;
  /** Three vertex indices per triangle, counter-clockwise seen from outside */
  readonly indices: Uint32Array;
}

export const vertexCount = (mesh: MeshData): number => mesh.positions.length / 3;
export const triangleCount = (mesh: MeshData): number => mesh.indices.length / 3;

export function emptyMesh(): MeshData {
  return { positions: new Float32Array(0), indices: new Uint32Array(0) };
}

export interface Bounds { min: Vec3; max: Vec3 }

export function boundsOf(mesh: MeshData | { readonly positions: Float64Array }): Bounds {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  const p = mesh.positions;
  for (let i = 0; i < p.length; i += 3) {
    for (let c = 0; c < 3; c++) {
      const v = p[i + c];
      if (v < min[c]) min[c] = v;
      if (v > max[c]) max[c] = v;
    }
  }
  return { min, max };
}

/** Applies a column-major 4x4 matrix. Mirroring matrices reverse the winding so that normals stay outward. */
export function transformMesh(mesh: MeshData, m: ArrayLike<number>): MeshData {
  const source = mesh.positions;
  const positions = new Float32Array(source.length);
  for (let i = 0; i < source.length; i += 3) {
    const x = source[i];
    const y = source[i + 1];
    const z = source[i + 2];
    positions[i] = m[0] * x + m[4] * y + m[8] * z + m[12];
    positions[i + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
    positions[i + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
  }
  const determinant =
    m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);
  const indices = new Uint32Array(mesh.indices);
  if (determinant < 0) {
    for (let t = 0; t < indices.length; t += 3) {
      const swap = indices[t + 1];
      indices[t + 1] = indices[t + 2];
      indices[t + 2] = swap;
    }
  }
  return { positions, indices };
}
