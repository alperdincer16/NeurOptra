/** What this window knows of the case: the person's access to it, and lists that arrive while people work on it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '@/lib/api/client';
import type { Case } from '@/lib/api/types';
import { checkAccess, loadCase, onlyView, putMesh, putPlan, refreshImagery, refreshPlans, takeRefusal, useCase } from './case';
import { closeWindow, networkDown, openWindow } from './saving.fixtures';
import { said, server, they } from './stand-in.fixtures';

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
