import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Mesh, PlanData, TissueRecord } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import { mergeMeshes } from '@/lib/geometry/parts';
import { weldExact } from '@/lib/geometry/weld';
import { enclosedVolume } from '@/lib/geometry/measure';
import { box, flipped, icosphere, translated, warped } from '@/lib/geometry/testing/shapes';
import { formatVolume } from '@/lib/format';
import { IDENTITY } from '@/lib/vec';
import { openBench, resetBench, serveSurface } from './analysis.fixtures';
import { useCase } from './case';
import { clearLive, live } from '../engine/live';
import { session } from '../session';
import { compareWith, hasWallsInside, isInexact, measureObject, overlapNote, resections, REPLACED_NOTICE, resetMeasures, RESIZED_NOTICE, showHeat, sizeOf, useMeasures, type Size } from './measures';
import { subdivideMesh } from './mesh-tools';
import { applyIds, changeData, changeObject, currentStage, planData, resetPlan, undo, usePlan } from './plan';
import { initialPlanData, insertStage, updateStage } from './plan-data';
import { JOINED_NOTICE, SIZES_NOTICE, UNMARKED_NOTICE, UNRECORDED_NOTICE, useTissue } from './tissue';
import { resetView, setView } from './view';

// A workstation without a browser: see analysis.fixtures.ts
vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

const mesh = (id: string, structure: string, versionId: string, more: Partial<Mesh> = {}): Mesh =>
  ({ id, name: id, structure, plan_id: null, origin: 'segmentation', color: '#ffffff', opacity: 1, parent_mesh_id: null, current_version: { id: versionId, sha256: '' }, original_version: { id: `${id}-v1`, sha256: '' }, left_behind_ids: [], reconstruction_ids: [`${id}-v1`, versionId], ...more }) as unknown as Mesh;
const size = (ml: number, overlapMl = 0): Size => ({ areaMm2: 0, volumeMm3: ml * 1000, overlapMm3: overlapMl * 1000 });
/** Version 1 of the tumor has 20 mL. The plan resects it to 4 mL. Version 2, 30 mL, came later. */
const SIZES: Record<string, Size> = { 'tumor-v1': size(20), 'tumor-v2': size(30), 'tumor-resected': size(4) };

/** A plan made with version 1 of the tumor: the first step shows it, the second what is left after the resection. */
function plan(): PlanData {
  const data = initialPlanData([mesh('brain', 'brain', 'brain-v1'), mesh('tumor', 'tumor', 'tumor-v1')]);
  const next = insertStage(data, data.stages[0].id, 'Resection', 'resection');
  return updateStage(next, next.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, version_id: 'tumor-resected' } : o)) }));
}
const rows = (data: PlanData, step: number) => resections(data, data.stages[step], SIZES).rows;
/** What the surface that the resection left says of itself */
const says = (record: Partial<TissueRecord> | null): void => useTissue.setState({ known: { 'tumor-resected': record && { scale: 1, tumors: ['tumor'], other: false, ...record } } });

beforeEach(() => {
  resetPlan();
  says({});
});

