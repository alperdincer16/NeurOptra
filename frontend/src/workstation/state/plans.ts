/** The plans of a case side by side: what each of them opens, removes and leaves behind. */
import { removePlan, Unknown } from '@/components/case/remove-plan';
import { confirm, toast } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { MeasurementUnit, Mesh, Operation, Plan, PlanData, StageObject } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { formatExtent, formatMeasure } from '@/lib/format';
import { IDENTITY, pathLength } from '@/lib/vec';
import { tissueOf } from './anatomy';
import { caseId, ofOpenCase, putPlan, refreshPlans, updatePlan, useCase, whileOpen } from './case';
import { noAnswer } from './corrections';
import { finalId } from './ids';
import { isResized, REPLACED_NOTICE, RESIZED_NOTICE, shareGone, volumeScale } from './measures';
import { baseVersion } from './operations';
import { freeName, inOneLine, planData, usePlan, type PlanDocument, type PlanMeta } from './plan';
import { activeStage, adoptMeshes, initialPlanData, isOutdated } from './plan-data';
import { readPlan } from './show-plan';
import { ensureStored, idle, leavePlan, ownRevisionAfter, save } from './sync';
import { isTumor, noteVersions, recordOf, tumorsLeft, type Part } from './tissue';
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
  /**
   * Figures that lack something the plan removes, or count it twice, because the plan does not say how
   * much it is, and figures that an update of the steps can change: what to tell the person.
   */
  inexact?: Partial<Record<FigureKey, string[]>>;
  /** Models that the last step shows as tumors and that extent and residual leave out: what to tell the person */
  leftOut?: string;
  /** Steps of the plan are out of date: what to tell the person */
  outdated?: string;
};
/** Volumes of stored surfaces differ from those of the calculation by far less than this. */
const ROUNDING_ML = 0.05;
const SLIT = 'The slit of a retraction is not counted, because this plan does not say how much tissue it takes.';
const MIXED_STROKE = 'A stroke through different tissues is not counted, because this plan does not say how much it took of each.';
const OUTDATED = 'Steps are out of date: open the plan and choose Update.';
const OUTDATED_HERE = 'Steps are out of date: choose Update in the timeline.';
const OVERLAP_UNKNOWN = 'Parts of this tumor surface can overlap. How much they share could not be measured, so its volumes may not be exact, and neither may the extent of resection.';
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
  const ofTumors = key === 'extent' || key === 'residual';
  const notice = [...(figures.inexact?.[key] ?? []), ...(ofTumors && figures.replacedTumors ? [REPLACED_NOTICE] : []), ...(ofTumors && figures.leftOut ? [figures.leftOut] : [])].join(' ') || null;
  return text === null && !notice ? null : { text: text ?? '–', notice };
}

type Placed = Pick<StageObject, 'version_id' | 'transform'>;
/** Volume in mL of what a step shows of a structure; null while it is unknown. */
export type VolumeOf = (object: Placed) => number | null;
interface Reading {
  /** The version that counts as the reconstruction of a structure now; the current one of the case when not given */
  reconstruction?: (mesh: Mesh) => string;
  /** What has to be said about the volume of a tumor as a step shows it; null when it is exact */
  caveat?: (object: Placed) => string | null;
  /** What to say when steps are out of date */
  outdated?: string;
}

/** What an operation cut: of the structures it was made on, those it changed. Others only moved aside, or were opened along with a tumor that fills the same place. */
const cutBy = ({ changes, params: { targets } }: Operation): Operation['changes'] => changes.filter((c) => !Array.isArray(targets) || targets.includes(c.mesh_id));

