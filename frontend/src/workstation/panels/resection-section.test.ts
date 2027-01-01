import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import { mergeMeshes } from '@/lib/geometry/parts';
import { box, flipped, icosphere } from '@/lib/geometry/testing/shapes';
import { session } from '../session';
import { openBench, resetBench } from '../state/analysis.fixtures';
import { useCase } from '../state/case';
import { measureObject, OVERLAP_NOTICE, REPLACED_NOTICE, resections, resetMeasures, RESIZED_NOTICE, SIZE_UNKNOWN_NOTICE, useMeasures } from '../state/measures';
import { takeCurrentSurface } from '../state/objects';
import { placeInStep, runOperation, updateFollowing } from '../state/operations';
import { currentStage, planData } from '../state/plan';
import { resect } from '../state/surgery';
import { markupOf, wordsOf } from './panel.fixtures';
import { ResectionSection } from './surgery-summary';

// A workstation without a browser: see state/analysis.fixtures.ts
vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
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
    placeInStep('Scale Tumor', { mesh_id: 'tumor', transform: TWICE });
    await session().meshes.put('from-elsewhere', icosphere(8, 5));
    placeInStep('Show version 2 of Tumor', { mesh_id: 'tumor', version_id: 'from-elsewhere', transform: TWICE });
    const text = await said();
    expect(text).toContain(SIZE_UNKNOWN_NOTICE);
    expect(text).toMatch(/Tumor ?– ?Original/i);
    expect(text).not.toContain('%');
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
