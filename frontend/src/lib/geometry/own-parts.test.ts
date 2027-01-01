import { describe, expect, it } from 'vitest';
import { checkSolidity, closedForm, signedVolume } from './audit';
import { treeOf } from './bvh';
import type { ToolSolid } from './contract';
import { booleanMeshes, splitByPlane, splitBySolid, subtractTools } from './cut';
import { windingNumber } from './intersections';
import { fromManifold, loadManifold, toManifold, toSpace } from './manifold';
import { measureMesh } from './measure';
import type { MeshData, Vec3 } from './mesh';
import { measureParts } from './outward';
import { withoutSharedSpace } from './own-parts';
import { mergeMeshes } from './parts';
import { repairMesh } from './repair';
import { demonstrationHead } from './testing/head';
import { box, flipped, icosphere, randomizer, translated, tube, warped } from './testing/shapes';
import { makeWatertight } from './watertight';
import { weldExact } from './weld';

const cube = box([20, 20, 20]);
/** 12,000 mm³, of which the two share 4,000 */
const halfway = mergeMeshes([cube, translated(cube, [10, 0, 0])]);
const far = box([4, 4, 4], 1, [0, 60, 0]);
/** The surface a mesh becomes a solid with, or that of the space inside it */
const solidOf = async (mesh: MeshData, make = toManifold): Promise<MeshData> => {
  const solid = make(await loadManifold(), mesh);
  try {
    return fromManifold(solid);
  } finally {
    solid.delete();
  }
};
/** The corners of each triangle as text, to compare them exactly */
const triangles = ({ positions, indices }: MeshData): string[] =>
  Array.from({ length: indices.length / 3 }, (_, t) => {
    const corners = [0, 1, 2].map((c) => positions.subarray(3 * indices[3 * t + c], 3 * indices[3 * t + c] + 3).join());
    const first = corners.indexOf(corners.toSorted()[0]);
    return [...corners.slice(first), ...corners.slice(0, first)].join(' ');
  });
const share = (surface: MeshData): boolean => withoutSharedSpace(surface, measureParts(surface), () => surface) !== surface;

