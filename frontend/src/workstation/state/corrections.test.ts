import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api/client';
import type { Job, Segmentation } from '@/lib/api/types';
import { stageObject } from './anatomy';
import { findMesh, putMesh, refreshImagery, track, useCase } from './case';
import { currentSurfaceFor, takeCurrentSurface } from './objects';
import { baseVersion, canCorrect, commitCorrection } from './operations';
import { addMesh, addVersion, changePlan, changeStage, currentStage, isSimulated, planData, redo, undo, usePlan } from './plan';
import { insertStage } from './plan-data';
import { closeWindow, craniotomy, networkDown, note, open, otherPlan, shown, shownVersion, startWorking, status, storedData } from './saving.fixtures';
import { asked, ME, said, server, shape, THEM, they } from './stand-in.fixtures';
import { chooseCorrection, leavePlan, reloadPlan, save } from './sync';
import { useUi } from './ui';
import { switchPlan } from './workspace';

vi.mock('@/lib/api/client', async (original) => (await import('./stand-in.fixtures')).withStandIn(await original<typeof import('@/lib/api/client')>()));
vi.mock('../session', async (original) => (await import('./stand-in.fixtures')).withStandInSession(await original<typeof import('../session')>()));
vi.mock('@/components/ui', async (original) => (await import('./stand-in.fixtures')).withStandInUser(await original<typeof import('@/components/ui')>()));

beforeEach(startWorking);
afterEach(closeWindow);

const correct = (name: string, meshId = 'tumor') => commitCorrection(meshId, shape(name), 'Smooth');
/** What the plan has stored for a structure, by the name of the surface */
const storedShape = (meshId = 'tumor') => server.versions.get(storedData().stages.at(-1)!.objects.find((o) => o.mesh_id === meshId)!.version_id)?.shape;
const shownShape = (meshId = 'tumor') => server.versions.get(shownVersion(meshId)!)?.shape;
/** The answers of the server get lost from here on, or only that to one request. */
const loseAnswers = (request?: string): void => void (server.state.after = (name) => (!request || name === request ? networkDown() : undefined));
const hearAgain = (): void => void (server.state.after = server.state.before = null);
/** Everything is stored, and the case has what the plan shows. */
async function settled(name: string): Promise<void> {
  await save();
  expect([status(), usePlan.getState().saveError]).toEqual(['saved', null]);
  expect([shownShape(), storedShape(), server.current('tumor'), server.versions.get(baseVersion('tumor')!)?.shape]).toEqual([name, name, name, name]);
}

describe('a structure that was deleted from the case', () => {
  it('does not keep the plan from being saved when a stored correction of it is undone', async () => {
    const planId = await open(server.anatomy('tumor', 'Tumor'), server.anatomy('brain', 'Brain'));
    await correct('smoothed');
    await save();
    they.removeMesh('tumor');
    undo();
    note('Later work');
    await save();
    expect(status()).toBe('saved');
    expect(storedData(planId).stages[0].notes).toBe('Later work');
    // The plan goes on without it, as after every change of the case, and that is said.
    expect(shown()).toEqual(['Brain']);
    expect(said).toEqual(['warn: “Tumor” was deleted from the case (The plan goes on without it.)']);
  });

  it('does not keep the plan from being saved when a correction of it is still to be uploaded', async () => {
    const planId = await open(server.anatomy('tumor', 'Tumor'), server.anatomy('brain', 'Brain'));
    await correct('smoothed');
    note('Later work');
    they.removeMesh('tumor');
    await save();
    expect(status()).toBe('saved');
    expect(storedData(planId).stages[0].notes).toBe('Later work');
    expect(JSON.stringify(storedData(planId))).not.toContain('local-');
    expect(shown()).toEqual(['Brain']);
    // Nothing leads back to it either.
    while (undo());
    expect(shown()).toEqual(['Brain']);
    await save();
    expect(status()).toBe('saved');
  });

  it('leaves an operation in the plan that began with it', async () => {
    const planId = await open(server.anatomy('skull', 'Skull'));
    they.removeMesh('skull');
    await craniotomy();
    await save();
    expect(status()).toBe('saved');
    expect(shown()).toEqual(['Bone flap']);
    expect(storedData(planId).stages[0].operations).toHaveLength(1);
    expect(JSON.stringify(storedData(planId))).not.toContain('local-');
  });
});

