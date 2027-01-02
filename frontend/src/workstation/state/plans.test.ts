import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useToasts } from '@/components/ui/feedback';
import { ApiError } from '@/lib/api/client';
import type { Case, Mesh, Operation, Plan, PlanData, TissueRecord, Trajectory } from '@/lib/api/types';
import { IDENTITY } from '@/lib/vec';
import { saveState } from '../panels/save-state';
import { useCase } from './case';
import { noteFinalIds } from './ids';
import { OVERLAP_NOTICE, REPLACED_NOTICE, RESIZED_NOTICE } from './measures';
import { busy, pending, useBusy } from './operations';
import { changeStage, currentStage, localVersions, openPlan, usePlan } from './plan';
import { adoptMeshes, initialPlanData, insertStage, updateStage } from './plan-data';
import { branchFrom, deletePlan, figureCell, FIGURES, formatFigure, goToPlan, newPlan, openFigures, planFigures, restoreRevision, storedFigures, storedVolumes, tumorVersions, type Figures, type VolumeOf } from './plans';
import { hasUnsaved, save, startAutosave } from './sync';
import { JOINED_NOTICE, MISSING_NOTICE, SIZES_NOTICE, UNRECORDED_NOTICE, useTissue } from './tissue';
import { useUi } from './ui';
import { switchPlan } from './workspace';

/** A stand-in for the server: the plans of a case. It refuses what the real one refuses (docs/API.md, section 11). */
const server = vi.hoisted(() => ({ plans: new Map<string, Plan>(), meshes: [] as Mesh[], requests: [] as string[], before: null as null | ((request: string) => unknown), reading: null as null | ((id: string) => unknown) }));
vi.mock('@/lib/api/client', async (original) => {
  const actual = await original<typeof import('@/lib/api/client')>();
  const change = async (request: string, id: string, revision: number): Promise<Plan> => {
    server.requests.push(`${request} ${id} at ${revision}`);
    await server.before?.(request);
    const plan = server.plans.get(id);
    if (!plan) throw new actual.ApiError(404, 'not_found', 'Not found.');
    if (plan.revision !== revision) throw new actual.ApiError(409, 'revision_conflict', 'Somebody else saved this plan in the meantime.');
    return plan;
  };
  const make = async (request: string, name: string, data: PlanData): Promise<Plan> => {
    server.requests.push(`${request} ${name}`);
    await server.before?.(request);
    const plan = { id: `made-${server.plans.size + 1}`, case_id: 'case', name, revision: 1, stage_count: data.stages.length, data: structuredClone(data), updated_at: new Date().toISOString() } as unknown as Plan;
    server.plans.set(plan.id, plan);
    return { ...plan, data: null };
  };
  const plans = {
    list: async () => [...server.plans.values()].map((plan) => ({ ...plan, data: null })),
    async get(id: string) {
      await server.reading?.(id);
      return structuredClone(server.plans.get(id)!);
    },
    create: async (_case: string, body: { name: string; data: PlanData }) => make('POST', body.name, body.data),
    async branch(id: string, name: string, stageId: string) {
      const { data } = server.plans.get(id)!;
      return make('BRANCH', name, { ...data!, stages: data!.stages.slice(0, data!.stages.findIndex((stage) => stage.id === stageId) + 1) });
    },
    async restore(id: string, revision: number) {
      server.requests.push(`RESTORE ${id} at ${revision}`);
      await server.before?.('RESTORE');
      const plan = server.plans.get(id)!;
      const { data } = plan;
      Object.assign(plan, { revision: plan.revision + 1, data: { ...data!, stages: data!.stages.map((stage) => ({ ...stage, notes: `As in version ${revision}` })) } });
      return { ...plan, data: null };
    },
    versions: async (id: string) => [{ revision: server.plans.get(id)!.revision, created_at: new Date().toISOString(), created_by: { id: 'bob', full_name: 'Dr. Bob' }, stage_count: 1 }],
    async save(id: string, body: { revision: number; data: PlanData }) {
      const plan = await change('PUT', id, body.revision);
      Object.assign(plan, { revision: plan.revision + 1, data: structuredClone(body.data) });
      return { ...plan, data: null };
    },
    async remove(id: string, revision: number) {
      await change('DELETE', id, revision);
      server.plans.delete(id);
    },
  };
  const meshes = { list: async () => server.meshes, versions: async (id: string) => (server.requests.push(`versions of ${id}`), server.meshes.filter((m) => m.id === id).flatMap((m) => [m.original_version, m.current_version])) };
  return { ...actual, api: { plans, meshes } };
});
vi.mock('../session', async (original) => ({ ...(await original<typeof import('../session')>()), hasSession: () => true, session: () => ({ meshes: {}, background: {} }) }));
/** The questions a person is asked, the answers, and which dialog of the workstation was open behind each question */
const asked = vi.hoisted(() => ({ questions: [] as { title: string; body?: unknown }[], answers: [] as (boolean | Promise<boolean>)[], behind: [] as unknown[] }));
vi.mock('@/components/ui', async (original) => ({
  ...(await original<typeof import('@/components/ui')>()),
  confirm: async (question: { title: string; body?: unknown }) => {
    asked.questions.push(question);
    asked.behind.push((await import('./ui')).useUi.getState().dialog);
    return asked.answers.shift() ?? false;
  },
}));

const mesh = (id: string, structure: string, volume_ml: number, more: Partial<Mesh> = {}): Mesh =>
  ({ id, structure, plan_id: null, origin: 'segmentation', color: '#ffffff', opacity: 1, parent_mesh_id: null, current_version: { id: `${id}-v1`, volume_ml, quality: {} }, original_version: { id: `${id}-v1`, volume_ml, quality: {} }, left_behind_ids: [], reconstruction_ids: [`${id}-v1`], ...more }) as unknown as Mesh;
const MESHES = [mesh('skull', 'skull', 600), mesh('brain', 'brain', 1200), mesh('tumor', 'tumor', 20)];
const VOLUMES: Record<string, number> = { 'skull-v1': 600, 'brain-v1': 1200, 'tumor-v1': 20, 'tumor-v2': 5, 'piece-v1': 4 };
const volumeOf: VolumeOf = ({ version_id }) => VOLUMES[version_id] ?? null;
const operation = (type: string, metrics: Record<string, number>, meshIds: string[] = []): Operation =>
  ({ id: type, type, label: '', at: '', params: {}, changes: meshIds.map((mesh_id) => ({ mesh_id, before_version_id: null, after_version_id: null })), metrics: Object.entries(metrics).map(([key, value]) => ({ key, label: key, value, unit: 'mL', basis: 'simulated' })) }) as Operation;
/** A plan whose second step has these operations. */
function planWith(...operations: Operation[]): PlanData {
  const data = initialPlanData(MESHES);
  const next = insertStage(data, data.stages[0].id, 'Surgery', 'resection');
  return updateStage(next, next.stages[1].id, (s) => ({ ...s, operations }));
}

/** What the surfaces say of themselves that the steps of these plans have made */
const says = (known: Record<string, Partial<TissueRecord> | null>): void =>
  useTissue.setState({ known: Object.fromEntries(Object.entries(known).map(([id, record]) => [id, record && { scale: 1, tumors: ['tumor'], other: false, ...record }])) });

