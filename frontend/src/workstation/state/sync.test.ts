import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '@/lib/api/client';
import type { Case, FlapPose, Mesh, PlanData } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import { stageObject } from './anatomy';
import { findMesh, useCase } from './case';
import { baseVersion, canCorrect, commitCorrection, pending, useBusy } from './operations';
import { addMesh, addVersion, changeData, changeStage, currentStage, isSimulated, localVersions, openPlan, redo, undo, usePlan } from './plan';
import { adoptMeshes, insertStage, referencedIds } from './plan-data';
import { leavePlan, reloadPlan, save, saveAsBranch, startAutosave } from './sync';
import { useUi } from './ui';
import { followMeshes, switchPlan } from './workspace';

/**
 * A stand-in for the server: it keeps meshes, versions and plans and refuses what the real one
 * refuses (docs/API.md, sections 9 and 11). A surface is only a name here.
 */
const server = vi.hoisted(() => {
  interface StoredVersion { id: string; mesh_id: string; number: number; kind: string; label: string; plan_id: string | null; parent_version_id: string | null; shape: string }
  interface StoredMesh { id: string; plan_id: string | null; parent_mesh_id: string | null; name: string; structure: string; origin: string; original: string; current: string; updated: string }
  interface StoredPlan { id: string; name: string; revision: number; data: unknown }
  const meshes = new Map<string, StoredMesh>();
  const versions = new Map<string, StoredVersion>();
  const plans = new Map<string, StoredPlan>();
  const state = { count: 0, time: 0, requests: [] as string[], before: null as null | ((request: string) => unknown) };
  /** The time of the server: every change of a structure is later than the one before. */
  const stamp = (): string => new Date(Date.UTC(2026, 0, 1) + ++state.time * 1000).toISOString();
  const present = (mesh: StoredMesh): Mesh => ({
    id: mesh.id, case_id: 'case', plan_id: mesh.plan_id, parent_mesh_id: mesh.parent_mesh_id, segmentation_id: null, name: mesh.name, structure: mesh.structure, group: 'Group',
    color: '#ffffff', opacity: 1, origin: mesh.origin, source_method: null, review_status: null, original_version: versions.get(mesh.original), current_version: versions.get(mesh.current),
    version_count: [...versions.values()].filter((v) => v.mesh_id === mesh.id).length, outdated: false, created_at: '', updated_at: mesh.updated,
  }) as unknown as Mesh;
  return {
    meshes, versions, plans, state, stamp,
    reset(): void {
      meshes.clear();
      versions.clear();
      plans.clear();
      Object.assign(state, { count: 0, time: 0, requests: [], before: null });
    },
    id: (prefix: string): string => `${prefix}${++state.count}`,
    mesh: (id: string) => present(meshes.get(id)!),
    /** As GET /cases/{id}/meshes?plan_id= lists them: the anatomy and what the plan owns */
    list: (planId: string | null) => [...meshes.values()].filter((m) => m.plan_id === null || m.plan_id === planId).map(present),
    /** A reconstruction of the case with its original version */
    anatomy(id: string, name: string): Mesh {
      versions.set(`${id}-v1`, { id: `${id}-v1`, mesh_id: id, number: 1, kind: 'original', label: 'Reconstruction', plan_id: null, parent_version_id: null, shape: id });
      meshes.set(id, { id, plan_id: null, parent_mesh_id: null, name, structure: id, origin: 'imaging', original: `${id}-v1`, current: `${id}-v1`, updated: stamp() });
      return present(meshes.get(id)!);
    },
    /** A request waits here until it is let through */
    hold(request: string): { arrived: Promise<void>; release: () => void } {
      let arrive = (): void => undefined;
      let release = (): void => undefined;
      const arrived = new Promise<void>((resolve) => (arrive = resolve));
      const released = new Promise<void>((resolve) => (release = resolve));
      state.before = (name) => {
        if (name !== request) return undefined;
        state.before = null;
        arrive();
        return released;
      };
      return { arrived, release };
    },
  };
});