describe('operations on a surface whose parts share space', () => {
  it('count it once', async () => {
    expect(signedVolume(await solidOf(halfway))).toBeCloseTo(12_000, 2);
    expect(signedVolume(await booleanMeshes(halfway, far, 'union'))).toBeCloseTo(12_064, 2);
    // Half of this one is in the space that the two share
    const tool = box([8, 8, 10], 1, [5, 0, 10]);
    expect(signedVolume(await booleanMeshes(halfway, tool, 'subtract'))).toBeCloseTo(11_680, 2);
    expect(signedVolume(await booleanMeshes(halfway, tool, 'intersect'))).toBeCloseTo(320, 2);
    expect(signedVolume(await booleanMeshes(far, halfway, 'union'))).toBeCloseTo(12_064, 2);
    const { mesh, removedMm3 } = await subtractTools(halfway, [{ kind: 'capsule', a: [5, 0, 10], b: [5, 0, 10], radius: 4 }]);
    expect(removedMm3).toBeCloseTo((2 / 3) * Math.PI * 64, 0);
    expect(signedVolume(mesh) + removedMm3).toBeCloseTo(12_000, 2);
  });

  it('leave the triangles of all other parts as they are', async () => {
    const other = icosphere(6, 8, [0, 0, 40]);
    const shell = [icosphere(9, 8, [0, 40, 0]), flipped(icosphere(5, 6, [0, 40, 0])), icosphere(3, 4, [0, 40, 0])];
    const result = new Set(triangles(await solidOf(mergeMeshes([other, halfway, ...shell]))));
    for (const part of [other, ...shell]) for (const triangle of triangles(part)) expect(result.has(triangle)).toBe(true);
  });

  it('keep each cavity with the solid around it', async () => {
    const shell = (x: number): MeshData[] => [icosphere(10, 12, [x, 0, 0]), flipped(icosphere(7, 10, [x, 0, 0]))];
    const walls = await booleanMeshes(mergeMeshes(shell(0)), mergeMeshes(shell(6)), 'union');
    const solid = await solidOf(mergeMeshes([...shell(0), ...shell(6)]));
    expect(signedVolume(solid)).toBeCloseTo(signedVolume(walls), 2);
    // More than in one shell, and the hollow of each ends at the wall of the other
    expect(signedVolume(solid)).toBeGreaterThan(1.3 * signedVolume(mergeMeshes(shell(0))));
  });

  it.each<[string, number, MeshData[]]>([
    ['overlap', 6500, [cube, flipped(box([10, 10, 10], 1, [-2, 0, 0])), flipped(box([10, 10, 10], 1, [3, 0, 0]))]],
    ['reach out of the solid', 7200, [cube, flipped(box([10, 10, 10], 1, [7, 0, 0]))]],
    ['are filled by another solid', 8000, [cube, flipped(box([10, 10, 10])), box([12, 12, 12])]],
    // What is in both solids is left where one of the cavities is, and gone where both are
    ['overlap in two solids that do', 12_000 - 1200 - 100, [halfway, flipped(box([10, 10, 10], 1, [-3, 0, 0])), flipped(box([10, 10, 10], 1, [-3, 5, 0]))]],
  ])('are exact where cavities %s', async (_which, space, parts) => {
    const surface = mergeMeshes(parts);
    expect(signedVolume(await solidOf(surface, toSpace))).toBeCloseTo(space, 1);
    for (const same of [surface, await solidOf(surface)]) expect(measureMesh(same).volumeMm3! / space).toBeCloseTo(1, 2);
  });

  it('do without a solid that lies in another one, and keep one in a cavity', async () => {
    const inner = icosphere(4, 6);
    expect(triangles(await solidOf(mergeMeshes([cube, inner])))).toHaveLength(12);
    const nested = mergeMeshes([cube, flipped(box([12, 12, 12])), inner]);
    expect(share(nested)).toBe(false);
    expect(signedVolume(await solidOf(nested))).toBeCloseTo(signedVolume(nested), 2);
  });

  it('agree at every point with how often the parts go around it', async () => {
    const random = randomizer(3);
    const near = (size: number): number => 2 * (random() - 0.5) * size;
    let sharing = 0;
    let reaching = 0;
    for (let n = 0; n < 60; n++) {
      // In every other case walls and edges coincide
      const at = (x: number, y: number, z: number): Vec3 => [x, y, z].map((v) => (n % 2 ? v : Math.round(v))) as Vec3;
      const shape = (size: number, center: Vec3): MeshData =>
        random() < 0.6 ? box(at(size, size * (0.7 + random()), size), 1 + Math.floor(2 * random()), center) : icosphere(0.6 * size, 4, center);
      const solids = [shape(20, [0, 0, 0])];
      const cavities: MeshData[] = [];
      if (random() < 0.7) solids.push(shape(20, at(near(14), near(6), near(6))));
      for (let k = Math.floor(3 * random()); k > 0; k--) cavities.push(flipped(shape(6, at(near(5), near(5), near(5)))));
      if (n % 3 === 0) cavities.push(flipped(box([6, 6, 6], 1, at(-8.2 + near(0.4), near(4), near(4))))); // reaches out on the left
      if (random() < 0.5) solids.push(shape(4, at(near(9), near(9), near(9))));
      const surface = mergeMeshes([...solids, ...cavities]);
      if (!checkSolidity(surface).solid) continue; // a cavity that is mostly outside is a part that is inside out
      if (share(surface)) sharing++;
      const [before, filled, after, space] = [surface, mergeMeshes(solids), await solidOf(surface), await solidOf(surface, toSpace)].map(treeOf);
      for (let i = 0; i < 100; i++) {
        const point: Vec3 = i % 4 ? [near(26), near(20), near(20)] : [near(2) - 11, near(8), near(8)];
        const times = windingNumber(before, ...point);
        const where = `${n}: ${point.join()}`;
        expect(windingNumber(space, ...point), where).toBe(Number(times > 0));
        // What a cavity has outside of all solids stays as it is in the surface
        const outside = times < 0 && windingNumber(filled, ...point) === 0;
        if (outside) reaching++;
        expect(windingNumber(after, ...point), where).toBe(outside ? -1 : Number(times > 0));
      }
    }
    expect(sharing).toBeGreaterThan(30);
    expect(reaching).toBeGreaterThan(5);
  });

  it('change nothing on the other side of a skull whose inner surface reaches out there, and measure what they remove', async () => {
    const inner = flipped(icosphere(75, 30, [10.3, 0, 0]));
    const skull = mergeMeshes([icosphere(85, 30), inner]);
    const at: Vec3 = [-85, 0, 0];
    const { mesh, removedMm3 } = await subtractTools(skull, [{ kind: 'capsule', a: at, b: at, radius: 5 }]);
    const after = new Set(triangles(mesh));
    const gone = triangles(skull).filter((triangle) => !after.has(triangle));
    expect(gone.length).toBeGreaterThan(0);
    for (const corners of gone) expect(corners.split(' ').some((corner) => Math.hypot(...corner.split(',').map((v, k) => Number(v) - at[k])) < 12)).toBe(true);
    expect((measureMesh(skull).volumeMm3! - measureMesh(mesh).volumeMm3!) / removedMm3).toBeCloseTo(1, 1);
    // Where it reaches out there is no bone that a tool could remove
    const there: ToolSolid = { kind: 'capsule', a: [85.15, 0, 0], b: [85.15, 0, 0], radius: 0.1 };
    await expect(subtractTools(skull, [there])).rejects.toThrow('does not touch this object');
    const wide = await subtractTools(skull, [{ ...there, radius: 30 }]);
    const wall = await subtractTools(mergeMeshes([icosphere(85, 30)]), [{ ...there, radius: 30 }]);
    expect(wide.removedMm3).toBeGreaterThan(0);
    expect(wide.removedMm3).toBeLessThan(wall.removedMm3);
  });

  it.each([0.3, 2])('find nothing outside of a skull whose inner wall lies %s mm out of the outer one', async (out) => {
    const [outer, inner] = [icosphere(85, 16), icosphere(75, 16, [10 + out, 0, 0])];
    const skull = mergeMeshes([outer, flipped(inner)]);
    // The same bone as a single part, open where the inner wall lies outside
    const open = await booleanMeshes(outer, inner, 'subtract');
    const [lens, near, opposite] = [icosphere(25, 10, [80, 30, 0]), icosphere(20, 10, [85, 0, 0]), icosphere(20, 10, [-80, 30, 0])];
    const cut = async (bone: MeshData, x: number): Promise<MeshData[]> => {
      const { front, back } = await splitByPlane(bone, { normal: [1, 0, 0], constant: -x });
      return [front, back];
    };
    const split = async (bone: MeshData, shape: MeshData): Promise<MeshData[]> => {
      const { inside, outside } = await splitBySolid(bone, shape);
      return [inside, outside];
    };
    const operations: ((bone: MeshData) => Promise<MeshData[]>)[] = [
      ...[0, 60, 75, 80, 84].map((x) => (bone: MeshData) => cut(bone, x)),
      ...[lens, near, opposite].flatMap((shape) => [
        (bone: MeshData) => split(bone, shape),
        ...(['union', 'subtract', 'intersect'] as const).map((operation) => async (bone: MeshData) => [await booleanMeshes(bone, shape, operation)]),
        async (bone: MeshData) => [(await subtractTools(bone, [{ kind: 'mesh', mesh: shape }])).mesh],
      ]),
    ];
    let refused = 0;
    for (const [i, run] of operations.entries()) {
      const right = await run(open).catch((error: Error) => error.message);
      const results = await run(skull).catch((error: Error) => error.message);
      if (typeof right === 'string' || typeof results === 'string') {
        expect(results, String(i)).toBe(right);
        refused++;
        continue;
      }
      results.forEach((result, k) => {
        expect(checkSolidity(result).problem, `${i}, ${k}`).toBeNull();
        expect(Math.abs(measureMesh(result).volumeMm3! - signedVolume(right[k])), `${i}, ${k}`).toBeLessThan(Math.max(1, signedVolume(right[k]) * 3e-4));
      });
    }
    // The further the inner wall lies outside, the less bone is there
    expect(refused).toBe(out < 1 ? 1 : 7);
  });

  it('leave what the next one needs where they cut through the edge of a place without bone', async () => {
    const [outer, inner] = [icosphere(85, 16), icosphere(75, 16, [0, 0, 11])];
    let [skull, open] = [mergeMeshes([outer, flipped(inner)]), await booleanMeshes(outer, inner, 'subtract')];
    // The two walls cross 23 degrees from the top
    const edge = (turn: number, degrees = 23): Vec3 => {
      const angle = (degrees * Math.PI) / 180;
      return [85 * Math.sin(angle) * Math.cos(turn), 85 * Math.sin(angle) * Math.sin(turn), 85 * Math.cos(angle)];
    };
    for (const [at, radius] of [[edge(0), 4], [edge(0.4), 4], [edge(1, 12), 20], [edge(2, 28), 6]] as const) {
      const tool: ToolSolid = { kind: 'capsule', a: at, b: at, radius };
      const [result, right] = [await subtractTools(skull, [tool]), await subtractTools(open, [tool])];
      expect(right.removedMm3).toBeGreaterThan(1);
      expect(result.removedMm3).toBeCloseTo(right.removedMm3, 2);
      [skull, open] = [result.mesh, right.mesh];
    }
    expect(signedVolume(await solidOf(skull, toSpace))).toBeCloseTo(signedVolume(open), 0);
  });

  it('leave a solid that measures right also where they cut far from a cavity that reaches out', async () => {
    const turnedBy17 = (mesh: MeshData): MeshData => warped(mesh, (x, y, z) => [Math.cos(0.3) * x - Math.sin(0.3) * y, Math.sin(0.3) * x + Math.cos(0.3) * y, z]);
    const cells = ([x, y, z]: Vec3, [a, b, c]: Vec3): MeshData => box([2 * a, 2 * b, 2 * c], 1, [2 * x + a, 2 * y + b, 2 * z + c]);
    const bite = (mesh: MeshData, at: Vec3, radius: number): Promise<MeshData> => subtractTools(mesh, [{ kind: 'capsule', a: at, b: at, radius }]).then((after) => after.mesh);
    const checked = async (result: Promise<MeshData>, mm3: number): Promise<void> => {
      const mesh = await result;
      expect(checkSolidity(mesh).problem).toBeNull();
      expect(measureMesh(mesh).volumeMm3! / mm3).toBeCloseTo(1, 3);
    };
    const [one, other, hollow] = [icosphere(15, 12), icosphere(11.04, 10, [4.85, -3.85, 3.94]), icosphere(6.38, 8, [7.62, 3.71, 6.23])];
    // What is in both balls is not hollow
    const left = await booleanMeshes(await booleanMeshes(await booleanMeshes(one, other, 'union'), hollow, 'subtract'), await booleanMeshes(one, other, 'intersect'), 'union');
    await checked(bite(mergeMeshes([one, other, flipped(hollow)]), [-15, 0, 0], 2.5), signedVolume(await bite(left, [-15, 0, 0], 2.5)));
    // A recess 1 mm deep, of which 0.3 mm are outside
    const block = mergeMeshes([box([40, 40, 40]), flipped(box([20, 20, 1], 1, [0, 0, -19.8]))]);
    await checked(bite(turnedBy17(block), [0, 0, 20], 3), 64_000 - 280 - (2 / 3) * Math.PI * 27);
    const boxes = [cells([1, 1, 3], [7, 2, 2]), cells([3, 0, 2], [5, 4, 6]), flipped(cells([6, 0, 3], [3, 3, 1]))];
    await checked(booleanMeshes(mergeMeshes(boxes), far, 'union'), 126 * 8 + 64);
  });

  it('open no wall that a cavity lies flush with, also where cavities overlap there', async () => {
    const block = box([40, 40, 40], 2);
    const side = (mesh: MeshData): number => triangles(mesh).filter((corners) => corners.split(' ').every((corner) => corner.startsWith('20,'))).length;
    const front: ToolSolid = { kind: 'capsule', a: [-20, 0, 0], b: [-20, 0, 0], radius: 4 };
    const taken = (await subtractTools(block, [front])).removedMm3;
    for (const cavities of [[box([6, 20, 20], 1, [17, 0, 0])], [box([6, 20, 20], 1, [17, -4, 0]), box([6, 20, 20], 1, [17, 4, 0])], [box([6, 20, 20], 1, [17.5, -4, 0]), box([6, 20, 20], 1, [17, 4, 0])]]) {
      const surface = mergeMeshes([block, ...cavities.map(flipped)]);
      const { mesh, removedMm3 } = await subtractTools(surface, [front]);
      expect(removedMm3).toBeCloseTo(taken, 3);
      const outer = triangles(block).filter((corners) => corners.split(' ').every((corner) => corner.startsWith('20,')));
      const kept = new Set(triangles(mesh));
      expect(outer.length).toBeGreaterThan(0);
      expect(outer.every((corners) => kept.has(corners))).toBe(true);
      expect(side(mesh)).toBeGreaterThanOrEqual(outer.length);
    }
  });

  it('take little longer for a tree of hundreds of tubes than the kernel needs to unite them', async () => {
    const random = randomizer(5);
    const tubes = Array.from({ length: 200 }, (_, i) => translated(tube(2 + 2 * random(), 40, 24, 5, true), [(i % 20) * 4, Math.floor(i / 20) * 4, 20 * random()]));
    const tree = mergeMeshes(tubes);
    const wasm = await loadManifold();
    // By processor time: other programs run on the same machine
    const timed = <T,>(run: () => T): [T, number] => {
      const began = process.cpuUsage();
      const result = run();
      const { user, system } = process.cpuUsage(began);
      return [result, user + system];
    };
    const each = tubes.map((one) => toManifold(wasm, one));
    const [united, alone] = timed(() => {
      const all = wasm.Manifold.union(each);
      all.volume();
      return all;
    });
    const [solid, took] = timed(() => toManifold(wasm, tree));
    expect(solid.volume() / united.volume()).toBeCloseTo(1, 5);
    for (const made of [solid, united, ...each]) made.delete();
    expect(took / alone).toBeLessThan(5);
  });
});

