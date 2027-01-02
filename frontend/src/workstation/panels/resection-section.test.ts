import { createElement, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Mesh, MeshVersion } from '@/lib/api/types';
import { mergeMeshes } from '@/lib/geometry/parts';
import { box, flipped, icosphere, withoutFaces } from '@/lib/geometry/testing/shapes';
import { weldExact } from '@/lib/geometry/weld';
import { session } from '../session';
import { openBench, resetBench } from '../state/analysis.fixtures';
import { useCase } from '../state/case';
import { measureObject, ONLY_HERE_NOTICE, OPEN_NOTICE, OVERLAP_NOTICE, REPLACED_NOTICE, resections, resetMeasures, RESIZED_NOTICE, SIMULATED_START_NOTICE, useMeasures } from '../state/measures';
import { combineMeshes, mergeMeshes as merge } from '../state/mesh-tools';
import { setVisible, takeCurrentSurface } from '../state/objects';
import { placeInStep, runOperation, updateFollowing } from '../state/operations';
import { currentStage, planData } from '../state/plan';
import { resect } from '../state/surgery';
import { setView } from '../state/view';
import { JOINED_NOTICE, readTissue, resetTissue, TWICE_NOTICE, UNRECORDED_NOTICE, useTissue } from '../state/tissue';
import { markupOf, wordsOf } from './panel.fixtures';
import { ResectionSection } from './surgery-summary';

// A workstation without a browser: see state/analysis.fixtures.ts
vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

// The elements are kept as they are made, to press the buttons.
type Made = ReactElement<Record<string, unknown>>;
const stand = vi.hoisted(() => ({ made: [] as unknown[] }));
vi.mock('react/jsx-dev-runtime', async (original) => {
  const real = await original<{ jsxDEV: (...given: unknown[]) => unknown }>();
  return { ...real, jsxDEV: (...given: unknown[]) => {
    const element = real.jsxDEV(...given);
    stand.made.push(element);
    return element;
  } };
});

const USE_CURRENT = 'Use the current surface';
const OUT_OF_DATE = 'Steps up to this one are out of date. The figures may change when they are updated in the timeline.';
/** What the section says once the volumes it needs are measured. */
async function said(): Promise<string> {
  for (const object of [...planData().stages[0].objects, ...currentStage().objects]) await measureObject(object);
  return wordsOf(markupOf(createElement(ResectionSection)));
}
const extent = (text: string): number => Number(/(\d+)%/.exec(text)![1]);

beforeEach(() => {
  resetBench();
  resetMeasures();
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
});

describe('extent of resection of a tumor in parts', () => {
  it('says that its volumes are not exact when one of them is inside out, and not when they overlap', async () => {
    const other = icosphere(10, 5, [6, 0, 0]);
    for (const [exact, parts] of [[true, []], [true, [other]], [false, [flipped(icosphere(10, 5, [30, 0, 0]))]]] as const) {
      await openBench({ tumor: mergeMeshes([icosphere(10, 5), ...parts]) });
      resetMeasures();
      expect((await said()).includes(OVERLAP_NOTICE)).toBe(!exact);
    }
  });
});

describe('extent of resection of a tumor whose parts share space', () => {
  it('grows with what is removed, and the residual is what is left', async () => {
    // 12 mL, of which the two share 4. A cylinder of 2 mm radius takes 0.25 mL out of both.
    await openBench({ tumor: mergeMeshes([box([20, 20, 20]), box([20, 20, 20], 1, [10, 0, 0])]) });
    expect(await said()).toContain('0% Original 12.0 mL Residual 12.0 mL');
    await runOperation(resect, { meshId: 'tumor', method: 'exposed', rimMm: 0, corridor: { path: [[5, 0, 60], [5, 0, 0]], entryRadiusMm: 2, targetRadiusMm: 2 }, around: [] }, 'Resecting');
    const after = await said();
    expect(after).toContain('2% Original 12.0 mL Residual 11.7 mL');
    expect(after).not.toContain(OVERLAP_NOTICE);
    const { sizes } = useMeasures.getState();
    const [row] = resections(planData(), currentStage(), sizes).rows;
    expect(row.extent! / ((Math.PI * 4 * 20) / 12_000)).toBeCloseTo(1, 1);
  });
});