vi.mock('@/lib/api/client', async (original) => {
  const actual = await original<typeof import('@/lib/api/client')>();
  const { referencedIds: referenced } = await import('./plan-data');
  const arrive = async (request: string): Promise<void> => {
    server.state.requests.push(request);
    const answer = await server.state.before?.(request);
    if (answer instanceof Error) throw answer;
  };
  const invalid = (message: string) => new actual.ApiError(422, 'invalid_value', message);
  const planOut = (plan: { id: string; name: string; revision: number; data: unknown }, data: unknown) => ({ id: plan.id, case_id: 'case', name: plan.name, revision: plan.revision, is_preferred: false, description: null, approach: null, updated_at: `at-${plan.revision}`, data });
  const check = (data: PlanData): void => {
    const missing = [...referenced(data).versions].filter((id) => !server.versions.has(id));
    if (missing.length) throw new actual.ApiError(422, 'unknown_mesh_version', `The plan refers to ${missing.length} surfaces that do not exist in this case. Reload the case and try again.`);
  };
  const fake = {
    meshes: {
      async list(_caseId: string, planId?: string) {
        await arrive('GET /meshes');
        return server.list(planId ?? null);
      },
      async create(_caseId: string, meta: { name: string; structure: string; origin: string; plan_id: string | null; parent_mesh_id: string | null; label: string }, geometry: { name: string }) {
        await arrive('POST /meshes');
        if (!meta.plan_id || !server.plans.has(meta.plan_id)) throw invalid('This case has no such plan.');
        if (meta.parent_mesh_id && !server.meshes.has(meta.parent_mesh_id)) throw invalid('This case has no such mesh.');
        const [id, versionId] = [server.id('M'), server.id('V')];
        server.versions.set(versionId, { id: versionId, mesh_id: id, number: 1, kind: 'simulated', label: meta.label, plan_id: meta.plan_id, parent_version_id: null, shape: geometry.name });
        server.meshes.set(id, { id, plan_id: meta.plan_id, parent_mesh_id: meta.parent_mesh_id, name: meta.name, structure: meta.structure, origin: meta.origin, original: versionId, current: versionId, updated: server.stamp() });
        return server.mesh(id);
      },
      async addVersion(id: string, meta: { kind: string; label: string; plan_id: string | null; parent_version_id: string }, geometry: { name: string }) {
        await arrive(`POST /meshes/${id}/versions`);
        const mesh = server.meshes.get(id);
        if (!mesh) throw new actual.ApiError(404, 'not_found', 'This mesh does not exist.');
        if (server.versions.get(meta.parent_version_id)?.mesh_id !== id) throw invalid('This mesh has no such version.');
        const versionId = server.id('V');
        const number = [...server.versions.values()].filter((v) => v.mesh_id === id).length + 1;
        server.versions.set(versionId, { id: versionId, mesh_id: id, number, kind: meta.kind, label: meta.label, plan_id: meta.kind === 'edited' ? null : meta.plan_id, parent_version_id: meta.parent_version_id, shape: geometry.name });
        mesh.updated = server.stamp();
        if (meta.kind === 'edited') mesh.current = versionId;
        return server.versions.get(versionId);
      },
      async restore(id: string, versionId: string) {
        await arrive(`POST /meshes/${id}/restore`);
        const mesh = server.meshes.get(id);
        if (!mesh || server.versions.get(versionId)?.mesh_id !== id) throw invalid('This mesh has no such version.');
        if (mesh.current !== versionId) Object.assign(mesh, { current: versionId, updated: server.stamp() });
        return server.mesh(id);
      },
      async versions(id: string) {
        await arrive(`GET /meshes/${id}/versions`);
        return [...server.versions.values()].filter((v) => v.mesh_id === id).reverse();
      },
    },
    plans: {
      async create(_caseId: string, body: { name: string; data: PlanData }) {
        await arrive('POST /plans');
        check(body.data);
        const plan = { id: server.id('P'), name: body.name, revision: 1, data: structuredClone(body.data) };
        server.plans.set(plan.id, plan);
        return planOut(plan, plan.data);
      },
      async save(id: string, body: { revision: number; name?: string; data?: PlanData }) {
        await arrive(`PUT /plans/${id}`);
        const plan = server.plans.get(id)!;
        if (plan.revision !== body.revision) throw new actual.ApiError(409, 'revision_conflict', 'Somebody else saved this plan in the meantime. Load their version, or save yours as a branch.');
        if (body.data) check(body.data);
        Object.assign(plan, { revision: plan.revision + 1, name: body.name ?? plan.name, data: body.data ? structuredClone(body.data) : plan.data });
        return planOut(plan, null);
      },
      async get(id: string) {
        await arrive(`GET /plans/${id}`);
        const plan = server.plans.get(id)!;
        return planOut(plan, structuredClone(plan.data));
      },
    },
  };
  return { ...actual, api: fake };
});

