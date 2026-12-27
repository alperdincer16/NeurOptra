/**
 * Access to the Manifold solid-modeling kernel (WASM) and conversions from and to MeshData.
 *
 * Objects living in WASM memory are not garbage-collected. Work with them inside
 * `withManifold` and register each one with `scope.keep`; everything registered is deleted when
 * the work ends, also after an error.
 *
 *   const flap = await withManifold(({ solid, keep }) =>
 *     fromManifold(keep(solid(skull, 'The skull').subtract(solid(cutter)))));
 */
import Module, { type Manifold, type ManifoldToplevel } from 'manifold-3d';
import { checkSolidity, closedForm } from './audit';
import { GeometryError, type ToolSolid } from './contract';
import type { MeshData } from './mesh';
import { buildToolMesh } from './tools';

export type { Manifold, ManifoldToplevel } from 'manifold-3d';

interface Deletable { delete(): void }

export interface ManifoldScope {
  readonly wasm: ManifoldToplevel;
  /** Registers a WASM object for deletion at the end of the scope and returns it */
  readonly keep: <T extends Deletable>(object: T) => T;
  /** The solid enclosed by a mesh; `what` names it in the error for surfaces that are not closed */
  readonly solid: (mesh: MeshData, what?: string) => Manifold;
  /** The solid of a parametric tool; `tolerance` is the largest deviation from the round shape in millimeters */
  readonly tool: (tool: ToolSolid, tolerance?: number) => Manifold;
}

let loading: Promise<ManifoldToplevel> | null = null;
let generation = 0;

const runsInNode = (): boolean => typeof process !== 'undefined' && Boolean(process.versions?.node);

/** The kernel, loaded on first use. The browser gets the binary from our own origin. */
export function loadManifold(): Promise<ManifoldToplevel> {
  loading ??= Module(runsInNode() ? undefined : { locateFile: () => '/manifold.wasm' }).then(
    (wasm) => {
      wasm.setup();
      return wasm;
    },
    () => {
      loading = null;
      throw new GeometryError('internal', 'The solid modeling component could not be loaded. Check the connection and try again.');
    },
  );
  return loading;
}

/**
 * Changes when the kernel had to be replaced after a crash. Objects created under an earlier
 * generation are gone.
 */
export const manifoldGeneration = (): number => generation;

/** Runs `work` with the kernel and deletes everything registered with `keep` afterwards */
export async function withManifold<T>(work: (scope: ManifoldScope) => T | Promise<T>): Promise<T> {
  const wasm = await loadManifold();
  const kept: Deletable[] = [];
  const keep = <D extends Deletable>(object: D): D => {
    kept.push(object);
    return object;
  };
  const scope: ManifoldScope = {
    wasm,
    keep,
    solid: (mesh, what) => keep(toManifold(wasm, mesh, what)),
    tool: (tool, tolerance) => keep(toolManifold(wasm, tool, tolerance)),
  };
  let crashed = false;
  try {
    return await work(scope);
  } catch (error) {
    const translated = translateError(wasm, error);
    crashed = translated.crashed;
    throw translated.error;
  } finally {
    // After a crash the instance is abandoned as a whole; touching it again could throw
    if (!crashed) for (const object of kept) object.delete();
  }
}

/** Turns kernel failures into GeometryErrors and replaces a crashed instance on the next use */
function translateError(wasm: ManifoldToplevel, error: unknown): { error: unknown; crashed: boolean } {
  if (error instanceof GeometryError) return { error, crashed: false };
  if (error instanceof wasm.ManifoldError) return { error: fromStatus(error.code), crashed: false };
  const outOfMemory = error instanceof RangeError;
  if (outOfMemory || error instanceof WebAssembly.RuntimeError || typeof error === 'number') {
    loading = null;
    generation++;
    return {
      crashed: true,
      error: new GeometryError(
        'too_large',
        'There is not enough memory for this operation. Simplify the objects or close other tabs, then try again.',
      ),
    };
  }
  return { error, crashed: false };
}

function fromStatus(code: string, what = 'This surface'): GeometryError {
  switch (code) {
    case 'NotManifold':
      return new GeometryError('not_solid', `${what} is not a closed solid. Use Repair first.`);
    case 'NonFiniteVertex':
    case 'VertexOutOfBounds':
      return new GeometryError('invalid_input', `${what} is damaged: it contains invalid coordinates. Load it again.`);
    case 'ResultTooLarge':
      return new GeometryError('too_large', 'The result would be too large. Simplify the objects first.');
    default:
      return new GeometryError('internal', 'The operation could not be completed. Try again with slightly different positions.');
  }
}

/**
 * Solid enclosed by a mesh. The caller deletes it. Every input triangle is a face of its own, so
 * the kernel never merges triangles of flat areas: the surface away from a cut stays as it is.
 */
export function toManifold(wasm: ManifoldToplevel, mesh: MeshData, what = 'This surface'): Manifold {
  const closed = closedForm(mesh);
  if (!closed) throw new GeometryError('not_solid', checkSolidity(mesh, what).problem ?? `${what} is not a closed solid.`);
  const triangles = closed.indices.length / 3;
  const faceID = new Uint32Array(triangles);
  for (let t = 0; t < triangles; t++) faceID[t] = t;
  let manifold: Manifold;
  try {
    manifold = new wasm.Manifold(
      new wasm.Mesh({ numProp: 3, vertProperties: closed.positions, triVerts: closed.indices, faceID }),
    );
  } catch (error) {
    if (error instanceof wasm.ManifoldError) throw fromStatus(error.code, what);
    throw error;
  }
  if (!(manifold.volume() > 0)) {
    manifold.delete();
    throw new GeometryError('not_solid', checkSolidity(closed, what).problem ?? `${what} encloses no volume.`);
  }
  return manifold;
}

/** Solid of a parametric tool. The caller deletes it. */
export function toolManifold(wasm: ManifoldToplevel, tool: ToolSolid, tolerance?: number): Manifold {
  return toManifold(wasm, buildToolMesh(tool, tolerance), 'The tool');
}

/** Surface of a solid as a new mesh. Evaluates pending operations; does not delete the solid. */
export function fromManifold(manifold: Manifold): MeshData {
  const { numProp, vertProperties, triVerts } = manifold.getMesh();
  if (numProp === 3) return { positions: vertProperties, indices: triVerts };
  const vertices = vertProperties.length / numProp;
  const positions = new Float32Array(3 * vertices);
  for (let v = 0; v < vertices; v++) {
    for (let c = 0; c < 3; c++) positions[3 * v + c] = vertProperties[numProp * v + c];
  }
  return { positions, indices: triVerts };
}
