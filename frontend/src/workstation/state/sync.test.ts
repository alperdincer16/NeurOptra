import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api/client';
import { stageObject } from './anatomy';
import { findMesh, useCase } from './case';
import { removeObject } from './objects';
import { baseVersion, canCorrect, commit, commitCorrection, pending, useBusy } from './operations';
import { addMesh, addVersion, changeData, changeStage, currentStage, isSimulated, localVersions, redo, undo, usePlan } from './plan';
import { adoptMeshes, initialPlanData, insertStage, referencedIds, removeStage } from './plan-data';
import { closeWindow, craniotomy, names, networkDown, note, open, otherPlan, planId, shown, startWorking, status, storedData } from './saving.fixtures';
import { asked, server, shape, they } from './stand-in.fixtures';
import { chooseCorrection, leavePlan, reloadPlan, save, saveAsBranch } from './sync';
import { useUi } from './ui';
import { switchPlan } from './workspace';

vi.mock('@/lib/api/client', async (original) => (await import('./stand-in.fixtures')).withStandIn(await original<typeof import('@/lib/api/client')>()));
vi.mock('../session', async (original) => (await import('./stand-in.fixtures')).withStandInSession(await original<typeof import('../session')>()));
vi.mock('@/components/ui', async (original) => (await import('./stand-in.fixtures')).withStandInUser(await original<typeof import('@/components/ui')>()));

/** A plan with a craniotomy that somebody else stored again, and a change made here that was refused for it. */
async function conflict(): Promise<string> {
  const planId = await open(server.anatomy('skull', 'Skull'));
  await craniotomy();
  await save();
  expect(status()).toBe('saved');
  they.save(planId);
  note('Mine');
  await save();
  expect(status()).toBe('conflict');
  return planId;
}

beforeEach(startWorking);
afterEach(closeWindow);

