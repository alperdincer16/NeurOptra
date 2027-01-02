import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Vec3 } from '@/lib/api/types';
import { box } from '@/lib/geometry/testing/shapes';
import { applyBox, applyCorridor, corridorTargets, spineTargets, useSpineBox } from './access';
import { addStep, openBench, structure } from './edit.fixtures';
import { runOperation } from './operations';
import { applyOutline, layerObjects, lockedLayers, outlineDraft, reflectLastIncision, setDraft, type OutlineDraft } from './outline';
import { changeStage, currentStage, usePlan } from './plan';
import { incise } from './surgery';
import { DEFAULTS, setOptions } from './tool-options';
import { setView } from './view';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

const lock = (ids: string[], locked = true): void => changeStage('Lock', (stage) => ({ ...stage, objects: stage.objects.map((o) => (ids.includes(o.mesh_id) ? { ...o, locked } : o)) }));
const ids = (objects: { mesh_id: string }[]): string[] => objects.map((o) => o.mesh_id);
/** What the operations of the step have changed, without what they made */
const changed = (): string[] => currentStage().operations.flatMap((o) => o.changes.flatMap((c) => (c.before_version_id ? [c.mesh_id] : [])));
const told = () => vi.mocked(toast.info).mock.calls;

beforeEach(() => {
  vi.restoreAllMocks();
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
});

