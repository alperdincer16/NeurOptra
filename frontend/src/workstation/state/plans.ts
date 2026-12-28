/** The plans of a case side by side: what each of them opens, removes and leaves behind. */
import { confirm, toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { MeasurementUnit, Mesh, Operation, Plan, PlanData, StageObject } from '@/lib/api/types';
import { formatExtent, formatMeasure } from '@/lib/format';
import { pathLength } from '@/lib/vec';
import { tissueOf } from './anatomy';
import { caseId, putPlan, useCase } from './case';
import { planData, usePlan } from './plan';
import { activeStage, initialPlanData } from './plan-data';
import { ensureStored, hasUnsaved, save } from './sync';
import { switchPlan } from './workspace';

export type FigureKey = 'incision' | 'boneOpening' | 'boneRemoved' | 'dura' | 'tissue' | 'extent' | 'residual' | 'path';
export const FIGURES: { key: FigureKey; label: string; unit: MeasurementUnit; description: string }[] = [
  { key: 'incision', label: 'Skin incision', unit: 'mm', description: 'Length of all incisions' },
  { key: 'boneOpening', label: 'Bone opening', unit: 'cm²', description: 'Craniotomies with saw cut and burr holes, measured on the inner surface' },
  { key: 'boneRemoved', label: 'Bone removed', unit: 'mL', description: 'Drilled, sawn or taken out. A bone flap that is put back does not count' },
  { key: 'dura', label: 'Dural opening', unit: 'cm²', description: 'Area opened in the dura' },
  { key: 'tissue', label: 'Tissue removed', unit: 'mL', description: 'Everything removed that is neither bone nor tumor' },
  { key: 'extent', label: 'Extent of resection', unit: '%', description: 'Of the tumor as the first step of the plan shows it, in the last step' },
  { key: 'residual', label: 'Residual tumor', unit: 'mL', description: 'Left in the last step' },
  { key: 'path', label: 'Preferred path', unit: 'mm', description: 'Length of the trajectory marked as preferred' },
];
export type Figures = Partial<Record<FigureKey, number>> & {
  /**
   * Names of the tumors of which the first step shows another surface than the case has now. The
   * extent refers to the surface in the first step; REPLACED_NOTICE of state/measures.ts says so.
   */
  replacedTumors?: string[];
};

/**
 * A figure as it is shown. The extent of resection reads as in the report: in whole percent,
 * "100%" only when no tumor is left and "0%" only when nothing was removed. Null when the plan
 * has no such figure.
 */
export function formatFigure(key: FigureKey, figures: Figures): string | null {
  const value = figures[key];
  if (value === undefined) return null;
  if (key === 'extent') return formatExtent(value / 100, (figures.residual ?? 0) > 0);
  return formatMeasure(value, FIGURES.find((f) => f.key === key)!.unit);
}

/** Volume in mL of what a step shows of a structure; null while it is unknown. */
export type VolumeOf = (object: Pick<StageObject, 'version_id' | 'transform'>) => number | null;

/**
 * Everything that can be read from a plan without loading its surfaces. Missing means not planned, or not known.
 * `reconstruction`: the version that counts as the reconstruction of a structure now; the current one of the case when not given.
 */
export function planFigures(data: PlanData, meshes: Mesh[], volumeOf: VolumeOf, reconstruction: (mesh: Mesh) => string = (mesh) => mesh.current_version.id): Figures {
  const figures: Figures = {};
  const add = (key: FigureKey, value: number) => (figures[key] = (figures[key] ?? 0) + value);
  const byId = new Map(meshes.map((m) => [m.id, m]));
  const tissue = (id: string) => tissueOf(byId.get(id)?.structure ?? '');
  const value = (operation: Operation, key: string) => operation.metrics.find((m) => m.key === key)?.value;
  const last = data.stages[data.stages.length - 1];

  // Lines that were cut open without a flap. Reflecting a flap along one later cuts nothing new;
  // operations stored before the two were told apart list the length of the line a second time.
  const cutOpen = new Set<string>();
  for (const operation of data.stages.flatMap((s) => s.operations)) {
    switch (operation.type) {
      case 'incision': {
        const line = Array.isArray(operation.params.line) ? JSON.stringify(operation.params.line) : null;
        if (line && operation.params.flap && cutOpen.has(line)) break;
        if (line && !operation.params.flap) cutOpen.add(line);
        add('incision', value(operation, 'incision_length') ?? 0);
        break;
      }
      case 'craniotomy': {
        add('boneOpening', value(operation, 'opening_inner_area') ?? 0);
        add('boneRemoved', value(operation, 'bone_lost') ?? 0);
        // A flap that was taken away is removed bone, too. One that the last step shows has been put back or lies beside the opening.
        const flaps = operation.changes.filter((c) => c.before_version_id === null && byId.get(c.mesh_id)?.structure === 'bone_flap');
        const taken = flaps.length ? !flaps.some((c) => last.objects.some((o) => o.mesh_id === c.mesh_id && o.visible)) : operation.params.flap === 'remove';
        if (taken) add('boneRemoved', value(operation, 'flap_volume') ?? 0);
        break;
      }
      case 'laminectomy': add('boneRemoved', value(operation, 'removed') ?? 0); break;
      case 'dura': add('dura', value(operation, 'dural_opening') ?? 0); break;
      case 'corridor': {
        const parts = operation.metrics.filter((m) => m.key.startsWith('removed:'));
        const soft = parts.filter((m) => !['tumor', 'bone'].includes(tissue(m.key.slice(8))));
        const total = value(operation, 'removed');
        // Structures overlap, an automatic brain contains the edema. The total of the operation counts what they share once;
        // it is the tissue removed when neither tumor nor bone is among the structures, and a corridor cuts neither.
        add('tissue', total !== undefined && soft.length === parts.length ? total : soft.reduce((sum, m) => sum + m.value, 0));
        break;
      }
      case 'carve': {
        const removed = value(operation, 'removed') ?? 0;
        const kinds = new Set(operation.changes.map((c) => tissue(c.mesh_id)));
        // One number for all structures of a stroke: only clear when they are of one kind.
        if (kinds.size === 1 && kinds.has('bone')) add('boneRemoved', removed);
        else if (kinds.size && !kinds.has('bone') && !kinds.has('tumor')) add('tissue', removed);
      }
    }
  }

  let original: number | null = 0;
  let residual: number | null = 0;
  const replaced: string[] = [];
  for (const first of data.stages[0].objects) {
    const tumor = byId.get(first.mesh_id);
    if (!tumor || tumor.origin === 'simulation' || tissueOf(tumor.structure) !== 'tumor') continue;
    const family = new Set([tumor.id]);
    for (const m of meshes) if (m.origin === 'simulation' && m.parent_mesh_id && family.has(m.parent_mesh_id) && tissueOf(m.structure) === 'tumor') family.add(m.id);
    // What the plan started from: the surface in its first step, as in the report. The residual was made
    // from it, and not from the surface the case has by now, which may have been rebuilt or corrected since.
    const began = volumeOf(first);
    original = original === null || began === null ? null : original + began;
    if (first.version_id !== reconstruction(tumor)) replaced.push(tumor.name);
    for (const object of last.objects) {
      // Separated parts count until they are taken out.
      if (!family.has(object.mesh_id) || (!object.visible && object.mesh_id !== tumor.id)) continue;
      const volume = volumeOf(object);
      residual = residual === null || volume === null ? null : residual + volume;
    }
  }
  if (original && residual !== null) {
    figures.residual = residual;
    figures.extent = Math.min(100, Math.max(0, (1 - residual / original) * 100));
    if (replaced.length) figures.replacedTumors = replaced;
  }
  const path = last.trajectories.find((t) => t.preferred);
  if (path) figures.path = pathLength(path.points);
  return figures;
}

/** By how much a transform changes volumes: nothing for a movement, as the report counts it. */
function volumeScale(m: number[]): number {
  const det = Math.abs(m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]));
  return Math.abs(det - 1) < 1e-6 ? 1 : det;
}
/** Volumes as the server measured them, of objects as a step shows them: a resized object has its volume as shown. */
export function storedVolumes(versions: { id: string; volume_ml: number | null }[]): VolumeOf {
  const volumes = new Map(versions.map((v) => [v.id, v.volume_ml]));
  return (object) => {
    const volume = volumes.get(object.version_id) ?? null;
    return volume === null ? null : volume * volumeScale(object.transform);
  };
}

