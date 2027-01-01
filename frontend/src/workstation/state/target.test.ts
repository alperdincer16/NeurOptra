import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Case, FlapPose, Mesh, MeshVersion, Plan, Segmentation, Series, Vec3 } from '@/lib/api/types';
import { boundsOf, type MeshData } from '@/lib/geometry/mesh';
import { mergeMeshes as joined } from '@/lib/geometry/parts';
import { icosphere, sheet, translated } from '@/lib/geometry/testing/shapes';
import { IDENTITY, translation } from '@/lib/vec';
import { live } from '../engine/live';
import { session } from '../session';
import { transformFrame } from '../tools/edit';
import { toolById } from '../tools/types';
import { findMesh, useCase } from './case';
import { applyCut, previewCut, useCut } from './cut';
import { commitEdit, editable, setSelection } from './edit';
import { addStep, openBench, scenePane, shownIn, showStep, structure } from './edit.fixtures';
import { finalId } from './ids';
import { restoreVersion, separateParts, smoothMesh, surfaceToMask, thickenMesh } from './mesh-tools';
import { commit, commitCorrection, defineOperation, refold, runOperation, updateFollowing, useBusy } from './operations';
import { applyIds, changeObject, currentStage, planData, setByHand, undo, usePlan } from './plan';
import { resect } from './surgery';
import { save, startAutosave } from './sync';
import { setOptions } from './tool-options';
import { setView } from './view';
import { followMeshes } from './workspace';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

/*
 * What the user does while a tool is computing or its result is being stored: moving, hiding,
 * undoing, choosing another step or structure, and the autosave that gives new structures the ids
 * of the server. Plan, store and saving are the real ones; only the server is pretended.
 */

const CHANGED = 'The structure was changed while the tool was running. Try again.';
const PART = 'Tumor, part 2';

/** Holds back the next call of a function until `release`. */
function hold(target: object, name: string) {
  const owner = target as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const real = owner[name].bind(target);
  const [called, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const spy = vi.spyOn(owner, name).mockImplementation(async (...args) => {
    spy.mockRestore();
    called.resolve();
    await gate.promise;
    return real(...args);
  });
  return { called: called.promise, release: () => gate.resolve() };
}
/** Holds back the preparing of the next surface for the screen, which a tool waits for before it writes the plan. */
const storing = () => hold(session().meshes, 'put');

let held: { request: string; arrived: () => void; gate: Promise<void> } | null = null;
/** Holds back a request to the server until `release`. */
function upload(request: 'create' | 'addVersion' | 'save') {
  const [arrived, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  held = { request, arrived: () => arrived.resolve(), gate: gate.promise };
  return { arrived: arrived.promise, release: () => gate.resolve() };
}
/** A server that stores everything and gives each structure and version an id of its own. */
function pretendServer(): void {
  let count = 0;
  held = null;
  const arrive = async (request: string): Promise<void> => {
    if (held?.request !== request) return;
    const { arrived, gate } = held;
    held = null;
    arrived();
    await gate;
  };
  const version = () => ({ id: `version-${++count}`, triangle_count: 0 }) as MeshVersion;
  vi.spyOn(api.meshes, 'create').mockImplementation(async (_caseId, { name, structure: kind, plan_id, parent_mesh_id }) => {
    await arrive('create');
    const made = version();
    return structure(`mesh-${++count}`, { name, structure: kind, origin: 'simulation', plan_id, parent_mesh_id, current_version: made, original_version: made });
  });
  vi.spyOn(api.meshes, 'addVersion').mockImplementation(async () => {
    await arrive('addVersion');
    return version();
  });
  vi.spyOn(api.meshes, 'restore').mockImplementation(async (id, versionId) => ({ ...findMesh(id)!, current_version: { id: versionId, triangle_count: 0 } as MeshVersion }));
  vi.spyOn(api.plans, 'save').mockImplementation(async (id, { revision }) => {
    await arrive('save');
    return { id, revision: revision + 1, updated_at: '' } as Plan;
  });
}

/** Opens a case with these surfaces and a plan that is stored. The first structure is selected. */
async function open(parts: Record<string, MeshData>, meshes?: Mesh[]) {
  const bench = await openBench(parts, meshes);
  useCase.setState({ case: { id: 'case' } as Case });
  usePlan.setState((s) => ({ meta: { ...s.meta, id: 'plan', revision: 1 }, status: 'saved' }));
  return bench;
}
const inStep = (stageId: string) => planData().stages.find((s) => s.id === stageId)!;
const history = (): string[] => usePlan.getState().past.map((entry) => entry.label);
const move = (meshId: string, by: Vec3, stageId = currentStage().id): void => setByHand(`Move ${meshId}`, { mesh_id: meshId, transform: translation(by) }, null, { stageId });
const surface = (stageId: string, meshId: string): MeshData => session().meshes.exact(shownIn(stageId, meshId)!.version_id)!;
/** Width along x and middle of a surface as it is stored */
const extent = (mesh: MeshData): { width: number; middle: number } => {
  const { min, max } = boundsOf(mesh);
  return { width: max[0] - min[0], middle: (min[0] + max[0]) / 2 };
};
const idle = () => vi.waitFor(() => expect(useBusy.getState().label).toBeNull());

let stop: () => void = () => undefined;
let unfollow: () => void = () => undefined;
beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubGlobal('window', { location: { href: 'https://neuroptra.test/' }, history: { replaceState: () => undefined }, addEventListener: () => undefined, removeEventListener: () => undefined });
  vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => undefined, removeEventListener: () => undefined });
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
  live.objects.clear();
  useCut.setState({ pending: null, shape: null });
  pretendServer();
  stop = startAutosave();
  unfollow = useCase.subscribe((state, before) => state.meshes !== before.meshes && followMeshes(state.meshes, before.meshes));
});
afterEach(() => {
  unfollow();
  stop();
  vi.unstubAllGlobals();
});

