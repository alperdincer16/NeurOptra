/** Boolean surgery on closed solids. */
import { GeometryError, type Plane, type ToolSolid } from './contract';
import { fromManifold, withManifold } from './manifold';
import type { MeshData } from './mesh';
import { buildToolMesh } from './tools';
import { assertMesh, normalizedPlane } from './validate';

const NOTHING_LEFT = 'Nothing would be left of this object.';

/**
 * Volumes below this are rounding noise, not tissue (a cube with an edge of 5 micrometers). What a
 * cut removes is measured on the overlap itself: the difference between the volumes before and after
 * is noise of this size for an object far from the origin, and would call an untouched object cut.
 */
const NOISE_MM3 = 1e-7;

export type BooleanOperation = 'union' | 'subtract' | 'intersect';

export async function booleanMeshes(a: MeshData, b: MeshData, operation: BooleanOperation): Promise<MeshData> {
  assertMesh(a, 'The first object');
  assertMesh(b, 'The second object');
  return withManifold(({ solid, keep }) => {
    const first = solid(a, 'The first object');
    const second = solid(b, 'The second object');
    if (operation === 'union') return fromManifold(keep(first.add(second)));
    if (operation === 'intersect') {
      const common = keep(first.intersect(second));
      if (common.isEmpty()) throw new GeometryError('empty_result', 'The two objects do not overlap, so they have nothing in common.');
      return fromManifold(common);
    }
    const common = keep(first.intersect(second));
    if (common.isEmpty() || common.volume() < NOISE_MM3) {
      throw new GeometryError('empty_result', 'The two objects do not overlap, so nothing was removed.');
    }
    const rest = keep(first.subtract(second));
    if (rest.isEmpty()) throw new GeometryError('empty_result', `${NOTHING_LEFT} The second object covers it completely.`);
    return fromManifold(rest);
  });
}

export async function subtractTools(target: MeshData, tools: ToolSolid[]): Promise<{ mesh: MeshData; removedMm3: number }> {
  assertMesh(target);
  if (tools.length === 0) throw new GeometryError('no_selection', 'No tool was placed.');
  return withManifold(({ wasm, solid, tool, keep }) => {
    const before = solid(target);
    const solids = tools.map((shape) => tool(shape));
    const removed = solids.length === 1 ? solids[0] : keep(wasm.Manifold.union(solids));
    const overlap = keep(before.intersect(removed));
    const removedMm3 = overlap.isEmpty() ? 0 : overlap.volume();
    if (removedMm3 < NOISE_MM3) throw new GeometryError('empty_result', 'The tool does not touch this object, so nothing was removed.');
    const after = keep(before.subtract(removed));
    if (after.isEmpty()) throw new GeometryError('empty_result', NOTHING_LEFT);
    return { mesh: fromManifold(after), removedMm3 };
  });
}

export async function splitBySolid(target: MeshData, cutter: MeshData): Promise<{ inside: MeshData; outside: MeshData }> {
  assertMesh(target);
  assertMesh(cutter, 'The cutting shape');
  return withManifold(({ solid, keep }) => {
    const [inside, outside] = solid(target).split(solid(cutter, 'The cutting shape')).map(keep);
    if (inside.isEmpty()) throw new GeometryError('empty_result', 'The cutting shape does not reach this object.');
    if (outside.isEmpty()) {
      throw new GeometryError('empty_result', 'The cutting shape encloses this object completely. Make it smaller to cut through the object.');
    }
    return { inside: fromManifold(inside), outside: fromManifold(outside) };
  });
}

export async function splitByPlane(target: MeshData, plane: Plane): Promise<{ front: MeshData; back: MeshData }> {
  assertMesh(target);
  const { normal, constant } = normalizedPlane(plane);
  return withManifold(({ solid, keep }) => {
    const [front, back] = solid(target).splitByPlane(normal, -constant).map(keep);
    if (front.isEmpty() || back.isEmpty()) {
      throw new GeometryError('empty_result', 'The plane does not pass through this object. Move it into the object to cut.');
    }
    return { front: fromManifold(front), back: fromManifold(back) };
  });
}

export function toolMesh(tool: ToolSolid): MeshData {
  if (tool.kind !== 'mesh') return buildToolMesh(tool);
  assertMesh(tool.mesh, 'The tool');
  return { positions: tool.mesh.positions.slice(), indices: tool.mesh.indices.slice() };
}
