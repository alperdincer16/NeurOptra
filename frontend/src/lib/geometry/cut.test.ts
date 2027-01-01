import { describe, expect, it } from 'vitest';
import type { ToolSolid } from './contract';
import { createGeometryEngine } from './engine';
import { emptyMesh, type MeshData, type Vec3 } from './mesh';
import { mergeMeshes } from './parts';
import { inspect, solidProblems } from './testing/inspect';
import { box, brainlike, flipped, icosphere, randomizer, sheet, soup, torus, translated, tube, warped, withoutFaces } from './testing/shapes';
import { weldExact } from './weld';

const engine = createGeometryEngine();
const volume = (mesh: MeshData): number => inspect(mesh).volume;
const ballVolume = (r: number): number => (4 / 3) * Math.PI * r ** 3;
const ONE_TURNED = 'has a part that is inside out, or a cavity that lies largely outside. If it is a part, use Repair to turn it the right way.';

describe('boolean', () => {
  it('gives the known volumes of two overlapping cubes', async () => {
    const a = box([2, 2, 2]);
    const b = box([2, 2, 2], 1, [1, 1, 1]);
    const [union, difference, common] = await Promise.all(
      (['union', 'subtract', 'intersect'] as const).map((operation) => engine.boolean(a, b, operation)),
    );
    expect(volume(union)).toBeCloseTo(15, 5);
    expect(volume(difference)).toBeCloseTo(7, 5);
    expect(volume(common)).toBeCloseTo(1, 5);
    for (const mesh of [union, difference, common]) expect(solidProblems(mesh)).toEqual([]);
  });

  it('conserves volume for random pairs: |a| + |b| = |a or b| + |a and b|', async () => {
    const random = randomizer(11);
    for (let i = 0; i < 12; i++) {
      const a = brainlike(20 + 10 * random(), 10 + i, i + 1, 0.1);
      const offset: Vec3 = [20 * random() - 10, 20 * random() - 10, 20 * random() - 10];
      const b = i % 3 === 0 ? translated(torus(18, 6, 40, 20), offset) : translated(brainlike(18, 12, i + 50, 0.1), offset);
      const [va, vb] = [volume(a), volume(b)];
      const union = await engine.boolean(a, b, 'union');
      const common = await engine.boolean(a, b, 'intersect');
      const rest = await engine.boolean(a, b, 'subtract');
      expect((volume(union) + volume(common)) / (va + vb)).toBeCloseTo(1, 5);
      expect((volume(rest) + volume(common)) / va).toBeCloseTo(1, 5);
      for (const mesh of [union, common, rest]) expect(solidProblems(mesh)).toEqual([]);
    }
  });

  it('leaves the surface away from the cut untouched, also where it is flat', async () => {
    const target = box([40, 40, 40], 20);
    const result = await engine.boolean(target, icosphere(4, 6, [0, 0, 20]), 'subtract');
    const key = (mesh: MeshData, c: number): string =>
      [0, 1, 2].map((k) => mesh.positions.subarray(3 * mesh.indices[c + k], 3 * mesh.indices[c + k] + 3).join()).sort().join('|');
    const kept = new Set(Array.from({ length: result.indices.length / 3 }, (_, t) => key(result, 3 * t)));
    let far = 0;
    for (let c = 0; c < target.indices.length; c += 3) {
      const corners = [0, 1, 2].map((k) => target.positions.subarray(3 * target.indices[c + k], 3 * target.indices[c + k] + 3));
      if (corners.some((p) => Math.hypot(p[0], p[1], p[2] - 20) < 6)) continue;
      far++;
      expect(kept.has(key(target, c))).toBe(true);
    }
    expect(far).toBeGreaterThan(4000);
  });

  it('reports objects that do not meet', async () => {
    const a = box([1, 1, 1]);
    const b = box([1, 1, 1], 1, [5, 0, 0]);
    await expect(engine.boolean(a, b, 'intersect')).rejects.toMatchObject({ code: 'empty_result', message: /do not overlap/ });
    await expect(engine.boolean(a, b, 'subtract')).rejects.toMatchObject({ code: 'empty_result', message: /nothing was removed/ });
    await expect(engine.boolean(a, box([3, 3, 3]), 'subtract')).rejects.toMatchObject({ code: 'empty_result', message: /Nothing would be left/ });
    expect(volume(await engine.boolean(a, b, 'union'))).toBeCloseTo(2, 5);
  });

  it('names the object and the reason when a surface is not solid', async () => {
    const good = icosphere(5, 4);
    const holes = withoutFaces(good, (t) => t === 5 || t === 100 || t === 200);
    await expect(engine.boolean(good, holes, 'subtract')).rejects.toMatchObject({
      code: 'not_solid',
      message: 'The second object has 3 holes. Use Repair > Fill holes first.',
    });
    await expect(engine.boolean(sheet(5, 5, 2, 2), good, 'union')).rejects.toMatchObject({ code: 'not_solid', message: /^The first object has 1 hole\./ });
    await expect(engine.boolean(flipped(good), good, 'union')).rejects.toMatchObject({ code: 'not_solid', message: /inside out/ });
    await expect(engine.boolean(emptyMesh(), good, 'union')).rejects.toMatchObject({ code: 'not_solid', message: /empty/ });
  });

  it('accepts triangle soups whose corners coincide exactly', async () => {
    const result = await engine.boolean(soup(icosphere(5, 5)), icosphere(3, 5, [5, 0, 0]), 'subtract');
    expect(solidProblems(result)).toEqual([]);
  });

  it('does not modify its inputs', async () => {
    const a = brainlike(20, 12);
    const b = icosphere(8, 8, [18, 0, 0]);
    const copies = [a, b].map((mesh) => ({ positions: mesh.positions.slice(), indices: mesh.indices.slice() }));
    await engine.boolean(a, b, 'subtract');
    await engine.splitBySolid(a, b);
    await engine.splitByPlane(a, { normal: [1, 0, 0], constant: 0 });
    expect([a, b]).toEqual(copies);
  });
});

