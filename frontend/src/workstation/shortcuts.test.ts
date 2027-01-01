/** The keys, as the window hears them while the workstation is open. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Measurement, Series } from '@/lib/api/types';
import { useShortcuts } from './shortcuts';
import { useCase } from './state/case';
import { addTrajectory } from './state/objects';
import { changeStage, currentStage, openPlan, undo } from './state/plan';
import { useUi } from './state/ui';
import { frameOf, resetView, setView, view } from './state/view';
import { player, showPosition, usePlayer } from './timeline/player';
import { registerTool } from './tools/types';
import { scenePanes, slicePanes } from './views/panes';
import type { ScenePane } from './views/scene-pane';
import type { SlicePane } from './views/slice-pane';

vi.mock('react', async (original) => ({ ...(await original<typeof import('react')>()), useEffect: (run: () => void) => void run() }));

let hear: (event: object) => void = () => undefined;
const press = (key: string, more: object = {}): void => hear({ key, code: '', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, target: null, defaultPrevented: false, preventDefault: () => undefined, ...more });

beforeEach(() => {
  vi.stubGlobal('window', { addEventListener: (type: string, run: typeof hear) => { if (type === 'keydown') hear = run; } });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  resetView();
  useCase.setState({ readOnly: false, series: [], meshes: [] });
  openPlan(null, []);
  useShortcuts();
});
afterEach(() => {
  player.cancel();
  slicePanes.clear();
  scenePanes.clear();
  vi.unstubAllGlobals();
});

describe('two series side by side', () => {
  const series = (id: string, frames: number) => ({ id, frames, sequence: 'FMRI', metadata: {} }) as unknown as Series;
  const [first, second] = [series('first', 6), series('second', 5)];
  const pane = (kind: string, shown: Series) => {
    const made = { kind, series: shown, scroll: vi.fn() };
    slicePanes.add(made as unknown as SlicePane);
    return made;
  };
  beforeEach(() => {
    useCase.setState({ series: [first, second] });
    setView({ layout: 'images', seriesId: 'first', compareSeriesId: 'second', comparePlane: 'axial' });
  });

  it('the keys act on the pane that was entered last', () => {
    const [a, b] = [pane('axial', first), pane('axial', second)];
    setView({ activePane: 'axial', activeOther: true });
    press('ArrowUp', { shiftKey: true });
    expect([first, second].map(frameOf)).toEqual([0, 1]);
    press('ArrowUp');
    press('PageDown');
    expect([a.scroll.mock.calls, b.scroll.mock.calls]).toEqual([[], [[1], [-5]]]);
    press('z');
    expect(view()).toMatchObject({ layout: 'single', focused: 'axial', focusedOther: true });
    press('z');

    setView({ activeOther: false });
    press('ArrowUp', { shiftKey: true });
    press('ArrowUp', { shiftKey: true });
    press('ArrowDown');
    expect([first, second].map(frameOf)).toEqual([2, 1]);
    expect([a.scroll.mock.calls, b.scroll.mock.calls]).toEqual([[[-1]], [[1], [-5]]]);
  });

  it('they reach the panes also after another plane was chosen for both', () => {
    const [a, b] = [pane('coronal', first), pane('coronal', second)];
    setView({ activePane: 'axial', activeOther: true, comparePlane: 'coronal' });
    press('ArrowUp');
    expect([a.scroll.mock.calls, b.scroll.mock.calls]).toEqual([[], [[1]]]);
  });

  it('they act on the only pane there is', () => {
    const alone = pane('sagittal', second);
    setView({ layout: 'single', focused: 'sagittal', focusedOther: true, activePane: '3d' });
    press('ArrowDown');
    expect(alone.scroll.mock.calls).toEqual([[-1]]);
  });
});

it('the keys for the 3D view reach the pane of the active step, or the step to compare with when it is alone', () => {
  const pane = (source: object | null) => {
    const made = { source, frame: vi.fn(), invalidate: () => undefined };
    scenePanes.add(made as unknown as ScenePane);
    return made;
  };
  const other = pane({ label: 'Craniotomy' });
  press('f');
  expect(other.frame).toHaveBeenCalledTimes(1);
  const main = pane(null);
  press('f');
  expect([other.frame, main.frame].map((f) => f.mock.calls.length)).toEqual([1, 1]);
});

describe('while the steps play', () => {
  const key = vi.fn(() => true);
  registerTool({ id: 'some', works: 'both', key });
  beforeEach(() => {
    key.mockClear();
    const steps = ['Anatomy', 'Skin incision', 'Craniotomy'].map((name) => ({ ...currentStage(), id: name, name }));
    openPlan({ id: 'plan', name: 'Plan 1', revision: 1, data: { ...structuredClone({ viewpoints: [], critical_mesh_ids: [] }), stages: steps, active_stage_id: 'Anatomy' } } as unknown as Parameters<typeof openPlan>[0], []);
    setView({ tool: 'some' });
  });

  it.each([
    ['play', () => usePlayer.setState({ playing: true, position: 1.2 })],
    ['are gone through by hand', () => showPosition(1.2)],
  ])('the active tool gets no keys: they %s', (_, start) => {
    press('Enter');
    expect(key).toHaveBeenCalledTimes(1);
    start();
    press('Enter');
    expect(key).toHaveBeenCalledTimes(1);
    // Escape ends the playback and leaves the tool as it is.
    press('Escape');
    expect([usePlayer.getState().playing, currentStage().name, view().tool]).toEqual([false, 'Skin incision', 'some']);
    expect(key).toHaveBeenCalledTimes(1);
    press('Enter');
    expect(key).toHaveBeenCalledTimes(2);
  });
});

it('the keys for the panels bring the controls back with that panel open', () => {
  for (const [name, panel] of [['[', 'left'], [']', 'right'], ['\\', 'bottom']] as const) {
    useUi.setState({ panels: { left: true, right: true, bottom: true }, panesOnly: true });
    press(name);
    expect(useUi.getState()).toMatchObject({ panesOnly: false, panels: { left: true, right: true, bottom: true } });
    press(name);
    expect(useUi.getState().panels[panel]).toBe(false);
  }
});

describe('the Delete key', () => {
  const margin = (id: string, trajectory_id?: string) => ({ id, type: trajectory_id ? 'clearance' : 'distance', label: id, points: [], value: 1, unit: 'mm', trajectory_id }) as unknown as Measurement;
  const left = () => [currentStage().trajectories, currentStage().measurements].map((list) => list.map((one) => one.id));

  it('removes a path with the margins that were kept from it, and a measurement that is selected', () => {
    const path = addTrajectory({ points: [[0, 0, 60], [0, 0, 0]] });
    changeStage('Keep', (stage) => ({ ...stage, measurements: [margin('a', path.id), margin('b', path.id), margin('c'), margin('d')] }));
    setView({ selectedTrajectory: path.id, selectedMeasurement: 'b' });
    press('Delete');
    expect(left()).toEqual([[], ['c', 'd']]);
    expect(view()).toMatchObject({ selectedTrajectory: null, selectedMeasurement: null });
    setView({ selectedMeasurement: 'c' });
    press('Delete');
    expect(left()).toEqual([[], ['d']]);
    undo();
    undo();
    expect(left()).toEqual([[path.id], ['a', 'b', 'c', 'd']]);

    useCase.setState({ readOnly: true });
    setView({ selectedTrajectory: path.id });
    press('Delete');
    expect(left()).toEqual([[path.id], ['a', 'b', 'c', 'd']]);
  });
});
