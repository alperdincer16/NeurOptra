/** Taking a surface apart: selected faces, connected pieces. */
import { componentVolumes, isClosed } from './audit';
import { TriangleTree } from './bvh';
import { buildEdgeTable, DisjointSets, NONE } from './connectivity';
import { GeometryError } from './contract';
import { windingNumber } from './intersections';
import { surfaceArea } from './measure';
import { vertexCount, type MeshData } from './mesh';
import { mergeMeshes, subsetMesh } from './parts';
import { assertMesh, assertSelection, faceFlags } from './validate';
import { mergeEqualVertices } from './weld';

export function deleteFaces(mesh: MeshData, faces: Uint32Array): MeshData {
  assertMesh(mesh);
  assertSelection(faces);
  const rest = subsetMesh(mesh, faceFlags(mesh, faces), 0);
  if (rest.indices.length === 0) {
    throw new GeometryError('empty_result', 'The whole surface is selected. Delete the object instead.');
  }
  return rest;
}

export function extractFaces(mesh: MeshData, faces: Uint32Array): { selected: MeshData; rest: MeshData } {
  assertMesh(mesh);
  assertSelection(faces);
  const flags = faceFlags(mesh, faces);
  const rest = subsetMesh(mesh, flags, 0);
  if (rest.indices.length === 0) {
    throw new GeometryError('empty_result', 'The whole surface is selected, so nothing would be left. Select a part of it.');
  }
  return { selected: subsetMesh(mesh, flags, 1), rest };
}

/**
 * Connected pieces, largest first: by volume when all are closed, otherwise by area. Pieces are
 * connected through shared vertices and, for surfaces whose neighbors repeat their vertices,
 * through coinciding rims. A cavity stays with the piece around it.
 */
export function separateParts(mesh: MeshData): MeshData[] {
  assertMesh(mesh);
  if (mesh.indices.length === 0) return [];
  const pieces = splitByLabel(mesh, connectedPieces(mesh)).map((piece) => {
    const closed = isClosed(piece);
    return { mesh: piece, closed, volume: closed ? componentVolumes(piece, new Uint32Array(piece.indices.length / 3), 1)[0] : 0 };
  });
  const cavities = pieces.filter((piece) => piece.volume < 0);
  const others = pieces.filter((piece) => piece.volume >= 0).sort((a, b) => a.volume - b.volume);
  const trees = new Map<MeshData, TriangleTree>();
  const enclosing = (cavity: MeshData): (typeof pieces)[number] | undefined =>
    // from the smallest up, so that a cavity goes to the innermost piece around it
    others.find((piece) => {
      if (!piece.closed || !boundsInclude(piece.mesh, cavity.positions)) return false;
      let tree = trees.get(piece.mesh);
      if (!tree) trees.set(piece.mesh, (tree = new TriangleTree(piece.mesh)));
      return windingNumber(tree, cavity.positions[0], cavity.positions[1], cavity.positions[2]) > 0;
    });
  const groups = new Map(others.map((piece) => [piece, { meshes: [piece.mesh], volume: piece.volume }]));
  const alone: { meshes: MeshData[]; volume: number }[] = [];
  for (const cavity of cavities) {
    const owner = enclosing(cavity.mesh);
    const group = owner && groups.get(owner);
    if (group) {
      group.meshes.push(cavity.mesh);
      group.volume += cavity.volume;
    } else {
      alone.push({ meshes: [cavity.mesh], volume: -cavity.volume });
    }
  }
  const allClosed = pieces.every((piece) => piece.closed);
  const sized = [...groups.values(), ...alone].map(({ meshes, volume }) => {
    const part = meshes.length === 1 ? meshes[0] : mergeMeshes(meshes);
    return { part, size: allClosed ? volume : surfaceArea(part) };
  });
  return sized.sort((a, b) => b.size - a.size).map(({ part }) => part);
}

/** Piece of each triangle, numbered from 0 */
function connectedPieces(mesh: MeshData): { ofTriangle: Uint32Array; count: number } {
  const { indices, positions } = mesh;
  const vertices = vertexCount(mesh);
  const sets = new DisjointSets(vertices);
  for (let c = 0; c < indices.length; c += 3) {
    sets.union(indices[c], indices[c + 1]);
    sets.union(indices[c], indices[c + 2]);
  }
  const { edges, edgeUse } = buildEdgeTable(indices, vertices);
  let remap: Uint32Array | null = null;
  let firstAt = new Uint32Array(0);
  for (let e = 0; e < edgeUse.length; e++) {
    if (edgeUse[e] !== 1) continue;
    if (!remap) {
      const merge = mergeEqualVertices(positions);
      remap = merge.remap;
      firstAt = new Uint32Array(merge.count).fill(NONE);
    }
    for (let k = 2 * e; k < 2 * e + 2; k++) {
      const place = remap[edges[k]];
      if (firstAt[place] === NONE) firstAt[place] = edges[k];
      else sets.union(firstAt[place], edges[k]);
    }
  }
  const label = new Uint32Array(vertices).fill(NONE);
  const ofTriangle = new Uint32Array(indices.length / 3);
  let count = 0;
  for (let t = 0; t < ofTriangle.length; t++) {
    const root = sets.find(indices[3 * t]);
    if (label[root] === NONE) label[root] = count++;
    ofTriangle[t] = label[root];
  }
  return { ofTriangle, count };
}

/** One compact mesh per label, in time linear in the size of the mesh whatever the number of labels */
export function splitByLabel(mesh: MeshData, { ofTriangle, count }: { ofTriangle: Uint32Array; count: number }): MeshData[] {
  const { indices, positions } = mesh;
  const start = new Uint32Array(count + 1);
  for (let t = 0; t < ofTriangle.length; t++) start[ofTriangle[t] + 1]++;
  for (let i = 0; i < count; i++) start[i + 1] += start[i];
  const cursor = start.slice(0, count);
  const order = new Uint32Array(ofTriangle.length);
  for (let t = 0; t < ofTriangle.length; t++) order[cursor[ofTriangle[t]]++] = t;
  const renumbered = new Uint32Array(positions.length / 3);
  const members = new Uint32Array(positions.length / 3);
  const stamp = new Uint32Array(positions.length / 3).fill(NONE);
  const parts: MeshData[] = [];
  for (let i = 0; i < count; i++) {
    const partIndices = new Uint32Array(3 * (start[i + 1] - start[i]));
    let used = 0;
    for (let k = start[i], out = 0; k < start[i + 1]; k++) {
      for (let c = 3 * order[k]; c < 3 * order[k] + 3; c++) {
        const v = indices[c];
        if (stamp[v] !== i) {
          stamp[v] = i;
          members[used] = v;
          renumbered[v] = used++;
        }
        partIndices[out++] = renumbered[v];
      }
    }
    const partPositions = new Float32Array(3 * used);
    for (let v = 0; v < used; v++) {
      const from = 3 * members[v];
      partPositions[3 * v] = positions[from];
      partPositions[3 * v + 1] = positions[from + 1];
      partPositions[3 * v + 2] = positions[from + 2];
    }
    parts.push({ positions: partPositions, indices: partIndices });
  }
  return parts;
}

function boundsInclude({ positions }: MeshData, point: Float32Array): boolean {
  for (let axis = 0; axis < 3; axis++) {
    let below = false;
    let above = false;
    for (let i = axis; i < positions.length && !(below && above); i += 3) {
      if (positions[i] <= point[axis]) below = true;
      if (positions[i] >= point[axis]) above = true;
    }
    if (!below || !above) return false;
  }
  return true;
}
