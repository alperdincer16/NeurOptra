import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Trajectory } from '@/lib/api/types';
import { icosphere } from '@/lib/geometry/testing/shapes';
import { useSpineBox } from '../state/access';
import { openBench, resetBench, showAs } from '../state/analysis.fixtures';
import { useCase } from '../state/case';
import { useCut } from '../state/cut';
import { placeShape, useOutline } from '../state/outline';
import { changeData, changeStage } from '../state/plan';
import { insertStage } from '../state/plan-data';
import { DEFAULTS, setOptions, technique } from '../state/tool-options';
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

describe('the settings of an incision', () => {
  const said = (change: Partial<typeof DEFAULTS.incision>): string => {
    setOptions('incision', { ...DEFAULTS.incision, ...change });
    return wordsOf(markupOf(createElement(ToolSettings)));
  };

  it('say how far a cut is held open, and how a flap is turned back', () => {
    useCase.setState({ readOnly: false });
    setView({ tool: 'incision' });
    // A shape that is meant to be opened is held open from the start, a short one less far.
    expect(said({ preset: 'retrosigmoid', sizeMm: 80 })).toMatch(/Held open by ?30 mm/);
    expect(said({ preset: 'linear', sizeMm: 40 })).toMatch(/Held open by ?16 mm/);
    expect(said({ preset: 'linear', spreadMm: 45 })).toMatch(/Held open by ?45 mm/);
    expect(said({ preset: 'c-shape', action: 'incise' })).toMatch(/Held open by ?0 mm/);
    for (const preset of ['c-shape', 'free'] as const) {
      expect(said({ preset })).toContain('Turned back by');
      expect(said({ preset })).not.toContain('Held open by');
    }
  });
});

describe('the settings of the muscle', () => {
  const said = (key: 'submuscular' | 'interfascial' | 'subfascial'): string => {
    setOptions('muscle', technique(key));
    return wordsOf(markupOf(createElement(ToolSettings)));
  };
  beforeEach(() => {
    useCase.setState({ readOnly: false });
    setOptions('muscle', DEFAULTS.muscle);
    setView({ tool: 'muscle' });
  });

  it('start with a thinner layer for the interfascial plane than for the subfascial one, and call it a value to start with', () => {
    expect(technique('interfascial').layerMm).toBeLessThan(technique('subfascial').layerMm!);
    expect(technique('submuscular')).toEqual({ technique: 'submuscular' });
    for (const key of ['interfascial', 'subfascial'] as const) expect(said(key)).toMatch(/Superficial layer.*a value to start with, not a measured one/);
    expect(said('submuscular')).not.toContain('Superficial layer');
  });

  it('say what a line does that is cut: no flap, and what becomes of a cuff', () => {
    expect(said('submuscular')).toMatch(/Detach and reflect.*Cut along a line.*Turned back by/);
    expect(said('submuscular')).not.toContain('Held open by');
    setOptions('muscle', { action: 'cut' });
    expect(said('submuscular')).toMatch(/Width of the cut.*Held open by ?0 mm.*stays on the bone when the muscle is detached/);
    expect(said('submuscular')).not.toContain('Turned back by');
  });

  it('say for which layer the angle counts once the step has a scalp flap', () => {
    const note = 'A layer that lay mostly under a scalp flap turns with that flap, by the same angle. Any other one turns about the line, as set here.';
    expect(said('interfascial')).toContain('Turned back by');
    expect(said('interfascial')).not.toContain(note);
    changeStage('Flap', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === 'skin' ? { ...o, flap: { rest_version_id: 'skin-v1', hinge: [[-10, 0, 70], [10, 0, 70]], normal: [0, 0, 1], direction: [0, 1, 0], angle_deg: 110, bend_radius_mm: 14 } } : o)) }));
    expect(said('interfascial')).toContain(note);
    expect(said('interfascial')).toContain('Turned back by');
    expect(said('submuscular')).toContain('Turned back by');
    expect(said('submuscular')).not.toContain(note);
  });
});

