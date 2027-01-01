/** Parts of one surface that share space. */
import { TriangleTree, visitOverlaps } from './bvh';
import { DisjointSets } from './connectivity';
import type { MeshData, Vec3 } from './mesh';
import type { PartSizes } from './outward';
import { mergeMeshes, splitByLabel, subsetMesh, turnTriangles } from './parts';
import { sideOfPlane, trianglesIntersect } from './predicates';
import { doubleArea, isDegenerate, resolutionOf } from './triangles';
import { Rows } from './winding';

/**
 * The surface of the space that solids and cavities leave together which meet each other. The
 * cavities face outwards here. `around` more solids than cavities go around all of them. Null
 * when they only touch, or lie in each other as they should: then they can stay as they are.
 */
export type SpaceOf = (solids: MeshData[], cavities: MeshData[], around: number) => MeshData | null;

/** A part with more neighbors than this is searched as a whole */
const MANY = 50;

/**
 * The same space, counted once: what is inside of more solids than cavities. Parts that cross
 * each other are put together by `spaceOf`. One that lies in the space of others has no surface of
 * that space and goes. All other parts stay triangle for triangle, and a surface whose parts share
 * nothing is returned as it is.
 *
 * A single part that runs into itself is not looked for. It stays as it is as well.
 */
export function withoutSharedSpace(surface: MeshData, parts: PartSizes, spaceOf: SpaceOf): MeshData {
  const { count, ofTriangle, volume, area } = parts;
  const resolution = resolutionOf(surface.positions);
  const bulky: number[] = []; // flat parts enclose nothing
  for (let part = 0; part < count; part++) if (Math.abs(volume[part]) > resolution * area[part]) bulky.push(part);
  if (bulky.length < 2) return surface;
  const boxes = boxesOf(surface, parts);
  const beside = neighbors(bulky, boxes);
  if (beside.size === 0) return surface;

  const meshes = splitByLabel(surface, parts);
  const rows = new Map<number, Rows>();
  const windingOf = (part: number, [x, y, z]: Vec3): number => {
    const b = 6 * part;
    if (x < boxes[b] || y < boxes[b + 1] || z < boxes[b + 2] || x > boxes[b + 3] || y > boxes[b + 4] || z > boxes[b + 5]) return 0;
    let own = rows.get(part);
    if (!own) rows.set(part, (own = new Rows(meshes[part])));
    return own.windingAt(x, y, z);
  };

  const meeting = partsThatMeet(surface, parts, nearOthers(surface, parts, boxes, beside), windingOf);
  const groups = new Map<number, number[]>();
  for (const part of beside.keys()) {
    const group = groups.get(meeting.find(part));
    if (group) group.push(part);
    else groups.set(meeting.find(part), [part]);
  }
  const gone = new Uint8Array(count);
  const added: MeshData[] = [];
  for (const [root, group] of groups) {
    const [first] = group;
    // No part outside of the group crosses it, so they go around all of it or around nothing of it
    const point = middleOfLargest(meshes[first]);
    let around = 0;
    for (const other of beside.get(first)!) if (meeting.find(other) !== root) around += windingOf(other, point);
    if (group.length === 1) {
      if (around > (volume[first] > 0 ? 0 : 1)) gone[first] = 1;
      continue;
    }
    const cavities = group.filter((part) => volume[part] < 0).map((part) => turned(meshes[part]));
    const space = spaceOf(group.filter((part) => volume[part] > 0).map((part) => meshes[part]), cavities, Math.max(0, around));
    if (!space) continue;
    for (const part of group) gone[part] = 1;
    added.push(space);
  }
  if (!gone.includes(1)) return surface;
  return mergeMeshes([subsetMesh(surface, Uint8Array.from(ofTriangle, (part) => gone[part]), 0), ...added]);
}

/** The same triangles, all facing the other way */
export const turned = ({ positions, indices }: MeshData): MeshData => ({ positions, indices: turnTriangles(indices, new Uint8Array(indices.length / 3).fill(1)) });

/** Least and largest x, y and z of each part */
function boxesOf({ positions, indices }: MeshData, { count, ofTriangle }: PartSizes): Float64Array {
  const boxes = new Float64Array(6 * count);
  for (let i = 0; i < boxes.length; i++) boxes[i] = i % 6 < 3 ? Infinity : -Infinity;
  for (let c = 0; c < indices.length; c++) {
    const box = 6 * ofTriangle[Math.floor(c / 3)];
    for (let k = 0; k < 3; k++) {
      const at = positions[3 * indices[c] + k];
      if (at < boxes[box + k]) boxes[box + k] = at;
      if (at > boxes[box + 3 + k]) boxes[box + 3 + k] = at;
    }
  }
  return boxes;
}

