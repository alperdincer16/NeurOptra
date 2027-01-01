/** What is done to plans from the list, and answers of the server that come late or not at all. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mesh, Plan } from '@/lib/api/types';
import { findMesh, loadCase, useCase } from './case';
import { regroupMesh, renameMesh, reserveMesh } from './objects';
import { currentStage, freeName, usePlan } from './plan';
import { deletePlan, describePlan, duplicatePlan, goToPlan, leaveDeleted, newPlan, restoreRevision } from './plans';
import { closeWindow, networkDown, note, open, openWindow, otherPlan, planId, startWorking, status, storedData } from './saving.fixtures';
import { loadPlan, showPlan } from './show-plan';
import { asked, said, server, they } from './stand-in.fixtures';
import { reviewSurface } from './surface-review';
import { ensureStored, save } from './sync';
import { openWorkspace } from './workspace';

vi.mock('@/lib/api/client', async (original) => (await import('./stand-in.fixtures')).withStandIn(await original<typeof import('@/lib/api/client')>()));
vi.mock('../session', async (original) => (await import('./stand-in.fixtures')).withStandInSession(await original<typeof import('../session')>()));
vi.mock('@/components/ui', async (original) => (await import('./stand-in.fixtures')).withStandInUser(await original<typeof import('@/components/ui')>()));
afterEach(closeWindow);

const listed = (id: string): Plan => useCase.getState().plans.find((plan) => plan.id === id)!;
const marked = (): string[] => useCase.getState().plans.filter((plan) => plan.is_preferred).map((plan) => plan.name);
const markedThere = (): string[] => [...server.plans.values()].filter((plan) => plan.preferred).map((plan) => plan.name);
const names = (): string[] => [...server.plans.values()].map((plan) => plan.name);
const loseAnswer = (request: string): void => {
  server.state.after = (name) => {
    if (name !== request) return undefined;
    server.state.after = null;
    return networkDown();
  };
};

describe('an answer about a case that is no longer open', () => {
  beforeEach(openWindow);
  const skull = () => findMesh('skull')!;
  it.each<[string, () => Promise<void>, string]>([
    ['a new name of a surface', () => renameMesh(skull(), 'Skull, corrected'), 'PATCH /meshes/skull'],
    ['a new group of a surface', () => regroupMesh(skull(), 'Bone'), 'PATCH /meshes/skull'],
    ['the review of a surface', () => reviewSurface(skull(), 'skull-v1', 'approved'), 'PATCH /meshes/skull'],
    ['keeping a surface for the owner', () => reserveMesh(skull(), true), 'PATCH /meshes/skull'],
    ['a copy of a plan', () => duplicatePlan(useCase.getState().plans[0]), 'POST /plans/P1/duplicate'],
    ['the mark of another plan', () => describePlan(useCase.getState().plans[1], { preferred: true }), 'PUT /plans/P2'],
  ])('changes nothing in the one that is: %s', async (_what, act, request) => {
    server.anatomy('skull', 'Skull of patient A');
    const first = they.createPlan('Plan of A', { schema: 1, stages: [], active_stage_id: null, viewpoints: [], critical_mesh_ids: [] });
    they.createPlan('Second plan of A', first.data!);
    const close = await openWorkspace('case', first.id, 'surgeon', new AbortController().signal);
    const late = server.hold(request, 'after');
    const done = act();
    await late.arrived;
    await close();

    server.reset();
    server.state.caseId = 'other';
    server.anatomy('brain', 'Brain of patient B');
    const closeOther = await openWorkspace('other', null, 'surgeon', new AbortController().signal);
    await describePlan(null, { preferred: true });
    expect([status(), marked()]).toEqual(['saved', ['Plan 1']]);
    const before = () => {
      const { meshes, plans } = useCase.getState();
      const { document, meta } = usePlan.getState();
      return structuredClone({ meshes, plans, document, meta, status: status() });
    };
    const was = before();
    late.release();
    await done;
    expect(before()).toEqual(was);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(before()).toEqual(was);
    expect(storedData().stages[0].objects.map((object) => object.mesh_id)).toEqual(['brain']);
    await closeOther();
  });
});

describe('a change of a surface without an answer', () => {
  beforeEach(async () => {
    startWorking();
    await open(server.anatomy('skull', 'Skull'));
  });
  const skull = () => findMesh('skull')!;
  const PATCH = 'PATCH /meshes/skull';
  const changes: [string, () => Promise<void>, Partial<Mesh>][] = [
    ['The name', () => renameMesh(skull(), 'Cranium'), { name: 'Cranium' }],
    ['The group', () => regroupMesh(skull(), 'Lesion'), { group: 'Lesion' }],
    ['The review', () => reviewSurface(skull(), 'skull-v1', 'approved'), { review_status: 'approved' }],
    ['The change', () => reserveMesh(skull(), true), { owner_only: true }],
  ];
  it.each(changes)('is shown when the case has it. %s', async (_what, act, change) => {
    loseAnswer(PATCH);
    await act();
    expect([skull(), said]).toEqual([expect.objectContaining(change), []]);
  });
  it.each(changes)('is called not saved only when that is known. %s', async (what, act) => {
    const before = skull();
    server.state.before = (request) => (request === PATCH ? networkDown() : undefined);
    await act();
    expect([skull(), said]).toEqual([before, [`error: ${what} was not saved (The server cannot be reached. Check the connection.)`]]);
    said.length = 0;
    server.state.before = networkDown;
    await act();
    expect([skull(), said]).toEqual([before, [`warn: The server did not answer (It is not known whether ${what.toLowerCase()} of “Skull” was saved. What you see here is from before.)`]]);
  });
});

describe('the mark and the name of a plan that is not open', () => {
  beforeEach(startWorking);
  /** Two plans: the first is open and preferred. Gives the second as the list has it. */
  async function opened(): Promise<Plan> {
    await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    useCase.setState((s) => ({ plans: [...s.plans, { ...listed(planId()), id: other, name: 'Plan 2' }] }));
    await describePlan(null, { preferred: true });
    expect([marked(), markedThere()]).toEqual([['Plan 1'], ['Plan 1']]);
    return listed(other);
  }

  it('stay as they are when a colleague has saved the plan meanwhile, and a second attempt works', async () => {
    const other = await opened();
    they.save(other.id);
    await describePlan(other, { preferred: true });
    expect([marked(), markedThere(), usePlan.getState().meta.preferred]).toEqual([['Plan 1'], ['Plan 1'], true]);
    expect(said).toEqual(['error: The change was not saved (This plan was changed elsewhere in the meantime. The list shows it as it is now. Try again.)']);
    await describePlan(listed(other.id), { preferred: true });
    expect([marked(), markedThere(), usePlan.getState().meta.preferred]).toEqual([['Plan 2'], ['Plan 2'], false]);
  });

  it.each<[string, () => void]>([
    ['without a connection', () => void (server.state.before = networkDown)],
    ['for somebody who may only view the case', () => void (server.state.permission = 'view')],
  ])('stay as they are %s', async (_when, happens) => {
    const other = await opened();
    happens();
    await describePlan(other, { preferred: true });
    expect([marked(), usePlan.getState().meta.preferred, said.length]).toEqual([['Plan 1'], true, 1]);
  });

  it('can both be changed, one right after the other', async () => {
    const other = await opened();
    await Promise.all([describePlan(other, { name: 'From the left' }), describePlan(other, { preferred: true })]);
    expect([names(), markedThere(), marked(), said]).toEqual([['Plan 1', 'From the left'], ['From the left'], ['From the left'], []]);
  });

  it('are changed when only the answer was lost, and nothing else is said', async () => {
    const other = await opened();
    loseAnswer(`PUT /plans/${other.id}`);
    await describePlan(other, { preferred: true });
    expect([markedThere(), marked(), said]).toEqual([['Plan 2'], ['Plan 2'], []]);
  });

  it('of a plan that a colleague has deleted say so, and the plan leaves the list', async () => {
    const other = await opened();
    they.removePlan(other.id);
    await describePlan(other, { preferred: true });
    expect([marked(), useCase.getState().plans.length, said.length]).toEqual([['Plan 1'], 1, 1]);
  });
});