describe('extent of resection in a step', () => {
  it('is measured against the tumor as the first step of the plan shows it', () => {
    useCase.setState({ meshes: [mesh('brain', 'brain', 'brain-v1'), mesh('tumor', 'tumor', 'tumor-v1')] });
    const data = plan();
    expect(rows(data, 1)).toEqual([{ meshId: 'tumor', name: 'tumor', color: '#ffffff', originalMm3: 20000, residualMm3: 4000, extent: 0.8, replaced: false, overlapping: false }]);
    expect(rows(data, 0)[0]).toMatchObject({ originalMm3: 20000, residualMm3: 20000, extent: 0, replaced: false });
  });

  it('keeps to that surface when the case got another one since, and says so', () => {
    // Rebuilt after a correction of the segmentation, or corrected in another plan: version 2 is the current one.
    useCase.setState({ meshes: [mesh('brain', 'brain', 'brain-v1'), mesh('tumor', 'tumor', 'tumor-v2')] });
    const data = plan();
    expect(rows(data, 1)[0]).toMatchObject({ originalMm3: 20000, residualMm3: 4000, extent: 0.8, replaced: true });
    // Nothing is resected in the first step: 0%, and not a third.
    expect(rows(data, 0)[0]).toMatchObject({ originalMm3: 20000, residualMm3: 20000, extent: 0, replaced: true });
    expect(REPLACED_NOTICE).toMatch(/first step/);
  });

  it('takes a correction of the open plan as the surface the case has', () => {
    useCase.setState({ meshes: [mesh('brain', 'brain', 'brain-v1'), mesh('tumor', 'tumor', 'tumor-v2')] });
    usePlan.setState((s) => ({ document: { ...s.document, corrected: { tumor: 'tumor-v1' } } }));
    expect(rows(plan(), 1)[0]).toMatchObject({ originalMm3: 20000, extent: 0.8, replaced: false });
  });

  it('is the same when an older plan has the tumor resized in its first step', () => {
    useCase.setState({ meshes: [mesh('brain', 'brain', 'brain-v1'), mesh('tumor', 'tumor', 'tumor-v1')] });
    const TWICE = [2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1];
    const sizes = { ...SIZES, 'tumor-resected': size(8) };
    const shownAs = (data: PlanData, step: number, change: { version_id?: string; transform?: number[] }) =>
      updateStage(data, data.stages[step].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, ...change } : o)) }));
    const resected = { id: 'resect', type: 'resect', label: '', at: '', params: {}, metrics: [], changes: [{ mesh_id: 'tumor', before_version_id: 'tumor-v1', after_version_id: 'tumor-resected' }] };
    const resized = shownAs(plan(), 0, { transform: TWICE });
    const data = updateStage(resized, resized.stages[1].id, (s) => ({ ...s, operations: [resected] }));
    const row = (d: PlanData, step: number) => resections(d, d.stages[step], sizes).rows[0];
    // The original is what was segmented, and the first step has removed nothing.
    expect(row(data, 0)).toMatchObject({ originalMm3: 20000, residualMm3: 20000, extent: 0, replaced: false });
    // What surgery left of it was made in the size of the first step.
    says({ scale: 2 });
    expect(row(data, 1)).toMatchObject({ originalMm3: 20000, residualMm3: 4000, extent: 0.8, resized: RESIZED_NOTICE });
    // A later step can have it back in its own size, or in the other one still.
    for (const transform of [IDENTITY, TWICE]) expect(row(shownAs(data, 1, { version_id: 'tumor-v1', transform }), 1)).toMatchObject({ originalMm3: 20000, residualMm3: 20000, extent: 0 });
  });

  it('goes by what the surface says of itself, and is not given when that does not tell it', () => {
    useCase.setState({ meshes: [mesh('brain', 'brain', 'brain-v1'), mesh('tumor', 'tumor', 'tumor-v2')] });
    const shownAs = (data: PlanData, change: { version_id?: string; transform?: number[] }) =>
      updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, ...change } : o)) }));
    const TWICE = [2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1];
    const row = (change: { version_id?: string; transform?: number[] }) => rows(shownAs(plan(), change), 1)[0];
    expect(row({ version_id: 'tumor-resected' })).toMatchObject({ residualMm3: 4000, extent: 0.8 });
    // Larger or smaller in the step that shows it is still as much of the tumor.
    expect(row({ version_id: 'tumor-resected', transform: TWICE })).toMatchObject({ originalMm3: 20000, residualMm3: 4000, extent: 0.8, resized: RESIZED_NOTICE });
    // The original is known in any case. Not being told is no resizing, and the other way round.
    for (const [record, unknown] of [[null, UNRECORDED_NOTICE], [{ scale: null }, SIZES_NOTICE], [{ other: true }, JOINED_NOTICE], [{ tumors: [] }, UNMARKED_NOTICE]] as const) {
      says(record as Partial<TissueRecord> | null);
      for (const transform of [IDENTITY, TWICE]) {
        const shown = row({ version_id: 'tumor-resected', transform });
        expect(shown).toMatchObject({ originalMm3: 20000, residualMm3: null, extent: null, unknown });
        expect(shown.resized).toBeUndefined();
      }
    }
    // A reconstruction has the size of the patient.
    expect(row({ version_id: 'tumor-v2', transform: TWICE })).toMatchObject({ residualMm3: 30000, extent: 0, resized: RESIZED_NOTICE });
  });

  it('asks for the size of the first step\u2019s surface when it is not known', () => {
    useCase.setState({ meshes: [mesh('brain', 'brain', 'brain-v1'), mesh('tumor', 'tumor', 'tumor-v2')] });
    const data = plan();
    const { rows: unknown, needed } = resections(data, data.stages[1], { 'tumor-v2': size(30), 'tumor-resected': size(4) });
    expect(unknown[0]).toMatchObject({ originalMm3: null, residualMm3: 4000, extent: null });
    expect(needed.map((o) => o.version_id)).toEqual(['tumor-v1']);
  });

  it('is marked when a part of the tumor counts more than once in a volume', () => {
    useCase.setState({ meshes: [mesh('brain', 'brain', 'brain-v1'), mesh('tumor', 'tumor', 'tumor-v1')] });
    const data = plan();
    const row = (sizes: Record<string, Size>) => resections(data, data.stages[1], { ...SIZES, ...sizes }).rows[0];
    expect(row({ 'tumor-v1': size(20, 3) })).toMatchObject({ originalMm3: 20000, extent: 0.8, overlapping: true });
    expect(row({ 'tumor-resected': size(4, 1) })).toMatchObject({ residualMm3: 4000, extent: 0.8, overlapping: true });
    expect(row({ brain: size(1400, 5) }).overlapping).toBe(false);
    // What they share counts once: both volumes are right.
    expect(row({ 'tumor-v1': { ...size(20), sharedMm3: 3000 }, 'tumor-resected': { ...size(4), sharedMm3: 1000 } }).overlapping).toBe(false);
  });

  it('asks whether parts overlap in the surfaces the server has measured, and shows their figures meanwhile', () => {
    const stored = (id: string, ml: number) => ({ id, sha256: 'a', area_cm2: 40, volume_ml: ml });
    useCase.setState({ meshes: [mesh('tumor', 'tumor', '', { current_version: stored('tumor-v1', 20), original_version: stored('tumor-resected', 4) } as Partial<Mesh>)] });
    const data = plan();
    const { rows: shown, needed } = resections(data, data.stages[1], {});
    expect(shown[0]).toMatchObject({ originalMm3: 20000, residualMm3: 4000, extent: 0.8, overlapping: false });
    expect(needed.map((o) => o.version_id)).toEqual(['tumor-v1', 'tumor-resected']);
  });
});

