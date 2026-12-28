/** Removing triangles without area and edges that are too short to matter. */
import { NONE, nextCorner, previousCorner } from './connectivity';
import { cutToManifold } from './cutting';
import { HalfedgeMesh } from './halfedge';
import type { MeshData } from './mesh';
import { joinCuts } from './simplify';
import { degenerateFlags, resolutionOf } from './triangles';

const MAX_PASSES = 20;

export interface CleanedMesh {
  mesh: MeshData;
  /** Triangles that were removed or got an area */
  removed: number;
  /** Vertices that were merged with a neighbor */
  merged: number;
}

/**
 * Merges the ends of edges up to `shortest` mm (at least the resolution of the coordinates) and
 * exchanges the long edge of flat triangles for the other diagonal. Points move by no more than
 * `shortest` in one step, and the topology is preserved, so a closed surface stays closed.
 * Triangles that can only be removed by tearing the surface stay.
 */
export function removeDegenerates(mesh: MeshData, shortest = 0): CleanedMesh {
  const { positions } = mesh;
  const resolution = resolutionOf(positions);
  const limit = Math.max(shortest, resolution);
  const before = count(degenerateFlags(mesh));
  if (before === 0 && !hasShortEdge(mesh, limit)) return { mesh, removed: 0, merged: 0 };

  const form = cutToManifold(positions, mesh.indices);
  const surface = new HalfedgeMesh(form.positions, form.indices, form.twins);
  const cleaner = new Cleaner(surface, form.onCut, limit, resolution);
  for (let pass = 0; pass < MAX_PASSES; pass++) if (!cleaner.pass()) break;
  const cleaned = joinCuts(surface, form.source, form.onCut);
  const removed = Math.max(before - count(degenerateFlags(cleaned)), (mesh.indices.length - cleaned.indices.length) / 3);
  return { mesh: cleaned, removed, merged: cleaner.merged };
}

const count = (flags: Uint8Array): number => flags.reduce((sum, flag) => sum + flag, 0);

function hasShortEdge({ positions: p, indices }: MeshData, limit: number): boolean {
  const squared = limit * limit;
  for (let c = 0; c < indices.length; c++) {
    const a = 3 * indices[c];
    const b = 3 * indices[nextCorner(c)];
    const x = p[a] - p[b];
    const y = p[a + 1] - p[b + 1];
    const z = p[a + 2] - p[b + 2];
    if (x * x + y * y + z * z <= squared) return true;
  }
  return false;
}

class Cleaner {
  merged = 0;

  constructor(
    private readonly surface: HalfedgeMesh,
    /** Vertices that must keep their place because another part of the surface is attached there */
    private readonly locked: Uint8Array,
    private readonly shortest: number,
    private readonly resolution: number,
  ) {}

  /** Treats every bad triangle once; returns whether anything changed */
  pass(): boolean {
    const { surface } = this;
    let changed = false;
    for (let t = 0; t < surface.triangleSlots; t++) {
      if (!surface.exists(t)) continue;
      const h = 3 * t;
      const lengths = [this.length(h), this.length(h + 1), this.length(h + 2)];
      const least = Math.min(...lengths);
      if (least <= this.shortest) {
        const edge = h + lengths.indexOf(least);
        if (this.collapse(edge)) changed = true;
        continue;
      }
      const longest = h + lengths.indexOf(Math.max(...lengths));
      if (this.heightOf(longest) > this.resolution) continue;
      if (this.exchange(longest)) changed = true;
    }
    return changed;
  }

  private length(h: number): number {
    const { from, positions: p } = this.surface;
    const [a, b] = [3 * from[h], 3 * this.surface.to(h)];
    return Math.hypot(p[a] - p[b], p[a + 1] - p[b + 1], p[a + 2] - p[b + 2]);
  }

  /** Distance of the opposite vertex from the line through the half-edge */
  private heightOf(h: number): number {
    const { from, positions } = this.surface;
    const n = this.normal(3 * from[h], 3 * this.surface.to(h), 3 * this.surface.apex(h), positions);
    return Math.hypot(n[0], n[1], n[2]) / this.length(h);
  }

