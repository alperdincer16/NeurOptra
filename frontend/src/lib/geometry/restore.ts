/** Puts details back into a remeshed surface that its triangles have cut off. */
import { NearestPoint, TriangleTree } from './bvh';
import { NONE } from './connectivity';
import type { HalfedgeMesh } from './halfedge';
import { boundsOf, type Vec3 } from './mesh';
import type { Remesher } from './remesher';

const MAX_ROUNDS = 4;
/** Vertices farther from the new surface than this share of the edge length count as missed */
const MISSED = 0.25;
/** If more vertices than this share of the new ones must be put back, starting again with them gives better triangles */
const MANY = 0.005;
/** How far the surroundings of a vertex that was put back are evened out */
const RINGS = 3;
const ITERATIONS = 3;

/**
 * Edges and tips that are rounded much more tightly than the edge length can get lost when a
 * surface is remeshed: new triangles run from one side of a blade to the other. Puts the
 * original vertices that the new surface misses most back into it, about an edge length apart,
 * and evens out their surroundings.
 *
 * They are locked as well, for the case that the surface is built again. Where many are missing
 * and `mayRepeat` is set, nothing else is done and the answer is false: then the caller should
 * build the surface again, since triangles come out better when these vertices are there from
 * the start.
 */
export function restoreMissed(
  remesher: Remesher,
  { positions, locked, lines }: { positions: Float32Array; locked: Uint8Array; lines: Uint32Array },
  edgeLength: number,
  mayRepeat: boolean,
): boolean {
  const count = locked.length;
  const onLine = new Uint8Array(count);
  for (const v of lines) onLine[v] = 1;
  const nearest = new NearestPoint();
  const squared = new Float64Array(count);
  const below = new Uint32Array(count);
  const cells = new Cells(positions, edgeLength);
  let candidates = Uint32Array.from(locked, (_, v) => v);
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const { tree, slots } = currentTriangles(remesher.mesh);
    const missed = candidates.filter((v) => {
      if (locked[v]) return false;
      tree.nearest(positions[3 * v], positions[3 * v + 1], positions[3 * v + 2], nearest, Infinity, nearest.triangle);
      squared[v] = nearest.squaredDistance;
      below[v] = slots[nearest.triangle];
      return nearest.squaredDistance > (MISSED * edgeLength) ** 2;
    });
    if (missed.length === 0) return true;
    const chosen = cells.spread(missed.sort((v, w) => squared[w] - squared[v]));
    for (const v of chosen) locked[v] = 1;
    if (round === 0 && mayRepeat && chosen.length > (MANY * slots.length) / 2) return false;
    const added: number[] = [];
    for (const v of chosen) {
      const pinned = remesher.pin(below[v], positions[3 * v], positions[3 * v + 1], positions[3 * v + 2], onLine[v] === 1);
      if (pinned !== NONE) added.push(pinned);
    }
    if (added.length === 0) return true;
    remesher.refresh(added, RINGS, ITERATIONS);
    const changed = new Set(chosen.flatMap((v) => cells.around(v, RINGS)));
    candidates = Uint32Array.from(locked, (_, v) => v).filter((v) => changed.has(cells.of(v)));
  }
  return true;
}

/** The triangles of a mesh that is being edited, and the slot each of them has there */
function currentTriangles(mesh: HalfedgeMesh): { tree: TriangleTree; slots: Uint32Array } {
  const slots = new Uint32Array(mesh.triangleSlots);
  const indices = new Uint32Array(3 * mesh.triangleSlots);
  let count = 0;
  for (let t = 0; t < mesh.triangleSlots; t++) {
    if (!mesh.exists(t)) continue;
    for (let k = 0; k < 3; k++) indices[3 * count + k] = mesh.from[3 * t + k];
    slots[count++] = t;
  }
  const positions = Float32Array.from(mesh.positions.subarray(0, 3 * mesh.vertexSlots));
  return { tree: new TriangleTree({ positions, indices: indices.subarray(0, 3 * count) }), slots: slots.subarray(0, count) };
}

/** Points sorted into cubes of a given size */
class Cells {
  private readonly low: Vec3;
  private readonly row: number;
  private readonly layer: number;

  constructor(private readonly positions: Float32Array, private readonly size: number) {
    const { min, max } = boundsOf({ positions, indices: new Uint32Array(0) })!;
    this.low = min;
    this.row = Math.floor((max[0] - min[0]) / size) + 1;
    this.layer = this.row * (Math.floor((max[1] - min[1]) / size) + 1);
  }

  /** Number of the cube that holds a point */
  of(v: number): number {
    const { positions: p, low, size } = this;
    return (
      Math.floor((p[3 * v] - low[0]) / size) + this.row * Math.floor((p[3 * v + 1] - low[1]) / size) + this.layer * Math.floor((p[3 * v + 2] - low[2]) / size)
    );
  }

  /** Numbers of the cubes up to `reach` cubes away from the one of a point; at the border also some others */
  around(v: number, reach: number): number[] {
    const cubes: number[] = [];
    for (let z = -reach; z <= reach; z++) for (let y = -reach; y <= reach; y++) for (let x = -reach; x <= reach; x++) cubes.push(this.of(v) + x + this.row * y + this.layer * z);
    return cubes;
  }

  /** Those of some points that are at least the size of a cube away from all earlier ones that were taken */
  spread(points: Uint32Array): number[] {
    const p = this.positions;
    const areNear = (v: number, w: number): boolean => Math.hypot(p[3 * v] - p[3 * w], p[3 * v + 1] - p[3 * w + 1], p[3 * v + 2] - p[3 * w + 2]) < this.size;
    const taken = new Map<number, number[]>();
    const result: number[] = [];
    for (const v of points) {
      if (this.around(v, 1).some((cube) => taken.get(cube)?.some((w) => areNear(v, w)))) continue;
      const cube = this.of(v);
      taken.set(cube, [...(taken.get(cube) ?? []), v]);
      result.push(v);
    }
    return result;
  }
}