describe('the volume of a surface whose parts overlap or are inside out', () => {
  /** 20 mm wide, half of it in the other one */
  const cubes = mergeMeshes([box([20, 20, 20]), translated(box([20, 20, 20]), [10, 0, 0])]);
  const open = async (tumor: MeshData, version = {}) => {
    resetBench();
    resetMeasures();
    await openBench({ tumor }, { meshes: { tumor: { current_version: { id: 'tumor-v1', ...version } } as unknown as Partial<Mesh> } });
    return currentStage().objects[0];
  };

  it('counts once what they share, and the note says how much that is, also in another size', async () => {
    const object = await open(cubes);
    expect(sizeOf(object)).toBeNull();
    const measured = (await measureObject(object))!;
    expect(measured.volumeMm3! / 12_000).toBeCloseTo(1, 3);
    expect(overlapNote(measured)).toBe('Parts of this surface overlap by about 4.00 mL. This space is counted once.');
    expect(isInexact(measured)).toBe(false);
    expect(sizeOf(object)).toBe(measured);
    expect(resections(planData(), currentStage(), useMeasures.getState().sizes)).toMatchObject({ rows: [{ overlapping: false }], needed: [] });
    const half = await measureObject({ ...object, transform: [0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1] });
    expect(overlapNote(half!)).toBe('Parts of this surface overlap by about 0.50 mL. This space is counted once.');
  });

  it('stays the same when a tool does not change the shape', async () => {
    const object = await open(cubes, { sha256: 'a', area_cm2: 48, volume_ml: 12, quality: { overlap_mm3: 4000 } });
    expect(formatVolume((await measureObject(object))!.volumeMm3!)).toBe('12.0 mL');
    setView({ selectedMesh: 'tumor' });
    const said = vi.spyOn(toast, 'success').mockImplementation(() => undefined);
    await subdivideMesh('midpoint');
    expect(said).toHaveBeenCalledWith('Subdivide finished', { description: '96 triangles. The shape did not change.' });
    const [after] = currentStage().objects;
    expect(after.version_id).not.toBe(object.version_id);
    expect(formatVolume((await measureObject(after))!.volumeMm3!)).toBe('12.0 mL');
  });

  it('takes off once what cavities share, and the note says so', async () => {
    const cavity = flipped(box([10, 10, 10]));
    const cavities = mergeMeshes([box([20, 20, 20]), translated(cavity, [-2, 0, 0]), translated(cavity, [3, 0, 0])]);
    const note = 'Cavities of this surface overlap or reach out of it by about 0.50 mL. The volume takes this into account.';
    for (const stored of [{}, { sha256: 'a', area_cm2: 36, volume_ml: 6.5, quality: { overlap_mm3: -502 } }]) {
      const measured = (await measureObject(await open(cavities, stored)))!;
      // 8 mL without the 1.5 mL that the two enclose
      expect(measured.volumeMm3! / 6500).toBeCloseTo(1, 3);
      expect(overlapNote(measured)).toBe(note);
      expect(resections(planData(), currentStage(), useMeasures.getState().sizes).rows[0].overlapping).toBe(false);
    }
    // A figure of the server from before it looked for cavities
    const old = (await measureObject(await open(cavities, { sha256: 'a', area_cm2: 36, volume_ml: 6 })))!;
    expect(overlapNote(old)).toBe('Cavities of this surface overlap or reach out of it: the volume is about 0.50 mL too small.');
    expect(isInexact(old)).toBe(true);
    expect(overlapNote({ areaMm2: 0, volumeMm3: 48, overlapMm3: -9.2 })).toBe('Cavities of this surface overlap or reach out of it: the volume is about 9.2 mm³ too small.');
    expect(overlapNote({ areaMm2: 0, volumeMm3: 1_465_373.6, overlapMm3: -1.4 })).toBeNull();
  });

  it('is too small where parts are inside out, and the note says what to do', async () => {
    const solid = box([20, 20, 20]);
    const other = translated(solid, [30, 0, 0]);
    const measured = (await measureObject(await open(mergeMeshes([solid, translated(solid, [60, 0, 0]), flipped(other)]), { sha256: 'a', area_cm2: 72, volume_ml: 8 })))!;
    expect(measured.volumeMm3).toBeCloseTo(8000, 6);
    expect(overlapNote(measured)).toBe('Parts of this surface are inside out, or cavities lie largely outside of it. They subtract from the volume. If they are parts, use Repair to turn them the right way.');
    expect(resections(planData(), currentStage(), useMeasures.getState().sizes).rows[0].overlapping).toBe(true);
    // everything the wrong way round: the figure is right
    expect(overlapNote((await measureObject(await open(flipped(mergeMeshes([solid, other])))))!)).toBeNull();
  });

  it('comes with the note first on what changes it most', async () => {
    const shares = 'Parts of this surface overlap by about 4.00 mL. This space is counted once.';
    const turned = 'Parts of this surface are inside out, or cavities lie largely outside of it. They subtract from the volume. If they are parts, use Repair to turn them the right way.';
    const beside = async (side: number) => (await measureObject(await open(mergeMeshes([cubes, flipped(box([side, side, side], 1, [60, 0, 0]))]))))!;
    const speck = await beside(0.8);
    expect([overlapNote(speck), isInexact(speck)]).toEqual([shares, false]);
    const small = await beside(8);
    expect([overlapNote(small), isInexact(small)]).toEqual([`${shares} ${turned}`, true]);
    expect(overlapNote(await beside(14))).toBe(`${turned} ${shares}`);
  });

  it('is told from the solid parts, cavities and open surfaces of others', async () => {
    const solid = box([20, 20, 20]);
    for (const other of [solid, mergeMeshes([solid, flipped(icosphere(5, 4))]), mergeMeshes([solid, translated(solid, [20, 0, 0])]), { ...cubes, indices: cubes.indices.slice(3) }]) {
      const measured = await measureObject(await open(other));
      expect(measured!.overlapMm3).toBe(0);
      expect(overlapNote(measured!)).toBeNull();
    }
  });

  it('is not exact where the server counted more than once what they share, and its figures stay', async () => {
    const object = await open(cubes, { sha256: 'a', area_cm2: 48.1, volume_ml: 16.01 });
    const known = sizeOf(object)!;
    expect(known.volumeMm3).toBeCloseTo(16_010, 6);
    const measured = await measureObject(object);
    expect(measured).toMatchObject(known);
    expect(measured!.overlapMm3! / 4000).toBeCloseTo(1, 3);
    expect(overlapNote(measured!)).toBe('Parts of this surface overlap: about 4.00 mL counts more than once in the volume.');
    expect(resections(planData(), currentStage(), useMeasures.getState().sizes).rows[0].overlapping).toBe(true);
    expect(sizeOf(object)).toBe(measured);
  });

  it('is not said to count twice where the server has taken it off already', async () => {
    const object = await open(cubes, { sha256: 'a', area_cm2: 48, volume_ml: 12.02, quality: { overlap_mm3: 3980 } });
    const measured = (await measureObject(object))!;
    expect(measured.volumeMm3).toBeCloseTo(12_020, 6);
    expect(overlapNote(measured)).toBe('Parts of this surface overlap by about 4.00 mL. This space is counted once.');
    expect(resections(planData(), currentStage(), useMeasures.getState().sizes).rows[0].overlapping).toBe(false);
    // The server could not measure it: the volume counts it twice.
    expect(overlapNote((await measureObject(await open(cubes, { sha256: 'a', area_cm2: 48, volume_ml: 16, quality: { overlap_mm3: null } })))!)).toContain('about 4.00 mL counts more than once');
  });

  it('is measured here where the server gives none although nothing is open, and marked', async () => {
    // A rim and the core in it, as a file has them: more than two triangles meet where they touch
    const [ball, core] = [icosphere(10, 8), icosphere(6, 8)];
    const rim = weldExact(mergeMeshes([ball, flipped(core), core]));
    const object = await open(rim, { sha256: 'a', area_cm2: 21, volume_ml: null, quality: { boundary_edges: 0 } });
    const before = resections(planData(), currentStage(), useMeasures.getState().sizes);
    expect([before.rows[0].originalMm3, before.needed.map((o) => o.version_id)]).toEqual([null, ['tumor-v1', 'tumor-v1']]);
    const measured = (await measureObject(object))!;
    expect(measured.volumeMm3!).toBeCloseTo(enclosedVolume(ball)!, 1);
    expect(measured).toMatchObject({ areaMm2: 2100, onlyHere: true });
    const { rows: shown, needed } = resections(planData(), currentStage(), useMeasures.getState().sizes);
    expect(shown[0]).toMatchObject({ originalMm3: measured.volumeMm3, extent: 0, onlyHere: true });
    expect(needed).toEqual([]);
    // Of an open one it is known then that it has none.
    const opened = (await measureObject(await open({ ...ball, indices: ball.indices.slice(3) }, { sha256: 'a', area_cm2: 12, volume_ml: null, quality: { boundary_edges: 3 } })))!;
    expect(opened).toMatchObject({ areaMm2: 1200, volumeMm3: null, onlyHere: false });
    expect(resections(planData(), currentStage(), useMeasures.getState().sizes)).toMatchObject({ rows: [{ originalMm3: null }], needed: [] });
  });

  it('tells whether walls lie inside also where the server could not say or gives no volume', async () => {
    for (const version of [{ volume_ml: 16, quality: { overlap_mm3: null } }, { volume_ml: null, quality: {} }, { volume_ml: 12, quality: { overlap_mm3: 4000 } }]) {
      expect(hasWallsInside((await measureObject(await open(cubes, { sha256: 'a', area_cm2: 48, ...version })))!)).toBe(true);
    }
    // Where parts share edges, walls can lie between them. The server gives no volume then.
    const touching = weldExact(mergeMeshes([box([20, 20, 20]), translated(box([20, 20, 20]), [20, 0, 0])]));
    expect(hasWallsInside((await measureObject(await open(touching, { sha256: 'a', area_cm2: 48, volume_ml: null })))!)).toBe(true);
    const apart = mergeMeshes([box([20, 20, 20]), translated(box([20, 20, 20]), [30, 0, 0])]);
    expect(hasWallsInside((await measureObject(await open(apart, { sha256: 'a', area_cm2: 48, volume_ml: 16 })))!)).toBe(false);
    // A part that is inside out has none because of that.
    expect(hasWallsInside((await measureObject(await open(mergeMeshes([box([20, 20, 20]), flipped(box([5, 5, 5], 1, [30, 0, 0]))]), { sha256: 'a', area_cm2: 25.5, volume_ml: 7.875 })))!)).toBe(false);
  });

  it('is exact where the grid here misses the little that the server took off', async () => {
    const apart = mergeMeshes([box([20, 20, 20]), translated(box([20, 20, 20]), [30, 0, 0])]);
    // 1.8 mm³ more would be another figure: 16.1 mL
    const measured = (await measureObject(await open(apart, { sha256: 'a', area_cm2: 48, volume_ml: 16.0491, quality: { overlap_mm3: 1.8 } })))!;
    expect([isInexact(measured), overlapNote(measured)]).toEqual([false, null]);
    // What is marked as not exact always says why
    const less = { areaMm2: 0, volumeMm3: 16_049.1, overlapMm3: -1.8 };
    expect([isInexact(less), overlapNote(less)]).toEqual([true, 'Cavities of this surface overlap or reach out of it: the volume is about 1.8 mm³ too small.']);
  });

  it('gets no note when the figure would be the same without it', () => {
    expect(overlapNote({ areaMm2: 0, volumeMm3: 1_465_373.6, overlapMm3: 1.4 })).toBeNull();
    expect(overlapNote({ areaMm2: 0, volumeMm3: 48, overlapMm3: 6.25 })).toBe('Parts of this surface overlap: about 6.3 mm³ counts more than once in the volume.');
    expect(overlapNote({ areaMm2: 0, volumeMm3: 1_465_373.6, overlapMm3: 0, sharedMm3: 1.4 })).toBeNull();
    expect(overlapNote({ areaMm2: 0, volumeMm3: 48 })).toBeNull();
    expect(overlapNote({ areaMm2: 0, volumeMm3: null, overlapMm3: 0 })).toBeNull();
  });
});