describe('extent of resection of tumors that were joined', () => {
  const PARTS = { tumor: box([20, 20, 20], 4), second: box([10, 10, 10], 2, [30, 0, 0]), edema: box([30, 30, 30], 2, [0, 50, 0]) };
  const open = async () => {
    await openBench(PARTS);
    useCase.setState((s) => ({ meshes: s.meshes.map((m) => (m.id === 'second' ? { ...m, name: 'Second tumor', structure: 'tumor' } : m)) }));
    resetMeasures();
    setView({ selectedMesh: 'tumor' });
  };
  const debulk = (meshId: string) => runOperation(resect, { meshId, method: 'debulk', rimMm: 3, corridor: null, around: [] }, 'Resecting');

  it('is that of all of them, under the names of all', async () => {
    await open();
    expect(await said()).toContain('Tumor 0% Original 8.00 mL Residual 8.00 mL Second tumor 0% Original 1.00 mL Residual 1.00 mL');
    await merge('second');
    const merged = await said();
    expect(merged).toContain('Tumor and Second tumor 0% Original 9.00 mL Residual 9.00 mL');
    expect(merged).not.toContain('100%');
    await debulk('tumor');
    const left = (await session().geometry.measure(session().meshes.exact(currentStage().objects.find((o) => o.mesh_id === 'tumor')!.version_id)!)).volumeMm3! / 1000;
    expect(extent(await said())).toBe(Math.round((1 - left / 9) * 100));
  });

  it('is a dash with the reason when the tumor was joined with other tissue, or as a copy', async () => {
    await open();
    setView({ selectedMesh: 'edema' });
    await merge('second');
    expect(await said()).toContain(`Second tumor – Original 1.00 mL Residual – ${JOINED_NOTICE}`);
    await open();
    await debulk('tumor');
    await combineMeshes('second', 'union');
    expect(await said()).toContain(`Tumor and Second tumor – Original 9.00 mL Residual – ${TWICE_NOTICE}`);
  });
});

describe('extent of resection of a tumor for which the server gives no volume', () => {
  const shown = () => wordsOf(markupOf(createElement(ResectionSection)));
  const stored = { current_version: { id: 'tumor-v1', sha256: 'a', area_cm2: 12, volume_ml: null, quality: {} } } as unknown as Partial<Mesh>;

  it('has the figures that were measured here, and says so', async () => {
    const [ball, core] = [icosphere(10, 8), icosphere(6, 8)];
    await openBench({ tumor: weldExact(mergeMeshes([ball, flipped(core), core])) }, { meshes: { tumor: stored } });
    expect(shown()).toContain('– Original … Residual –');
    const measured = await said();
    expect(measured).toContain('0% Original 4.15 mL Residual 4.15 mL');
    expect(measured).toContain(ONLY_HERE_NOTICE);
  });

  it('has none where edges are open', async () => {
    await openBench({ tumor: withoutFaces(icosphere(10, 8), (t) => t === 0) }, { meshes: { tumor: stored } });
    const measured = await said();
    expect(measured).toContain('– Original open surface Residual –');
    expect(measured).toContain(OPEN_NOTICE);
    expect(measured).not.toContain(ONLY_HERE_NOTICE);
  });

  it('says so, and not that it is being computed, when only the surface of the step is open', async () => {
    await openBench({ tumor: icosphere(10, 8) });
    await session().meshes.put('tumor-open', withoutFaces(icosphere(10, 8), (t) => t === 0));
    placeInStep('Surface eraser', { mesh_id: 'tumor', version_id: 'tumor-open' });
    useTissue.setState({ known: { 'tumor-open': { scale: 1, tumors: ['tumor'], other: false } } });
    expect(shown()).not.toContain(OPEN_NOTICE);
    const measured = await said();
    expect(measured).toMatch(/Tumor – Original 4\.1\d mL Residual –/);
    expect(measured).toContain(OPEN_NOTICE);
  });
});

describe('extent of resection of a tumor that was resized by hand', () => {
  const TWICE = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1];
  it('says so beside figures in the size that was reconstructed', async () => {
    await openBench({ tumor: icosphere(10, 5) });
    const before = await said();
    expect(before).not.toContain(RESIZED_NOTICE);
    placeInStep('Scale Tumor', { mesh_id: 'tumor', transform: TWICE });
    const scaled = await said();
    expect(scaled).toContain(RESIZED_NOTICE);
    expect(scaled.replace(` ${RESIZED_NOTICE}`, '')).toBe(before);
  });

  it('shows a dash for what nothing tells, and not that it is being computed', async () => {
    await openBench({ tumor: icosphere(10, 5) });
    const before = await said();
    await session().meshes.put('from-elsewhere', icosphere(8, 5));
    placeInStep('Show version 2 of Tumor', { mesh_id: 'tumor', version_id: 'from-elsewhere' });
    // Until it is known what the surface is made of, nothing is said of it.
    expect(await said()).toMatch(/Tumor ?… ?Original/i);
    useTissue.setState({ known: { 'from-elsewhere': null } });
    const text = await said();
    expect(text).toContain(UNRECORDED_NOTICE);
    expect(text).toMatch(/Tumor ?– ?Original/i);
    expect(text).not.toContain('%');
    expect(/Original [\d.]+ mL/.exec(text)![0]).toBe(/Original [\d.]+ mL/.exec(before)![0]);
  });
});

