/**
 * Pieces that a tool takes out of a structure which runs through itself.
 *
 * Where bone is thin, smoothing can have moved its inner wall through the outer one. In a skull both walls are one
 * part, which own-parts.ts cannot take apart. There is no bone between walls that have passed each other, but the kernel
 * counts that space as less than nothing. A piece from there would be too small, or something where there is nothing.
 */
import { closedForm } from './audit';
import { TriangleTree } from './bvh';
import { isCollapsed } from './connectivity';
import { GeometryError } from './contract';
import { fillHoles } from './fill';
import { countSelfIntersections, windingNumber } from './intersections';
import { asManifold, fromManifold, volumeOf, type Body, type Manifold, type ManifoldScope } from './manifold';
import type { MeshData, Vec3 } from './mesh';
import { partsInsideOut } from './outward';
import { subsetMesh } from './parts';
import { applyMerge, mergeCloseVertices } from './weld';

/** The space around the tool that is looked at */
const AROUND_MM = 1;
/** Corners that are the same and were worked out twice lie closer together than this */
const SAME_MM = 3e-5;
/** Behind a wall: far more than coordinates are rounded by, far less than bone is thick */
const BEHIND_MM = 1e-3;

/** Triangles that the kernel cuts with themselves in less than 0.1 s */
const QUICK = 5000;

const isNear = (mm3: number, other: number, share: number): boolean => Math.abs(mm3 - other) <= Math.max(0.01, other * share);
/** Cut with itself the kernel counts the space between passed walls as solid, so half of both leaves it out */
function insideMm3(piece: Manifold): number {
  const both = piece.intersect(piece);
  const mm3 = (volumeOf(piece) + volumeOf(both)) / 2;
  both.delete();
  return mm3;
}

/** Whether the kernel counts a piece rightly: no wall of it has passed another one, and no part is inside out */
export function isPlain(piece: Manifold): boolean {
  if (piece.isEmpty()) return true;
  // Exact, also for walls that meet along their edges alone
  if (piece.numTri() < QUICK) return isNear(volumeOf(piece), insideMm3(piece), 1e-4);
  const mesh = fromManifold(piece);
  return countSelfIntersections(new TriangleTree(mesh)) === 0 && !partsInsideOut(mesh);
}

/** What a tool takes of the space inside of a structure: `piece` is what the kernel has cut out with it. An ordinary piece stays as it is. */
export function insideOf(scope: ManifoldScope, piece: Manifold, from: Manifold, tool: Manifold): Manifold {
  return isPlain(piece) ? piece : withoutPassedWalls(scope, piece, from, tool);
}
export const cutOut = (scope: ManifoldScope, from: Manifold, tool: Manifold): Manifold => insideOf(scope, scope.keep(from.intersect(tool)), from, tool);
export function bodyInside(scope: ManifoldScope, piece: Body, from: Body, tool: Manifold): Body {
  const inside = insideOf(scope, piece.inside, from.inside, tool);
  return inside === piece.inside ? piece : { inside, walls: inside, outsideMm3: 0 };
}

/**
 * The structure near the tool is cut with a copy of itself. That splits the walls where they pass each other, and the
 * kernel takes those around the space inside from the first copy and those of the other space, turned around, from the
 * second one. What the tool itself makes of walls is told apart by where it lies.
 */
function withoutPassedWalls({ wasm, keep }: ManifoldScope, piece: Manifold, from: Manifold, tool: Manifold): Manifold {
  const mm3 = insideMm3(piece);
  if (isNear(volumeOf(piece), mm3, 1e-4)) return piece;
  const { min, max } = tool.boundingBox();
  const box = keep(keep(wasm.Manifold.cube([0, 1, 2].map((k) => max[k] - min[k] + 2 * AROUND_MM) as Vec3)).translate([0, 1, 2].map((k) => min[k] - AROUND_MM) as Vec3));
  const near = fromManifold(keep(from.intersect(box)));
  const first = wasm.Manifold.reserveIDs(2);
  const copies = [first, first + 1].map((id) => keep(asManifold(wasm, near, { runIndex: Uint32Array.from([0, near.indices.length]), runOriginalID: Uint32Array.from([id]) })));
  const split = keep(copies[0].intersect(copies[1])).getMesh();
  // Rounded here, so that corners which both copies have are the same
  const walls = keep(asManifold(wasm, { positions: split.vertProperties, indices: split.triVerts }, split));
  const both = keep(walls.intersect(tool));
  const { vertProperties, triVerts, runIndex, runOriginalID } = both.getMesh();
  const mesh = applyMerge({ positions: vertProperties, indices: triVerts }, mergeCloseVertices(vertProperties, SAME_MM));
  const tree = new TriangleTree(near);
  const flags = new Uint8Array(triVerts.length / 3);
  let overlaps = false;
  runOriginalID.forEach((id, run) => {
    for (let t = runIndex[run] / 3; t < runIndex[run + 1] / 3; t++) {
      if (id === first + 1 || isCollapsed(mesh.indices, 3 * t)) continue;
      const isTool = id !== first;
      const times = windingNumber(tree, ...pointAt(mesh, t, isTool ? 0 : BEHIND_MM));
      flags[t] = Number(!isTool || times > 0);
      overlaps ||= times > 1;
    }
  });
  // It lies over itself as well. own-parts.ts does not look for that either
  if (overlaps) return piece;
  const surface = subsetMesh(mesh, flags, 1);
  if (surface.indices.length === 0) return keep(tool.subtract(tool));
  const whole = closedForm(surface) ?? closedForm(fillHoles(surface).mesh);
  const made = whole && keep(asManifold(wasm, whole));
  if (made && isNear(volumeOf(made), mm3, 1e-3)) return made;
  if (isNear(volumeOf(piece), mm3, 0.01)) return piece;
  throw new GeometryError('not_solid', 'This surface runs through itself here, and how much there is cannot be told. Use Rebuild closed first.');
}

/** The middle of a triangle, or a point behind it */
function pointAt({ positions: p, indices }: MeshData, triangle: number, behind: number): Vec3 {
  const [a, b, c] = [0, 1, 2].map((k) => 3 * indices[3 * triangle + k]);
  const u = [0, 1, 2].map((k) => p[b + k] - p[a + k]);
  const v = [0, 1, 2].map((k) => p[c + k] - p[a + k]);
  const normal = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const far = behind / Math.max(Math.hypot(...normal), 1e-12);
  return [0, 1, 2].map((k) => (p[a + k] + p[b + k] + p[c + k]) / 3 - far * normal[k]) as Vec3;
}
