import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Case, FlapPose, Mesh, StageObject } from '@/lib/api/types';
import { box, icosphere } from '@/lib/geometry/testing/shapes';
import { OWNER_DELETES } from '@/lib/labels';
import { translation } from '@/lib/vec';
import { clearLive, live } from '../engine/live';
import { session } from '../session';
import { resetTransform } from '../tools/edit';
import { OWNER_ONLY, useCase, whyNotDelete } from './case';
import { correctable, editable, setSelection } from './edit';
import { addStep, openBench, place, showStep, shownIn, structure } from './edit.fixtures';
import { previewFold } from './flaps';
import { combineMeshes, extrudeRegion, mergeMeshes, repairMesh, resetToReconstruction, restoreVersion, separateRegion, smoothMesh } from './mesh-tools';
import { deleteFromCase, regroupMesh, removeObject, renameMesh, takeCurrentSurface } from './objects';
import { commit, commitCorrection, refold } from './operations';
import { changeStage, currentStage, planData, usePlan } from './plan';
import { whyNotChange, whyNotCorrect, whyNotEverywhere } from './protected';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

const tumor = icosphere(10, 8);
const smaller = icosphere(8, 8);
const HERE = { description: 'Unlock it in the list on the left to change it.' };
const LOCKED = '“Tumor” is locked. Unlock it in the list on the left to change it.';
const change = (meshId: string, more: Partial<StageObject>, stageId = currentStage().id): void =>
  changeStage('Change', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === meshId ? { ...o, ...more } : o)) }), { stageId });
const lock = (meshId: string, locked = true, stageId?: string): void => change(meshId, { locked }, stageId);
const told = () => vi.mocked(toast.info).mock.calls;

beforeEach(() => {
  vi.restoreAllMocks();
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
  setSelection(null, null);
});

