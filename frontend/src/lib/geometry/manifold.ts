/**
 * Access to the Manifold solid-modeling kernel (WASM) and conversions from and to MeshData.
 *
 * Objects living in WASM memory are not garbage-collected. Work with them inside
 * `withManifold` and register each one with `scope.keep`; everything registered is deleted when
 * the work ends, also after an error.
 *
 *   const flap = await withManifold(({ body, apply, meshOf, space }) => {
 *     const [rest] = apply([body(skull, 'The skull')], (solid) => [solid.subtract(space(cutter))]);
 *     return meshOf(rest);
 *   });
 */
import Module, { type Manifold, type ManifoldToplevel } from 'manifold-3d';
import { checkSolidity, requireSolid } from './audit';
import { GeometryError, type ToolSolid } from './contract';
import { enclosedVolume } from './measure';
import type { MeshData } from './mesh';
import { areToldApart } from './overlap';
import { turned, withoutSharedSpace } from './own-parts';
import { mergeMeshes } from './parts';
import { buildToolMesh } from './tools';

export type { Manifold, ManifoldToplevel } from 'manifold-3d';

interface Deletable { delete(): void }

/**
 * A mesh, or what operations have left of it, in the kernel. `inside` is the space inside: amounts come from it, and
 * whether anything is left. `walls` also has the walls that a cavity has outside of the solid, which the kernel takes for
 * less than nothing. Both are the same object unless there are such walls. `outsideMm3` is what they enclosed before
 * the operations.
 */
export interface Body { readonly walls: Manifold; readonly inside: Manifold; readonly outsideMm3: number }