describe('corrections by two people', () => {
  it('leaves a later correction by somebody else in place when an own one is undone', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await correct('mine');
    await save();
    they.correct('tumor', 'theirs');
    undo();
    await settled('theirs');
    expect(useUi.getState().dialog).toBeNull();
    // Neither redo nor undo brings back what was replaced.
    redo();
    await settled('theirs');
  });

  it('asks before an own correction that is redone replaces a later one, and does what is chosen', async () => {
    for (const mine of [false, true]) {
      closeWindow();
      startWorking();
      await open(server.anatomy('tumor', 'Tumor'));
      await correct('mine');
      await save();
      undo();
      await save();
      they.correct('tumor', 'theirs');
      redo();
      await save();
      expect(usePlan.getState()).toMatchObject({ status: 'conflict', conflict: { kind: 'correction', meshId: 'tumor' } });
      expect(useUi.getState().dialog).toBe('conflict');
      expect(server.current('tumor')).toBe('theirs');
      await chooseCorrection(mine);
      expect(useUi.getState().dialog).toBeNull();
      await settled(mine ? 'mine' : 'theirs');
      // What an own correction replaced is what undo leads back to.
      undo();
      await settled('theirs');
    }
  });

  it('asks before a correction replaces one that was unknown here', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    they.correct('tumor', 'theirs');
    await correct('mine');
    note('Later work');
    await save();
    expect(usePlan.getState()).toMatchObject({ status: 'conflict', conflict: { kind: 'correction', meshId: 'tumor' } });
    expect(server.current('tumor')).toBe('theirs');
    expect(server.state.requests.filter((r) => r.startsWith('PUT'))).toEqual([]);
    // Undo is an answer, too: nothing is left to decide.
    undo();
    undo();
    expect(usePlan.getState()).toMatchObject({ status: 'dirty', conflict: null });
    expect(useUi.getState().dialog).toBeNull();
    await settled('theirs');
  });

  it('never asks about an own correction that was undone, and does not bring it back', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await correct('first');
    await correct('second');
    await save();
    they.correct('tumor', 'theirs');
    await refreshImagery();
    await correct('third');
    await save();
    expect(server.current('tumor')).toBe('third');
    // Back to the first correction, which somebody else has overtaken since.
    undo();
    undo();
    await save();
    expect(usePlan.getState()).toMatchObject({ status: 'conflict', conflict: { kind: 'correction', meshId: 'tumor' } });
    expect(server.versions.get(findMesh('tumor')!.current_version.id)!.shape).toBe('theirs');
    await chooseCorrection(false);
    await settled('theirs');
  });

  it('says so when an own correction that was stored is replaced', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await correct('mine');
    await save();
    they.correct('tumor', 'theirs');
    await refreshImagery();
    expect(said).toEqual(['warn: “Tumor” was changed by Dr. Lund (The plan shows that surface now. Your correction is still in the list of versions of the structure.)']);
    await settled('theirs');
  });

  it('says that a surface was built again when a job from here has led back to an earlier one', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await correct('mine');
    await save();
    // The mask is the same as at first, and so is the surface that is built from it.
    await api.meshes.restore('tumor', 'tumor-v1');
    const job = { id: 'job', case_id: 'case', kind: 'mesh', status: 'done', result: { mesh_id: 'tumor', mesh_version_id: 'tumor-v1', replaced_correction: 2 } } as unknown as Job;
    server.jobs.set('job', job);
    await track(job);
    expect(said).toEqual(['warn: “Tumor” was built again (The plan shows that surface now. Your correction is still in the list of versions of the structure.)']);
    await settled('tumor');
    // The job is over. When somebody chooses that surface once more, nobody has built it.
    said.length = 0;
    await correct('mine');
    await save();
    they.restore('tumor', 'tumor-v1');
    await refreshImagery();
    expect(said).toEqual(['warn: “Tumor” was changed elsewhere (The plan shows that surface now. Your correction is still in the list of versions of the structure.)']);
    await settled('tumor');
    // What another job has built says nothing about a surface that somebody else chooses.
    said.length = 0;
    await correct('mine');
    await save();
    they.correct('tumor', 'theirs');
    await refreshImagery();
    expect(said).toEqual(['warn: “Tumor” was changed by Dr. Lund (The plan shows that surface now. Your correction is still in the list of versions of the structure.)']);
  });

  it('says so when somebody chooses another surface of the same person instead, and nothing when that person has just made it', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await correct('first');
    await save();
    await correct('second');
    await save();
    const second = shownVersion('tumor')!;
    undo();
    await settled('first');
    they.restore('tumor', second);
    await refreshImagery();
    await settled('second');
    expect(said).toEqual(['warn: “Tumor” was changed elsewhere (The plan shows that surface now. Your correction is still in the list of versions of the structure.)']);
    said.length = 0;
    await correct('third');
    await save();
    await api.meshes.addVersion('tumor', { kind: 'edited', label: 'Rebuilt from segmentation version 2', plan_id: null, parent_version_id: 'tumor-v1' }, shape('rebuilt') as never);
    await refreshImagery();
    await settled('rebuilt');
    expect(said).toEqual([]);
  });

  describe('of a structure that a step has locked', () => {
    const lock = (locked = true): void => changeStage('Lock', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, locked } : o)) }));
    const KEEPS = (why: string) => `This plan goes on showing the earlier surface. ${why} and choose “Use the current surface” to take the new one.`;

    it('do not change the plan, which says why and how to take the new surface', async () => {
      await open(server.anatomy('tumor', 'Tumor'));
      await correct('mine');
      lock();
      await settled('mine');
      they.correct('tumor', 'theirs');
      await refreshImagery();
      expect(said).toEqual([`warn: “Tumor” was changed by Dr. Lund (${KEEPS('This structure is locked in this step. Unlock it')})`]);
      await save();
      // The case has the other surface, and nobody asks about it: the plan no longer corrects the case.
      expect([status(), shownShape(), storedShape(), server.current('tumor'), useUi.getState().dialog]).toEqual(['saved', 'mine', 'mine', 'theirs', null]);
      expect(currentSurfaceFor('tumor')).toEqual({ from: shownVersion('tumor'), to: findMesh('tumor')!.current_version.id });
      lock(false);
      await takeCurrentSurface('tumor');
      await save();
      expect([shownShape(), storedShape(), server.current('tumor')]).toEqual(['theirs', 'theirs', 'theirs']);
    });

    it('do not change its other steps either, nor what undo leads back to', async () => {
      await open(server.anatomy('tumor', 'Tumor'));
      const first = currentStage().id;
      lock();
      changePlan('Add step', (document) => ({ ...document, data: insertStage(document.data, first, 'Later', 'custom') }));
      lock(false);
      await save();
      they.correct('tumor', 'theirs');
      await refreshImagery();
      expect(said).toEqual([`warn: “Tumor” was changed by Dr. Lund (${KEEPS(`This structure is locked in the step “${planData().stages.find((stage) => stage.id === first)!.name}”. Unlock it there`)})`]);
      expect(planData().stages.map((stage) => stage.objects[0].version_id)).toEqual(['tumor-v1', 'tumor-v1']);
      undo();
      undo();
      expect(planData().stages.map((stage) => stage.objects[0].version_id)).toEqual(['tumor-v1']);
    });

    describe('and that is built again from its images', () => {
      /** What the server says of a surface that was built while its series lay this far to the side. The stand-in knows no images. */
      const builtAt = (x: number) => ({ built_from: { series_id: 'ct', to_world: [[1, 0, 0, x], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] } });
      const build = (id: string, x: number, by = THEM): void => {
        const { current_version: was, ...mesh } = findMesh('tumor')!;
        putMesh({ ...mesh, current_version: { ...was, id, number: was.number + 1, parent_version_id: was.id, quality: builtAt(x), created_by: by }, reconstruction_ids: [...mesh.reconstruction_ids, id], updated_at: server.stamp() });
      };
      const shows = () => planData().stages.map((stage) => stage.objects[0].version_id);
      /** The first surface was built where the images lay when the case was opened. */
      const first = (): void => {
        const { original_version: was, current_version: now, ...mesh } = findMesh('tumor')!;
        const original = { ...was, quality: builtAt(0) };
        putMesh({ ...mesh, original_version: original, current_version: now.id === was.id ? original : now });
      };
      beforeEach(async () => {
        await open(server.anatomy('tumor', 'Tumor'));
        first();
      });

      it('do not change the plan as long as its series lies where it did', () => {
        lock();
        build('tumor-v2', 1e-9);
        expect([shows(), said]).toEqual([['tumor-v1'], [`warn: “Tumor” was changed by Dr. Lund (${KEEPS('This structure is locked in this step. Unlock it')})`]]);
      });

      it('change the plan once its series lies elsewhere: nothing would say that the surface was left behind', () => {
        changePlan('Add step', (document) => ({ ...document, data: insertStage(document.data, currentStage().id, 'Later', 'custom') }));
        lock();
        build('tumor-v2', 30);
        expect([shows(), said]).toEqual([['tumor-v2', 'tumor-v2'], ['warn: “Tumor” was changed by Dr. Lund (The plan shows that surface now.)']]);
        undo();
        undo();
        expect(shows()).toEqual(['tumor-v2']);
        // The lock did not hold, so this is said to the person as well who has built the surface.
        lock();
        said.length = 0;
        build('tumor-v3', 60, ME);
        expect([shows(), said]).toEqual([['tumor-v3'], ['warn: “Tumor” was changed by Dr. Reed (The plan shows that surface now.)']]);
      });

      it.each([0, 30])('do the same when it was built again before and the plan kept the first surface, with its series %i mm to the side now', (x) => {
        lock();
        build('tumor-v2', 0);
        said.length = 0;
        build('tumor-v3', x);
        expect(shows()).toEqual([x ? 'tumor-v3' : 'tumor-v1']);
        expect(said).toEqual(x ? ['warn: “Tumor” was changed by Dr. Lund (The plan shows that surface now.)'] : []);
      });

      it.each([0, 30])('do the same when it was corrected by hand in the plan, with its series %i mm to the side now', async (x) => {
        await correct('by hand');
        lock();
        await save();
        first();
        const own = shownVersion('tumor')!;
        build('tumor-v3', x, ME);
        expect([shows(), usePlan.getState().document.corrected]).toEqual([[x ? 'tumor-v3' : own], {}]);
        expect(said).toEqual([`warn: “Tumor” was changed by Dr. Reed (${x ? 'The plan shows that surface now. Your correction is still in the list of versions of the structure.' : KEEPS('This structure is locked in this step. Unlock it')})`]);
      });

      it.each([0, 30])('do the same when several came at once and nothing here knows all versions, with its series %i mm to the side now', (x) => {
        const correctedTo = (id: string, parent: string, to: number): void => {
          const mesh = findMesh('tumor')!;
          useCase.setState({ series: [{ id: 'ct', warnings: [], to_world: builtAt(to).built_from.to_world }] as never });
          putMesh({ ...mesh, left_behind: false, current_version: { ...mesh.current_version, id, number: mesh.current_version.number + 2, parent_version_id: parent, quality: {}, created_by: THEM }, updated_at: server.stamp() });
        };
        correctedTo('tumor-v3', 'tumor-v2', 0);
        lock();
        said.length = 0;
        correctedTo('tumor-v5', 'tumor-v4', x);
        expect(shows()).toEqual([x ? 'tumor-v5' : 'tumor-v3']);
        expect(said).toEqual([`warn: “Tumor” was changed by Dr. Lund (${x ? 'The plan shows that surface now.' : KEEPS('This structure is locked in this step. Unlock it')})`]);
      });

      it.each([0, 30])('leave a correction that is not stored yet, with its series %i mm to the side now: what becomes of it is asked with the next save', async (x) => {
        await correct('by hand');
        lock();
        const own = shownVersion('tumor')!;
        build('tumor-v3', x);
        // Nothing is said that does not hold: there is no surface to take, and the plan shows none of the two others.
        expect([shows(), usePlan.getState().document.corrected, said, currentSurfaceFor('tumor')]).toEqual([[own], { tumor: own }, [], null]);
      });
    });
  });

  it('takes back a note and nothing else after the surface was built again from its mask', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await correct('by hand');
    note('A note');
    await save();
    await api.meshes.addVersion('tumor', { kind: 'edited', label: 'Rebuilt from segmentation version 2', plan_id: null, parent_version_id: 'tumor-v1' }, shape('rebuilt') as never);
    await refreshImagery();
    await settled('rebuilt');
    undo();
    expect(currentStage().notes).toBe('');
    await settled('rebuilt');
    undo();
    await settled('rebuilt');
    redo();
    redo();
    expect(currentStage().notes).toBe('A note');
    await settled('rebuilt');
  });

  it('stores an earlier correction that an operation began with without making it the reconstruction', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await correct('mine');
    const began = shownVersion('tumor')!;
    const cut = await addVersion('tumor', shape('resected'), { kind: 'simulated', label: 'Resection', parent: began });
    changeStage('Resection', (stage) => ({
      ...stage, objects: stage.objects.map((o) => ({ ...o, version_id: cut })),
      operations: [{ id: 'op', type: 'carve', label: 'Resection', at: '', params: {}, metrics: [], changes: [{ mesh_id: 'tumor', before_version_id: began, after_version_id: cut }] }],
    }));
    they.correct('tumor', 'theirs');
    await save();
    await chooseCorrection(false);
    expect(status()).toBe('saved');
    expect(server.current('tumor')).toBe('theirs');
    const [{ before_version_id: before }] = storedData().stages[0].operations[0].changes;
    expect(server.versions.get(before!)).toMatchObject({ shape: 'mine', kind: 'simulated' });
  });
});

