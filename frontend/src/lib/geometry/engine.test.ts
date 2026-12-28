import { describe, expect, it } from 'vitest';
import { GeometryError, type GeometryApi, type Plane, type VoxelGrid } from './contract';
import { createGeometryEngine } from './engine';
import { emptyMesh, type MeshData } from './mesh';
import { mergeMeshes } from './parts';
import { solidProblems } from './testing/inspect';
import { box, brainlike, flipped, icosphere, sheet, soup, translated, tube, withoutFaces } from './testing/shapes';

const engine = createGeometryEngine();
const plane: Plane = { normal: [0, 0, 1], constant: -0.3 };
const grid: VoxelGrid = { dims: [12, 12, 12], worldFromVoxel: [[2, 0, 0, -11], [0, 2, 0, -11], [0, 0, 2, -11]] };
const other = icosphere(6, 4, [5, 0, 0]);

/** Every function that takes a mesh, with ordinary arguments */
const operations: Partial<Record<keyof GeometryApi, (mesh: MeshData) => Promise<unknown>>> = {
  checkSolid: (mesh) => engine.checkSolid(mesh),
  boolean: (mesh) => engine.boolean(mesh, other, 'subtract'),
  subtractTools: (mesh) => engine.subtractTools(mesh, [{ kind: 'capsule', a: [8, 0, 0], b: [4, 0, 0], radius: 2 }]),
  splitBySolid: (mesh) => engine.splitBySolid(mesh, other),
  splitByPlane: (mesh) => engine.splitByPlane(mesh, plane),
  carveBegin: async (mesh) => {
    const session = await engine.carveBegin(mesh);
    const result = await engine.carve(session, [{ kind: 'matchhead', a: [0, 0, 20], b: [0, 0, 7], radius: 2 }]);
    await engine.carveEnd(session);
    return result;
  },
  measure: (mesh) => engine.measure(mesh),
  quality: (mesh) => engine.quality(mesh, { selfIntersections: true }),
  deviation: (mesh) => engine.deviation(mesh, other),
  clearance: (mesh) => engine.clearance(mesh, translated(other, [20, 0, 0])),
  pathClearance: (mesh) => engine.pathClearance([[-20, 1, 2], [20, 3, 1]], mesh),
  pathInside: (mesh) => engine.pathInside([[-20, 1, 2], [20, 3, 1]], mesh),
  section: (mesh) => engine.section(mesh, plane),
  smooth: (mesh) => engine.smooth(mesh, { method: 'taubin', iterations: 5, strength: 0.8 }),
  simplify: (mesh) => engine.simplify(mesh, { targetTriangles: 60 }),
  remesh: (mesh) => engine.remesh(mesh, { edgeLengthMm: 2, iterations: 2 }),
  subdivide: (mesh) => engine.subdivide(mesh, { method: 'loop' }),
  repair: (mesh) => engine.repair(mesh, { fillHolesUpToPerimeterMm: 100 }),
  makeWatertight: (mesh) => engine.makeWatertight(mesh, { voxelMm: 1 }),
  fillHoles: (mesh) => engine.fillHoles(mesh),
  extrude: (mesh) => engine.extrude(mesh, { faces: Uint32Array.of(0, 1), distanceMm: 1 }),
  thicken: (mesh) => engine.thicken(mesh, { thicknessMm: 0.5 }),
  deleteFaces: (mesh) => engine.deleteFaces(mesh, Uint32Array.of(0)),
  extractFaces: (mesh) => engine.extractFaces(mesh, Uint32Array.of(0)),
  separate: (mesh) => engine.separate(mesh),
  merge: (mesh) => engine.merge([mesh, other]),
  maskFromMesh: (mesh) => engine.maskFromMesh(mesh, grid),
  encode: async (mesh) => engine.decode((await engine.encode(mesh)).slice().buffer as ArrayBuffer),
  lodIndices: (mesh) => engine.lodIndices(mesh, 50),
};

