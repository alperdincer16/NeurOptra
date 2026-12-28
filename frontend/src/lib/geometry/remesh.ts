/** Rebuilding a surface with evenly sized, well shaped triangles. */
import { TriangleTree } from './bvh';
import { DistanceBound } from './change';
import { DisjointSets, nextCorner, NONE } from './connectivity';
import { GeometryError } from './contract';
import { CrossingGuard } from './crossings';
import { cutToManifold } from './cutting';
import { HalfedgeMesh } from './halfedge';
import { surfaceArea } from './measure';
import { triangleCount, type MeshData } from './mesh';
import { Remesher } from './remesher';
import { restoreMissed } from './restore';
import { joinSeams } from './seams';
import { joinCuts } from './simplify';
import { assertMesh, assertPositive, assertSelection, faceFlags, formatCount } from './validate';

export interface RemeshOptions {
  edgeLengthMm: number;
  iterations?: number;
  faces?: Uint32Array;
}

const DEFAULT_ITERATIONS = 6;
const MAX_ITERATIONS = 50;
/** How often the surface is built again to restore details that got lost, and in all to get rid of crossings */
const MAX_REPEATS = 4;
const MAX_ROUNDS = 9;
/** Beyond this, remeshing in a browser tab takes minutes */
const MAX_RESULT = 3_000_000;
/** Edges bent more sharply than this are creases, if they form a line at least a few edges long */
const CREASE_DEGREES = 50;

/**
 * Remeshes to the given edge length. All vertices of the result lie on the original surface, and
 * rims and sharp creases (such as the edges of a cut) keep their course. With `faces`, only
 * those triangles are replaced and their border stays joined to its surroundings. Triangles in
 * walls so thin that the new ones would cross stay as they are.
 *
 * `errorMm` is an upper bound for the distance between any point of the old or the new surface
 * and the other one; it grows where the triangles are large compared with the details.
 */
export function remeshSurface(input: MeshData, { edgeLengthMm, iterations = DEFAULT_ITERATIONS, faces }: RemeshOptions): { mesh: MeshData; errorMm: number } {
  assertMesh(input);
  assertPositive(edgeLengthMm, 'The edge length');
  if (faces) assertSelection(faces);
  if (triangleCount(input) === 0) return { mesh: input, errorMm: 0 };
  const mesh = joinSeams(input);
  const flags = faces ? faceFlags(mesh, faces) : null;
  checkSize(mesh, flags, edgeLengthMm);

  const form = cutToManifold(mesh.positions, mesh.indices);
  // cutToManifold drops triangles that use a vertex twice; the flags must follow
  const region = flags ? withoutCollapsedFlags(mesh.indices, flags) : new Uint8Array(triangleCount(form)).fill(1);
  const locked = form.onCut.slice();
  const { crease, lines } = findCreases(form.positions, form.indices, form.twins, edgeLengthMm);
  const original = new TriangleTree({ positions: form.positions, indices: form.indices });
  const guard = new CrossingGuard(original);
  for (let round = 1; ; round++) {
    for (let c = 0; c < form.indices.length; c++) if (!region[(c / 3) | 0]) locked[form.indices[c]] = 1;
    const surface = new HalfedgeMesh(form.positions, form.indices, form.twins);
    const remesher = new Remesher(surface, {
      size: edgeLengthMm,
      locked,
      region: region.includes(0) ? region : undefined,
      crease,
      surface: original,
      lines: lines.length > 0 ? new TriangleTree({ positions: form.positions, indices: lines }) : undefined,
    });
    if (form.onCut.includes(1)) remesher.pinned = form.onCut;
    remesher.run(Math.max(1, Math.min(MAX_ITERATIONS, Math.round(iterations))));
    const isComplete = round > MAX_REPEATS || restoreMissed(remesher, { positions: form.positions, locked, lines }, edgeLengthMm, round < MAX_REPEATS);
    const result = joinCuts(surface, form.source, form.onCut);
    const tree = new TriangleTree(result);
    // This comes last because putting a vertex back can make walls cross
    let kept = 0;
    if (round < MAX_ROUNDS) guard.visitOriginals(tree, edgeLengthMm / 2, (triangle) => {
      kept += region[triangle];
      region[triangle] = 0;
    });
    if (isComplete && kept === 0) return { mesh: result, errorMm: Math.max(new DistanceBound(result, tree).of(mesh), new DistanceBound(mesh).of(result)) };
  }
}