describe('answers that get lost', () => {
  it('takes a correction back whose upload got no answer', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await correct('smoothed');
    loseAnswers('POST /meshes/tumor/versions');
    await save();
    expect(status()).toBe('failed');
    expect(server.current('tumor')).toBe('smoothed');
    undo();
    hearAgain();
    await settled('tumor');
    redo();
    await settled('smoothed');
  });

  it('tells the case again when the answer to a restored version was lost', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await correct('smoothed');
    await save();
    undo();
    loseAnswers('POST /meshes/tumor/restore');
    await save();
    expect([status(), server.current('tumor')]).toEqual(['failed', 'tumor']);
    redo();
    hearAgain();
    await settled('smoothed');
  });

  it('goes back to the first of two corrections when the connection was lost with the second', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await correct('first');
    await save();
    await correct('second');
    let uploaded = false;
    server.state.before = (request) => {
      if (uploaded) return networkDown();
      uploaded = request === 'POST /meshes/tumor/versions';
      return undefined;
    };
    await save();
    expect([status(), server.current('tumor')]).toEqual(['failed', 'second']);
    undo();
    hearAgain();
    await settled('first');
    expect(isSimulated(currentStage().objects[0])).toBe(false);
    expect(canCorrect(currentStage().objects[0])).toBe(true);
  });

  it('knows what somebody else does later from what an own request without an answer had asked for', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await correct('first');
    await save();
    undo();
    server.state.before = (request) => (request === 'POST /meshes/tumor/restore' ? networkDown() : undefined);
    await save();
    expect(status()).toBe('failed');
    hearAgain();
    await settled('tumor');
    await correct('second');
    await save();
    they.restore('tumor', 'tumor-v1');
    await correct('third');
    await save();
    expect(usePlan.getState()).toMatchObject({ status: 'conflict', conflict: { kind: 'correction', meshId: 'tumor' } });
    expect(server.current('tumor')).toBe('tumor');
  });

  it('does not take the own correction for that of somebody else', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await correct('smoothed');
    loseAnswers('POST /meshes/tumor/versions');
    await save();
    hearAgain();
    await settled('smoothed');
    expect([said, useUi.getState().dialog]).toEqual([[], null]);
    // It is in the case once.
    expect([...server.versions.values()].map((version) => version.shape)).toEqual(['tumor', 'smoothed']);
  });

  it('does not bring an undone correction back with a list that was read while it was uploaded', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    await correct('smoothed');
    const upload = server.hold('POST /meshes/tumor/versions', 'after');
    const saving = save();
    await upload.arrived;
    undo();
    // A job ends, and the case is read again.
    await refreshImagery();
    expect(shownVersion('tumor')).toBe('tumor-v1');
    upload.release();
    await saving;
    await settled('tumor');
    expect(isSimulated(currentStage().objects[0])).toBe(false);
  });
});

