/** Saves that the server refuses for good: nobody may lose their work over them, and nothing may be promised that cannot happen. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api/client';
import type { Measurement } from '@/lib/api/types';
import { IDENTITY } from '@/lib/vec';
import { checkAccess, findMesh, refreshImagery, refreshPlans, useCase } from './case';
import { duplicateObject, removeObject } from './objects';
import { commit, commitCorrection } from './operations';
import { addMesh, addVersion, changeData, changeStage, currentStage, undo, usePlan } from './plan';
import { adoptMeshes, insertStage } from './plan-data';
import { describePlan, goToPlan, leaveDeleted, newPlan } from './plans';
import { closeWindow, craniotomy, names, networkDown, note, open, otherPlan, planId, shown, shownVersion, startWorking, status, storedData } from './saving.fixtures';
import { readPlan } from './show-plan';
import { asked, memory, said, server, shape, they } from './stand-in.fixtures';
import { hasUnsaved, leavePlan, reloadPlan, save, saveAsBranch } from './sync';
import { useUi } from './ui';
import { switchPlan } from './workspace';

vi.mock('@/lib/api/client', async (original) => (await import('./stand-in.fixtures')).withStandIn(await original<typeof import('@/lib/api/client')>()));
vi.mock('../session', async (original) => (await import('./stand-in.fixtures')).withStandInSession(await original<typeof import('../session')>()));
vi.mock('@/components/ui', async (original) => (await import('./stand-in.fixtures')).withStandInUser(await original<typeof import('@/components/ui')>()));

beforeEach(startWorking);
afterEach(closeWindow);

const autosave = () => vi.advanceTimersByTimeAsync(10_000);
/** The requests that wanted to change something */
const writes = () => server.state.requests.filter((request) => !request.startsWith('GET'));
/** The structures of the steps, as the plan would show them when it is opened again */
const opened = (id: string) => names(adoptMeshes(storedData(id), server.list(id)), server.list(id));

