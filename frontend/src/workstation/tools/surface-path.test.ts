import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { Vec3 } from '@/lib/api/types';
import { createGeometryEngine } from '@/lib/geometry/engine';
import { extractSurface } from '@/lib/geometry/isosurface';
import { surfaceArea } from '@/lib/geometry/measure';
import type { MeshData } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { box, icosphere, randomizer } from '@/lib/geometry/testing/shapes';
import { openLayer } from '@/lib/surgery/open';
import { add, cross, dot, IDENTITY, lerp, norm, normalize, perpendicular, scale, sub } from '@/lib/vec';
import { bvhOf } from '../engine/mesh-prep';
import { useCase } from '../state/case';
import { openBench, place, structure } from '../state/edit.fixtures';
import { planData } from '../state/plan';
import { follow, patch, prepareOutline } from './surface-path';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

const patchOn = async (surface: MeshData, outline: Vec3[], tissue = 'skull'): Promise<ReturnType<typeof patch>> => {
  await openBench({ part: surface }, [structure('part', { structure: tissue })]);
  return patch('part', outline);
};
const areaOf = async (surface: MeshData, outline: Vec3[]): Promise<number | undefined> => {
  const found = await patchOn(surface, outline);
  return found && found !== 'crosses' && !found.across ? found.areaMm2 / 100 : undefined;
};
/** A skull of 6 mm */
const shellOf = (n: number): MeshData => {
  const inside = icosphere(69, n);
  return mergeMeshes([icosphere(75, n), { positions: inside.positions, indices: inside.indices.toReversed() }]);
};
const ring = (radius: number, degrees: number, clicks: number): Vec3[] =>
  Array.from({ length: clicks }, (_, i) => { const [turn, tilt] = [(i * 2 * Math.PI) / clicks, (degrees * Math.PI) / 180]; return scale([Math.sin(turn) * Math.sin(tilt), Math.cos(turn) * Math.sin(tilt), Math.cos(tilt)], radius); });
const cap = (radius: number, degrees: number): number => (2 * Math.PI * radius ** 2 * (1 - Math.cos((degrees * Math.PI) / 180))) / 100;
const degreesOf = (radius: number, arcMm: number): number => ((arcMm / radius) * 180) / Math.PI;

describe('the area inside of an outline', () => {
  /** The corners of a square on the upper face of the box, which lies in z = 20 */
  const square = (size: number, [x, y]: number[]): Vec3[] => [[x, y, 20], [x + size, y, 20], [x + size, y + size, 20], [x, y + size, 20]];

  it('is right on a surface of large triangles, wherever the outline lies in them', async () => {
    const coarse = box([100, 60, 40], 1);
    expect(coarse.indices).toHaveLength(12 * 3);
    for (const at of [[-10, -10], [3.3, -17.2], [-38, 4.6]]) {
      expect((await areaOf(coarse, square(20, at)))! / 4, String(at)).toBeGreaterThan(0.97);
      expect((await areaOf(coarse, square(20, at)))! / 4, String(at)).toBeLessThan(1.03);
    }
    expect((await areaOf(coarse, square(5, [11, 2])))! / 0.25).toBeCloseTo(1, 1);
    // Around an edge of the box: 10 mm on each of two faces
    expect((await areaOf(coarse, [[40, -10, 20], [50, -10, 20], [50, -10, 10], [50, 10, 10], [50, 10, 20], [40, 10, 20]]))! / 4).toBeCloseTo(1, 1);
  });

  it('is found where the middle of the outline lies outside of it', async () => {
    // A horseshoe: 30 x 20 mm without a notch of 20 x 15 mm from one side
    const horseshoe: Vec3[] = [[-15, -10, 20], [15, -10, 20], [15, 10, 20], [10, 10, 20], [10, -5, 20], [-10, -5, 20], [-10, 10, 20], [-15, 10, 20]];
    expect((await areaOf(box([100, 60, 40], 1), horseshoe))! / 3).toBeCloseTo(1, 1);
    // Triangles with edges of 2 mm are not divided: right to about half an edge along the outline
    const fine = (await areaOf(box([100, 60, 40], 50), horseshoe))! / 3;
    expect(fine).toBeGreaterThan(0.85);
    expect(fine).toBeLessThan(1.15);
  });

  it('is that of the curved surface', async () => {
    // A cap of 30 degrees on a ball of 50 mm, whose triangles have edges of about 2 and of about 12 mm
    const ring = Array.from({ length: 24 }, (_, i): Vec3 => scale(normalize([Math.sin((i * Math.PI) / 12) * 0.5, Math.cos((i * Math.PI) / 12) * 0.5, Math.sqrt(0.75)]), 50));
    const cap = (2 * Math.PI * 2500 * (1 - Math.sqrt(0.75))) / 100;
    for (const n of [30, 5]) expect((await areaOf(icosphere(50, n), ring))! / cap, `${n}`).toBeCloseTo(1, 1);
  });

  it('is that of the side it was drawn on, where the other side of the wall is nearer to the middle', async () => {
    // Caps of a skull drawn from outside and from inside
    const shell = shellOf(30);
    expect(cap(75, 25)).toBeCloseTo(33.1, 1);
    for (const degrees of [12, 25, 40]) {
      expect((await areaOf(shell, ring(75, degrees, 24)))! / cap(75, degrees), `outside, ${degrees}`).toBeCloseTo(1, 1);
      expect((await areaOf(shell, ring(69, degrees, 24)))! / cap(69, degrees), `inside, ${degrees}`).toBeCloseTo(1, 1);
    }
    // Four clicks 50 mm apart: halfway between them the straight line lies nearer to the inner side.
    const corners = ring(75, 28, 4);
    expect(75 - norm(lerp(corners[0], corners[1], 0.5))).toBeGreaterThan(3.5);
    for (const p of follow('part', corners, true)) expect(norm(p)).toBeGreaterThan(74.8);
    for (const p of follow('part', ring(69, 28, 4), true)) expect(norm(p)).toBeLessThan(69.01);
  });
});

