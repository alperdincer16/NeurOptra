import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import { mergeMeshes } from '@/lib/geometry/parts';
import { icosphere } from '@/lib/geometry/testing/shapes';
import { session } from '../session';
import { openBench, resetBench } from '../state/analysis.fixtures';
import { useCase } from '../state/case';
import { measureObject, OVERLAP_NOTICE, REPLACED_NOTICE, resetMeasures } from '../state/measures';
import { takeCurrentSurface } from '../state/objects';
import { runOperation, updateFollowing } from '../state/operations';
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

describe('extent of resection of a tumor whose parts overlap', () => {
  it('says that its volumes are not exact', async () => {
    await openBench({ tumor: icosphere(10, 5) });
    expect(await said()).not.toContain(OVERLAP_NOTICE);
    await openBench({ tumor: mergeMeshes([icosphere(10, 5), icosphere(10, 5, [6, 0, 0])]) });
    resetMeasures();
    expect(await said()).toContain(OVERLAP_NOTICE);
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