describe('splitting', () => {
  it('divides without loss and with one common cut surface', async () => {
    const random = randomizer(5);
    for (let i = 0; i < 8; i++) {
      const target = brainlike(30, 24, i + 1, 0.08);
      const cutter = translated(brainlike(14, 14, i + 20, 0.08), [30 * random(), 10 * random(), 0]);
      const { inside, outside } = await engine.splitBySolid(target, cutter);
      expect((volume(inside) + volume(outside)) / volume(target)).toBeCloseTo(1, 6);
      expect(solidProblems(inside)).toEqual([]);
      expect(solidProblems(outside)).toEqual([]);
      // every vertex on the cut (inside the target, on the cutter) exists in both parts
      const outsidePoints = new Set<string>();
      for (let v = 0; v < outside.positions.length; v += 3) outsidePoints.add(outside.positions.subarray(v, v + 3).join());
      const targetPoints = new Set<string>();
      for (let v = 0; v < target.positions.length; v += 3) targetPoints.add(target.positions.subarray(v, v + 3).join());
      let missing = 0;
      for (let v = 0; v < inside.positions.length; v += 3) {
        const key = inside.positions.subarray(v, v + 3).join();
        if (!targetPoints.has(key) && !outsidePoints.has(key)) missing++;
      }
      expect(missing).toBe(0);
    }
  });

  it('cuts a sphere with a plane into two caps', async () => {
    const target = icosphere(10, 40);
    const { front, back } = await engine.splitByPlane(target, { normal: [0, 0, 1], constant: -5 });
    const cap = (Math.PI * 25 * (30 - 5)) / 3;
    expect(volume(front) / cap).toBeCloseTo(1, 2);
    expect(volume(front) + volume(back)).toBeCloseTo(volume(target), 3);
    for (let i = 2; i < front.positions.length; i += 3) expect(front.positions[i]).toBeGreaterThan(5 - 1e-4);
    for (let i = 2; i < back.positions.length; i += 3) expect(back.positions[i]).toBeLessThan(5 + 1e-4);
  });

  it('accepts planes whose normal is not normalized and rejects planes without one', async () => {
    const target = box([2, 2, 2]);
    const { front } = await engine.splitByPlane(target, { normal: [0, 0, 4], constant: -2 });
    expect(volume(front)).toBeCloseTo(2, 5); // z >= 0.5
    await expect(engine.splitByPlane(target, { normal: [0, 0, 0], constant: 0 })).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('explains when the cutter misses or swallows the object', async () => {
    const target = icosphere(5, 5);
    await expect(engine.splitBySolid(target, icosphere(1, 3, [20, 0, 0]))).rejects.toMatchObject({ code: 'empty_result', message: /does not reach/ });
    await expect(engine.splitBySolid(target, box([30, 30, 30]))).rejects.toMatchObject({ code: 'empty_result', message: /encloses/ });
    await expect(engine.splitByPlane(target, { normal: [1, 0, 0], constant: 50 })).rejects.toMatchObject({ code: 'empty_result' });
  });

  it('handles thin shells', async () => {
    // a 0.4 mm sheet, as thin as reconstructed dura
    const outer = brainlike(30, 30, 4, 0.03);
    const shell = await engine.boolean(outer, { positions: outer.positions.map((x) => x * (1 - 0.4 / 30)), indices: outer.indices }, 'subtract');
    const { inside, outside } = await engine.splitBySolid(shell, icosphere(12, 12, [30, 0, 0]));
    expect(volume(inside) + volume(outside)).toBeCloseTo(volume(shell), 2);
    expect(solidProblems(inside)).toEqual([]);
    expect(solidProblems(outside)).toEqual([]);
  });
});

describe('subtractTools', () => {
  it('removes the union of the tools and reports the volume', async () => {
    const block = box([40, 40, 40], 4);
    const tools: ToolSolid[] = [
      { kind: 'frustum', a: [0, 0, 30], b: [0, 0, 10], radiusA: 7, radiusB: 7 },
      { kind: 'frustum', a: [0, 0, 30], b: [0, 0, 10], radiusA: 7, radiusB: 7 },
    ];
    const { mesh, removedMm3 } = await engine.subtractTools(block, tools);
    expect(removedMm3 / (Math.PI * 49 * 10)).toBeCloseTo(1, 4);
    expect(volume(mesh) + removedMm3).toBeCloseTo(64000, 1);
    expect(solidProblems(mesh)).toEqual([]);
  });

  it('refuses tools that miss or remove everything', async () => {
    const block = box([4, 4, 4]);
    const away: ToolSolid = { kind: 'capsule', a: [9, 9, 9], b: [9, 9, 9], radius: 1 };
    await expect(engine.subtractTools(block, [away])).rejects.toMatchObject({ code: 'empty_result', message: /does not touch/ });
    await expect(engine.subtractTools(block, [{ kind: 'capsule', a: [0, 0, 0], b: [0, 0, 0], radius: 9 }])).rejects.toMatchObject({ code: 'empty_result' });
    await expect(engine.subtractTools(block, [])).rejects.toMatchObject({ code: 'no_selection' });
  });
});

describe('carving', () => {
  it('matches a single subtraction and keeps account of the volume', async () => {
    const target = brainlike(30, 20);
    const path = Array.from({ length: 12 }, (_, i): Vec3 => [30 * Math.cos(0.08 * i), 30 * Math.sin(0.08 * i), 0]);
    const tools = path.slice(1).map((b, i): ToolSolid => ({ kind: 'capsule', a: path[i], b, radius: 3 }));
    const session = await engine.carveBegin(target);
    let total = 0;
    let mesh = target;
    for (const tool of tools) {
      const step = await engine.carve(session, [tool]);
      expect(solidProblems(step.mesh)).toEqual([]);
      expect(step.removedMm3).toBeGreaterThan(0);
      expect(volume(target) - volume(step.mesh)).toBeCloseTo(total + step.removedMm3, 1);
      total += step.removedMm3;
      mesh = step.mesh;
    }
    const swept = await engine.subtractTools(target, tools);
    expect(Math.abs(total / swept.removedMm3 - 1)).toBeLessThan(0.01);
    expect(volume(mesh)).toBeLessThan(volume(target));
    await engine.carveEnd(session);
  });

  it('accepts strokes in the air and the removal of everything', async () => {
    const session = await engine.carveBegin(icosphere(3, 6));
    const miss = await engine.carve(session, [{ kind: 'capsule', a: [20, 0, 0], b: [21, 0, 0], radius: 2 }]);
    expect(miss.removedMm3).toBe(0);
    expect(solidProblems(miss.mesh)).toEqual([]);
    const all = await engine.carve(session, [{ kind: 'capsule', a: [0, 0, 0], b: [0, 0, 0], radius: 5 }]);
    expect(all.mesh.indices.length).toBe(0);
    expect(all.removedMm3 / ballVolume(3)).toBeCloseTo(1, 1);
    const nothing = await engine.carve(session, [{ kind: 'capsule', a: [0, 0, 0], b: [0, 0, 0], radius: 5 }]);
    expect(nothing.mesh.indices.length).toBe(0);
    await engine.carveEnd(session);
  });

  it('explains that a session has ended', async () => {
    const session = await engine.carveBegin(icosphere(3, 6));
    await engine.carveEnd(session);
    await engine.carveEnd(session);
    await expect(engine.carve(session, [])).rejects.toMatchObject({ code: 'invalid_input', message: /has ended/ });
    await expect(engine.carveBegin(sheet(1, 1, 1, 1))).rejects.toMatchObject({ code: 'not_solid' });
  });
});

describe('checkSolid', () => {
  it('agrees with what Boolean operations accept', async () => {
    const good = icosphere(5, 6);
    expect(await engine.checkSolid(good)).toEqual({ solid: true, problem: null });
    expect(await engine.checkSolid(torus(8, 2, 20, 10))).toEqual({ solid: true, problem: null });
    const cases: [MeshData, RegExp][] = [
      [withoutFaces(good, (t) => t === 0), /has 1 hole\. Use Repair > Fill holes first\./],
      [tube(3, 10, 12, 3), /has 2 holes/],
      [flipped(good), /inside out/],
      [emptyMesh(), /empty/],
      [{ positions: Float32Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0), indices: Uint32Array.of(0, 1, 2, 0, 2, 1) }, /flat/],
    ];
    for (const [mesh, message] of cases) {
      const check = await engine.checkSolid(mesh);
      expect(check.solid).toBe(false);
      expect(check.problem).toMatch(message);
      await expect(engine.boolean(mesh, good, 'union')).rejects.toMatchObject({ code: 'not_solid' });
    }
  });

  it('refuses parts that are inside out, because their volume would be subtracted', async () => {
    const large = box([20, 20, 20]);
    const small = box([10, 10, 10], 1, [40, 0, 0]);
    const tool = box([4, 4, 4], 1, [0, 40, 0]);
    const wrong = mergeMeshes([large, flipped(small)]);
    const problem = ONE_TURNED;
    expect(await engine.checkSolid(wrong)).toEqual({ solid: false, problem: `This surface ${problem}` });
    await expect(engine.boolean(wrong, tool, 'union')).rejects.toMatchObject({ code: 'not_solid', message: `The first object ${problem}` });
    await expect(engine.boolean(tool, wrong, 'union')).rejects.toMatchObject({ code: 'not_solid', message: `The second object ${problem}` });
    await expect(engine.carveBegin(wrong)).rejects.toMatchObject({ code: 'not_solid' });
    await expect(engine.subtractTools(wrong, [{ kind: 'capsule', a: [0, 0, 0], b: [0, 0, 0], radius: 2 }])).rejects.toMatchObject({ code: 'not_solid' });
    // the larger part, several of them, everything
    expect((await engine.checkSolid(mergeMeshes([flipped(large), small]))).problem).toMatch(/has a part that is inside out/);
    expect((await engine.checkSolid(mergeMeshes([large, flipped(small), flipped(tool)]))).problem).toBe('This surface has 2 parts that are inside out, or cavities that lie largely outside. If they are parts, use Repair to turn them the right way.');
    const flake: MeshData = { positions: Float32Array.of(0, 0, 30, 1, 0, 30, 0, 1, 30), indices: Uint32Array.of(0, 1, 2, 0, 2, 1) };
    for (const parts of [[large, small], [large, flake]]) {
      expect((await engine.checkSolid(flipped(mergeMeshes(parts)))).problem).toBe('This surface is inside out. Use Repair to turn it the right way.');
    }
    // the advice works
    const { mesh, report } = await engine.repair(wrong);
    expect(report.flippedTriangles).toBe(12);
    expect(await engine.checkSolid(mesh)).toEqual({ solid: true, problem: null });
    expect(volume(await engine.boolean(mesh, tool, 'union'))).toBeCloseTo(9064, 2);
  });

  it('gives the same reason wherever two equal parts lie', async () => {
    // The volumes cancel, and rounding decides on the sign of what is left
    for (let i = 0; i < 40; i++) {
      const at: Vec3 = [15 + 3.7 * (i % 8), 2.3 * (i % 5), -40.1 * (i % 3)];
      const { problem } = await engine.checkSolid(mergeMeshes([box([10, 10, 10], 2), flipped(box([10, 10, 10], 2, at))]));
      expect(problem).toBe(`This surface ${ONE_TURNED}`);
    }
  });

  it('accepts cavities, solids in cavities and specks', async () => {
    const shell = mergeMeshes([icosphere(20, 10), flipped(icosphere(8, 6, [5, 0, 0])), flipped(icosphere(3, 4, [-9, 0, 0])), icosphere(2, 4, [5, 0, 0])]);
    // smaller than any figure shows, as smoothing and rounding leave them behind
    const speck = flipped(icosphere(0.3, 1, [30, 0, 0]));
    for (const mesh of [shell, mergeMeshes([shell, speck])]) {
      expect(await engine.checkSolid(mesh)).toEqual({ solid: true, problem: null });
      expect(solidProblems(await engine.boolean(mesh, box([10, 10, 10], 1, [18, 0, 0]), 'subtract'))).toEqual([]);
    }
    // in a small object the same speck matters
    expect((await engine.checkSolid(mergeMeshes([icosphere(1, 3), speck]))).solid).toBe(false);
  });

  it('names a cavity that lies largely outside as well: the advice is for a part, and makes one of it', async () => {
    // A recess of 0.5 mm that reaches 0.2 mm out of the cube
    const recess = mergeMeshes([box([40, 40, 40]), flipped(translated(box([20, 20, 0.5]), [0, 0, 19.95]))]);
    expect((await engine.checkSolid(recess)).problem).toBe(`This surface ${ONE_TURNED}`);
    expect(volume((await engine.repair(recess)).mesh)).toBeCloseTo(64_000 + 20 * 20 * 0.5, 1);
  });

  it('refuses a part that is inside out and shares corners with its neighbor', async () => {
    const cube = box([20, 20, 20], 2);
    const far = box([4, 4, 4], 1, [0, 60, 0]);
    // it touches with a corner, along an edge, with a wall; or the two are alike
    const small = [box([10, 10, 10], 1, [15, 15, 15]), box([10, 10, 20], 2, [15, 15, 0]), box([10, 10, 10], 1, [15, 5, 5]), box([20, 20, 20], 2, [20, 20, 0])];
    for (const other of small) {
      const both = volume(cube) + volume(other);
      const right = mergeMeshes([cube, other]);
      for (const form of [weldExact, soup]) {
        expect(await engine.checkSolid(form(right))).toEqual({ solid: true, problem: null });
        expect(volume(await engine.boolean(form(right), far, 'union'))).toBeCloseTo(both + 64, 1);
        const turnings = [[cube, flipped(other)], [other, flipped(cube)], [flipped(cube), other]].map((parts) => form(mergeMeshes(parts)));
        for (const wrong of turnings) {
          expect((await engine.checkSolid(wrong)).problem).toBe(`This surface ${ONE_TURNED}`);
          await expect(engine.boolean(wrong, far, 'union')).rejects.toMatchObject({ code: 'not_solid' });
          const { mesh } = await engine.repair(wrong);
          expect(await engine.checkSolid(mesh)).toEqual({ solid: true, problem: null });
          expect(volume(mesh)).toBeCloseTo(both, 1);
        }
        expect((await engine.checkSolid(form(flipped(right)))).problem).toBe('This surface is inside out. Use Repair to turn it the right way.');
      }
    }
    // the one in the middle holds the others together
    const chain = weldExact(mergeMeshes([box([10, 10, 10]), flipped(box([10, 10, 10], 1, [10, 10, 10])), box([10, 10, 10], 1, [20, 20, 20])]));
    expect((await engine.checkSolid(chain)).problem).toMatch(/has a part that is inside out/);
    expect(volume((await engine.repair(chain)).mesh)).toBeCloseTo(3000, 1);
  });

  it('refuses a solid in a cavity that is inside out', async () => {
    const shell = mergeMeshes([icosphere(20, 10), flipped(icosphere(15, 10))]);
    // apart from the wall, and leaning on it
    for (const x of [2, 11]) {
      const wrong = mergeMeshes([shell, flipped(icosphere(5, 6, [x, 0, 0]))]);
      expect((await engine.checkSolid(wrong)).problem).toBe(`This surface ${ONE_TURNED}`);
      const { mesh, report } = await engine.repair(wrong);
      expect(report.flippedTriangles).toBe(720);
      expect(volume(mesh)).toBeCloseTo(volume(shell) + volume(icosphere(5, 6)), 1);
      expect((await engine.checkSolid(mesh)).solid).toBe(true);
    }
  });

  it('accepts cavities that reach a little out of the surface or into each other', async () => {
    // smoothing and simplification move the two sides of a thin wall independently
    const rough = (r: number): MeshData => warped(icosphere(r, 16), (x, y, z) => {
      const scale = 1 + (0.3 * (Math.sin(0.9 * x + 1) * Math.cos(1.1 * y) + Math.sin(1.3 * z))) / r;
      return [x * scale, y * scale, z * scale];
    });
    const cases: [MeshData, ...MeshData[]][] = [
      [icosphere(20, 12), icosphere(8, 10, [0, 0, 12.05])],
      [box([40, 40, 40], 4), box([10, 10, 10], 2, [15.01, 0, 0])],
      [icosphere(50, 16), rough(49.5)],
      [icosphere(50, 16), rough(49.8)],
      [icosphere(20, 10), icosphere(5, 8), icosphere(4, 8, [2, 0, 0])],
    ];
    const far = box([4, 4, 4], 1, [0, 90, 0]);
    for (const [solid, ...cavities] of cases) {
      const mesh = mergeMeshes([solid, ...cavities.map(flipped)]);
      const expected = cavities.reduce((sum, cavity) => sum - volume(cavity), volume(solid));
      expect(await engine.checkSolid(mesh)).toEqual({ solid: true, problem: null });
      // A cut counts what two cavities share once, and nothing for what lies outside of the solid
      let rest = solid;
      for (const cavity of cavities) rest = await engine.boolean(rest, cavity, 'subtract');
      const { removedMm3 } = await engine.subtractTools(mergeMeshes([mesh, far]), [{ kind: 'mesh', mesh: box([110, 110, 110]) }]);
      expect(removedMm3 - volume(rest)).toBeCloseTo(0, 0);
      const repaired = await engine.repair(mesh);
      expect(repaired.report.flippedTriangles).toBe(0);
      expect(volume(repaired.mesh)).toBeCloseTo(expected, 0);
      // and as a whole they are turned as a whole
      expect((await engine.checkSolid(flipped(mesh))).problem).toMatch(/^This surface is inside out/);
      expect(volume((await engine.repair(flipped(mesh))).mesh)).toBeCloseTo(expected, 0);
    }
    // half of it outside is too much for a cavity
    expect((await engine.checkSolid(mergeMeshes([box([20, 20, 20]), flipped(box([10, 10, 10], 1, [10, 0, 0]))]))).problem).toMatch(/has a part that is inside out/);
  });

  it('accepts flat cavities flush with a side of the surface, or just outside it, on all six sides', async () => {
    const block = box([40, 40, 40], 2);
    for (const axis of [0, 1, 2]) for (const side of [-1, 1]) for (const depth of [0.2, 0.5, 2, 4, 8]) for (const outside of [0, 0.01, 0.05]) {
      const size: Vec3 = [20, 20, 20];
      const at: Vec3 = [0, 0, 0];
      size[axis] = depth;
      at[axis] = side * (20 - depth / 2 + outside);
      const recessed = mergeMeshes([block, flipped(box(size, 1, at))]);
      const name = `${'xyz'[axis]} ${side} ${depth} mm deep, ${outside} mm outside`;
      expect(await engine.checkSolid(recessed), name).toEqual({ solid: true, problem: null });
      const { mesh, report } = await engine.repair(recessed);
      expect(report.flippedTriangles, name).toBe(0);
      expect((await engine.measure(mesh)).volumeMm3! / (64_000 - 400 * (depth - outside)), name).toBeCloseTo(1, 3);
      // and as a whole they are turned as a whole
      expect((await engine.checkSolid(flipped(recessed))).problem, name).toMatch(/^This surface is inside out/);
    }
    const slab = box([20, 20, 2], 1, [0, 0, 19]);
    // A part that is inside out is still found where its sides lie in those of others
    for (const wrong of [mergeMeshes([block, flipped(translated(slab, [0, 0, 2]))]), mergeMeshes([block, flipped(slab), flipped(translated(slab, [0, 0, 20]))])]) {
      expect((await engine.checkSolid(wrong)).problem).toBe(`This surface ${ONE_TURNED}`);
    }
  });

  it('recognizes triangles that face the wrong way', async () => {
    const mesh = icosphere(5, 6);
    const indices = mesh.indices.slice();
    [indices[1], indices[2]] = [indices[2], indices[1]];
    const check = await engine.checkSolid({ positions: mesh.positions, indices });
    expect(check.problem).toMatch(/3 places where neighboring triangles face opposite ways/);
  });
});