describe('the handles on a structure that is being saved', () => {
  /** A tumor in two pieces is split, and the new structure is selected while the plan is being stored. */
  const split = async () => {
    await open({ tumor: joined([icosphere(10, 8), icosphere(5, 8, [25, 0, 0])]) });
    await separateParts();
    const stage = currentStage();
    const part = stage.objects.at(-1)!;
    expect(findMesh(part.mesh_id)!.name).toBe(PART);
    expect(part.mesh_id).toMatch(/^local-/);
    setView({ selectedMesh: part.mesh_id, tool: 'transform' });
    setOptions('transform', { target: 'object', pivot: 'center', space: 'anatomical', falloffMm: 0 });
    const request = upload('create');
    const saving = save();
    await request.arrived;
    /** Lets the saving end, which replaces the ids */
    const stored = async (): Promise<void> => {
      request.release();
      await saving;
      expect(usePlan.getState().status).not.toBe('failed');
    };
    const pane = scenePane([25, 0, 300], [25, 0, 0]);
    const center = pane.project([25, 0, 0]);
    return { stage, stored, tool: toolById('transform')!, at: (dx: number) => pane.pixel(center.x + dx, center.y), shown: () => currentStage().objects.find((o) => findMesh(o.mesh_id)?.name === PART)! };
  };

  it('leave it where it was released when the ids of the server arrive during the drag', async () => {
    const { tool, at, stored, shown, stage } = await split();
    expect(tool.down!(at(0))).toBeUndefined();
    tool.move!(at(20), 20, 0);
    await stored();
    expect(shown().mesh_id).not.toMatch(/^local-/);
    tool.move!(at(40), 20, 0);
    // The display follows the pointer under the new id.
    expect([...live.objects.keys()]).toEqual([shown().mesh_id]);
    const [dx] = live.objects.get(shown().mesh_id)!.matrix!.slice(12);
    expect(dx).toBeGreaterThan(5);
    tool.up!(at(40));
    await Promise.resolve();

    expect(shown().transform[12]).toBeCloseTo(dx, 6);
    expect(inStep(stage.id).adjusted).toEqual([{ mesh_id: shown().mesh_id, moved: true }]);
    expect(history().at(-1)).toBe(`Move ${PART}`);
    // Nothing covers what the step shows.
    expect(live.objects.size).toBe(0);
    expect(toast.error).not.toHaveBeenCalled();
  });

  /** Marks a region of the part. The handles lie at its middle. */
  const markRegion = ({ at, shown }: Awaited<ReturnType<typeof split>>): typeof at => {
    setSelection(shown(), { mode: 'face', elements: Uint32Array.of(0, 1, 2) });
    setOptions('transform', { target: 'selection' });
    const { x } = at(0);
    const middle = at(0).pane.projection().project(transformFrame()!.pivot);
    return (dx) => ({ ...at(middle.x - x + dx), y: middle.y });
  };

  it.each(['the structure', 'a region of it'])('leave nothing on the screen when the drag of %s is given up after that', async (what) => {
    const part = await split();
    const { tool, stored, shown } = part;
    const { version_id } = shown();
    const grab = what === 'the structure' ? part.at : markRegion(part);
    tool.down!(grab(0));
    tool.move!(grab(20), 20, 0);
    expect(live.objects.size).toBe(1);
    await stored();
    expect(tool.key!({ key: 'Escape' } as KeyboardEvent)).toBe(true);
    expect(live.objects.size).toBe(0);
    expect(shown()).toMatchObject({ version_id: finalId(version_id), transform: IDENTITY });
  });

  it('move a region of it, and leave nothing on the screen', async () => {
    const part = await split();
    const { tool, stored, shown, stage } = part;
    const before = shown();
    const grab = markRegion(part);
    tool.down!(grab(0));
    tool.move!(grab(20), 20, 0);
    await stored();
    tool.move!(grab(40), 20, 0);
    tool.up!(grab(40));
    await idle();
    expect(toast.error).not.toHaveBeenCalled();
    expect(shown().version_id).not.toBe(before.version_id);
    expect(inStep(stage.id).operations.at(-1)!.type).toBe('transform-region');
    expect(live.objects.size).toBe(0);
  });
});