describe('solids of one file that share space and edges', () => {
  /** The surface of cubes of 4 mm on one grid */
  const onGrid = (...cubes: Vec3[]): MeshData => {
    const filled = new Set(cubes.map(String));
    const corners = cubes.flatMap((cube) => [0, 1, 2].flatMap((axis) => [0, 1].flatMap((side) => {
      if (filled.has(cube.map((v, k) => (k === axis ? v + 2 * side - 1 : v)).join())) return [];
      const at = (u: number, v: number): Vec3 => [0, 1, 2].map((k) => 4 * (cube[k] + (k === axis ? side : k === (axis + 1) % 3 ? u : v))) as Vec3;
      return side ? [at(0, 0), at(1, 0), at(1, 1), at(0, 0), at(1, 1), at(0, 1)] : [at(0, 0), at(1, 1), at(1, 0), at(0, 0), at(0, 1), at(1, 1)];
    })));
    return weldExact({ positions: Float32Array.from(corners.flat()), indices: Uint32Array.from(corners, (_, i) => i) });
  };
  const bar = onGrid(...[0, 1, 2, 3, 4, 5, 6].map((x): Vec3 => [x, 1, 1]));
  // One leg goes around the bar along lines of the grid. The other one is a little beside them.
  const legs = warped(onGrid(...[1, 5].flatMap((x) => [0, 1, 2].flatMap((y) => [0, 1, 2].map((z): Vec3 => [x, y, z]))), ...[2, 3, 4].map((x): Vec3 => [x, 0, 3]), [1, 0, 3], [5, 0, 3]), (x, y, z) => (x > 16 ? [x + 0.7, y + 0.4, z + 0.3] : [x, y, z]));
  const file = weldExact(mergeMeshes([bar, legs]));
  const space = signedVolume(bar) + signedVolume(legs) - 2 * 64;
  const inOrderOf = (seed: number, { positions, indices } = file): MeshData => {
    const random = randomizer(seed);
    const order = Array.from({ length: indices.length / 3 }, (_, t) => ({ t, at: random() })).sort((a, b) => a.at - b.at);
    return { positions, indices: Uint32Array.from(order.flatMap(({ t }) => [...indices.subarray(3 * t, 3 * t + 3)])) };
  };

  it('are parts of their own, and what they share counts once', async () => {
    expect(file.positions.length).toBeLessThan(bar.positions.length + legs.positions.length);
    const sizes = [...measureParts(file).volume];
    expect(sizes).toHaveLength(2);
    expect(sizes[0]).toBeCloseTo(signedVolume(bar), 3);
    for (const surface of [file, repairMesh(file).mesh]) {
      expect(signedVolume(await solidOf(surface))).toBeCloseTo(space, 2);
      const { mesh, removedMm3 } = await subtractTools(surface, [{ kind: 'frustum', a: [-5, 6, 6], b: [35, 6, 6], radiusA: 1, radiusB: 1 }]);
      expect(removedMm3 / (Math.PI * 28)).toBeCloseTo(1, 1);
      expect(signedVolume(mesh) + removedMm3).toBeCloseTo(space, 2);
    }
  });

  it('are refused where nothing tells which triangles belong together, and never counted twice', async () => {
    let refused = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const surface = inOrderOf(seed);
      const { mesh, report } = repairMesh(surface);
      if (!report.notToldApart) {
        for (const told of [surface, mesh]) expect(signedVolume(await solidOf(told)), String(seed)).toBeCloseTo(space, 2);
        continue;
      }
      refused++;
      expect(mesh).toBe(surface);
      await expect(solidOf(surface)).rejects.toThrow('overlap and share edges, and nothing in it tells them apart. Use Rebuild closed');
      // The way out that the message names
      if (refused === 1) expect(signedVolume(await solidOf(makeWatertight(surface, { voxelMm: 0.5 }).mesh)) / space).toBeCloseTo(1, 1);
    }
    expect(refused).toBeGreaterThan(0);
    expect(refused).toBeLessThan(12);
  });

  it('are told apart from the cavity of another one, or refused', async () => {
    const block = (from: Vec3, to: Vec3): Vec3[] => {
      const cells: Vec3[] = [];
      for (let x = from[0]; x < to[0]; x++) for (let y = from[1]; y < to[1]; y++) for (let z = from[2]; z < to[2]; z++) cells.push([x, y, z]);
      return cells;
    };
    // A cavity of three cells. The other solid runs through the middle of it
    const first = block([0, 0, 0], [7, 5, 5]).filter((cell) => !['2,2,2', '3,2,2', '4,2,2'].includes(cell.join()));
    const hollow = weldExact(mergeMeshes([onGrid(...first), onGrid(...block([3, 1, 1], [4, 4, 8]))]));
    let [told, refused] = [0, 0];
    for (let seed = 1; seed <= 24; seed++) {
      const surface = inOrderOf(seed, hollow);
      const solid = await solidOf(surface).catch((error: Error) => error.message);
      if (typeof solid === 'string') {
        expect(solid, String(seed)).toContain('nothing in it tells them apart. Use Rebuild closed');
        refused++;
        continue;
      }
      told++;
      expect(signedVolume(solid), String(seed)).toBeCloseTo((173 + 9) * 64, 2);
      const { removedMm3 } = await subtractTools(surface, [{ kind: 'frustum', a: [-1, 10, 10], b: [29, 10, 10], radiusA: 1, radiusB: 1 }]);
      expect(removedMm3 / (20 * Math.PI), String(seed)).toBeCloseTo(1, 1);
    }
    expect(told).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(0);
  });
});

