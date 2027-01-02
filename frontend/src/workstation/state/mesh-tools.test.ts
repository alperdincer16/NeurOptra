import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Case, Matrix4Elements, Mesh, MeshVersion, Segmentation, Series, Vec3 } from '@/lib/api/types';
import { decodeMesh, encodeMesh } from '@/lib/geometry/codec';
import { GeometryError } from '@/lib/geometry/contract';
import { enclosedVolume } from '@/lib/geometry/measure';
import { boundsOf, transformMesh, type MeshData } from '@/lib/geometry/mesh';
import { CallStopped } from '@/lib/geometry/rpc';
import { mergeMeshes as joined } from '@/lib/geometry/parts';
import { sampledDistance } from '@/lib/geometry/testing/inspect';
import { box, flipped, icosphere, sheet, soup, torus, tube, warped, withoutFaces } from '@/lib/geometry/testing/shapes';
import { formatMm } from '@/lib/format';
import { IDENTITY, translation } from '@/lib/vec';
import { session } from '../session';
import { useCase } from './case';
import { cancelCut, previewCut, useCut } from './cut';
import { editable, setSelection, useEdit } from './edit';
import { addStep, openBench, place, shownIn, showStep, structure } from './edit.fixtures';
import { noteFinalIds } from './ids';
import { measureObject, useMeasures } from './measures';
import { checkKey, checkSurface, closeMesh, combineMeshes, deleteRegion, extrudeRegion, fillMeshHoles, findings, mergeMeshes, remeshMesh, repairMesh, restoreVersion, smoothMesh, surfaceToMask, thickenMesh } from './mesh-tools';
import { duplicateObject } from './objects';
import { applyIds, changeObject, changeStage, currentStage, undo, usePlan } from './plan';
import { setView, view } from './view';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});
// Nothing is stored on a server here.
vi.mock('./sync', async (original) => ({ ...(await original<typeof import('./sync')>()), hasUnsaved: () => false, save: () => Promise.resolve() }));

const CHANGED = 'The structure was changed while the tool was running. Try again.';
const sized = (factor: number): Matrix4Elements => [factor, 0, 0, 0, 0, factor, 0, 0, 0, 0, factor, 0, 0, 0, 0, 1];
const volume = (mesh: MeshData): number => enclosedVolume(mesh)!;
const stored = (stageId: string, meshId: string): MeshData => session().meshes.exact(shownIn(stageId, meshId)!.version_id)!;
/** Holds back one function of the geometry engine until `release` is called. */
function held(name: 'smooth' | 'boolean') {
  const engine = session().geometry as unknown as Record<string, (...args: unknown[]) => Promise<MeshData>>;
  const real = engine[name];
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const spy = vi.spyOn(engine, name).mockImplementation(async (...args) => {
    await gate;
    return real(...args);
  });
  return { release, started: () => vi.waitFor(() => expect(spy).toHaveBeenCalled()) };
}

beforeEach(() => {
  vi.restoreAllMocks();
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
});