describe('saving', () => {
  it('goes on where an interrupted save stopped', async () => {
    const planId = await open(server.anatomy('skull', 'Skull'));
    await craniotomy();
    // The connection drops after the opening and the flap are stored, before the turned flap is.
    let uploads = 0;
    server.state.before = (request) => (request.startsWith('POST /meshes') && ++uploads === 3 ? networkDown() : undefined);
    await save();
    expect(usePlan.getState()).toMatchObject({ status: 'failed', saveError: 'The server cannot be reached. Check the connection.' });
    // The flap that is stored is still the flap of the step.
    expect(shown()).toEqual(['Skull', 'Bone flap']);

    server.state.before = null;
    await save();
    expect(usePlan.getState()).toMatchObject({ status: 'saved', saveError: null });
    const stored = storedData(planId);
    expect(JSON.stringify(stored)).not.toContain('local-');
    expect(names(stored, server.list(planId))).toEqual([['Skull', 'Bone flap']]);
    // Nothing was stored twice, and the flap is one object.
    expect([...server.meshes.values()].filter((m) => m.name === 'Bone flap')).toHaveLength(1);
    expect([...server.versions.values()].map((v) => v.shape).sort()).toEqual(['flap', 'opening', 'skull', 'turned']);
    const flap = stored.stages[0].objects[1];
    expect([server.versions.get(flap.version_id)!.shape, server.versions.get(flap.flap!.rest_version_id)!.shape]).toEqual(['turned', 'flap']);
  });

  it.each<[string, string | null, Record<string, string | null>]>([
    ['only as it was later', null, { A: 'Tumor', B: 'A', C: 'B', D: 'A' }],
    ['not at all any more', 'A', { B: 'Tumor', C: 'B', D: 'Tumor' }],
    ['not at all any more, but the one behind it', 'B', { A: 'Tumor', C: 'A', D: 'A' }],
  ])('stores the pieces of a piece that the plan needs %s', async (_what, removed, expected) => {
    const PART = { structure: 'tumor', group: 'Tumor', color: '#ffffff', opacity: 1, label: 'Separated' };
    await open(server.anatomy('tumor', 'Tumor'));
    const idOf = (name: string) => currentStage().objects.find((o) => findMesh(o.mesh_id)?.name === name)!.mesh_id;
    const separate = (from: string, rest: string, name: string) => commit('separate', { label: 'Separate', changes: [{ meshId: from, mesh: shape(rest) }], created: [{ ...PART, name, parentMeshId: from, partOf: from, mesh: shape(name) }] });
    server.state.before = () => networkDown();
    await separate('tumor', 'half', 'A');
    await separate(idOf('A'), 'rest', 'B');
    await separate(idOf('B'), 'rest of B', 'C');
    await separate(idOf('A'), 'rest of the rest', 'D');
    if (removed) await removeObject(idOf(removed));
    const made = currentStage().id;
    await save();
    expect(status()).toBe('failed');
    // The step that follows shows all of them, but not what was there in between.
    changeData('Add step', (data) => insertStage(data, made, 'Next', 'custom'));
    changeData('Delete step', (data) => removeStage(data, made));
    server.state.before = null;
    await save();
    expect(status()).toBe('saved');
    const wholes = Object.fromEntries([...server.meshes.values()].map(({ name, parent_mesh_id: from }) => [name, from && server.meshes.get(from)!.name]));
    expect(wholes).toEqual({ Tumor: null, ...expected });
  });

  it('takes a stored correction back in the case when it is undone', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await commitCorrection('tumor', shape('smoothed'), 'Smooth');
    await save();
    const corrected = server.meshes.get('tumor')!.current;
    expect(server.versions.get(corrected)).toMatchObject({ kind: 'edited', shape: 'smoothed' });
    expect(currentStage().objects[0].version_id).toBe(corrected);

    undo();
    // The version of before counts as the reconstruction at once, not only when the case has been told.
    expect(baseVersion('tumor')).toBe('tumor-v1');
    expect(canCorrect(currentStage().objects[0])).toBe(true);
    await save();
    expect(status()).toBe('saved');
    expect(currentStage().objects[0].version_id).toBe('tumor-v1');
    // The case has the reconstruction of before again, and so has everything that asks for it.
    expect(server.meshes.get('tumor')!.current).toBe('tumor-v1');
    expect(findMesh('tumor')!.current_version.id).toBe('tumor-v1');
    expect(baseVersion('tumor')).toBe('tumor-v1');

    redo();
    await save();
    expect(server.meshes.get('tumor')!.current).toBe(corrected);
    expect(findMesh('tumor')!.current_version.id).toBe(corrected);
    expect(currentStage().objects[0].version_id).toBe(corrected);
  });

  it('stores a correction that is made right after an undo as a correction of the version of before', async () => {
    const planId = await open(server.anatomy('tumor', 'Tumor'));
    await commitCorrection('tumor', shape('smoothed'), 'Smooth');
    await save();
    const undone = server.meshes.get('tumor')!.current;
    // Undo, and try again with another setting before the plan was saved in between.
    undo();
    await commitCorrection('tumor', shape('smoothed less'), 'Smooth');
    await save();
    expect(status()).toBe('saved');
    const current = server.versions.get(server.meshes.get('tumor')!.current)!;
    expect(current).toMatchObject({ kind: 'edited', shape: 'smoothed less', parent_version_id: 'tumor-v1' });
    expect(current.id).not.toBe(undone);
    expect(storedData(planId).stages[0].objects[0].version_id).toBe(current.id);
    expect(findMesh('tumor')!.current_version.id).toBe(current.id);
    // Undo leads back to the reconstruction, not to the correction that was undone before.
    undo();
    expect(baseVersion('tumor')).toBe('tumor-v1');
    await save();
    expect(server.meshes.get('tumor')!.current).toBe('tumor-v1');
  });

  it('keeps an undo that came while the correction was being stored', async () => {
    const planId = await open(server.anatomy('tumor', 'Tumor'));
    await commitCorrection('tumor', shape('smoothed'), 'Smooth');
    const upload = server.hold('POST /meshes/tumor/versions');
    const saving = save();
    await upload.arrived;
    undo();
    upload.release();
    await saving;
    // The plan stays as the user left it, and the next round tells the case.
    expect(currentStage().objects[0].version_id).toBe('tumor-v1');
    expect(baseVersion('tumor')).toBe('tumor-v1');
    await save();
    expect(status()).toBe('saved');
    expect(currentStage().objects[0].version_id).toBe('tumor-v1');
    expect(server.meshes.get('tumor')!.current).toBe('tumor-v1');
    expect(storedData(planId).stages[0].objects[0].version_id).toBe('tumor-v1');
  });

  it('follows a reconstruction that changed in the case, also after a correction of its own was undone', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await commitCorrection('tumor', shape('smoothed'), 'Smooth');
    await save();
    undo();
    await save();
    // The surface is built again from its mask, as a job does: that is a change of the case.
    const rebuilt = await api.meshes.addVersion('tumor', { kind: 'edited', label: 'Rebuilt', plan_id: null, parent_version_id: 'tumor-v1' }, shape('rebuilt') as never);
    useCase.setState({ meshes: [server.mesh('tumor')] });
    expect(currentStage().objects[0].version_id).toBe(rebuilt.id);
    await save();
    expect(server.meshes.get('tumor')!.current).toBe(rebuilt.id);
  });

  it('follows a surface that was built again after a correction made here, instead of putting the correction back', async () => {
    const planId = await open(server.anatomy('tumor', 'Tumor'));
    await commitCorrection('tumor', shape('smoothed'), 'Smooth');
    await save();
    const rebuilt = await api.meshes.addVersion('tumor', { kind: 'edited', label: 'Rebuilt', plan_id: null, parent_version_id: 'tumor-v1' }, shape('rebuilt') as never);
    useCase.setState({ meshes: [server.mesh('tumor')] });
    expect(currentStage().objects[0].version_id).toBe(rebuilt.id);
    expect(baseVersion('tumor')).toBe(rebuilt.id);
    await save();
    expect(status()).toBe('saved');
    expect(server.meshes.get('tumor')!.current).toBe(rebuilt.id);
    expect(storedData(planId).stages[0].objects[0].version_id).toBe(rebuilt.id);
  });

  it('follows a surface that was built again while the case still has a correction that was undone here', async () => {
    const planId = await open(server.anatomy('tumor', 'Tumor'));
    await commitCorrection('tumor', shape('smoothed'), 'Smooth');
    await save();
    undo();
    // Before the undo is saved, somebody builds the surface again.
    const rebuilt = await api.meshes.addVersion('tumor', { kind: 'edited', label: 'Rebuilt', plan_id: null, parent_version_id: 'tumor-v1' }, shape('rebuilt') as never);
    useCase.setState({ meshes: [server.mesh('tumor')] });
    expect(currentStage().objects[0].version_id).toBe(rebuilt.id);
    expect(baseVersion('tumor')).toBe(rebuilt.id);
    await save();
    expect(status()).toBe('saved');
    expect(server.meshes.get('tumor')!.current).toBe(rebuilt.id);
    expect(storedData(planId).stages[0].objects[0].version_id).toBe(rebuilt.id);
  });

  it('does not call a structure simulated right after a correction was undone', async () => {
    // The case has a correction from an earlier session, so the reconstruction is not the original.
    server.anatomy('tumor', 'Tumor');
    const earlier = await api.meshes.addVersion('tumor', { kind: 'edited', label: 'Smooth', plan_id: null, parent_version_id: 'tumor-v1' }, shape('smoothed') as never);
    await open(server.mesh('tumor'));
    await commitCorrection('tumor', shape('smoothed twice'), 'Smooth');
    await save();
    undo();
    const [object] = currentStage().objects;
    expect(object.version_id).toBe(earlier.id);
    expect(isSimulated(object)).toBe(false);
    expect(canCorrect(object)).toBe(true);
    await save();
    expect(server.meshes.get('tumor')!.current).toBe(earlier.id);
    expect(isSimulated(currentStage().objects[0])).toBe(false);
  });

  it('does not let an answer that the server gave before a correction was stored turn the structure back', async () => {
    const planId = await open(server.anatomy('tumor', 'Tumor'));
    await commitCorrection('tumor', shape('smoothed'), 'Smooth');
    // A job ends and the case is read again. The answer is on its way while the correction is stored.
    const answer = [server.mesh('tumor')];
    await save();
    const corrected = server.meshes.get('tumor')!.current;
    useCase.setState({ meshes: answer });
    expect(findMesh('tumor')!.current_version.id).toBe(corrected);
    expect(currentStage().objects[0].version_id).toBe(corrected);
    expect(baseVersion('tumor')).toBe(corrected);
    // Nothing of it is a change of the plan.
    expect(status()).toBe('saved');
    expect(storedData(planId).stages[0].objects[0].version_id).toBe(corrected);
    // Undo still takes the correction back in the case.
    undo();
    await save();
    expect(server.meshes.get('tumor')!.current).toBe('tumor-v1');
  });

  it('does not let an answer that the server gave before a correction was taken back put it into the plan again', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await commitCorrection('tumor', shape('smoothed'), 'Smooth');
    await save();
    const answer = [server.mesh('tumor')];
    undo();
    await save();
    expect(server.meshes.get('tumor')!.current).toBe('tumor-v1');
    useCase.setState({ meshes: answer });
    expect(findMesh('tumor')!.current_version.id).toBe('tumor-v1');
    expect(currentStage().objects[0].version_id).toBe('tumor-v1');
    expect(baseVersion('tumor')).toBe('tumor-v1');
    expect(status()).toBe('saved');
  });

  it('takes a correction back also when the case could not be asked how it has the structure now', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await commitCorrection('tumor', shape('smoothed'), 'Smooth');
    // The correction is stored, and the connection drops right after that.
    let stored = false;
    server.state.before = (request) => {
      if (stored) return networkDown();
      stored = request === 'POST /meshes/tumor/versions';
      return undefined;
    };
    await save();
    expect(status()).toBe('failed');
    expect(server.versions.get(server.meshes.get('tumor')!.current)).toMatchObject({ kind: 'edited', shape: 'smoothed' });
    undo();
    server.state.before = null;
    await save();
    expect(status()).toBe('saved');
    expect(server.meshes.get('tumor')!.current).toBe('tumor-v1');
    expect(findMesh('tumor')!.current_version.id).toBe('tumor-v1');
  });

  it('leaves a correction alone once the plan it was made in is no longer open', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await commitCorrection('tumor', shape('smoothed'), 'Smooth');
    await save();
    const corrected = server.meshes.get('tumor')!.current;
    // In another plan nothing is left to undo, and the correction belongs to the case.
    expect(await switchPlan(await otherPlan())).toBe(true);
    note('Other plan');
    await save();
    expect(status()).toBe('saved');
    expect(server.meshes.get('tumor')!.current).toBe(corrected);
  });

  it('does not store the plan again because another step was shown meanwhile', async () => {
    const planId = await open(server.anatomy('skull', 'Skull'));
    const first = currentStage().id;
    changeData('Add step', (data) => insertStage(data, first, 'Craniotomy', 'craniotomy'));
    await craniotomy();
    const request = server.hold('POST /meshes');
    const saving = save();
    await request.arrived;
    changeData('Go to step', (data) => ({ ...data, active_stage_id: first }), { undoable: false });
    request.release();
    await saving;
    expect(status()).toBe('saved');
    expect(server.state.requests.filter((r) => r === `PUT /plans/${planId}`)).toHaveLength(1);
    expect(referencedIds(usePlan.getState().document.data).versions).toEqual(referencedIds(storedData(planId)).versions);
  });
});