describe('a plan that was deleted by somebody else', () => {
  it('offers to keep the work, and keeps it as a new plan', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    they.removePlan(first);
    note('Mine');
    await autosave();
    expect(usePlan.getState()).toMatchObject({ status: 'conflict', conflict: { kind: 'deleted' }, saveError: 'This plan was deleted in the meantime.' });
    expect(useUi.getState().dialog).toBe('conflict');
    expect(useCase.getState().plans).toEqual([]);

    await saveAsBranch('Plan 1');
    expect([status(), useUi.getState().dialog]).toEqual(['saved', null]);
    expect(planId()).not.toBe(first);
    expect(storedData().stages[0].notes).toBe('Mine');
    expect(window.location.href).toContain(`plan=${planId()}`);
  });

  it('says to which reference series its positions belong, also when the case has another one by now', async () => {
    const reference = (reference_series_id: string) => useCase.setState((s) => ({ case: { ...s.case!, reference_series_id } }));
    const first = await open(server.anatomy('skull', 'Skull'));
    reference('t1');
    expect(await switchPlan(first)).toBe(true);
    they.removePlan(first);
    note('Mine');
    await autosave();
    reference('t2'); // somebody else has chosen it, and the lists were loaded again since
    const create = vi.spyOn(api.plans, 'create');
    await saveAsBranch('Plan 1');
    expect(create.mock.calls.map(([, body]) => body.reference_series_id)).toEqual(['t1']);
    // One that starts here begins with the places that the images have now
    await newPlan();
    expect(create.mock.calls[1][1].reference_series_id).toBe('t2');
    create.mockRestore();
  });

  it('keeps the shapes that this window still has of objects that were deleted with it', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    await craniotomy();
    await save();
    they.removePlan(first);
    expect([...server.versions.values()].map((version) => version.shape)).toEqual(['skull']);
    note('Mine');
    await autosave();
    expect(usePlan.getState().conflict).toEqual({ kind: 'deleted' });
    await saveAsBranch('Plan 1');
    expect(usePlan.getState()).toMatchObject({ status: 'saved', saveError: null });
    expect(opened(planId())).toEqual([['Skull', 'Bone flap']]);
    const { objects, notes } = storedData().stages[0];
    expect(notes).toBe('Mine');
    expect(objects.map((o) => server.versions.get(o.version_id)!.shape)).toEqual(['opening', 'turned']);
    expect(server.versions.get(objects[1].flap!.rest_version_id)!.shape).toBe('flap');
    expect(said).toEqual([]);
  });

  it('keeps a copy of a piece also when that piece is in no step any more', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    const flap = { name: 'Bone flap', structure: 'bone_flap', group: 'Simulation', color: '#eeeeee', opacity: 1, label: 'Craniotomy', parentMeshId: 'skull', mesh: shape('flap') };
    await commit('craniotomy', { label: 'Craniotomy', changes: [{ meshId: 'skull', mesh: shape('opening') }], created: [flap] });
    changeData('Add step', (data) => insertStage(data, currentStage().id, 'Closure', 'custom'));
    await duplicateObject(currentStage().objects[1].mesh_id);
    await removeObject(currentStage().objects[1].mesh_id);
    await save();
    // Opened anew: no undo leads back to what a step has shown before, and only what this step shows is loaded.
    expect(await switchPlan(first)).toBe(true);
    memory.clear();
    for (const { version_id } of currentStage().objects) memory.set(version_id, shape(server.versions.get(version_id)!.shape));
    they.removePlan(first);
    note('Mine');
    await autosave();
    await saveAsBranch('Plan 1');
    expect(usePlan.getState()).toMatchObject({ status: 'saved', saveError: null });
    expect(opened(planId()).at(-1)).toEqual(['Skull', 'Bone flap (copy)']);
    expect(server.list(planId()).find((mesh) => mesh.name === 'Bone flap (copy)')!.parent_mesh_id).toBe('skull');
  });

  it('keeps the work also when a structure is deleted from the case before its shapes are stored again', async () => {
    const first = await open(server.anatomy('skull', 'Skull'), server.anatomy('brain', 'Brain'));
    await craniotomy();
    await save();
    // Opened anew: this window no longer knows what the shapes were made from.
    expect(await switchPlan(first)).toBe(true);
    they.removePlan(first);
    note('Mine');
    await autosave();
    server.state.before = (request) => (request.startsWith('POST /meshes') ? networkDown() : undefined);
    await expect(saveAsBranch('Plan 1')).rejects.toThrow('“Plan 1” is open here, but it is not stored yet.');
    they.removeMesh('skull');
    server.state.before = null;
    await autosave();
    expect(usePlan.getState()).toMatchObject({ status: 'saved', saveError: null });
    expect(opened(planId())).toEqual([['Brain', 'Bone flap']]);
    expect(storedData().stages[0].notes).toBe('Mine');
    expect(JSON.stringify(storedData())).not.toContain('local-');
    expect(said).toEqual(['warn: “Skull” was deleted from the case (The plan goes on without it.)']);
  });

  it('names the steps whose shapes neither the server nor this window has any more', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    changeData('Add step', (data) => insertStage(data, currentStage().id, 'Opening', 'craniotomy'));
    await craniotomy();
    await save();
    // Opened anew, with the first step on the screen: nothing of the second one was loaded.
    expect(await switchPlan(first, storedData().stages[0].id)).toBe(true);
    memory.clear();
    they.removePlan(first);
    note('Mine');
    await autosave();
    await saveAsBranch('Plan 1');
    expect(status()).toBe('saved');
    expect(storedData().stages.map((stage) => [stage.name, stage.notes])).toEqual([[expect.any(String), 'Mine']]);
    expect(said).toEqual(['warn: Some steps could not be kept (The server has deleted their shapes, and this window no longer had them: “Opening”.)']);
  });

  it('names the measurements whose surfaces neither the server nor this window has any more', async () => {
    const first = await open(server.anatomy('skull', 'Skull'), server.anatomy('brain', 'Brain'));
    const cut = await addVersion('skull', shape('opening'), { kind: 'simulated', label: 'Craniotomy', parent: 'skull-v1' });
    const at = [...IDENTITY];
    const between = (label: string, skull: string) => ({ id: label, type: 'clearance', label, points: [], value: 4, unit: 'mm', basis: 'simulated', source: 'model', mesh_version_ids: [skull, 'brain-v1'], mesh_transforms: [at, at], created_at: '2026-01-01T00:00:00Z' }) as Measurement;
    // The opening was taken back after the distance had been kept.
    changeStage('Keep distances', (stage) => ({ ...stage, measurements: [between('Distance from the opening', cut), between('Distance from the skull', 'skull-v1')] }));
    await save();
    expect(await switchPlan(first)).toBe(true);
    memory.clear();
    they.removePlan(first);
    note('Mine');
    await autosave();
    await saveAsBranch('Plan 1');
    expect([status(), storedData().stages[0].notes, storedData().stages[0].measurements.map((m) => m.label)]).toEqual(['saved', 'Mine', ['Distance from the skull']]);
    expect(said).toEqual(['warn: Some measurements could not be kept (The server has deleted the surfaces they were taken on: “Distance from the opening”.)']);
  });

  it('is asked about when it goes while the question about two versions is open', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    await craniotomy();
    await save();
    they.save(first);
    note('Mine');
    await autosave();
    expect(usePlan.getState().conflict).toEqual({ kind: 'changed' });
    they.removePlan(first);
    await expect(reloadPlan()).rejects.toThrow('This plan does not exist');
    expect(usePlan.getState()).toMatchObject({ status: 'conflict', conflict: { kind: 'deleted' } });
    await saveAsBranch('Plan 1');
    expect(status()).toBe('saved');
    expect(opened(planId())).toEqual([['Skull', 'Bone flap']]);
    expect(storedData().stages[0].notes).toBe('Mine');
  });

  it('keeps the work as a new plan when it was already deleted as the question about two versions came up', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    await craniotomy();
    await save();
    they.save(first);
    note('Mine');
    await autosave();
    they.removePlan(first);
    await saveAsBranch('Mine');
    expect(status()).toBe('saved');
    expect(opened(planId())).toEqual([['Skull', 'Bone flap']]);
  });

  it('can be discarded for another plan', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    they.removePlan(first);
    note('Mine');
    await autosave();
    expect(await leavePlan()).toBe(false);
    expect(await switchPlan(other, undefined, { discard: true })).toBe(true);
    expect(usePlan.getState()).toMatchObject({ status: 'saved', conflict: null, meta: { id: other } });
    expect(asked.requests).toEqual([]);
  });

  it('says that access ended when the plan went with it', async () => {
    await open(server.anatomy('skull', 'Skull'));
    note('Mine');
    server.state.access = false;
    server.plans.clear();
    await autosave();
    expect(useCase.getState()).toMatchObject({ readOnly: true, ended: 'You no longer have access to this case.' });
    expect(usePlan.getState()).toMatchObject({ status: 'failed', saveError: 'You no longer have access to this case.' });
    expect(useUi.getState().dialog).toBeNull();
  });
});