function checkSize(mesh: MeshData, flags: Uint8Array | null, edgeLength: number): void {
  let area = 0;
  if (flags) {
    const count = flags.reduce((sum, flag) => sum + flag, 0);
    const indices = new Uint32Array(3 * count);
    for (let t = 0, out = 0; t < flags.length; t++) if (flags[t]) for (let k = 0; k < 3; k++) indices[out++] = mesh.indices[3 * t + k];
    area = surfaceArea({ positions: mesh.positions, indices });
  } else {
    area = surfaceArea(mesh);
  }
  const expected = area / ((Math.sqrt(3) / 4) * edgeLength * edgeLength);
  if (expected <= MAX_RESULT) return;
  const smallest = Math.sqrt(area / ((Math.sqrt(3) / 4) * MAX_RESULT));
  throw new GeometryError(
    'too_large',
    `An edge length of ${edgeLength} mm would create about ${formatCount(expected)} triangles. Choose at least ${(Math.ceil(smallest * 100) / 100).toFixed(2)} mm or select a smaller area.`,
  );
}

function withoutCollapsedFlags(indices: Uint32Array, flags: Uint8Array): Uint8Array {
  const kept: number[] = [];
  for (let c = 0; c < indices.length; c += 3) {
    if (indices[c] !== indices[c + 1] && indices[c + 1] !== indices[c + 2] && indices[c + 2] !== indices[c]) kept.push(flags[c / 3]);
  }
  return Uint8Array.from(kept);
}

/**
 * Marks sharp edges. Single sharp edges are common on rough surfaces and mean nothing, so only
 * connected lines that are longer than a few of the new edges count. Also returns all lines that
 * vertices may slide along, rims included, as triangles (a, b, b).
 */
function findCreases(positions: Float32Array, indices: Uint32Array, twins: Uint32Array, edgeLength: number): { crease: Uint8Array; lines: Uint32Array } {
  const crease = new Uint8Array(indices.length);
  const normals = new Float64Array(indices.length);
  for (let c = 0; c < indices.length; c += 3) {
    const [a, b, d] = [3 * indices[c], 3 * indices[c + 1], 3 * indices[c + 2]];
    const [ux, uy, uz] = [positions[b] - positions[a], positions[b + 1] - positions[a + 1], positions[b + 2] - positions[a + 2]];
    const [vx, vy, vz] = [positions[d] - positions[a], positions[d + 1] - positions[a + 1], positions[d + 2] - positions[a + 2]];
    const [x, y, z] = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    const length = Math.sqrt(x * x + y * y + z * z) || 1;
    normals[c] = x / length;
    normals[c + 1] = y / length;
    normals[c + 2] = z / length;
  }
  const flattest = Math.cos((CREASE_DEGREES * Math.PI) / 180);
  const sets = new DisjointSets(positions.length / 3);
  const lengthOf = (c: number): number => {
    const [a, b] = [3 * indices[c], 3 * indices[nextCorner(c)]];
    return Math.hypot(positions[a] - positions[b], positions[a + 1] - positions[b + 1], positions[a + 2] - positions[b + 2]);
  };
  const sharp: number[] = [];
  for (let c = 0; c < indices.length; c++) {
    const twin = twins[c];
    if (twin === NONE || twin < c) continue;
    const [s, t] = [c - (c % 3), twin - (twin % 3)];
    if (normals[s] * normals[t] + normals[s + 1] * normals[t + 1] + normals[s + 2] * normals[t + 2] > flattest) continue;
    sharp.push(c);
    sets.union(indices[c], indices[nextCorner(c)]);
  }
  const total = new Map<number, number>();
  for (const c of sharp) {
    const root = sets.find(indices[c]);
    total.set(root, (total.get(root) ?? 0) + lengthOf(c));
  }
  const lines: number[] = [];
  for (const c of sharp) {
    if (total.get(sets.find(indices[c]))! < 6 * edgeLength) continue;
    crease[c] = 1;
    crease[twins[c]] = 1;
    lines.push(indices[c], indices[nextCorner(c)], indices[nextCorner(c)]);
  }
  for (let c = 0; c < indices.length; c++) if (twins[c] === NONE) lines.push(indices[c], indices[nextCorner(c)], indices[nextCorner(c)]);
  return { crease, lines: Uint32Array.from(lines) };
}
