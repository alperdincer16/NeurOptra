/** The plans of a case side by side: what each of them opens, removes and leaves behind. */
import { removePlan } from '@/components/case/remove-plan';
import { confirm, toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { MeasurementUnit, Mesh, Operation, Plan, PlanData, StageObject } from '@/lib/api/types';
import { formatExtent, formatMeasure } from '@/lib/format';
import { IDENTITY, pathLength } from '@/lib/vec';
import { tissueOf } from './anatomy';
import { caseId, putPlan, useCase } from './case';
import { finalId } from './ids';
import { REPLACED_NOTICE } from './measures';
import { baseVersion } from './operations';
import { planData, usePlan, type PlanDocument } from './plan';
import { activeStage, initialPlanData } from './plan-data';
import { ensureStored, hasUnsaved, save } from './sync';
import { useUi } from './ui';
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
  /** Figures that lack something the plan removes, or count it twice, because the plan does not say how much it is: what to tell the person. */
  inexact?: Partial<Record<FigureKey, string[]>>;
};
/** Volumes of stored surfaces differ from those of the calculation by far less than this. */
const ROUNDING_ML = 0.05;
const SLIT = 'The slit of a retraction is not counted, because this plan does not say how much tissue it takes.';
const MIXED_STROKE = 'A stroke through different tissues is not counted, because this plan does not say how much it took of each.';
const FLAP_STROKE = 'A stroke went through a bone flap that was taken away and through other bone. What it took out of the flap counts twice, because its volume is not known.';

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
/**
 * A figure in the comparison of plans, with what has to be said about it. A tumor that was replaced concerns its extent and what is
 * left of it. A dash needs a word, too, when the plan removes something and does not say how much. Null when there is nothing to show.
 */
export function figureCell(key: FigureKey, figures: Figures): { text: string; notice: string | null } | null {
  const text = formatFigure(key, figures);
  const inexact = figures.inexact?.[key]?.join(' ');
  if (text === null) return inexact ? { text: '–', notice: inexact } : null;
  return { text, notice: inexact ?? (figures.replacedTumors && (key === 'extent' || key === 'residual') ? REPLACED_NOTICE : null) };
}

/** Volume in mL of what a step shows of a structure; null while it is unknown. */
export type VolumeOf = (object: Pick<StageObject, 'version_id' | 'transform'>) => number | null;

/** What an operation cut: of the structures it was made on, those it changed. Others only moved aside, or were opened along with a tumor that fills the same place. */
const cutBy = ({ changes, params: { targets } }: Operation): Operation['changes'] => changes.filter((c) => !Array.isArray(targets) || targets.includes(c.mesh_id));

/**
 * Everything that can be read from a plan without loading its surfaces. Missing means not planned, or not known; `inexact` tells the two apart.
 * `reconstruction`: the version that counts as the reconstruction of a structure now; the current one of the case when not given.
 */
