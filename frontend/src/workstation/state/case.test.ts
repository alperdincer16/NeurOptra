/** What this window knows of the case: the person's access to it, and lists that arrive while people work on it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '@/lib/api/client';
import type { AuthState, Case, Job, Mesh, Segmentation } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { checkAccess, isReserved, loadCase, onlyView, putMesh, putPlan, putSegmentation, refreshImagery, refreshPlans, takeRefusal, track, useCase } from './case';
import { addMesh, usePlan } from './plan';
import { closeWindow, craniotomy, networkDown, open, openWindow } from './saving.fixtures';
import { ME, said, server, shape, THEM, they } from './stand-in.fixtures';
import { save } from './sync';

vi.mock('@/lib/api/client', async (original) => (await import('./stand-in.fixtures')).withStandIn(await original<typeof import('@/lib/api/client')>()));
vi.mock('../session', async (original) => (await import('./stand-in.fixtures')).withStandInSession(await original<typeof import('../session')>()));
vi.mock('@/components/ui', async (original) => (await import('./stand-in.fixtures')).withStandInUser(await original<typeof import('@/components/ui')>()));

beforeEach(openWindow);
afterEach(closeWindow);

const ROLE = 'Your role allows viewing cases, not changing them. Ask an administrator for another role.';
const SHARED = 'This case is shared with you for viewing only. Ask its owner for permission to edit.';
const ARCHIVED = 'This case is archived. Move it back to active to change it.';
const EMPTY = { schema: 1 as const, stages: [], active_stage_id: null, viewpoints: [], critical_mesh_ids: [] };
const meshIds = () => useCase.getState().meshes.map((mesh) => mesh.id);
const planNames = () => useCase.getState().plans.map((plan) => plan.name);

describe('what a person may do with a case', () => {
  it.each<[Case['permission'], Case['status'], string, string | null]>([
    ['owner', 'active', 'surgeon', null],
    ['edit', 'active', 'admin', null],
    ['edit', 'archived', 'surgeon', ARCHIVED],
    ['view', 'active', 'surgeon', SHARED],
    ['view', 'archived', 'surgeon', SHARED],
    ['owner', 'archived', 'viewer', ROLE],
  ])('permission %s, status %s, role %s: %s', (permission, status, role, why) => {
    expect(onlyView({ permission, status }, role)).toBe(why);
  });

  it('is learned from a refusal, and not from one with another reason', async () => {
    await loadCase('case', 'surgeon');
    expect(takeRefusal(new ApiError(413, 'quota_exceeded', 'Storage is full.'))).toBe(false);
    expect(useCase.getState()).toMatchObject({ readOnly: false, ended: null });
    expect(takeRefusal(new ApiError(403, 'view_only', SHARED))).toBe(true);
    expect(useCase.getState()).toMatchObject({ readOnly: true, ended: SHARED, case: { permission: 'view' } });
  });

  it('is asked for again: access can end, come back, or stay unknown', async () => {
    await loadCase('case', 'surgeon');
    server.state.access = false;
    await checkAccess();
    expect(useCase.getState()).toMatchObject({ readOnly: true, ended: 'You no longer have access to this case.', case: { id: 'case' } });
    server.state.access = true;
    server.state.before = networkDown;
    await expect(checkAccess()).rejects.toThrow('cannot be reached');
    expect(useCase.getState().readOnly).toBe(true);
    server.state.before = null;
    await checkAccess();
    expect(useCase.getState()).toMatchObject({ readOnly: false, ended: null });
  });

  it('counts the role of before again when the person asks, because the case does not name it', async () => {
    await loadCase('case', 'surgeon');
    takeRefusal(new ApiError(403, 'read_only_role', ROLE));
    // Reading the lists again says nothing about it.
    await refreshImagery();
    expect(useCase.getState()).toMatchObject({ readOnly: true, role: 'viewer', ended: ROLE });
    await checkAccess();
    expect(useCase.getState()).toMatchObject({ readOnly: false, role: 'surgeon', ended: null });
  });

  it('has not ended for somebody who could never change the case', async () => {
    server.state.archived = true;
    await loadCase('case', 'surgeon');
    await refreshImagery();
    expect(useCase.getState()).toMatchObject({ readOnly: true, ended: null });
  });
});

describe('structures that are listed again', () => {
  it('loses what somebody else has deleted, and names it', async () => {
    ['skull', 'tumor', 'edema'].forEach((id) => server.anatomy(id, id));
    await loadCase('case', 'surgeon');
    ['tumor', 'edema'].forEach(they.removeMesh);
    await refreshImagery();
    expect(meshIds()).toEqual(['skull']);
    expect(said).toEqual(['warn: “tumor”, “edema” were deleted from the case (The plan goes on without them.)']);
    await refreshImagery();
    expect(said).toHaveLength(1);
  });

  it('keeps the objects of plans, which are not in that list', async () => {
    server.anatomy('skull', 'Skull');
    await loadCase('case', 'surgeon');
    putMesh({ ...server.mesh('skull'), id: 'flap', plan_id: 'P1' });
    await refreshImagery();
    expect([meshIds(), said]).toEqual([['skull', 'flap'], []]);
  });

  it('has what is known by now of the objects of the plan that is open, as long as that is there', async () => {
    const anatomy = server.anatomy('skull', 'Skull');
    const planId = await open(anatomy);
    await craniotomy();
    await save();
    const flap = () => useCase.getState().meshes.find((mesh) => mesh.plan_id === planId)!;
    expect([flap().left_behind, usePlan.getState().status]).toEqual([false, 'saved']);
    server.state.lies = 30;
    await refreshImagery();
    expect(flap().left_behind).toBe(true);
    // An object that is not stored yet stays as well.
    await addMesh({ name: 'Piece', structure: 'bone_flap', group: 'Simulation', color: '#eeeeee', opacity: 1, parentMeshId: 'skull', label: 'Cut' }, shape('piece'));
    await refreshImagery();
    expect(useCase.getState().meshes.map(({ name }) => name)).toEqual(['Skull', 'Bone flap', 'Piece']);
    // Somebody has deleted the plan. Everything else is listed all the same.
    they.removePlan(planId);
    server.anatomy('tumor', 'Tumor');
    await refreshImagery();
    expect(useCase.getState().meshes.map(({ name }) => name).sort()).toEqual(['Bone flap', 'Piece', 'Skull', 'Tumor']);
  });

  it('does not bring back what was deleted here while the list was on its way', async () => {
    ['skull', 'tumor'].forEach((id) => server.anatomy(id, id));
    await loadCase('case', 'surgeon');
    const answer = server.hold('GET /meshes', 'after');
    const refreshing = refreshImagery();
    await answer.arrived;
    they.removeMesh('tumor');
    useCase.setState((s) => ({ meshes: s.meshes.filter((mesh) => mesh.id !== 'tumor') }));
    answer.release();
    await refreshing;
    expect([meshIds(), said]).toEqual([['skull'], []]);
  });

  it('comes with the reference series from before the images were listed, never with one that was chosen since', async () => {
    // Else a plan for the new one would be shown on images that lie by the earlier one.
    server.state.reference = 't1';
    const list = vi.spyOn(api.series, 'list').mockImplementation(async () => {
      server.state.reference = 't2';
      return [];
    });
    await loadCase('case', 'surgeon');
    expect(useCase.getState().case!.reference_series_id).toBe('t1');
    server.state.reference = 't1';
    await refreshImagery();
    expect(useCase.getState().case!.reference_series_id).toBe('t1');
    list.mockRestore();
    await refreshImagery();
    expect(useCase.getState().case!.reference_series_id).toBe('t2');
  });

  it('takes nothing from a list that was asked for before a newer one', async () => {
    server.anatomy('skull', 'Skull');
    await loadCase('case', 'surgeon');
    const answer = server.hold('GET /meshes', 'after');
    const first = refreshImagery();
    await answer.arrived;
    server.anatomy('tumor', 'Tumor');
    await refreshImagery();
    answer.release();
    await first;
    expect([meshIds(), said]).toEqual([['skull', 'tumor'], []]);
  });
});

describe('the review of a mask', () => {
  const surface = () => {
    const { outdated, review_status } = useCase.getState().meshes.find((mesh) => mesh.id === 'tumor-mesh')!;
    return { outdated, review_status };
  };
  it('is the review of the surface built from it, as long as the surface shows the mask', async () => {
    server.anatomy('skull', 'Skull');
    await loadCase('case', 'surgeon');
    putMesh({ ...server.mesh('skull'), id: 'tumor-mesh', segmentation_id: 'tumor', outdated: false, review_status: 'unreviewed' });
    const mask = { id: 'tumor', case_id: 'case', mesh_id: 'tumor-mesh', mesh_outdated: false, version: 1, review_status: 'approved' } as unknown as Segmentation;
    putSegmentation(mask);
    expect(surface()).toEqual({ outdated: false, review_status: 'approved' });
    // Approved as another structure than the one that the surface is called. A rejection still tells something
    putSegmentation({ ...mask, structure: 'arteries' });
    expect(surface()).toEqual({ outdated: false, review_status: 'unreviewed' });
    putSegmentation({ ...mask, structure: 'arteries', review_status: 'rejected' });
    expect(surface()).toEqual({ outdated: false, review_status: 'rejected' });
    putSegmentation(mask);
    // Changed since: what was approved is no longer what the surface shows.
    putSegmentation({ ...mask, version: 2, mesh_outdated: true });
    expect(surface()).toEqual({ outdated: true, review_status: 'unreviewed' });
    const { meshes } = useCase.getState();
    putSegmentation({ ...mask, version: 2, mesh_outdated: true, name: 'Glioma' });
    expect(useCase.getState().meshes).toBe(meshes);
  });

  /** The structure as the server has it, and what this window makes of an answer about its mask */
  async function after(mesh: Partial<Mesh>, answer: Partial<Segmentation>, before: Partial<Segmentation> = {}): Promise<Partial<Mesh>> {
    server.anatomy('skull', 'Skull');
    await loadCase('case', 'surgeon');
    putMesh({ ...server.mesh('skull'), id: 'tumor-mesh', segmentation_id: 'tumor', review_status: 'unreviewed', changed_since_review: false, reviewed_by: null, reviewed_at: null, ...mesh });
    const mask = { id: 'tumor', case_id: 'case', mesh_id: 'tumor-mesh', mesh_outdated: false, version: 1, review_status: 'unreviewed', ...before } as unknown as Segmentation;
    useCase.setState({ segmentations: [mask] });
    putSegmentation({ ...mask, ...answer });
    const { outdated, review_status, changed_since_review, reviewed_by } = useCase.getState().meshes.find(({ id }) => id === 'tumor-mesh')!;
    return { outdated, review_status, changed_since_review, reviewed_by };
  }
  const version = (id: string, quality = {}) => ({ id, kind: 'edited', quality }) as Mesh['current_version'];

  it('is not the review of a surface that a person has corrected since', async () => {
    const corrected = { current_version: version('corrected') };
    expect(await after(corrected, { review_status: 'approved' })).toEqual({ outdated: false, review_status: 'unreviewed', changed_since_review: true, reviewed_by: null });
    expect(await after(corrected, { review_status: 'unreviewed' }, { review_status: 'approved' })).toMatchObject({ review_status: 'unreviewed', changed_since_review: false });
    // One that was built again counts as built, also when it is not the first.
    expect(await after({ current_version: version('again', { built_from: { segmentation_version: 1 } }) }, { review_status: 'approved' })).toMatchObject({ review_status: 'approved', changed_since_review: false });
  });
  it('leaves the approval that a corrected surface has of its own', async () => {
    const own = { current_version: version('corrected'), review_status: 'approved' as const, reviewed_by: THEM, reviewed_at: '2026-01-05T09:00:00Z' };
    expect(await after(own, { review_status: 'unreviewed' }, { review_status: 'approved' })).toEqual({ outdated: false, review_status: 'approved', changed_since_review: false, reviewed_by: THEM });
    // It was for the voxels of before.
    expect(await after(own, { version: 2, mesh_outdated: true })).toMatchObject({ outdated: true, review_status: 'unreviewed', reviewed_by: null });
  });
  it('is not the review of an earlier surface that was chosen again', async () => {
    // The row of the segmentation is older than what is known of the surface: this one does not show its voxels.
    const earlier = { current_version: version('earlier', { built_from: { segmentation_version: 1 } }), outdated: true };
    expect(await after(earlier, { version: 2, review_status: 'approved' }, { version: 2 })).toMatchObject({ outdated: true, review_status: 'unreviewed' });
  });
  it('says that this surface is up to date again once the mask was drawn back to what it shows', async () => {
    const earlier = { current_version: version('earlier', { built_from: { segmentation_version: 1 } }), outdated: true };
    expect(await after(earlier, { version: 3, mesh_outdated: false }, { version: 2 })).toMatchObject({ outdated: false });
    expect(await after(earlier, { version: 3, mesh_outdated: true }, { version: 2 })).toMatchObject({ outdated: true });
  });
});