describe('figures of a plan', () => {
  beforeEach(() => says({ 'tumor-v2': { pieces: [['tumor', 'cut.0']] }, 'piece-v1': { pieces: [['tumor', 'cut.1']] }, 'tumor-resected': {} }));

  it('adds up openings and removed volumes by tissue', () => {
    const figures = planFigures(planWith(
      operation('incision', { incision_length: 120 }), operation('incision', { incision_length: 30 }),
      operation('craniotomy', { opening_inner_area: 18, opening_area: 21, bone_lost: 1.5 }),
      operation('dura', { dural_opening: 12 }),
      operation('corridor', { 'removed:brain': 3, 'removed:tumor': 2, removed: 5 }),
      operation('carve', { removed: 0.5 }, ['skull']),
      operation('carve', { removed: 0.25 }, ['brain']),
      // Bone and brain in one stroke: nobody can tell how much of which
      operation('carve', { removed: 9 }, ['skull', 'brain']),
    ), MESHES, volumeOf);
    expect(figures).toMatchObject({ incision: 150, boneOpening: 18, boneRemoved: 2, dura: 12, tissue: 3.25 });
    // … and both figures say so.
    for (const key of ['boneRemoved', 'tissue'] as const) expect(figureCell(key, figures)?.notice).toContain('different tissues');
    expect(figureCell('dura', figures)?.notice).toBeNull();
  });

  it('takes nothing for removed tissue that is only opened along with a tumor', () => {
    // In the images brain and tumor fill the same place. The stroke took tumor: the brain has lost nothing besides it.
    const stroke = { ...operation('carve', { removed: 2 }, ['tumor', 'cavity', 'brain']), params: { targets: ['tumor'], around: ['brain'] } };
    const figures = planFigures(planWith(stroke), [...MESHES, mesh('cavity', 'cavity', 2, { origin: 'simulation' })], volumeOf);
    expect(figureCell('tissue', figures)).toBeNull();
    // Strokes that were made on both
    const both = planFigures(planWith({ ...stroke, params: { targets: ['tumor', 'brain'] } }), MESHES, volumeOf);
    expect(figureCell('tissue', both)).toEqual({ text: '–', notice: expect.stringContaining('different tissues') });
    expect(figureCell('boneRemoved', both)).toBeNull();
  });

  it('counts an incision once when a flap is reflected along it later', () => {
    const line = [[0, 0, 92], [10, 0, 91.5], [20, 0, 89.8]];
    const incision = { ...operation('incision', { incision_length: 120 }), params: { line, flap: false } };
    // The operation says by itself that it cut nothing, or, when it was stored before it could, it repeats the line.
    const reflected = { ...operation('incision', {}), params: { line, flap: true, cutBefore: true } };
    const before = { ...operation('incision', { incision_length: 120 }), params: { line: line.map((p) => [...p]), flap: true } };
    expect(planFigures(planWith(incision, reflected), MESHES, volumeOf).incision).toBe(120);
    expect(planFigures(planWith(incision, before), MESHES, volumeOf).incision).toBe(120);
    // A flap cut in one go elsewhere is an incision of its own, and so is a second cut.
    const elsewhere = { ...operation('incision', { incision_length: 90 }), params: { line: [[0, 40, 80], [0, 50, 75]], flap: true } };
    expect(planFigures(planWith(incision, before, elsewhere, { ...incision, params: { line: [[5, 5, 91]], flap: false }, metrics: operation('incision', { incision_length: 30 }).metrics }), MESHES, volumeOf).incision).toBe(240);
  });

  it('says nothing about work that is not planned', () => {
    const figures = planFigures(planWith(), MESHES, volumeOf);
    expect(figures).toEqual({ extent: 0, residual: 20 });
  });

  it('measures the resection in the last step and counts separated parts until they are taken out', () => {
    let data = planWith();
    const piece = mesh('piece', 'tumor', 4, { origin: 'simulation', parent_mesh_id: 'tumor' });
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: [...s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, version_id: 'tumor-v2' } : o)), { ...s.objects[0], mesh_id: 'piece', version_id: 'piece-v1' }] }));
    const whole = planFigures(data, [...MESHES, piece], volumeOf);
    expect(whole.residual).toBe(9);
    expect(whole.extent).toBeCloseTo(55, 9);
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'piece' ? { ...o, visible: false } : o)) }));
    expect(planFigures(data, [...MESHES, piece], volumeOf)).toMatchObject({ residual: 5, extent: 75 });
    // Hiding the tumor itself is not removing it.
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, visible: false } : o)) }));
    expect(planFigures(data, [...MESHES, piece], volumeOf).extent).toBe(75);
    // A tumor removed in one piece is gone from the step. Without the operation that removed it, nothing tells where it is.
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.filter((o) => o.mesh_id === 'skull') }));
    expect(figureCell('extent', planFigures(data, [...MESHES, piece], volumeOf))).toEqual({ text: '–', notice: MISSING_NOTICE });
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, operations: [{ ...operation('resect', {}), changes: [{ mesh_id: 'tumor', before_version_id: 'tumor-v1', after_version_id: null }] }] }));
    expect(planFigures(data, [...MESHES, piece], volumeOf)).toMatchObject({ residual: 0, extent: 100 });
  });

  it('gives no extent while a volume is unknown', () => {
    let data = planWith();
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, version_id: 'not-measured' } : o)) }));
    const figures = planFigures(data, MESHES, volumeOf);
    expect(figures.extent).toBeUndefined();
    expect(figures.residual).toBeUndefined();
  });

  it('counts tissue that the structures of a corridor share once', () => {
    // An automatic brain contains the edema: 10.2 mL of tissue are gone, not 16.6.
    const corridor = operation('corridor', { 'removed:brain': 10.2, 'removed:edema': 6.4, removed: 10.2 });
    expect(planFigures(planWith(corridor), [...MESHES, mesh('edema', 'edema', 60)], volumeOf).tissue).toBe(10.2);
    // One structure: the operation has no total.
    expect(planFigures(planWith(operation('corridor', { 'removed:brain': 3 })), MESHES, volumeOf).tissue).toBe(3);
    // A total that includes tumor is not the tissue removed.
    expect(planFigures(planWith(operation('corridor', { 'removed:brain': 3, 'removed:tumor': 2, removed: 4 })), MESHES, volumeOf).tissue).toBe(3);
  });

  it('does not say that a retraction removes nothing', () => {
    // The slit it makes is not among its figures. What is not known is left out, and never given as 0.00 mL.
    const retraction = { ...operation('corridor', { corridor_length: 40, retraction: 6.5 }, ['brain', 'arteries']), params: { method: 'retraction', targets: ['brain'], follow: ['arteries'] } };
    expect(planFigures(planWith(retraction), MESHES, volumeOf).tissue).toBeUndefined();
    expect(planFigures(planWith(operation('corridor', { 'removed:brain': 3 }), retraction), MESHES, volumeOf).tissue).toBe(3);
    const measured = planFigures(planWith({ ...retraction, metrics: [...retraction.metrics, ...operation('corridor', { 'removed:brain': 0.82 }).metrics] }), MESHES, volumeOf);
    expect(measured.tissue).toBe(0.82);
    // Another plan may give a figure for the same column. Neither the dash nor a sum without the slit is all there is to say.
    const cell = (...operations: Operation[]) => figureCell('tissue', planFigures(planWith(...operations), MESHES, volumeOf));
    expect(cell(retraction)).toEqual({ text: '–', notice: expect.stringContaining('slit of a retraction') });
    expect(cell(operation('corridor', { 'removed:brain': 3 }), retraction, retraction)).toEqual({ text: '3.00 mL', notice: cell(retraction)!.notice });
    expect(figureCell('tissue', measured)).toEqual({ text: '0.82 mL', notice: null });
    // Only vessels were pushed aside: nothing was cut.
    expect(cell({ ...retraction, params: { ...retraction.params, targets: ['skull'] } })).toBeNull();
    expect(cell()).toBeNull();
  });

  it('reads a plan in which the figures of a corridor have no key: it does not say how much was taken out', () => {
    const corridor = { ...operation('corridor', {}, ['brain']), metrics: [{ label: 'Brain removed', value: 3, unit: 'mL' }] } as unknown as Operation;
    expect(figureCell('tissue', planFigures(planWith(corridor), MESHES, volumeOf))).toEqual({ text: '–', notice: expect.stringContaining('slit of a retraction') });
  });

  it('counts bone drilled out of a flap once when the flap is taken away', () => {
    const flap = mesh('flap', 'bone_flap', 12, { origin: 'simulation', parent_mesh_id: 'skull' });
    const changed = (...ids: string[]) => ids.map((mesh_id) => ({ mesh_id, before_version_id: `${mesh_id}-v1`, after_version_id: `${mesh_id}-v2` }));
    const craniotomy = { ...operation('craniotomy', { flap_volume: 12, bone_lost: 3 }), params: { flap: 'lift' }, changes: [...changed('skull'), { mesh_id: 'flap', before_version_id: null, after_version_id: 'flap-v1' }] };
    const drill = (...ids: string[]) => ({ ...operation('carve', { removed: 0.5 }), changes: changed(...ids) });
    const figures = (flapShown: boolean, volumes: VolumeOf, ...operations: Operation[]) => {
      const data = planWith(craniotomy, ...operations);
      return planFigures(updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: [...s.objects, { ...s.objects[0], mesh_id: 'flap', version_id: 'flap-v2', visible: flapShown }] })), [...MESHES, flap], volumes);
    };
    const removed = (flapShown: boolean, ...operations: Operation[]) => figures(flapShown, volumeOf, ...operations).boneRemoved;
    // The flap counts with the volume it was cut out with: what was drilled out of it later is part of that.
    expect(removed(false, drill('flap'))).toBe(15);
    expect(removed(false, drill('flap'), drill('skull'))).toBe(15.5);
    // Put back, it has a hole.
    expect(removed(true, drill('flap'))).toBe(3.5);
    // One stroke through skull and flap has one number. How much of it was flap follows from the volumes of the flap before and after it.
    const known: VolumeOf = ({ version_id }) => ({ 'flap-v1': 12, 'flap-v2': 11.8 })[version_id] ?? volumeOf({ version_id, transform: IDENTITY });
    const across = figures(false, known, drill('skull', 'flap'));
    expect(across.boneRemoved).toBeCloseTo(15.3, 9);
    expect(figureCell('boneRemoved', across)?.notice).toBeNull();
    expect(figures(true, known, drill('skull', 'flap')).boneRemoved).toBe(3.5);
    // Drilled away completely by that stroke
    const all = { ...drill('skull', 'flap'), metrics: operation('carve', { removed: 12.4 }).metrics };
    expect(figures(false, known, { ...all, changes: all.changes.map((c) => (c.mesh_id === 'flap' ? { ...c, after_version_id: null } : c)) }).boneRemoved).toBeCloseTo(15.4, 9);
    // A stroke that says how much it took of the flap needs no volumes.
    const told = { ...drill('skull', 'flap'), metrics: operation('carve', { removed: 0.5, 'removed:skull': 0.3, 'removed:flap': 0.2 }).metrics };
    expect(figures(false, volumeOf, told).boneRemoved).toBeCloseTo(15.3, 9);
    expect(figureCell('boneRemoved', figures(false, volumeOf, told))?.notice).toBeNull();
    // Volumes that are not known, or that cannot belong to this stroke: it counts as a whole, and the figure says so.
    const heavier: VolumeOf = ({ version_id }) => ({ 'flap-v1': 12, 'flap-v2': 11 })[version_id] ?? null;
    for (const volumes of [volumeOf, heavier]) expect(figureCell('boneRemoved', figures(false, volumes, drill('skull', 'flap')))).toEqual({ text: '15.5 mL', notice: expect.stringContaining('counts twice') });
  });

  it('counts a bone flap that is taken away as bone removed, and not one that the last step shows', () => {
    const flap = mesh('flap', 'bone_flap', 12, { origin: 'simulation', parent_mesh_id: 'skull' });
    const craniotomy = (params: Record<string, unknown>): Operation =>
      ({ ...operation('craniotomy', { opening_inner_area: 22, flap_volume: 12, bone_lost: 3 }), params, changes: [{ mesh_id: 'skull', before_version_id: 'skull-v1', after_version_id: 'skull-v2' }, { mesh_id: 'flap', before_version_id: null, after_version_id: 'flap-v1' }] });
    const withFlap = (visible: boolean | null, params: Record<string, unknown>): PlanData => {
      const data = planWith(craniotomy(params));
      return visible === null ? data : updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: [...s.objects, { ...s.objects[0], mesh_id: 'flap', version_id: 'flap-v1', visible }] }));
    };
    // "Take away" makes the flap without showing it.
    expect(planFigures(withFlap(false, { flap: 'remove' }), [...MESHES, flap], volumeOf).boneRemoved).toBe(15);
    expect(planFigures(withFlap(true, { flap: 'lift' }), [...MESHES, flap], volumeOf).boneRemoved).toBe(3);
    // Taken away at first and put back in the last step: it does not count. Lifted at first and taken away later: it counts.
    expect(planFigures(withFlap(true, { flap: 'remove' }), [...MESHES, flap], volumeOf).boneRemoved).toBe(3);
    expect(planFigures(withFlap(false, { flap: 'lift' }), [...MESHES, flap], volumeOf).boneRemoved).toBe(15);
    // A step that no longer holds the flap at all
    expect(planFigures(withFlap(null, { flap: 'lift' }), [...MESHES, flap], volumeOf).boneRemoved).toBe(15);
    // Operations that do not say which structure they made: what was chosen for the flap decides.
    const bare = (flapOption: string) => ({ ...operation('craniotomy', { flap_volume: 12, bone_lost: 3 }), params: { flap: flapOption } });
    expect(planFigures(planWith(bare('remove')), MESHES, volumeOf).boneRemoved).toBe(15);
    expect(planFigures(planWith(bare('in-place')), MESHES, volumeOf).boneRemoved).toBe(3);
  });

  describe('of a plan whose tumor surface was replaced in the case since', () => {
    /** The case now has version 2 of the tumor, 30 mL. The plan was made with version 1 of 20 mL and resects it down to 4 mL. */
    const rebuilt = [MESHES[0], MESHES[1], mesh('tumor', 'tumor', 30, { name: 'Glioma', current_version: { id: 'tumor-v2', volume_ml: 30 } } as unknown as Partial<Mesh>)];
    const volumes: VolumeOf = ({ version_id }) => ({ 'tumor-v1': 20, 'tumor-v2': 30, 'tumor-resected': 4 })[version_id] ?? null;
    const resected = (): PlanData => {
      const data = planWith();
      return updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, version_id: 'tumor-resected' } : o)) }));
    };

    it('measures the extent against the surface in its first step, as the report does', () => {
      const figures = planFigures(resected(), rebuilt, volumes);
      expect(figures.residual).toBe(4);
      expect(figures.extent).toBeCloseTo(80, 9);
      expect(figures.replacedTumors).toEqual(['Glioma']);
      // A plan in which nothing is resected yet has an extent of 0, not of a third.
      expect(planFigures(planWith(), rebuilt, volumes)).toMatchObject({ extent: 0, residual: 20, replacedTumors: ['Glioma'] });
    });

    it('does not mark a plan that shows the surface the case has', () => {
      expect(planFigures(resected(), MESHES, volumes).replacedTumors).toBeUndefined();
      // The open plan has a correction that is not stored yet: that one counts as the reconstruction.
      expect(planFigures(resected(), rebuilt, volumes, { reconstruction: () => 'tumor-v1' }).replacedTumors).toBeUndefined();
    });

    it('marks its extent and its residual in the comparison, with the words of the panel', () => {
      const figures = planFigures(resected(), rebuilt, volumes);
      expect(figureCell('extent', figures)).toEqual({ text: '80%', notice: REPLACED_NOTICE });
      expect(figureCell('residual', figures)).toEqual({ text: '4.00 mL', notice: REPLACED_NOTICE });
      expect(figureCell('boneRemoved', { ...figures, boneRemoved: 12 })).toEqual({ text: '12.0 mL', notice: null });
      expect(figureCell('extent', planFigures(resected(), MESHES, volumes))).toEqual({ text: '80%', notice: null });
    });

    it('counts a correction made in the open plan as the reconstruction, stored or not', () => {
      useCase.setState({ meshes: MESHES });
      const data = resected();
      const corrected = { data: { ...data, stages: [updateStage(data, data.stages[0].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, version_id: 'tumor-local' } : o)) })).stages[0], data.stages[1]] }, corrected: { tumor: 'tumor-local' } };
      const known: VolumeOf = (object) => (object.version_id.startsWith('tumor-local') || object.version_id === 'tumor-stored' ? 16 : volumes(object));
      localVersions.set('tumor-local', { mesh_id: 'tumor', kind: 'edited', label: 'Smooth Tumor', parent: 'tumor-v1' });
      expect(openFigures(corrected, MESHES, known)).toEqual({ extent: 75, residual: 4 });
      // Saving gives it another id. Whatever still has the old one means the same surface.
      noteFinalIds(new Map([['tumor-local', 'tumor-stored']]));
      localVersions.clear();
      useTissue.setState(({ known: read }) => ({ known: { ...read, 'tumor-stored': 'reconstruction' } }));
      expect(openFigures({ ...corrected, corrected: { tumor: 'tumor-stored' } }, MESHES, known).replacedTumors).toBeUndefined();
      // Without a correction, the plan shows a surface that the case does not have.
      expect(openFigures({ ...corrected, corrected: {} }, MESHES, known).replacedTumors).toHaveLength(1);
    });
  });

  describe('of a plan with steps that are out of date', () => {
    const OUTDATED = 'Steps are out of date: open the plan and choose Update.';
    const notices = (figures: Figures) => Object.fromEntries(FIGURES.map(({ key }) => [key, figureCell(key, figures)?.notice]));
    /** A resection as the plan stores it: what the tumor was before, and what is left of it. */
    const resection = (before: string, after: string): Operation => ({ ...operation('resect', {}), changes: [{ mesh_id: 'tumor', before_version_id: before, after_version_id: after }] });
    const showing = (data: PlanData, step: number, version: string): PlanData =>
      updateStage(data, data.stages[step].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, version_id: version } : o)) }));

    it('says so with every figure that an update can change', () => {
      const opened = planWith(operation('craniotomy', { opening_inner_area: 18, bone_lost: 1.5 }));
      let data = insertStage(opened, opened.stages[1].id, 'Resection', 'resection');
      const path = { id: 'path', preferred: true, points: [[0, 0, 0], [30, 40, 0]] } as unknown as Trajectory;
      data = updateStage(data, data.stages[2].id, (s) => ({ ...s, operations: [operation('dura', { dural_opening: 12 })], trajectories: [path] }));
      const before = planFigures(data, MESHES, volumeOf);
      expect(before.outdated).toBeUndefined();
      expect(notices(before)).toEqual({ boneOpening: null, boneRemoved: null, dura: null, extent: null, residual: null, path: null });
      // The opening was changed since. The step after it still shows what the old one led to; the opening itself is as it says.
      const changed = planFigures(updateStage(data, data.stages[1].id, (s) => ({ ...s, updated_at: '2999-01-01T00:00:00.000Z' })), MESHES, volumeOf);
      expect(changed.outdated).toBe(OUTDATED);
      expect(notices(changed)).toEqual({ boneOpening: null, boneRemoved: null, dura: OUTDATED, extent: OUTDATED, residual: OUTDATED, path: null });
      // A step that is not out of date itself, but is built on one that is, is computed again as well.
      const closed = insertStage(data, data.stages[2].id, 'Closure', 'custom');
      const later = updateStage(closed, closed.stages[3].id, (s) => ({ ...s, operations: [operation('incision', { incision_length: 40 })] }));
      expect(notices(planFigures(updateStage(later, later.stages[1].id, (s) => ({ ...s, updated_at: '2999-01-01T00:00:00.000Z' })), MESHES, volumeOf)).incision).toBe(OUTDATED);
    });

    it('marks the extent of resection when the tumor was built again under a plan that is open', () => {
      // 27 % of 20 mL were removed. The surface has 30 mL now, and the step still shows what was left of the old one.
      const volumes: VolumeOf = ({ version_id }) => ({ 'tumor-v1': 20, 'tumor-rebuilt': 30, 'tumor-resected': 14.6 })[version_id] ?? null;
      const data = showing(planWith(resection('tumor-v1', 'tumor-resected')), 1, 'tumor-resected');
      expect(figureCell('extent', planFigures(data, MESHES, volumes))).toEqual({ text: '27%', notice: null });
      const rebuilt = MESHES.map((m) => (m.id === 'tumor' ? { ...m, current_version: { ...m.current_version, id: 'tumor-rebuilt' } } : m));
      useCase.setState({ meshes: rebuilt });
      const figures = openFigures({ data: adoptMeshes(data, rebuilt, MESHES), corrected: {} }, rebuilt, volumes);
      const here = 'Steps are out of date: choose Update in the timeline.'; // the plan is open already
      expect([figureCell('extent', figures), figures.outdated]).toEqual([{ text: '51%', notice: here }, here]);
    });

    it('marks a stored plan as it is marked when it is opened', async () => {
      // Its step began with another surface than the one before it shows. Such plans were stored before the steps were marked for that.
      server.plans.set('old', { id: 'old', case_id: 'case', name: 'Old', revision: 1, data: planWith(resection('tumor-v0', 'tumor-v2')) } as unknown as Plan);
      server.meshes = MESHES.map((m) => (m.id === 'tumor' ? { ...m, reconstruction_ids: ['tumor-v0', 'tumor-v1'] } : m));
      const figures = await storedFigures({ ...server.plans.get('old')!, data: null }, 'tumor-v1');
      expect([figures.outdated, figureCell('extent', figures)?.notice]).toEqual([OUTDATED, OUTDATED]);
    });

    it('says both when the case has another surface of the tumor, too', () => {
      const data = planWith(resection('tumor-v1', 'tumor-v2'));
      const changed = updateStage(data, data.stages[0].id, (s) => ({ ...s, updated_at: '2999-01-01T00:00:00.000Z' }));
      const figures = planFigures(changed, MESHES, volumeOf, { reconstruction: () => 'tumor-rebuilt' });
      expect(figureCell('residual', figures)).toEqual({ text: '20.0 mL', notice: `${OUTDATED} ${REPLACED_NOTICE}` });
    });
  });

  describe('of a tumor whose parts share space', () => {
    it('says that extent and residual are not exact', () => {
      const data = planWith(operation('dura', { dural_opening: 12 }));
      const of = (version: string) => planFigures(data, MESHES, volumeOf, { caveat: ({ version_id }) => (version_id === version ? OVERLAP_NOTICE : null) });
      expect(figureCell('extent', of('tumor-v1'))).toEqual({ text: '0%', notice: OVERLAP_NOTICE });
      expect(figureCell('residual', of('tumor-v1'))).toEqual({ text: '20.0 mL', notice: OVERLAP_NOTICE });
      expect(figureCell('dura', of('tumor-v1'))?.notice).toBeNull();
      // No figure needs the volume of the skull.
      expect(of('skull-v1').inexact).toBeUndefined();
    });

    it('says so for a stored plan when the server could not find out how much they share', async () => {
      server.plans.set('shared', { id: 'shared', case_id: 'case', name: 'Shared', revision: 1, data: planWith() } as unknown as Plan);
      const plan = { ...server.plans.get('shared')!, data: null };
      const measured = (overlap_mm3: number | null) => MESHES.map((m) => ({ ...m, current_version: { ...m.current_version, quality: { overlap_mm3 } }, original_version: { ...m.original_version, quality: { overlap_mm3 } } }));
      server.meshes = measured(null);
      expect(figureCell('extent', await storedFigures(plan, 'not measured'))?.notice).toContain('could not be measured');
      // What it has found is not part of the volume any more.
      server.meshes = measured(125);
      expect(figureCell('extent', await storedFigures(plan, 'measured'))?.notice).toBeNull();
    });
  });

  it('reads a stored plan again when the tumor gets another surface', async () => {
    const data = planWith();
    server.plans.set('other', { id: 'other', case_id: 'case', name: 'Other', revision: 3, data } as unknown as Plan);
    const plan = { ...server.plans.get('other')!, data: null };
    server.meshes = MESHES.map((m) => ({ ...m, name: m.id }));
    expect(tumorVersions(server.meshes)).toBe('tumor-v1');
    const before = await storedFigures(plan, tumorVersions(server.meshes));
    expect(before).toEqual({ extent: 0, residual: 20 });
    expect(await storedFigures(plan, 'tumor-v1')).toBe(before); // each state is read once
    server.meshes = server.meshes.map((m) => (m.id === 'tumor' ? { ...m, current_version: { ...m.current_version, id: 'tumor-v2' } } : m));
    // What a plan made does not count: only surfaces of the case are replaced.
    expect(tumorVersions([...server.meshes, mesh('piece', 'tumor', 4, { origin: 'simulation' })])).toBe('tumor-v2');
    expect(tumorVersions([...server.meshes, mesh('built', 'tumor', 4, { origin: 'simulation', source_method: 'manual' })])).toBe('tumor-v2 built-v1');
    expect((await storedFigures(plan, 'tumor-v2')).replacedTumors).toEqual(['tumor']);
  });

  it('counts a tumor that the case has got since, as the plan shows it once it is open', async () => {
    const data = planWith({ ...operation('resect', {}), changes: [{ mesh_id: 'tumor', before_version_id: 'tumor-v1', after_version_id: null }] });
    const last = data.stages[1];
    server.plans.set('before', { id: 'before', case_id: 'case', name: 'Before', revision: 1, data: updateStage(data, last.id, (s) => ({ ...s, objects: s.objects.filter((o) => o.mesh_id !== 'tumor') })) } as unknown as Plan);
    const plan = { ...server.plans.get('before')!, data: null };
    server.meshes = [...MESHES];
    expect(await storedFigures(plan, tumorVersions(server.meshes))).toMatchObject({ extent: 100, residual: 0 });
    server.meshes = [...MESHES, mesh('second', 'tumor', 5)];
    const figures = await storedFigures(plan, tumorVersions(server.meshes));
    expect(figures).toMatchObject({ extent: 80, residual: 5 });
    useCase.setState({ meshes: server.meshes });
    const open = adoptMeshes(server.plans.get('before')!.data!, server.meshes);
    expect(openFigures({ data: open, corrected: {} }, server.meshes, (object) => (object.version_id === 'second-v1' ? 5 : volumeOf(object)))).toEqual(figures);
  });

  it('reads the volumes of a bone flap that a stored plan drilled and took away', async () => {
    const flap = (id: string) => ({ ...mesh(id, 'bone_flap', 12, { origin: 'simulation', parent_mesh_id: 'skull' }), current_version: { id: `${id}-v2`, volume_ml: 11.8, quality: {} } }) as unknown as Mesh;
    const made = (id: string) => ({ mesh_id: id, before_version_id: null, after_version_id: `${id}-v1` });
    const drilled = (id: string) => ({ mesh_id: id, before_version_id: `${id}-v1`, after_version_id: `${id}-v2` });
    const data = planWith({ ...operation('craniotomy', { flap_volume: 12, bone_lost: 3 }), changes: [made('flap')] }, { ...operation('craniotomy', {}), changes: [made('other-flap')] }, { ...operation('carve', { removed: 0.5 }), changes: [drilled('skull'), drilled('flap')] });
    server.plans.set('drilled', { id: 'drilled', case_id: 'case', name: 'Drilled', revision: 1, data } as unknown as Plan);
    server.meshes = [...MESHES, flap('flap'), flap('other-flap')];
    server.requests = [];
    expect((await storedFigures({ ...server.plans.get('drilled')!, data: null }, 'tumor-v1')).boneRemoved).toBeCloseTo(15.3, 9);
    // Nothing is asked for that no figure needs.
    expect(server.requests).toEqual(['versions of tumor', 'versions of flap']);
  });

  it('counts a resized tumor of a stored plan with the volume it is shown with', () => {
    const stored = storedVolumes([{ id: 'tumor-v1', volume_ml: 20 }, { id: 'open-v1', volume_ml: null }]);
    const twice = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 5, 6, 7, 1];
    const moved = [0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 5, 6, 7, 1];
    expect(stored({ version_id: 'tumor-v1', transform: IDENTITY })).toBe(20);
    expect(stored({ version_id: 'tumor-v1', transform: moved })).toBe(20);
    expect(stored({ version_id: 'tumor-v1', transform: twice })).toBe(160);
    expect(stored({ version_id: 'open-v1', transform: IDENTITY })).toBeNull();
    expect(stored({ version_id: 'unknown', transform: IDENTITY })).toBeNull();
    // Shrunk to half its width in the last step: that is no resection, and the comparison says what was done.
    let data = planWith();
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, transform: twice.map((v, i) => (i < 12 ? v / 4 : v)) } : o)) }));
    const figures = planFigures(data, MESHES, stored);
    expect(figures).toMatchObject({ residual: 20, extent: 0 });
    expect(figureCell('residual', figures)).toEqual({ text: '20.0 mL', notice: RESIZED_NOTICE });
  });

  it('measures the extent in the size that was reconstructed when a stored plan has the tumor resized in its first step', () => {
    const stored = storedVolumes([{ id: 'tumor-v1', volume_ml: 20 }, { id: 'rest-v1', volume_ml: 8 }]);
    const twice = [2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 6, 7, 1];
    const shownAs = (data: PlanData, step: number, change: { version_id?: string; transform?: number[] }) =>
      updateStage(data, data.stages[step].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, ...change } : o)) }));
    const resect: Operation = { ...operation('resect', { resected: 32 }), changes: [{ mesh_id: 'tumor', before_version_id: 'tumor-v1', after_version_id: 'rest-v1' }] };
    const data = shownAs(planWith(resect), 0, { transform: twice });
    // 8 of 40 mL are left in the size of the first step, which is 4 of 20.
    says({ 'rest-v1': { scale: 2 } });
    expect(planFigures(shownAs(data, 1, { version_id: 'rest-v1' }), MESHES, stored)).toMatchObject({ residual: 4, extent: 80 });
    for (const transform of [IDENTITY, twice]) expect(planFigures(shownAs(data, 1, { transform }), MESHES, stored)).toMatchObject({ residual: 20, extent: 0 });
  });

  describe('of a plan that joins tumors', () => {
    const [SECOND, EDEMA] = [mesh('second', 'tumor', 5, { name: 'Second' }), mesh('edema', 'edema', 60)];
    const all = [...MESHES, SECOND, EDEMA];
    const volumes: VolumeOf = ({ version_id }) => ({ ...VOLUMES, 'second-v1': 5, 'edema-v1': 60, merged: 25, rest: 10, mixed: 65 })[version_id] ?? null;
    /** The last step shows these versions. What is left out is gone from it. */
    const showingOnly = (shown: Record<string, string>): PlanData => {
      const first = initialPlanData(all);
      const data = insertStage(first, first.stages[0].id, 'Surgery', 'resection');
      return updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.filter((o) => o.mesh_id in shown).map((o) => ({ ...o, version_id: shown[o.mesh_id] })) }));
    };

    it('measures what is left of both against what both were', () => {
      says({ merged: { tumors: ['tumor', 'second'] }, rest: { tumors: ['tumor', 'second'] } });
      expect(planFigures(showingOnly({ tumor: 'merged', edema: 'edema-v1' }), all, volumes)).toEqual({ extent: 0, residual: 25 });
      expect(planFigures(showingOnly({ tumor: 'rest', edema: 'edema-v1' }), all, volumes)).toEqual({ extent: 60, residual: 10 });
    });

    it('gives a dash and the reason when nothing tells how much is left', () => {
      const figures = (record: Partial<TissueRecord> | null, shown: Record<string, string>) => {
        says({ merged: record, mixed: record });
        return planFigures(showingOnly(shown), all, volumes);
      };
      for (const [record, shown, why] of [
        [{ tumors: ['tumor', 'second'], scale: null }, { tumor: 'merged' }, SIZES_NOTICE],
        [{ tumors: ['second'], other: true }, { tumor: 'tumor-v1', edema: 'mixed' }, JOINED_NOTICE],
        [null, { tumor: 'merged', second: 'second-v1' }, UNRECORDED_NOTICE],
      ] as const) {
        const found = figures(record as Partial<TissueRecord> | null, shown as Record<string, string>);
        expect(found).toMatchObject({ inexact: { extent: [why], residual: [why] } });
        for (const key of ['extent', 'residual'] as const) expect(figureCell(key, found)).toEqual({ text: '–', notice: why });
      }
      // What is still being read is not said to be unknown.
      useTissue.setState({ known: {} });
      expect(planFigures(showingOnly({ tumor: 'merged' }), all, volumes)).toEqual({});
    });

    it('says of a model of a simulated surface that it is not counted beside the tumors', () => {
      const built = mesh('built', 'tumor', 3, { name: 'Tumor (from surface)', origin: 'simulation', source_method: 'manual' });
      const first = initialPlanData([...all, built]);
      const figures = planFigures(first, [...all, built], volumes);
      const leftOut = '“Tumor (from surface)” is a model of a simulated surface. It is not counted as a tumor.';
      expect(figures).toEqual({ extent: 0, residual: 25, leftOut });
      expect([figureCell('extent', figures), figureCell('residual', figures)]).toEqual([{ text: '0%', notice: leftOut }, { text: '25.0 mL', notice: leftOut }]);
      expect(figureCell('path', figures)).toBeNull();
      const shown = (visible: boolean, ...ids: string[]) => updateStage(first, first.stages[0].id, (s) => ({ ...s, objects: s.objects.filter((o) => ids.includes(o.mesh_id)).map((o) => ({ ...o, visible })) }));
      expect(planFigures(shown(false, 'tumor', 'second', 'built'), [...all, built], volumes).leftOut).toBeUndefined();
      // On its own it is the tumor.
      expect(planFigures(shown(true, 'edema', 'built'), [...all, built], volumes).leftOut).toBeUndefined();
    });

    it('asks for what the surfaces of a stored plan are made of, also of structures that are no tumor', async () => {
      useTissue.setState({ known: {} });
      const version = (id: string, tissue: TissueRecord) => ({ id, kind: 'simulated', volume_ml: volumes({ version_id: id, transform: IDENTITY }), quality: { tissue } });
      const made: Record<string, unknown[]> = { edema: [version('mixed', { scale: 1, tumors: ['second'], other: true })], tumor: [version('tumor-v2', { scale: 1, tumors: ['tumor'], other: false })] };
      server.meshes = all.map((m) => ({ ...m, name: m.id }));
      const { meshes } = (await import('@/lib/api/client')).api;
      const listed = vi.spyOn(meshes, 'versions').mockImplementation(async (id) => [...server.meshes.filter((m) => m.id === id).map((m) => m.original_version), ...(made[id] ?? [])] as never);
      const stored = async (id: string, data: PlanData) => {
        server.plans.set(id, { id, case_id: 'case', name: id, revision: 1, data } as unknown as Plan);
        return storedFigures({ ...server.plans.get(id)!, data: null }, 'tumor-v1');
      };
      const mixed = await stored('mixed', showingOnly({ tumor: 'tumor-v1', edema: 'mixed' }));
      expect(figureCell('extent', mixed)).toEqual({ text: '–', notice: JOINED_NOTICE });
      expect(listed.mock.calls.map(([id]) => id)).toEqual(['tumor', 'second', 'edema']);
      // 5 of 20 mL are left of the one, and all of the other one.
      expect(await stored('resected', showingOnly({ tumor: 'tumor-v2', second: 'second-v1' }))).toEqual({ extent: 60, residual: 10 });
    });
  });

  it('writes the extent of resection as the report does', () => {
    expect(formatFigure('extent', { extent: 99.6, residual: 0.16 })).toBe('> 99%');
    expect(formatFigure('extent', { extent: 100, residual: 0 })).toBe('100%');
    expect(formatFigure('extent', { extent: 0.3, residual: 19.94 })).toBe('< 1%');
    expect(formatFigure('extent', { extent: 0, residual: 20 })).toBe('0%');
    expect(formatFigure('extent', { extent: 80, residual: 4 })).toBe('80%');
    expect(formatFigure('residual', { extent: 80, residual: 4 })).toBe('4.00 mL');
    expect(formatFigure('boneOpening', { boneOpening: 18.04 })).toBe('18.0 cm²');
    expect(formatFigure('path', {})).toBeNull();
    // The table of plans shows the same. It used to round by itself: 92.4%, 100.0% and 0.0%.
    const cell = (original: number, residual: number) => figureCell('extent', { extent: (1 - residual / original) * 100, residual })?.text;
    expect([cell(19.8, 1.5), cell(30, 0.01), cell(30, 29.99)]).toEqual(['92%', '> 99%', '< 1%']);
    expect(figureCell('path', {})).toBeNull();
  });

  it('takes the length of the preferred path, with its bends', () => {
    const path = (id: string, preferred: boolean): Trajectory => ({ id, preferred, points: [[0, 0, 0], [30, 40, 0], [30, 40, 10]] }) as unknown as Trajectory;
    let data = planWith();
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, trajectories: [path('a', false)] }));
    expect(planFigures(data, MESHES, volumeOf).path).toBeUndefined();
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, trajectories: [path('a', false), path('b', true)] }));
    expect(planFigures(data, MESHES, volumeOf).path).toBe(60);
    expect(data.stages[1].objects[0].transform).toEqual(IDENTITY);
  });
});

