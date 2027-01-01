/** Turning broken surfaces into clean ones without changing their shape. */
import { checkSolidity, closedForm, isClosed } from './audit';
import { buildEdgeTable, isCollapsed, NONE, nextCorner, previousCorner, type EdgeTable } from './connectivity';
import { GeometryError, type RepairOptions, type RepairReport } from './contract';
import { separateFans } from './cutting';
import { removeDegenerates } from './degenerate';
import { findDuplicates, findRepeatedParts } from './duplicates';
import { closeLoops, findHoles } from './fill';
import { resolveSeams, type Seams } from './junctions';
import { enclosedSpace, enclosedVolume } from './measure';
import { vertexCount, type MeshData } from './mesh';
import { findInsideOut, largestVolume, measureParts } from './outward';
import { areToldApart } from './overlap';
import { compactMesh, subsetMesh, turnTriangles } from './parts';
import { joinOpenVertices } from './seams';
import { topologyOf } from './topology';
import { assertMesh } from './validate';

/**
 * Repairs in this order: open edges are joined where their points coincide, repeated triangles
 * and parts removed, triangles turned the same way and outwards, surfaces separated where more
 * than two triangles meet, triangles without area removed, small parts dropped, holes closed.
 * In a closed surface, parts that are inside out are turned before anything is compared, since
 * only then the walls of solids that touch fit together.
 *
 * Points move by no more than the weld tolerance. The report compares the result with the input
 * and not with steps in between, so repairing a repaired surface again reports nothing.
 *
 * A closed surface stays closed and encloses what it did. Should these steps change that, only its
 * parts that are inside out are turned, and the report says so. One with parts that nothing tells
 * apart is returned as it was: they would become one that runs into itself.
 */
export function repairMesh(mesh: MeshData, options: RepairOptions = {}): { mesh: MeshData; report: RepairReport } {
  assertMesh(mesh);
  const closed = closedForm(mesh);
  if (closed && !areToldApart(closed, measureParts(closed))) return { mesh, report: { ...UNCHANGED, notToldApart: true } };
  const walls = { keepAlone: false, alone: 0 };
  const repaired = runRepair(mesh, options, walls);
  if (!closed && options.removeLoosePieces) repaired.mesh = dropLoosePieces(repaired.mesh, repaired.report);
  if (isSound(closed, repaired, options)) return repaired;
  // One side of a wall without thickness that stands alone is an open piece, which no patch can close.
  if (walls.alone > 0) {
    const withWalls = runRepair(mesh, options, { keepAlone: true, alone: 0 });
    if (isSound(closed, withWalls, options)) return withWalls;
  }
  if (!closed) return repaired;
  const insideOut = options.fixOrientation === false ? null : findInsideOut(closed);
  const upright = insideOut ? { positions: mesh.positions, indices: turnTriangles(mesh.indices, insideOut) } : mesh;
  if (!isSolid(upright)) return repaired;
  return { mesh: upright, report: { ...UNCHANGED, flippedTriangles: insideOut?.reduce((sum, turned) => sum + turned, 0) ?? 0, leftAsItWas: true } };
}

/**
 * Whether the repaired surface is a solid that encloses what the closed one did, except for small
 * parts that were to go. Only triangles that were taken away can change that.
 */
function isSound(closed: MeshData | null, { mesh, report }: { mesh: MeshData; report: RepairReport }, { removeComponentsBelowMm3: smallest = 0 }: RepairOptions): boolean {
  if (!isSolid(mesh)) return false;
  if (!closed || report.removedDuplicateTriangles === 0) return true;
  const insideOut = findInsideOut(closed);
  const before = enclosedSpace(insideOut ? { positions: closed.positions, indices: turnTriangles(closed.indices, insideOut) } : closed);
  const change = Math.abs(enclosedVolume(mesh)! - before.volumeMm3!);
  // What parts share is an estimate, less than 1 % off
  return change <= report.removedComponents * smallest + before.volumeMm3! / 1000 + (before.sharedMm3 + before.sharedCavityMm3) / 50;
}

/** An open surface needs no account of its openings here */
const isSolid = (mesh: MeshData): boolean => closedForm(mesh) !== null && checkSolidity(mesh).solid;

const UNCHANGED: RepairReport = {
  weldedVertices: 0, removedDegenerate: 0, removedDuplicateTriangles: 0, flippedTriangles: 0,
  resolvedNonManifoldEdges: 0, resolvedNonManifoldVertices: 0, filledHoles: 0, removedComponents: 0,
};