describe('panel tools on a structure that was scaled by hand', () => {
  it('thicken by the millimeters that were asked for', async () => {
    await openBench({ flap: sheet(20, 20, 8, 8) });
    const stage = addStep('Surgery');
    place(stage.id, 'flap', { transform: sized(1.5) });
    await thickenMesh(2);

    expect(shownIn(stage.id, 'flap')!.transform).toEqual(IDENTITY);
    const { min, max } = boundsOf(stored(stage.id, 'flap'));
    expect(max[0] - min[0]).toBeCloseTo(30, 3);
    expect(max[2] - min[2]).toBeCloseTo(2, 3);
    expect(toast.success).toHaveBeenCalledWith('Thicken finished', { description: '2.0 mm thick, towards the inside.' });
  });

  it('extrude by the millimeters that were asked for', async () => {
    const cube = box([10, 10, 10], 2);
    await openBench({ bone: cube });
    const stage = addStep('Surgery');
    place(stage.id, 'bone', { transform: sized(1.5) });
    const top = Array.from({ length: cube.indices.length / 3 }, (_, t) => t).filter((t) => [0, 1, 2].every((k) => cube.positions[cube.indices[t * 3 + k] * 3 + 2] > 4.99));
    expect(top.length).toBeGreaterThan(0);
    setSelection(shownIn(stage.id, 'bone')!, { mode: 'face', elements: Uint32Array.from(top) });
    await extrudeRegion(2);

    const { min, max } = boundsOf(stored(stage.id, 'bone'));
    expect(min[2]).toBeCloseTo(-7.5, 3);
    expect(max[2]).toBeCloseTo(9.5, 3);
  });

  it('report how far the surface moved in the world', async () => {
    const cube = box([10, 10, 10], 4);
    await openBench({ tumor: cube });
    const stage = addStep('Surgery');
    place(stage.id, 'tumor', { transform: sized(2) });
    await smoothMesh('laplacian', 1, 0.5);

    const moved = (await session().geometry.deviation(stored(stage.id, 'tumor'), transformMesh(cube, sized(2)))).maxMm;
    // More than the tolerance of 1 mm in the world, less than that in the coordinates of the structure.
    expect(moved).toBeGreaterThan(1);
    expect(moved).toBeLessThan(2);
    expect(toast.warn).toHaveBeenCalledWith('Smooth: check the result', expect.objectContaining({ description: `The surface moved by up to ${formatMm(moved)}. That is more than 1 mm. Compare it with the images or undo.` }));
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('closing a surface', () => {
  const ball = icosphere(10, 8);
  /** Two triangles back to back, which enclose nothing */
  const pair = { positions: Float32Array.of(20, 0, 0, 22, 0, 0, 20, 1, 0), indices: Uint32Array.of(0, 1, 2, 0, 2, 1) };
  const repair = () => repairMesh({ holesMm: 60, fragmentsMm3: 0 });
  const said = () => vi.mocked(toast.info).mock.calls.map(([text]) => text);

  it('never opens one that is closed by repairing it', async () => {
    // Of two shells at one place, with points of one a little beside those of the other, only the cavity is there twice
    const shell = joined([icosphere(12, 6), flipped(icosphere(9, 5))]);
    const beside = { positions: shell.positions.map((v, i) => (i < 30 ? v + 0.012 : v)), indices: shell.indices };
    for (const bone of [joined([ball, pair]), joined([shell, beside])]) {
      await openBench({ bone });
      await repair();
      expect(shownIn(currentStage().id, 'bone')!.version_id).toBe('bone-v1');
    }
    expect(said()).toEqual(['No defects found.', 'The surface is closed and has a volume as it is. The repair would have opened it or changed its volume, so nothing was changed. “Rebuild closed” makes one closed surface of its parts.']);
    expect(toast.success).not.toHaveBeenCalled();
    // What is inside out is turned all the same
    await openBench({ bone: joined([shell, beside, flipped(icosphere(3, 3, [40, 0, 0]))]) });
    await repair();
    expect(toast.success).toHaveBeenCalledWith('Repair finished', { description: 'Repaired: 180 turned triangles. The other steps would have opened the surface or changed its volume, so they were left out. The shape did not change.' });
  });

  it('takes a stray triangle off a closed one, and says so', async () => {
    const [a, b] = ball.indices;
    const above = [0, 1, 2].map((k) => 1.1 * ball.positions[3 * a + k]);
    const fin = { positions: Float32Array.of(...ball.positions, ...above), indices: Uint32Array.of(...ball.indices, a, b, ball.positions.length / 3) };
    await openBench({ tumor: fin });
    const before = shownIn(currentStage().id, 'tumor')!.version_id;
    await fillMeshHoles();
    expect(said()).toEqual(['There are no holes. More than two triangles meet at some edges. Use Repair first.']);
    expect(shownIn(currentStage().id, 'tumor')!.version_id).toBe(before);
    await repair();
    expect(toast.success).toHaveBeenCalledWith('Repair finished', { description: expect.stringMatching(/^Repaired: .*, 1 loose piece that enclosed nothing \(0\.01 cm²\)\. The shape did not change\.$/) as string });
    const { volumeMm3 } = await session().geometry.measure(stored(currentStage().id, 'tumor'));
    expect(volumeMm3).toBeCloseTo(volume(ball), 1);
  });

  it('tells how far the surface moved without the pieces that are gone', async () => {
    const open = withoutFaces(ball, (t) => [0, 1, 2].every((k) => ball.positions[3 * ball.indices[3 * t + k] + 2] > 9));
    await openBench({ tumor: joined([open, transformMesh(sheet(0.3, 0.3, 1, 1), translation([60, 0, 0]))]) });
    await repair();
    const { description } = vi.mocked(toast.warn).mock.calls[0][1] as { description: string }; // more than 1 mm
    expect(description).toMatch(/1 loose piece that enclosed nothing/);
    // That of the new surface over the hole. The loose piece lay 50 mm away.
    const moved = Number(/The surface moved by up to ([0-9.]+) mm/.exec(description)![1]);
    expect([moved > 1, moved < 6]).toEqual([true, true]);
  });

  it('does not say that nothing is wrong with one that crosses itself, which the check has just said', async () => {
    const aside = { positions: ball.positions.map((value, i) => value + (i % 3 ? 0 : 12)), indices: ball.indices };
    await openBench({ bone: joined([ball, aside]) });
    await repair();
    expect(shownIn(currentStage().id, 'bone')!.version_id).toBe('bone-v1');
    const crossed = findings(await session().geometry.quality(joined([ball, aside]), { selfIntersections: true }), null).map(({ text }) => text).find((text) => text.includes('intersection'))!;
    expect(crossed).toMatch(/^\d+ self-intersections\. Repair cannot remove them, “Rebuild closed” can\.$/);
    expect(said()).toEqual([`No other defects. ${crossed}`]);
  });

  it('finds a closed part also where a sheet touches it in a point, and Repair takes the two apart', async () => {
    // A triangle that stands on a corner of the ball
    const corners = ball.positions.length / 3;
    const above = [...ball.indices.subarray(0, 2)].flatMap((v) => [...ball.positions.subarray(3 * v, 3 * v + 3)].map((value) => 1.08 * value));
    const touching = { positions: Float32Array.of(...ball.positions, ...above), indices: Uint32Array.of(...ball.indices, ball.indices[0], corners, corners + 1) };
    await openBench({ tumor: touching });
    await fillMeshHoles();
    setSelection(shownIn(currentStage().id, 'tumor')!, { mode: 'face', elements: Uint32Array.of(ball.indices.length / 3) });
    await fillMeshHoles();
    const beside = 'What is open is a sheet beside a closed part, and this structure has no volume while it is there. The two touch in a point. Use Repair first.';
    expect(said()).toEqual([`There are no holes. ${beside}`, `There is nothing to close at the selected triangles. ${beside}`]);
    await repair();
    expect(toast.success).toHaveBeenCalledWith('Repair finished', { description: expect.stringMatching(/1 loose piece that enclosed nothing \(0\.0\d cm²\)/) as string });
    expect((await session().geometry.measure(stored(currentStage().id, 'tumor'))).volumeMm3).toBeCloseTo(volume(ball), 1);
  });

  it('says what is open when that is no hole', async () => {
    await openBench({ tumor: ball });
    await fillMeshHoles();
    const withSheet = joined([ball, sheet(6, 6, 6, 6)]);
    await openBench({ tumor: withSheet });
    // The check sends the user to Fill holes.
    expect((await session().geometry.checkSolid(withSheet)).problem).toBe('This surface has 1 hole. Use Repair > Fill holes first.');
    await fillMeshHoles();
    await repair();
    const object = shownIn(currentStage().id, 'tumor')!;
    setSelection(object, { mode: 'face', elements: Uint32Array.of(ball.indices.length / 3) });
    await fillMeshHoles();
    // Thicken would make a hollow shell of the ball
    const beside = 'What is open is a sheet beside a closed part, and this structure has no volume while it is there. “Split into loose parts” makes a structure of its own of it.';
    expect(said()).toEqual([
      'There are no holes.',
      `There are no holes. ${beside}`,
      'No other defects. 1 opening is left: a hole with a rim longer than 60.0 mm, or the outline of a sheet. Raise the limit or use “Fill holes”.',
      `There is nothing to close at the selected triangles. ${beside}`,
    ]);
    expect(shownIn(currentStage().id, 'tumor')!.version_id).toBe(object.version_id);
  });

  it('advises Thicken only for a sheet by itself, and the other holes where nothing is open at the selection', async () => {
    await openBench({ dura: sheet(6, 6, 6, 6) });
    await fillMeshHoles();
    setSelection(shownIn(currentStage().id, 'dura')!, { mode: 'face', elements: Uint32Array.of(30) });
    await fillMeshHoles();
    await openBench({ tumor: withoutFaces(ball, (t) => t === 0) });
    setSelection(shownIn(currentStage().id, 'tumor')!, { mode: 'face', elements: Uint32Array.of(700) });
    await fillMeshHoles();
    expect(said()).toEqual([
      'There are no holes. What is open is the outline of a sheet, which encloses nothing. Select triangles at the outline to close it, or use Thicken to give it a volume.',
      'There is nothing to close at the selected triangles. A flat sheet encloses nothing; Thicken gives it a volume.',
      'There is nothing to close at the selected triangles. The holes are elsewhere. Clear the selection to close them.',
    ]);
  });
});

describe('a cut through a structure that was scaled by hand', () => {
  it('shows the volumes of both parts as they are in the world', async () => {
    await openBench({ tumor: icosphere(10, 12) });
    place(currentStage().id, 'tumor', { transform: sized(1.5) });
    const parts = { a: icosphere(9, 8), b: icosphere(5, 8, [14, 0, 0]) };
    await previewCut('tumor', parts, editable()!.start);
    const [stays, removed] = useCut.getState().pending!.volumes;
    expect(stays).toBeCloseTo(volume(parts.a) * 1.5 ** 3, 1);
    expect(removed).toBeCloseTo(volume(parts.b) * 1.5 ** 3, 1);
    cancelCut();
  });
});

it('the volumes of the two parts of a cut count once what parts of the surface share', async () => {
  const ball = icosphere(10, 12);
  const two = joined([ball, icosphere(10, 12, [8, 0, 0])]);
  await openBench({ tumor: two });
  const parts = { a: two, b: sheet(4, 4, 2, 2) };
  await previewCut('tumor', parts, editable()!.start);
  const [stays, removed] = useCut.getState().pending!.volumes;
  const real = volume(await session().geometry.boolean(ball, icosphere(10, 12, [8, 0, 0]), 'union'));
  expect(real).toBeLessThan(volume(ball) * 2 * 0.8);
  expect(stays! / real).toBeCloseTo(1, 2);
  // An open part still has none.
  expect(removed).toBeNull();
  cancelCut();
});

describe('what a tool says about the shape it made', () => {
  const said = (kind: 'success' | 'warn'): string | undefined => vi.mocked(toast[kind]).mock.calls[0]?.[1]?.description;
  /** A ball cut by a plane, which leaves an opening `width` wide, or the cap that was cut off */
  const openBall = (radius: number, n: number, width: number, cap = false): MeshData => {
    const ball = icosphere(radius, n);
    return withoutFaces(ball, (t) => {
      const [x, y, z] = [0, 1, 2].map((axis) => [0, 1, 2].reduce((sum, k) => sum + ball.positions[ball.indices[t * 3 + k] * 3 + axis], 0));
      return (z / Math.hypot(x, y, z) > Math.sqrt(1 - (width / 2 / radius) ** 2)) !== cap;
    });
  };
  /** With one triangle facing the wrong way */
  const turned = (mesh: MeshData, triangle: number): MeshData => {
    const indices = mesh.indices.slice();
    [indices[3 * triangle + 1], indices[3 * triangle + 2]] = [indices[3 * triangle + 2], indices[3 * triangle + 1]];
    return { positions: mesh.positions, indices };
  };
  /** Every triangle by itself and a little smaller, so that thin gaps run between all of them */
  const drawnIn = (mesh: MeshData, share: number): MeshData => {
    const { positions, indices } = soup(mesh);
    for (let i = 0; i < positions.length; i += 9) {
      for (let axis = 0; axis < 3; axis++) {
        const corners = [i + axis, i + 3 + axis, i + 6 + axis];
        const middle = corners.reduce((sum, at) => sum + positions[at], 0) / 3;
        for (const at of corners) positions[at] += (middle - positions[at]) * share;
      }
    }
    return { positions, indices };
  };

  it('names the new surface over an opening that was closed, and how far it lies from the old one', async () => {
    // A ball of 40 mm radius with an opening 30 mm wide: its middle was 14 mm above the lid that closes it.
    await openBench({ skull: openBall(40, 30, 30) });
    await closeMesh(0.8);

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warn).toHaveBeenCalledWith('Make watertight: check the result', expect.objectContaining({ action: expect.objectContaining({ label: 'Undo' }) as object }));
    const [, largest] = /^The surface moved by up to 0\.\d mm\. Openings were closed with new surface up to ([\d.]+) mm from the old one\. It is interpolated, not anatomy\. Compare it with the images or undo\.$/.exec(said('warn')!)!;
    expect(Number(largest)).toBeGreaterThan(14);
    expect(Number(largest)).toBeLessThan(15);
  }, 60_000);

  it('says nothing about openings where there were none', async () => {
    await openBench({ tumor: icosphere(10, 12) });
    await closeMesh(0.6);
    // Overlapping parts become one. What they shared did not count twice in the shape, so nothing shrank.
    await openBench({ tumor: joined([icosphere(10, 12), icosphere(10, 12, [8, 0, 0])]) });
    await closeMesh(0.6);
    expect(toast.warn).not.toHaveBeenCalled();
    expect(vi.mocked(toast.success).mock.calls.map(([title, options]) => [title, options!.description])).toEqual([
      ['Make watertight finished', expect.stringMatching(/^The surface moved by up to 0\.\d mm\.$/)],
      ['Make watertight finished', expect.stringMatching(/^The surface moved by up to 0\.\d mm\.$/)],
    ]);
  }, 60_000);

  it.each<[string, MeshData]>([
    ['has a turned triangle', turned(icosphere(10, 10), 40)],
    ['has thin gaps between its triangles', drawnIn(icosphere(10, 6), 0.01)],
    ['has gaps too narrow for a figure', drawnIn(icosphere(10, 6), 0.025)],
    ['lost one small triangle', withoutFaces(icosphere(10, 16), (t) => t === 77)],
  ])('says nothing about openings either when a surface %s', async (_, tumor) => {
    await openBench({ tumor });
    await closeMesh(0.8);
    expect(toast.warn).not.toHaveBeenCalled();
    expect(said('success')).toMatch(/^The surface moved by up to 0\.\d mm\.$/);
  }, 60_000);

  it('says which parts the new surface does not have', async () => {
    await openBench({ tumor: joined([icosphere(10, 10), sheet(8, 8, 8, 8), icosphere(2, 2)]) });
    await closeMesh(0.8);
    expect(said('warn')).toMatch(/^The surface moved by up to 0\.\d mm\. 2 separate parts \(1\.1\d cm²\) were left out\. Only what encloses a volume, larger than the grid and not inside another part, is in the new surface\. Compare it with the images or undo\.$/);
  }, 60_000);

  it('gives the distance of the new surface over small openings, not the size of its triangles', async () => {
    // Three triangles are missing. The sheet inside is left out and does not count as moved.
    const tumor = joined([withoutFaces(icosphere(10, 8), (t) => [77, 400, 900].includes(t)), sheet(8, 8, 8, 8)]);
    await openBench({ tumor });
    await closeMesh(0.8);
    const [, largest] = /^Openings were closed with new surface up to ([\d.]+) mm from the old one\. It is interpolated, not anatomy\. The surface moved by up to 0\.\d mm\. 1 separate part \(0\.64 cm²\) was left out\./.exec(said('warn')!)!;
    // Nowhere else is the new surface as far from the old one as there.
    const real = sampledDistance(stored(currentStage().id, 'tumor'), tumor, 20);
    expect(real).toBeGreaterThan(0.3);
    expect(Number(largest)).toBeCloseTo(real, 1);
  }, 60_000);

  it('warns when a thin structure loses much of its volume, although nothing moved by 1 mm', async () => {
    // A vessel 2 mm wide
    await openBench({ artery: torus(10, 1, 96, 12) });
    await smoothMesh('laplacian', 10, 0.5);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warn).toHaveBeenCalledWith('Smooth: check the result', expect.anything());
    expect(said('warn')).toBe('The surface moved by up to 0.3 mm. The volume shrank by 44%. Compare it with the images or undo.');
  });

  const vessel = tube(1, 30, 12, 60, true);
  const openVessel = tube(1, 30, 12, 60);
  it.each<[string, MeshData, () => Promise<void>, string]>([
    ['is open at both ends', openVessel, () => smoothMesh('laplacian', 10, 0.5), 'The volume shrank by 44%, measured as if its openings were closed.'],
    ['is open at both ends and becomes a thread', openVessel, () => smoothMesh('laplacian', 60, 1), 'The volume shrank by > 99%, measured as if its openings were closed.'],
    ['lacks one triangle', withoutFaces(vessel, (t) => t === 700), () => smoothMesh('laplacian', 10, 0.5), 'The volume shrank by 45%, measured as if its openings were closed.'],
    ['has a turned triangle', turned(vessel, 700), () => smoothMesh('laplacian', 10, 0.5), 'The volume shrank by 45%.'],
    ['is open and comes with a sheet', joined([openVessel, sheet(6, 6, 6, 6)]), () => smoothMesh('laplacian', 10, 0.5), 'The volume shrank by 44%, measured as if its openings were closed.'],
    ['is open and rebuilt on a coarse grid', tube(0.6, 30, 12, 60), () => closeMesh(0.8), 'The volume shrank by 21%, measured as if its openings were closed.'],
  ])('warns as well when a vessel %s', async (_, artery, change, doubt) => {
    await openBench({ artery });
    await change();
    expect(toast.success).not.toHaveBeenCalled();
    expect(said('warn')).toContain(` ${doubt} Compare it with the images or undo.`);
  }, 60_000);

  it.each<[string, MeshData, () => Promise<void>]>([
    ['an open vessel that keeps its size', openVessel, () => smoothMesh('taubin', 10, 0.5)],
    ['a ball with a wide opening', openBall(10, 16, 18), () => smoothMesh('laplacian', 10, 0.5)],
    ['a vessel whose ends were closed', tube(3, 30, 24, 30), () => repairMesh({ holesMm: 20, fragmentsMm3: 1 })],
    // Across a slit from end to end the new surface is round and not flat, which is no change of what was there.
    ['a slit vessel that was closed', withoutFaces(openVessel, (t) => Math.floor(t / 2) % 12 === 3), () => closeMesh(0.8)],
    // The space below a sheet is none of its own.
    ['a sheet like a dome', openBall(10, 16, 14, true), () => smoothMesh('laplacian', 10, 0.5)],
    ['a flat sheet', sheet(14, 14, 20, 20), () => smoothMesh('laplacian', 5, 0.5)],
  ])('does not speak of the volume of %s', async (_, flap, change) => {
    await openBench({ flap });
    await change();
    const texts = [...vi.mocked(toast.success).mock.calls, ...vi.mocked(toast.warn).mock.calls].map(([, options]) => options!.description);
    expect(texts).toEqual([expect.stringContaining('The surface moved by up to ')]);
    expect(texts[0]).not.toContain('volume');
  }, 60_000);

  /** With a second copy of some triangles that faces the other way, as in files for both sides of a surface. Its corners are the same ones, or lie at the same points. */
  const twoSided = (mesh: MeshData, also: (triangle: number) => boolean = () => true, own = false): MeshData => {
    const { positions, indices } = flipped(mesh);
    const back = indices.filter((_, c) => also(Math.floor(c / 3)));
    return own ? joined([mesh, { positions, indices: back }]) : { positions, indices: Uint32Array.from([...mesh.indices, ...back]) };
  };
  const half = (mesh: MeshData) => (t: number) => mesh.positions[mesh.indices[3 * t] * 3] > 0;
  const ball = icosphere(10, 12);
  const ring = torus(10, 1, 96, 12);

  it.each<[string, MeshData]>([
    ['a ball has every triangle twice', twoSided(ball)],
    ['a ball has every triangle twice, with corners of their own', twoSided(ball, () => true, true)],
    ['half of a ball is there twice', twoSided(ball, half(ball))],
    ['half of a ball is there twice, with corners of their own', twoSided(ball, half(ball), true)],
    ['half of a ring is there twice', twoSided(ring, half(ring))],
    ['a third of a vessel is there twice', twoSided(vessel, (t) => t < vessel.indices.length / 9)],
    ['a ball with an opening has every triangle twice', twoSided(openBall(10, 12, 8))],
  ])('does not say that the volume changed with a repair when %s', async (_, tumor) => {
    await openBench({ tumor });
    await repairMesh({ holesMm: 0, fragmentsMm3: 0 });
    for (const text of [said('success'), said('warn')]) expect(text ?? '').not.toContain('volume');
  }, 60_000);

  it('has nothing to say about the volume of a surface whose two sides lie at the same place', async () => {
    // A tilted disc, thinner than a thousandth of a millimeter
    await openBench({ flap: warped(icosphere(10, 8), (x, y, z) => [x, 0.8 * y - 6e-6 * z, 0.6 * y + 8e-6 * z]) });
    await smoothMesh('laplacian', 10, 0.5);
    expect(toast.warn).not.toHaveBeenCalled();
    expect(said('success')).toMatch(/^The surface moved by up to 0\.\d mm\.$/);
  });

  it.each<[string, MeshData, () => Promise<void>, number]>([
    ['every triangle twice, with corners of their own', twoSided(ring, () => true, true), () => smoothMesh('laplacian', 10, 0.5), 44],
    // Triangles that meet others on both sides of an edge hold still, so less is lost.
    ['one half twice', twoSided(ring, half(ring)), () => smoothMesh('laplacian', 10, 0.5), 21],
    ['one half twice and gets larger triangles', twoSided(ring, half(ring)), () => remeshMesh(1), 9],
  ])('names a real loss of a ring that has %s', async (_, artery, change, loss) => {
    await openBench({ artery });
    await change();
    const [, percent] = /The volume shrank by (\d+)%\./.exec(said('warn') ?? '') ?? [];
    expect(Math.abs(Number(percent) - loss)).toBeLessThanOrEqual(1);
  }, 60_000);

  it('names the new surface over the opening of a ball that has every triangle twice', async () => {
    await openBench({ skull: twoSided(openBall(40, 30, 30)) });
    await closeMesh(0.8);
    const [, largest] = /Openings were closed with new surface up to ([\d.]+) mm from the old one\. It is interpolated, not anatomy\./.exec(said('warn') ?? '')!;
    expect(Number(largest)).toBeGreaterThan(14);
    expect(Number(largest)).toBeLessThan(15);
    expect(said('warn')).not.toContain('volume');
  }, 60_000);

  it('ends well when a thin structure keeps its volume', async () => {
    await openBench({ artery: tube(1, 20, 12, 40, true) });
    await smoothMesh('taubin', 60, 1);
    expect(toast.warn).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('Smooth finished', expect.anything());
  });

  it('offers to undo that change, and nothing that was done after it', async () => {
    await openBench({ artery: torus(10, 1, 96, 12), tumor: icosphere(5, 8) });
    const stage = currentStage();
    await smoothMesh('laplacian', 10, 0.5);
    const smoothed = shownIn(stage.id, 'artery')!.version_id;
    const takeBack = vi.mocked(toast.warn).mock.calls[0][1]!.action!;
    expect(takeBack.label).toBe('Undo');
    changeObject('Hide', 'tumor', { visible: false });
    takeBack.run();
    expect(toast.info).toHaveBeenLastCalledWith('Something else was done since', { description: 'Undo that first, or go back in the history.' });
    expect(shownIn(stage.id, 'artery')!.version_id).toBe(smoothed);
    expect(shownIn(stage.id, 'tumor')!.visible).toBe(false);

    undo();
    takeBack.run();
    expect(shownIn(stage.id, 'artery')!.version_id).toBe('artery-v1');
    takeBack.run();
    expect(toast.info).toHaveBeenLastCalledWith('This has already been undone');
    expect(usePlan.getState().past).toHaveLength(0);
  });
});

describe('checking a surface', () => {
  const tumor = icosphere(10, 8);

  it('gives its lengths in millimeters of the world, also when it was scaled by hand', async () => {
    await openBench({ tumor });
    const stage = currentStage();
    await checkSurface(stage.objects[0]);
    const unscaled = useMeasures.getState().quality['tumor-v1'].edgeLengthMm.mean;
    place(stage.id, 'tumor', { transform: sized(1.5) });
    const scaled = shownIn(stage.id, 'tumor')!;
    // What was found before does not hold for this size.
    expect(useMeasures.getState().quality[checkKey(scaled)]).toBeUndefined();
    await checkSurface(scaled);
    expect(useMeasures.getState().quality[checkKey(scaled)].edgeLengthMm.mean).toBeCloseTo(unscaled * 1.5, 4);
    // Moving a structure changes nothing about it.
    expect(checkKey({ ...scaled, transform: translation([8, 0, 0]) })).toBe('tumor-v1');
  });

  it('says which parts overlap or are inside out, and first what changes the volume most', async () => {
    const speck = (side: number): MeshData => flipped(box([side, side, side], 1, [40, 0, 0]));
    const doubled = joined([tumor, icosphere(10, 8, [10, 0, 0])]);
    const parts = {
      turned: joined([tumor, flipped(icosphere(4, 8, [30, 0, 0]))]), doubled, tumor,
      specked: joined([doubled, speck(0.8)]), mixed: joined([doubled, speck(12), flipped(icosphere(4, 8, [60, 0, 0]))]),
      cavities: joined([tumor, flipped(box([6, 6, 6], 1, [-1, 0, 0])), flipped(box([6, 6, 6], 1, [2, 0, 0]))]),
    };
    await openBench(parts);
    const said: string[][] = [];
    for (const object of currentStage().objects) {
      await checkSurface(object);
      said.push(findings(useMeasures.getState().quality[object.version_id], await measureObject(object)).map((f) => f.text));
    }
    // Two balls of 10 mm, 10 mm apart, share 1.3 mL.
    const shared = expect.stringMatching(/^Parts overlap by about 1\.[23]\d mL\. The volume counts this space once\.$/) as string;
    expect(said.slice(0, 3)).toEqual([
      ['1 part inside out, or a cavity that lies largely outside. Repair turns it as if it were a part.'],
      expect.arrayContaining([shared]),
      ['Closed, manifold, no defects'],
    ]);
    expect(said[3].slice(0, 2)).toEqual([shared, '1 part inside out, or a cavity that lies largely outside. Repair turns it as if it were a part.']);
    expect(said[4].slice(0, 2)).toEqual(['2 parts inside out, or cavities that lie largely outside. Repair turns them as if they were parts.', shared]);
    // The two share half of 6 x 6 x 6 mm.
    expect(said[5][0]).toMatch(/^Cavities overlap or reach out of the surface by about 0\.11 mL\. The volume takes this into account\.$/);
    // Not where the volume that is shown counts it twice, or there is none
    const quality = useMeasures.getState().quality['doubled-v1'];
    for (const size of [{ areaMm2: 2000, volumeMm3: 8300, overlapMm3: 1300 }, { areaMm2: 2000, volumeMm3: null }, null]) {
      expect(findings(quality, size).map((f) => f.text)).toContainEqual(expect.stringMatching(/^Parts overlap by about 1\.[23]\d mL\.$/));
    }
  });

  it('can be stopped like every other calculation', async () => {
    await openBench({ tumor });
    vi.spyOn(session().geometry, 'quality').mockRejectedValue(new CallStopped());
    useMeasures.setState({ quality: {} });
    await checkSurface(currentStage().objects[0]);
    expect(toast.info).toHaveBeenCalledWith('Checking the surface was stopped', { description: 'Nothing was changed.' });
    expect(useMeasures.getState().quality).toEqual({});
  });
});

describe('combining with a structure that is hidden and was never loaded', () => {
  const brain = icosphere(10, 12);
  const lobe = icosphere(6, 12, [8, 0, 0]);

  it('subtracts it', async () => {
    await openBench({ brain, lobe: null });
    const stage = currentStage();
    const fetch = vi.spyOn(api.meshes, 'geometry').mockImplementation(() => Promise.resolve(encodeMesh(lobe).buffer as ArrayBuffer));
    await combineMeshes('lobe', 'subtract');

    expect(toast.error).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith('lobe-v1', 0, expect.anything());
    const expected = volume(await session().geometry.boolean(brain, lobe, 'subtract'));
    expect(expected).toBeLessThan(volume(brain) - 300);
    expect(volume(stored(stage.id, 'brain'))).toBeCloseTo(expected, 3);
  });

  it('subtracts it where the step shows the two', async () => {
    await openBench({ brain, lobe: null });
    const stage = addStep('Surgery');
    place(stage.id, 'brain', { transform: sized(1.5) });
    place(stage.id, 'lobe', { transform: translation([4, 0, 0]) });
    vi.spyOn(api.meshes, 'geometry').mockImplementation(() => Promise.resolve(encodeMesh(lobe).buffer as ArrayBuffer));
    await combineMeshes('lobe', 'subtract');

    expect(toast.error).not.toHaveBeenCalled();
    const expected = volume(await session().geometry.boolean(transformMesh(brain, sized(1.5)), transformMesh(lobe, translation([4, 0, 0])), 'subtract'));
    expect(volume(stored(stage.id, 'brain'))).toBeCloseTo(expected, 2);
    expect(shownIn(stage.id, 'brain')!.transform).toEqual(IDENTITY);
  });

  it.each(['subtract', 'intersect'] as const)('leaves the reconstruction as it is when the other one was moved: %s', async (kind) => {
    await openBench({ brain, lobe });
    const first = currentStage();
    const stage = addStep('Surgery');
    place(stage.id, 'lobe', { transform: translation([4, 0, 0]) });
    await combineMeshes('lobe', kind);
    // The shape comes from where somebody put the lobe. No scan shows that.
    expect(shownIn(first.id, 'brain')!.version_id).toBe('brain-v1');
    const { version_id: made } = shownIn(stage.id, 'brain')!;
    expect(made).not.toBe('brain-v1');
    expect(volume(session().meshes.exact(made)!)).toBeCloseTo(volume(await session().geometry.boolean(brain, transformMesh(lobe, translation([4, 0, 0])), kind)), 2);
    // With that result it is the same, also where nothing is moved.
    setView({ selectedMesh: 'lobe' });
    place(stage.id, 'lobe', { transform: IDENTITY });
    await combineMeshes('brain', kind);
    expect([first, stage].map(({ id }) => shownIn(id, 'lobe')!.version_id === 'lobe-v1')).toEqual([true, false]);
  });

  it('corrects the reconstruction with another one', async () => {
    await openBench({ brain, lobe });
    const first = currentStage();
    const stage = addStep('Surgery');
    await combineMeshes('lobe', 'subtract');
    const made = shownIn(stage.id, 'brain')!.version_id;
    expect([made === 'brain-v1', shownIn(first.id, 'brain')!.version_id]).toEqual([false, made]);
  });

  it('merges it', async () => {
    const nodule = icosphere(3, 8, [20, 0, 0]);
    await openBench({ brain, nodule: null });
    const stage = addStep('Surgery');
    vi.spyOn(api.meshes, 'geometry').mockImplementation(() => Promise.resolve(encodeMesh(nodule).buffer as ArrayBuffer));
    await mergeMeshes('nodule');

    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.warn).not.toHaveBeenCalled();
    expect(shownIn(stage.id, 'nodule')).toBeUndefined();
    expect(volume(stored(stage.id, 'brain'))).toBeCloseTo(volume(brain) + volume(nodule), 2);
  });
});

describe('two structures of which only one lies where it belongs', () => {
  const MOVED = { segmentation_id: 'mask', outdated: true, left_behind: true, left_behind_ids: ['nodule-v1'] };
  const tools = { merge: mergeMeshes, union: (id: string) => combineMeshes(id, 'union'), subtract: (id: string) => combineMeshes(id, 'subtract'), intersect: (id: string) => combineMeshes(id, 'intersect') };
  const both = async (...more: Partial<Mesh>[]) => {
    await openBench({ tumor: icosphere(10, 8), nodule: icosphere(4, 8, [0, 0, 15]) }, ['tumor', 'nodule'].map((id, i) => structure(id, more[i])));
    return addStep('Surgery');
  };
  const versions = (stageId: string) => ['tumor', 'nodule'].map((id) => shownIn(stageId, id)?.version_id);
  afterEach(() => useCase.setState({ segmentations: [], series: [] }));

  it.each(Object.entries(tools))('do not become one, and the message says what to do: %s', async (_what, tool) => {
    const stage = await both({}, MOVED);
    for (const [selected, other] of [['tumor', 'nodule'], ['nodule', 'tumor']]) {
      setView({ selectedMesh: selected });
      await tool(other);
      expect(toast.warn).toHaveBeenLastCalledWith('“Nodule” is not in the right place', {
        description: '“Tumor” is, so these two cannot be combined. Its series was moved after it was made or imported, so it lies where the series lay before. Create the surface again in Segment.', durationMs: 12_000,
      });
      expect(versions(stage.id)).toEqual(['tumor-v1', 'nodule-v1']);
    }
  });

  /** The nodule was drawn on a CT that is not aligned, or of which nothing says so */
  const unaligned = async (severity: 'warning' | 'info') => {
    const stage = await both({}, { segmentation_id: 'mask' });
    useCase.setState({ segmentations: [{ id: 'mask', series_id: 'ct' } as Segmentation], series: [{ id: 'ct', warnings: [{ code: 'unregistered', severity, message: 'Register it first.' }] } as unknown as Series] });
    setView({ selectedMesh: 'tumor' });
    return stage;
  };

  it('also where its series is not aligned', async () => {
    const stage = await unaligned('warning');
    await mergeMeshes('nodule');
    expect(toast.warn).toHaveBeenCalledExactlyOnceWith('“Nodule” is not in the right place', { description: '“Tumor” is, so these two cannot be combined. The structure was drawn on a series that is not aligned. Register it first.', durationMs: 12_000 });
    expect(versions(stage.id)).toEqual(['tumor-v1', 'nodule-v1']);
  });

  it.each(Object.entries(tools))('become one only after a question where nothing confirms the place: %s', async (what, tool) => {
    const stage = await unaligned('info');
    // What they share is needed for an intersection.
    await session().meshes.put('nodule-v1', icosphere(4, 8, [0, 0, what === 'merge' ? 15 : 12]));
    await tool('nodule');
    expect(versions(stage.id)).toEqual(['tumor-v1', 'nodule-v1']);
    const verb = { merge: 'Merge', union: 'Unite', subtract: 'Subtract', intersect: 'Intersect' }[what]!;
    expect(toast.warn).toHaveBeenCalledExactlyOnceWith('“Nodule” may not be in the right place', {
      description: 'The structure was drawn on a series that may not be aligned with the reference series. Register it first. The result would not show that any more.', durationMs: 12_000,
      action: { label: `${verb} anyway`, run: expect.any(Function) as () => void },
    });
    // These two, whatever is selected by then
    setView({ selectedMesh: 'nodule' });
    vi.mocked(toast.warn).mock.lastCall![1]!.action!.run();
    await vi.waitFor(() => expect(shownIn(stage.id, 'tumor')!.version_id).not.toBe('tumor-v1'));
    expect(shownIn(stage.id, 'nodule')?.version_id).toBe(what === 'merge' ? undefined : 'nodule-v1');
    expect(toast.warn).toHaveBeenCalledTimes(1);
  });

  /** Structures drawn on series of these names, and what the server says of their alignment */
  const images = (series: Record<string, 'warning' | 'info' | null>) => useCase.setState({
    segmentations: Object.keys(series).map((id) => ({ id: `${id}-mask`, series_id: id }) as Segmentation),
    series: Object.entries(series).map(([id, severity]) => ({ id, warnings: severity ? [{ code: 'unregistered', severity, message: 'Register it first.' }] : [] }) as unknown as Series),
  });
  const asked = () => vi.mocked(toast.warn).mock.lastCall![1]!.action!;

  it.each([
    ['of another series', 'mr', 'info', 'is'],
    ['of the same one', 'ct', 'info', 'may lie elsewhere'],
    ['of the same one, which is surely not aligned', 'ct', 'warning', 'lies elsewhere'],
  ] as const)('do not become one when a series that is not aligned has left one of them behind, and the other is %s', async (_what, tumor, severity, where) => {
    const stage = await both({ segmentation_id: `${tumor}-mask` }, { ...MOVED, segmentation_id: 'ct-mask' });
    images({ mr: null, ct: severity });
    setView({ selectedMesh: 'tumor' });
    await mergeMeshes('nodule');
    expect(toast.warn).toHaveBeenCalledExactlyOnceWith('“Nodule” is not in the right place', {
      description: `“Tumor” ${where}, so these two cannot be combined. Its series was moved after it was made or imported, so it lies where the series lay before. Create the surface again in Segment.`, durationMs: 12_000,
    });
    expect(versions(stage.id)).toEqual(['tumor-v1', 'nodule-v1']);
  });

  it('become one without a question where both belong to one series, aligned or not', async () => {
    const stage = await both({ segmentation_id: 'ct-mask' }, { segmentation_id: 'ct-mask' });
    images({ ct: 'warning' });
    setView({ selectedMesh: 'tumor' });
    await mergeMeshes('nodule');
    expect(toast.warn).not.toHaveBeenCalled();
    expect(shownIn(stage.id, 'nodule')).toBeUndefined();
  });

  it.each(['warning', 'info'] as const)('become one only after a question where two series are not aligned: %s', async (severity) => {
    const stage = await both({ segmentation_id: 'ct-mask' }, { segmentation_id: 'pet-mask' });
    images({ ct: severity, pet: severity });
    setView({ selectedMesh: 'tumor' });
    await mergeMeshes('nodule');
    expect(toast.warn).toHaveBeenCalledExactlyOnceWith('“Tumor” and “Nodule” may not fit together', expect.objectContaining({
      description: 'Neither is known to be in the right place, and they do not come from the same series. The result would say so only of “Tumor”.',
    }));
    expect(versions(stage.id)).toEqual(['tumor-v1', 'nodule-v1']);
    asked().run();
    await vi.waitFor(() => expect(shownIn(stage.id, 'nodule')).toBeUndefined());
  });

  it('are asked about without a warning that would be wrong: what is said of the first one still holds for the result', async () => {
    await both({ segmentation_id: 'ct-mask' });
    images({ ct: 'info' });
    setView({ selectedMesh: 'tumor' });
    await mergeMeshes('nodule');
    expect(toast.warn).toHaveBeenCalledExactlyOnceWith('“Tumor” may not be in the right place', expect.objectContaining({
      description: 'The structure was drawn on a series that may not be aligned with the reference series. Register it first.',
    }));
  });

  it('become one in the step in which that was asked, or nowhere', async () => {
    const stage = await unaligned('info');
    await mergeMeshes('nodule');
    const later = addStep('Later');
    asked().run();
    expect(toast.warn).toHaveBeenLastCalledWith('Another step is shown now', { description: 'Open “Surgery” to combine these two there.' });
    await new Promise((resolve) => setTimeout(resolve));
    for (const { id } of [stage, later]) expect(versions(id)).toEqual(['tumor-v1', 'nodule-v1']);
  });

  it('become one that stays selected, also when the first one got its final id since the question', async () => {
    await unaligned('info');
    await duplicateObject('tumor');
    const copy = currentStage().objects.at(-1)!;
    setView({ selectedMesh: copy.mesh_id });
    await mergeMeshes('nodule');
    const stored = new Map([[copy.mesh_id, 'M1'], [copy.version_id, 'V1']]);
    noteFinalIds(stored);
    useCase.setState((s) => ({ meshes: s.meshes.map((mesh) => (mesh.id === copy.mesh_id ? { ...mesh, id: 'M1' } : mesh)) }));
    applyIds(stored);
    asked().run();
    await vi.waitFor(() => expect(shownIn(currentStage().id, 'nodule')).toBeUndefined());
    expect(view().selectedMesh).toBe('M1');
  });

  it('become one where both lie at the former place', async () => {
    const stage = await both({ ...MOVED, left_behind_ids: ['tumor-v1'] }, MOVED);
    setView({ selectedMesh: 'tumor' });
    await mergeMeshes('nodule');
    expect(toast.warn).not.toHaveBeenCalled();
    expect(shownIn(stage.id, 'nodule')).toBeUndefined();
  });
});

describe('merging two structures into one', () => {
  const tumor = icosphere(10, 12);

  it('is refused for solids that overlap, because each would keep its surface inside the other', async () => {
    const core = icosphere(5, 12, [2, 0, 0]);
    await openBench({ tumor, core });
    const stage = addStep('Surgery');
    await mergeMeshes('core');

    expect(toast.warn).toHaveBeenCalledWith('Core and Tumor overlap', expect.objectContaining({
      description: expect.stringMatching(/^They share 0\.5\d mL\. Merged, each would keep its surface inside the other\. Unite them instead\.$/) as string,
      action: expect.objectContaining({ label: 'Unite' }) as object,
    }));
    // Nothing was changed.
    expect(stage.operations).toHaveLength(0);
    expect(currentStage().operations).toHaveLength(0);
    expect(shownIn(stage.id, 'tumor')!.version_id).toBe('tumor-v1');
    expect(shownIn(stage.id, 'core')!.version_id).toBe('core-v1');

    // The offer unites them: the volume is that of the outer one.
    vi.mocked(toast.warn).mock.calls[0][1]!.action!.run();
    await vi.waitFor(() => expect(shownIn(stage.id, 'tumor')!.version_id).not.toBe('tumor-v1'));
    expect(toast.error).not.toHaveBeenCalled();
    expect(volume(stored(stage.id, 'tumor'))).toBeCloseTo(volume(tumor), 1);
  });

  describe('offers to unite the two that overlap instead', () => {
    const beta = icosphere(10, 12, [15, 0, 0]);
    const refused = async () => {
      await openBench({ alpha: tumor, beta, gamma: icosphere(12, 12) });
      addStep('Surgery');
      await mergeMeshes('beta');
      const [[title, options]] = vi.mocked(toast.warn).mock.calls;
      expect(title).toBe('Beta and Alpha overlap');
      expect(options!.action!.label).toBe('Unite');
      return { stage: currentStage(), unite: () => options!.action!.run() };
    };

    it('whatever is selected by then, and leaves one structure', async () => {
      const { stage, unite } = await refused();
      setView({ selectedMesh: 'gamma' });
      unite();
      await vi.waitFor(() => expect(currentStage().operations).toHaveLength(1));

      expect(toast.error).not.toHaveBeenCalled();
      expect(shownIn(stage.id, 'gamma')!.version_id).toBe('gamma-v1');
      expect(currentStage().objects.map((o) => o.mesh_id)).toEqual(['alpha', 'gamma']);
      // What the two shared counts once, and nothing of them is left out.
      const shared = volume(await session().geometry.boolean(tumor, beta, 'intersect'));
      expect(shared).toBeGreaterThan(300);
      expect(volume(stored(stage.id, 'alpha'))).toBeCloseTo(volume(tumor) + volume(beta) - shared, 1);
      expect(usePlan.getState().past.at(-1)!.label).toBe('Unite Beta with Alpha');
      undo();
      expect(currentStage().objects.map((o) => o.version_id)).toEqual(['alpha-v1', 'beta-v1', 'gamma-v1']);
    });

    it('in the step in which they overlap', async () => {
      const { stage, unite } = await refused();
      const later = addStep('Resection');
      unite();
      await vi.waitFor(() => expect(shownIn(stage.id, 'beta')).toBeUndefined());
      expect(later.objects).toHaveLength(3);
      expect(currentStage()).toBe(later);
      expect(toast.info).toHaveBeenCalledWith(`The change was made in “${stage.name}”`, expect.anything());
    });

    it('unless one of them has been moved or locked since', async () => {
      const { stage, unite } = await refused();
      place(stage.id, 'beta', { transform: translation([40, 0, 0]) });
      unite();
      await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith('Combining did not work', expect.objectContaining({ message: CHANGED })));
      place(stage.id, 'beta', { transform: IDENTITY });
      changeObject('Lock', 'beta', { locked: true });
      unite();
      await vi.waitFor(() => expect(toast.info).toHaveBeenCalledWith('“Beta” is locked', { description: 'Unlock it in the list on the left to change it.' }));
      expect(currentStage().operations).toHaveLength(0);
      expect(currentStage().objects.map((o) => o.version_id)).toEqual(['alpha-v1', 'beta-v1', 'gamma-v1']);
    });
  });

  it('is refused for a structure that is locked, because it would disappear', async () => {
    await openBench({ tumor, nodule: icosphere(3, 8, [20, 0, 0]) });
    changeObject('Lock', 'nodule', { locked: true });
    await mergeMeshes('nodule');
    expect(toast.info).toHaveBeenCalledWith('“Nodule” is locked', { description: 'Unlock it in the list on the left to change it.' });
    expect(currentStage().objects.map((o) => o.version_id)).toEqual(['tumor-v1', 'nodule-v1']);
    expect(currentStage().operations).toHaveLength(0);
  });

  it('says how much two solids share that overlap in part', async () => {
    await openBench({ tumor, other: icosphere(10, 12, [15, 0, 0]) });
    await mergeMeshes('other');
    // Two spheres of 10 mm, 15 mm apart, share a lens of 0.36 mL.
    expect(toast.warn).toHaveBeenCalledWith('Other and Tumor overlap', expect.objectContaining({ description: expect.stringMatching(/^They share 0\.3\d mL\./) as string }));
    expect(currentStage().operations).toHaveLength(0);
  });

  it('keeps both volumes when the solids lie apart', async () => {
    const nodule = icosphere(3, 8, [20, 0, 0]);
    await openBench({ tumor, nodule });
    const stage = addStep('Surgery');
    await mergeMeshes('nodule');
    expect(toast.warn).not.toHaveBeenCalled();
    expect(shownIn(stage.id, 'nodule')).toBeUndefined();
    expect(volume(stored(stage.id, 'tumor'))).toBeCloseTo(volume(tumor) + volume(nodule), 2);
  });

  it('takes a cavity out of the volume: a closed surface that faces inwards', async () => {
    const cavity = flipped(icosphere(4, 8));
    await openBench({ tumor, cavity });
    const stage = addStep('Surgery');
    await mergeMeshes('cavity');
    expect(toast.warn).not.toHaveBeenCalled();
    expect(volume(stored(stage.id, 'tumor'))).toBeCloseTo(volume(tumor) - volume(cavity), 2);
  });

  it.each<[string, MeshData, MeshData, string]>([
    ['the other one is inside out', box([20, 20, 20]), flipped(box([10, 10, 10], 1, [40, 0, 0])), 'Nodule'],
    ['a part of the first one is', joined([box([20, 20, 20]), flipped(box([10, 10, 10], 1, [40, 0, 0]))]), box([10, 10, 10], 1, [0, 40, 0]), 'Tumor'],
    // That they overlap could not be told from such a surface either.
    ['a part of the first one is and they overlap', joined([box([20, 20, 20]), flipped(box([10, 10, 10], 1, [40, 0, 0]))]), box([10, 10, 10], 1, [12, 0, 0]), 'Tumor'],
    ['a part of both is', flipped(box([20, 20, 20])), flipped(box([10, 10, 10], 1, [40, 0, 0])), 'Nodule or Tumor'],
  ])('is refused when %s, because that part would be taken away from the volume', async (_, tumor, nodule, name) => {
    await openBench({ tumor, nodule });
    const first = currentStage();
    await mergeMeshes('nodule');
    expect(vi.mocked(toast.warn).mock.calls).toEqual([[`Part of ${name} is inside out`, expect.objectContaining({ description: 'Merged, it would be taken away from the volume instead of being added. Use Repair on that structure first, unless it is a cavity that lies largely outside.' })]]);
    expect(usePlan.getState().document.data.stages).toEqual([first]);
  });

  it('merges after the repair that is advised', async () => {
    await openBench({ tumor: box([20, 20, 20]), nodule: flipped(box([10, 10, 10], 1, [40, 0, 0])) });
    setView({ selectedMesh: 'nodule' });
    await repairMesh({ holesMm: 0, fragmentsMm3: 0 });
    setView({ selectedMesh: 'tumor' });
    await mergeMeshes('nodule');
    expect(toast.warn).not.toHaveBeenCalled();
    expect(volume(stored(currentStage().id, 'tumor'))).toBeCloseTo(9000, 2);
  });

  it.each<[string, MeshData, MeshData, number | null]>([
    ['two solids that share a wall', box([10, 10, 10]), box([10, 10, 10], 1, [10, 0, 0]), 2000],
    ['two halves of a cube', box([5, 10, 10], 1, [-2.5, 0, 0]), box([5, 10, 10], 1, [2.5, 0, 0]), 1000],
    ['an open surface and a cavity', withoutFaces(box([20, 20, 20]), (t) => t === 0), flipped(box([4, 4, 4])), null],
    ['two open surfaces that face inwards', flipped(sheet(8, 8, 2, 2)), flipped(withoutFaces(box([4, 4, 4], 1, [20, 0, 0]), (t) => t === 0)), null],
  ])('asks nothing for %s', async (_, tumor, nodule, expected) => {
    await openBench({ tumor, nodule });
    await mergeMeshes('nodule');
    expect(toast.warn).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(shownIn(currentStage().id, 'nodule')).toBeUndefined();
    const merged = enclosedVolume(stored(currentStage().id, 'tumor'));
    if (expected === null) expect(merged).toBeNull();
    else expect(merged).toBeCloseTo(expected, 2);
  });

  describe('with a cavity that reaches out of one of them', () => {
    /** The cavity has a part of its space outside of the ball: up to 2 mm at x = 20 */
    const skull = joined([icosphere(20, 12), flipped(icosphere(10, 12, [12, 0, 0]))]);

    it('is refused where the other one lies in there, because that would be missing from the volume', async () => {
      const nodule = icosphere(3, 12, [21, 0, 0]);
      await openBench({ skull, nodule });
      const first = currentStage();
      await mergeMeshes('nodule');
      const [[title, options]] = vi.mocked(toast.warn).mock.calls;
      expect([title, options!.description]).toEqual(['Nodule and Skull meet at a cavity', expect.stringMatching(/^A cavity of one of them reaches out to where the other one is\. Merged, 0\.0\d mL would be missing from the volume\. Unite them instead\.$/)]);
      expect(usePlan.getState().document.data.stages).toEqual([first]);

      options!.action!.run();
      await vi.waitFor(() => expect(shownIn(currentStage().id, 'nodule')).toBeUndefined());
      const [alone, united] = [await session().geometry.measure(skull), await session().geometry.measure(stored(currentStage().id, 'skull'))];
      expect(Math.abs(united.volumeMm3! - alone.volumeMm3! - volume(nodule))).toBeLessThan(alone.volumeMm3! / 1000);
    });

    it('asks nothing where the other one lies elsewhere', async () => {
      await openBench({ skull, nodule: icosphere(3, 12, [-25, 0, 0]) });
      await mergeMeshes('nodule');
      expect(toast.warn).not.toHaveBeenCalled();
      expect(shownIn(currentStage().id, 'nodule')).toBeUndefined();
    });
  });

  it('merges where the step shows the two, and looks for the overlap there', async () => {
    // Apart as they were made, but moved into each other by hand.
    const nodule = icosphere(3, 8, [20, 0, 0]);
    await openBench({ tumor, nodule });
    place(currentStage().id, 'nodule', { transform: translation([-12, 0, 0]) });
    await mergeMeshes('nodule');
    expect(toast.warn).toHaveBeenCalledWith('Nodule and Tumor overlap', expect.anything());
    expect(currentStage().operations).toHaveLength(0);
  });

  it('merges with a warning when it cannot be told whether the solids overlap', async () => {
    const nodule = icosphere(3, 8, [20, 0, 0]);
    await openBench({ tumor, nodule });
    const stage = addStep('Surgery');
    vi.spyOn(session().geometry, 'boolean').mockRejectedValue(new GeometryError('not_solid', 'The surface is not a closed solid.'));
    await mergeMeshes('nodule');
    expect(shownIn(stage.id, 'nodule')).toBeUndefined();
    expect(toast.warn).toHaveBeenCalledWith('Check the surface', expect.objectContaining({ description: 'It could not be told whether Nodule and Tumor overlap. If they do, each keeps its surface inside the other. Undo and unite them instead.' }));
  });

  it.each(['too_large', 'internal'] as const)('merges with that warning as well when the calculation of the overlap fails (%s)', async (code) => {
    await openBench({ tumor, nodule: icosphere(3, 8, [20, 0, 0]) });
    vi.spyOn(session().geometry, 'boolean').mockRejectedValue(new GeometryError(code, 'It did not work.'));
    await mergeMeshes('nodule');
    expect(toast.error).not.toHaveBeenCalled();
    expect(currentStage().objects.map((o) => o.mesh_id)).toEqual(['tumor']);
    expect(toast.warn).toHaveBeenCalledWith('Check the surface', expect.anything());
  });

  it('merges nothing when the calculation of the overlap was stopped', async () => {
    await openBench({ tumor, nodule: icosphere(3, 8, [20, 0, 0]) });
    vi.spyOn(session().geometry, 'boolean').mockRejectedValue(new CallStopped());
    await mergeMeshes('nodule');
    expect(toast.info).toHaveBeenCalledWith('Merging was stopped', { description: 'Nothing was changed.' });
    expect(currentStage().objects.map((o) => o.version_id)).toEqual(['tumor-v1', 'nodule-v1']);
  });

  it('is refused when one of the two changed while it was computed', async () => {
    const nodule = icosphere(3, 8, [20, 0, 0]);
    const { meshes } = await openBench({ tumor, nodule });
    const stage = currentStage();
    const real = session().geometry.merge;
    vi.spyOn(session().geometry, 'merge').mockImplementation(async (parts) => {
      await meshes.put('nodule-other', icosphere(2, 8, [20, 0, 0]));
      place(stage.id, 'nodule', { version_id: 'nodule-other' });
      return real(parts);
    });
    await mergeMeshes('nodule');
    expect(toast.error).toHaveBeenCalledWith('Merging did not work', expect.objectContaining({ message: CHANGED }));
    expect(shownIn(stage.id, 'nodule')!.version_id).toBe('nodule-other');
    expect(shownIn(stage.id, 'tumor')!.version_id).toBe('tumor-v1');
  });
});