describe('a surface that its owner has kept to themselves', () => {
  it.each<[Case['permission'], boolean, boolean]>([['owner', true, false], ['edit', true, true], ['view', true, true], ['edit', false, false]])('permission %s, only the owner may change it %s: reserved %s', (permission, owner_only, reserved) => {
    useCase.setState({ case: { id: 'case', permission } as Case });
    expect(isReserved({ owner_only } as Mesh)).toBe(reserved);
  });
});

describe('plans that are listed again', () => {
  it('shows what others have renamed, made and deleted', async () => {
    const [kept, gone] = [they.createPlan('Left side', EMPTY), they.createPlan('Right side', EMPTY)];
    await loadCase('case', 'surgeon');
    await api.plans.save(kept.id, { revision: 1, name: 'Left side, prone' });
    they.removePlan(gone.id);
    they.createPlan('Midline', EMPTY);
    await refreshPlans();
    expect(planNames()).toEqual(['Left side, prone', 'Midline']);
  });

  it('has one preferred plan, also when it was marked here while the list was on its way', async () => {
    const [first, second] = ['Plan 1', 'Plan 2'].map((name) => they.createPlan(name, EMPTY));
    they.prefer(first.id);
    await loadCase('case', 'surgeon');
    const preferred = () => useCase.getState().plans.filter((plan) => plan.is_preferred).map((plan) => plan.id);
    expect(preferred()).toEqual([first.id]);
    const answer = server.hold('GET /plans', 'after');
    const refreshing = refreshPlans();
    await answer.arrived;
    putPlan(await api.plans.save(second.id, { revision: 1, is_preferred: true }));
    expect(preferred()).toEqual([second.id]);
    answer.release();
    await refreshing;
    expect(preferred()).toEqual([second.id]);
  });

  it('keeps a newer row when an older answer about the plan arrives after it', async () => {
    const { id } = they.createPlan('Left side', EMPTY);
    await loadCase('case', 'surgeon');
    const answer = server.hold(`PUT /plans/${id}`, 'after');
    const marking = api.plans.save(id, { revision: 1, is_preferred: true });
    await answer.arrived;
    await api.plans.save(id, { revision: 2, name: 'Left side, prone', is_preferred: false });
    await refreshPlans();
    answer.release();
    putPlan(await marking);
    expect(useCase.getState().plans.map(({ name, revision, is_preferred }) => [name, revision, is_preferred])).toEqual([['Left side, prone', 3, false]]);
  });

  it('keeps what was stored, made and deleted here while the list was on its way', async () => {
    const [stored, deleted] = [they.createPlan('Left side', EMPTY), they.createPlan('Right side', EMPTY)];
    await loadCase('case', 'surgeon');
    const answer = server.hold('GET /plans', 'after');
    const refreshing = refreshPlans();
    await answer.arrived;
    putPlan(await api.plans.save(stored.id, { revision: 1, name: 'Left side, prone' }));
    putPlan(await api.plans.create('case', { name: 'Midline', data: EMPTY }));
    await api.plans.remove(deleted.id, 1);
    useCase.setState((s) => ({ plans: s.plans.filter((plan) => plan.id !== deleted.id) }));
    answer.release();
    await refreshing;
    expect(planNames()).toEqual(['Left side, prone', 'Midline']);
  });
});