describe('the first version of a new plan', () => {
  /** The names of the steps in each request for a new plan */
  const created = () => vi.mocked(api.plans.create).mock.calls.map(([, body]) => body.data.stages.map((stage) => stage.name));
  const first = () => currentStage().name;
  beforeEach(async () => {
    await open(server.anatomy('skull', 'Skull'));
    expect(await switchPlan(null)).toBe(true);
    vi.spyOn(api.plans, 'create').mockClear();
  });

  it('has the steps already when the server has all their surfaces, and is not followed by another one', async () => {
    note('Mine');
    await save();
    expect([status(), created(), storedData().stages[0].notes, usePlan.getState().meta.revision, server.plans.get(planId())!.revision]).toEqual(['saved', [[first()]], 'Mine', 1, 1]);
    expect(usePlan.getState().savedAt).not.toBeNull();
    note('More');
    await save();
    expect([status(), storedData().stages[0].notes, server.plans.get(planId())!.revision]).toEqual(['saved', 'More', 2]);
  });

  it('has the steps before the first one with a surface that was made in the plan', async () => {
    const begin = first();
    changeData('Add step', (data) => insertStage(data, currentStage().id, 'Opening', 'craniotomy'));
    await craniotomy();
    await save();
    expect([status(), created(), storedData().stages.map((stage) => stage.name), server.plans.get(planId())!.revision]).toEqual(['saved', [[begin]], [begin, 'Opening'], 2]);
  });

  it('is empty when the plan begins with such a surface', async () => {
    await craniotomy();
    await save();
    expect([status(), created(), storedData().stages.length]).toEqual(['saved', [[]], 1]);
  });

  it('has no surface that the server does not have any more', async () => {
    const begin = first();
    changeData('Add step', (data) => insertStage(data, currentStage().id, 'Opening', 'craniotomy'));
    await craniotomy();
    await save();
    const made = [...server.plans.keys()].at(-1)!;
    const { stages } = storedData(made);
    // The steps go on in a new plan, and the one that their surfaces belong to is deleted elsewhere.
    expect(await switchPlan(null)).toBe(true);
    vi.mocked(api.plans.create).mockClear();
    changeData('Take over', (data) => ({ ...data, stages, active_stage_id: stages[0].id }));
    they.removePlan(made);
    await save();
    expect([status(), created(), storedData().stages.map((stage) => stage.name), server.plans.get(planId())!.revision]).toEqual(['saved', [[begin, 'Opening'], [begin]], [begin, 'Opening'], 2]);
  });

  it('stays the one that is known when a colleague marks the plan before the rest of it has arrived', async () => {
    await craniotomy();
    server.state.before = (request) => (request.startsWith('PUT ') ? networkDown() : undefined);
    await save();
    they.prefer(planId());
    server.state.before = null;
    await save();
    expect([status(), usePlan.getState().meta.preferred, storedData().stages.length, server.plans.get(planId())!.revision]).toEqual(['saved', true, 1, 3]);
  });

  it('stays the one that is known when a colleague marks the plan while a question about a correction is open', async () => {
    note('An hour of work');
    await commitCorrection('skull', shape('mine'), 'Smooth');
    they.correct('skull', 'theirs');
    await save();
    expect(usePlan.getState().conflict).toEqual({ kind: 'correction', meshId: 'skull' });
    they.prefer(planId());
    await chooseCorrection(true);
    await save();
    expect([status(), usePlan.getState().meta.preferred, storedData().stages[0].notes, server.current('skull')]).toEqual(['saved', true, 'An hour of work', 'mine']);
  });

  it('is not taken for a plan that the same person has begun elsewhere under the same name', async () => {
    note('Mine');
    server.state.before = (request) => (request === 'POST /plans' ? networkDown() : undefined);
    await save();
    expect(status()).toBe('failed');
    server.state.before = null;
    const elsewhere = await api.plans.create('case', { name: usePlan.getState().meta.name, data: initialPlanData(server.list(null)) });
    await vi.advanceTimersByTimeAsync(60_000);
    expect([status(), planId() === elsewhere.id, storedData().stages[0].notes, storedData(elsewhere.id).stages[0].notes]).toEqual(['saved', false, 'Mine', '']);
  });
});