describe('a panel tool that is still computing', () => {
  const tumor = icosphere(10, 8);

  it('writes its result into the step it was started in when another step is chosen meanwhile', async () => {
    const { meshes } = await openBench({ tumor });
    const anatomy = currentStage();
    const surgery = addStep('Resection');
    // In the second step most of the tumor has been taken out.
    await meshes.put('tumor-resected', icosphere(3, 8));
    place(surgery.id, 'tumor', { version_id: 'tumor-resected' });
    showStep(anatomy.id);

    const smooth = held('smooth');
    const running = smoothMesh('taubin', 5, 0.5);
    await smooth.started();
    showStep(surgery.id);
    smooth.release();
    await running;

    expect(shownIn(surgery.id, 'tumor')!.version_id).toBe('tumor-resected');
    expect(shownIn(anatomy.id, 'tumor')!.version_id).not.toBe('tumor-v1');
    expect(toast.info).toHaveBeenCalledWith(`The change was made in “${anatomy.name}”`, { description: 'That is the step the tool was started in.' });
  });

  it('is refused when the structure was changed meanwhile, as by undo', async () => {
    const { meshes } = await openBench({ tumor });
    const stage = currentStage();
    const smooth = held('smooth');
    const running = smoothMesh('taubin', 5, 0.5);
    await smooth.started();
    await meshes.put('tumor-other', icosphere(9, 8));
    place(stage.id, 'tumor', { version_id: 'tumor-other' });
    smooth.release();
    await running;

    expect(shownIn(stage.id, 'tumor')!.version_id).toBe('tumor-other');
    expect(toast.error).toHaveBeenCalledWith('Smoothing did not work', expect.objectContaining({ message: CHANGED }));
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warn).not.toHaveBeenCalled();
  });

  it('does not report success when the structure was taken out of the step meanwhile', async () => {
    await openBench({ tumor });
    const smooth = held('smooth');
    const running = smoothMesh('taubin', 5, 0.5);
    await smooth.started();
    changeStage('Remove', (stage) => ({ ...stage, objects: stage.objects.filter((o) => o.mesh_id !== 'tumor') }));
    smooth.release();
    await running;

    expect(toast.error).toHaveBeenCalledWith('Smoothing did not work', expect.objectContaining({ message: CHANGED }));
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warn).not.toHaveBeenCalled();
  });

  it('is refused when the second structure of a combination was moved meanwhile', async () => {
    await openBench({ tumor, other: icosphere(6, 8, [8, 0, 0]) });
    const stage = currentStage();
    const combine = held('boolean');
    const running = combineMeshes('other', 'subtract');
    await combine.started();
    place(stage.id, 'other', { transform: translation([0, 5, 0]) });
    combine.release();
    await running;

    expect(shownIn(stage.id, 'tumor')!.version_id).toBe('tumor-v1');
    expect(toast.error).toHaveBeenCalledWith('Combining did not work', expect.objectContaining({ message: CHANGED }));
  });

  it('leaves a region that was marked on another structure meanwhile on that one', async () => {
    const other = icosphere(6, 4, [30, 0, 0]);
    await openBench({ tumor, other });
    const stage = currentStage();
    const smooth = held('smooth');
    const running = smoothMesh('taubin', 5, 0.5);
    await smooth.started();
    setView({ selectedMesh: 'other' });
    const selection = { mode: 'face' as const, elements: Uint32Array.of(3, 4, 5, 6) };
    setSelection(shownIn(stage.id, 'other')!, selection);
    smooth.release();
    await running;

    expect(shownIn(stage.id, 'tumor')!.version_id).not.toBe('tumor-v1');
    expect(useEdit.getState()).toMatchObject({ meshId: 'other', versionId: 'other-v1', selection });
    // The next tool works on what was marked.
    await deleteRegion();
    expect(stored(stage.id, 'other').indices.length).toBe(other.indices.length - 4 * 3);
  });

  it('changes nothing and says so when it was stopped', async () => {
    await openBench({ tumor });
    const stage = currentStage();
    vi.spyOn(session().geometry, 'smooth').mockRejectedValue(new CallStopped());
    await smoothMesh('taubin', 5, 0.5);

    expect(toast.info).toHaveBeenCalledWith('Smoothing was stopped', { description: 'Nothing was changed.' });
    expect(toast.error).not.toHaveBeenCalled();
    expect(shownIn(stage.id, 'tumor')!.version_id).toBe('tumor-v1');
  });
});