describe('a case that can no longer be changed', () => {
  const ways: [string, () => void, () => void, string][] = [
    ['shared for viewing only', () => (server.state.permission = 'view'), () => (server.state.permission = 'edit'), 'This case is shared with you for viewing only. Ask its owner for permission to edit.'],
    ['archived', () => (server.state.archived = true), () => (server.state.archived = false), 'This case is archived. Move it back to active to change it.'],
  ];
  it.each(ways)('stops saving when it is %s, keeps the work, and stores it when that is over', async (_name, end, back, why) => {
    const id = await open(server.anatomy('skull', 'Skull'));
    end();
    note('Mine');
    await autosave();
    expect(useCase.getState()).toMatchObject({ readOnly: true, ended: why });
    expect(usePlan.getState()).toMatchObject({ status: 'failed', saveError: why, retrying: false });
    expect(hasUnsaved()).toBe(true);
    expect(useUi.getState().dialog).toBeNull();
    // Nothing is tried again, whatever happens here.
    expect(writes()).toEqual([`PUT /plans/${id}`]);
    note('Mine, longer');
    await vi.advanceTimersByTimeAsync(600_000);
    await save();
    expect(writes()).toHaveLength(1);
    // Going away asks, with the reason.
    expect(await leavePlan()).toBe(false);
    expect(asked.requests[0].body).toContain(why);

    back();
    await checkAccess();
    await autosave();
    expect(useCase.getState()).toMatchObject({ readOnly: false, ended: null });
    expect([status(), storedData(id).stages[0].notes]).toEqual(['saved', 'Mine, longer']);
  });

  it('is only viewed after the role of the person has changed', async () => {
    await open(server.anatomy('skull', 'Skull'));
    server.state.role = 'viewer';
    note('Mine');
    await autosave();
    expect(useCase.getState()).toMatchObject({ readOnly: true, role: 'viewer', ended: 'Your role allows viewing cases, not changing them. Ask an administrator for another role.' });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(writes()).toHaveLength(1);
  });

  it('is noticed when the case is read again, and nothing is unsaved then', async () => {
    await open(server.anatomy('skull', 'Skull'));
    server.state.archived = true;
    await refreshImagery();
    expect(useCase.getState()).toMatchObject({ readOnly: true, ended: 'This case is archived. Move it back to active to change it.' });
    expect(hasUnsaved()).toBe(false);
    expect(await leavePlan()).toBe(true);
    // What the plan then takes over from the case is no work of this person.
    they.correct('skull', 'theirs');
    await refreshImagery();
    expect(server.versions.get(shownVersion('skull')!)!.shape).toBe('theirs');
    expect([hasUnsaved(), await leavePlan(), asked.requests, writes()]).toEqual([false, true, [], []]);
  });

  it('does not take other refusals for the end of access', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    const { ApiError } = await import('@/lib/api/client');
    server.state.before = (request) => (request === `PUT /plans/${id}` ? new ApiError(413, 'too_large', 'This plan is too large to be stored.') : undefined);
    note('Mine');
    await autosave();
    expect(useCase.getState()).toMatchObject({ readOnly: false, ended: null });
    expect(usePlan.getState()).toMatchObject({ status: 'failed', saveError: 'This plan is too large to be stored.', retrying: false });
    // Without a connection it is tried again, and that is known.
    server.state.before = (request) => (request.startsWith('PUT') ? networkDown() : undefined);
    note('Shorter');
    await autosave();
    expect(usePlan.getState()).toMatchObject({ status: 'failed', retrying: true });
    server.state.before = null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect([status(), storedData(id).stages[0].notes]).toEqual(['saved', 'Shorter']);
  });
});