/** Everything that can be read from a plan without loading its surfaces. Missing means not planned, or not known; `inexact` tells the two apart. */
export function planFigures(data: PlanData, meshes: Mesh[], volumeOf: VolumeOf, { reconstruction = (mesh) => mesh.current_version.id, caveat = () => null, outdated = OUTDATED }: Reading = {}): Figures {
  const figures: Figures = {};
  // An update computes the first step that is out of date and all after it again. What they give can change.
  const from = data.stages.findIndex((stage) => isOutdated(data, stage));
  const due = new Set(from < 0 ? [] : data.stages.slice(from).flatMap((stage) => stage.operations));
  if (from >= 0) figures.outdated = outdated;
  let isDue = false;
  const add = (key: FigureKey, value: number) => {
    figures[key] = (figures[key] ?? 0) + value;
    if (isDue) doubt(key, outdated);
  };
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
    isDue = due.has(operation);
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
        const parts = operation.metrics.filter((m) => typeof m.key === 'string' && m.key.startsWith('removed:')); // the server stores a plan without the key as well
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
          // What the stroke took out of a flap that is taken away is part of that flap. A plan from before strokes said how much that is has only its volumes.
          const twice = cut.filter((c) => gone.has(c.mesh_id)).reduce((sum, c) => sum + (value(operation, `removed:${c.mesh_id}`) ?? lost(c)), 0);
          const clear = twice >= 0 && twice < removed + ROUNDING_ML;
          add('boneRemoved', clear ? Math.max(0, removed - twice) : removed);
          if (!clear) doubt('boneRemoved', FLAP_STROKE);
        } else if (!tumor) add('tissue', removed);
      }
    }
  }

  // As in the panel and the report: what the plan started from is the surface in its first step, not the one that the case has by now.
  let [original, residual]: (number | null)[] = [0, 0];
  const replaced: string[] = [];
  const measured: Placed[] = [];
  const volumeIn = (parts: Part[] | null): number | null => parts && parts.reduce<number | null>((sum, { object, scale }) => {
    const surface = { ...object, transform: IDENTITY };
    measured.push(surface);
    const volume = volumeOf(surface);
    return sum === null || volume === null ? null : sum + volume / scale;
  }, 0);
  const { groups, leftOut } = tumorsLeft(data, last, meshes);
  if (leftOut) figures.leftOut = leftOut;
  for (const group of groups) {
    const [began, left] = [volumeIn(group.start), volumeIn(group.left)];
    original = original === null || began === null ? null : original + began;
    residual = residual === null || left === null ? null : residual + left;
    for (const tumor of group.tumors) {
      const first = data.stages[0].objects.find((o) => o.mesh_id === tumor.id);
      if (first && finalId(first.version_id) !== finalId(reconstruction(tumor))) replaced.push(tumor.name);
    }
  }
  const notices = new Set(groups.flatMap((group) => group.why ?? []));
  // Something that is not known has no size, either.
  if (!notices.size && groups.some(isResized)) notices.add(RESIZED_NOTICE);
  if (original !== 0) for (const notice of notices) for (const key of ['extent', 'residual'] as const) doubt(key, notice);
  if (original && residual !== null) {
    figures.residual = residual;
    figures.extent = shareGone(original, residual) * 100;
    if (replaced.length) figures.replacedTumors = replaced;
    for (const reason of [figures.outdated, ...measured.map(caveat)]) {
      if (!reason) continue;
      doubt('extent', reason);
      doubt('residual', reason);
    }
  }
  const path = last.trajectories.find((t) => t.preferred);
  if (path) figures.path = pathLength(path.points);
  return figures;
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
export const openFigures = (document: PlanDocument, meshes: Mesh[], volumeOf: VolumeOf, caveat?: Reading['caveat']): Figures =>
  planFigures(document.data, meshes, volumeOf, { reconstruction: (mesh) => baseVersion(mesh.id, document) ?? mesh.current_version.id, caveat, outdated: OUTDATED_HERE });

/** The surfaces that the tumors of the case have now, as one text. */
export const tumorVersions = (meshes: Mesh[]): string => meshes.filter(isTumor).map((m) => m.current_version.id).join(' ');