describe('changes that are discarded', () => {
  it('takes a correction back that had reached the case when another version of the plan is opened', async () => {
    const planId = await open(server.anatomy('tumor', 'Tumor'));
    await correct('smoothed');
    they.save(planId, (data) => ({ ...data, stages: data.stages.map((stage) => ({ ...stage, notes: 'Theirs' })) }));
    await save();
    expect([status(), server.current('tumor')]).toEqual(['conflict', 'smoothed']);
    await reloadPlan();
    expect([status(), currentStage().notes, shownVersion('tumor'), server.current('tumor')]).toEqual(['saved', 'Theirs', 'tumor-v1', 'tumor']);
    expect(baseVersion('tumor')).toBe('tumor-v1');
  });

  it('takes a correction back that had reached the case when the user discards the changes', async () => {
    const planId = await open(server.anatomy('tumor', 'Tumor'));
    await correct('stored');
    await save();
    await correct('given up');
    server.state.before = (request) => (request === `PUT /plans/${planId}` ? networkDown() : undefined);
    asked.answer = true;
    expect(await leavePlan()).toBe(true);
    // The plan as it is stored has the first one.
    expect(server.current('tumor')).toBe('stored');
    // Nothing of what was given up is stored later by itself.
    hearAgain();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(server.current('tumor')).toBe('stored');
  });

  it('takes a correction back that had reached the case when its plan was deleted by somebody else and the user discards the rest', async () => {
    const first = await open(server.anatomy('tumor', 'Tumor'));
    const other = await otherPlan();
    await correct('stored');
    await save();
    await correct('given up');
    they.removePlan(first);
    await save();
    expect([status(), server.current('tumor')]).toEqual(['conflict', 'given up']);
    expect(await switchPlan(other, undefined, { discard: true })).toBe(true);
    // What the plan had stored is the reconstruction of the case, and stays that without the plan.
    expect(server.current('tumor')).toBe('stored');
  });

  it('leaves the correction of somebody else alone, and says when one cannot be taken back', async () => {
    const planId = await open(server.anatomy('tumor', 'Tumor'), server.anatomy('brain', 'Brain'));
    await correct('mine');
    await correct('mine too', 'brain');
    they.save(planId);
    note('Mine');
    await save();
    expect(status()).toBe('conflict');
    they.correct('tumor', 'theirs');
    server.state.before = (request) => (request === 'POST /meshes/brain/restore' ? networkDown() : undefined);
    await reloadPlan();
    expect([server.current('tumor'), server.current('brain')]).toEqual(['theirs', 'mine too']);
    expect(said).toContain('warn: The case keeps your correction of “Brain” (It was stored before the changes were discarded and could not be taken back now. The earlier surface is still in the list of versions.)');
  });
});