describe('a correction of a surface that the owner has kept to themselves meanwhile', () => {
  it('is refused with the name of the structure and what can be done, and stays in the plan until the user takes it back', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    they.reserve('skull');
    await commitCorrection('skull', shape('smoothed'), 'Smooth');
    note('Mine');
    await autosave();
    expect(usePlan.getState()).toMatchObject({
      status: 'conflict', retrying: false, conflict: { kind: 'correction', meshId: 'skull' },
      saveError: '“Skull” cannot get your correction. Only the owner of the case may change this surface.',
    });
    // Nobody lost access to the case, and nothing that was drawn.
    expect(useCase.getState()).toMatchObject({ readOnly: false, ended: null });
    expect([usePlan.getState().document.corrected.skull, currentStage().notes, hasUnsaved()]).toEqual([shownVersion('skull'), 'Mine', true]);
    expect(shownVersion('skull')).toMatch(/^local-/);
    // The same again brings the same answer: it is not asked over and over.
    const before = writes().length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(writes()).toHaveLength(before);

    undo();
    undo();
    note('Without it');
    await autosave();
    expect([status(), storedData(id).stages[0].notes]).toEqual(['saved', 'Without it']);
  });
});

describe('shapes that the server has lost', () => {
  it('stores the ones that are still here again', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    await craniotomy();
    await save();
    // Its shapes went with another plan, although this one shows them.
    for (const [versionId, version] of server.versions) if (version.shape === 'opening') server.versions.delete(versionId);
    note('Mine');
    await autosave();
    expect(usePlan.getState()).toMatchObject({ status: 'saved', saveError: null });
    expect(storedData(id).stages[0].objects.map((o) => server.versions.get(o.version_id)?.shape)).toEqual(['opening', 'turned']);
    expect(planId()).toBe(id);
  });

  it('stores a new one that was made from one of them', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    await craniotomy();
    await save();
    const opening = shownVersion('skull')!;
    const drilled = await addVersion('skull', shape('drilled'), { kind: 'simulated', label: 'Drill', parent: opening });
    changeStage('Drill', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === 'skull' ? { ...o, version_id: drilled } : o)) }));
    server.versions.delete(opening);
    await autosave();
    expect(usePlan.getState()).toMatchObject({ status: 'saved', saveError: null });
    const { objects, operations } = storedData(id).stages[0];
    expect([objects[0].version_id, operations[0].changes[0].after_version_id].map((version) => server.versions.get(version!)?.shape)).toEqual(['drilled', 'opening']);
    undo();
    await autosave();
    expect([status(), server.versions.get(storedData(id).stages[0].objects[0].version_id)?.shape]).toEqual(['saved', 'opening']);
  });
});