const loaded = new Map<string, Promise<Figures>>();
/** Figures of a stored plan. Each revision is read once, and again when a tumor of the case has got another surface (`tumorVersions`). */
export function storedFigures(plan: Plan, tumors: string): Promise<Figures> {
  const key = `${plan.id}:${plan.revision}:${tumors}`;
  let figures = loaded.get(key);
  if (!figures) {
    figures = (async () => {
      const [{ data }, meshes] = await Promise.all([readPlan(plan.id), api.meshes.list(plan.case_id, plan.id)]);
      if (!data?.stages.length) return {};
      // Tumors, and bone flaps that were drilled: the volumes that the figures need. And every surface that does not say yet whether it has tissue of a tumor.
      const drilled = new Set(data.stages.flatMap((s) => s.operations).flatMap((o) => (o.type === 'carve' ? cutBy(o).map((c) => c.mesh_id) : [])));
      const shown = [data.stages[0], data.stages[data.stages.length - 1]].flatMap((stage) => stage.objects);
      const needed = meshes.filter((m) => tissueOf(m.structure) === 'tumor' || (m.structure === 'bone_flap' && drilled.has(m.id)) || shown.some((o) => o.mesh_id === m.id && recordOf(m, o.version_id)?.tumors.length !== 0));
      const versions = (await Promise.all(needed.map((m) => api.meshes.versions(m.id)))).flat();
      noteVersions(versions);
      // Opening the plan marks steps that began with another surface than the one before them shows (state/show-plan.ts). It is marked here already.
      const { stages } = adoptMeshes(data, meshes);
      const marked = { ...data, stages: data.stages.map((stage, i) => ({ ...stage, based_on: stages[i].based_on })) };
      const unmeasured = new Set(versions.filter((v) => v.quality.overlap_mm3 === null).map((v) => v.id));
      return planFigures(marked, meshes, storedVolumes(versions), { caveat: (object) => (unmeasured.has(object.version_id) ? OVERLAP_UNKNOWN : null) });
    })();
    loaded.set(key, figures);
    figures.catch(() => loaded.delete(key));
  }
  return figures;
}

// ----------------------------------------------------------------- actions