describe('choosing another version as the reconstruction', () => {
  const edited = { id: 'tumor-edited', kind: 'edited', number: 2 } as const;
  const open = async () => {
    const { meshes } = await openBench({ tumor: icosphere(10, 8) });
    await meshes.put('tumor-edited', icosphere(9, 8));
    await meshes.put('tumor-cut', icosphere(6, 8));
    return addStep('Resection');
  };

  it('says so when the step shows a simulated shape, which stays', async () => {
    const surgery = await open();
    place(surgery.id, 'tumor', { version_id: 'tumor-cut' });
    await restoreVersion(edited, 'tumor');
    expect(usePlan.getState().document.data.stages.map((stage) => stage.objects[0].version_id)).toEqual(['tumor-edited', 'tumor-cut']);
    expect(vi.mocked(toast.info).mock.calls).toEqual([['Version 2 is now the reconstruction of Tumor', expect.objectContaining({
      description: 'This step shows a simulated shape and goes on showing it. “Use here” puts the version into this step.',
    })]]);
  });

  it('needs no words when the step shows the version then', async () => {
    const surgery = await open();
    await restoreVersion(edited, 'tumor');
    expect(shownIn(surgery.id, 'tumor')!.version_id).toBe('tumor-edited');
    expect(toast.info).not.toHaveBeenCalled();
  });
});