describe('what was approved', () => {
  it.each([['its segmentation', null], ['the surface itself', '2026-01-05T09:00:00Z']])('does not hold for a surface that was corrected since: %s', async (_what, reviewed_at) => {
    const by = reviewed_at ? { full_name: 'Dr. Reed', id: 'me' } : null;
    await open({ ...server.anatomy('tumor', 'Tumor'), segmentation_id: 'mask', review_status: 'approved', reviewed_by: by, reviewed_at });
    useCase.setState({ segmentations: [{ id: 'mask', mesh_id: 'tumor', mesh_outdated: false, review_status: 'approved' } as Segmentation] });
    await correct('smoothed');
    // The server stores the correction, but cannot be asked for the exact record any more.
    server.state.before = (request) => (request === 'GET /meshes/tumor' && server.current('tumor') === 'smoothed' ? networkDown() : undefined);
    await save();
    expect([shownShape(), server.current('tumor')]).toEqual(['smoothed', 'smoothed']);
    expect(findMesh('tumor')).toMatchObject({ current_version: { id: shownVersion('tumor') }, review_status: 'unreviewed', changed_since_review: true, reviewed_by: null, reviewed_at: null });
  });
  it('is nothing in a structure that has no review', async () => {
    await open({ ...server.anatomy('tumor', 'Tumor'), origin: 'imported' });
    await correct('smoothed');
    server.state.before = (request) => (request === 'GET /meshes/tumor' && server.current('tumor') === 'smoothed' ? networkDown() : undefined);
    await save();
    expect(findMesh('tumor')).toMatchObject({ current_version: { id: shownVersion('tumor') }, review_status: null });
  });
});