describe('the name of a plan', () => {
  beforeEach(startWorking);
  it('is kept as the server stores it, so that it is recognized when the answer to a save is lost', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    await describePlan(null, { name: '  Left \t frontal ' });
    expect([usePlan.getState().meta.name, names(), status()]).toEqual(['Left frontal', ['Left frontal'], 'saved']);
    note('My notes');
    loseAnswer(`PUT /plans/${id}`);
    await save();
    await save();
    expect([status(), usePlan.getState().conflict]).toEqual(['saved', null]);
  });

  it('leaves room for what is added to it, and is free', () => {
    useCase.setState({ plans: [{ name: 'Plan' }, { name: 'Plan (copy)' }] as Plan[] });
    expect([freeName('Plan'), freeName('Plan', ' (copy)'), freeName('Plan', ', my version')]).toEqual(['Plan 2', 'Plan (copy) 2', 'Plan, my version']);
    const long = freeName('x'.repeat(199), ', my version');
    expect([long.length, long.endsWith('x, my version')]).toEqual([200, true]);
    useCase.setState({ plans: [{ name: long }] as Plan[] });
    expect(freeName('x'.repeat(199), ', my version')).toMatch(/^x+, my version 2$/);
    expect(freeName('x'.repeat(199), ', my version')).toHaveLength(200);
  });
});