describe('the settings of a dural opening', () => {
  it('give the length of a cross as that of its arms together', async () => {
    await openBench({ dura: icosphere(75, 24) });
    setOptions('dura', { ...DEFAULTS.dura, shape: 'cruciate', sizeMm: 40 });
    setView({ tool: 'dura' });
    placeShape('dura', 'dura', [0, 0, 75], [0, 0, 1]);
    expect(wordsOf(markupOf(createElement(ToolSettings)))).toMatch(/Length on the surface\s*(79|80)\.\d mm/);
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

  it('warn when the structure it is set to is not bone, and say what the operation will be called', async () => {
    await openBench({ skull: icosphere(70, 2), brain: icosphere(60, 2) });
    useCase.setState({ readOnly: false });
    setView({ tool: 'drill', selectedMesh: 'brain' });
    const said = (targets: 'bone' | 'selected'): string => {
      setOptions('drill', { targets });
      return wordsOf(markupOf(createElement(ToolSettings)));
    };
    expect(said('selected')).toContain('The selected structure is not bone');
    expect(said('selected')).toContain('The step and the report then name Brain, not the bone that is set above.');
    expect(said('bone')).not.toContain('is not bone');
    setView({ selectedMesh: 'skull' });
    expect(said('selected')).not.toContain('The selected structure is not bone');
  });
});

it('the settings of Transform say where the simulation begins', () => {
  const read = () => wordsOf(markupOf(createElement(ToolSettings)));
  setView({ tool: 'transform', selectedMesh: 'tumor' });
  expect(read()).toContain('The first step stays as it is, so a new step opens for it. The structure is marked as simulated there and in reports.');
  changeData('Add step', (data) => insertStage(data, data.stages[0].id, 'Resection', 'resection'));
  expect(read()).toContain('Moving anatomy is a simulation. The structure is marked as simulated in this step and in reports.');
});

describe('structures that are locked in the step', () => {
  const said = (): string => wordsOf(markupOf(createElement(ToolSettings)));
  const off = (label: string): boolean => markupOf(createElement(ToolSettings)).match(new RegExp(`<button[^>]*>${label}</button>`))![0].includes(' disabled=""');
  beforeEach(async () => {
    await openBench({ skin: icosphere(70, 2), skull: icosphere(60, 2), brain: icosphere(40, 2), edema: icosphere(15, 2), tumor: icosphere(10, 2), rest: icosphere(5, 2, [20, 0, 0]) }, { meshes: { rest: { structure: 'tumor', name: 'Second tumor' } } });
    changeStage('Plan', (stage) => ({ ...stage, trajectories: [path] }));
  });

  it('are named by every tool that would change them, and by no other', () => {
    setOptions('resect', { ...DEFAULTS.resect, method: 'complete' });
    setOptions('corridor', DEFAULTS.corridor);
    const left = (tool: string): string | undefined => {
      setView({ tool });
      return /Locked and left as .*/.exec(said())?.[0];
    };
    const tools = ['incision', 'craniotomy', 'drill', 'corridor', 'resect'];
    expect(tools.map(left)).toEqual(tools.map(() => undefined));
    for (const id of ['skin', 'skull', 'brain', 'edema']) showAs(id, { locked: true });
    const named = ['it is: Skin ', 'it is: Skull ', 'it is: Skull ', 'they are: Brain, Edema ', 'they are: Brain, Edema '];
    expect(tools.map(left)).toEqual(named.map((text) => expect.stringContaining(`Locked and left as ${text}`)));
  });

  it('are not what a tool is for, as long as there is another one', () => {
    setView({ tool: 'resect' });
    setOptions('resect', { ...DEFAULTS.resect, method: 'complete' });
    expect(off('Remove from Tumor')).toBe(false);
    showAs('tumor', { locked: true });
    expect(off('Remove from Second tumor')).toBe(false);
    // The one that is selected is meant, and then nothing is removed.
    setView({ selectedMesh: 'tumor' });
    expect(said()).toContain('Locked and left as it is: Tumor');
    expect(off('Remove from Tumor')).toBe(true);
    showAs('tumor', { locked: false });
    expect(off('Remove from Tumor')).toBe(false);
  });
});