describe('what a structure is called', () => {
  it('does not call a correction simulated that is not the current one of the case any more', async () => {
    const first = await open(server.anatomy('tumor', 'Tumor'));
    await correct('in the first plan');
    await save();
    const second = await otherPlan();
    expect(await switchPlan(second)).toBe(true);
    await correct('in the second plan');
    await save();
    expect(await switchPlan(first)).toBe(true);
    const [object] = currentStage().objects;
    expect(server.versions.get(object.version_id)!.shape).toBe('in the first plan');
    expect(isSimulated(object)).toBe(false);
    // Opening it was no change of the plan, and the case keeps what the second plan made of it.
    expect([status(), server.current('tumor')]).toEqual(['saved', 'in the second plan']);
  });

  it('knows a correction that was made since the case was opened when a plan is opened that shows it', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    const other = await otherPlan();
    const theirs = they.correct('tumor', 'theirs');
    they.save(other, (data) => ({ ...data, stages: data.stages.map((stage) => ({ ...stage, objects: [stageObject(server.mesh('tumor'))] })) }));
    expect(await switchPlan(other)).toBe(true);
    expect([shownVersion('tumor'), findMesh('tumor')!.current_version.id, baseVersion('tumor')]).toEqual([theirs, theirs, theirs]);
    expect([isSimulated(currentStage().objects[0]), canCorrect(currentStage().objects[0])]).toEqual([false, true]);
  });

  it('knows an earlier correction by somebody else from the list of structures alone', async () => {
    await open(server.anatomy('tumor', 'Tumor'));
    const other = await otherPlan();
    const theirs = they.correct('tumor', 'theirs');
    they.save(other, (data) => ({ ...data, stages: data.stages.map((stage) => ({ ...stage, objects: [stageObject(server.mesh('tumor'))] })) }));
    they.correct('tumor', 'theirs, once more');
    // Whatever else is asked gets no answer.
    server.state.before = (request) => (/^GET \/(plans\/.*|meshes)$/.test(request) ? undefined : networkDown());
    expect(await switchPlan(other)).toBe(true);
    expect([shownVersion('tumor'), isSimulated(currentStage().objects[0])]).toEqual([theirs, false]);
  });

  it('still calls a surgical step simulated', async () => {
    await open(server.anatomy('skull', 'Skull'));
    await craniotomy();
    const now = () => currentStage().objects.map((object) => isSimulated(object));
    expect(now()).toEqual([true, true]);
    await save();
    expect(now()).toEqual([true, true]);
  });
});