describe('a structure that is locked in a step', () => {
  it('is not changed there by any operation, until it is unlocked', async () => {
    await openBench({ tumor, brain: icosphere(30, 8) });
    addStep('Resection');
    lock('tumor');
    const before = usePlan.getState().document;
    const stored = vi.spyOn(session().meshes, 'put');
    // Also where something else would change with it, and where it would only leave the step
    await expect(commit('drill', { label: 'Drill', changes: [{ meshId: 'brain', mesh: icosphere(29, 8) }, { meshId: 'tumor', mesh: smaller }] })).rejects.toThrow(LOCKED);
    await expect(commit('remove', { label: 'Remove', removed: ['tumor'] })).rejects.toThrow(LOCKED);
    expect(usePlan.getState().document).toBe(before);
    expect(stored).not.toHaveBeenCalled();

    lock('tumor', false);
    await commit('drill', { label: 'Drill', changes: [{ meshId: 'tumor', mesh: smaller }] });
    expect(currentStage().operations.map((o) => o.label)).toEqual(['Drill']);
  });

  it('is not changed either when it was locked while the result was being stored', async () => {
    const { meshes } = await openBench({ tumor });
    const stage = addStep('Resection');
    const put = meshes.put.bind(meshes);
    vi.spyOn(meshes, 'put').mockImplementation(async (...given) => {
      await put(...given);
      lock('tumor');
      addStep('Shown by now');
    });
    await expect(commit('drill', { label: 'Drill', changes: [{ meshId: 'tumor', mesh: smaller }] })).rejects.toThrow('“Tumor” is locked in the step “Resection”. Unlock it there to change it.');
    expect(planData().stages.map((s) => [s.operations.length, s.objects[0].version_id])).toEqual([[0, 'tumor-v1'], [0, 'tumor-v1'], [0, 'tumor-v1']]);
    expect(shownIn(stage.id, 'tumor')!.locked).toBe(true);
  });

  it('is not merged with another one, whichever of the two is locked', async () => {
    await openBench({ tumor, nodule: icosphere(4, 8, [30, 0, 0]) });
    addStep('Resection');
    for (const id of ['tumor', 'nodule']) {
      lock(id);
      const before = usePlan.getState().document;
      await mergeMeshes('nodule');
      expect(usePlan.getState().document).toBe(before);
      expect(told().at(-1)).toEqual([`“${id === 'tumor' ? 'Tumor' : 'Nodule'}” is locked`, HERE]);
      lock(id, false);
    }
    await mergeMeshes('nodule');
    expect(currentStage().objects.map((o) => o.mesh_id)).toEqual(['tumor']);
  });

  it('keeps its position, its version and its place in the step', async () => {
    await openBench({ tumor });
    const { id } = addStep('Resection');
    await session().meshes.put('tumor-cut', smaller);
    place(id, 'tumor', { transform: translation([5, 0, 0]) });
    lock('tumor');
    const before = usePlan.getState().document;
    resetTransform('tumor');
    resetToReconstruction('tumor');
    await restoreVersion({ id: 'tumor-cut', kind: 'simulated', number: 2 }, 'tumor');
    await restoreVersion({ id: 'tumor-v0', kind: 'edited', number: 1 }, 'tumor');
    await removeObject('tumor');
    expect(usePlan.getState().document).toBe(before);
    expect(told()).toEqual(Array.from({ length: 5 }, () => ['“Tumor” is locked', HERE]));

    lock('tumor', false);
    resetTransform('tumor');
    expect(shownIn(id, 'tumor')!.transform).toEqual(translation([0, 0, 0]));
    await removeObject('tumor');
    expect(currentStage().objects).toEqual([]);
  });

  it('stays folded as it is', async () => {
    await openBench({ flap: box([20, 20, 2], 4) });
    const { id } = addStep('Flap');
    const flap: FlapPose = { rest_version_id: 'flap-v1', hinge: [[-10, -10, 0], [10, -10, 0]], normal: [0, 0, 1], direction: [0, 1, 0], angle_deg: 30, bend_radius_mm: 5 };
    change('flap', { flap, locked: true });
    const before = usePlan.getState().document;
    await expect(refold('flap', { angle_deg: 90 }, id)).rejects.toThrow('“Flap” is locked. Unlock it in the list on the left to change it.');
    expect(usePlan.getState().document).toBe(before);
    // Nor does the picture turn it.
    previewFold('flap', { angle_deg: 90 });
    expect(live.objects.has('flap')).toBe(false);
    lock('flap', false);
    previewFold('flap', { angle_deg: 90 });
    expect(live.objects.has('flap')).toBe(true);
    clearLive();
  });
});