it('takes over no record of a case that is not open, also while none is', async () => {
  server.anatomy('skull', 'Skull of patient A');
  const records = () => {
    const { meshes, segmentations, plans } = useCase.getState();
    return [meshes, segmentations, plans].map((list) => list.map(({ name }) => name));
  };
  const [mesh, plan] = [server.mesh('skull'), they.createPlan('Plan of A', EMPTY)];
  const mask = { id: 'tumor', case_id: 'case', name: 'Tumor of patient A', mesh_id: null, version: 1 } as unknown as Segmentation;
  const put = () => [() => putMesh(mesh), () => putSegmentation(mask), () => putPlan({ ...plan, is_preferred: true })].forEach((take) => take());
  put();
  expect(records()).toEqual([[], [], []]);
  server.reset();
  server.state.caseId = 'other';
  server.anatomy('brain', 'Brain of patient B');
  they.prefer(they.createPlan('Plan of B', EMPTY).id);
  await loadCase('other', 'surgeon');
  put();
  expect(records()).toEqual([['Brain of patient B'], [], ['Plan of B']]);
  expect(useCase.getState().plans[0].is_preferred).toBe(true);
});

describe('following a job', () => {
  const job = (change: Partial<Job> = {}): Job => ({ id: 'job', case_id: 'case', kind: 'mesh', status: 'running', progress: 0.2, stage: 'Building', result: null, error: null, created_at: '', updated_at: '', ...change });
  const rows = () => useCase.getState().jobs.map(({ status }) => status);
  /** The job ends on the server, and has made a new surface when it is done. */
  const end = (change: Partial<Job>): void => {
    server.jobs.set('job', job(change));
    if (change.status === 'done') they.correct('skull', 'built');
  };
  const surface = () => server.versions.get(useCase.getState().meshes[0].current_version.id)?.shape;
  async function started(): Promise<{ done: Promise<Job>; isOver: () => boolean }> {
    server.anatomy('skull', 'Skull');
    await loadCase('case', 'surgeon');
    server.jobs.set('job', job());
    let over = false;
    const done = track(job()).finally(() => (over = true));
    done.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(100);
    expect(rows()).toEqual(['running']);
    return { done, isOver: () => over };
  }

  it('goes on after an interruption, until the server says how it ended', async () => {
    const { done, isOver } = await started();
    server.state.before = (request) => (request.startsWith('GET') ? networkDown() : undefined);
    end({ status: 'done' });
    await vi.advanceTimersByTimeAsync(120_000);
    expect([isOver(), rows(), surface()]).toEqual([false, ['running'], 'skull']);
    server.state.before = null;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await done).toMatchObject({ status: 'done' });
    expect([rows(), surface(), said]).toEqual([[], 'built', []]);
  });

  it('is over when the job has ended, also while the lists cannot be read, and says that once', async () => {
    const { done, isOver } = await started();
    server.state.before = (request) => (request === 'GET /meshes' ? networkDown() : undefined);
    end({ status: 'done' });
    await vi.advanceTimersByTimeAsync(40_000);
    expect([isOver(), rows(), surface()]).toEqual([false, [], 'skull']);
    expect(said).toEqual(['warn: The latest results are not shown yet (The server cannot be reached. Check the connection. They are loaded as soon as the server answers.)']);
    server.state.before = null;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await done).toMatchObject({ status: 'done' });
    expect([surface(), said.length]).toEqual(['built', 1]);
  });

  it.each<[Job['status'], string[]]>([['done', []], ['cancelled', []], ['failed', ['failed']]])('that ends as %s leaves these rows: %j', async (status, left) => {
    const { done } = await started();
    end({ status });
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(rows()).toEqual(left);
  });

  it('that the server does not know any more ends with the reason, and leaves no row', async () => {
    const { done } = await started();
    server.jobs.clear();
    await vi.advanceTimersByTimeAsync(5000);
    await expect(done).rejects.toThrow('This job does not exist');
    expect(rows()).toEqual([]);
  });

  describe('while the session has ended', () => {
    /** The session ends with the next of these requests, and the page waits out of sight. */
    const signedOut = (request: string): void => void (server.state.before = (name) => {
      if (name !== request) return undefined;
      useAuth.setState({ covered: true });
      return new ApiError(401, 'session_expired', 'Your session has ended. Sign in to continue.');
    });
    const signIn = (user: typeof ME): void => {
      server.state.before = null;
      useAuth.setState({ auth: { user } as unknown as AuthState, covered: false });
    };

    it.each(['GET /jobs/job', 'GET /meshes'])('waits with %s until the same person is back, and goes on then', async (request) => {
      const { done, isOver } = await started();
      signedOut(request);
      if (request === 'GET /meshes') end({ status: 'done' });
      await vi.advanceTimersByTimeAsync(5000);
      server.state.requests.length = 0;
      await vi.advanceTimersByTimeAsync(120_000);
      // Nothing is asked and nothing is said below the cover.
      expect([isOver(), server.state.requests, said]).toEqual([false, [], []]);
      end({ status: 'done' });
      signIn(ME);
      await vi.advanceTimersByTimeAsync(5000);
      expect(await done).toMatchObject({ status: 'done' });
      expect([rows(), surface(), said]).toEqual([[], 'built', []]);
    });

    it('asks and says nothing any more when somebody else has signed in', async () => {
      const { done } = await started();
      signedOut('GET /jobs/job');
      await vi.advanceTimersByTimeAsync(5000);
      server.state.requests.length = 0;
      end({ status: 'done' });
      signIn(THEM);
      await vi.advanceTimersByTimeAsync(5000);
      await done;
      expect([server.state.requests, said]).toEqual([[], []]);
    });
  });

  it('puts nothing into another case that was opened meanwhile', async () => {
    const { done } = await started();
    server.reset();
    server.state.caseId = 'other';
    server.anatomy('brain', 'Brain of patient B');
    await loadCase('other', 'surgeon');
    server.state.requests.length = 0;
    server.jobs.set('job', job({ progress: 0.6 }));
    await vi.advanceTimersByTimeAsync(2000);
    server.jobs.set('job', job({ status: 'done' }));
    await vi.advanceTimersByTimeAsync(5000);
    expect((await done).case_id).toBe('case');
    expect([rows(), meshIds(), server.state.requests.filter((request) => request !== 'GET /jobs/job'), said]).toEqual([[], ['brain'], [], []]);
  });
});
