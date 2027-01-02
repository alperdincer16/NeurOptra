/**
 * Drill and aspirator on large structures. While the tool moves, only a block around it is
 * computed and shown; the whole structure follows when the hand rests.
 */
import { GeometryError, type ToolSolid } from '@/lib/geometry/contract';
import { cutOut, isPlain } from '@/lib/geometry/cut-out';
import { fromManifold, isSpace, keepsWalls, loadManifold, manifoldGeneration, toManifold, toSpace, volumeOf, withManifold, type Manifold, type ManifoldScope } from '@/lib/geometry/manifold';
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import { prepareMesh, type PreparedMesh } from '@/workstation/engine/mesh-prep';

export interface CarvedSurface { mesh: MeshData; prepared: PreparedMesh }
interface Box { min: Vec3; max: Vec3 }
interface Work {
  whole: Manifold;
  /** The structure as it was opened; `whole` is the same object until the first tool has worked on it */
  opened: Manifold;
  /** The space inside of it, where that is not the same: a cavity reaches out of the structure */
  space: Manifold | null;
  /** Where tools have worked on the whole structure; 'everywhere' when a tool has no simple bounds */
  reach: Box | 'everywhere' | null;
  /** All of those tools */
  tools: ToolSolid[];
  block: Manifold | null;
  generation: number;
}

/** Chord error of the tool shapes; fewer facets keep every step fast */
const TOLERANCE_MM = 0.05;
/** Beyond the tools on every side, when the removed part is cut out of the structure as it was opened */
const REACH_MARGIN_MM = 1;
const works = new Map<number, Work>();
let last = 0;

function get(id: number): Work {
  const work = works.get(id);
  if (!work || work.generation !== manifoldGeneration()) throw new GeometryError('internal', 'The tool lost its connection to the structure. Start the stroke again.');
  return work;
}
const surface = (solid: Manifold): CarvedSurface => {
  const mesh = fromManifold(solid);
  return { mesh, prepared: prepareMesh(mesh) };
};
const minus = (target: Manifold, tools: ToolSolid[]): Promise<Manifold> =>
  withManifold(({ wasm, tool, keep }) => {
    const solids = tools.map((t) => tool(t, TOLERANCE_MM));
    const next = target.subtract(solids.length === 1 ? solids[0] : keep(wasm.Manifold.union(solids)));
    // Evaluated here, so that no chain of pending operations keeps the tools alive.
    next.isEmpty();
    return next;
  });