describe('what an outline encloses', () => {
  const engine = createGeometryEngine();
  const bored = async (mesh: MeshData, tools: Parameters<typeof engine.subtractTools>[1]): Promise<MeshData> => (await engine.subtractTools(mesh, tools)).mesh;
  const block = ([w, d, h]: Vec3, [x, y, z]: Vec3) => ({ kind: 'box' as const, matrix: [w, 0, 0, 0, 0, d, 0, 0, 0, 0, h, 0, x, y, z, 1] });
  /** The surface inside an outline closes, and has this area in cm² */
  const expectArea = async (mesh: MeshData, outline: Vec3[], cm2: number, what: string, tissue?: string): Promise<void> => {
    const found = await patchOn(mesh, outline, tissue);
    expect(found, what).toMatchObject({ areaMm2: expect.any(Number) as number });
    expect(Math.abs((found as { areaMm2: number }).areaMm2 / 100 - cm2), `${what}: ${(found as { areaMm2: number }).areaMm2 / 100} and not ${cm2}`).toBeLessThan(Math.max(0.12, cm2 * 0.03));
  };
  /** Its area cannot be told, for this reason */
  const expectAcross = async (mesh: MeshData, outline: Vec3[], across: string, what: string, tissue?: string): Promise<void> => {
    const found = await patchOn(mesh, outline, tissue);
    expect(found, what).toMatchObject({ across });
    expect(found, what).not.toHaveProperty('areaMm2');
  };

  it('has no area of its own at an opening, however it was made, and keeps it beside one', async () => {
    const shell = shellOf(36);
    for (const radius of [3, 12]) {
      const open = await bored(shell, [{ kind: 'frustum', a: [0, 0, 95], b: [0, 0, 60], radiusA: radius, radiusB: radius }]);
      for (const [r, side] of [[75, 'outside'], [69, 'inside']] as const) await expectAcross(open, ring(r, 14, 24), 'open', `hole of ${radius} mm from ${side}`);
      await expectArea(open, ring(75, 8, 24).map(([x, y, z]): Vec3 => [z, x, y]), cap(75, 8), `beside the hole of ${radius} mm`);
    }
    // The round burr, held still until it is through thin bone, and a wall of 30 degrees
    const thin = mergeMeshes([icosphere(75, 36), { positions: icosphere(72.5, 36).positions, indices: icosphere(72.5, 36).indices.toReversed() }]);
    await expectAcross(await bored(thin, [{ kind: 'capsule', a: [0, 0, 100], b: [0, 0, 80], radius: 8 }]), ring(75, 12, 24), 'open', 'burr');
    await expectAcross(await bored(shell, [{ kind: 'frustum', a: [0, 0, 77], b: [0, 0, 67], radiusA: 18, radiusB: 3 }]), ring(75, 18, 24), 'open', 'sloping wall');
    // A bone flap that was cut out
    const line = ring(75, degreesOf(75, 20), 60);
    const { rest } = await openLayer(shell, { points: line, normals: line.map((p) => normalize(p)), slits: [{ points: line, closed: true, widthMm: 1.5 }], panels: [{ line, hinged: false }], burrHoles: [], gapMm: 8, maxDepthMm: 15 });
    await expectAcross(rest, ring(75, degreesOf(75, 23), 36), 'open', 'close to a bone opening');
  }, 120_000);

  it('has none where the surface has an edge, or an opening and no thickness', async () => {
    const ball = icosphere(75, 30);
    const isLeft = (f: number) => [0, 1, 2].some((k) => { const i = ball.indices[f * 3 + k] * 3; return ball.positions[i + 2] < 0 || Math.hypot(ball.positions[i], ball.positions[i + 1]) > 7; });
    const sheet = { positions: ball.positions, indices: ball.indices.filter((_, i) => isLeft(Math.floor(i / 3))) };
    for (const degrees of [14, 28]) await expectAcross(sheet, ring(75, degrees, 24), 'open', `${degrees}`);
    await expectArea(sheet, ring(75, 8, 24).map(([x, y, z]): Vec3 => [z, x, y]), cap(75, 8), 'beside the hole');
    // Around the corner of a plate of 6 mm
    const over: Vec3[] = [[30, 15, 3], [40, 15, 3], [49, 15, 3], [50, 15, -3], [50, 29, -3], [49, 30, -3], [30, 30, -3], [30, 29, 3], [30, 22, 3]];
    await expectAcross(box([100, 60, 6], 50), over, 'open', 'corner');
  }, 60_000);

  it('goes down to the floor of a deep furrow and of a corridor, but not deeper than 60 mm', async () => {
    const ball = icosphere(65, 36);
    const added = (mesh: MeshData) => (surfaceArea(mesh) - surfaceArea(ball)) / 100;
    const around = ring(65, degreesOf(65, 15), 24);
    for (const depth of [30, 55, 65]) {
      const furrow = await bored(ball, [block([3, 20, 100], [0, 0, 115 - depth])]);
      const corridor = await bored(ball, [{ kind: 'frustum', a: [0, 0, 80], b: [0, 0, 65 - depth], radiusA: 6, radiusB: 6 }]);
      // Between the halves of a brain, along its whole length and beyond the outline: its top, the two walls and the floor
      const halves = await bored(ball, [block([3, 200, 100], [0, 0, 115 - depth])]);
      const across = around.map(([x, y, z]): Vec3 => (Math.abs(x) < 1.6 ? [1.6, y, z] : [x, y, z]));
      if (depth > 60) for (const [what, mesh] of Object.entries({ furrow, corridor, halves })) await expectAcross(mesh, what === 'halves' ? across : around, 'deep', what, 'brain');
      else {
        for (const [what, mesh] of Object.entries({ furrow, corridor })) await expectArea(mesh, around, cap(65, degreesOf(65, 15)) + added(mesh), `${what} of ${depth} mm`, 'brain');
        const found = (await patchOn(halves, across, 'brain')) as { areaMm2: number };
        expect(found.areaMm2 / 100 / (cap(65, degreesOf(65, 15)) + (2 * 30 * (depth - 1)) / 100), `${depth}`).toBeCloseTo(1, 1);
      }
    }
  }, 120_000);

  /** A plate of brain with a furrow 3 mm wide and 15 mm deep, a circle across it, and what the circle encloses in cm² */
  const furrowed = () => bored(box([100, 60, 40], 50), [block([3, 200, 40], [0, 0, 25])]);
  const acrossFurrow = (radius: number): [Vec3[], number] => [
    Array.from({ length: 16 }, (_, i): Vec3 => { const [x, y] = [Math.cos((i * Math.PI) / 8), Math.sin((i * Math.PI) / 8)].map((v) => v * radius); return [x, y, Math.abs(x) < 1.4 ? 5 : 20]; }),
    (Math.PI * radius ** 2 + 4 * 15 * Math.sqrt(radius ** 2 - 1.5 ** 2)) / 100,
  ];
  it('goes down with an outline that runs across a furrow, beside which the gyri go on', async () => {
    const mesh = await furrowed();
    for (const radius of [10, 14]) await expectArea(mesh, ...acrossFurrow(radius), `${radius} mm`, 'brain');
  }, 60_000);

  it('does so on a brain that a step has changed or moved, where the outline runs on what the images show', async () => {
    const mesh = await furrowed();
    const bench = await openBench({ part: mesh }, [structure('part', { structure: 'brain' })]);
    const [step] = planData().stages;
    // With a pit of 8 mm, 30 mm beside the circles
    await bench.meshes.put('beside', await bored(mesh, [{ kind: 'frustum', a: [38, 0, 40], b: [38, 0, 10], radiusA: 4, radiusB: 4 }]));
    for (const shift of [0, 7]) for (const radius of [10, 14]) {
      const [outline, cm2] = acrossFurrow(radius);
      place(step.id, 'part', { version_id: shift ? 'part-v1' : 'beside', transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, shift, 0, 0, 1] });
      const found = patch('part', outline.map(([x, y, z]): Vec3 => [x + shift, y, z])) as { areaMm2: number };
      expect(found.areaMm2 / 100 / cm2, `${radius} mm, moved by ${shift} mm`).toBeCloseTo(1, 1);
    }
    // As long as it is not known what the brain was like, it counts as changed everywhere. The tool reads that with the first click.
    place(step.id, 'part', { version_id: 'beside', transform: [...IDENTITY] });
    useCase.setState(({ meshes }) => ({ meshes: meshes.map((one) => ({ ...one, current_version: { ...one.current_version, id: 'part-v2' }, reconstruction_ids: ['part-v2'] })) }));
    expect(patch('part', acrossFurrow(10)[0])).toMatchObject({ across: 'ring' });
    const load = vi.spyOn(bench.meshes, 'load').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(mesh);
    for (const attempt of [1, 2]) {
      expect(await prepareOutline('part'), `the case is still open, attempt ${attempt}`).toBe(true);
      expect(load).toHaveBeenCalledTimes(attempt);
      expect(load).toHaveBeenLastCalledWith({ id: 'part-v2', triangle_count: 0 }, 0);
    }
    await bench.meshes.put('part-v2', mesh);
    expect(prepareOutline('part')).toBeNull();
    expect(patch('part', acrossFurrow(10)[0])).toHaveProperty('areaMm2');
  }, 60_000);

  it('goes on into furrows and under their overhanging walls, and has no area on bone where it folds back beneath itself', async () => {
    // A plate of 12 mm with a furrow of 24 mm that is 3 mm wide at the top and 9 mm wide beneath
    const plate = box([100, 60, 12], 50);
    const around: Vec3[] = [[-24, -20, 6], [0, -20, 6], [24, -20, 6], [24, 0, 6], [24, 20, 6], [0, 20, 6], [-24, 20, 6], [-24, 0, 6]];
    const folded = await bored(plate, [block([3, 24, 6], [-8, 0, 4]), block([9, 24, 4], [-8, 0, 0])]);
    const inFurrow = (surfaceArea(folded) - surfaceArea(plate)) / 100;
    expect(inFurrow).toBeGreaterThan(7);
    await expectArea(folded, around, 48 * 40 / 100 + inFurrow, 'furrow', 'brain');
    await expectAcross(folded, around, 'folded', 'hollow');
    await expectAcross(await bored(folded, [{ kind: 'frustum', a: [12, 0, 20], b: [12, 0, -20], radiusA: 7, radiusB: 7 }]), around, 'open', 'furrow and hole', 'brain');
    // A hole of 3 mm into a cavity of the bone, and a pit of the same size that was drilled at an angle of 20 degrees
    const ball = icosphere(1, 14);
    const sinus: MeshData = { positions: ball.positions.map((v, i) => v * [16, 12, 3.5][i % 3] + [0, 0, 68.5][i % 3]), indices: ball.indices.toReversed() };
    const thick = mergeMeshes([icosphere(75, 36), { positions: icosphere(61, 36).positions, indices: icosphere(61, 36).indices.toReversed() }]);
    const hole = await bored(mergeMeshes([thick, sinus]), [{ kind: 'frustum', a: [0, 0, 95], b: [0, 0, 69], radiusA: 3, radiusB: 3 }]);
    for (const mm of [14, 22]) await expectAcross(hole, ring(75, degreesOf(75, mm), 24), 'folded', `sinus, ${mm} mm`);
    // An air cell of 8 mm that a hole of 6 mm leads into, far within the outline
    const cell = { positions: ball.positions.map((v, i) => v * 4 + [0, 0, 68][i % 3]), indices: ball.indices.toReversed() };
    const opened = await bored(mergeMeshes([thick, cell]), [{ kind: 'frustum', a: [0, 0, 95], b: [0, 0, 69], radiusA: 3, radiusB: 3 }]);
    for (const mm of [20, 28]) await expectAcross(opened, ring(75, degreesOf(75, mm), 24), 'folded', `air cell, ${mm} mm`);
    const pit = await bored(thick, [{ kind: 'frustum', a: [20 * Math.tan(Math.PI / 9), 0, 90], b: [-5 * Math.tan(Math.PI / 9), 0, 65], radiusA: 3, radiusB: 3 }]);
    await expectArea(pit, ring(75, degreesOf(75, 14), 24), cap(75, degreesOf(75, 14)) + (surfaceArea(pit) - surfaceArea(thick)) / 100, 'pit');
  }, 120_000);

  it('is half of a ball or of a tube where the outline runs around its widest place', async () => {
    for (const degrees of [80, 88, 90]) await expectArea(icosphere(10, 14), ring(10, degrees, 24), cap(10, degrees), `ball, ${degrees}`);
    // A tube of 2 mm along z, 30 mm of it
    const [sides, rows] = [48, 120];
    const at = (turn: number, z: number): Vec3 => [2 * Math.sin(turn), 2 * Math.cos(turn), z];
    const positions = Float32Array.from(Array.from({ length: (rows + 1) * sides }, (_, i) => at(((i % sides) * 2 * Math.PI) / sides, Math.floor(i / sides) - 60)).flat());
    const indices = Uint32Array.from(Array.from({ length: rows * sides }, (_, i) => { const next = i - (i % sides) + ((i + 1) % sides); return [i, i + sides, next, next, i + sides, next + sides]; }).flat());
    for (const degrees of [45, 88, 90]) {
      const half = (degrees * Math.PI) / 180;
      const arc = (z: number) => [-1, -0.5, 0, 0.5, 1].map((t) => at(t * half, z));
      const around = [...arc(-15), at(half, -7.5), at(half, 0), at(half, 7.5), ...arc(15).toReversed(), at(-half, 7.5), at(-half, 0), at(-half, -7.5)];
      await expectArea({ positions, indices }, around, (2 * half * 2 * 30) / 100, `tube, ${degrees}`);
    }
    await expectAcross({ positions, indices }, ring(2, 90, 24), 'ring', 'around the tube');
  }, 60_000);

  /** A ball with rounded bumps of about this height and as far apart as `wave`, and how far from its middle that surface lies */
  const uneven = (ball: MeshData, radius: number, bump: number, wave: number): { mesh: MeshData; at: (way: Vec3) => Vec3 } => {
    const waves = Array.from({ length: 12 }, (_, i): [Vec3, number] => { const z = 1 - (2 * i + 1) / 12; const r = Math.sqrt(1 - z * z); return [scale([r * Math.cos(i * 2.4), r * Math.sin(i * 2.4), z], (2 * Math.PI * radius) / wave), i * 2.9]; });
    const at = (way: Vec3): Vec3 => scale(way, radius + (bump * waves.reduce((sum, [k, phase]) => sum + Math.cos(dot(k, way) + phase), 0)) / Math.sqrt(6));
    const points = Array.from({ length: ball.positions.length / 3 }, (_, i) => at(normalize([0, 1, 2].map((k) => ball.positions[i * 3 + k]) as Vec3)));
    return { mesh: { positions: Float32Array.from(points.flat()), indices: ball.indices }, at };
  };
  /** An outline this many degrees around an axis, and the area in cm² of the part with that axis or of the rest, whichever is smaller */
  const aroundAxis = ({ mesh, at }: ReturnType<typeof uneven>, axis: Vec3, degrees: number): [Vec3[], number] => {
    const x = perpendicular(axis);
    const y = cross(axis, x);
    const outline = ring(1, degrees, 24).map(([u, v, w]) => at(normalize(add(add(scale(x, u), scale(y, v)), scale(axis, w)))));
    let [part, rest] = [0, 0];
    for (let f = 0; f < mesh.indices.length; f += 3) {
      const [a, b, c] = [0, 1, 2].map((k) => { const i = mesh.indices[f + k] * 3; return [mesh.positions[i], mesh.positions[i + 1], mesh.positions[i + 2]] as Vec3; });
      const within = [a, b, c].filter((p) => dot(normalize(p), axis) > Math.cos((degrees * Math.PI) / 180)).length / 3;
      const area = norm(cross(sub(b, a), sub(c, a))) / 200;
      part += within * area;
      rest += (1 - within) * area;
    }
    return [outline, Math.min(part, rest)];
  };
  const AXES: Vec3[] = [[0, 0, 1], [1, 0, 0.2], [-0.3, 1, 0.1], [0.5, -0.6, 0.7]].map((way) => normalize(way as Vec3));

  it('is the smaller part of an uneven tumor or skull up to its widest place, where bumps hang over the outline', async () => {
    const tumor = uneven(icosphere(1, 36), 20, 2.2, 16);
    for (const degrees of [60, 75, 80, 85, 90]) for (const [i, axis] of AXES.entries()) await expectArea(tumor.mesh, ...aroundAxis(tumor, axis, degrees), `tumor, ${degrees} degrees around axis ${i}`, 'tumor');
    const bumpy = uneven(icosphere(1, 36), 20, 3, 10);
    await expectArea(bumpy.mesh, ...aroundAxis(bumpy, AXES[1], 90), 'two halves of a very uneven tumor', 'tumor');
    const outside = uneven(icosphere(1, 60), 75, 0.6, 9);
    const inside = icosphere(69, 30);
    const skull = mergeMeshes([outside.mesh, { positions: inside.positions, indices: inside.indices.toReversed() }]);
    for (const degrees of [70, 80, 90]) await expectArea(skull, ...aroundAxis(outside, AXES[degrees / 10 - 7], degrees), `skull, ${degrees} degrees`);
  }, 120_000);

  /** A tumor that is longer than wide, with bumps of about this height, as it comes from images with voxels of 0.9 mm */
  const long = (half: Vec3, bump: number, wave: number, seed: number): ReturnType<typeof uneven> => {
    const random = randomizer(seed);
    const waves = Array.from({ length: 12 }, (): [Vec3, number] => { const [z, turn] = [2 * random() - 1, 2 * Math.PI * random()]; const r = Math.sqrt(1 - z * z); return [scale([r * Math.cos(turn), r * Math.sin(turn), z], (2 * Math.PI) / wave), 2 * Math.PI * random()]; });
    const field = (p: Vec3): number => (Math.hypot(...p.map((v, k) => v / half[k])) - 1) * Math.min(...half) - (bump * waves.reduce((sum, [k, phase]) => sum + Math.cos(dot(k, p) + phase), 0)) / Math.sqrt(6);
    const dims = half.map((h) => Math.ceil((2 * (h + 5)) / 0.9) + 3) as Vec3;
    const at = (...voxel: Vec3): number => field(voxel.map((v, k) => (v - (dims[k] - 1) / 2) * 0.9) as Vec3);
    const inside = Uint8Array.from({ length: dims[0] * dims[1] * dims[2] }, (_, i) => (at(i % dims[0], Math.floor(i / dims[0]) % dims[1], Math.floor(i / dims[0] / dims[1])) < 0 ? 1 : 0));
    const { points, indices } = extractSurface(inside, dims, (i, j, k, axis) => {
      const [from, to] = [at(i, j, k), at(i + +(axis === 0), j + +(axis === 1), k + +(axis === 2))];
      return Math.min(0.95, Math.max(0.05, from / (from - to)));
    });
    return {
      mesh: { positions: points.finish().map((v, i) => (v - (dims[i % 3] - 1) / 2) * 0.9), indices: indices.slice() },
      at: (way) => { let [low, high] = [0, 60]; while (high - low > 1e-6) { const mid = (low + high) / 2; if (field(scale(way, mid)) < 0) low = mid; else high = mid; } return scale(way, low); },
    };
  };

  it('is never the larger part of a tumor that is longer than wide, and is found between its bumps', async () => {
    const slant = normalize([0.6, 0.3, 0.7]);
    for (const [half, wave, seed] of [[[10, 14, 19], 11, 1], [[11, 14, 27], 11, 6]] as [Vec3, number, number][]) {
      const tumor = long(half, 1.2, wave, seed);
      // Of both, only the larger part can be measured. It is not taken for the other one, unless the two are nearly equal.
      if (seed === 6) await expectAcross(tumor.mesh, aroundAxis(tumor, slant, 85)[0], 'ring', `seed ${seed}`, 'tumor');
      else await expectArea(tumor.mesh, ...aroundAxis(tumor, slant, 85), `seed ${seed}`, 'tumor');
      await expectArea(tumor.mesh, ...aroundAxis(tumor, slant, 30), `seed ${seed}`, 'tumor');
    }
    const tumor = long([13, 11, 27], 0.6, 12, 31);
    await expectArea(tumor.mesh, ...aroundAxis(tumor, [1, 0, 0], 85), 'seed 31', 'tumor');
  }, 60_000);

  it('is never the larger part of a tumor with small holes, as an eraser or an imported file leaves them', async () => {
    let measured = 0;
    for (const seed of [10, 38, 42, 77]) {
      const random = randomizer(seed * 31);
      const way = (): Vec3 => normalize([random() - 0.5, random() - 0.5, random() - 0.5]);
      const tumor = long([8 + 6 * random(), 8 + 8 * random(), 9 + 17 * random()], 1 + random(), 8 + 8 * random(), seed);
      const hole = tumor.at(way());
      const outlines = Array.from({ length: 6 }, (): [Vec3, number] => [way(), 76 + 18 * random()]);
      const another = tumor.at(way());
      const { positions, indices } = tumor.mesh;
      const off = (v: number, from: Vec3): number => norm(sub([positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]], from));
      const nearest = indices.reduce((best, v, i) => (off(v, hole) < off(indices[best], hole) ? i : best), 0);
      const isNear = (f: number, from: Vec3, mm: number): boolean => [0, 1, 2].every((k) => off(indices[f * 3 + k], from) < mm);
      const isGone = {
        'a hole of one triangle': (f: number) => f === Math.floor(nearest / 3),
        'a hole of 8 mm': (f: number) => isNear(f, hole, 4),
        'two holes of 12 mm': (f: number) => isNear(f, hole, 6) || isNear(f, another, 6),
      };
      for (const [what, gone] of Object.entries(isGone)) {
        const mesh = { positions, indices: indices.filter((_, i) => !gone(Math.floor(i / 3))) };
        for (const [axis, degrees] of outlines) {
          const [outline, smaller] = aroundAxis({ mesh, at: tumor.at }, axis, degrees);
          const found = await patchOn(mesh, outline, 'tumor');
          if (!found || found === 'crosses' || found.across) continue;
          measured++;
          expect(found.areaMm2 / 100 / smaller, `tumor ${seed} with ${what}, ${degrees} degrees around ${axis}`).toBeLessThan(1.1);
        }
      }
    }
    expect(measured).toBeGreaterThan(10);
  }, 120_000);

  it('is not the larger part of a shell that the scan has cut off below its widest place', async () => {
    const thick = mergeMeshes([icosphere(50, 30), { positions: icosphere(44, 30).positions, indices: icosphere(44, 30).indices.toReversed() }]);
    const shell = await bored(thick, [block([200, 200, 100], [0, 0, -67])]);
    await expectArea(shell, ring(50, 80, 24), cap(50, 80), 'above the widest place');
    for (const degrees of [90, 95]) {
      const found = await patchOn(shell, ring(50, degrees, 24), 'dura');
      if (found && found !== 'crosses' && !found.across) expect(found.areaMm2 / 100 / cap(50, degrees), `${degrees} degrees`).toBeCloseTo(1, 1);
      else expect(found, `${degrees} degrees`).toMatchObject({ across: 'ring' });
    }
  }, 60_000);

  it('is that of the part without the edge on a surface that is open below', async () => {
    const ball = icosphere(80, 50);
    const isAbove = (f: number) => ball.positions[ball.indices[f * 3] * 3 + 2] > 80 * Math.cos((110 * Math.PI) / 180);
    const dome = { positions: ball.positions, indices: ball.indices.filter((_, i) => isAbove(Math.floor(i / 3))) };
    for (const degrees of [60, 72, 80, 85]) await expectArea(dome, ring(80, degrees, 24), cap(80, degrees), `${degrees} degrees`, 'skin');
  }, 60_000);

  it('has none across the rim of an opening into a cavity, also on a brain that a step has opened', async () => {
    const hollow = mergeMeshes([icosphere(20, 24), { positions: icosphere(15, 24).positions, indices: icosphere(15, 24).indices.toReversed() }]);
    const open = await bored(hollow, [{ kind: 'frustum', a: [0, 0, 26], b: [0, 0, 10], radiusA: 7, radiusB: 7 }]);
    for (const [x, y, tilt] of [[12, 5, 50], [12, 0, 40]]) {
      // A circle of 10 mm on the screen, seen at an angle: some of its points fall into the opening.
      const bvh = bvhOf(open);
      const turn = (tilt * Math.PI) / 180;
      const way: Vec3 = [-Math.sin(turn), 0, -Math.cos(turn)];
      const across = cross(way, [0, 1, 0]);
      const outline = Array.from({ length: 24 }, (_, i): Vec3 => {
        const [u, v] = [Math.cos((i * Math.PI) / 12) * 10, Math.sin((i * Math.PI) / 12) * 10];
        const from = add(add([x, y, 19], scale(way, -60)), add(scale(across, u), [0, v, 0]));
        return bvh.raycastFirst(new THREE.Ray(new THREE.Vector3(...from), new THREE.Vector3(...way)), THREE.DoubleSide)!.point.toArray();
      });
      expect(outline.filter((p) => norm(p) < 19).length, 'points in the opening').toBeGreaterThan(1);
      for (const tissue of ['tumor', 'brain']) {
        const bench = await openBench({ part: icosphere(20, 24) }, [structure('part', { structure: tissue })]);
        await bench.meshes.put('opened', open);
        place(planData().stages[0].id, 'part', { version_id: 'opened' });
        expect(patch('part', outline), `middle at ${x}, ${y} on ${tissue}`).toMatchObject({ across: 'ring' });
      }
    }
  }, 60_000);

  it('has none around a part that goes on like a tube, however uneven that is', async () => {
    const tube = await engine.toolMesh({ kind: 'capsule', a: [0, 0, -30], b: [0, 0, 30], radius: 3 });
    const fine = (await engine.remesh(tube, { edgeLengthMm: 1 })).mesh;
    for (const bump of [0, 0.15]) {
      const at = ([x, y, z]: Vec3): Vec3 => { const more = 1 + bump * Math.sin(z * 1.3) * Math.cos(2 * Math.atan2(y, x)); return [x * more, y * more, z]; };
      const mesh = { ...fine, positions: Float32Array.from(Array.from({ length: fine.positions.length / 3 }, (_, i) => at([fine.positions[i * 3], fine.positions[i * 3 + 1], fine.positions[i * 3 + 2]])).flat()) };
      for (const z of [-12, 1, 9]) for (const tissue of ['arteries', 'brain']) await expectAcross(mesh, ring(3, 90, 16).map(([x, y]) => at([x, y, z])), 'ring', `tube with bumps of ${bump * 3} mm at ${z} mm, ${tissue}`, tissue);
    }
  }, 60_000);

  it('has none around the neck of a dome, where the structure goes on beyond the outline', async () => {
    const vessel = await engine.toolMesh({ kind: 'capsule', a: [-25, 0, 0], b: [25, 0, 0], radius: 2.5 });
    for (const center of [7, 8]) {
      const dome = await engine.boolean(icosphere(5, 16, [0, 0, center]), vessel, 'union');
      const level = (z: number) => ring(Math.sqrt(25 - (z - center) ** 2), 90, 24).map(([x, y]): Vec3 => [x, y, z]);
      await expectAcross(dome, level(3.6), 'ring', `neck below ${center}`, 'arteries');
      await expectArea(dome, level(center + 2), (2 * Math.PI * 5 * 3) / 100, `top above ${center}`, 'arteries');
    }
    // A dome of 20 mm on a vessel of 4 mm: only where the vessel leaves it does something lie above the outline
    const wide = await engine.boolean(icosphere(10, 18, [0, 0, 11]), await engine.toolMesh({ kind: 'capsule', a: [-25, 0, 0], b: [25, 0, 0], radius: 2 }), 'union');
    for (const z of [3, 6]) await expectAcross(wide, ring(Math.sqrt(100 - (z - 11) ** 2), 90, 16).map(([x, y]): Vec3 => [x, y, z]), 'ring', `wide neck at ${z} mm`, 'arteries');
    // On brain as well, where gyri hang over an outline, and also on a thin vessel or where little of the vessel is left
    for (const [vesselMm, halfMm] of [[2, 25], [1, 25], [2, 12]]) {
      const coarse = await engine.boolean(icosphere(10, 18, [0, 0, 11]), await engine.toolMesh({ kind: 'capsule', a: [-halfMm, 0, 0], b: [halfMm, 0, 0], radius: vesselMm }), 'union');
      for (const mesh of [coarse, (await engine.remesh(coarse, { edgeLengthMm: 1 })).mesh]) for (const z of [3, 6, 8]) for (const tissue of ['arteries', 'brain']) {
        await expectAcross(mesh, ring(Math.sqrt(100 - (z - 11) ** 2), 90, 16).map(([x, y]): Vec3 => [x, y, z]), 'ring', `neck at ${z} mm on ${halfMm} mm of a vessel of ${vesselMm} mm, ${tissue}`, tissue);
      }
    }
  }, 60_000);

  it('is not measured where the outline crosses itself, but a small loop at its end is cut off', async () => {
    const shell = shellOf(30);
    const at = ([u, v]: number[]): Vec3 => scale(normalize([u, v, Math.sqrt(75 ** 2 - u * u - v * v)]), 75);
    const swapped = [[-20, -15], [20, -15], [-20, 15], [20, 15]];
    for (const corners of [swapped, swapped.map(([u, v]) => [u, v + (v > 0 ? -3 : -3)]), [[-15, -15], [15, -15], [0, 1], [-15, 15], [15, 15]]]) expect(await patchOn(shell, corners.map(at))).toBe('crosses');
    // Drawn around twice
    expect(await patchOn(shell, Array.from({ length: 48 }, (_, i) => at([(16 + i / 12) * Math.cos((i * Math.PI) / 12), (16 + i / 12) * Math.sin((i * Math.PI) / 12)])))).toBe('crosses');
    // Drawn there and back, it encloses nothing.
    const there = Array.from({ length: 12 }, (_, i) => at([-10 + i * 2, i]));
    expect(await patchOn(shell, [...there, ...there.toReversed()])).toBeNull();
    const around = (to: number): Vec3[] => Array.from({ length: to }, (_, i) => at([18 * Math.cos((i * Math.PI) / 24), 18 * Math.sin((i * Math.PI) / 24)]));
    await expectArea(shell, around(48), cap(75, degreesOf(75, 75 * Math.asin(18 / 75))), 'closed well');
    const looped = [...around(47), ...[[20, 0], [23, 2], [24, 0], [22, -2], [17, -1]].map(at)];
    await expectArea(shell, looped, cap(75, degreesOf(75, 75 * Math.asin(18 / 75))), 'with a loop');
    const found = (await patchOn(shell, looped)) as { outline: Vec3[] };
    for (const [x, y] of found.outline) expect(Math.hypot(x, y)).toBeLessThan(21);
  }, 60_000);
});

describe('a curve on a thin sheet', () => {
  it('stays on the side it was clicked on, also where the other side is nearer', async () => {
    // Dura of 0.5 mm: halfway between two clicks the straight line lies below both of its sides.
    const inside = icosphere(74.5, 30);
    const sheet = mergeMeshes([icosphere(75, 30), { positions: inside.positions, indices: inside.indices.toReversed() }]);
    const at = ([u, v]: number[]): Vec3 => scale(normalize([u, v, Math.sqrt(75 ** 2 - u * u - v * v)]), 75);
    const corners = [[-20, -15], [20, -15], [20, 15], [-20, 15]].map(at);
    const found = (await patchOn(sheet, corners, 'dura')) as { areaMm2: number };
    expect(found.areaMm2 / 1200).toBeGreaterThan(1);
    expect(found.areaMm2 / 1200).toBeLessThan(1.08);
    for (const [line, closed] of [[corners, true], [[[-25, 0], [25, 0]].map(at), false]] as const) {
      for (const p of follow('part', line, closed)) expect(norm(p)).toBeGreaterThan(74.9);
      for (const p of follow('part', line.map((c) => scale(c, 74.5 / 75)), closed)) expect(norm(p)).toBeLessThan(74.6);
    }
  });
});