describe('a surface whose parts share nothing', () => {
  const turnedBy = (mesh: MeshData): MeshData => warped(mesh, (x, y, z) => [0.8 * x - 0.6 * y + 90, 0.48 * x + 0.64 * y - 0.6 * z - 70, 0.36 * x + 0.48 * y + 0.8 * z + 60]);
  const wall = [cube, box([20, 20, 20], 3, [20, 0, 0]), box([8, 7, 20], 2, [0, 13.5, 0])];

  it.each<[string, MeshData]>([
    ['with parts side by side', mergeMeshes([cube, translated(cube, [25, 3, 0])])],
    ['with parts that share a wall', mergeMeshes(wall)],
    ['with parts that share a wall, with rounded corners', turnedBy(mergeMeshes(wall))],
    ['with parts that share corners and edges', weldExact(mergeMeshes([cube, translated(cube, [20, 20, 0]), translated(cube, [20, -20, 20])]))],
    ['with a cavity flush with its side', mergeMeshes([cube, flipped(box([10, 10, 4], 1, [0, 0, 8]))])],
    ['with cavities and what is in them', mergeMeshes([icosphere(10, 12), flipped(icosphere(7, 10)), icosphere(3, 8, [2, 0, 0])])],
    ['of a single part that runs into itself, which nobody looks for', warped(tube(3, 60, 24, 60, true), (x, y, z) => [(8 + x) * Math.cos(z / 8), (8 + x) * Math.sin(z / 8), -y])],
  ])('stays as it is %s', async (_which, surface) => {
    const looked: number[] = [];
    const wasm = await loadManifold();
    const solid = toManifold(wasm, surface);
    expect(solid.numTri()).toBe(surface.indices.length / 3);
    expect(solid.volume()).toBeCloseTo(signedVolume(surface), 2);
    solid.delete();
    expect(withoutSharedSpace(surface, measureParts(surface), (...parts) => (looked.push(parts.length), null))).toBe(surface);
  });

  it('stays as it is in every surface of the demonstration head, triangle for triangle, away from a cut too', async () => {
    const head = demonstrationHead();
    for (const [key, surface] of head) {
      const closed = closedForm(surface)!;
      expect(share(closed), key).toBe(false);
    }
    const skull = head.get('skull')!;
    const at = [...skull.positions.subarray(0, 3)] as Vec3;
    const { mesh, removedMm3 } = await subtractTools(skull, [{ kind: 'capsule', a: at, b: at, radius: 5 }]);
    expect(removedMm3).toBeGreaterThan(50);
    const after = new Set(triangles(mesh));
    const closed = closedForm(skull)!;
    const { ofTriangle, volume } = measureParts(closed);
    // The kernel drops flat pairs of triangles, which enclose nothing.
    const gone = triangles(closed).filter((triangle, t) => !after.has(triangle) && Math.abs(volume[ofTriangle[t]]) > 1);
    expect(gone.length).toBeGreaterThan(0);
    for (const corners of gone) expect(corners.split(' ').some((corner) => Math.hypot(...corner.split(',').map((v, k) => Number(v) - at[k])) < 20)).toBe(true);
  });

  it('is looked at once, however often it becomes a solid', async () => {
    const wasm = await loadManifold();
    const surface = mergeMeshes([halfway, icosphere(5, 30, [0, 50, 0])]);
    const first = toManifold(wasm, surface);
    // What the two share does not come back with the second one, nor after the first is gone
    first.delete();
    const second = toManifold(wasm, surface);
    expect(second.volume()).toBeCloseTo(12_000 + signedVolume(icosphere(5, 30)), 1);
    second.delete();
  });
});