describe('a surgical operation that is still computing', () => {
  const debulk = () => runOperation(resect, { meshId: 'tumor', method: 'debulk', rimMm: 3, corridor: null, around: [] }, 'Resecting');
  const tumor = icosphere(12, 8);

  it.each([['a step of its own', true], ['the step it is made in', false]])('leaves a structure that was moved meanwhile where it was moved to, when it writes %s', async (_name, first) => {
    await open({ tumor });
    if (!first) addStep('Surgery');
    const stage = currentStage();
    const work = hold(session().geometry, 'debulk');
    const running = debulk();
    await work.called;
    move('tumor', [15, 0, 0]);
    const before = planData();
    work.release();
    expect(await running).toBeNull();

    expect(toast.error).toHaveBeenCalledWith('Resecting did not work', expect.objectContaining({ message: CHANGED }));
    expect(planData()).toBe(before);
    expect(shownIn(stage.id, 'tumor')).toMatchObject({ version_id: 'tumor-v1', transform: translation([15, 0, 0]) });
    expect(history().at(-1)).toBe('Move tumor');
  });

  it('does not put back a move that was undone meanwhile', async () => {
    await open({ tumor });
    const stage = addStep('Surgery');
    move('tumor', [15, 0, 0]);
    const work = hold(session().geometry, 'debulk');
    const running = debulk();
    await work.called;
    undo();
    work.release();
    await running;
    expect(toast.error).toHaveBeenCalledWith('Resecting did not work', expect.objectContaining({ message: CHANGED }));
    expect(shownIn(stage.id, 'tumor')).toMatchObject({ version_id: 'tumor-v1', transform: IDENTITY });
    expect(currentStage().objects).toHaveLength(1);
  });

  it('is refused as well when the change comes while its result is being stored', async () => {
    await open({ tumor });
    const stage = addStep('Surgery');
    const result = storing();
    const running = debulk();
    await result.called;
    move('tumor', [15, 0, 0]);
    result.release();
    await running;
    expect(toast.error).toHaveBeenCalledWith('Resecting did not work', expect.objectContaining({ message: CHANGED }));
    expect(shownIn(stage.id, 'tumor')).toMatchObject({ version_id: 'tumor-v1', transform: translation([15, 0, 0]) });
    expect(inStep(stage.id).operations).toHaveLength(0);
  });

  it('is refused when a structure that it only read was moved', async () => {
    await open({ skin: icosphere(12, 8), skull: icosphere(10, 8) });
    const stage = addStep('Surgery');
    const [began, work] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const reads = defineOperation<{ ids: string[] }>({
      type: 'test-reads', replayable: false,
      async run(context, { ids }) {
        const [skin] = await Promise.all(ids.map((id) => context.mesh(id)));
        began.resolve();
        await work.promise;
        return { label: 'Open', changes: [{ meshId: ids[0], mesh: { ...skin } }] };
      },
    });
    const running = runOperation(reads, { ids: ['skin', 'skull'] }, 'Opening');
    await began.promise;
    move('skull', [0, 9, 0]);
    work.resolve();
    await running;
    expect(toast.error).toHaveBeenCalledWith('Opening did not work', expect.objectContaining({ message: CHANGED }));
    expect(shownIn(stage.id, 'skin')!.version_id).toBe('skin-v1');
    expect(shownIn(stage.id, 'skull')!.transform).toEqual(translation([0, 9, 0]));
  });

  it('keeps what was done to other structures meanwhile', async () => {
    await open({ tumor, flap: icosphere(5, 8, [30, 0, 0]), brain: icosphere(4, 8, [60, 0, 0]) });
    const stage = addStep('Surgery');
    const work = hold(session().geometry, 'debulk');
    const running = debulk();
    await work.called;
    move('flap', [0, 40, 0]);
    changeObject('Hide', 'flap', { visible: false });
    await commit('remove', { label: 'Remove Brain', removed: ['brain'] });
    work.release();
    expect(await running).not.toBeNull();
    expect(toast.error).not.toHaveBeenCalled();

    const now = inStep(stage.id);
    expect(now.objects.map((o) => findMesh(o.mesh_id)!.name)).toEqual(['Tumor', 'Flap', 'Resection cavity']);
    expect(shownIn(stage.id, 'flap')).toMatchObject({ transform: translation([0, 40, 0]), visible: false });
    expect(shownIn(stage.id, 'tumor')!.version_id).not.toBe('tumor-v1');
    expect(now.operations.map((o) => o.type)).toEqual(['remove', 'resection']);
    // What was set by hand still counts as set by hand.
    expect(now.adjusted).toEqual([{ mesh_id: 'flap', moved: true }]);
  });

  it('writes into the step it was started in when another one is chosen meanwhile, and says so', async () => {
    await open({ tumor });
    const anatomy = currentStage();
    const surgery = addStep('Surgery');
    const work = hold(session().geometry, 'debulk');
    const running = debulk();
    await work.called;
    showStep(anatomy.id);
    work.release();
    expect(await running).not.toBeNull();
    expect(shownIn(anatomy.id, 'tumor')!.version_id).toBe('tumor-v1');
    expect(shownIn(surgery.id, 'tumor')!.version_id).not.toBe('tumor-v1');
    expect(currentStage().id).toBe(anatomy.id);
    expect(toast.info).toHaveBeenCalledWith('The change was made in “Surgery”', { description: 'That is the step the tool was started in.' });
  });

  it('starts its step after the one it was started in when another one is chosen meanwhile, and says so', async () => {
    await open({ tumor });
    const anatomy = currentStage();
    const later = addStep('Later');
    showStep(anatomy.id);
    const work = hold(session().geometry, 'debulk');
    const running = debulk();
    await work.called;
    showStep(later.id);
    work.release();
    await running;
    expect(planData().stages.map((s) => s.name)).toEqual([anatomy.name, 'Tumor resection', 'Later']);
    expect(currentStage().id).toBe(later.id);
    expect(toast.info).toHaveBeenCalledWith('The change was made in “Tumor resection”', { description: 'It follows the step the tool was started in.' });
  });

  it('finds its structure when the ids of the server arrive while it computes', async () => {
    await open({ tumor: joined([icosphere(10, 8), icosphere(8, 8, [25, 0, 0])]) });
    await separateParts();
    const part = currentStage().objects.at(-1)!;
    const work = hold(session().geometry, 'debulk');
    const running = runOperation(resect, { meshId: part.mesh_id, method: 'debulk', rimMm: 2, corridor: null, around: [] }, 'Resecting');
    await work.called;
    await save();
    work.release();
    expect(await running).not.toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    const { objects, operations } = currentStage();
    expect(objects.map((o) => findMesh(o.mesh_id)!.name)).toEqual(['Tumor', PART, 'Resection cavity']);
    expect(JSON.stringify(operations.at(-1)!.params)).not.toContain('local-');
  });
});