const OFFLINE = new ApiError(0, 'network_error', 'The server cannot be reached. Check the connection.'); // as the client says it
const status = () => usePlan.getState().status;
const openId = () => usePlan.getState().meta.id;
const note = (text: string): void => changeStage('Edit notes', (stage) => ({ ...stage, notes: text }));
const notes = (id: string) => server.plans.get(id)?.data?.stages[0].notes;
const listed = (id: string): Plan => useCase.getState().plans.find((plan) => plan.id === id)!;
/** A colleague saves the plan. This window learns nothing of it. */
const theySave = (id: string): void => void (server.plans.get(id)!.revision += 1);
/** The messages on the screen */
const said = () => useToasts.getState().items.map(({ title, description }) => `${title}: ${description}`);
/** What the save button shows */
const saveMark = () => saveState({ plan: usePlan.getState(), masks: { saving: false, unsaved: false, error: null, failure: null, refused: false }, ended: null, readOnly: false, unsaved: hasUnsaved() });

/** For every test of a group: the workstation is open with the first of two stored plans. */
function inWorkstation(): void {
  let stop: () => void = () => undefined;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { location: { href: 'https://neuroptra.test/cases/case/workstation' }, history: { replaceState: () => undefined }, addEventListener: () => undefined, removeEventListener: () => undefined });
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => undefined, removeEventListener: () => undefined });
    server.plans.clear();
    server.meshes = [];
    for (const id of ['first', 'second']) server.plans.set(id, { id, case_id: 'case', name: `Plan ${id}`, revision: 1, stage_count: 1, data: initialPlanData([]), updated_at: new Date().toISOString() } as unknown as Plan);
    Object.assign(server, { requests: [], before: null, reading: null });
    Object.assign(asked, { questions: [], answers: [true], behind: [] });
    useToasts.setState({ items: [] });
    useUi.setState({ dialog: null });
    useBusy.setState({ label: null, stop: null });
    pending.current = null;
    useCase.setState({ status: 'ready', case: { id: 'case' } as Case, readOnly: false, meshes: [], plans: [...server.plans.values()].map((plan) => ({ ...plan, data: null })) });
    openPlan(structuredClone(server.plans.get('first')!), []);
    stop = startAutosave();
  });
  afterEach(() => {
    stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
}

describe('starting, restoring and opening plans', () => {
  inWorkstation();
  const names = () => [...server.plans.values()].map((plan) => plan.name);
  const step = () => currentStage().id;
  /** While the server is at work, the open plan is changed, and that cannot be stored. */
  const changeMeanwhile = (work: string) => {
    server.before = (request) => {
      if (request === work) note('Changed meanwhile');
      if (request === 'PUT') throw OFFLINE;
    };
  };

  it('asks before the server makes a new plan, and makes none when the person stays with the open one', async () => {
    server.before = (request) => {
      if (request === 'PUT') throw OFFLINE;
    };
    note('Mine');
    asked.answers = [false, false];
    await newPlan();
    await newPlan();
    expect(asked.questions.map(({ title }) => title)).toEqual(['“Plan first” is not saved', '“Plan first” is not saved']);
    expect(names()).toEqual(['Plan first', 'Plan second']);
    expect([openId(), currentStage().notes]).toEqual(['first', 'Mine']);
  });

  it('opens the new plan without a second question when the person gives up what could not be stored', async () => {
    server.before = (request) => {
      if (request === 'PUT') throw OFFLINE;
    };
    note('Mine');
    asked.answers = [true, false];
    await newPlan();
    expect(asked.questions).toHaveLength(1);
    expect([names(), openId(), currentStage().notes]).toEqual([['Plan first', 'Plan second', 'Plan'], 'made-3', '']);
    expect(said()).toEqual([]);
  });

  it('makes no alternative and restores nothing while a calculation is running whose result belongs to the open plan', async () => {
    let end = (): void => undefined;
    const running = busy('Subtracting', () => new Promise<void>((resolve) => (end = resolve)));
    await vi.advanceTimersByTimeAsync(0);
    await branchFrom(step());
    await restoreRevision(1);
    expect(server.requests).toEqual([]);
    expect(said()).toEqual(Array(2).fill('Please wait: “Subtracting” is still running.'));
    end();
    await vi.advanceTimersByTimeAsync(50);
    await running;
    expect(openId()).toBe('first');
  });

  it('stores what a tool still holds back before it restores a version, so that the two do not collide', async () => {
    pending.current = { finish: async () => (pending.current = null, note('Strokes of a drill')), drop: () => undefined };
    await restoreRevision(1);
    expect(server.requests).toEqual(['PUT first at 1', 'RESTORE first at 1']);
    expect([openId(), currentStage().notes, status(), useUi.getState().dialog]).toEqual(['first', 'As in version 1', 'saved', null]);
  });

  it('says that an alternative was started when it is open', async () => {
    const from = currentStage().name;
    await branchFrom(step());
    expect(openId()).toBe('made-3');
    expect(said()).toEqual([`“Plan first, alternative” started: It has the same steps up to “${from}”. Changes here do not affect the first plan.`]);
  });

  it('does not say so when the person stays with the open plan', async () => {
    changeMeanwhile('BRANCH');
    asked.answers = [false];
    await branchFrom(step());
    expect(asked.questions).toHaveLength(1);
    expect([openId(), currentStage().notes, said()]).toEqual(['first', 'Changed meanwhile', []]);
    // It is there all the same, and can be opened later.
    expect(useCase.getState().plans.map((plan) => plan.name)).toContain('Plan first, alternative');
  });

  it('says that a version was restored only when it is on the screen', async () => {
    changeMeanwhile('RESTORE');
    asked.answers = [false];
    await restoreRevision(1);
    expect([currentStage().notes, said()]).toEqual(['Changed meanwhile', []]);
    server.before = null;
    await save(); // the server has another version now, so the person has to choose
    await switchPlan('second', undefined, { discard: true });
    useToasts.setState({ items: [] });
    await restoreRevision(1);
    expect([currentStage().notes, said()]).toEqual(['As in version 1', ['Version 1 restored: Saved as version 2. The state before is still in the list.']]);
  });

  it('says why another plan was not opened', async () => {
    server.reading = () => {
      throw OFFLINE;
    };
    expect(await goToPlan('second')).toBe(false);
    expect([openId(), said()]).toEqual(['first', ['The plan was not opened: The server cannot be reached. Check the connection.']]);
    // A new plan is made then, and not opened.
    await newPlan();
    expect([openId(), names().length, said()[1]]).toEqual(['first', 3, said()[0]]);
    server.reading = null;
    expect(await goToPlan('second')).toBe(true);
    expect([openId(), said().length]).toEqual(['second', 2]);
  });
});

describe('deleting a plan', () => {
  inWorkstation();

  it('opens another one in place of the open plan, and stores nothing of it any more', async () => {
    note('Not saved yet');
    await deletePlan(listed('first'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.requests).toEqual(['DELETE first at 1']);
    expect(usePlan.getState().meta.id).toBe('second');
    expect(useCase.getState().plans.map((plan) => plan.id)).toEqual(['second']);
  });

  it('waits for a save of the open plan that is under way, because that makes a new revision', async () => {
    let answer = (): void => undefined;
    server.before = (request) => (request === 'PUT' ? new Promise<void>((resolve) => (answer = resolve)) : undefined);
    note('Being saved');
    const saving = save();
    const deleting = deletePlan(listed('first'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(server.requests).toEqual(['PUT first at 1']);
    answer();
    await Promise.all([saving, deleting]);
    expect(server.requests).toEqual(['PUT first at 1', 'DELETE first at 2']);
    expect(asked.questions).toHaveLength(1);
    expect([...server.plans.keys()]).toEqual(['second']);
  });

  it('stores nothing a second time when the save under way ended well and the plan stays', async () => {
    let answer = (): void => undefined;
    server.before = (request) => {
      if (request === 'DELETE') throw new Error('The server cannot be reached. Check the connection.');
      return new Promise<void>((resolve) => (answer = resolve));
    };
    note('Being saved');
    const saving = save();
    const deleting = deletePlan(listed('first'));
    await vi.advanceTimersByTimeAsync(1000);
    answer();
    server.before = (request) => {
      if (request === 'DELETE') throw new Error('The server cannot be reached. Check the connection.');
    };
    await Promise.all([saving, deleting]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.requests).toEqual(['PUT first at 1', 'DELETE first at 2']);
    expect(status()).toBe('saved');
  });

  it('knows what is not stored yet when something was changed while saving', async () => {
    const answers: (() => void)[] = [];
    server.before = (request) => {
      if (request === 'DELETE') throw new Error('The server cannot be reached. Check the connection.');
      return new Promise<void>((resolve) => answers.push(resolve));
    };
    note('Being saved');
    const saving = save();
    await vi.advanceTimersByTimeAsync(10); // the request is on its way
    note('Changed meanwhile');
    const deleting = deletePlan(listed('first'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(server.requests).toEqual(['PUT first at 1']);
    // The rest is not stored in a plan that is about to go, but it is when the server cannot delete it.
    server.before = (request) => {
      if (request === 'DELETE') throw new Error('The server cannot be reached. Check the connection.');
    };
    answers[0]();
    await Promise.all([saving, deleting]);
    expect(server.requests).toEqual(['PUT first at 1', 'DELETE first at 2', 'PUT first at 2']);
    expect(status()).toBe('saved');
    expect(notes('first')).toBe('Changed meanwhile');
  });

  it('stores nothing of what is changed while the server deletes the plan', async () => {
    let answer = (): void => undefined;
    server.before = (request) => (request === 'DELETE' ? new Promise<void>((resolve) => (answer = resolve)) : undefined);
    const deleting = deletePlan(listed('first'));
    await vi.advanceTimersByTimeAsync(100);
    note('Too late');
    await vi.advanceTimersByTimeAsync(30_000);
    // A save would be a new revision, and the server would refuse to delete it unseen.
    expect(server.requests).toEqual(['DELETE first at 1']);
    answer();
    await deleting;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.requests).toEqual(['DELETE first at 1']);
    expect(asked.questions).toHaveLength(1);
    expect([usePlan.getState().meta.id, status(), useUi.getState().dialog]).toEqual(['second', 'saved', null]);
  });

  it('says at the save button that the plan is being deleted, and not that somebody changed it', async () => {
    let answer = (): void => undefined;
    server.before = (request) => (request === 'DELETE' ? new Promise<void>((resolve) => (answer = resolve)) : undefined);
    note('Not saved yet');
    const deleting = deletePlan(listed('first'));
    await vi.advanceTimersByTimeAsync(100);
    const pause = { mark: 'saving', text: 'Saving', description: expect.stringContaining('is being deleted') };
    expect(saveMark()).toMatchObject(pause);
    note('Too late');
    expect([saveMark(), usePlan.getState().conflict, useUi.getState().dialog]).toEqual([expect.objectContaining(pause), null, null]);
    answer();
    await deleting;
    expect([openId(), saveMark().text]).toEqual(['second', 'Saved']);
  });

  it('asks about what is not stored when another plan is chosen while the server deletes the open one', async () => {
    let answer = (): void => undefined;
    server.before = (request) => (request === 'DELETE' ? new Promise<void>((resolve) => (answer = resolve)) : undefined);
    note('Not saved yet');
    const deleting = deletePlan(listed('first'));
    await vi.advanceTimersByTimeAsync(100);
    asked.answers = [false];
    expect(await goToPlan('second')).toBe(false);
    expect(asked.questions[1]).toMatchObject({ title: '“Plan first” is not saved', body: 'This plan is being deleted. If you go on, the changes since it was last saved are lost.' });
    expect([openId(), useUi.getState().dialog]).toEqual(['first', null]);
    answer();
    await deleting;
    expect([openId(), server.requests]).toEqual(['second', ['DELETE first at 1']]);
  });

  describe('when no other plan can be loaded', () => {
    const GONE = 'No other plan could be opened: The server cannot be reached. Check the connection. “Plan first” no longer exists, and its steps are not stored. A new plan is open instead.';

    it('does not leave the deleted one on the screen as if it were stored', async () => {
      note('Not saved yet');
      server.reading = () => {
        throw OFFLINE;
      };
      await deletePlan(listed('first'));
      expect(said()).toEqual([GONE]);
      expect(usePlan.getState().meta).toMatchObject({ id: null, name: 'Plan', revision: 0 });
      expect([currentStage().notes, status(), useUi.getState().dialog]).toEqual(['', 'saved', null]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(server.requests).toEqual(['DELETE first at 1']);
      // The others are still there.
      server.reading = null;
      expect(await goToPlan('second')).toBe(true);
      expect([openId(), said()]).toEqual(['second', [GONE]]);
    });

    it('does the same when it is the plan chosen meanwhile that cannot be loaded', async () => {
      server.plans.set('third', { ...structuredClone(server.plans.get('second')!), id: 'third', name: 'Plan third' });
      useCase.setState({ plans: [...server.plans.values()].map((plan) => ({ ...plan, data: null })) });
      const fail: (() => void)[] = [];
      server.reading = () => new Promise((_, reject) => fail.push(() => reject(OFFLINE)));
      const deleting = deletePlan(listed('first'));
      await vi.advanceTimersByTimeAsync(100);
      const choosing = goToPlan('second');
      note('In a plan that is gone');
      await vi.advanceTimersByTimeAsync(100);
      expect(fail).toHaveLength(2);
      fail.forEach((loading) => loading());
      expect(await choosing).toBe(false);
      await deleting;
      await vi.advanceTimersByTimeAsync(60_000);
      expect([openId(), currentStage().notes, said(), useUi.getState().dialog]).toEqual([null, '', [GONE], null]);
      expect(server.requests).toEqual(['DELETE first at 1']);
    });
  });

  it('asks nothing about a plan that a colleague has deleted while it was being saved here', async () => {
    let answer = (): void => undefined;
    server.before = () => new Promise<void>((resolve) => (answer = resolve));
    note('Being saved');
    const saving = save();
    const deleting = deletePlan(listed('first'));
    await vi.advanceTimersByTimeAsync(100);
    server.plans.delete('first');
    server.before = null;
    answer();
    await Promise.all([saving, deleting]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked.questions.map(({ title }) => title)).toEqual(['Delete “Plan first”?']);
    expect([openId(), status(), useUi.getState().dialog, said()]).toEqual(['second', 'saved', null, []]);
  });

  it('opens another plan without a question when a tool still holds something back', async () => {
    const drop = vi.fn(() => void (pending.current = null));
    pending.current = { finish: async () => note('Strokes of a drill'), drop };
    await deletePlan(listed('first'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(drop).toHaveBeenCalledTimes(1);
    expect(server.requests).toEqual(['DELETE first at 1']);
    expect([usePlan.getState().meta.id, status(), useUi.getState().dialog]).toEqual(['second', 'saved', null]);
  });

  it('waits for a calculation that cannot be stopped, and does not take its result for a change by the person', async () => {
    let end = (): void => undefined;
    const running = busy('Subtracting', async () => {
      await new Promise<void>((resolve) => (end = resolve));
      note('The result');
    });
    await vi.advanceTimersByTimeAsync(0);
    const deleting = deletePlan(listed('first'));
    await vi.advanceTimersByTimeAsync(5000);
    end();
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all([running, deleting]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.requests).toEqual(['DELETE first at 1']);
    expect([usePlan.getState().meta.id, status(), useUi.getState().dialog]).toEqual(['second', 'saved', null]);
    expect(notes('second')).not.toBe('The result');
  });

  it('leaves a plan alone that was opened while the server deleted the other one', async () => {
    server.plans.set('third', { ...structuredClone(server.plans.get('second')!), id: 'third', name: 'Plan third' });
    useCase.setState({ plans: [...server.plans.values()].map((plan) => ({ ...plan, data: null })) });
    let answer = (): void => undefined;
    server.before = (request) => (request === 'DELETE' ? new Promise<void>((resolve) => (answer = resolve)) : undefined);
    const deleting = deletePlan(listed('first'));
    await vi.advanceTimersByTimeAsync(100);
    await switchPlan('second');
    note('In the other plan');
    answer();
    await deleting;
    expect(usePlan.getState().meta.id).toBe('second');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(notes('second')).toBe('In the other plan');
    expect(server.requests).toEqual(['DELETE first at 1', 'PUT second at 1']);
  });

  it('asks again about a plan that a colleague has saved since the list was loaded', async () => {
    theySave('second');
    theySave('second');
    asked.answers = [true, true];
    await deletePlan(listed('second'));
    expect(server.requests).toEqual(['DELETE second at 1', 'DELETE second at 3']);
    expect(asked.questions[1].title).toBe('“Plan second” was changed');
    expect(asked.questions[1].body).toContain('Dr. Bob');
    expect(useCase.getState().plans.map((plan) => plan.id)).toEqual(['first']);
    expect(usePlan.getState().meta.id).toBe('first');
  });

  it('loses nothing of the open plan when the person decides to keep it after all', async () => {
    let decide = (_: boolean): void => undefined;
    asked.answers = [true, new Promise((resolve) => (decide = resolve))];
    note('Mine');
    theySave('first');
    const deleting = deletePlan(listed('first'));
    // While the question is open, nothing is stored, or a second question would cover the first.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.requests).toEqual(['DELETE first at 1']);
    expect([status(), hasUnsaved()]).toEqual(['paused', true]); // not "saved": the browser still warns before the page is closed
    decide(false);
    await deleting;
    await vi.advanceTimersByTimeAsync(0);
    // The changes made here still wait to be stored. As the colleague was faster, that is the next thing to decide.
    expect(server.requests).toEqual(['DELETE first at 1', 'PUT first at 1']);
    expect(status()).toBe('conflict');
    expect(usePlan.getState().document.data.stages[0].notes).toBe('Mine');
    expect([...server.plans.keys()]).toEqual(['first', 'second']);
  });

  describe('when the save under way finds that a colleague was faster', () => {
    /** The answer of the server to that save arrives after the first question. */
    async function deleteWhileSaving(...answers: boolean[]): Promise<void> {
      let answer = (): void => undefined;
      server.before = () => new Promise<void>((resolve) => (answer = resolve));
      theySave('first');
      note('Mine');
      const saving = save();
      asked.answers = answers;
      const deleting = deletePlan(listed('first'));
      await vi.advanceTimersByTimeAsync(1000);
      server.before = null;
      answer();
      await Promise.all([saving, deleting]);
      await vi.advanceTimersByTimeAsync(60_000);
    }

    it('asks one question at a time, and none about a plan that is gone', async () => {
      await deleteWhileSaving(true, true);
      expect(server.requests).toEqual(['PUT first at 1', 'DELETE first at 1', 'DELETE first at 2']);
      expect(asked.questions.map(({ title }) => title)).toEqual(['Delete “Plan first”?', '“Plan first” was changed']);
      expect(asked.behind).toEqual([null, null]);
      expect([usePlan.getState().meta.id, status(), useUi.getState().dialog]).toEqual(['second', 'saved', null]);
    });

    it('comes back to the conflict when the person keeps the plan', async () => {
      await deleteWhileSaving(true, false);
      expect(server.requests).toEqual(['PUT first at 1', 'DELETE first at 1']);
      expect(asked.behind).toEqual([null, null]);
      expect([usePlan.getState().meta.id, status(), useUi.getState().dialog]).toEqual(['first', 'conflict', 'conflict']);
      expect(usePlan.getState().conflict).toEqual({ kind: 'changed' });
      expect(usePlan.getState().document.data.stages[0].notes).toBe('Mine');
    });
  });

  it('stores the changes of the open plan when it could not be deleted', async () => {
    note('Mine');
    server.before = (request) => {
      if (request === 'DELETE') throw new Error('The server cannot be reached. Check the connection.');
    };
    await deletePlan(listed('first'));
    await vi.advanceTimersByTimeAsync(0);
    expect(status()).toBe('saved');
    expect(notes('first')).toBe('Mine');
    expect(useCase.getState().plans).toHaveLength(2);
  });
});
