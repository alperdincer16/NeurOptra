/** How far one surface lies from another, vertex by vertex. */
import { NearestPoint, treeOf } from './bvh';
import type { Deviation } from './contract';
import type { MeshData } from './mesh';
import { SurfaceSides } from './sides';
import { doubleArea } from './triangles';
import { assertMesh, assertNotEmpty } from './validate';

/**
 * Distance from every vertex of `mesh` to the reference surface, positive on the side its
 * normals point to. The mean and the 95th percentile weight each vertex by the surface area
 * around it, so that they do not depend on where the mesh is finer.
 */
export function surfaceDeviation(mesh: MeshData, reference: MeshData): Deviation {
  assertMesh(mesh);
  assertMesh(reference, 'The reference');
  assertNotEmpty(mesh, 'This surface');
  assertNotEmpty(reference, 'The reference');
  const tree = treeOf(reference);
  const sides = new SurfaceSides(tree);
  const { positions, indices } = mesh;
  const vertices = positions.length / 3;
  const perVertex = new Float32Array(vertices);
  const nearest = new NearestPoint();
  let hint = -1;
  for (let v = 0; v < vertices; v++) {
    const x = positions[3 * v];
    const y = positions[3 * v + 1];
    const z = positions[3 * v + 2];
    tree.nearest(x, y, z, nearest, Infinity, hint);
    hint = nearest.triangle;
    const distance = Math.sqrt(nearest.squaredDistance);
    perVertex[v] = distance > 0 && sides.isBehind(nearest, x, y, z) ? -distance : distance;
  }

  const weight = new Float64Array(vertices);
  let total = 0;
  for (let c = 0; c < indices.length; c += 3) {
    const area = doubleArea(positions, 3 * indices[c], positions, 3 * indices[c + 1], positions, 3 * indices[c + 2]);
    for (let k = c; k < c + 3; k++) weight[indices[k]] += area;
    total += 3 * area;
  }
  if (!(total > 0)) {
    for (let c = 0; c < indices.length; c++) weight[indices[c]] = 1; // nothing but flat triangles
    total = weight.reduce((sum, value) => sum + value, 0);
  }
  const used = new Uint32Array(vertices);
  let count = 0;
  let mean = 0;
  for (let v = 0; v < vertices; v++) {
    if (weight[v] === 0) continue;
    used[count++] = v;
    mean += (Math.abs(perVertex[v]) * weight[v]) / total;
  }
  const byDistance = used.subarray(0, count).sort((a, b) => Math.abs(perVertex[a]) - Math.abs(perVertex[b]));
  let below = 0;
  let at = 0;
  while (at < count - 1 && below + weight[byDistance[at]] < 0.95 * total) below += weight[byDistance[at++]];
  return {
    maxMm: Math.abs(perVertex[byDistance[count - 1]]),
    meanMm: mean,
    p95Mm: Math.abs(perVertex[byDistance[at]]),
    perVertex,
  };
}