describe('a mask from a surface', () => {
  const tumor = icosphere(10, 8);
  const series = (id: string, sequence: Series['sequence'], spacing: Vec3) => ({ id, sequence, description: '', metadata: {}, spacing }) as unknown as Series;
  const open = async () => {
    await openBench({ tumor });
    useCase.setState({ case: { reference_series_id: 'series-1' } as Case, series: [series('series-1', 'T1', [1, 1, 1]), series('thick', 'T2', [0.5, 0.5, 2]), series('maps', 'FMRI', [3, 3, 3])] });
    setView({ seriesId: 'series-1' });
    usePlan.setState({ meta: { ...usePlan.getState().meta, id: 'plan-1' } });
    return {
      addVersion: vi.spyOn(api.meshes, 'addVersion').mockResolvedValue({ id: 'tumor-v2' } as MeshVersion),
      voxelize: vi.spyOn(api.meshes, 'voxelize').mockResolvedValue({ id: 'mask-1', name: 'Tumor (from surface)' } as Segmentation),
    };
  };

  it('is made where the step shows a structure that was moved by hand', async () => {
    const { addVersion, voxelize } = await open();
    const stage = currentStage();
    place(stage.id, 'tumor', { transform: translation([8, 0, 0]) });
    await surfaceToMask();

    // The server gets the surface at its place in the step, as a simulated version of this plan.
    expect(addVersion).toHaveBeenCalledWith('tumor', { kind: 'simulated', label: `Position in “${stage.name}”`, plan_id: 'plan-1', parent_version_id: 'tumor-v1', tissue: { scale: 1, tumors: ['tumor'], other: false } }, expect.anything());
    const { min, max } = boundsOf(decodeMesh(addVersion.mock.calls[0][2]));
    expect((min[0] + max[0]) / 2).toBeCloseTo(8, 3);
    expect(max[0] - min[0]).toBeCloseTo(20, 1);
    expect(voxelize).toHaveBeenCalledWith('tumor', { series_id: 'series-1', version_id: 'tumor-v2', name: 'Tumor (from surface)' });
    expect(toast.success).toHaveBeenCalledWith('Mask created', { description: '“Tumor (from surface)” on T1 (voxels of 1.0 mm), where the structure was moved to. You find it in Segment mode.' });
    // The step keeps the structure and its position as they were.
    expect(shownIn(stage.id, 'tumor')).toMatchObject({ version_id: 'tumor-v1', transform: translation([8, 0, 0]) });
  });

  it('comes from a copy that says by how much the structure was resized: it can be used in a step later', async () => {
    const { addVersion } = await open();
    place(currentStage().id, 'tumor', { transform: [0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1] });
    await surfaceToMask();
    expect(addVersion.mock.calls[0][1].tissue).toEqual({ scale: 0.125, tumors: ['tumor'], other: false });
  });

  it('is made from the stored surface when the structure lies where it was made', async () => {
    const { addVersion, voxelize } = await open();
    await surfaceToMask();
    expect(addVersion).not.toHaveBeenCalled();
    expect(voxelize).toHaveBeenCalledWith('tumor', { series_id: 'series-1', version_id: 'tumor-v1', name: 'Tumor (from surface)' });
    expect(toast.success).toHaveBeenCalledWith('Mask created', { description: '“Tumor (from surface)” on T1 (voxels of 1.0 mm). You find it in Segment mode.' });
  });

  it('says how coarse the image is it was made on, and how to get a finer one', async () => {
    await open();
    setView({ seriesId: 'maps' });
    await surfaceToMask();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warn).toHaveBeenCalledWith('Mask created', expect.objectContaining({
      description: '“Tumor (from surface)” on Functional MRI (voxels of 3.0 mm). You find it in Segment mode. Those of the reference series measure 1.0 mm. Show the reference series first for a finer mask.',
    }));
    // Twice as coarse is no reason to warn.
    setView({ seriesId: 'thick' });
    await surfaceToMask();
    expect(toast.success).toHaveBeenCalledWith('Mask created', { description: '“Tumor (from surface)” on T2 (voxels of 0.5 × 0.5 × 2.0 mm). You find it in Segment mode.' });
    expect(toast.warn).toHaveBeenCalledTimes(1);
  });

  it('is not announced in another case that was opened meanwhile', async () => {
    const { voxelize } = await open();
    voxelize.mockImplementation(async () => {
      useCase.setState({ case: { id: 'other' } as Case, segmentations: [] });
      return { id: 'mask-1', case_id: 'case', name: 'Tumor (from surface)' } as Segmentation;
    });
    await surfaceToMask();
    expect([useCase.getState().segmentations, vi.mocked(toast.success).mock.calls, vi.mocked(toast.warn).mock.calls]).toEqual([[], [], []]);
  });

  it('is refused for a moved structure as long as the plan is not stored', async () => {
    const { addVersion, voxelize } = await open();
    usePlan.setState({ meta: { ...usePlan.getState().meta, id: null } });
    place(currentStage().id, 'tumor', { transform: translation([8, 0, 0]) });
    await surfaceToMask();
    expect(toast.error).toHaveBeenCalledWith('Creating the mask did not work', expect.objectContaining({ message: 'The plan has to be saved first. Check the connection and try again.' }));
    expect(addVersion).not.toHaveBeenCalled();
    expect(voxelize).not.toHaveBeenCalled();
  });
});
