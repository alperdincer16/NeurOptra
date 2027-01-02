/** Answers that arrive after their case was left: nothing of it comes into the case that is open then. */
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api/client';
import type { Job, Segmentation } from '@/lib/api/types';
import { markupOf, wordsOf } from '../panels/panel.fixtures';
import { Workstation } from '../workstation';
import { checkAccess, refreshImagery, refreshPlans, useCase } from './case';
import { currentStage, usePlan } from './plan';
import { putAnswer } from './masks';
import { deletePlan, goToPlan, newPlan, restoreRevision } from './plans';
import { closeWindow, craniotomy, networkDown, note, openWindow, planId, shown, status, storedData } from './saving.fixtures';
import { asked, said, server, they } from './stand-in.fixtures';
import { ensureStored, reloadPlan, save } from './sync';
import { tractLines, useTracts } from './tracts';
import { openWorkspace, storeThumbnail } from './workspace';

vi.mock('@/lib/api/client', async (original) => (await import('./stand-in.fixtures')).withStandIn(await original<typeof import('@/lib/api/client')>()));
vi.mock('../session', async (original) => (await import('./stand-in.fixtures')).withStandInSession(await original<typeof import('../session')>()));
vi.mock('@/components/ui', async (original) => (await import('./stand-in.fixtures')).withStandInUser(await original<typeof import('@/components/ui')>()));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => undefined }) }));

beforeEach(openWindow);
afterEach(closeWindow);

type Close = () => Promise<void>;
const enter = (id = server.state.caseId): Promise<Close> => openWorkspace(id, null, 'surgeon', new AbortController().signal);
/** From here on the server answers about another case, with one structure. */
function otherCase(): void {
  [server.meshes, server.versions, server.plans].forEach((stored) => stored.clear());
  server.state.caseId = 'other';
  server.anatomy('tumor', 'Tumor');
}
/** What is open, in names */
const here = () => ({ case: useCase.getState().case?.id, meshes: useCase.getState().meshes.map((mesh) => mesh.name), plans: useCase.getState().plans.map((plan) => plan.case_id), shown: shown() });
const OTHER = { case: 'other', meshes: ['Tumor'], plans: [], shown: ['Tumor'] };
const writes = () => server.state.requests.filter((request) => !request.startsWith('GET'));
/** Long enough for everything that waits, and for saving by itself */
const settle = () => vi.advanceTimersByTimeAsync(30_000);