/** Surfaces in memory, by version: the name each was made with */
const memory = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../session', async (original) => ({
  ...(await original<typeof import('../session')>()),
  hasSession: () => true,
  session: () => ({
    meshes: {
      put: async (id: string, data: unknown) => void memory.set(id, data),
      rename(from: string, to: string): void {
        if (memory.has(from)) memory.set(to, memory.get(from));
        memory.delete(from);
      },
      async data(id: string) {
        if (!memory.has(id)) throw new Error('This surface is no longer in memory. Reload the page.');
        return memory.get(id);
      },
      // What is not in memory is read from the server.
      load: async ({ id }: { id: string }) => memory.get(id) ?? { name: server.versions.get(id)!.shape },
    },
    background: { encode: async (data: unknown) => data },
  }),
}));

/** The question that is asked before unsaved work is given up, and the answer the user gives */
const asked = vi.hoisted(() => ({ answer: false, requests: [] as { title: string; body?: unknown; confirmLabel: string }[] }));
vi.mock('@/components/ui', async (original) => ({
  ...(await original<typeof import('@/components/ui')>()),
  confirm: async (request: { title: string; body?: unknown; confirmLabel: string }) => {
    asked.requests.push(request);
    return asked.answer;
  },
}));

const shape = (name: string) => ({ positions: new Float32Array(9), indices: new Uint32Array(3), name }) as unknown as MeshData;
const networkDown = () => new ApiError(0, 'network_error', 'The server cannot be reached. Check the connection.');
const status = () => usePlan.getState().status;
const names = (data: PlanData, meshes: Mesh[]) => data.stages.map((stage) => stage.objects.map((o) => meshes.find((m) => m.id === o.mesh_id)?.name));
const storedData = (planId: string) => server.plans.get(planId)!.data as PlanData;
const shown = () => currentStage().objects.map((o) => findMesh(o.mesh_id)?.name);
/** Another window or another person stores the plan in between. */
const theySave = (planId: string): void => void (server.plans.get(planId)!.revision += 1);
const note = (text: string): void => changeStage('Edit notes', (stage) => ({ ...stage, notes: text }));

/** Opens a stored plan of a case with these reconstructions. */
async function open(...anatomy: Mesh[]): Promise<string> {
  useCase.setState({ status: 'ready', case: { id: 'case' } as Case, readOnly: false, meshes: anatomy, plans: [] });
  openPlan(null, anatomy);
  const plan = await api.plans.create('case', { name: 'Plan 1', data: usePlan.getState().document.data });
  openPlan(plan, anatomy);
  server.state.requests.length = 0;
  return plan.id;
}
/** A second plan of the case, as it is when it was just started. */
async function otherPlan(): Promise<string> {
  const { id } = await api.plans.create('case', { name: 'Plan 2', data: storedData(usePlan.getState().meta.id!) });
  server.state.requests.length = 0;
  return id;
}