it.each([['is stored', null], ['is taken back with a message when that fails', networkDown()]] as const)('gives a new object another name while it is on its way to the server: that %s', async (_what, failure) => {
  await open(server.anatomy('skull', 'Skull'));
  await craniotomy();
  const upload = server.hold('POST /meshes');
  const saving = save();
  await upload.arrived;
  putMesh({ ...useCase.getState().meshes.find((mesh) => mesh.name === 'Bone flap')!, name: 'Left flap', group: 'Flaps' });
  server.state.before = (request) => (failure && request.startsWith('PATCH') ? failure : undefined);
  upload.release();
  await saving;
  expect(status()).toBe('saved');
  const { id, name, group } = useCase.getState().meshes.find((mesh) => mesh.parent_mesh_id === 'skull')!;
  const stored = server.mesh(id);
  expect([[name, group], [stored.name, stored.group]]).toEqual(failure ? [['Bone flap', 'Simulation'], ['Bone flap', 'Simulation']] : [['Left flap', 'Flaps'], ['Left flap', 'Flaps']]);
  expect(said).toEqual(failure ? ['error: The new name of “Bone flap” was not saved (The server cannot be reached. Check the connection.)'] : []);
});

it('shows a separated part and what is left of its structure together while they are being stored', async () => {
  await open(server.anatomy('tumor', 'Tumor'), server.anatomy('skull', 'Skull'));
  const rest = await addVersion('tumor', shape('rest'), { kind: 'simulated', label: 'Separate', parent: 'tumor-v1' });
  const part = await addMesh({ name: 'Part', structure: 'tumor', group: 'Simulation', color: '#eeeeee', opacity: 1, parentMeshId: 'tumor', label: 'Separate' }, shape('part'));
  changeStage('Separate', (stage) => ({ ...stage, objects: [...stage.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, version_id: rest } : o)), part] }));
  const moved = await addVersion('skull', shape('opened'), { kind: 'simulated', label: 'Craniotomy', parent: 'skull-v1' });
  changeStage('Craniotomy', (stage) => ({ ...stage, objects: stage.objects.map((o) => (o.mesh_id === 'skull' ? { ...o, version_id: moved } : o)) }));
  // Whoever adds up the parts of the tumor finds each of them, whatever has been stored so far.
  const seen: string[] = [];
  const parts = () => useCase.getState().meshes.filter((mesh) => mesh.parent_mesh_id === 'tumor');
  const look = () => void seen.push(currentStage().objects.some((o) => o.mesh_id === parts()[0].id) ? 'together' : 'apart');
  server.state.before = look;
  const stop = usePlan.subscribe(look);
  await save();
  stop();
  expect(status()).toBe('saved');
  expect(seen.length).toBeGreaterThan(5);
  expect(new Set(seen)).toEqual(new Set(['together']));
});