describe('a request about a plan whose answer was lost', () => {
  beforeEach(startWorking);
  it('has made the copy, and it is not made a second time', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    loseAnswer(`POST /plans/${id}/duplicate`);
    await duplicatePlan(listed(id));
    expect([names(), useCase.getState().plans.map((plan) => plan.name), said]).toEqual([['Plan 1', 'Plan 1 (copy)'], ['Plan 1', 'Plan 1 (copy)'], []]);
  });

  it('has made the new plan, and that one is opened', async () => {
    await open(server.anatomy('skull', 'Skull'));
    loseAnswer('POST /plans');
    await newPlan();
    expect([names(), usePlan.getState().meta.name, said]).toEqual([['Plan 1', 'Plan'], 'Plan', []]);
  });

  it('is not called failed while nobody can tell', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    server.state.after = (request) => {
      if (request !== `POST /plans/${id}/duplicate`) return undefined;
      server.state.before = networkDown;
      return networkDown();
    };
    await duplicatePlan(listed(id));
    expect(said).toEqual(['warn: The server did not answer (It is not known whether the plan was copied. Look at the list when the connection is back.)']);
  });

  it('is called failed when it never arrived', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    server.state.before = (request) => (request === `POST /plans/${id}/duplicate` ? networkDown() : undefined);
    await duplicatePlan(listed(id));
    expect([names(), said]).toEqual([['Plan 1'], ['error: The plan was not copied (The server cannot be reached. Check the connection.)']]);
  });

  it('has restored the version, and the next change meets no conflict', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    note('Second version');
    await save();
    loseAnswer(`POST /plans/${id}/restore`);
    await restoreRevision(1);
    expect([said, usePlan.getState().meta.revision]).toEqual([['success: Version 1 restored (Saved as version 3. The state before is still in the list.)'], 3]);
    note('Later');
    await save();
    expect(status()).toBe('saved');
  });

  it.each<[string, () => void, () => void, string]>([
    ['right after it', () => undefined, () => they.save(planId()!), 'Saved as version 3. A newer version was stored since. That one is open now, and both are in the list.'],
    ['right before it', () => they.save(planId()!), () => undefined, 'Saved as version 4. The state before is still in the list.'],
  ])('has restored the version, also when a colleague has stored the plan %s', async (_, before, after, kept) => {
    const id = await open(server.anatomy('skull', 'Skull'));
    note('Second version');
    await save();
    server.state.before = (request) => void (request === `POST /plans/${id}/restore` && before());
    server.state.after = (request) => (request === `POST /plans/${id}/restore` ? (after(), networkDown()) : undefined);
    await restoreRevision(1);
    expect([said, usePlan.getState().meta.revision]).toEqual([[`success: Version 1 restored (${kept})`], 4]);
  });

  it('says so as well when the answer arrives and a colleague was faster than what is opened then', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    note('Second version');
    await save();
    server.state.after = (request) => void (request === `POST /plans/${id}/restore` && they.save(id));
    await restoreRevision(1);
    expect([said, usePlan.getState().meta.revision]).toEqual([['success: Version 1 restored (Saved as version 3. A newer version was stored since. That one is open now, and both are in the list.)'], 4]);
  });

  it('has not restored the version when only colleagues have stored the plan since', async () => {
    const id = await open(server.anatomy('skull', 'Skull'));
    server.state.before = (request) => (request === `POST /plans/${id}/restore` ? (they.save(id), networkDown()) : undefined);
    await restoreRevision(1);
    expect(said).toEqual(['error: The version was not restored (The server cannot be reached. Check the connection.)']);
  });

  it('has deleted the plan', async () => {
    await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    await loadCase('case', 'surgeon');
    asked.answer = true;
    loseAnswer(`DELETE /plans/${other}`);
    await deletePlan(listed(other));
    expect([useCase.getState().plans.map((plan) => plan.name), said]).toEqual([['Plan 1'], []]);
  });

  it.each(['open', 'not open'])('is not called undeleted while nobody can tell, for a plan that is %s', async (which) => {
    const id = await open(server.anatomy('skull', 'Skull'));
    const other = await otherPlan();
    await loadCase('case', 'surgeon');
    const deleted = which === 'open' ? id : other;
    asked.answer = true;
    server.state.after = (request) => {
      if (request !== `DELETE /plans/${deleted}`) return undefined;
      server.state.before = networkDown;
      return networkDown();
    };
    await deletePlan(listed(deleted));
    expect(said).toEqual(['warn: The server did not answer (It is not known whether the plan was deleted. Look at the list when the connection is back.)']);
    expect([planId(), useCase.getState().plans.length, server.plans.size]).toEqual([id, 2, 1]);
    // Work on the open one is not lost: it is asked about as soon as the server says that the plan has gone.
    Object.assign(server.state, { before: null, after: null });
    note('Later');
    await save();
    expect([status(), usePlan.getState().conflict?.kind, currentStage().notes]).toEqual(which === 'open' ? ['conflict', 'deleted', 'Later'] : ['saved', undefined, 'Later']);
  });
});

