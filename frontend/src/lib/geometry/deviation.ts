/** How far two surfaces lie from each other. */
import { NearestPoint, treeOf, type TriangleTree } from './bvh';
import { DistanceBound, type VertexDistances } from './change';
import type { Deviation } from './contract';
import { triangleCount, type MeshData } from './mesh';
import { SurfaceSides } from './sides';
import { doubleArea } from './triangles';
import { assertMesh, assertNotEmpty } from './validate';

/** Points spread over each surface for the mean and the 95th percentile */
const FEWEST_POINTS = 20_000;
const MOST_POINTS = 100_000;

/**
 * Compares two surfaces in both directions, so that a part missing in either one counts.
 *
 * `maxMm` is an upper bound for the distance of every point of both surfaces, not only of those
 * measured. It starts from all vertices and exceeds a distance that really occurs by no more than
 * 2 % and 0.0001 mm. (Surfaces that nowhere resemble each other can exhaust the work allowed for
 * this; then it can be too large by the size of the triangles, but never too small.)
 *
 * `meanMm` and `p95Mm` describe the surfaces by area, both with the same weight. They rest on
 * points spread evenly over each of them, one to four triangles of the finer one but no more than
 * 100,000: one to every two square millimeters of a surface as large as a skull. Smaller details
 * can escape these two numbers, which they would hardly change, but not `maxMm`.
 *
 * `perVertex` runs from the vertices of `mesh` to the reference, positive on the side its normals
 * point to.
 */
export function surfaceDeviation(mesh: MeshData, reference: MeshData): Deviation {
  assertMesh(mesh);
  assertMesh(reference, 'The reference');
  assertNotEmpty(mesh, 'This surface');
  assertNotEmpty(reference, 'The reference');
  const [toMesh, toReference] = [treeOf(mesh), treeOf(reference)];

  const sides = new SurfaceSides(toReference);
  const perVertex = new Float32Array(mesh.positions.length / 3);
  const there = fromVertices(mesh, toReference, (v, distance, nearest, x, y, z) => {
    perVertex[v] = distance > 0 && sides.isBehind(nearest, x, y, z) ? -distance : distance;
  });
  const back = fromVertices(reference, toMesh);
  let maxMm = Math.max(there.largest, back.largest);
  maxMm = new DistanceBound(reference, toReference).ofMeasured(mesh, there, maxMm);
  maxMm = new DistanceBound(mesh, toMesh).ofMeasured(reference, back, maxMm);

  const points = Math.round(Math.min(MOST_POINTS, Math.max(FEWEST_POINTS, triangleCount(mesh) / 4, triangleCount(reference) / 4)));
  const distances = new Float64Array(2 * points);
  fromEvenPoints(mesh, toReference, distances.subarray(0, points));
  fromEvenPoints(reference, toMesh, distances.subarray(points));
  distances.sort();
  return {
    maxMm,
    meanMm: distances.reduce((sum, distance) => sum + distance, 0) / distances.length,
    p95Mm: distances[Math.ceil(0.95 * distances.length) - 1],
    perVertex,
  };
}

/** Distances of all vertices from a surface and the largest among those that belong to a triangle */
function fromVertices(
  { positions, indices }: MeshData,
  target: TriangleTree,
  visit?: (vertex: number, distance: number, nearest: NearestPoint, x: number, y: number, z: number) => void,
): VertexDistances & { largest: number } {
  const vertices = positions.length / 3;
  const distance = new Float64Array(vertices);
  const nearestTriangle = new Uint32Array(vertices);
  const nearest = new NearestPoint();
  for (let v = 0; v < vertices; v++) {
    const x = positions[3 * v];
    const y = positions[3 * v + 1];
    const z = positions[3 * v + 2];
    target.nearest(x, y, z, nearest, Infinity, nearest.triangle);
    distance[v] = Math.sqrt(nearest.squaredDistance);
    nearestTriangle[v] = nearest.triangle;
    visit?.(v, distance[v], nearest, x, y, z);
  }
  let largest = 0;
  for (let c = 0; c < indices.length; c++) if (distance[indices[c]] > largest) largest = distance[indices[c]];
  return { distance, nearest: nearestTriangle, largest };
}

/** Steps of a sequence of points that spread evenly over the unit square, however many there are (Roberts 2018) */
const STEP_U = 0.7548776662466927;
const STEP_V = 0.5698402909980532;

/** Fills `distances` with those of points that each stand for the same area of a surface */
function fromEvenPoints({ positions, indices }: MeshData, target: TriangleTree, distances: Float64Array): void {
  const areas = new Float64Array(indices.length / 3);
  let total = 0;
  for (let t = 0, c = 0; t < areas.length; t++, c += 3) {
    areas[t] = doubleArea(positions, 3 * indices[c], positions, 3 * indices[c + 1], positions, 3 * indices[c + 2]);
    total += areas[t];
  }
  // of nothing but flat triangles, each counts the same
  if (!(total > 0)) total = areas.fill(1).length;
  const nearest = new NearestPoint();
  let passed = 0;
  let point = 0;
  for (let t = 0; t < areas.length; t++) {
    passed += areas[t];
    const until = t === areas.length - 1 ? distances.length : Math.min(distances.length, Math.round((passed / total) * distances.length));
    const [a, b, c] = [3 * indices[3 * t], 3 * indices[3 * t + 1], 3 * indices[3 * t + 2]];
    for (; point < until; point++) {
      let u = (0.5 + point * STEP_U) % 1;
      let v = (0.5 + point * STEP_V) % 1;
      if (u + v > 1) {
        u = 1 - u;
        v = 1 - v;
      }
      const w = 1 - u - v;
      target.nearest(
        w * positions[a] + u * positions[b] + v * positions[c],
        w * positions[a + 1] + u * positions[b + 1] + v * positions[c + 1],
        w * positions[a + 2] + u * positions[b + 2] + v * positions[c + 2],
        nearest, Infinity, nearest.triangle,
      );
      distances[point] = Math.sqrt(nearest.squaredDistance);
    }
  }
}