describe('a result that is being stored', () => {
  const tumor = icosphere(20, 8);
  const flap = icosphere(6, 8, [60, 0, 0]);
  /** The structure is shown with another surface, as after an operation. */
  const changeSurface = async (meshId: string, mesh: MeshData): Promise<void> => {
    await commit('edit', { label: `Change ${meshId}`, changes: [{ meshId, mesh }] });
  };

  it('is refused when undo takes back the surface it was made from', async () => {
    await open({ tumor });
    const stage = addStep('Surgery');
    await changeSurface('tumor', icosphere(30, 8));
    const result = storing();
    const running = smoothMesh('taubin', 3, 0.5);
    await result.called;
    undo();
    result.release();
    await running;
    expect(shownIn(stage.id, 'tumor')!.version_id).toBe('tumor-v1');
    expect(toast.error).toHaveBeenCalledWith('Smoothing did not work', expect.objectContaining({ message: CHANGED }));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('leaves another structure that was moved and hidden meanwhile as it is', async () => {
    await open({ tumor, flap });
    const stage = addStep('Surgery');
    await changeSurface('tumor', icosphere(18, 8));
    const result = storing();
    const running = thickenMesh(1);
    await result.called;
    move('flap', [0, 40, 0]);
    changeObject('Hide', 'flap', { visible: false });
    result.release();
    await running;
    expect(toast.error).not.toHaveBeenCalled();
    expect(shownIn(stage.id, 'flap')).toMatchObject({ transform: translation([0, 40, 0]), visible: false });
    expect(history().slice(-3)).toEqual(['Move flap', 'Hide', 'Thicken Tumor']);
  });

  it('keeps an edit of another structure that was stored meanwhile', async () => {
    await open({ flap, tumor });
    const stage = addStep('Surgery');
    await changeSurface('flap', icosphere(7, 8, [60, 0, 0]));
    const result = storing();
    const running = thickenMesh(1);
    await result.called;
    // A stroke on the tumor, which is stored without waiting for the panel tool.
    await commitEdit('tumor', icosphere(21, 8), 'Push and pull Tumor', { type: 'sculpt', simulated: true });
    const edited = shownIn(stage.id, 'tumor')!.version_id;
    result.release();
    await running;
    expect(toast.error).not.toHaveBeenCalled();
    expect(shownIn(stage.id, 'tumor')!.version_id).toBe(edited);
    expect(inStep(stage.id).operations.map((o) => o.label)).toEqual(['Change flap', 'Push and pull Tumor', 'Thicken Flap']);
  });

  it('does not take back a move of the structure itself', async () => {
    await open({ tumor });
    const stage = addStep('Surgery');
    await changeSurface('tumor', icosphere(18, 8));
    const { start } = editable()!;
    const result = storing();
    const running = commitEdit('tumor', icosphere(17, 8), 'Smooth Tumor', { start });
    await result.called;
    move('tumor', [20, 0, 0]);
    result.release();
    await expect(running).rejects.toThrow(CHANGED);
    expect(shownIn(stage.id, 'tumor')).toMatchObject({ version_id: start.versionId, transform: translation([20, 0, 0]) });
  });

  it('does not bring back a correction of the reconstruction that was undone', async () => {
    await open({ tumor });
    const stage = currentStage();
    const { start } = editable()!;
    const first = await commitEdit('tumor', icosphere(19, 8), 'Sculpt Tumor', { start });
    const result = storing();
    // The second stroke went on from the first one.
    const running = commitEdit('tumor', icosphere(18, 8), 'Sculpt Tumor', { start: first });
    await result.called;
    undo();
    result.release();
    await expect(running).rejects.toThrow(CHANGED);
    expect(shownIn(stage.id, 'tumor')!.version_id).toBe('tumor-v1');
    expect(usePlan.getState().document.corrected).toEqual({});
  });

  it('does not write a stroke and the move under it again when the move was undone', async () => {
    await open({ tumor });
    const stage = currentStage();
    move('tumor', [20, 0, 0]);
    const { start } = editable()!;
    const result = storing();
    const running = commitEdit('tumor', translated(icosphere(19, 8), [20, 0, 0]), 'Sculpt Tumor', { start, placed: IDENTITY });
    await result.called;
    undo();
    result.release();
    await expect(running).rejects.toThrow(CHANGED);
    expect(shownIn(stage.id, 'tumor')).toMatchObject({ version_id: 'tumor-v1', transform: IDENTITY });
    expect(inStep(stage.id).operations).toHaveLength(0);
  });

  it('is refused as a correction when the reconstruction was replaced meanwhile', async () => {
    await open({ tumor });
    const result = storing();
    const running = commitCorrection('tumor', icosphere(19, 8), 'Smooth');
    await result.called;
    await commitCorrection('tumor', icosphere(15, 8), 'Repair');
    const repaired = usePlan.getState().document.corrected.tumor;
    result.release();
    await expect(running).rejects.toThrow(CHANGED);
    expect(usePlan.getState().document.corrected.tumor).toBe(repaired);
    expect(currentStage().objects[0].version_id).toBe(repaired);
  });

  it('is not wiped out by an older version that was asked for before it', async () => {
    await open({ tumor });
    const loading = hold(session().meshes, 'load');
    const running = restoreVersion({ id: 'tumor-v0', kind: 'original', number: 1 }, 'tumor');
    await loading.called;
    const { versionId } = await commitEdit('tumor', icosphere(19, 8), 'Sculpt Tumor', { start: editable()!.start });
    await session().meshes.put('tumor-v0', icosphere(21, 8));
    loading.release();
    await running;
    expect(toast.error).toHaveBeenCalledWith('Restoring the version did not work', expect.objectContaining({ message: CHANGED }));
    expect(currentStage().objects[0].version_id).toBe(versionId);

    await restoreVersion({ id: 'tumor-v0', kind: 'original', number: 1 }, 'tumor');
    expect(currentStage().objects[0].version_id).toBe('tumor-v0');
  });

  it('goes on from a correction that got its final id meanwhile', async () => {
    await open({ tumor });
    const { start } = editable()!;
    const first = await commitEdit('tumor', icosphere(19, 8), 'Sculpt Tumor', { start });
    const result = storing();
    const running = commitEdit('tumor', icosphere(18, 8), 'Sculpt Tumor', { start: first });
    await result.called;
    await save();
    expect(currentStage().objects[0].version_id).toMatch(/^version-/);
    result.release();
    const second = await running;
    expect(currentStage().objects[0].version_id).toBe(second.versionId);
    expect(usePlan.getState().document.corrected.tumor).toBe(second.versionId);
    expect(extent(surface(currentStage().id, 'tumor')).width).toBeCloseTo(36, 0);
  });

  it('folds a flap where it was moved to meanwhile, and not at all when the fold before it was undone', async () => {
    await open({ flap: sheet(12, 12, 6, 6) });
    const stage = currentStage();
    const pose: Omit<FlapPose, 'rest_version_id'> = { hinge: [[-6, -6, 0], [6, -6, 0]], normal: [0, 0, 1], direction: [0, 1, 0], angle_deg: 0, bend_radius_mm: 2 };
    changeObject('Cut', 'flap', { flap: { ...pose, rest_version_id: 'flap-v1' } });
    await refold('flap', { angle_deg: 60 });
    let result = storing();
    let running = refold('flap', { angle_deg: 90 });
    await result.called;
    move('flap', [0, 0, 30]);
    result.release();
    await running;
    const folded = shownIn(stage.id, 'flap')!;
    expect(folded).toMatchObject({ transform: translation([0, 0, 30]), flap: { angle_deg: 90 } });

    result = storing();
    running = refold('flap', { angle_deg: 120 });
    await result.called;
    undo();
    const before = planData();
    result.release();
    await expect(running).rejects.toThrow(CHANGED);
    expect(planData()).toBe(before);
    expect(shownIn(stage.id, 'flap')!.version_id).not.toBe(folded.version_id);
  });

  it('does not hide a stroke that is being drawn on another structure', async () => {
    await open({ tumor: icosphere(20, 12), flap });
    const stage = addStep('Surgery');
    setView({ selectedMesh: 'tumor', tool: 'sculpt' });
    setOptions('sculpt', { tool: 'draw', radiusMm: 4, strength: 1, selectedOnly: false });
    const pane = scenePane([0, 0, 300], [0, 0, 0]);
    const sculpt = toolById('sculpt')!;
    sculpt.down!(pane.at([0, 0, 20]));
    sculpt.move!(pane.at([1, 0, 20]), 0, 0);
    expect([...live.objects.keys()]).toEqual(['tumor']);
    await changeSurface('flap', icosphere(7, 8, [60, 0, 0]));
    sculpt.move!(pane.at([2, 0, 19.9]), 0, 0);
    expect([...live.objects.keys()]).toEqual(['tumor']);
    sculpt.up!(pane.at([2, 0, 19.9]));
    await vi.waitFor(() => expect(shownIn(stage.id, 'tumor')!.version_id).not.toBe('tumor-v1'));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('reports success when the ids of the server arrive meanwhile', async () => {
    await open({ tumor: joined([icosphere(10, 8), icosphere(8, 8, [25, 0, 0])]) });
    await separateParts();
    const stage = currentStage();
    const part = stage.objects.at(-1)!;
    setView({ selectedMesh: part.mesh_id });
    vi.mocked(toast.success).mockClear();
    const result = storing();
    const running = smoothMesh('taubin', 3, 0.5);
    await result.called;
    await save();
    result.release();
    await running;
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('Smooth finished', expect.anything());
    const now = inStep(stage.id).objects.at(-1)!;
    expect(now.mesh_id).not.toMatch(/^local-/);
    expect(now.version_id).toMatch(/^local-/);
    expect(now.version_id).not.toBe(part.version_id);
  });

  it('keeps both of two quick strokes when the ids of the server arrive while the first one is stored', async () => {
    await open({ tumor: joined([icosphere(10, 8), icosphere(10, 12, [40, 0, 0])]) });
    await separateParts();
    const stage = currentStage();
    const part = stage.objects.at(-1)!;
    const before = session().meshes.exact(part.version_id)!;
    setView({ selectedMesh: part.mesh_id, tool: 'sculpt' });
    setOptions('sculpt', { tool: 'draw', radiusMm: 4, strength: 1, selectedOnly: false });
    const sculpt = toolById('sculpt')!;
    const { middle: x } = extent(before);
    const pane = scenePane([x, 0, 300], [x, 0, 0]);
    const stroke = (from: Vec3, to: Vec3): void => {
      expect(sculpt.down!(pane.at(from))).toBeUndefined();
      sculpt.move!(pane.at(to), 0, 0);
      sculpt.up!(pane.at(to));
    };
    const result = storing();
    stroke([x - 2, 3, 9.3], [x, 3, 9.5]);
    await result.called;
    stroke([x, -4, 9.1], [x + 2, -4, 9]);
    await save();
    result.release();
    await vi.waitFor(() => expect(inStep(stage.id).operations.filter((o) => o.type === 'sculpt')).toHaveLength(2));
    expect(toast.error).not.toHaveBeenCalled();
    const after = surface(stage.id, inStep(stage.id).objects.at(-1)!.mesh_id);
    const moved = Array.from({ length: before.positions.length / 3 }, (_, v) => v).filter((v) => Math.abs(after.positions[v * 3 + 2] - before.positions[v * 3 + 2]) > 1e-3).map((v) => before.positions[v * 3 + 1]);
    expect(Math.max(...moved)).toBeGreaterThan(3);
    expect(Math.min(...moved)).toBeLessThan(-4);
  });
});

describe('a cut that was previewed', () => {
  const tumor = icosphere(20, 8);
  const halves = { a: icosphere(14, 8, [-5, 0, 0]), b: icosphere(6, 8, [15, 0, 0]) };
  /** The tumor is moved in the surgical step, and the cut is previewed there. */
  const preview = async (result: 'remove' | 'separate') => {
    await open({ tumor });
    const anatomy = currentStage();
    const surgery = addStep('Surgery');
    move('tumor', [30, 0, 0]);
    setOptions('cut', { method: 'freehand', result });
    await previewCut('tumor', halves, editable()!.start);
    expect(useCut.getState().pending).not.toBeNull();
    return { anatomy, surgery };
  };

  it('is applied in the step it was previewed in, also when another one is shown by then', async () => {
    const { anatomy, surgery } = await preview('remove');
    showStep(anatomy.id);
    await applyCut();
    expect(shownIn(anatomy.id, 'tumor')).toMatchObject({ version_id: 'tumor-v1', transform: IDENTITY });
    expect(usePlan.getState().document.corrected).toEqual({});
    expect(shownIn(surgery.id, 'tumor')!.transform).toEqual(IDENTITY);
    expect(extent(surface(surgery.id, 'tumor')).middle).toBeCloseTo(25, 1);
    expect(toast.info).toHaveBeenCalledWith('The change was made in “Surgery”', { description: 'That is the step the tool was started in.' });
    expect(useCut.getState().pending).toBeNull();
  });

  it('keeps both parts in the step it was previewed in', async () => {
    const { anatomy, surgery } = await preview('separate');
    showStep(anatomy.id);
    await applyCut();
    expect(inStep(anatomy.id).objects).toHaveLength(1);
    const { objects } = inStep(surgery.id);
    expect(objects.map((o) => findMesh(o.mesh_id)!.name)).toEqual(['Tumor', 'Tumor (part)']);
    expect(extent(surface(surgery.id, objects[1].mesh_id)).middle).toBeCloseTo(45, 1);
    expect(toast.info).toHaveBeenCalledWith('The change was made in “Surgery”', expect.anything());
  });

  it.each(['remove', 'separate'] as const)('is refused when the structure has moved since (%s)', async (result) => {
    const { surgery } = await preview(result);
    undo();
    const before = planData();
    await applyCut();
    expect(planData()).toBe(before);
    expect(shownIn(surgery.id, 'tumor')).toMatchObject({ version_id: 'tumor-v1', transform: IDENTITY });
    expect(usePlan.getState().document.corrected).toEqual({});
    expect(toast.error).toHaveBeenCalledWith('Cutting did not work', expect.objectContaining({ message: CHANGED }));
    // A preview of something that is gone does not stay on the screen.
    expect(useCut.getState().pending).toBeNull();
    expect(live.objects.size + live.solids.size + live.glass.size).toBe(0);
  });

  it('is still that of its structure when the ids of the server arrived since', async () => {
    await open({ tumor: joined([icosphere(10, 8), icosphere(8, 8, [25, 0, 0])]) });
    await separateParts();
    const part = currentStage().objects.at(-1)!;
    setView({ selectedMesh: part.mesh_id });
    setOptions('cut', { method: 'freehand', result: 'remove' });
    await previewCut(part.mesh_id, { a: icosphere(6, 8, [25, 0, 0]), b: icosphere(3, 8, [30, 0, 0]) }, editable()!.start);
    await save();
    await applyCut();
    expect(toast.error).not.toHaveBeenCalled();
    const now = currentStage().objects.at(-1)!;
    expect(now.mesh_id).not.toMatch(/^local-/);
    expect(extent(surface(currentStage().id, now.mesh_id)).width).toBeCloseTo(12, 0);
  });
});

describe('a mask from a surface', () => {
  /** It is asked for with the tumor selected in the first step. In the second one the tumor lies 25 mm away. The plan has to be saved first. */
  const press = async () => {
    await open({ tumor: icosphere(10, 8), skull: icosphere(30, 8) });
    useCase.setState({ series: [{ id: 'series', sequence: 'T1', description: 'T1', spacing: [1, 1, 1] } as unknown as Series] });
    const anatomy = currentStage();
    const surgery = addStep('Surgery');
    move('tumor', [25, 0, 0]);
    showStep(anatomy.id);
    setView({ seriesId: 'series', selectedMesh: 'tumor' });
    const voxelize = vi.spyOn(api.meshes, 'voxelize').mockResolvedValue({ id: 'mask', name: 'Tumor (from surface)' } as Segmentation);
    const request = upload('save');
    const running = surfaceToMask();
    await request.arrived;
    const finish = async (): Promise<void> => {
      request.release();
      await running;
    };
    return { anatomy, surgery, voxelize, finish };
  };
  const asked = ['tumor', { series_id: 'series', version_id: 'tumor-v1', name: 'Tumor (from surface)' }] as const;

  it('is made from the structure it was asked for, whatever is selected while the plan is being saved', async () => {
    const { voxelize, finish } = await press();
    setView({ selectedMesh: 'skull' });
    await finish();
    expect(voxelize.mock.calls).toEqual([asked]);
    expect(toast.success).toHaveBeenCalledWith('Mask created', expect.anything());
  });

  it('lies where the step it was asked for in shows the structure, whichever is shown by then', async () => {
    const { surgery, voxelize, finish } = await press();
    showStep(surgery.id);
    await finish();
    // No copy of the surface at another place was made for it.
    expect(api.meshes.addVersion).not.toHaveBeenCalled();
    expect(voxelize.mock.calls).toEqual([asked]);
  });

  it('is refused when the structure was moved while the plan was being saved', async () => {
    const { anatomy, voxelize, finish } = await press();
    move('tumor', [0, 5, 0], anatomy.id);
    await finish();
    expect(toast.error).toHaveBeenCalledWith('Creating the mask did not work', expect.objectContaining({ message: CHANGED }));
    expect(voxelize).not.toHaveBeenCalled();
  });
});

describe('updating the following steps', () => {
  it('keeps the structures of the plan when the ids of the server arrive while it computes', async () => {
    const work = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let wait = false;
    const divide = defineOperation<{ id: string }>({
      type: 'test-divide', replayable: true,
      async run(context, { id }) {
        const mesh = await context.mesh(id);
        if (wait) {
          started.resolve();
          await work.promise;
        }
        return { label: 'Divide', changes: [{ meshId: id, mesh: { ...mesh } }], created: [{ name: 'Piece', structure: 'tumor', group: '', color: '#ffffff', opacity: 1, parentMeshId: id, label: 'Piece', mesh: icosphere(2, 6) }] };
      },
    });
    await open({ tumor: icosphere(12, 8) });
    const anatomy = currentStage();
    const surgery = addStep('Surgery');
    await runOperation(divide, { id: 'tumor' }, 'Dividing');
    const local = inStep(surgery.id).objects[1].mesh_id;
    move(local, [5, 0, 0], surgery.id);
    // The anatomy changes, so the step after it is computed again.
    move('tumor', [1, 0, 0], anatomy.id);
    wait = true;
    const running = updateFollowing(anatomy.id);
    await started.promise;
    await save();
    work.resolve();
    expect(await running).toMatchObject({ updated: ['Surgery'], changed: [] });
    const { objects } = inStep(surgery.id);
    expect(objects.map((o) => findMesh(o.mesh_id)?.name)).toEqual(['Tumor', 'Piece']);
    expect(objects[1].mesh_id).not.toBe(local);
    expect(objects[1].transform).toEqual(translation([5, 0, 0]));
  });
});

it('a change by hand reaches a structure that got its final id since the hand took hold of it', async () => {
  await open({ 'local-part': icosphere(5, 8) }, [structure('local-part', { origin: 'simulation' })]);
  useCase.setState({ meshes: [structure('part-1', { origin: 'simulation' })] });
  applyIds(new Map([['local-part', 'part-1']]));
  setByHand('Move', { mesh_id: 'local-part', transform: translation([3, 0, 0]) });
  expect(currentStage().objects[0]).toMatchObject({ mesh_id: 'part-1', transform: translation([3, 0, 0]) });
});