describe('the preferred plan', () => {
  it('keeps the mark where somebody else has put it', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    they.prefer(id);
    expect(await switchPlan(id)).toBe(true);
    expect(usePlan.getState().meta.preferred).toBe(true);
    they.prefer(other);
    note('Mine');
    await autosave();
    expect(status()).toBe('saved');
    expect(server.state.saves.at(-1)!.is_preferred).toBeUndefined();
    expect([server.plans.get(id)!.preferred, server.plans.get(other)!.preferred]).toEqual([false, true]);
    // The star is right again, also in the list.
    expect(usePlan.getState().meta.preferred).toBe(false);
    expect(useCase.getState().plans.filter((plan) => plan.is_preferred).map((plan) => plan.id)).toEqual([other]);
  });

  it('is told to the server when it is marked here, also together with other changes', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    usePlan.setState((s) => ({ meta: { ...s.meta, preferred: true }, status: 'dirty' }));
    note('Mine');
    await save();
    expect(server.state.saves.at(-1)!.is_preferred).toBe(true);
    expect(server.plans.get(id)!.preferred).toBe(true);
    note('Mine, longer');
    await save();
    expect(server.state.saves.at(-1)!.is_preferred).toBeUndefined();
    usePlan.setState((s) => ({ meta: { ...s.meta, preferred: false }, status: 'dirty' }));
    await save();
    expect(server.state.saves.at(-1)!.is_preferred).toBe(false);
    expect([status(), server.plans.get(id)!.preferred]).toEqual(['saved', false]);
  });

  it('can be the open one: who only marks it has not made another version of it', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    note('Mine');
    await save();
    they.prefer(id);
    note('Mine, longer');
    await autosave();
    expect([status(), storedData(id).stages[0].notes, server.plans.get(id)!.preferred, usePlan.getState().meta.preferred]).toEqual(['saved', 'Mine, longer', true, true]);
    // The same right after a plan was opened, before anything of it was stored from here.
    expect(await switchPlan(other)).toBe(true);
    they.prefer(other);
    note('Mine as well');
    await autosave();
    expect([status(), storedData(other).stages[0].notes, usePlan.getState().meta.preferred]).toEqual(['saved', 'Mine as well', true]);
    // What somebody else has changed in it is asked about as before.
    they.save(other, (data) => ({ ...data, stages: data.stages.map((stage) => ({ ...stage, notes: 'Theirs' })) }));
    they.prefer(id);
    note('Mine again');
    await autosave();
    expect(usePlan.getState()).toMatchObject({ status: 'conflict', conflict: { kind: 'changed' } });
  });

  it('is one at a time in the list, whoever has moved the mark', async () => {
    // The list shows the open plan as it is here, and the others as the server has them.
    const starred = () => useCase.getState().plans.filter((plan) => (plan.id === planId() ? usePlan.getState().meta.preferred : plan.is_preferred)).map((plan) => plan.id);
    const id = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    they.prefer(other);
    expect(await switchPlan(id)).toBe(true);
    await refreshPlans();
    expect(starred()).toEqual([other]);
    they.prefer(id);
    note('Mine');
    await autosave();
    expect(starred()).toEqual([id]);
    they.prefer(other);
    await refreshPlans();
    expect([starred(), status()]).toEqual([[other], 'saved']);
    // A star that was set here stays, although the server does not have it yet.
    usePlan.setState((s) => ({ meta: { ...s.meta, preferred: true }, status: 'dirty' }));
    they.prefer(other);
    await refreshPlans();
    expect(usePlan.getState().meta.preferred).toBe(true);
    await save();
    expect([starred(), server.plans.get(id)!.preferred]).toEqual([[id], true]);
  });

  it('can be marked again by somebody else after the user has given the mark to another plan', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    they.prefer(id);
    expect(await switchPlan(id)).toBe(true);
    await refreshPlans();
    await describePlan(useCase.getState().plans.find((plan) => plan.id === other)!, { preferred: true });
    expect([server.plans.get(other)!.preferred, usePlan.getState().meta.preferred]).toEqual([true, false]);
    they.prefer(id);
    note('Mine');
    await autosave();
    // The server knew already that this one had lost the mark. Telling it again would undo what somebody else has done since.
    expect(server.state.saves.at(-1)!.is_preferred).toBeUndefined();
    expect([status(), server.plans.get(id)!.preferred, usePlan.getState().meta.preferred]).toEqual(['saved', true, true]);
  });

  it('is the one that was marked last, also when the save before got no answer', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    they.prefer(id);
    expect(await switchPlan(id)).toBe(true);
    await refreshPlans();
    note('Mine');
    server.state.after = (request) => (request === `PUT /plans/${id}` ? networkDown() : undefined);
    await save();
    expect(status()).toBe('failed');
    server.state.after = null;
    await describePlan(useCase.getState().plans.find((plan) => plan.id === other)!, { preferred: true });
    expect(usePlan.getState().meta.preferred).toBe(false);
    await describePlan(null, { preferred: true });
    await autosave();
    expect([status(), server.plans.get(id)!.preferred, usePlan.getState().meta.preferred]).toEqual(['saved', true, true]);
  });

  it('is not kept when the user takes the mark away while it is being stored', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    const mark = (preferred: boolean) => usePlan.setState((s) => ({ meta: { ...s.meta, preferred }, status: 'dirty' }));
    mark(true);
    const request = server.hold(`PUT /plans/${id}`);
    const saving = save();
    await request.arrived;
    mark(false);
    request.release();
    await saving;
    await autosave();
    expect([status(), server.plans.get(id)!.preferred, usePlan.getState().meta.preferred]).toEqual(['saved', false, false]);
  });

  it('can be marked here while shapes are being stored, right after the list said that another one is preferred', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    they.prefer(id);
    expect(await switchPlan(id)).toBe(true);
    await craniotomy();
    const upload = server.hold('POST /meshes/skull/versions');
    const saving = save();
    await upload.arrived;
    they.prefer(other);
    await refreshPlans();
    expect(usePlan.getState().meta.preferred).toBe(false);
    usePlan.setState((s) => ({ meta: { ...s.meta, preferred: true }, status: 'dirty' }));
    upload.release();
    await saving;
    await autosave();
    expect([status(), server.plans.get(id)!.preferred, usePlan.getState().meta.preferred]).toEqual(['saved', true, true]);
  });

  it.each([true, false])('keeps its mark when its creation got no answer (set by the user: %s, otherwise by somebody else)', async (starred) => {
    await open(server.anatomy('skull', 'Skull'));
    expect(await switchPlan(null)).toBe(true);
    note('Mine');
    if (starred) usePlan.setState((s) => ({ meta: { ...s.meta, preferred: true }, status: 'dirty' }));
    server.state.after = (request) => (request === 'POST /plans' ? networkDown() : undefined);
    await save();
    const { id } = [...server.plans.values()].at(-1)!;
    expect([status(), usePlan.getState().meta.id, server.plans.get(id)!.name]).toEqual(['failed', null, usePlan.getState().meta.name]);
    if (!starred) they.prefer(id);
    server.state.after = null;
    await autosave();
    expect([planId(), status(), server.plans.get(id)!.preferred, usePlan.getState().meta.preferred]).toEqual([id, 'saved', true, true]);
  });

  it.each([['never reached the server', 'before'], ['reached the server', 'after']] as const)('loses the mark that the user takes away, unless somebody gives it back after that (the save without an answer %s)', async (_what, lost) => {
    const id = await open(server.anatomy('skull', 'Skull'));
    they.prefer(id);
    expect(await switchPlan(id)).toBe(true);
    usePlan.setState((s) => ({ meta: { ...s.meta, preferred: false }, status: 'dirty' }));
    server.state[lost] = (request) => (request === `PUT /plans/${id}` ? networkDown() : undefined);
    await save();
    expect([status(), server.plans.get(id)!.preferred]).toEqual(['failed', lost === 'before']);
    server.state[lost] = null;
    they.prefer(id);
    await autosave();
    const isGivenBack = lost === 'after';
    expect([status(), useUi.getState().dialog, server.plans.get(id)!.preferred, usePlan.getState().meta.preferred]).toEqual(['saved', null, isGivenBack, isGivenBack]);
  });

  it.each([true, false])('is the one the user has marked, also when the answer to the save before was lost (sent as %s)', async (first) => {
    const id = await open(server.anatomy('skull', 'Skull'));
    const mark = (preferred: boolean) => usePlan.setState((s) => ({ meta: { ...s.meta, preferred }, status: 'dirty' }));
    note('Mine');
    mark(first);
    server.state.after = () => networkDown();
    await save();
    expect([status(), server.plans.get(id)!.preferred]).toEqual(['failed', first]);
    server.state.after = null;
    mark(!first);
    await autosave();
    expect([status(), server.plans.get(id)!.preferred, usePlan.getState().meta.preferred]).toEqual(['saved', !first, !first]);
  });
});