describe('a correction, which every step that shows the reconstruction gets', () => {
  /** The first step is shown; the second one has the tumor locked. */
  async function open(): Promise<Mesh> {
    await openBench({ tumor });
    const [first] = planData().stages;
    lock('tumor', true, addStep('Approach').id);
    showStep(first.id);
    return useCase.getState().meshes[0];
  }
  const WHY = 'This structure is locked in the step “Approach”. Unlock it there to change it.';

  it('is refused where one of these steps has the structure locked, and the step is named', async () => {
    const mesh = await open();
    expect([whyNotChange(mesh), whyNotCorrect(mesh), whyNotEverywhere(mesh)]).toEqual([null, WHY, WHY]);
    const before = usePlan.getState().document;
    const smooth = vi.spyOn(session().geometry, 'smooth');
    await smoothMesh('taubin', 5, 0.5);
    await restoreVersion({ id: 'tumor-v0', kind: 'edited', number: 1 }, 'tumor');
    expect(told()).toEqual([['“Tumor” cannot be corrected', { description: WHY }], ['“Tumor” cannot be corrected', { description: WHY }]]);
    await expect(commitCorrection('tumor', smaller, 'Smooth')).rejects.toThrow(WHY);
    expect(smooth).not.toHaveBeenCalled();
    expect(usePlan.getState().document).toBe(before);

    lock('tumor', false, planData().stages[1].id);
    expect(whyNotCorrect(mesh)).toBeNull();
    await smoothMesh('taubin', 5, 0.5);
    const { corrected } = usePlan.getState().document;
    expect(planData().stages.map((s) => s.objects[0].version_id)).toEqual([corrected.tumor, corrected.tumor]);
  });

  it('is refused also when the lock came while it was being stored', async () => {
    await open();
    const [, second] = planData().stages;
    lock('tumor', false, second.id);
    const { meshes } = session();
    const put = meshes.put.bind(meshes);
    vi.spyOn(meshes, 'put').mockImplementation(async (...given) => {
      await put(...given);
      lock('tumor', true, second.id);
    });
    await expect(commitCorrection('tumor', smaller, 'Smooth')).rejects.toThrow(WHY);
    expect(usePlan.getState().document.corrected).toEqual({});
    expect(planData().stages.map((s) => s.objects[0].version_id)).toEqual(['tumor-v1', 'tumor-v1']);
  });

  it('is made where the step with the lock shows a shape of its own, which stays', async () => {
    const mesh = await open();
    const [, second] = planData().stages;
    await session().meshes.put('tumor-cut', smaller);
    place(second.id, 'tumor', { version_id: 'tumor-cut' });
    expect([whyNotCorrect(mesh), whyNotEverywhere(mesh)]).toEqual([null, WHY]);
    await smoothMesh('taubin', 5, 0.5);
    expect(planData().stages.map((s) => s.objects[0].version_id)).toEqual([usePlan.getState().document.corrected.tumor, 'tumor-cut']);
  });

  it('is kept when that step is on the screen by the time it is stored', async () => {
    await open();
    const [first, second] = planData().stages;
    await session().meshes.put('tumor-cut', smaller);
    place(second.id, 'tumor', { version_id: 'tumor-cut' });
    const { meshes } = session();
    const put = meshes.put.bind(meshes);
    vi.spyOn(meshes, 'put').mockImplementation(async (...given) => {
      showStep(second.id);
      await put(...given);
    });
    await smoothMesh('taubin', 5, 0.5);
    expect(toast.error).not.toHaveBeenCalled();
    const { corrected } = usePlan.getState().document;
    expect(corrected.tumor).toMatch(/^local-/);
    expect(planData().stages.map((s) => s.objects[0].version_id)).toEqual([corrected.tumor, 'tumor-cut']);
    // The step that shows the reconstruction still has a say, whatever is on the screen.
    showStep(first.id);
    vi.mocked(meshes.put).mockImplementation(async (...given) => {
      await put(...given);
      lock('tumor', true, first.id);
      showStep(second.id);
    });
    await expect(commitCorrection('tumor', tumor, 'Smooth')).rejects.toThrow(`This structure is locked in the step “${first.name}”. Unlock it there to change it.`);
    expect(usePlan.getState().document.corrected).toEqual(corrected);
  });

  it('is not asked for by what one step does for itself', async () => {
    await open();
    setSelection(currentStage().objects[0], { mode: 'face', elements: Uint32Array.of(0, 1, 2) });
    expect([editable()?.object.mesh_id, correctable(true)]).toEqual(['tumor', null]);
    expect(told()).toEqual([]);
    await separateRegion();
    // The step that has it locked keeps it, and so does the first one: the two parts are in a step of their own.
    expect(told()).toEqual([[expect.stringMatching(/^New step “/), expect.anything()]]);
    expect(planData().stages.map((s) => s.objects.length)).toEqual([1, 2, 1]);
  });

  it('does not put the current surface of the case where a step has the older one locked', async () => {
    await open();
    await session().meshes.put('tumor-v2', smaller);
    useCase.setState((s) => ({ meshes: s.meshes.map((m) => ({ ...m, current_version: { ...m.current_version, id: 'tumor-v2' } })) }));
    const before = usePlan.getState().document;
    await takeCurrentSurface('tumor');
    expect(usePlan.getState().document).toBe(before);
    expect(told()).toEqual([['“Tumor” stays as it is', { description: WHY }]]);
    lock('tumor', false, planData().stages[1].id);
    await takeCurrentSurface('tumor');
    expect(planData().stages.map((s) => s.objects[0].version_id)).toEqual(['tumor-v2', 'tumor-v2']);
  });
});

