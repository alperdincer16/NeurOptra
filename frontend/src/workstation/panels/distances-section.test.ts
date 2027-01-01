import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeshData } from '@/lib/geometry/mesh';
import { icosphere, withoutFaces } from '@/lib/geometry/testing/shapes';
import { fiber, openBench, resetBench, streamlines, type BenchSetup } from '../state/analysis.fixtures';
import { useCase } from '../state/case';
import { distanceSetup, measureDistances, useDistances } from '../state/distances';
import { currentStage, planData } from '../state/plan';
import { setTractView } from '../state/tracts';
import { markupOf, wordsOf } from './panel.fixtures';
import { ResectionSection } from './surgery-summary';

// A workstation without a browser: see state/analysis.fixtures.ts
vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

beforeEach(resetBench);

const TUMOR = icosphere(10, 4);
const OPEN_TUMOR = withoutFaces(TUMOR, (triangle) => triangle === 0);

/** The section "Distance to critical structures" of a step with these structures, once they are measured */
async function section(parts: Record<string, MeshData>, setup: BenchSetup = {}): Promise<string> {
  await openBench(parts, setup);
  measureDistances(distanceSetup(planData(), currentStage()));
  await vi.waitFor(() => {
    if (useDistances.getState().result?.status !== 'ready') throw new Error('still running');
  }, { timeout: 20_000, interval: 5 });
  return markupOf(createElement(ResectionSection));
}
/** The row of a structure, as markup */
const rowOf = (markup: string, name: string): string => markup.match(/<tr[\s\S]*?<\/tr>/g)!.find((row) => wordsOf(row).startsWith(name))!;

describe('distances to critical structures in the panel', () => {
  it('say next to the number that a surface is open, and are never in the color for all right', async () => {
    const markup = await section({ tumor: OPEN_TUMOR, arteries: icosphere(1.5, 3), veins: icosphere(1, 3, [0, 30, 0]) });
    const inside = rowOf(markup, 'Arteries');
    expect(wordsOf(inside)).toMatch(/^Arteries open surface 8\.\d/);
    expect(inside).toContain('text-warn');
    expect(inside).not.toContain('text-ok');
    expect(rowOf(markup, 'Veins')).not.toContain('text-ok');
    expect(wordsOf(markup)).toContain('The surface of Tumor is open, so what lies inside it cannot be determined.');
  });

  it('have the number alone for closed surfaces, which the browser test reads', async () => {
    const markup = await section({ tumor: TUMOR, veins: icosphere(1, 3, [0, 30, 0]) });
    const cells = rowOf(markup, 'Veins').match(/<td[\s\S]*?<\/td>/g)!;
    expect(wordsOf(cells[0])).toBe('Veins');
    expect(wordsOf(cells[1])).toMatch(/^19\.\d$/);
    expect(cells[1]).toContain('text-ok');
  });

  it('mark a structure that is estimated, outside of the button with its name', async () => {
    const markup = await section({ tumor: TUMOR, brainstem: icosphere(5, 3, [0, 40, 0]), veins: icosphere(1, 3, [0, 30, 0]) }, { meshes: { brainstem: { source_method: 'estimated' }, veins: { source_method: 'automated' } } });
    const row = rowOf(markup, 'Brainstem');
    expect(wordsOf(row)).toMatch(/^Brainstem Estimated 2\d\.\d$/);
    expect(wordsOf(row.match(/<button[\s\S]*?<\/button>/)![0])).toBe('Brainstem');
    expect(wordsOf(markup).match(/Estimated/g)).toHaveLength(1);
  });

  it('say next to the number that the place of a tract is not known, which was shown in the color for all right', async () => {
    const lines = streamlines([fiber(20, 0)]);
    await section({ tumor: TUMOR }, { tracts: { cst: { lines } } });
    const row = () => rowOf(markupOf(createElement(ResectionSection)), 'cst');
    expect(wordsOf(row())).toMatch(/^cst 1 fibers?, none within 5 mm 1?\d\.\d$/);
    expect(row()).toContain('text-ok');
    useCase.setState((s) => ({ tractograms: s.tractograms.map((tract) => ({ ...tract, unaligned: true })) }));
    expect(wordsOf(row())).toMatch(/^cst 1 fibers?, none within 5 mm not aligned 1?\d\.\d$/);
    expect(row()).toContain('text-warn');
    expect(row()).not.toContain('text-ok');
    expect(row()).toContain('so nothing confirms where it lies.');
  });

  it('list a tract also while it is hidden', async () => {
    const lines = streamlines([fiber(14, 0), fiber(20, 0)]);
    const shown = await section({ tumor: TUMOR }, { tracts: { cst: { lines } } });
    setTractView('cst', { visible: false });
    const hidden = markupOf(createElement(ResectionSection));
    expect(wordsOf(rowOf(hidden, 'cst'))).toMatch(/^cst 1 of 2 fibers within 5 mm 4\.\d$/);
    expect(hidden).toBe(shown);
  });
});