describe('two versions of one plan', () => {
  it('gives work that is kept as a new plan its own copies of the objects the old plan made', async () => {
    const first = await conflict();
    const before = currentStage().objects[1];

    await saveAsBranch('Plan 1, my version');
    const { meta } = usePlan.getState();
    expect(status()).toBe('saved');
    expect(meta).toMatchObject({ name: 'Plan 1, my version' });
    expect(meta.id).not.toBe(first);
    const stored = storedData(meta.id!);
    expect(stored.stages[0].notes).toBe('Mine');
    // Opened again, the plan gets the anatomy and its own objects from the server: nothing may be missing then.
    const listed = server.list(meta.id);
    expect(names(adoptMeshes(stored, listed), listed)).toEqual([['Skull', 'Bone flap']]);
    // Each plan has its flap, with the same shapes.
    expect([...server.meshes.values()].filter((m) => m.name === 'Bone flap').map((m) => m.plan_id).sort()).toEqual([first, meta.id].sort());
    const flap = stored.stages[0].objects[1];
    expect(flap.mesh_id).not.toBe(before.mesh_id);
    expect([server.versions.get(flap.version_id)!.shape, server.versions.get(flap.flap!.rest_version_id)!.shape]).toEqual(['turned', 'flap']);
    expect(server.versions.get(flap.version_id)).toMatchObject({ plan_id: meta.id, label: 'Reflected 60°', parent_version_id: flap.flap!.rest_version_id });
    expect(shown()).toEqual(['Skull', 'Bone flap']);
    // Undo does not lead back to objects of the other plan either.
    const history = JSON.stringify(usePlan.getState().past);
    expect(history).not.toContain(before.mesh_id);
    expect(history).not.toContain(before.version_id);
    // The first plan is as it was.
    expect(names(storedData(first), server.list(first))).toEqual([['Skull', 'Bone flap']]);
  });

  it('takes along what was made since the plan was last stored', async () => {
    const first = await conflict();
    // The question was put aside, and the work went on: the flap is turned further and a piece is cut from it.
    const flap = currentStage().objects[1];
    const turned = await addVersion(flap.mesh_id, shape('turned 90'), { kind: 'simulated', label: 'Reflected 90°', parent: flap.flap!.rest_version_id });
    const piece = await addMesh({ name: 'Piece', structure: 'bone_flap', group: 'Simulation', color: '#eeeeee', opacity: 1, parentMeshId: flap.mesh_id, label: 'Cut' }, shape('piece'));
    changeStage('Reflect', (stage) => ({ ...stage, objects: [...stage.objects.map((o) => (o.mesh_id === flap.mesh_id ? { ...o, version_id: turned, flap: { ...o.flap!, angle_deg: 90 } } : o)), piece] }));

    await saveAsBranch('Mine');
    const { meta } = usePlan.getState();
    expect(usePlan.getState()).toMatchObject({ status: 'saved', saveError: null });
    const stored = storedData(meta.id!);
    const listed = server.list(meta.id);
    expect(names(adoptMeshes(stored, listed), listed)).toEqual([['Skull', 'Bone flap', 'Piece']]);
    const [, ownFlap, ownPiece] = stored.stages[0].objects;
    // The flap of the new plan has the flat shape it was cut with, and both folds.
    expect([...server.versions.values()].filter((v) => v.mesh_id === ownFlap.mesh_id).map((v) => v.shape)).toEqual(['flap', 'turned', 'turned 90']);
    expect(server.versions.get(ownFlap.version_id)).toMatchObject({ shape: 'turned 90', parent_version_id: ownFlap.flap!.rest_version_id });
    // The piece comes from the flap of its own plan.
    expect(server.meshes.get(ownPiece.mesh_id)).toMatchObject({ plan_id: meta.id, parent_mesh_id: ownFlap.mesh_id });
    // Nothing of it went to the first plan.
    expect([...server.meshes.values()].filter((m) => m.plan_id === first).map((m) => m.name)).toEqual(['Bone flap']);
    expect([...server.versions.values()].filter((v) => v.plan_id === first).map((v) => v.shape).sort()).toEqual(['flap', 'opening', 'turned']);
  });

  it('makes one new plan, also when the same answer is given again while it is being stored', async () => {
    await conflict();
    const before = server.plans.size;
    const keeping = saveAsBranch('Mine');
    await vi.waitFor(() => expect(status()).not.toBe('conflict'));
    await saveAsBranch('Mine again');
    await keeping;
    await saveAsBranch('Mine again');
    expect([status(), usePlan.getState().meta.name, server.plans.size]).toEqual(['saved', 'Mine', before + 1]);
  });

  it('keeps the plan as it is when an object of the old plan cannot be read', async () => {
    const first = await conflict();
    const { document, past } = usePlan.getState();
    const known = [...localVersions.keys()];
    server.state.before = (request) => (request.startsWith('GET /meshes/') ? networkDown() : undefined);
    await expect(saveAsBranch('Plan 1, my version')).rejects.toThrow('The server cannot be reached');
    expect(usePlan.getState()).toMatchObject({ status: 'conflict', meta: { id: first, name: 'Plan 1' } });
    expect(usePlan.getState().document).toBe(document);
    expect(usePlan.getState().past).toBe(past);
    expect([...localVersions.keys()]).toEqual(known);
  });

  it('waits for a computation that is still running', async () => {
    const first = await conflict();
    const { document } = usePlan.getState();
    useBusy.setState({ label: 'Updating the following steps' });
    await expect(saveAsBranch('Mine')).rejects.toThrow('“Updating the following steps” is still running. Try again when it has finished.');
    expect(usePlan.getState()).toMatchObject({ status: 'conflict', meta: { id: first } });
    expect(usePlan.getState().document).toBe(document);
    expect(useBusy.getState().label).toBe('Updating the following steps');
  });

  it('counts as work itself while it copies: nothing else starts, and what a tool still holds back is written first', async () => {
    await conflict();
    // Strokes of a drill that are not written to the plan yet.
    const finish = vi.fn(async () => {
      pending.current = null;
      note('With the last strokes');
    });
    pending.current = { finish, drop: () => undefined };
    const reading = server.hold(`GET /meshes/${currentStage().objects[1].mesh_id}/versions`);
    const keeping = saveAsBranch('Mine');
    await reading.arrived;
    expect(finish).toHaveBeenCalledTimes(1);
    expect(useBusy.getState().label).toBe('Copying the objects of the plan');
    reading.release();
    await keeping;
    expect(useBusy.getState().label).toBeNull();
    const { meta } = usePlan.getState();
    expect(status()).toBe('saved');
    expect(storedData(meta.id!).stages[0].notes).toBe('With the last strokes');
  });

  it('is free for other work again when the objects could not be read', async () => {
    await conflict();
    server.state.before = (request) => (request.startsWith('GET /meshes/') ? networkDown() : undefined);
    await expect(saveAsBranch('Mine')).rejects.toThrow('The server cannot be reached');
    expect(useBusy.getState().label).toBeNull();
  });

  it('says so when the new plan cannot be stored yet, and stores it later', async () => {
    await conflict();
    expect(useUi.getState().dialog).toBe('conflict');
    server.state.before = (request) => (request === 'POST /plans' ? networkDown() : undefined);
    await expect(saveAsBranch('Mine')).rejects.toThrow('“Mine” is open here, but it is not stored yet. The server cannot be reached. Check the connection.');
    // It is a new plan now that waits to be saved. The question about the two versions is answered.
    expect(usePlan.getState()).toMatchObject({ status: 'failed', meta: { id: null, name: 'Mine' } });
    expect(useUi.getState().dialog).toBeNull();
    expect(shown()).toEqual(['Skull', 'Bone flap']);

    server.state.before = null;
    await save();
    const { meta } = usePlan.getState();
    expect(status()).toBe('saved');
    const listed = server.list(meta.id);
    expect(names(adoptMeshes(storedData(meta.id!), listed), listed)).toEqual([['Skull', 'Bone flap']]);
  });

  it('opens their version with the objects they made', async () => {
    const planId = await open(server.anatomy('skull', 'Skull'));
    // Somebody else cuts a flap in this plan and stores it.
    const flap = await api.meshes.create('case', { name: 'Bone flap', structure: 'bone_flap', group: 'Simulation', color: '#eeeeee', opacity: 1, origin: 'simulation', plan_id: planId, parent_mesh_id: 'skull', label: 'Craniotomy' }, shape('their flap') as never);
    const theirs = storedData(planId);
    await api.plans.save(planId, { revision: 1, data: { ...theirs, stages: theirs.stages.map((stage) => ({ ...stage, objects: [...stage.objects, stageObject(flap)] })) } });
    note('Mine');
    await save();
    expect(status()).toBe('conflict');

    await reloadPlan();
    expect(usePlan.getState()).toMatchObject({ status: 'saved', meta: { id: planId, revision: 2 } });
    expect(shown()).toEqual(['Skull', 'Bone flap']);
    // The next change of the case's surfaces must not take their flap out of the plan.
    useCase.setState((s) => ({ meshes: [...s.meshes] }));
    expect(shown()).toEqual(['Skull', 'Bone flap']);
    expect(status()).toBe('saved');
  });
});