/** The skull gets an opening; the bone flap is a new object, stored flat and shown turned back. */
async function craniotomy(): Promise<void> {
  const cut = await addVersion('skull', shape('opening'), { kind: 'simulated', label: 'Craniotomy', parent: 'skull-v1' });
  const flap = await addMesh({ name: 'Bone flap', structure: 'bone_flap', group: 'Simulation', color: '#eeeeee', opacity: 1, parentMeshId: 'skull', label: 'Craniotomy' }, shape('flap'));
  const turned = await addVersion(flap.mesh_id, shape('turned'), { kind: 'simulated', label: 'Reflected 60°', parent: flap.version_id });
  changeStage('Craniotomy', (stage) => ({
    ...stage,
    objects: [...stage.objects.map((o) => (o.mesh_id === 'skull' ? { ...o, version_id: cut } : o)), { ...flap, version_id: turned, flap: { rest_version_id: flap.version_id, angle_deg: 60, bend_radius_mm: 4 } as FlapPose }],
    operations: [{ id: 'op', type: 'craniotomy', label: 'Craniotomy', at: '', params: {}, metrics: [], changes: [{ mesh_id: 'skull', before_version_id: 'skull-v1', after_version_id: cut }, { mesh_id: flap.mesh_id, before_version_id: null, after_version_id: turned }] }],
  }));
}
/** A plan with a craniotomy that somebody else stored again, and a change made here that was refused for it. */
async function conflict(): Promise<string> {
  const planId = await open(server.anatomy('skull', 'Skull'));
  await craniotomy();
  await save();
  expect(status()).toBe('saved');
  theySave(planId);
  note('Mine');
  await save();
  expect(status()).toBe('conflict');
  return planId;
}

let stop: () => void = () => undefined;
let unfollow: () => void = () => undefined;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { location: { href: 'https://neuroptra.test/cases/case/workstation' }, history: { replaceState: () => undefined }, addEventListener: () => undefined, removeEventListener: () => undefined });
  vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => undefined, removeEventListener: () => undefined });
  server.reset();
  memory.clear();
  localVersions.clear();
  Object.assign(asked, { answer: false, requests: [] });
  useUi.setState({ dialog: null });
  useBusy.setState({ label: null });
  pending.current = null;
  stop = startAutosave();
  // As in the open workstation: the plan follows the surfaces of the case.
  unfollow = useCase.subscribe((state, before) => state.meshes !== before.meshes && followMeshes(state.meshes, before.meshes));
});
afterEach(() => {
  unfollow();
  stop();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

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
    expect(server.state.requests).not.toContain(`GET /plans/${other}`);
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
    theySave(planId);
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
    // The connection is down, the user gives the changes up, and the other plan takes a while to arrive.
    let down = true;
    const gates = { plan: Promise.withResolvers<void>(), save: Promise.withResolvers<void>(), atPlan: Promise.withResolvers<void>(), atSave: Promise.withResolvers<void>() };
    server.state.before = (request) => {
      if (request === `GET /plans/${other}`) {
        gates.atPlan.resolve();
        return gates.plan.promise;
      }
      if (!request.startsWith('PUT ')) return undefined;
      if (down) return networkDown();
      gates.atSave.resolve();
      return gates.save.promise;
    };
    asked.answer = true;
    const switching = switchPlan(other);
    await gates.atPlan.promise;
    // The connection is back, and saving tries again before the other plan is there.
    down = false;
    const retry = save();
    await gates.atSave.promise;
    gates.plan.resolve();
    expect(await switching).toBe(true);
    gates.save.resolve();
    await retry;
    // The work reached its own plan after all. The plan that is open knows nothing of it.
    expect(storedData(planId).stages[0].notes).toBe('Mine');
    expect(usePlan.getState()).toMatchObject({ status: 'saved', saveError: null, meta: { id: other, name: 'Plan 2', revision: 1 } });
    expect(server.plans.get(other)).toMatchObject({ revision: 1 });
    expect(currentStage().notes).not.toBe('Mine');
  });
});