describe('a case that is left while it is being opened', () => {
  /** The person goes back while this request of the first case has no answer yet. */
  async function leaveWhile(request: string): Promise<() => void> {
    const { arrived, release } = server.hold(request, 'after');
    const first = new AbortController();
    const opening = openWorkspace('case', null, 'surgeon', first.signal);
    await arrived;
    first.abort();
    void opening.then((close) => close());
    return release;
  }

  it.each(['GET /cases', 'GET /meshes', 'GET /plans'])('does not take the place of the next one when the answer to %s is late', async (request) => {
    server.anatomy('skull', 'Skull');
    const answer = await leaveWhile(request);
    otherCase();
    const close = await enter();
    expect(here()).toEqual(OTHER);
    answer();
    await settle();
    expect(here()).toEqual(OTHER);
    note('Mine');
    await settle();
    expect(writes()).toEqual(['POST /plans']);
    expect(storedData().stages.map((stage) => [stage.notes, stage.objects.map((o) => o.mesh_id)])).toEqual([['Mine', ['tumor']]]);
    await close();
    expect(said).toEqual([]);
  });

  it('leaves the stored plan of the next one as it is', async () => {
    otherCase();
    const close = await enter();
    note('Theirs');
    await save();
    const id = planId();
    await close();
    const stored = [server.meshes, server.versions, server.plans].map((map) => [map, [...map]] as const);
    stored.forEach(([map]) => map.clear());
    server.state.caseId = 'case';
    const answer = await leaveWhile('GET /plans');
    for (const [map, entries] of stored) for (const [key, value] of entries) (map as Map<string, unknown>).set(key, value);
    server.state.caseId = 'other';
    const closeAgain = await enter();
    answer();
    await settle();
    expect({ ...here(), plan: [planId(), currentStage().notes, status()] }).toEqual({ ...OTHER, plans: ['other'], plan: [id, 'Theirs', 'saved'] });
    note('Mine');
    await settle();
    expect(storedData(id).stages.map((stage) => [stage.notes, stage.objects.map((o) => o.mesh_id)])).toEqual([['Mine', ['tumor']]]);
    await closeAgain();
    expect(said).toEqual([]);
  });

  it('takes nothing of what was done in the same case when it is opened again', async () => {
    server.anatomy('skull', 'Skull');
    const answer = await leaveWhile('GET /plans');
    const close = await enter();
    await craniotomy();
    await settle();
    const id = planId();
    answer();
    await settle();
    expect(shown()).toEqual(['Skull', 'Bone flap']);
    expect(storedData(id).stages[0].objects).toHaveLength(2);
    await close();
    expect(said).toEqual([]);
  });

  describe('with a job that is still running', () => {
    const JOB = { id: 'job', case_id: 'case', kind: 'mesh', status: 'running' } as unknown as Job;
    /** The case has a plan, which is loaded after everything else. */
    const begun = () => they.createPlan('Plan 1', { schema: 1, stages: [], active_stage_id: null, viewpoints: [], critical_mesh_ids: [] });
    /** How often the server is asked about the job in ten seconds */
    async function askedFor(): Promise<number> {
      server.state.requests.length = 0;
      await vi.advanceTimersByTimeAsync(10_000);
      return server.state.requests.filter((request) => request === 'GET /jobs/job').length;
    }
    /** The job ends, and somebody has deleted the tumor since. */
    async function ends(): Promise<void> {
      they.removeMesh('tumor');
      server.jobs.set('job', { ...JOB, status: 'done' });
      await vi.advanceTimersByTimeAsync(5000);
    }
    beforeEach(() => {
      server.anatomy('skull', 'Skull');
      server.anatomy('tumor', 'Tumor');
      server.jobs.set('job', JOB);
      vi.spyOn(api.cases, 'jobs').mockImplementation(async () => [JOB] as never);
    });
    afterEach(() => vi.mocked(api.cases.jobs).mockRestore());

    it('does not follow it on the next page', async () => {
      const answer = await leaveWhile(`GET /plans/${begun().id}`);
      answer();
      await vi.advanceTimersByTimeAsync(5000);
      expect([useCase.getState().case, await askedFor()]).toEqual([null, 0]);
      await ends();
      expect(said).toEqual([]);
    });

    it('does not follow it when its plan could not be loaded', async () => {
      const { id } = begun();
      server.state.before = (request) => (request === `GET /plans/${id}` ? networkDown() : undefined);
      await enter();
      await vi.advanceTimersByTimeAsync(2000);
      expect(useCase.getState()).toMatchObject({ status: 'error', error: 'The server cannot be reached. Check the connection.', case: null });
      expect(await askedFor()).toBe(0);
    });

    it('is asked about it once, however often it was opened', async () => {
      for (let i = 0; i < 2; i++) await (await enter())();
      const close = await enter();
      await vi.advanceTimersByTimeAsync(2000); // what had asked already hears the answer
      expect(await askedFor()).toBe(10);
      server.state.requests.length = 0;
      await ends();
      expect([server.state.requests.filter((request) => request === 'GET /meshes').length, useCase.getState().jobs, said]).toEqual([1, [], ['warn: “Tumor” was deleted from the case (The plan goes on without it.)']]);
      await close();
    });
  });

  it('shows nothing of a case at the address of another one', () => {
    useCase.setState({ status: 'ready', case: { id: 'case', name: 'Case' } as never });
    expect(wordsOf(markupOf(createElement(Workstation, { caseId: 'other', planId: null, commentId: null })))).toBe('Opening the case');
  });
});