/** The structure as it was opened must stay until the work is closed. */
const discard = (work: Work, solid: Manifold): void => {
  if (solid !== work.opened) solid.delete();
};
function reached(work: Work, tools: ToolSolid[]): void {
  work.tools.push(...tools);
  for (const t of tools) {
    if (work.reach === 'everywhere') return;
    if (t.kind !== 'capsule' && t.kind !== 'matchhead' && t.kind !== 'frustum') {
      work.reach = 'everywhere';
      return;
    }
    const radius = (t.kind === 'frustum' ? Math.max(t.radiusA, t.radiusB) : t.radius) + REACH_MARGIN_MM;
    const box: Box = work.reach ?? { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
    for (const p of [t.a, t.b]) {
      for (let c = 0; c < 3; c++) {
        box.min[c] = Math.min(box.min[c], p[c] - radius);
        box.max[c] = Math.max(box.max[c], p[c] + radius);
      }
    }
    work.reach = box;
  }
}
/** What all tools have taken of the space inside. Uniting some hundred of them takes a second */
function takenOf(work: Work, scope: ManifoldScope): Manifold {
  const solids = work.tools.map((t) => scope.tool(t, TOLERANCE_MM));
  return cutOut(scope, work.space ?? work.opened, solids.length === 1 ? solids[0] : scope.keep(scope.wasm.Manifold.union(solids)));
}
/** How much is left inside of the structure. The kernel would subtract what a cavity has outside of it. */
const volumeLeft = (work: Work): Promise<number> =>
  withManifold((scope) => (work.space ? volumeOf(work.space) - (work.tools.length ? volumeOf(takenOf(work, scope)) : 0) : volumeOf(work.whole)));
/** The surface of what is left. Without the walls that a cavity has outside of the structure where it would be wrong with them */
async function surfaceLeft(work: Work, volumeMm3: number): Promise<MeshData> {
  const mesh = fromManifold(work.whole);
  if (!work.space || !work.tools.length || keepsWalls(mesh, volumeMm3, volumeOf(work.space) - volumeOf(work.opened), volumeMm3 - volumeOf(work.whole))) return mesh;
  const inside = await minus(work.space, work.tools);
  try {
    return fromManifold(inside);
  } finally {
    inside.delete();
  }
}
/**
 * What the tools have removed since the structure was opened, as one solid. Only the part of the
 * structure near the tools is compared: taking a large structure from its former self as a whole
 * takes seconds, because nearly all of their surfaces coincide. `mm3` is given where the volumes before and after do
 * not tell how much it is.
 */
const removedFrom = (work: Work): Promise<{ part: MeshData | null; mm3: number | null }> =>
  withManifold((scope) => {
    const { wasm, keep } = scope;
    const { reach } = work;
    if (!reach || work.whole === work.opened) return { part: null, mm3: null };
    const near = reach === 'everywhere'
      ? work.opened
      : keep(work.opened.intersect(keep(keep(wasm.Manifold.cube([reach.max[0] - reach.min[0], reach.max[1] - reach.min[1], reach.max[2] - reach.min[2]])).translate(reach.min))));
    let gone = work.space ? takenOf(work, scope) : keep(near.subtract(work.whole));
    // A part that runs into itself has that space twice (own-parts.ts), and less than nothing where its walls have passed
    // each other (cut-out.ts). The difference leaves pieces there that face inwards, and what lies inside the tools does not.
    const lost = volumeOf(work.opened) - volumeOf(work.whole);
    const isExact = !!work.space || (Math.abs(volumeOf(gone) - lost) <= Math.min(1, lost / 100) && isPlain(gone));
    if (!isExact) gone = takenOf(work, scope);
    return { part: gone.isEmpty() ? null : fromManifold(gone), mm3: isExact ? null : volumeOf(gone) };
  });

export const carver = {
  async carverOpen(mesh: MeshData, name?: string): Promise<{ id: number; volumeMm3: number }> {
    const wasm = await loadManifold();
    const whole = toManifold(wasm, mesh, name);
    const work: Work = { whole, opened: whole, space: isSpace(wasm, mesh, name) ? null : toSpace(wasm, mesh, name), reach: null, tools: [], block: null, generation: manifoldGeneration() };
    works.set(++last, work);
    return { id: last, volumeMm3: await volumeLeft(work) };
  },
  /** Takes the part inside a box; `carverStep` works on it until the next focus or commit. */
  async carverFocus(id: number, min: Vec3, max: Vec3): Promise<CarvedSurface> {
    const work = get(id);
    const block = await withManifold(({ wasm, keep }) =>
      work.whole.intersect(keep(keep(wasm.Manifold.cube([max[0] - min[0], max[1] - min[1], max[2] - min[2]])).translate(min))));
    work.block?.delete();
    work.block = block;
    return surface(block);
  },
  /** Removes the tools from the block, or from the whole structure when nothing is in focus. */
  async carverStep(id: number, tools: ToolSolid[]): Promise<CarvedSurface> {
    const work = get(id);
    const before = work.block ?? work.whole;
    const next = await minus(before, tools);
    if (work.block) {
      before.delete();
      work.block = next;
    } else {
      discard(work, before);
      work.whole = next;
      reached(work, tools);
    }
    return surface(next);
  },
  /**
   * Exact result on the whole structure. `tools` are all since the last commit. With `removed`,
   * also the part that was taken out since the structure was opened, as a solid of its own; null
   * when nothing was.
   */
  async carverCommit(id: number, tools: ToolSolid[], removed = false): Promise<{ mesh: MeshData; volumeMm3: number; removed: MeshData | null }> {
    const work = get(id);
    if (tools.length) {
      const next = await minus(work.whole, tools);
      discard(work, work.whole);
      work.whole = next;
      reached(work, tools);
    }
    const gone = removed ? await removedFrom(work) : null;
    const volumeMm3 = gone?.mm3 == null ? await volumeLeft(work) : volumeOf(work.opened) - gone.mm3;
    return { mesh: await surfaceLeft(work, volumeMm3), volumeMm3, removed: gone?.part ?? null };
  },
  async carverClose(id: number): Promise<void> {
    const work = works.get(id);
    works.delete(id);
    if (!work || work.generation !== manifoldGeneration()) return;
    work.block?.delete();
    discard(work, work.whole);
    work.space?.delete();
    work.opened.delete();
  },
};
