import { createElement } from 'react';
import { expect, it, vi } from 'vitest';
import { useCase } from '../state/case';
import { setView } from '../state/view';
import { Inspector } from './inspector';
import { markupOf, wordsOf } from './panel.fixtures';

vi.mock('../hooks', async (original) => ({ ...(await original<typeof import('../hooks')>()), useImages: () => ({ state: () => null, peek: () => null }) }));

it('does not promise to edit a structure to somebody who can only view the case', () => {
  setView({ mode: 'edit', selectedMesh: null });
  const said = (readOnly: boolean): string => {
    useCase.setState({ readOnly });
    return wordsOf(markupOf(createElement(Inspector)));
  };
  expect(said(false)).toContain('or click one in the 3D view, to edit it.');
  expect(said(true)).toContain('or click one in the 3D view, to see its properties.');
});