const attempt = async (failed: string, task: () => Promise<void>): Promise<void> => {
  try {
    await task();
  } catch (error) {
    if (error instanceof Unknown) toast.warn('The server did not answer', { description: error.message });
    else toast.error(failed, error);
  }
};
/** What became of a request without an answer, as the server tells when it is asked again. `look` gives null when nothing came of it. */
async function askAgain<R>(error: unknown, unknown: string, look: () => Promise<R | null | undefined>): Promise<R> {
  if (!noAnswer(error)) throw error;
  const found = await look().catch(() => {
    throw new Unknown(unknown);
  });
  if (!found) throw error;
  return found;
}
/** A plan that the server is asked to make under a name that was free. When the answer is lost, the list shows whether it was made. */
async function made(name: string, done: string, request: (name: string) => Promise<Plan>): Promise<Plan> {
  const id = caseId();
  const before = new Set(useCase.getState().plans.map((plan) => plan.id));
  const me = useAuth.getState().auth?.user?.id;
  return request(name).catch((error: unknown) => askAgain(error, done, async () =>
    (await api.plans.list(id)).find((plan) => plan.name === name && !before.has(plan.id) && (!me || plan.created_by.id === me))));
}
/** What was open when it was deleted here. It leaves the screen without a question, also when no other plan can be loaded. */
let gone: PlanMeta | null = null;
/** Opens another plan, or says why that is not possible. False: the open plan stays, or another one was chosen meanwhile. */
export async function goToPlan(planId: string | null, stageId?: string): Promise<boolean> {
  const { meta: open } = usePlan.getState();
  const isGone = open === gone;
  try {
    return await switchPlan(planId, stageId, { discard: isGone });
  } catch (error) {
    if (!isGone) toast.error('The plan was not opened', error);
    else await openNext(open, planId, error);
    return false;
  }
}
/** The plans beside one that no longer exists, the latest change first */
const plansBeside = (id: string | null): Plan[] => useCase.getState().plans.filter((plan) => plan.id !== id).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
/** What is `open` was deleted, and the plan that was `tried` in its place could not be opened. The others are tried one after the other. */
async function openNext(open: PlanMeta, tried: string | null, error: unknown): Promise<void> {
  let why = error;
  for (const { id } of plansBeside(open.id)) {
    if (id === tried) continue;
    // Without an answer from the server, none of them can be read.
    if (noAnswer(why)) break;
    try {
      await switchPlan(id, undefined, { discard: true });
      return; // or another one was chosen meanwhile
    } catch (next) {
      why = next;
    }
  }
  // It would look as if it were stored. A new plan needs nothing from the server.
  if (!(await switchPlan(null, undefined, { discard: true }))) return;
  usePlan.setState(({ meta }) => ({ meta: { ...meta, name: freeName('Plan') } }));
  toast.error('No other plan could be opened', `${why instanceof Error ? why.message : 'Loading failed.'} “${open.name}” no longer exists, and its steps are not stored. A new plan is open instead.`);
}
/** The open plan was deleted elsewhere, and the user gives up what is here of it. Another plan takes its place, or a new one. */
export async function leaveDeleted(): Promise<void> {
  gone = usePlan.getState().meta;
  await goToPlan(plansBeside(gone.id)[0]?.id ?? null);
}
/** Starts again from the patient’s anatomy. */
export const newPlan = (): Promise<void> => attempt('The plan was not created', async () => {
  const isOpen = whileOpen();
  // Asked before the server makes a plan: when the person stays with the open one, it would only be left behind.
  if (!(await leavePlan()) || !isOpen()) return;
  const data = initialPlanData(useCase.getState().meshes.filter((m) => m.plan_id === null));
  const reference_series_id = useCase.getState().case?.reference_series_id ?? undefined;
  const plan = await made(freeName('Plan'), 'the plan was created', (name) => api.plans.create(caseId(), { name, data, reference_series_id }));
  putPlan(plan);
  if (isOpen()) await goToPlan(plan.id);
});
/** An alternative that shares everything up to a step of the open plan. */
export const branchFrom = (stageId: string): Promise<void> => attempt('The alternative was not created', async () => {
  const isOpen = whileOpen();
  const { name } = usePlan.getState().meta;
  const id = await ensureStored();
  if (!(await leavePlan()) || !isOpen()) return;
  const plan = await made(freeName(name, ', alternative'), 'the alternative was created', (free) => api.plans.branch(id, free, stageId));
  putPlan(plan);
  if (!isOpen() || !(await goToPlan(plan.id, stageId))) return;
  toast.success(`“${plan.name}” started`, { description: `It has the same steps up to “${activeStage(planData()).name}”. Changes here do not affect the first plan.` });
});
export const duplicatePlan = (plan: Plan): Promise<void> => attempt('The plan was not copied', async () => {
  if (plan.id === usePlan.getState().meta.id) await ensureStored();
  putPlan(await made(freeName(plan.name, ' (copy)'), 'the plan was copied', (name) => api.plans.duplicate(plan.id, name)));
});
export async function deletePlan(plan: Plan): Promise<void> {
  const ok = await confirm({ title: `Delete “${plan.name}”?`, body: 'Its steps, simulated shapes and all earlier versions are deleted for everyone. The images and the reconstructed anatomy stay.', confirmLabel: 'Delete plan', danger: true });
  if (!ok) return;
  const isOpen = () => usePlan.getState().meta.id === plan.id;
  const endPause = isOpen() ? await pauseSaving(plan.id) : null;
  let removed = false;
  await attempt('The plan was not deleted', async () => {
    // What this window has stored is no news to the person: saving has kept the list up to date.
    removed = await removePlan(useCase.getState().plans.find((p) => p.id === plan.id) ?? plan, (plans) => ofOpenCase(plan) && useCase.setState({ plans }));
  });
  if (removed) useCase.setState((s) => ({ plans: s.plans.filter((p) => p.id !== plan.id) }));
  if (removed && isOpen()) {
    // What was not stored goes with the plan, and so does whatever there was to decide about it.
    gone = usePlan.getState().meta;
    usePlan.setState({ status: 'saved', conflict: null, saveError: null });
    closeConflict();
    await goToPlan(plansBeside(plan.id)[0]?.id ?? null);
  }
  await endPause?.(!removed);
}
/** Closes the question about a conflict, if it is open. */
function closeConflict(): boolean {
  const open = useUi.getState().dialog === 'conflict';
  if (open) useUi.setState({ dialog: null });
  return open;
}
/**
 * Stores nothing more of the open plan while it is being deleted: that would make a new revision, or
 * find the plan gone. Resolves when a save that was under way has ended, with the function that ends
 * the pause. When the plan `stays`, it stores what had to wait.
 */
