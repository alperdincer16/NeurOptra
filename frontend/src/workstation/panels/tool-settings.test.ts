import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Trajectory } from '@/lib/api/types';
import { icosphere } from '@/lib/geometry/testing/shapes';
import { useSpineBox } from '../state/access';
import { openBench, resetBench } from '../state/analysis.fixtures';
import { useCase } from '../state/case';
import { useCut } from '../state/cut';
import { useOutline } from '../state/outline';
import { changeStage } from '../state/plan';
import { DEFAULTS, setOptions } from '../state/tool-options';
import { resetView, setView } from '../state/view';
import { usePlayer } from '../timeline/player';
import { markupOf, wordsOf } from './panel.fixtures';
import { ToolSettings, useWhatToSet } from './tool-settings';

// A workstation without a browser: see state/analysis.fixtures.ts
vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

const path = { id: 'path', name: 'Path', purpose: 'surgical', points: [[0, 0, 60], [0, 0, 0]], color: '#ffffff', visible: true, preferred: false, corridor: { shape: 'cylinder', entry_radius_mm: 8, target_radius_mm: 8 }, implant: null, notes: '', created_at: '' } as Trajectory;
beforeEach(async () => {
  resetBench();
  resetView();
  setOptions('drill', DEFAULTS.drill);
  usePlayer.setState({ playing: false });
  await openBench({ skin: icosphere(70, 2), tumor: icosphere(10, 2) });
  changeStage('Plan', (stage) => ({ ...stage, trajectories: [path] }));
  setView({ mode: 'surgery' });
});

describe('what the panel on the right is needed for in a small window', () => {
  const Asked = () => useWhatToSet();
  const what = (): string => wordsOf(markupOf(createElement(Asked)));

  it('is the tool, or segmentation', () => {
    expect(what()).toBe('');
    setView({ tool: 'incision' });
    expect(what()).toBe('Skin incision');
    setView({ mode: 'segment', tool: 'brush' });
    expect(what()).toBe('Segmentation');
    useCase.setState({ readOnly: true });
    expect(what()).toBe('');
  });

  it('is the path of a tool that places one, once there is one that is chosen', () => {
    for (const [tool, label] of [['trajectory', 'Trajectory'], ['electrode', 'Electrode'], ['screw', 'Pedicle screw']]) {
      setView({ tool, selectedTrajectory: null });
      expect(what()).toBe('');
      setView({ selectedTrajectory: 'path' });
      expect(what()).toBe(label);
      // Not one that this step does not have
      setView({ selectedTrajectory: 'other' });
      expect(what()).toBe('');
    }
    setView({ tool: 'distance', selectedTrajectory: 'path' });
    expect(what()).toBe('');
  });
});

describe('the buttons that apply something', () => {
  const button = (label: string): string => markupOf(createElement(ToolSettings)).match(new RegExp(`<button[^>]*>${label}</button>`))![0];
  const drawn = { tool: 'incision', meshId: 'skin', placed: null, controls: [], closing: null, closed: false, line: [[0, 0, 70], [0, 10, 69]], normals: [[0, 0, 1], [0, 0, 1]], burrHoles: [], free: [0, 0, 1] };

  it.each<[string, string, () => void]>([
    ['incision', 'Cut and reflect', () => useOutline.setState({ draft: drawn as never })],
    ['laminectomy', 'Remove bone', () => useSpineBox.setState({ box: { center: [0, 0, 0], size: [10, 10, 10], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] } } as never)],
    ['corridor', 'Open corridor', () => undefined],
    ['resect', 'Remove from Tumor', () => setOptions('resect', { method: 'complete' })],
    ['cut', 'Apply cut', () => useCut.setState({ pending: { volumes: [1, 2] } as never })],
  ])('wait while the steps play: %s', (tool, label, prepare) => {
    setView({ tool });
    prepare();
    expect(button(label)).not.toContain(' disabled=""');
    usePlayer.setState({ playing: true });
    expect(button(label)).toContain(' disabled=""');
    usePlayer.setState({ playing: false });
    expect(button(label)).not.toContain(' disabled=""');
  });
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