describe('a save that waits for another one', () => {
  it('does not begin when the first one ends with a question', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    await craniotomy();
    await save();
    they.save(id);
    note('Mine');
    const first = server.hold(`PUT /plans/${id}`);
    await vi.advanceTimersByTimeAsync(3000);
    await first.arrived;
    // The next opening is made while the answer is still on its way, and its autosave waits.
    const { version_id: open1 } = currentStage().objects[0];
    const cut = await addVersion('skull', shape('second opening'), { kind: 'simulated', label: 'Craniotomy', parent: open1 });
    const flap = await addMesh({ name: 'Second flap', structure: 'bone_flap', group: 'Simulation', color: '#eeeeee', opacity: 1, parentMeshId: 'skull', label: 'Craniotomy' }, shape('second flap'));
    changeStage('Craniotomy', (stage) => ({ ...stage, objects: [...stage.objects.map((o) => (o.mesh_id === 'skull' ? { ...o, version_id: cut } : o)), flap] }));
    await vi.advanceTimersByTimeAsync(3000);
    server.state.requests.length = 0;
    first.release();
    await autosave();
    expect(usePlan.getState().conflict).toEqual({ kind: 'changed' });
    // Nothing of the second one went to the plan that somebody else has changed.
    expect(writes()).toEqual([]);
    await saveAsBranch('Mine');
    expect(status()).toBe('saved');
    expect(opened(planId())).toEqual([['Skull', 'Bone flap', 'Second flap']]);
    expect(shown()).toEqual(['Skull', 'Bone flap', 'Second flap']);
  });
});