export function planFigures(data: PlanData, meshes: Mesh[], volumeOf: VolumeOf, reconstruction: (mesh: Mesh) => string = (mesh) => mesh.current_version.id): Figures {
  const figures: Figures = {};
  const add = (key: FigureKey, value: number) => (figures[key] = (figures[key] ?? 0) + value);
  const byId = new Map(meshes.map((m) => [m.id, m]));
  const tissue = (id: string) => tissueOf(byId.get(id)?.structure ?? '');
  const value = (operation: Operation, key: string) => operation.metrics.find((m) => m.key === key)?.value;
  const doubt = (key: FigureKey, reason: string) => {
    const reasons = ((figures.inexact ??= {})[key] ??= []);
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  /** How much an operation took out of a structure; not a number when the volume before or after it is unknown. */
  const lost = ({ before_version_id, after_version_id }: Operation['changes'][number]): number => {
    const [before, after] = [before_version_id, after_version_id].map((id) => (id === null ? 0 : (volumeOf({ version_id: id, transform: IDENTITY }) ?? NaN)));
    return before - after;
  };
  const last = data.stages[data.stages.length - 1];

  // Lines that were cut open without a flap. Reflecting a flap along one later cuts nothing new;
  // operations stored before the two were told apart list the length of the line a second time.
  const cutOpen = new Set<string>();
  // Flaps that are taken away. Each counts with the volume it was cut out with; what was drilled out of it later is part of that.
  const gone = new Set<string>();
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
        if (taken) {
          add('boneRemoved', value(operation, 'flap_volume') ?? 0);
          for (const flap of flaps) gone.add(flap.mesh_id);
        }
        break;
      }
      case 'laminectomy': add('boneRemoved', value(operation, 'removed') ?? 0); break;
      case 'dura': add('dura', value(operation, 'dural_opening') ?? 0); break;
      case 'corridor': {
        const parts = operation.metrics.filter((m) => m.key.startsWith('removed:'));
        if (!parts.length) {
          // A retraction that does not say how much its slit took: not known, which is not the same as nothing. One that only pushed vessels aside has none.
          if (cutBy(operation).length || !operation.changes.length) doubt('tissue', SLIT);
          break;
        }
        const soft = parts.filter((m) => !['tumor', 'bone'].includes(tissue(m.key.slice(8))));
        const total = value(operation, 'removed');
        // Structures overlap, an automatic brain contains the edema. The total of the operation counts what they share once;
        // it is the tissue removed when neither tumor nor bone is among the structures, and a corridor cuts neither.
        add('tissue', total !== undefined && soft.length === parts.length ? total : soft.reduce((sum, m) => sum + m.value, 0));
        break;
      }
      case 'carve': {
        const cut = cutBy(operation);
        if (!cut.length || cut.every((c) => gone.has(c.mesh_id))) break;
        const removed = value(operation, 'removed') ?? 0;
        const kinds = new Set(cut.map((c) => tissue(c.mesh_id)));
        const [bone, tumor] = [kinds.has('bone'), kinds.has('tumor')];
        if (kinds.size > 1 && (bone || tumor)) {
          // One number for all structures of a stroke: only clear when they are of one kind.
          if (bone) doubt('boneRemoved', MIXED_STROKE);
          if (kinds.size > Number(bone) + Number(tumor)) doubt('tissue', MIXED_STROKE);
        } else if (bone) {
          // What the stroke took out of a flap that is taken away is part of that flap.
          const twice = cut.filter((c) => gone.has(c.mesh_id)).reduce((sum, c) => sum + lost(c), 0);
          const clear = twice >= 0 && twice < removed + ROUNDING_ML;
          add('boneRemoved', clear ? Math.max(0, removed - twice) : removed);
          if (!clear) doubt('boneRemoved', FLAP_STROKE);
        } else if (!tumor) add('tissue', removed);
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
    if (finalId(first.version_id) !== finalId(reconstruction(tumor))) replaced.push(tumor.name);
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

/** Figures of the open plan as it is, saved or not. A correction made in it is the reconstruction already, as in the panel. */
export const openFigures = (document: PlanDocument, meshes: Mesh[], volumeOf: VolumeOf): Figures =>
  planFigures(document.data, meshes, volumeOf, (mesh) => baseVersion(mesh.id, document) ?? mesh.current_version.id);

/** The surfaces that the tumors of the case have now, as one text. */
export const tumorVersions = (meshes: Mesh[]): string =>
  meshes.filter((m) => m.origin !== 'simulation' && tissueOf(m.structure) === 'tumor').map((m) => m.current_version.id).join(' ');

const loaded = new Map<string, Promise<Figures>>();
/** Figures of a stored plan. Each revision is read once, and again when a tumor of the case has got another surface (`tumorVersions`). */
export function storedFigures(plan: Plan, tumors: string): Promise<Figures> {
  const key = `${plan.id}:${plan.revision}:${tumors}`;
  let figures = loaded.get(key);
  if (!figures) {
    figures = (async () => {
      const [{ data }, meshes] = await Promise.all([api.plans.get(plan.id), api.meshes.list(plan.case_id, plan.id)]);
      if (!data?.stages.length) return {};
      // Tumors, and bone flaps that were drilled: the volumes that the figures need.
      const drilled = new Set(data.stages.flatMap((s) => s.operations).flatMap((o) => (o.type === 'carve' ? cutBy(o).map((c) => c.mesh_id) : [])));
      const needed = meshes.filter((m) => tissueOf(m.structure) === 'tumor' || (m.structure === 'bone_flap' && drilled.has(m.id)));
      const versions = (await Promise.all(needed.map((m) => api.meshes.versions(m.id)))).flat();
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
  const isOpen = () => usePlan.getState().meta.id === plan.id;
  const goOn = isOpen() ? await holdSaving(plan.id) : null;
  let removed = false;
  await attempt('The plan was not deleted', async () => {
    // What this window has stored is no news to the person: saving has kept the list up to date.
    removed = await removePlan(useCase.getState().plans.find((p) => p.id === plan.id) ?? plan, (plans) => useCase.setState({ plans }));
  });
  if (removed) useCase.setState((s) => ({ plans: s.plans.filter((p) => p.id !== plan.id) }));
  if (removed && isOpen()) {
    // What was not stored goes with the plan, and so does whatever there was to decide about it.
    usePlan.setState({ status: 'saved', conflict: null, saveError: null });
    closeConflict();
    await attempt('No other plan could be opened', async () => void (await switchPlan(useCase.getState().plans.at(-1)?.id ?? null, undefined, { discard: true })));
  }
  await goOn?.();
}
/** Closes the question about a conflict, if it is open. */
function closeConflict(): boolean {
  const open = useUi.getState().dialog === 'conflict';
  if (open) useUi.setState({ dialog: null });
  return open;
}
/**
 * Stores nothing more of the open plan while it is being deleted: that would make a new revision, or
 * find the plan gone. What is not stored waits, as it does while a conflict is not decided. Resolves
 * when a save that was under way has ended, with the function that lets saving go on.
 */
async function holdSaving(id: string): Promise<() => Promise<void>> {
  const { status } = usePlan.getState();
  const stop = usePlan.subscribe((state) => {
    if (state.meta.id === id && (state.status === 'dirty' || state.status === 'failed')) usePlan.setState({ status: 'conflict' });
  });
  usePlan.setState({ status: 'saved' }); // so that the next line only waits, and stores nothing by itself
  const before = usePlan.getState();
  await save();
  if (usePlan.getState() === before && status !== 'saved') usePlan.setState({ status: 'conflict' });
  // That save may have found that somebody else was faster. While the plan is being deleted that is not the question.
  const wasOpen = closeConflict();
  return async () => {
    stop();
    const now = usePlan.getState();
    if (now.meta.id !== id || now.status !== 'conflict') return;
    if (now.conflict) {
      if (wasOpen) useUi.setState({ dialog: 'conflict' });
      return;
    }
    closeConflict();
    usePlan.setState({ status: 'dirty' });
    await save();
  };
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