describe('a case that is left while the server has not answered', () => {
  let close: Close;
  beforeEach(async () => {
    server.anatomy('skull', 'Skull');
    close = await enter();
  });
  /** Leaves the case once its request is on its way, and opens the other one. */
  async function change(request: string, ask: () => Promise<unknown>, when: 'before' | 'after' = 'after'): Promise<() => Promise<void>> {
    const { arrived, release } = server.hold(request, when);
    const asking = ask();
    await arrived;
    await close();
    otherCase();
    close = await enter();
    server.state.requests.length = 0;
    return async () => {
      release();
      await asking.catch(() => undefined);
      await settle();
    };
  }

  it.each([['its lists', 'GET /meshes', refreshImagery], ['its plans', 'GET /plans', refreshPlans], ['the access to it', 'GET /cases', checkAccess]])('keeps %s out of the next one', async (_, request, ask) => {
    const answer = await change(request, ask);
    await answer();
    expect(here()).toEqual(OTHER);
    expect(useCase.getState()).toMatchObject({ readOnly: false, ended: null });
    await close();
    expect(said).toEqual([]);
  });

  it('does not open the version of its plan that somebody else has stored over the next one', async () => {
    note('Mine');
    await save();
    const id = planId();
    they.save(id);
    note('Mine as well');
    await save();
    expect(status()).toBe('conflict');
    const answer = await change('GET /meshes', reloadPlan);
    note('Of the other case');
    said.length = 0;
    await answer();
    expect({ ...here(), notes: currentStage().notes }).toEqual({ ...OTHER, plans: ['other'], notes: 'Of the other case' });
    expect([planId() === id, storedData().stages[0].notes, said]).toEqual([false, 'Of the other case', []]);
    await close();
  });

  it('does not open a plan that was made for it', async () => {
    const answer = await change('POST /plans', newPlan);
    await answer();
    expect(here()).toEqual(OTHER);
    expect([usePlan.getState().meta.id, writes(), said, asked.requests]).toEqual([null, [], [], []]);
    await close();
  });

  it('does not open another plan of it that was chosen before', async () => {
    note('Mine');
    await save();
    const { id } = they.createPlan('Theirs', storedData());
    const answer = await change(`GET /plans/${id}`, () => goToPlan(id));
    await answer();
    expect(here()).toEqual(OTHER);
    expect([usePlan.getState().meta.id, writes(), said]).toEqual([null, [], []]);
    await close();
  });

  it('looks for no other plan in place of one that was deleted in it', async () => {
    note('Mine');
    await save();
    const id = planId()!;
    they.createPlan('Readable', storedData());
    const damaged = they.createPlan('Damaged', storedData()).id;
    for (let i = 0; i < 5; i++) they.save(damaged); // the one that was changed last
    Object.assign(server.plans.get(damaged)!.data, { acpc: { ac: null } });
    await refreshPlans();
    asked.answer = true;
    const answer = await change(`GET /plans/${damaged}`, () => deletePlan(useCase.getState().plans.find((plan) => plan.id === id)!));
    await answer();
    expect(here()).toEqual(OTHER);
    expect([usePlan.getState().meta.id, server.state.requests.filter((request) => request.startsWith('GET /plans/')), said]).toEqual([null, [], []]);
    await close();
  });

  it('keeps the surface of a mask that was stored in it out of the next one', async () => {
    const mask = { id: 'mask', case_id: 'case', name: 'Skull', structure: 'skull', series_id: 's', version: 1, mesh_id: 'skull', mesh_outdated: false, review_status: 'unreviewed', voxel_count: 5 } as unknown as Segmentation;
    useCase.setState({ segmentations: [mask] });
    const answer = await change('GET /meshes/skull', async () => putAnswer({ ...mask, version: 2, mesh_outdated: true }));
    putAnswer({ ...mask, version: 3 }); // an answer about the mask itself can be late as well
    await answer();
    expect({ ...here(), masks: useCase.getState().segmentations }).toEqual({ ...OTHER, masks: [] });
    await close();
  });

  it('does not open the version that was restored in it', async () => {
    note('First');
    await save();
    note('Second');
    await save();
    const answer = await change(`POST /plans/${planId()}/restore`, () => restoreRevision(1));
    await answer();
    expect(here()).toEqual(OTHER);
    expect([usePlan.getState().meta.id, writes(), said]).toEqual([null, [], []]);
    await close();
  });

  it('makes no file of the next one', async () => {
    note('Mine');
    await save();
    const error = { current: null as unknown };
    const answer = await change('GET /plans', () => ensureStored().catch((reason: unknown) => (error.current = reason)));
    await answer();
    expect(error.current).toEqual(new Error('The case was closed in the meantime.'));
    await close();
  });

  it.each([['the fibers', true], ['the error', false]])('keeps %s of a tract of it out of the next one', async (_, arrives) => {
    const answer = Promise.withResolvers<ArrayBuffer>();
    Object.assign(api.tractograms, { geometry: () => answer.promise });
    const loading = tractLines({ id: 'tract' });
    await close();
    otherCase();
    close = await enter();
    const empty = new Uint32Array(5);
    empty.set([...new Uint32Array(new TextEncoder().encode('NPST').buffer), 1]);
    if (arrives) answer.resolve(empty.buffer);
    else answer.reject(new Error('The connection was lost.'));
    await loading.catch(() => undefined);
    expect(useTracts.getState()).toEqual({ loaded: {}, errors: {}, views: {} });
    await close();
  });

  it('takes no picture of the next one for the list', async () => {
    const stored = vi.spyOn(api.cases, 'saveThumbnail');
    const taking = storeThumbnail('case');
    await close();
    otherCase();
    close = await enter();
    await settle();
    await taking;
    expect(stored).not.toHaveBeenCalled();
    await close();
  });
});

describe('a case that was left and opened again', () => {
  it('does not lose what was made since by lists that were asked for before', async () => {
    server.anatomy('skull', 'Skull');
    let close = await enter();
    const held = server.hold('GET /meshes', 'after');
    const asking = refreshImagery();
    await held.arrived;
    await close();
    server.anatomy('tumor', 'Tumor');
    close = await enter();
    held.release();
    await asking;
    expect([useCase.getState().meshes.map((mesh) => mesh.name), shown()]).toEqual([['Skull', 'Tumor'], ['Skull', 'Tumor']]);
    expect(said).toEqual([]);
    await close();
  });

  it('does not list plans that were deleted since', async () => {
    server.anatomy('skull', 'Skull');
    let close = await enter();
    note('Mine');
    await save();
    const other = they.createPlan('Theirs', storedData());
    const held = server.hold('GET /plans', 'after');
    const asking = refreshPlans();
    await held.arrived;
    await close();
    they.removePlan(other.id);
    close = await enter();
    held.release();
    await asking;
    expect(useCase.getState().plans.map((plan) => plan.name)).toEqual(['Plan 1']);
    await close();
  });

  it('is not closed for the person by an answer from before', async () => {
    server.anatomy('skull', 'Skull');
    let close = await enter();
    server.state.access = false;
    const held = server.hold('GET /cases', 'before');
    const asking = checkAccess();
    await held.arrived;
    await close();
    server.state.access = true;
    close = await enter();
    server.state.access = false;
    held.release();
    await asking;
    expect(useCase.getState()).toMatchObject({ readOnly: false, ended: null });
    server.state.access = true;
    await close();
  });
});