/** For each part the others whose boxes meet its own; parts without any are missing */
function neighbors(parts: number[], boxes: Float64Array): Map<number, number[]> {
  const beside = new Map<number, number[]>();
  const note = (part: number, other: number): void => {
    const known = beside.get(part);
    if (known) known.push(other);
    else beside.set(part, [other]);
  };
  const order = parts.toSorted((a, b) => boxes[6 * a] - boxes[6 * b]);
  order.forEach((a, i) => {
    for (let j = i + 1; j < order.length && boxes[6 * order[j]] <= boxes[6 * a + 3]; j++) {
      const b = order[j];
      if ([1, 2].some((k) => boxes[6 * a + k] > boxes[6 * b + 3 + k] || boxes[6 * b + k] > boxes[6 * a + 3 + k])) continue;
      note(a, b);
      note(b, a);
    }
  });
  return beside;
}

/** Triangles that reach into the box of another part. Only these can meet it. */
function nearOthers({ positions: p, indices }: MeshData, { ofTriangle }: PartSizes, boxes: Float64Array, beside: Map<number, number[]>): Uint32Array {
  const resolution = resolutionOf(p);
  const near: number[] = [];
  for (let t = 0; t < ofTriangle.length; t++) {
    const others = beside.get(ofTriangle[t]);
    if (!others) continue;
    const [a, b, c] = [3 * indices[3 * t], 3 * indices[3 * t + 1], 3 * indices[3 * t + 2]];
    const reaches = (other: number): boolean => {
      for (let k = 0; k < 3; k++) if (Math.max(p[a + k], p[b + k], p[c + k]) < boxes[6 * other + k] || Math.min(p[a + k], p[b + k], p[c + k]) > boxes[6 * other + 3 + k]) return false;
      return true;
    };
    if ((others.length > MANY || others.some(reaches)) && !isDegenerate(p, a, p, b, p, c, resolution)) near.push(t);
  }
  return Uint32Array.from(near);
}

/**
 * Parts whose surfaces meet in more than corners and edges that they have in common, or that
 * cross along such edges. They may only touch: nobody has looked at how much they share.
 */
function partsThatMeet({ positions, indices }: MeshData, { count, ofTriangle }: PartSizes, near: Uint32Array, windingOf: (part: number, point: Vec3) => number): DisjointSets {
  const meeting = new DisjointSets(count);
  const tree = new TriangleTree({ positions, indices: Uint32Array.from({ length: 3 * near.length }, (_, c) => indices[3 * near[Math.floor(c / 3)] + (c % 3)]) });
  const { corners: p } = tree;
  const partAt = Uint32Array.from(tree.order, (i) => ofTriangle[near[i]]);
  const atEdges: [number, number][] = []; // a triangle and the part it has an edge in common with
  visitOverlaps(tree, tree, (i, j) => {
    const a = partAt[i];
    const b = partAt[j];
    if (a === b || meeting.find(a) === meeting.find(b)) return;
    const common = commonCorners(p, 9 * i, 9 * j);
    if (common === 0 ? trianglesIntersect(p, 9 * i, p, 9 * j) : common === 3 || (common === 2 && inOnePlane(p, 9 * i, 9 * j))) meeting.union(a, b);
    else if (common === 2) atEdges.push([i, b], [j, a]);
  });
  // One that touches another at common edges is on the same side of it at all of them
  const sides = new Map<number, number>();
  for (const [i, other] of atEdges) {
    const part = partAt[i];
    const side = windingOf(other, [0, 1, 2].map((k) => (p[9 * i + k] + p[9 * i + 3 + k] + p[9 * i + 6 + k]) / 3) as Vec3);
    if ((sides.get(part * count + other) ?? side) !== side) meeting.union(part, other);
    sides.set(part * count + other, side);
  }
  return meeting;
}

function commonCorners(p: Float32Array, i: number, j: number): number {
  let common = 0;
  for (let a = i; a < i + 9; a += 3) for (let b = j; b < j + 9; b += 3) if (p[a] === p[b] && p[a + 1] === p[b + 1] && p[a + 2] === p[b + 2]) common++;
  return common;
}

const inOnePlane = (p: Float32Array, i: number, j: number): boolean =>
  [0, 3, 6].every((c) => sideOfPlane(p[i], p[i + 1], p[i + 2], p[i + 3], p[i + 4], p[i + 5], p[i + 6], p[i + 7], p[i + 8], p[j + c], p[j + c + 1], p[j + c + 2]) === 0);

/** A point on a part that no other part has unless the two meet */
function middleOfLargest({ positions: p, indices }: MeshData): Vec3 {
  let largest = -1;
  let middle: Vec3 = [0, 0, 0];
  for (let c = 0; c < indices.length; c += 3) {
    const corners = [3 * indices[c], 3 * indices[c + 1], 3 * indices[c + 2]] as const;
    const size = doubleArea(p, corners[0], p, corners[1], p, corners[2]);
    if (size <= largest) continue;
    largest = size;
    middle = [0, 1, 2].map((k) => (p[corners[0] + k] + p[corners[1] + k] + p[corners[2] + k]) / 3) as Vec3;
  }
  return middle;
}