export interface ManifoldScope {
  readonly wasm: ManifoldToplevel;
  /** Registers a WASM object for deletion at the end of the scope and returns it */
  readonly keep: <T extends Deletable>(object: T) => T;
  /** The space enclosed by a mesh; `what` names it in the error for surfaces that are not closed */
  readonly space: (mesh: MeshData, what?: string) => Manifold;
  /** The same with the walls of its cavities outside of it, for results: take their surface with `meshOf` */
  readonly body: (mesh: MeshData, what?: string) => Body;
  /** What an operation makes of bodies */
  readonly apply: (bodies: Body[], run: (...solids: Manifold[]) => Manifold[]) => Body[];
  /** The surface of a body: with the walls outside, unless the result would be wrong with them */
  readonly meshOf: (body: Body) => MeshData;
  /** The surface a body is made from: the mesh without the walls inside that its parts have where they share space */
  readonly surface: (mesh: MeshData, what?: string) => MeshData;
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
  const spaces = new Map<MeshData, Manifold>();
  const space = (mesh: MeshData, what?: string): Manifold => {
    const made = spaces.get(mesh) ?? keep(toSpace(wasm, mesh, what));
    spaces.set(mesh, made);
    return made;
  };
  const scope: ManifoldScope = {
    wasm,
    keep,
    space,
    body: (mesh, what) => {
      const inside = space(mesh, what);
      const walls = isSpace(wasm, mesh, what) ? inside : keep(toManifold(wasm, mesh, what));
      return { inside, walls, outsideMm3: volumeOf(inside) - volumeOf(walls) };
    },
    apply: (bodies, run) => {
      const made = run(...bodies.map(({ inside }) => inside)).map(keep);
      const withWalls = bodies.every(({ walls, inside }) => walls === inside) ? made : run(...bodies.map(({ walls }) => walls)).map(keep);
      const outsideMm3 = bodies.reduce((sum, body) => sum + body.outsideMm3, 0);
      return made.map((inside, i) => ({ inside, walls: withWalls[i], outsideMm3 }));
    },
    meshOf: ({ walls, inside, outsideMm3 }) => {
      const mesh = fromManifold(walls);
      return walls === inside || keepsWalls(mesh, volumeOf(inside), outsideMm3, volumeOf(inside) - volumeOf(walls)) ? mesh : fromManifold(inside);
    },
    surface: (mesh, what) => shapesOf(wasm, mesh, what).surface,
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

/** Parts that share a thinner layer than this only touch: their corners are rounded. The server has the same limit (overlap.py) */
const TOUCHING_MM = 1e-3;

/** The surface a mesh becomes a solid with, and that of the space inside it. They are one and the same unless a cavity reaches out of the solid. */
interface Shapes { surface: MeshData; space: MeshData }
const shapes = new WeakMap<MeshData, Shapes>();

/**
 * Solid enclosed by a mesh. The caller deletes it. Every input triangle is a face of its own, so
 * the kernel never merges triangles of flat areas: the surface away from a cut stays as it is.
 *
 * The kernel counts space that parts of a surface share as often as they do, in volumes and in
 * results. So what they share is taken out first, see own-parts.ts. What a cavity has outside of the
 * solid stays: without it, there would be an opening that was not in the surface before. The kernel
 * subtracts that space, so measure amounts on `toSpace`.
 */
export const toManifold = (wasm: ManifoldToplevel, mesh: MeshData, what = 'This surface'): Manifold => solidOf(wasm, mesh, what, 'surface');

/** The space inside a mesh. Not for results: it is open where a cavity reaches out. The caller deletes it. */
export const toSpace = (wasm: ManifoldToplevel, mesh: MeshData, what = 'This surface'): Manifold => solidOf(wasm, mesh, what, 'space');

/** Whether both are the same */
export const isSpace = (wasm: ManifoldToplevel, mesh: MeshData, what?: string): boolean => {
  const { surface, space } = shapesOf(wasm, mesh, what);
  return surface === space;
};

export const volumeOf = (solid: Manifold): number => (solid.isEmpty() ? 0 : solid.volume());

/**
 * Whether a result can keep the walls that its cavities have outside, which enclosed `beforeMm3` and now `afterMm3`.
 * Not where the operation has reached them: it joins them to the outer wall, and the kernel would subtract what is left
 * between the two. Nothing but the place of such a wall tells it from a part that is inside out. So the result has to
 * measure right as well: where little is left of the solid around it, it would be taken for tissue.
 * A hole through both walls elsewhere makes one part of them that runs through itself. They stay, and a later operation
 * right at them counts too little.
 */
export function keepsWalls(mesh: MeshData, insideMm3: number, beforeMm3: number, afterMm3: number): boolean {
  if (Math.abs(afterMm3 - beforeMm3) > 0.01 || checkSolidity(mesh).problem) return false;
  return Math.abs((enclosedVolume(mesh) ?? 0) - insideMm3) <= Math.max(0.5, insideMm3 / 5000);
}

function solidOf(wasm: ManifoldToplevel, mesh: MeshData, what: string, which: keyof Shapes): Manifold {
  let manifold: Manifold;
  try {
    manifold = asManifold(wasm, shapesOf(wasm, mesh, what)[which]);
  } catch (error) {
    if (error instanceof wasm.ManifoldError) throw fromStatus(error.code, what);
    throw error;
  }
  if (!(manifold.volume() > 0)) {
    manifold.delete();
    throw new GeometryError('not_solid', `${what} encloses no volume.`);
  }
  return manifold;
}

function shapesOf(wasm: ManifoldToplevel, mesh: MeshData, what = 'This surface'): Shapes {
  const known = shapes.get(mesh);
  if (known) return known;
  const { closed, parts } = requireSolid(mesh, what);
  if (!areToldApart(closed, parts)) {
    throw new GeometryError('not_solid', `${what} has parts that overlap and share edges, and nothing in it tells them apart. Use Rebuild closed first.`);
  }
  const found: Shaped[] = [];
  const surface = withoutSharedSpace(closed, parts, (...meeting) => {
    found.push(shapeOf(wasm, ...meeting));
    return found.at(-1)!.surface;
  });
  // The same groups come in the same order
  const isSame = found.every((shape) => shape.surface === shape.space);
  const made = { surface, space: isSame ? surface : withoutSharedSpace(closed, parts, () => found.shift()!.space) };
  shapes.set(mesh, made);
  return made;
}

/** `runs` names the solid that triangles come from: the results of operations tell it as well */
export function asManifold(wasm: ManifoldToplevel, { positions, indices }: MeshData, runs?: { runIndex: Uint32Array; runOriginalID: Uint32Array }): Manifold {
  const faceID = new Uint32Array(indices.length / 3);
  for (let t = 0; t < faceID.length; t++) faceID[t] = t;
  return new wasm.Manifold(new wasm.Mesh({ numProp: 3, vertProperties: positions, triVerts: indices, faceID, ...(runs && { runIndex: runs.runIndex, runOriginalID: runs.runOriginalID }) }));
}

/** Both for parts that meet, null where they can stay as they are */
interface Shaped { surface: MeshData | null; space: MeshData | null }

/** See `SpaceOf` in own-parts.ts */
function shapeOf(wasm: ManifoldToplevel, solids: MeshData[], cavities: MeshData[], around: number): Shaped {
  // There can be hundreds of parts, and what is worked out on the way is as large as they are
  const live = new Set<Manifold>();
  const keep = (solid: Manifold): Manifold => {
    live.add(solid);
    return solid;
  };
  const drop = (...done: Manifold[]): void => {
    for (const solid of done) if (live.delete(solid)) solid.delete();
  };
  const union = (several: Manifold[]): Manifold => keep(wasm.Manifold.union(several));
  const onlyTouches = (volume: number, area: number): boolean => 2 * volume <= TOUCHING_MM * area;
  const both = (shape: MeshData): Shaped => ({ surface: shape, space: shape });

  /** Where at least one, two, three ... of them are, `most` at the most */
  const depthsOf = (meshes: MeshData[], most: number): Manifold[] => {
    if (meshes.length < 2) return meshes.map((mesh) => keep(asManifold(wasm, mesh)));
    const [a, b] = [meshes.slice(0, meshes.length >> 1), meshes.slice(meshes.length >> 1)].map((half) => depthsOf(half, most));
    const depths: Manifold[] = [];
    for (let n = 1; n <= Math.min(most, a.length + b.length); n++) {
      // So many of the first half and the rest of the others
      const ways: Manifold[] = [];
      for (let i = Math.max(0, n - b.length); i <= Math.min(n, a.length); i++) ways.push(i === 0 ? b[n - 1] : i === n ? a[n - 1] : keep(a[i - 1].intersect(b[n - i - 1])));
      const depth = union(ways);
      const isLast = depth.isEmpty();
      drop(...ways.filter((way) => !a.includes(way) && !b.includes(way)));
      if (isLast) break;
      depths.push(depth);
    }
    drop(...a, ...b);
    return depths;
  };
  /** Where at least one of the first is and at least `more` more of them than of the others */
  const excess = (first: Manifold[], others: Manifold[], more: number): Manifold => {
    const ways: Manifold[] = [];
    for (let n = Math.max(1, more); n <= first.length && n - more <= others.length; n++) ways.push(n - more < others.length ? keep(first[n - 1].subtract(others[n - more])) : first[n - 1]);
    const all = union(ways);
    all.isEmpty(); // works it out
    drop(...ways.filter((way) => !first.includes(way)));
    return all;
  };
  const touch = (solid: Manifold): boolean => onlyTouches(solid.volume(), solid.surfaceArea());

  const work = (): Shaped => {
    if (solids.length === 0 && around === 0) return { surface: null, space: null }; // no space that they could take anything off
    const one = around === 0 && cavities.length === 0 ? solids : around === 1 && solids.length === 0 ? cavities : null;
    if (one) {
      const each = one.map((mesh) => keep(asManifold(wasm, mesh)));
      const all = union(each);
      const [volume, area] = each.reduce(([v, a], part) => [v + part.volume(), a + part.surfaceArea()], [0, 0]);
      // What they share has no other walls than they have. Where it could be a thin layer all over them, it has to be looked at.
      if (!onlyTouches(volume - all.volume(), area)) return both(around ? turned(fromManifold(all)) : fromManifold(all));
      drop(all, ...each);
    }
    const within = depthsOf(solids, cavities.length + 2);
    const hollow = depthsOf(cavities, within.length + 1 + around);
    const isOnce = around < 2 && touch(excess(within, hollow, 2 - around));
    const isInside = touch(excess(hollow, within, 1 + around));
    if (isOnce && isInside) return { surface: null, space: null };
    if (around > 0) return both(turned(fromManifold(excess(hollow, within, around))));
    // The walls of the solids and of the cavities stay apart. Where a cavity reaches out, or lies flush with a wall, it would open the surface
    const surface = solids.length === 1 && cavities.length === 1 ? null : mergeMeshes([fromManifold(within[0]), turned(fromManifold(excess(hollow, within, 0)))]);
    const isOut = !isInside && !touch(keep(hollow[0].subtract(within[0])));
    return { surface, space: isOut ? fromManifold(excess(within, hollow, 1)) : surface };
  };
  try {
    const shape = work();
    drop(...live);
    return shape;
  } catch (error) {
    // After a crash the kernel is abandoned as a whole, see withManifold
    if (error instanceof wasm.ManifoldError) drop(...live);
    throw error;
  }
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
