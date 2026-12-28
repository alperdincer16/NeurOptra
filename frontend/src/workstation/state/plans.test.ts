import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Case, Mesh, Operation, Plan, PlanData, Trajectory } from '@/lib/api/types';
import { IDENTITY } from '@/lib/vec';
import { useCase } from './case';
import { noteFinalIds } from './ids';
import { REPLACED_NOTICE } from './measures';
import { busy, pending, useBusy } from './operations';
import { changeStage, openPlan, usePlan } from './plan';
import { initialPlanData, insertStage, updateStage } from './plan-data';
import { deletePlan, figureCell, formatFigure, openFigures, planFigures, storedFigures, storedVolumes, tumorVersions, type VolumeOf } from './plans';
import { save, startAutosave } from './sync';
import { useUi } from './ui';
import { switchPlan } from './workspace';

/** A stand-in for the server: the plans of a case. It refuses what the real one refuses (docs/API.md, section 11). */
const server = vi.hoisted(() => ({ plans: new Map<string, Plan>(), meshes: [] as Mesh[], requests: [] as string[], before: null as null | ((request: string) => unknown) }));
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
  const plans = {
    list: async () => [...server.plans.values()].map((plan) => ({ ...plan, data: null })),
    get: async (id: string) => structuredClone(server.plans.get(id)!),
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
  ({ id, structure, plan_id: null, origin: 'segmentation', color: '#ffffff', opacity: 1, parent_mesh_id: null, current_version: { id: `${id}-v1`, volume_ml }, original_version: { id: `${id}-v1`, volume_ml }, ...more }) as unknown as Mesh;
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

describe('figures of a plan', () => {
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
    // A tumor removed in one piece is gone from the step.
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.filter((o) => o.mesh_id === 'skull') }));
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
      expect(planFigures(resected(), rebuilt, volumes, () => 'tumor-v1').replacedTumors).toBeUndefined();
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
      expect(openFigures(corrected, MESHES, known)).toEqual({ extent: 75, residual: 4 });
      // Saving gives it another id. Whatever still has the old one means the same surface.
      noteFinalIds(new Map([['tumor-local', 'tumor-stored']]));
      expect(openFigures({ ...corrected, corrected: { tumor: 'tumor-stored' } }, MESHES, known).replacedTumors).toBeUndefined();
      // Without a correction, the plan shows a surface that the case does not have.
      expect(openFigures({ ...corrected, corrected: {} }, MESHES, known).replacedTumors).toHaveLength(1);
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
    expect((await storedFigures(plan, 'tumor-v2')).replacedTumors).toEqual(['tumor']);
  });

  it('reads the volumes of a bone flap that a stored plan drilled and took away', async () => {
    const flap = (id: string) => ({ ...mesh(id, 'bone_flap', 12, { origin: 'simulation', parent_mesh_id: 'skull' }), current_version: { id: `${id}-v2`, volume_ml: 11.8 } }) as unknown as Mesh;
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
    // Shrunk to half its width in the last step: an eighth is left.
    let data = planWith();
    data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, transform: twice.map((v, i) => (i < 12 ? v / 4 : v)) } : o)) }));
    expect(planFigures(data, MESHES, stored)).toMatchObject({ residual: 2.5, extent: 87.5 });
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

describe('deleting a plan', () => {
  const status = () => usePlan.getState().status;
  const note = (text: string): void => changeStage('Edit notes', (stage) => ({ ...stage, notes: text }));
  const notes = (id: string) => server.plans.get(id)?.data?.stages[0].notes;
  const listed = (id: string): Plan => useCase.getState().plans.find((plan) => plan.id === id)!;
  /** A colleague saves the plan. This window learns nothing of it. */
  const theySave = (id: string): void => void (server.plans.get(id)!.revision += 1);
  let stop: () => void = () => undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { location: { href: 'https://neuroptra.test/cases/case/workstation' }, history: { replaceState: () => undefined }, addEventListener: () => undefined, removeEventListener: () => undefined });
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => undefined, removeEventListener: () => undefined });
    server.plans.clear();
    server.meshes = [];
    for (const id of ['first', 'second']) server.plans.set(id, { id, case_id: 'case', name: `Plan ${id}`, revision: 1, stage_count: 1, data: initialPlanData([]), updated_at: new Date().toISOString() } as unknown as Plan);
    Object.assign(server, { requests: [], before: null });
    Object.assign(asked, { questions: [], answers: [true], behind: [] });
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
    expect(status()).toBe('conflict'); // not "saved": the browser still warns before the page is closed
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