describe('a surface that only the owner of the case may change', () => {
  async function open(permission: Case['permission']): Promise<Mesh> {
    await openBench({ tumor, nodule: icosphere(4, 8, [9, 0, 0]) }, [structure('tumor', { owner_only: true }), structure('nodule')]);
    useCase.setState({ case: { id: 'case', permission } as Case });
    return useCase.getState().meshes[0];
  }
  const REFUSED = ['“Tumor” cannot be corrected', { description: OWNER_ONLY }];

  it('is not corrected by anybody else, with no tool', async () => {
    const mesh = await open('edit');
    expect([whyNotChange(mesh), whyNotEverywhere(mesh), whyNotCorrect(mesh)]).toEqual([null, null, OWNER_ONLY]);
    const before = usePlan.getState().document;
    setSelection(currentStage().objects[0], { mode: 'face', elements: Uint32Array.of(0, 1, 2) });
    const ways = [() => smoothMesh('taubin', 5, 0.5), () => repairMesh({ holesMm: 0, fragmentsMm3: 0 }), () => extrudeRegion(2), () => combineMeshes('nodule', 'subtract'), () => restoreVersion({ id: 'tumor-v0', kind: 'edited', number: 1 }, 'tumor')];
    for (const way of ways) await way();
    expect(told()).toEqual(ways.map(() => REFUSED));
    await expect(commitCorrection('tumor', smaller, 'Smooth')).rejects.toThrow(OWNER_ONLY);
    expect(usePlan.getState().document).toBe(before);
  });

  it('can be changed by everybody in a step of a plan', async () => {
    await open('edit');
    addStep('Resection');
    await commit('drill', { label: 'Drill', changes: [{ meshId: 'tumor', mesh: smaller }] });
    // A tool goes on with what the step has made of it.
    expect(correctable()).not.toBeNull();
    await smoothMesh('taubin', 5, 0.5);
    expect(currentStage().operations).toHaveLength(2);
    expect(usePlan.getState().document.corrected).toEqual({});
    expect(told()).toEqual([]);
  });

  it('is corrected by the owner', async () => {
    const mesh = await open('owner');
    expect(whyNotCorrect(mesh)).toBeNull();
    await smoothMesh('taubin', 5, 0.5);
    expect([...told(), ...vi.mocked(toast.error).mock.calls]).toEqual([]);
    expect(usePlan.getState().document.corrected).toHaveProperty('tumor');
  });

  it('keeps its name and its group, and stays in the case', async () => {
    const mesh = await open('edit');
    await renameMesh(mesh, 'Other');
    await regroupMesh(mesh, 'Other');
    await deleteFromCase(mesh);
    expect(told().map(([title, more]) => [title, more?.description])).toEqual([['The name was not saved', OWNER_ONLY], ['The group was not saved', OWNER_ONLY], ['“Tumor” cannot be deleted', OWNER_ONLY]]);
    expect(useCase.getState().meshes[0]).toBe(mesh);
  });

  it('is deleted by nobody else either when it was built from the images, also without that mark', async () => {
    await open('edit');
    const [built, plate] = [structure('tumor', { origin: 'imaging' }), structure('nodule', { origin: 'imported' })];
    const refused = () => [built, plate].map(whyNotDelete);
    expect(refused()).toEqual([OWNER_DELETES, null]);
    await deleteFromCase(built);
    expect(told()).toEqual([['“Tumor” cannot be deleted', { description: OWNER_DELETES }]]);
    useCase.setState({ case: { id: 'case', permission: 'owner' } as Case });
    expect(refused()).toEqual([null, null]);
  });
});
