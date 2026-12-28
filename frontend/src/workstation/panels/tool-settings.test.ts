import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { resetCase, useCase } from '../state/case';
import { DEFAULTS, setOptions } from '../state/tool-options';
import { resetView, setView } from '../state/view';
import { markupOf, wordsOf } from './panel.fixtures';
import { ToolSettings } from './tool-settings';

afterEach(() => {
  resetCase();
  resetView();
  setOptions('drill', DEFAULTS.drill);
});

describe('the settings of the drill', () => {
  it('say what is cut: bone alone, or the selected structure and the tissue around it', () => {
    useCase.setState({ readOnly: false });
    setView({ tool: 'drill' });
    const said = (targets: 'bone' | 'selected'): string => {
      setOptions('drill', { targets });
      return wordsOf(markupOf(createElement(ToolSettings)));
    };
    expect(said('bone')).toContain('Only bone is cut, so watch the slices for what lies behind.');
    expect(said('bone')).not.toMatch(/brain|selected structure/);
    expect(said('selected')).toContain('Only the selected structure is cut, so watch the slices for what lies behind. If it is not bone, what is removed is also cut out of brain and edema that are shown and not locked.');
    expect(said('selected')).not.toMatch(/Only bone|Other tissue is never cut/);
  });
});