async function pauseSaving(id: string): Promise<(stays: boolean) => Promise<void>> {
  const pause = () => {
    const { meta, status } = usePlan.getState();
    if (meta.id === id && (status === 'dirty' || status === 'failed')) usePlan.setState({ status: 'paused', saveError: 'This plan is being deleted.' });
  };
  const stop = usePlan.subscribe(pause);
  pause();
  await idle();
  // That save may have found that somebody else was faster. While the plan is being deleted that is not the question.
  const wasOpen = closeConflict();
  return async (stays) => {
    stop();
    const { meta, status } = usePlan.getState();
    if (!stays || meta.id !== id) return;
    if (status === 'conflict' && wasOpen) useUi.setState({ dialog: 'conflict' });
    if (status !== 'paused') return;
    usePlan.setState({ status: 'dirty', saveError: null });
    await save();
  };
}

interface Description { name?: string; approach?: string; preferred?: boolean }
/** Name, description and preference of a plan, whether it is open or not. At most one plan is preferred: what the server answers takes the mark from the others. */
export async function describePlan(plan: Plan | null, { name, approach, preferred }: Description): Promise<void> {
  const change = { name: name && inOneLine(name), approach: approach && inOneLine(approach), preferred };
  if (!plan || plan.id === usePlan.getState().meta.id) {
    usePlan.setState((s) => ({
      meta: { ...s.meta, name: change.name ?? s.meta.name, approach: change.approach ?? s.meta.approach, preferred: change.preferred ?? s.meta.preferred },
      status: s.status === 'conflict' ? 'conflict' : 'dirty',
    }));
    return save(); // why it was not stored is shown beside the save button
  }
  const before = describing;
  await (describing = before.then(() => attempt('The change was not saved', () => describeStored(plan, change))));
}
/** Changes of plans that are not open wait for each other: every one names the revision that the one before has made. */
let describing: Promise<void> = Promise.resolve();
async function describeStored(plan: Plan, { name, approach, preferred }: Description): Promise<void> {
  const listed = () => useCase.getState().plans.find((other) => other.id === plan.id);
  const { revision } = listed() ?? plan;
  try {
    updatePlan(await api.plans.save(plan.id, { revision, name, approach, is_preferred: preferred }));
  } catch (error) {
    // The list is older than the plan, or the answer was lost.
    const isRead = ofOpenCase(plan) && (await refreshPlans().then(() => true, () => false));
    const now = listed();
    const arrived = noAnswer(error) && now && now.revision > revision && (name === undefined || now.name === name) && (preferred === undefined || now.is_preferred === preferred);
    if (!arrived) throw isRead && error instanceof ApiError && error.code === 'revision_conflict' ? new Error('This plan was changed elsewhere in the meantime. The list shows it as it is now. Try again.') : error;
  }
  // A mark that the open plan got here, and that is not stored yet, is older than this one.
  if (preferred && ofOpenCase(plan)) usePlan.setState((s) => (s.meta.id === plan.id ? s : { meta: { ...s.meta, preferred: false } }));
}

/** Takes an earlier state of the open plan as the newest one. Nothing is lost: the current state stays in the list. */
export const restoreRevision = (revision: number): Promise<void> => attempt('The version was not restored', async () => {
  const isOpen = whileOpen();
  const id = await ensureStored();
  if (!(await leavePlan()) || !isOpen()) return;
  const { revision: open } = usePlan.getState().meta;
  const { plan, made } = await api.plans.restore(id, revision).then((plan) => ({ plan, made: plan.revision }), (error: unknown) => askAgain(error, 'the version was restored', async () => {
    const plan = await api.plans.get(id);
    // Somebody can have saved the plan right before or after that.
    const made = plan.revision > open && (await ownRevisionAfter(id, open));
    return made ? { plan, made } : null;
  }));
  putPlan(plan);
  if (!isOpen() || !(await goToPlan(id))) return;
  const isNewest = usePlan.getState().meta.revision === made;
  toast.success(`Version ${revision} restored`, { description: `Saved as version ${made}. ${isNewest ? 'The state before is still in the list.' : 'A newer version was stored since. That one is open now, and both are in the list.'}` });
});