describe('a plan that only followed the case', () => {
  /** Another window has the same plan open, follows the same job, and stores the plan first. */
  async function followedElsewhere(): Promise<string> {
    const id = await open(server.anatomy('tumor', 'Tumor'));
    await api.meshes.addVersion('tumor', { kind: 'edited', label: 'Rebuilt from segmentation version 2', plan_id: null, parent_version_id: 'tumor-v1' }, shape('rebuilt') as never);
    await refreshImagery();
    expect(status()).toBe('dirty');
    they.save(id, (data) => ({ ...data, stages: data.stages.map((stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, version_id: server.meshes.get('tumor')!.current })) })) }));
    return id;
  }

  it('opens the newer version without a question when two windows followed one job', async () => {
    const id = await followedElsewhere();
    await autosave();
    expect(usePlan.getState()).toMatchObject({ status: 'saved', conflict: null, meta: { id, revision: 2 } });
    expect(useUi.getState().dialog).toBeNull();
    expect(server.versions.get(shownVersion('tumor')!)!.shape).toBe('rebuilt');
    expect(server.plans.get(id)!.revision).toBe(2);
  });

  it('asks as soon as something else was changed here', async () => {
    await followedElsewhere();
    note('Mine');
    await autosave();
    expect(usePlan.getState()).toMatchObject({ status: 'conflict', conflict: { kind: 'changed' } });
    expect(currentStage().notes).toBe('Mine');
  });

  it('asks when the change came first', async () => {
    const id = await open(server.anatomy('tumor', 'Tumor'));
    note('Mine');
    they.correct('tumor', 'theirs');
    await refreshImagery();
    they.save(id);
    await autosave();
    expect(usePlan.getState().conflict).toEqual({ kind: 'changed' });
  });

  it('asks when a change that was undone here can have reached the server before', async () => {
    const id = await open(server.anatomy('tumor', 'Tumor'));
    they.correct('tumor', 'theirs');
    await refreshImagery();
    note('Mine');
    server.state.after = (request) => (request === `PUT /plans/${id}` ? networkDown() : undefined);
    await save();
    expect([status(), storedData(id).stages[0].notes]).toEqual(['failed', 'Mine']);
    undo();
    they.save(id);
    server.state.after = null;
    await autosave();
    // The version that would open has the note that was taken back.
    expect([usePlan.getState().conflict, currentStage().notes]).toEqual([{ kind: 'changed' }, '']);
  });
});

it('counts an undo as a change of the user, also when it leads back to the plan as it was after following the case', async () => {
  await open(server.anatomy('skull', 'Skull'));
  they.correct('skull', 'theirs');
  await refreshImagery();
  note('Mine');
  await save();
  expect([status(), hasUnsaved()]).toEqual(['saved', false]);
  undo();
  server.state.archived = true;
  await save();
  expect(hasUnsaved()).toBe(true);
  expect(await leavePlan()).toBe(false);
  expect(asked.requests).toHaveLength(1);
});