const ball = icosphere(10, 6);
const append = (mesh: MeshData, points: number[], triangles: number[]): MeshData => ({
  positions: Float32Array.of(...mesh.positions, ...points),
  indices: Uint32Array.of(...mesh.indices, ...triangles),
});
const count = ball.positions.length / 3;
const oddMeshes: Record<string, MeshData> = {
  empty: emptyMesh(),
  'vertices only': { positions: ball.positions, indices: new Uint32Array(0) },
  'one triangle': { positions: Float32Array.of(0, 0, 0, 5, 0, 0, 0, 5, 1), indices: Uint32Array.of(0, 1, 2) },
  'one flat triangle': { positions: Float32Array.of(0, 0, 0, 5, 0, 0, 10, 0, 0), indices: Uint32Array.of(0, 1, 2) },
  'a point': { positions: Float32Array.of(1, 1, 1, 1, 1, 1, 1, 1, 1), indices: Uint32Array.of(0, 1, 2, 0, 0, 0) },
  soup: soup(ball),
  'inside out': flipped(ball),
  holes: withoutFaces(ball, (t) => t % 50 < 3),
  sheet: sheet(20, 20, 6, 6),
  tube: tube(5, 20, 12, 8),
  'collapsed triangles': append(ball, [], [3, 3, 4, 5, 5, 5]),
  'a fin': append(ball, [0, 0, 25], [ball.indices[0], ball.indices[1], count]),
  'repeated triangles': append(ball, [], [...ball.indices.subarray(0, 9)]),
  'turned triangles': { positions: ball.positions, indices: ball.indices.map((v, c, all) => (c % 60 === 0 ? all[c + 1] : c % 60 === 1 ? all[c - 1] : v)) },
  'cubes sharing an edge': mergeMeshes([box([8, 8, 8], 2), translated(box([8, 8, 8], 2), [8, 8, 0])]),
  overlapping: mergeMeshes([ball, translated(ball, [6, 0, 0])]),
  'far away': translated(ball, [30000, 0, 0]),
  tiny: { positions: ball.positions.map((x) => x * 1e-5), indices: ball.indices },
};

function isFinite(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (ArrayBuffer.isView(value)) return (value as Float32Array).every(Number.isFinite);
  return !value || typeof value !== 'object' || Object.values(value).every(isFinite);
}
const isSame = (a: ArrayLike<number>, b: Float32Array | Uint32Array): boolean => a.length === b.length && b.every((x, i) => x === a[i]);

describe('createGeometryEngine', () => {
  it('offers every function of the contract', () => {
    const names = [...Object.keys(operations), 'toolMesh', 'carve', 'carveEnd', 'meshFromMask', 'decode'];
    expect(Object.keys(engine).sort()).toEqual(names.sort());
  });
  it('either works or explains the problem, whatever the mesh', async () => {
    for (const [description, mesh] of Object.entries(oddMeshes)) {
      const copy = { positions: mesh.positions.slice(), indices: mesh.indices.slice() };
      for (const [name, run] of Object.entries(operations)) {
        const label = `${name} of ${description}`;
        try {
          expect(isFinite(await run(mesh)), label).toBe(true);
        } catch (error) {
          expect(error, `${label}: ${(error as Error).stack}`).toBeInstanceOf(GeometryError);
          const { code, message } = error as GeometryError;
          expect(code, `${label}: ${message}`).not.toBe('internal');
          expect(message).toMatch(/^[A-Z].*\.$/s);
        }
        expect(isSame(mesh.positions, copy.positions) && isSame(mesh.indices, copy.indices), label).toBe(true);
      }
    }
    // Every operation on every odd mesh: seconds on a free machine, far more on a busy one.
  }, 120_000);
  it('rejects meshes that are not meshes', async () => {
    const wrong: MeshData[] = [
      { positions: Float32Array.of(0, 0, NaN, 1, 0, 0, 0, 1, 0), indices: Uint32Array.of(0, 1, 2) },
      { positions: Float32Array.of(0, 0, 0, 1, 0, 0), indices: Uint32Array.of(0, 1, 2) },
      { positions: Float32Array.of(0, 0, 0, 1), indices: new Uint32Array(0) },
    ];
    for (const mesh of wrong) for (const run of Object.values(operations)) await expect(run(mesh)).rejects.toMatchObject({ code: 'invalid_input' });
  });
  it('hands solids from one operation to the next', async () => {
    // a craniotomy in small: flap, shell, repair and everything on top of each other's results
    const head = brainlike(30, 16);
    const { inside: flap, outside: rest } = await engine.splitBySolid(head, await engine.toolMesh({ kind: 'frustum', a: [0, 0, 60], b: [0, 0, 15], radiusA: 12, radiusB: 10 }));
    const smooth = await engine.smooth(rest, { method: 'taubin', iterations: 10, strength: 0.5 });
    const { mesh: even } = await engine.remesh(smooth, { edgeLengthMm: 2.5 });
    const { mesh: light } = await engine.simplify(even, { toleranceMm: 0.1 });
    const drilled = await engine.subtractTools(light, [{ kind: 'capsule', a: [0, 0, 16], b: [0, 0, -10], radius: 3 }]);
    const shell = await engine.thicken(flap, { thicknessMm: 1 });
    const both = await engine.boolean(drilled.mesh, shell, 'union');
    for (const mesh of [flap, rest, smooth, even, light, drilled.mesh, shell, both]) expect(solidProblems(mesh)).toEqual([]);
    const volumes = await Promise.all([head, flap, rest].map(async (mesh) => (await engine.measure(mesh)).volumeMm3!));
    expect(volumes[1] + volumes[2]).toBeCloseTo(volumes[0], 0);
  });
});
