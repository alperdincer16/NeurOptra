/** Interactive carving: the target stays loaded in the kernel between the strokes of a drill or aspirator. */
import { GeometryError, type ToolSolid } from './contract';
import {
  fromManifold,
  loadManifold,
  manifoldGeneration,
  toManifold,
  withManifold,
  type Manifold,
} from './manifold';
import type { MeshData } from './mesh';
import { assertMesh } from './validate';

export interface CarveResult {
  /** The surface after all strokes so far */
  mesh: MeshData;
  /** Volume removed by this call */
  removedMm3: number;
  /** Volume removed since `carveBegin` */
  totalRemovedMm3: number;
}

interface Session {
  current: Manifold;
  startVolume: number;
  volume: number;
  generation: number;
}

/** Chord error allowed for carving tools; fewer facets keep every step fast */
const CARVE_TOLERANCE_MM = 0.05;

export class CarveSessions {
  private readonly sessions = new Map<number, Session>();
  private lastId = 0;

  async begin(target: MeshData): Promise<number> {
    assertMesh(target);
    const wasm = await loadManifold();
    const current = toManifold(wasm, target);
    const volume = current.volume();
    this.lastId++;
    this.sessions.set(this.lastId, { current, startVolume: volume, volume, generation: manifoldGeneration() });
    return this.lastId;
  }

  async carve(id: number, tools: ToolSolid[]): Promise<CarveResult> {
    const session = this.require(id);
    return withManifold(({ wasm, tool, keep }) => {
      if (tools.length > 0) {
        const solids = tools.map((shape) => tool(shape, CARVE_TOLERANCE_MM));
        const removed = solids.length === 1 ? solids[0] : keep(wasm.Manifold.union(solids));
        const next = session.current.subtract(removed);
        // Evaluate now: a chain of pending operations would keep every earlier solid alive
        let volume: number;
        try {
          volume = next.isEmpty() ? 0 : next.volume();
        } catch (error) {
          next.delete();
          throw error;
        }
        session.current.delete();
        session.current = next;
        const removedMm3 = Math.max(0, session.volume - volume);
        session.volume = volume;
        return { mesh: fromManifold(next), removedMm3, totalRemovedMm3: session.startVolume - volume };
      }
      return { mesh: fromManifold(session.current), removedMm3: 0, totalRemovedMm3: session.startVolume - session.volume };
    });
  }

  end(id: number): void {
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    if (session && session.generation === manifoldGeneration()) session.current.delete();
  }

  private require(id: number): Session {
    const session = this.sessions.get(id);
    if (!session || session.generation !== manifoldGeneration()) {
      this.sessions.delete(id);
      throw new GeometryError('invalid_input', 'This carving session has ended. Start the tool again.');
    }
    return session;
  }
}