describe('extent of resection of a tumor with a surface that cannot be loaded', () => {
  const now = (): string => (stand.made.length = 0, wordsOf(markupOf(createElement(ResectionSection))));
  const tryAgain = (): void => void ((now(), stand.made as Made[]).find(({ props }) => props.children === 'Try again')!.props.onClick as () => void)();
  /** What the panel does when it is drawn */
  const measure = (): Promise<unknown> => Promise.all(resections(planData(), currentStage(), useMeasures.getState().sizes).needed.map(measureObject));
  const TOLD = { scale: 1, tumors: ['tumor'], other: false };
  /** A plan that was opened again, whose step shows what it has left of the tumor. Only the server has that surface. */
  async function openAgain(): Promise<void> {
    await openBench({ tumor: icosphere(10, 8) }, { meshes: { tumor: { current_version: { id: 'tumor-v1', sha256: 'a', area_cm2: 12.5, volume_ml: 4.1, quality: { overlap_mm3: 0 } } } as unknown as Partial<Mesh> } });
    placeInStep('Resected', { mesh_id: 'tumor', version_id: 'tumor-left' });
    useTissue.setState({ known: { 'tumor-left': TOLD } });
  }
  const answer = () => vi.mocked(api.meshes.geometry);
  const served = async () => (await import('@/lib/geometry/codec')).encodeMesh(icosphere(8, 8)) as unknown as ArrayBuffer;
  const KNOWN = 'Tumor 48% Original 4.10 mL Residual 2.13 mL';
  beforeEach(resetTissue);

  it('is a dash with the reason, and not that it is being computed, until the surface is there', async () => {
    await openAgain();
    expect(now()).toContain('Tumor … Original 4.10 mL Residual –');
    expect(now()).not.toContain('Not measured');
    answer().mockRejectedValueOnce(new Error('The server did not answer.'));
    await measure();
    expect(now()).toContain('Not measured: Tumor The server did not answer. Try again Tumor – Original 4.10 mL Residual –');
    expect(now()).not.toContain('…');

    // Asked for again it is being loaded, and then there is a figure.
    let arrive = (_: ArrayBuffer): void => undefined;
    answer().mockReturnValueOnce(new Promise((resolve) => (arrive = resolve)));
    tryAgain();
    expect(now()).toContain('Tumor … Original 4.10 mL Residual –');
    expect(now()).not.toContain('Not measured');
    arrive(await served());
    await vi.waitFor(() => expect(now()).toContain(KNOWN));
    expect(now()).not.toContain('Not measured');
  });

  it('has the figures also when something else has loaded the surface since', async () => {
    await openAgain();
    answer().mockRejectedValueOnce(new Error('The server did not answer.'));
    await measure();
    expect(now()).toContain('Not measured: Tumor');
    answer().mockResolvedValueOnce(await served());
    await session().meshes.load({ id: 'tumor-left', triangle_count: 0 });
    await vi.waitFor(() => expect(now()).toContain(KNOWN));
    expect(now()).not.toContain('Not measured');
  });

  it('says so also of the original, and of a surface that could not be measured', async () => {
    await openBench({ tumor: icosphere(10, 8) });
    const fails = vi.spyOn(session().background, 'measure').mockRejectedValueOnce(new Error('Not enough memory.'));
    expect(now()).toContain('Tumor – Original … Residual –');
    await measure();
    expect(now()).toContain('Not measured: Tumor Not enough memory. Try again Tumor – Original – Residual –');
    fails.mockRestore();
    tryAgain();
    await vi.waitFor(() => expect(now()).toMatch(/Tumor 0% Original 4\.1\d mL Residual 4\.1\d mL/));
  });

  it('does not say so while the figures are known without that surface', async () => {
    await openBench({ tumor: icosphere(10, 8) }, { gone: ['tumor'], meshes: { tumor: { current_version: { id: 'tumor-v1', sha256: 'a', area_cm2: 12.5, volume_ml: 4.1, quality: { overlap_mm3: 0 } } } as unknown as Partial<Mesh> } });
    await measure();
    expect(now()).toContain('Tumor 0% Original 4.10 mL Residual 4.10 mL');
    expect(now()).not.toContain('Not measured');
  });

  it('is the same when the server could not be asked what the surface is made of', async () => {
    await openAgain();
    useTissue.setState({ known: {} });
    expect(now()).toContain('Tumor … Original');
    const ask = vi.spyOn(api.meshes, 'versions').mockRejectedValueOnce(new Error('The server did not answer.'));
    readTissue(resections(planData(), currentStage(), useMeasures.getState().sizes).unread);
    await vi.waitFor(() => expect(now()).toContain('Not measured: Tumor The server did not answer. Try again Tumor –'));
    expect(now()).not.toContain('…');
    ask.mockResolvedValueOnce([{ id: 'tumor-left', kind: 'simulated', quality: { tissue: TOLD } } as unknown as MeshVersion]);
    answer().mockResolvedValue(await served());
    tryAgain();
    await vi.waitFor(() => expect(useTissue.getState().known).toHaveProperty('tumor-left'));
    expect(now()).toContain('Tumor … Original 4.10 mL Residual –');
    await measure();
    expect(now()).toContain(KNOWN);
  });
});

