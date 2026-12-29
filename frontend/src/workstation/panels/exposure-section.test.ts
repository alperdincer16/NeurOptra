import { createElement } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { icosphere } from '@/lib/geometry/testing/shapes';
import { openBench, resetBench, showAs } from '../state/analysis.fixtures';
import { exposureKey, resetExposure, useExposure } from '../state/exposure';
import { currentStage } from '../state/plan';
import { markupOf, wordsOf } from './panel.fixtures';
import { ExposureSection } from './surgery-summary';

// A workstation without a browser: see state/analysis.fixtures.ts
vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});
// The section starts closed.
vi.mock('@/components/ui', async (original) => {
  const { createElement: element } = await import('react');
  return { ...(await original<typeof import('@/components/ui')>()), Section: ({ children }: { children: React.ReactNode }) => element('div', null, children) };
});

beforeEach(() => {
  resetBench();
  resetExposure();
});

it('lets hide one layer after the other, also once the figures are out of date', async () => {
  await openBench({ tumor: icosphere(10, 2), dura: icosphere(20, 2), skull: icosphere(25, 2), scalp: icosphere(30, 2) });
  const layers = ['dura', 'skull', 'scalp'].map((id) => ({ meshId: id, name: id, share: 1 }));
  useExposure.setState({ current: true, result: { key: exposureKey('tumor'), targetId: 'tumor', targetName: 'Tumor', visibleMm2: 0, facingMm2: 600, totalMm2: 1200, angles: null, inTheWay: layers } });
  const panel = () => markupOf(createElement(ExposureSection));
  expect(wordsOf(panel())).not.toContain('Measure again');

  showAs('dura', { visible: false });
  const after = panel();
  expect(wordsOf(after)).toContain('The step or the view has changed since. Measure again.');
  for (const label of ['Show dura', 'Hide skull', 'Hide scalp']) expect(after).toMatch(new RegExp(`<button(?![^>]*disabled=)[^>]*aria-label="${label}"`));

  // What the step does not have any more cannot be hidden
  currentStage().objects.splice(currentStage().objects.findIndex((o) => o.mesh_id === 'scalp'), 1);
  expect(panel()).not.toMatch(/(Hide|Show) scalp/);
});