  private normal(a: number, b: number, c: number, p: Float64Array): [number, number, number] {
    const [ux, uy, uz] = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
    const [vx, vy, vz] = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    return [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
  }

  private collapse(h: number): boolean {
    const { surface } = this;
    const twin = surface.twin[h];
    if (this.canMerge(h)) surface.collapse(h);
    else if (twin !== NONE && this.canMerge(twin)) surface.collapse(twin);
    else return false;
    this.merged++;
    return true;
  }

  /** Whether the start of h can move into its end without turning a triangle over */
  private canMerge(h: number): boolean {
    const { surface, locked } = this;
    const { from, twin, positions } = surface;
    const a = from[h];
    const b = surface.to(h);
    if (a < locked.length && locked[a]) return false;
    if (twin[h] !== NONE && surface.isRim(a)) return false; // would pull the rim inwards
    if (!surface.canCollapse(h)) return false;
    const start = surface.out[a];
    let g = start;
    do {
      const v = surface.to(g);
      const w = surface.apex(g);
      g = surface.turn(g);
      if (v === b || w === b) continue;
      const before = this.normal(3 * a, 3 * v, 3 * w, positions);
      const after = this.normal(3 * b, 3 * v, 3 * w, positions);
      const size = Math.hypot(before[0], before[1], before[2]);
      const base = Math.hypot(...[0, 1, 2].map((k) => positions[3 * v + k] - positions[3 * w + k]));
      const isFlat = size <= this.resolution * base;
      if (!isFlat && before[0] * after[0] + before[1] * after[1] + before[2] * after[2] <= 0) return false;
    } while (g !== NONE && g !== start);
    return true;
  }

  /** Whether another part of the surface is joined to a rim edge of the triangle */
  private isAttached(triangle: number): boolean {
    const { surface, locked } = this;
    const isLocked = (v: number): boolean => v < locked.length && locked[v] === 1;
    for (let h = 3 * triangle; h < 3 * triangle + 3; h++) {
      if (surface.twin[h] === NONE && isLocked(surface.from[h]) && isLocked(surface.to(h))) return true;
    }
    return false;
  }

  /**
   * Where the other diagonal exists already, an end of h can have just three triangles around it.
   * These lie in one plane then, and without that vertex the surface is the same.
   */
  private dropEnd(h: number): boolean {
    const { surface, locked } = this;
    const { from, twin } = surface;
    for (const [end, towardsApex] of [[from[h], twin[previousCorner(h)]], [surface.to(h), nextCorner(h)]]) {
      if (towardsApex === NONE || (end < locked.length && locked[end]) || surface.isRim(end)) continue;
      if (surface.valence(end) !== 3 || !surface.canCollapse(towardsApex)) continue;
      surface.collapse(towardsApex);
      this.merged++;
      return true;
    }
    return false;
  }

  /** Removes a flat triangle through its longest edge h */
  private exchange(h: number): boolean {
    const { surface } = this;
    const { from, twin } = surface;
    const triangle = Math.floor(h / 3);
    if (surface.canRemove(triangle) && !this.isAttached(triangle)) {
      surface.remove(triangle);
      return true;
    }
    if (twin[h] === NONE) return false;
    if (!surface.canFlip(h)) return this.dropEnd(h);
    // the other triangle is cut in two; that must not produce flat triangles again
    const { positions } = surface;
    const [a, b, c, d] = [from[h], surface.to(h), surface.apex(h), surface.apex(twin[h])].map((v) => 3 * v);
    const across = Math.hypot(positions[c] - positions[d], positions[c + 1] - positions[d + 1], positions[c + 2] - positions[d + 2]);
    const smallest = Math.min(
      Math.hypot(...this.normal(c, d, b, positions)) / Math.max(across, this.length(previousCorner(twin[h])), this.length(nextCorner(h))),
      Math.hypot(...this.normal(d, c, a, positions)) / Math.max(across, this.length(nextCorner(twin[h])), this.length(previousCorner(h))),
    );
    const isWorse = this.heightOf(twin[h]) > this.resolution ? smallest <= 0 : across >= this.length(h);
    if (isWorse) return false;
    surface.flip(h);
    return true;
  }
}