describe('a hidden structure whose surface nothing has loaded yet', () => {
  const tumor = icosphere(10, 4);
  beforeEach(async () => {
    resetBench();
    resetMeasures();
    const meshes = await openBench({ tumor }, { notLoaded: ['tumor'], hidden: ['tumor'] });
    expect(meshes.exact('tumor-v1')).toBeNull();
  });

  it('is loaded to compare it with another version', async () => {
    // The other version is 1 mm larger all around
    serveSurface('tumor-v0', warped(tumor, (x, y, z) => [x * 1.1, y * 1.1, z * 1.1]));
    await compareWith('tumor', 'tumor-v0');
    const { deviation } = useMeasures.getState();
    expect(deviation).toMatchObject({ versionId: 'tumor-v1', referenceId: 'tumor-v0' });
    expect(deviation!.maxMm).toBeGreaterThan(0.9);
    expect(deviation!.maxMm).toBeLessThan(1.01);
  });

  it('says so when the surface cannot be loaded, instead of doing nothing', async () => {
    resetBench();
    const said = vi.spyOn(toast, 'error').mockImplementation(() => undefined);
    await openBench({ tumor }, { gone: ['tumor'] });
    await compareWith('tumor', 'tumor-v0');
    expect(useMeasures.getState().deviation).toBeNull();
    expect(said).toHaveBeenCalledWith('The versions could not be compared', expect.objectContaining({ message: 'The surface is not available.' }));
  });
});