/** Walls without thickness that stand alone: whether both of their sides stay, and how many triangles they have */
interface Walls { keepAlone: boolean; alone: number }

function runRepair(mesh: MeshData, options: RepairOptions, walls: Walls): { mesh: MeshData; report: RepairReport } {
  const tolerance = limitOf(options.weldToleranceMm ?? 1e-4, 'The weld tolerance');
  const perimeter = limitOf(options.fillHolesUpToPerimeterMm ?? 0, 'The perimeter of holes to fill');
  const smallest = limitOf(options.removeComponentsBelowMm3 ?? 0, 'The size of parts to remove');
  const { removeDegenerate = true, fixOrientation = true, splitNonManifold = true } = options;
  const report: RepairReport = { ...UNCHANGED };

  let result = repairConnections(mesh, tolerance, fixOrientation, splitNonManifold, walls, report);
  if (removeDegenerate) {
    const cleaned = removeDegenerates(result, tolerance);
    result = cleaned.mesh;
    report.removedDegenerate += cleaned.removed;
    report.weldedVertices += cleaned.merged;
  }
  if (smallest > 0) result = dropSmallParts(result, smallest, report);
  if (perimeter > 0) {
    const topology = topologyOf(result);
    const closed = closeLoops(topology, findHoles(topology, perimeter));
    result = closed.mesh;
    report.filledHoles = closed.filled;
    // patches of tiny holes can consist of flat triangles
    if (closed.filled > 0 && removeDegenerate) result = removeDegenerates(result, tolerance).mesh;
    if (closed.filled > 0 && smallest > 0) result = dropSmallParts(result, smallest, report);
  }
  return { mesh: result, report };
}

function limitOf(value: number, name: string): number {
  if (value >= 0 && Number.isFinite(value)) return value;
  throw new GeometryError('invalid_input', `${name} must not be negative.`);
}

/** Separating surfaces can leave open edges that fit together, hence the rounds */
const MAX_ROUNDS = 6;

function repairConnections(mesh: MeshData, tolerance: number, fixOrientation: boolean, splitNonManifold: boolean, walls: Walls, report: RepairReport): MeshData {
  let state: Triangles = {
    positions: mesh.positions,
    indices: mesh.indices,
    original: mesh.indices,
    flip: new Uint8Array(mesh.indices.length / 3),
  };
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const before = state;
    const joined = joinOpenVertices(before, tolerance);
    state = { ...before, indices: joined };
    state = keepTriangles(state, (t) => !isCollapsed(joined, 3 * t));
    report.removedDegenerate += (joined.length - state.indices.length) / 3;
    const isWhole = isClosed(state);
    if (round === 0 && fixOrientation && isWhole) state = turnOutwards(state);
    const duplicates = findDuplicates(state.indices, vertexCount(state), walls.keepAlone, isWhole ? measureParts(state) : null);
    walls.alone += duplicates.alone;
    if (duplicates.count > 0) {
      report.removedDuplicateTriangles += duplicates.count;
      state = keepTriangles(state, (t) => !duplicates.remove[t]);
    }
    if (!fixOrientation && !splitNonManifold) break;
    const table = buildEdgeTable(state.indices, vertexCount(state));
    const seams = resolveSeams(state.positions, state.indices, table, fixOrientation);
    if (splitNonManifold) {
      if (round === 0) report.resolvedNonManifoldEdges = countCrowdedEdges(state, table);
      state = separate(state, seams);
    } else {
      state = turnOver(state, seams.flip);
    }
    const isSettled = !table.edgeUse.some((use) => use > 2) && duplicates.count === 0;
    if (isSettled || !splitNonManifold || isSame(before, state)) break;
  }

  const repeated = findRepeatedParts(state);
  if (repeated) {
    const triangles = state.flip.length;
    state = keepTriangles(state, (t) => !repeated[t]);
    report.removedDuplicateTriangles += triangles - state.flip.length;
  }

  const net = compareVertices(state.original, state.indices, vertexCount(mesh));
  report.weldedVertices = net.merged;
  report.resolvedNonManifoldVertices = net.separated;
  state = { ...state, ...compactMesh(state.positions, state.indices) };
  if (fixOrientation) state = turnOutwards(state);
  report.flippedTriangles = state.flip.reduce((sum, turned) => sum + turned, 0);
  return { positions: state.positions, indices: state.indices };
}

