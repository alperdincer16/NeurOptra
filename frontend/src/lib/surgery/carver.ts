/**
 * Drill and aspirator on large structures. While the tool moves, only a block around it is
 * computed and shown; the whole structure follows when the hand rests.
 */
import { GeometryError, type ToolSolid } from '@/lib/geometry/contract';
import { fromManifold, loadManifold, manifoldGeneration, toManifold, withManifold, type Manifold } from '@/lib/geometry/manifold';
import type { MeshData, Vec3 } from '@/lib/geometry/mesh';
import { prepareMesh, type PreparedMesh } from '@/workstation/engine/mesh-prep';

export interface CarvedSurface { mesh: MeshData; prepared: PreparedMesh }
interface Work { whole: Manifold; block: Manifold | null; generation: number }

/** Chord error of the tool shapes; fewer facets keep every step fast */
const TOLERANCE_MM = 0.05;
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

export const carver = {
  async carverOpen(mesh: MeshData, name?: string): Promise<{ id: number; volumeMm3: number }> {
    const wasm = await loadManifold();
    const whole = toManifold(wasm, mesh, name);
    works.set(++last, { whole, block: null, generation: manifoldGeneration() });
    return { id: last, volumeMm3: whole.volume() };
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
    before.delete();
    if (work.block) work.block = next;
    else work.whole = next;
    return surface(next);
  },
  /** Exact result on the whole structure. `tools` are all since the last commit. */
  async carverCommit(id: number, tools: ToolSolid[]): Promise<{ mesh: MeshData; volumeMm3: number }> {
    const work = get(id);
    if (tools.length) {
      const next = await minus(work.whole, tools);
      work.whole.delete();
      work.whole = next;
    }
    return { mesh: fromManifold(work.whole), volumeMm3: work.whole.isEmpty() ? 0 : work.whole.volume() };
  },
  async carverClose(id: number): Promise<void> {
    const work = works.get(id);
    works.delete(id);
    if (!work || work.generation !== manifoldGeneration()) return;
    work.block?.delete();
    work.whole.delete();
  },
};