it.each(['result', 'error'])('a comparison keeps its %s out of another case that was opened meanwhile', async (end) => {
  resetBench();
  resetMeasures();
  const said = vi.spyOn(toast, 'error').mockImplementation(() => undefined);
  await openBench({ tumor: icosphere(10, 2) });
  serveSurface('tumor-v0', icosphere(12, 2));
  const closing = new AbortController();
  const compared = Promise.withResolvers<{ maxMm: number; meanMm: number; p95Mm: number; perVertex: Float32Array }>();
  const begun = new Promise<void>((resolve) => Object.assign(session(), { signal: closing.signal, background: { ...session().background, deviation: () => (resolve(), compared.promise) } }));
  const comparing = compareWith('tumor', 'tumor-v0');
  await begun;
  closing.abort();
  await openBench({ tumor: icosphere(10, 2) });
  if (end === 'result') compared.resolve({ maxMm: 2, meanMm: 2, p95Mm: 2, perVertex: new Float32Array(3) });
  else compared.reject(new Error('The geometry engine was closed.'));
  await comparing;
  expect(useMeasures.getState()).toMatchObject({ deviation: null, heat: false });
  expect(said).not.toHaveBeenCalled();
});

describe('the colors of a comparison', () => {
  const colored = () => [live.heat?.versionId ?? null, useMeasures.getState().heat];
  /** The tumor of the first step, compared with a larger version of it */
  const compared = ['tumor-v1', true];
  let meshes: Awaited<ReturnType<typeof openBench>>;
  beforeEach(async () => {
    resetBench();
    resetMeasures();
    resetView();
    meshes = await openBench({ tumor: icosphere(10, 2), skull: icosphere(60, 2) });
    serveSurface('tumor-v0', icosphere(12, 2));
    setView({ selectedMesh: 'tumor' });
    await compareWith('tumor', 'tumor-v0');
    expect(colored()).toEqual(compared);
  });

  it('stay while other things are looked at, and with every tool', () => {
    setView({ cursor: [1, 2, 3], selectedMeasurement: 'some', selectedMesh: null });
    clearLive();
    changeObject('Change opacity', 'skull', { opacity: 0.3 });
    // A step in which the tumor has another shape. The one before still shows the shape that was compared.
    changeData('New step', (data) => insertStage(data, data.stages[0].id, 'Resection', 'resection'));
    changeObject('Resect', 'tumor', { version_id: 'tumor-resected' });
    setView({ selectedMesh: 'tumor' });
    expect(colored()).toEqual(compared);
  });

  it('go when another structure is chosen, also while the versions are still being compared', async () => {
    setView({ selectedMesh: 'skull' });
    expect(colored()).toEqual([null, false]);
    setView({ selectedMesh: 'tumor' });
    expect(colored()).toEqual([null, false]);
    showHeat(true);
    expect(colored()).toEqual(compared);
    const again = compareWith('tumor', 'tumor-v0');
    setView({ selectedMesh: 'skull' });
    await again;
    expect(colored()).toEqual([null, false]);
  });

  it('go when the plan has lost the version that is shown, or the one it was compared with', async () => {
    changeObject('Simplify', 'tumor', { version_id: 'local-simple' });
    expect(colored()).toEqual([null, false]);
    await meshes.put('local-simple', icosphere(10, 1));
    await compareWith('tumor', 'tumor-v1');
    expect(colored()).toEqual(['local-simple', true]);
    // Storing gives it another id, and nothing more.
    applyIds(new Map([['local-simple', 'tumor-v2']]));
    expect(colored()).toEqual(['tumor-v2', true]);
    undo();
    expect(colored()).toEqual([null, false]);

    changeData('New step', (data) => insertStage(data, data.stages[0].id, 'Resection', 'resection'));
    changeObject('Resect', 'tumor', { version_id: 'local-resected' });
    changeData('Go to step', (data) => ({ ...data, active_stage_id: data.stages[0].id }));
    await meshes.put('local-resected', icosphere(5, 1));
    await compareWith('tumor', 'local-resected');
    expect(colored()).toEqual(compared);
    changeData('Delete step', (data) => ({ ...data, stages: data.stages.slice(0, 1) }));
    expect(colored()).toEqual([null, false]);
  });

  it('go with the plan', () => {
    resetMeasures();
    expect(colored()).toEqual([null, false]);
  });
});