/** The surface between the steps of a repair */
interface Triangles extends MeshData {
  /** Vertex of the input at each corner, NONE at points added since */
  original: Uint32Array;
  /** 1 for triangles that face the other way than in the input */
  flip: Uint8Array;
}

function keepTriangles(state: Triangles, keep: (triangle: number) => boolean): Triangles {
  const triangles = state.flip.length;
  const kept = new Uint32Array(triangles);
  let count = 0;
  for (let t = 0; t < triangles; t++) if (keep(t)) kept[count++] = t;
  if (count === triangles) return state;
  const indices = new Uint32Array(3 * count);
  const original = new Uint32Array(3 * count);
  const flip = new Uint8Array(count);
  for (let i = 0; i < count; i++) {
    flip[i] = state.flip[kept[i]];
    for (let k = 0; k < 3; k++) {
      indices[3 * i + k] = state.indices[3 * kept[i] + k];
      original[3 * i + k] = state.original[3 * kept[i] + k];
    }
  }
  return { positions: state.positions, indices, original, flip };
}

function turnOver(state: Triangles, flags: Uint8Array): Triangles {
  if (!flags.includes(1)) return state;
  const { positions, indices, original, flip } = state;
  return { positions, indices: turnTriangles(indices, flags), original: turnTriangles(original, flags), flip: flip.map((turned, t) => turned ^ flags[t]) };
}

const turnOutwards = (state: Triangles): Triangles => {
  const insideOut = findInsideOut(state);
  return insideOut ? turnOver(state, insideOut) : state;
};

/** Whether both stages have the same triangles and join them in the same places */
function isSame(before: Triangles, after: Triangles): boolean {
  if (before.indices.length !== after.indices.length || before.flip.some((turned, t) => turned !== after.flip[t])) return false;
  const { merged, separated } = compareVertices(before.indices, after.indices, vertexCount(before));
  return merged === 0 && separated === 0;
}

/**
 * Gives surfaces that are not connected through `partner` vertices of their own, and turns
 * triangles over. Where the same two vertices are still joined by several edges, as in a surface
 * that passes them twice, the further edges get a point in their middle.
 */
function separate(state: Triangles, { partner, flip }: Seams): Triangles {
  const vertices = vertexCount(state);
  const { indices, source } = separateFans(state.indices, partner, vertices);
  const points: number[] = [];
  for (let v = vertices; v < source.length; v++) for (let k = 0; k < 3; k++) points.push(state.positions[3 * source[v] + k]);
  const { edgeUse, cornerEdges } = buildEdgeTable(indices, source.length);
  const added: number[] = [];
  const addedOriginal: number[] = [];
  /** The triangle that each added one was cut from */
  const parent: number[] = [];
  const original = state.original.slice();
  if (edgeUse.some((use) => use > 2)) {
    const first = new Uint32Array(edgeUse.length).fill(NONE);
    const isDivided = new Uint8Array(state.flip.length);
    for (let c = 0; c < partner.length; c++) {
      const edge = cornerEdges[c];
      const d = partner[c];
      if (edgeUse[edge] <= 2 || (d !== NONE && d < c)) continue;
      if (first[edge] === NONE) {
        first[edge] = c;
        continue;
      }
      const sides = d === NONE ? [c] : [c, d];
      if (sides.some((side) => isDivided[Math.floor(side / 3)])) continue; // left for the next round
      const middle = vertices + points.length / 3;
      const [a, b] = [indices[c], indices[nextCorner(c)]].map((v) => 3 * source[v]);
      for (let k = 0; k < 3; k++) points.push((state.positions[a + k] + state.positions[b + k]) / 2);
      for (const side of sides) {
        const t = Math.floor(side / 3);
        isDivided[t] = 1;
        const [next, previous] = [nextCorner(side), previousCorner(side)];
        added.push(middle, indices[next], indices[previous]);
        addedOriginal.push(NONE, original[next], original[previous]);
        parent.push(t);
        indices[next] = middle;
        original[next] = NONE;
      }
    }
  }
  if (points.length === 0) return turnOver({ ...state, indices }, flip);
  const positions = new Float32Array(state.positions.length + points.length);
  positions.set(state.positions);
  positions.set(points, state.positions.length);
  const withParts = (flags: Uint8Array): Uint8Array => {
    const all = new Uint8Array(flags.length + parent.length);
    all.set(flags);
    all.set(parent.map((t) => flags[t]), flags.length);
    return all;
  };
  const divided = { positions, indices: joinArrays(indices, added), original: joinArrays(original, addedOriginal), flip: withParts(state.flip) };
  return turnOver(divided, withParts(flip));
}