describe('extent of resection in a plan that starts with a model of a simulated surface', () => {
  it('says that the original is not the reconstructed tumor', async () => {
    await openBench({ tumor: icosphere(10, 5) });
    const before = await said();
    expect(before).not.toContain(SIMULATED_START_NOTICE);
    useCase.setState((s) => ({ meshes: s.meshes.map((m) => ({ ...m, origin: 'simulation' as const, source_method: 'manual' as const })) }));
    const text = await said();
    expect(text).toContain(SIMULATED_START_NOTICE);
    expect(text.replace(` ${SIMULATED_START_NOTICE}`, '')).toBe(before);
  });
});

describe('extent of resection beside a model of a simulated surface', () => {
  it('says once that the model is not counted, as long as it is shown', async () => {
    const built = { name: 'Tumor (from surface)', structure: 'tumor', origin: 'simulation', source_method: 'manual' } as Partial<Mesh>;
    await openBench({ tumor: icosphere(10, 5), built: icosphere(8, 5, [30, 0, 0]) }, { meshes: { built } });
    const text = await said();
    const remark = ' “Tumor (from surface)” is a model of a simulated surface. It is not counted as a tumor.';
    expect(text.split(remark)).toHaveLength(2);
    setVisible(['built'], false);
    expect(await said()).toBe(text.replace(remark, ''));
  });
});

describe('extent of resection of a tumor that was rebuilt since the plan was made', () => {
  it('offers the current surface, and then says that the figures wait for an update', async () => {
    await openBench({ tumor: icosphere(10, 8) });
    await runOperation(resect, { meshId: 'tumor', method: 'debulk', rimMm: 3, corridor: null, around: [] }, 'Resecting');
    const planned = await said();
    for (const text of [REPLACED_NOTICE, USE_CURRENT, OUT_OF_DATE]) expect(planned).not.toContain(text);

    // The tumor is larger by now. The plan was closed meanwhile and keeps the surface it was made from.
    await session().meshes.put('tumor-v2', icosphere(12, 8));
    useCase.setState((s) => ({ meshes: s.meshes.map((m) => (m.id === 'tumor' ? { ...m, current_version: { ...m.current_version, id: 'tumor-v2' } } : m)) }));
    const opened = await said();
    expect(opened).toContain(`${REPLACED_NOTICE} ${USE_CURRENT}`);
    expect(opened).not.toContain(OUT_OF_DATE);
    expect(extent(opened)).toBe(extent(planned));
    // Whoever can only look at the case gets the notice alone.
    useCase.setState({ readOnly: true });
    expect(await said()).toContain(REPLACED_NOTICE);
    expect(await said()).not.toContain(USE_CURRENT);
    useCase.setState({ readOnly: false });

    // The original is the larger tumor now, what is left still that of the smaller one: too good to be true.
    await takeCurrentSurface('tumor');
    const taken = await said();
    expect(taken).not.toContain(REPLACED_NOTICE);
    expect(taken).toContain(OUT_OF_DATE);
    expect(extent(taken)).toBeGreaterThan(extent(planned));

    await updateFollowing(planData().stages[0].id);
    const updated = await said();
    for (const text of [REPLACED_NOTICE, USE_CURRENT, OUT_OF_DATE]) expect(updated).not.toContain(text);
    expect(extent(updated)).toBeLessThan(extent(taken));
  });
});