describe('a surface that the owner keeps for themselves while a colleague has corrected it', () => {
  const CASE_KEEPS = 'warn: The case keeps your correction of “Tumor” (Only the owner of the case may change this surface. You had undone the correction after it was stored. The plan shows the surface as it was before.)';
  const question = { kind: 'correction', meshId: 'tumor' };
  const inStep = () => currentStage().objects.find((o) => o.mesh_id === 'tumor')!;
  beforeEach(async () => {
    await open(server.anatomy('tumor', 'Tumor'));
  });

  it('is asked about once, and the plan without the correction is stored', async () => {
    note('Before');
    await correct('mine');
    note('After');
    they.reserve('tumor');
    await save();
    expect([status(), usePlan.getState().conflict, useUi.getState().dialog, usePlan.getState().saveError]).toEqual(['conflict', question, 'conflict', '“Tumor” cannot get your correction. Only the owner of the case may change this surface.']);
    await chooseCorrection(false);
    await settled('tumor');
    expect([storedData().stages[0].notes, useUi.getState().dialog, usePlan.getState().document.corrected]).toEqual(['After', null, {}]);
    // Undo leads to no state that would ask for it again.
    for (let i = 0; i < 3; i++) undo();
    await save();
    redo();
    redo();
    await save();
    expect([status(), shownShape(), server.current('tumor'), said]).toEqual(['saved', 'tumor', 'tumor', []]);
  });

  it('stays as it is when the plan goes on with the corrected shape as its own', async () => {
    await correct('first');
    await correct('mine');
    they.reserve('tumor');
    await save();
    await chooseCorrection('here');
    expect([status(), server.current('tumor'), storedShape(), shownShape(), isSimulated(inStep()), canCorrect(inStep())]).toEqual(['saved', 'tumor', 'mine', 'mine', true, false]);
    // The state before shows the other shape that was made here. Nothing of it is a correction of the case either.
    undo();
    await save();
    expect([status(), server.current('tumor'), storedShape(), said]).toEqual(['saved', 'tumor', 'first', []]);
    undo();
    await settled('tumor');
  });

  it('is asked about without a request when the case has told that before', async () => {
    await correct('mine');
    they.reserve('tumor');
    await refreshImagery();
    server.state.requests.length = 0;
    await save();
    expect([status(), usePlan.getState().conflict, server.state.requests]).toEqual(['conflict', question, []]);
    // The owner has thought better of it: there is nothing to decide any more.
    they.reserve('tumor', false);
    await refreshImagery();
    expect([useUi.getState().dialog, usePlan.getState().conflict]).toEqual([null, null]);
    await settled('mine');
  });

  it('keeps a correction that was stored, when it is undone afterwards', async () => {
    await correct('mine');
    await save();
    they.reserve('tumor');
    undo();
    note('Goes on');
    await save();
    expect([status(), storedData().stages[0].notes, storedShape(), server.current('tumor'), said]).toEqual(['saved', 'Goes on', 'tumor', 'mine', [CASE_KEEPS]]);
    note('And on');
    await save();
    expect([status(), said.length]).toEqual(['saved', 1]);
  });

  it('does not get a correction back that was undone and is done again', async () => {
    await correct('mine');
    await save();
    undo();
    await save();
    expect(server.current('tumor')).toBe('tumor');
    they.reserve('tumor');
    redo();
    await save();
    // The shape is among the versions of the structure, so there is nothing to decide.
    expect([status(), storedShape(), server.current('tumor'), isSimulated(inStep())]).toEqual(['saved', 'mine', 'tumor', false]);
    expect(said).toEqual(['warn: The case keeps the earlier surface of “Tumor” (Only the owner of the case may change this surface. The plan goes on showing your correction.)']);
  });

  it('is named when the changes are discarded and the case keeps the correction', async () => {
    await correct('mine');
    server.state.before = (request) => (request.startsWith('PUT ') ? networkDown() : undefined);
    await save();
    expect([status(), server.current('tumor')]).toEqual(['failed', 'mine']);
    they.reserve('tumor');
    asked.answer = true;
    expect(await leavePlan()).toBe(true);
    expect(said).toEqual(['warn: The case keeps your correction of “Tumor” (It was stored before the changes were discarded and could not be taken back now. The earlier surface is still in the list of versions.)']);
  });
});