function joinArrays(a: Uint32Array, b: number[]): Uint32Array {
  const joined = new Uint32Array(a.length + b.length);
  joined.set(a);
  joined.set(b, a.length);
  return joined;
}

/** Edges with more than two triangles, except where the original vertices kept the surfaces apart: pairs of triangles and at most one rim */
function countCrowdedEdges({ indices, original }: Triangles, { cornerEdges, edgeUse }: EdgeTable): number {
  const uses = new Map<number, Map<number, number>>();
  const span = 2 ** 26;
  for (let c = 0; c < indices.length; c++) {
    const edge = cornerEdges[c];
    if (edgeUse[edge] <= 2) continue;
    let pairs = uses.get(edge);
    if (!pairs) uses.set(edge, (pairs = new Map()));
    const [a, b] = [original[c], original[nextCorner(c)]];
    const key = Math.min(a, b) * span + Math.max(a, b);
    pairs.set(key, (pairs.get(key) ?? 0) + 1);
  }
  let count = 0;
  for (const pairs of uses.values()) {
    const numbers = [...pairs.values()];
    if (numbers.some((triangles) => triangles > 2) || numbers.filter((triangles) => triangles === 1).length > 1) count++;
  }
  return count;
}

/** How many vertices were merged into others, and how many were divided, between two index buffers of the same triangles */
function compareVertices(before: Uint32Array, after: Uint32Array, vertices: number): { merged: number; separated: number } {
  const firstAfter = new Uint32Array(vertices).fill(NONE);
  const seenAfter = new Set<number>();
  const extra = new Map<number, Set<number>>();
  let pairs = 0;
  for (let c = 0; c < before.length; c++) {
    const v = before[c];
    if (v === NONE || firstAfter[v] === after[c]) continue;
    if (firstAfter[v] === NONE) {
      firstAfter[v] = after[c];
      pairs++;
      seenAfter.add(after[c]);
      continue;
    }
    let others = extra.get(v);
    if (!others) extra.set(v, (others = new Set()));
    if (others.has(after[c])) continue;
    others.add(after[c]);
    seenAfter.add(after[c]);
    pairs++;
  }
  return { merged: pairs - seenAfter.size, separated: extra.size };
}

/** The largest share of the area of a closed surface that a piece beside it can have to be a loose one */
const LOOSE = 0.01;

/** Removes open pieces that enclose nothing beside a closed surface, which has no volume because of them. Larger ones can be there on purpose. */
function dropLoosePieces(mesh: MeshData, report: RepairReport): MeshData {
  const { count, ofTriangle, closed, volume, area } = measureParts(mesh);
  const whole = area.reduce((sum, size, part) => (closed[part] && Math.abs(volume[part]) > largestVolume(size) / 1000 ? sum + size : sum), 0);
  const isLoose = Uint8Array.from({ length: count }, (_, part) => (!closed[part] && area[part] < LOOSE * whole && Math.abs(volume[part]) < largestVolume(area[part]) / 10 ? 1 : 0));
  const loose = isLoose.reduce((sum, flag) => sum + flag, 0);
  if (loose === 0) return mesh;
  report.removedLoosePieces = { count: loose, areaMm2: area.reduce((sum, size, part) => sum + isLoose[part] * size, 0) };
  return subsetMesh(mesh, Uint8Array.from(ofTriangle, (part) => isLoose[part]), 0);
}

/** Removes parts below a volume; open ones are judged by the largest volume their area could enclose */
function dropSmallParts(mesh: MeshData, smallest: number, report: RepairReport): MeshData {
  const { count, ofTriangle, closed, volume, area } = measureParts(mesh);
  const isSmall = new Uint8Array(count);
  let small = 0;
  for (let part = 0; part < count; part++) {
    if ((closed[part] ? Math.abs(volume[part]) : largestVolume(area[part])) >= smallest) continue;
    isSmall[part] = 1;
    small++;
  }
  if (small === 0) return mesh;
  if (small === count) {
    throw new GeometryError('empty_result', `Every part of this surface is smaller than ${smallest} mm³. Choose a smaller limit.`);
  }
  report.removedComponents += small;
  return subsetMesh(mesh, Uint8Array.from(ofTriangle, (part) => isSmall[part]), 0);
}
