/** Vertex normals for shading and for tools that move vertices along the surface normal. */
import type { MeshData } from './mesh';

/**
 * Area-weighted unit vertex normals: the sum of the cross products of the triangles around the
 * vertex, the same definition as BufferGeometry.computeVertexNormals. Vertices without a
 * triangle of positive area get a zero normal.
 */
export function computeNormals(positions: Float32Array, indices: Uint32Array): Float32Array {
  const normals = new Float32Array(positions.length);
  for (let c = 0; c < indices.length; c += 3) {
    const a = 3 * indices[c];
    const b = 3 * indices[c + 1];
    const d = 3 * indices[c + 2];
    const ax = positions[a];
    const ay = positions[a + 1];
    const az = positions[a + 2];
    const ux = positions[b] - ax;
    const uy = positions[b + 1] - ay;
    const uz = positions[b + 2] - az;
    const vx = positions[d] - ax;
    const vy = positions[d + 1] - ay;
    const vz = positions[d + 2] - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    normals[a] += nx;
    normals[a + 1] += ny;
    normals[a + 2] += nz;
    normals[b] += nx;
    normals[b + 1] += ny;
    normals[b + 2] += nz;
    normals[d] += nx;
    normals[d + 1] += ny;
    normals[d + 2] += nz;
  }
  for (let i = 0; i < normals.length; i += 3) normalizeAt(normals, i);
  return normals;
}

/** Scales the vector at offset i to unit length; a zero vector stays zero */
export function normalizeAt(vectors: Float32Array | Float64Array, i: number): void {
  const x = vectors[i];
  const y = vectors[i + 1];
  const z = vectors[i + 2];
  const squared = x * x + y * y + z * z;
  if (squared > 0) {
    const scale = 1 / Math.sqrt(squared);
    vectors[i] = x * scale;
    vectors[i + 1] = y * scale;
    vectors[i + 2] = z * scale;
  }
}

const cache = new WeakMap<MeshData, Float32Array>();

/** Vertex normals of an immutable mesh, computed once. Do not modify the returned array. */
export function normalsOf(mesh: MeshData): Float32Array {
  let normals = cache.get(mesh);
  if (!normals) {
    normals = computeNormals(mesh.positions, mesh.indices);
    cache.set(mesh, normals);
  }
  return normals;
}
