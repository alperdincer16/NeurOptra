/** Boolean surgery on closed solids. */
import { GeometryError, type Plane, type ToolSolid } from './contract';
import { cutOut } from './cut-out';
import { volumeOf, withManifold, type Body } from './manifold';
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
const isNothing = ({ inside }: Body): boolean => volumeOf(inside) < NOISE_MM3;

export type BooleanOperation = 'union' | 'subtract' | 'intersect';

export async function booleanMeshes(a: MeshData, b: MeshData, operation: BooleanOperation): Promise<MeshData> {
  assertMesh(a, 'The first object');
  assertMesh(b, 'The second object');
  return withManifold(({ body, space, apply, meshOf }) => {
    const both = [body(a, 'The first object'), body(b, 'The second object')];
    if (operation === 'union') return meshOf(apply(both, (first, second) => [first.add(second)])[0]);
    const [common] = apply(both, (first, second) => [first.intersect(second)]);
    if (operation === 'intersect') {
      if (isNothing(common)) throw new GeometryError('empty_result', 'The two objects do not overlap, so they have nothing in common.');
      return meshOf(common);
    }
    if (isNothing(common)) throw new GeometryError('empty_result', 'The two objects do not overlap, so nothing was removed.');
    const [rest] = apply([both[0]], (first) => [first.subtract(space(b))]);
    if (isNothing(rest)) throw new GeometryError('empty_result', `${NOTHING_LEFT} The second object covers it completely.`);
    return meshOf(rest);
  });
}

export async function subtractTools(target: MeshData, tools: ToolSolid[]): Promise<{ mesh: MeshData; removedMm3: number }> {
  assertMesh(target);
  if (tools.length === 0) throw new GeometryError('no_selection', 'No tool was placed.');
  return withManifold((scope) => {
    const { wasm, body, space, apply, meshOf, tool, keep } = scope;
    const solids = tools.map((shape) => tool(shape));
    const removed = solids.length === 1 ? solids[0] : keep(wasm.Manifold.union(solids));
    const removedMm3 = volumeOf(cutOut(scope, space(target), removed));
    if (removedMm3 < NOISE_MM3) throw new GeometryError('empty_result', 'The tool does not touch this object, so nothing was removed.');
    const [after] = apply([body(target)], (solid) => [solid.subtract(removed)]);
    if (after.inside.isEmpty()) throw new GeometryError('empty_result', NOTHING_LEFT);
    return { mesh: meshOf(after), removedMm3 };
  });
}

export async function splitBySolid(target: MeshData, cutter: MeshData): Promise<{ inside: MeshData; outside: MeshData }> {
  assertMesh(target);
  assertMesh(cutter, 'The cutting shape');
  return withManifold(({ body, space, apply, meshOf }) => {
    const [inside, outside] = apply([body(target)], (solid) => solid.split(space(cutter, 'The cutting shape')));
    if (isNothing(inside)) throw new GeometryError('empty_result', 'The cutting shape does not reach this object.');
    if (isNothing(outside)) {
      throw new GeometryError('empty_result', 'The cutting shape encloses this object completely. Make it smaller to cut through the object.');
    }
    return { inside: meshOf(inside), outside: meshOf(outside) };
  });
}

export async function splitByPlane(target: MeshData, plane: Plane): Promise<{ front: MeshData; back: MeshData }> {
  assertMesh(target);
  const { normal, constant } = normalizedPlane(plane);
  return withManifold(({ body, apply, meshOf }) => {
    const [front, back] = apply([body(target)], (solid) => solid.splitByPlane(normal, -constant));
    if (isNothing(front) || isNothing(back)) {
      throw new GeometryError('empty_result', 'The plane does not pass through this object. Move it into the object to cut.');
    }
    return { front: meshOf(front), back: meshOf(back) };
  });
}

export function toolMesh(tool: ToolSolid): MeshData {
  if (tool.kind !== 'mesh') return buildToolMesh(tool);
  assertMesh(tool.mesh, 'The tool');
  return { positions: tool.mesh.positions.slice(), indices: tool.mesh.indices.slice() };
}