describe('an answer that never came', () => {
  it('does not take the own save for that of somebody else', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    note('Mine');
    server.state.after = (request) => (request === `PUT /plans/${id}` ? networkDown() : undefined);
    await vi.advanceTimersByTimeAsync(3000);
    expect(status()).toBe('failed');
    expect(server.plans.get(id)!.revision).toBe(2);
    server.state.after = null;
    note('Mine, longer');
    await vi.advanceTimersByTimeAsync(60_000);
    expect([status(), useUi.getState().dialog, storedData(id).stages[0].notes, server.plans.get(id)!.revision]).toEqual(['saved', null, 'Mine, longer', 3]);
  });

  it.each([['reached the server', 'after'], ['never reached the server', 'before']] as const)('does not keep a change that was taken back when the save %s', async (_what, when) => {
    const id = await open(server.anatomy('skull', 'Skull'));
    note('First');
    await save();
    note('A mistake');
    server.state[when] = (request) => (request === `PUT /plans/${id}` ? networkDown() : undefined);
    await save();
    expect(status()).toBe('failed');
    undo();
    server.state[when] = null;
    await vi.advanceTimersByTimeAsync(60_000);
    expect([status(), currentStage().notes, storedData(id).stages[0].notes, useUi.getState().dialog]).toEqual(['saved', 'First', 'First', null]);
    expect(usePlan.getState().meta.revision).toBe(server.plans.get(id)!.revision);
  });

  it.each(['', ', also when the list of plans has it already'])('does not start a new plan twice%s', async (listed) => {
    server.anatomy('skull', 'Skull');
    await open(...server.list(null));
    expect(await switchPlan(null)).toBe(true);
    usePlan.setState((s) => ({ meta: { ...s.meta, name: 'Second plan' } }));
    note('Mine');
    server.state.after = (request) => (request === 'POST /plans' ? networkDown() : undefined);
    await vi.advanceTimersByTimeAsync(3000);
    expect([status(), usePlan.getState().meta.id]).toEqual(['failed', null]);
    server.state.after = null;
    if (listed) await refreshPlans();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(status()).toBe('saved');
    expect([...server.plans.values()].map((plan) => plan.name)).toEqual(['Plan 1', 'Second plan']);
    expect(storedData().stages[0].notes).toBe('Mine');
  });
});

it('stores a correction and undoes it while somebody else saves the plan, and asks once', async () => {
  const id = await open(server.anatomy('tumor', 'Tumor'));
  await commitCorrection('tumor', shape('smoothed'), 'Smooth');
  they.save(id);
  await autosave();
  expect(usePlan.getState().conflict).toEqual({ kind: 'changed' });
  undo();
  await autosave();
  expect(usePlan.getState().conflict).toEqual({ kind: 'changed' });
  await saveAsBranch('Mine');
  expect([status(), server.current('tumor'), findMesh('tumor')!.current_version.id]).toEqual(['saved', 'tumor', 'tumor-v1']);
});

describe('a plan of other coordinates', () => {
  /** The case as this window has it open, and as it is on the server since somebody else has chosen another reference series */
  const reference = (here: string, there = here): void => {
    useCase.setState((s) => ({ case: { ...s.case!, reference_series_id: here } }));
    server.state.reference = there;
  };
  const SAYS = 'Another reference series was chosen for this case after you opened it. Open the case again.';

  it('is not shown on the images of before, and nothing that is open is lost', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    reference('t1', 't2');
    note('Mine');
    expect(await goToPlan(other)).toBe(false);
    expect([planId(), currentStage().notes, status()]).toEqual([first, 'Mine', 'dirty']);
    expect(said).toEqual([`error: The plan was not opened (${SAYS})`]);
    await expect(readPlan(other)).rejects.toThrow(SAYS); // nor beside the open one
    reference('t2'); // the case was opened again
    expect(await goToPlan(other)).toBe(true);
    expect(planId()).toBe(other);
  });

  it('is not changed from here', async () => {
    const first = await open(server.anatomy('skull', 'Skull'));
    reference('t1');
    expect(await switchPlan(first)).toBe(true);
    note('Mine');
    await autosave();
    expect([status(), server.state.saves.at(-1)!.reference_series_id]).toEqual(['saved', 't1']);
    server.state.reference = 't2';
    note('Mine as well');
    await autosave();
    expect(usePlan.getState()).toMatchObject({ status: 'failed', saveError: SAYS, retrying: false });
    expect([currentStage().notes, storedData().stages[0].notes]).toEqual(['Mine as well', 'Mine']);
  });

  it('is not shown either after the server was asked what the person may do', async () => {
    // The plan that is open was deleted, another reference series was chosen, and a plan was made for that one.
    const first = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    they.removePlan(first);
    reference('t1', 't2');
    note('Mine');
    await autosave();
    expect(usePlan.getState().conflict).toEqual({ kind: 'deleted' });
    await leaveDeleted();
    expect(planId()).not.toBe(other);
    expect(said).toEqual([expect.stringContaining(`error: No other plan could be opened (${SAYS}`)]);

    said.length = 0;
    await checkAccess(); // as after a mask that was not saved
    expect(useCase.getState().case!.reference_series_id).toBe('t1');
    expect(await goToPlan(other)).toBe(false);
    expect(said).toEqual([`error: The plan was not opened (${SAYS})`]);
    // With the images at their new places, it fits
    await refreshImagery();
    expect(useCase.getState().case!.reference_series_id).toBe('t2');
    expect(await goToPlan(other)).toBe(true);
    expect(planId()).toBe(other);
  });
});
