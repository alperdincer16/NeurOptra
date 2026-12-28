import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import type { MeshVersion } from '@/lib/api/types';
import { icosphere } from '@/lib/geometry/testing/shapes';
import { findMesh } from '../state/case';
import { openBench, place, shownIn, structure } from '../state/edit.fixtures';
import { checkSurface } from '../state/mesh-tools';
import { currentStage } from '../state/plan';
import { setView } from '../state/view';
import { MeshProperties } from './mesh-properties';
import { markupOf, wordsOf } from './panel.fixtures';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

// Nothing is loaded while a panel is looked at here.
vi.mock('../hooks', async () => {
  const { session } = await import('../session');
  return { useMeshes: () => session().meshes };
});

it('shows what a check found for the size in which the step shows the structure', async () => {
  const version = { id: 'tumor-v1', kind: 'original', number: 1, triangle_count: 1280, area_cm2: 12.5, volume_ml: 4.1 } as MeshVersion;
  await openBench({ tumor: icosphere(10, 8) }, [structure('tumor', { original_version: version, current_version: version })]);
  setView({ mode: 'edit' });
  const { id } = currentStage();
  const said = (): string => wordsOf(markupOf(createElement(MeshProperties, { mesh: findMesh('tumor')!, object: shownIn(id, 'tumor')! })));
  const edge = (): number => Number(/mean edge ([\d.]+) mm/.exec(said())?.[1]);
  expect(said()).toContain('Check surface');
  expect(edge()).toBeNaN();
  await checkSurface(shownIn(id, 'tumor')!);
  expect(said()).toContain('Good Closed, manifold, no defects');
  const original = edge();

  place(id, 'tumor', { transform: [1.5, 0, 0, 0, 0, 1.5, 0, 0, 0, 0, 1.5, 0, 0, 0, 0, 1] });
  expect(edge()).toBeNaN();
  await checkSurface(shownIn(id, 'tumor')!);
  expect(edge()).toBeCloseTo(1.5 * original, 1);
});