const loaded = new Map<string, Promise<Figures>>();
/** Figures of a stored plan. Each revision is read once. */
export function storedFigures(plan: Plan): Promise<Figures> {
  const key = `${plan.id}:${plan.revision}`;
  let figures = loaded.get(key);
  if (!figures) {
    figures = (async () => {
      const [{ data }, meshes] = await Promise.all([api.plans.get(plan.id), api.meshes.list(plan.case_id, plan.id)]);
      if (!data?.stages.length) return {};
      const tumors = meshes.filter((m) => tissueOf(m.structure) === 'tumor');
      const versions = (await Promise.all(tumors.map((m) => api.meshes.versions(m.id)))).flat();
      return planFigures(data, meshes, storedVolumes(versions));
    })();
    loaded.set(key, figures);
    figures.catch(() => loaded.delete(key));
  }
  return figures;
}

// ----------------------------------------------------------------- actions

/** A name that no plan of the case has yet. */
export function freeName(base: string): string {
  const taken = new Set([...useCase.getState().plans.map((p) => p.name), usePlan.getState().meta.name]);
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base} ${i}`)) return `${base} ${i}`;
}

const attempt = async (failed: string, task: () => Promise<void>): Promise<void> => {
  try {
    await task();
  } catch (error) {
    toast.error(failed, error);
  }
};
/** Starts again from the patient’s anatomy. */
export const newPlan = (): Promise<void> => attempt('The plan was not created', async () => {
  await save();
  const plan = await api.plans.create(caseId(), { name: freeName('Plan'), data: initialPlanData(useCase.getState().meshes.filter((m) => m.plan_id === null)) });
  putPlan(plan);
  await switchPlan(plan.id);
});
/** An alternative that shares everything up to a step of the open plan. */
export const branchFrom = (stageId: string): Promise<void> => attempt('The alternative was not created', async () => {
  const { name } = usePlan.getState().meta;
  const plan = await api.plans.branch(await ensureStored(), freeName(`${name}, alternative`), stageId);
  putPlan(plan);
  await switchPlan(plan.id, stageId);
  toast.success(`“${plan.name}” started`, { description: `It has the same steps up to “${activeStage(planData()).name}”. Changes here do not affect the first plan.` });
});
export const duplicatePlan = (plan: Plan): Promise<void> => attempt('The plan was not copied', async () => {
  if (plan.id === usePlan.getState().meta.id) await ensureStored();
  putPlan(await api.plans.duplicate(plan.id, freeName(`${plan.name} (copy)`)));
});
export async function deletePlan(plan: Plan): Promise<void> {
  const ok = await confirm({ title: `Delete “${plan.name}”?`, body: 'Its steps, simulated shapes and all earlier versions are deleted for everyone. The images and the reconstructed anatomy stay.', confirmLabel: 'Delete plan', danger: true });
  if (!ok) return;
  await attempt('The plan was not deleted', async () => {
    const open = plan.id === usePlan.getState().meta.id;
    // Nothing of a plan that is about to go should be stored again.
    if (open) usePlan.setState({ status: 'saved' });
    await api.plans.remove(plan.id);
    useCase.setState((s) => ({ plans: s.plans.filter((p) => p.id !== plan.id) }));
    if (open) await switchPlan(useCase.getState().plans.at(-1)?.id ?? null);
  });
}

/** Name, description and preference of a plan, whether it is open or not. */
export async function describePlan(plan: Plan | null, change: { name?: string; approach?: string; preferred?: boolean }): Promise<void> {
  const { meta } = usePlan.getState();
  if (!plan || plan.id === meta.id) {
    usePlan.setState((s) => ({
      meta: { ...s.meta, name: change.name ?? s.meta.name, approach: change.approach ?? s.meta.approach, preferred: change.preferred ?? s.meta.preferred },
      status: s.status === 'conflict' ? 'conflict' : 'dirty',
    }));
    await save();
    if (hasUnsaved()) return; // the reason is shown beside the save button
  } else {
    await attempt('The change was not saved', async () => putPlan(await api.plans.save(plan.id, { revision: plan.revision, name: change.name, approach: change.approach, is_preferred: change.preferred })));
  }
  if (change.preferred) {
    // At most one plan is preferred; the server has taken the mark from the others.
    const id = plan?.id ?? usePlan.getState().meta.id;
    useCase.setState((s) => ({ plans: s.plans.map((p) => ({ ...p, is_preferred: p.id === id })) }));
    if (id !== usePlan.getState().meta.id) usePlan.setState((s) => ({ meta: { ...s.meta, preferred: false } }));
  }
}

/** Takes an earlier state of the open plan as the newest one. Nothing is lost: the current state stays in the list. */
export const restoreRevision = (revision: number): Promise<void> => attempt('The version was not restored', async () => {
  const id = await ensureStored();
  const plan = await api.plans.restore(id, revision);
  putPlan(plan);
  await switchPlan(id);
  toast.success(`Version ${revision} restored`, { description: `Saved as version ${plan.revision}. The state before is still in the list.` });
});