describe('what takes the place of an open plan that was deleted', () => {
  beforeEach(startWorking);
  /** Three more plans in this order, of which the second was changed last. The `damaged` ones cannot be read. */
  async function among(...damaged: string[]): Promise<string> {
    const id = await open(server.anatomy('skull', 'Skull'));
    for (const name of ['Early', 'Latest', 'Middle']) {
      const plan = server.plans.get(await otherPlan())!;
      plan.name = name;
      for (let i = 0; i < { Early: 0, Latest: 3, Middle: 1 }[name]!; i++) they.save(plan.id);
      if (damaged.includes(name)) Object.assign(plan.data, { acpc: { ac: null } });
    }
    await loadCase('case', 'surgeon');
    asked.answer = true;
    return id;
  }
  const isGone = (why: string): string => `error: No other plan could be opened (${why} “Plan 1” no longer exists, and its steps are not stored. A new plan is open instead.)`;
  const unreadable = (name: string): string => `“${name}” cannot be opened. Parts of it are missing, or it was made with another version of NeurOptra. The stored plan has not been changed.`;
  const ways: [string, (id: string) => Promise<void>][] = [
    ['here', (id) => deletePlan(listed(id))],
    ['elsewhere', async (id) => {
      note('Mine');
      they.removePlan(id);
      await save();
      await leaveDeleted();
    }],
  ];

  describe.each(ways)('%s', (_, leave) => {
    it.each<[string[], string]>([
      [[], 'Latest'],
      [['Latest'], 'Middle'],
      [['Latest', 'Middle'], 'Early'],
    ])('is the one that was changed last of those that can be read (damaged: %j)', async (damaged, opened) => {
      await leave(await among(...damaged));
      expect([usePlan.getState().meta.name, status(), said]).toEqual([opened, 'saved', []]);
    });

    it('is a new plan when none of them can be read', async () => {
      await leave(await among('Early', 'Latest', 'Middle'));
      expect([planId(), status(), said]).toEqual([null, 'saved', [isGone(unreadable('Early'))]]);
    });

    it('is a new plan at once when the server does not answer', async () => {
      const id = await among();
      server.state.before = (request) => (request.startsWith('GET /plans/') ? networkDown() : undefined);
      await leave(id);
      expect([planId(), said]).toEqual([null, [isGone('The server cannot be reached. Check the connection.')]]);
      expect(server.state.requests.filter((request) => request.startsWith('GET /plans/'))).toHaveLength(1);
    });
  });

  it('is the next one when the one before was deleted as well in the meantime', async () => {
    const id = await among();
    they.removePlan(useCase.getState().plans.find((plan) => plan.name === 'Latest')!.id);
    await deletePlan(listed(id));
    expect([usePlan.getState().meta.name, said]).toEqual(['Middle', []]);
  });

  it('is what the person has chosen meanwhile', async () => {
    const id = await among('Latest');
    const latest = useCase.getState().plans.find((plan) => plan.name === 'Latest')!;
    const held = server.hold(`GET /plans/${latest.id}`);
    const deleting = deletePlan(listed(id));
    await held.arrived;
    const chosen = goToPlan(useCase.getState().plans.find((plan) => plan.name === 'Early')!.id);
    held.release();
    expect(await chosen).toBe(true);
    await deleting;
    expect([usePlan.getState().meta.name, said]).toEqual(['Early', []]);
  });
});