describe('leaving a plan', () => {
  const refuseSaving = (): void => void (server.state.before = (request) => (request.startsWith('PUT ') ? networkDown() : undefined));

  it('stays when the plan cannot be stored and the user wants to keep the changes', async () => {
    const planId = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    note('Mine');
    refuseSaving();
    expect(await switchPlan(other)).toBe(false);
    expect(asked.requests).toEqual([{
      title: '“Plan 1” is not saved',
      body: 'The server cannot be reached. Check the connection. If you go on, the changes since it was last saved are lost.',
      confirmLabel: 'Discard changes',
      danger: true,
    }]);
    expect(usePlan.getState()).toMatchObject({ status: 'failed', meta: { id: planId } });
    expect(currentStage().notes).toBe('Mine');
    // The structures that are listed are still those of the open plan.
    expect(shown()).toEqual(['Skull']);
  });

  it('opens the other plan when the user gives the changes up, and asks once', async () => {
    const planId = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    note('Mine');
    refuseSaving();
    asked.answer = true;
    // Whoever has to do something before the other plan is opened asks first, and is not asked again then.
    expect(await leavePlan()).toBe(true);
    expect(await switchPlan(other)).toBe(true);
    expect(asked.requests).toHaveLength(1);
    expect(usePlan.getState()).toMatchObject({ status: 'saved', meta: { id: other, name: 'Plan 2' } });
    expect(currentStage().notes).not.toBe('Mine');
    expect(storedData(planId).stages[0].notes).not.toBe('Mine');
  });

  it('asks again when the plan was changed after the user had given it up', async () => {
    await open(server.anatomy('skull', 'Skull'));
    note('Mine');
    refuseSaving();
    asked.answer = true;
    expect(await leavePlan()).toBe(true);
    note('More of mine');
    expect(await leavePlan()).toBe(true);
    expect(asked.requests).toHaveLength(2);
    // A new name is a change, too.
    usePlan.setState((s) => ({ meta: { ...s.meta, name: 'Plan 1, revised' }, status: 'dirty' }));
    expect(await leavePlan()).toBe(true);
    expect(asked.requests).toHaveLength(3);
    expect(asked.requests[2].title).toBe('“Plan 1, revised” is not saved');
    // Nothing new since: no question.
    expect(await leavePlan()).toBe(true);
    expect(asked.requests).toHaveLength(3);
  });

  it('stores the plan first and opens the other one without a question when that works', async () => {
    const planId = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    note('Mine');
    expect(await switchPlan(other)).toBe(true);
    expect(asked.requests).toEqual([]);
    expect(storedData(planId).stages[0].notes).toBe('Mine');
    expect(usePlan.getState()).toMatchObject({ status: 'saved', meta: { id: other } });
  });

  it('shows the two versions to choose from when somebody else changed the plan', async () => {
    const planId = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    they.save(planId);
    note('Mine');
    await save();
    useUi.setState({ dialog: null });
    expect(await switchPlan(other)).toBe(false);
    expect(useUi.getState().dialog).toBe('conflict');
    expect(asked.requests).toEqual([]);
    expect(usePlan.getState()).toMatchObject({ status: 'conflict', meta: { id: planId } });
    expect(currentStage().notes).toBe('Mine');
  });

  it('writes nothing of a save that is still under way into the plan that was opened meanwhile', async () => {
    const planId = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    note('Mine');
    const request = server.hold(`PUT /plans/${planId}`);
    const saving = save();
    await request.arrived;
    // For a plan that is given up on purpose nobody waits until it is stored.
    expect(await switchPlan(other, undefined, { discard: true })).toBe(true);
    request.release();
    await saving;
    // The work reached its own plan after all. The plan that is open knows nothing of it.
    expect(storedData(planId).stages[0].notes).toBe('Mine');
    expect(usePlan.getState()).toMatchObject({ status: 'saved', saveError: null, meta: { id: other, name: 'Plan 2', revision: 1 } });
    expect(server.plans.get(other)).toMatchObject({ revision: 1 });
    expect(currentStage().notes).not.toBe('Mine');
  });
});