describe('a tool that opens a layer leaves out what the step has locked', () => {
  it('along a corridor: brain and edema, and with a retractor what lies in the brain beside it', async () => {
    const inBrain = [structure('vessel', { structure: 'arteries' }), structure('speech', { structure: 'functional_area' })];
    await openBench({ brain: box([40, 40, 40], 4), edema: box([20, 20, 20], 4), vessel: box([2, 2, 40], 1, [12, 0, 0]), speech: box([4, 4, 4], 1, [-8, 0, 16]), tumor: box([6, 6, 6], 1) }, [structure('brain'), structure('edema'), ...inBrain, structure('tumor')]);
    addStep('Corridor');
    changeStage('Plan', (stage) => ({ ...stage, trajectories: [{ id: 'path', name: 'Path', purpose: 'surgical', points: [[0, 0, 30], [0, 0, 5]], color: '#ffffff', visible: true, preferred: false, corridor: { shape: 'cylinder', entry_radius_mm: 4, target_radius_mm: 4 }, implant: null, notes: '' } as never] }));
    setView({ selectedTrajectory: 'path' });
    setOptions('corridor', { ...DEFAULTS.corridor, method: 'corticectomy' });
    lock(['brain', 'vessel']);
    expect([ids(corridorTargets().cut), ids(corridorTargets().locked)]).toEqual([['edema'], ['brain']]);
    setOptions('corridor', { method: 'retraction' });
    expect([ids(corridorTargets().follow), ids(corridorTargets().locked)]).toEqual([['speech'], ['brain', 'vessel']]);

    setOptions('corridor', { method: 'corticectomy' });
    await applyCorridor();
    expect(changed()).toEqual(['edema']);
    // Nothing is left to open.
    lock(['edema']);
    const before = usePlan.getState().document;
    await applyCorridor();
    expect(usePlan.getState().document).toBe(before);
    expect(told().at(-1)).toEqual(['“Brain”, “Edema” are locked', { description: 'Unlock them in the list on the left to change them.' }]);
    lock(['brain', 'edema'], false);
    expect(ids(corridorTargets().cut)).toEqual(['brain', 'edema']);

    // A functional area would stay behind otherwise, and distances to it would be measured at its old place.
    setOptions('corridor', { method: 'retraction' });
    await applyCorridor();
    expect(changed().slice(1)).toEqual(['brain', 'speech']); // the corridor is open in the edema already
  });

  it('at the spine: one vertebra of several, and the one that was clicked', async () => {
    await openBench({ upper: box([40, 40, 20], 2, [0, 0, 20]), lower: box([40, 40, 20], 2, [0, 0, -2]) }, [structure('upper', { structure: 'vertebra_l4' }), structure('lower', { structure: 'vertebra_l5' })]);
    addStep('Decompression');
    useSpineBox.setState({ box: { center: [0, -15, 9], axes: [[1, 0, 0], [0, -1, 0], [0, 0, 1]], size: [16, 12, 30] }, level: null });
    setOptions('laminectomy', { ...DEFAULTS.laminectomy, kind: 'laminectomy', neighbors: false });
    lock(['upper']);
    expect([ids(spineTargets().cut), ids(spineTargets().locked)]).toEqual([['lower'], ['upper']]);
    // Only the vertebra that was clicked is meant.
    const opening = useSpineBox.getState().box;
    useSpineBox.setState({ level: 'upper' });
    const before = usePlan.getState().document;
    await applyBox();
    expect(usePlan.getState().document).toBe(before);
    expect(useSpineBox.getState().box).toBe(opening);
    expect(told()).toEqual([['“Upper” is locked', { description: 'Unlock it in the list on the left to change it.' }]]);

    useSpineBox.setState({ level: null });
    await applyBox();
    expect(changed()).toEqual(['lower']);
    expect(useSpineBox.getState().box).toBeNull();
  });

  it('along a line: the layer that is drawn on', async () => {
    await openBench({ scalp: box([40, 40, 4], 4), dura: box([40, 40, 2], 4, [0, 0, -10]), canal: box([40, 40, 2], 4, [0, 0, -20]) }, [structure('scalp'), structure('dura'), structure('canal', { structure: 'spinal_canal' })]);
    addStep('Opening');
    expect([ids(layerObjects('incision')), ids(layerObjects('dura'))]).toEqual([['scalp'], ['dura']]);
    // A line that was there before the structure was locked
    const drawn: OutlineDraft = { tool: 'incision', meshId: 'scalp', placed: null, controls: [], closing: null, closed: false, line: [[-10, 0, 2], [10, 0, 2]], normals: [[0, 0, 1], [0, 0, 1]], burrHoles: [], free: [0, 1, 0] };
    setOptions('incision', { ...DEFAULTS.incision, action: 'incise' });
    setDraft(drawn);
    lock(['scalp', 'dura']);
    const before = usePlan.getState().document;
    expect([ids(layerObjects('incision')), ids(lockedLayers('incision'))]).toEqual([[], ['scalp']]);
    // The sac of the spine stands for the dura only where there is none, not where it is locked.
    expect([ids(layerObjects('dura')), ids(lockedLayers('dura'))]).toEqual([[], ['dura']]);
    expect(await applyOutline()).toBe(false);
    expect(usePlan.getState().document).toBe(before);
    expect(outlineDraft()).toBe(drawn);
    expect(told()).toEqual([['“Scalp” is locked', { description: 'Unlock it in the list on the left to change it.' }]]);

    lock(['scalp'], false);
    expect(await applyOutline()).toBe(true);
    expect(changed()).toEqual(['scalp']);
  });

  it('with a flap of several layers: a deeper one stays behind, and without the outermost there is none', async () => {
    await openBench({ scalp: box([60, 60, 4], 2), muscle: box([60, 60, 4], 2, [0, 0, -6]) });
    const line: Vec3[] = [[-15, -10, 2], [-15, 15, 2], [15, 15, 2], [15, -10, 2]];
    await runOperation(incise, { line, normals: line.map((): Vec3 => [0, 0, 1]), layers: ['scalp', 'muscle'], closed: false, closing: null, widthMm: 1.5, flap: false, angleDeg: 90, bendMm: 5 }, 'Cutting');
    expect(changed()).toEqual(['scalp', 'muscle']);
    lock(['scalp']);
    const before = usePlan.getState().document;
    await reflectLastIncision();
    expect(usePlan.getState().document).toBe(before);
    expect(told().at(-1)).toEqual(['“Scalp” is locked', { description: 'Unlock it in the list on the left to change it.' }]);

    lock(['scalp'], false);
    lock(['muscle']);
    await reflectLastIncision();
    expect(currentStage().kind).toBe('scalp_reflection');
    expect(changed()).toEqual(['scalp']);
    expect(currentStage().objects.filter((o) => o.flap)).toHaveLength(1);
  });
});