describe('a newer version of the open plan that somebody else has stored', () => {
  beforeEach(startWorking);
  /** As the workstation opens it: what the server has of the plan is known. */
  async function opened(): Promise<string> {
    const id = await open(server.anatomy('skull', 'Skull'));
    showPlan(await loadPlan(id));
    return id;
  }

  it('is opened before anything is made of the plan, and whoever asked looks at it first', async () => {
    const id = await opened();
    expect(await ensureStored()).toBe(id);
    they.save(id, (data) => ({ ...data, stages: data.stages.map((stage) => ({ ...stage, name: 'Renamed by a colleague' })) }));
    await expect(ensureStored()).rejects.toThrow('A newer version of this plan was stored elsewhere. Look at it first, then try again.');
    expect([usePlan.getState().document.data.stages[0].name, usePlan.getState().meta.revision, status()]).toEqual(['Renamed by a colleague', 2, 'saved']);
    expect(said).toEqual(['info: A newer version of this plan is open (It was stored elsewhere in the meantime. You had not changed anything here since you last saved.)']);
    expect(await ensureStored()).toBe(id);
  });

  it('is not restored over', async () => {
    const id = await opened();
    note('Second version');
    await save();
    they.save(id);
    await restoreRevision(1);
    expect([server.plans.get(id)!.revision, usePlan.getState().meta.revision]).toEqual([3, 3]);
    expect(said.at(-1)).toBe('error: The version was not restored (A newer version of this plan was stored elsewhere. Look at it first, then try again.)');
  });

  it('needs no look when a colleague has only marked the plan', async () => {
    const id = await opened();
    they.prefer(id);
    expect(await ensureStored()).toBe(id);
    expect([usePlan.getState().meta, said]).toMatchObject([{ revision: 2, preferred: true }, []]);
  });

  it('is said to whoever may only view the case, too', async () => {
    const id = await opened();
    useCase.setState({ readOnly: true });
    they.save(id);
    await expect(ensureStored()).rejects.toThrow('newer version');
    expect(usePlan.getState().meta.revision).toBe(2);
  });
});
