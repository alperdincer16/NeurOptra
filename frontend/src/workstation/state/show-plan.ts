/** Takes a stored plan to the screen, with the structures it shows. */
import { toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Mesh, Plan, PlanData } from '@/lib/api/types';
import { clearLive } from '../engine/live';
import { caseId, putPlan, useCase } from './case';
import { newer, putMeshes } from './corrections';
import { resetExposure } from './exposure';
import { resetMeasures } from './measures';
import { changePlan, openPlan, usePlan } from './plan';
import { isReadable } from './plan-check';
import { adoptMeshes } from './plan-data';
import { resetAcPc } from './stereotaxy';
import { noteRecords, readTissue, tumorsLeft } from './tissue';
import { setView } from './view';

/** A plan as the server has it, the structures that the server lists with it, and those that were here when it was asked */
export interface LoadedPlan { plan: Plan | null; listed: Mesh[] | null; here: ReadonlySet<string> }

export class UnreadablePlan extends Error {
  constructor(name: string) {
    super(`“${name}” cannot be opened. Parts of it are missing, or it was made with another version of NeurOptra. The stored plan has not been changed.`);
  }
}
/**
 * A plan as the server has it. Nothing of one that cannot be read comes onto the screen, and so nothing is stored over it.
 * The same holds for one that was made after another reference series was chosen: the server refuses it then.
 */
export async function readPlan(planId: string): Promise<Plan> {
  const plan = await api.plans.get(planId, useCase.getState().case?.reference_series_id);
  if (!isReadable(plan.data)) throw new UnreadablePlan(plan.name);
  noteRecords(plan);
  return plan;
}

/**
 * A stored plan as it is once it is open: every step has what the case got since, such as a second tumor, and steps that began
 * with another surface than the one before them shows are marked. Nothing is stored. `meshes`: those of the case and of this plan.
 */
export async function readAsOpened({ id, case_id }: Pick<Plan, 'id' | 'case_id'>): Promise<{ data: PlanData | null; meshes: Mesh[] }> {
  const [{ data }, meshes] = await Promise.all([readPlan(id), api.meshes.list(case_id, id)]);
  return { data: data && adoptMeshes(data, meshes), meshes };
}

/** Null stands for a new plan, which starts with the anatomy of the case. */
export async function loadPlan(planId: string | null): Promise<LoadedPlan> {
  const here = new Set(useCase.getState().meshes.map((mesh) => mesh.id));
  if (!planId) return { plan: null, listed: null, here };
  // One after the other: a plan never refers to an object that was made after it was stored.
  const plan = await readPlan(planId);
  return { plan, listed: await api.meshes.list(caseId(), planId), here };
}

/** The structures of the case with those of a plan: what the server lists, unless something newer is known here. */
function withListed(now: Mesh[], { plan, listed, here }: LoadedPlan): Mesh[] {
  // Objects that were made here and never stored belong to work that is over.
  const stored = now.filter((mesh) => !mesh.id.startsWith('local-'));
  if (!listed) return stored;
  const known = new Map(stored.map((mesh) => [mesh.id, mesh]));
  const there = new Set(listed.map((mesh) => mesh.id));
  return [
    // What was deleted here while the list was on its way does not come back with it.
    ...listed.filter((mesh) => known.has(mesh.id) || !here.has(mesh.id)).map((mesh) => (known.has(mesh.id) ? newer(known.get(mesh.id)!, mesh) : mesh)),
    // Objects of other plans, and what the case got since. The rest is gone from the case.
    ...stored.filter((mesh) => !there.has(mesh.id) && (mesh.plan_id === null ? !here.has(mesh.id) : mesh.plan_id !== plan?.id)),
  ];
}

let origin: Plan | null = null;
/** The plan that was opened last, as the server had it then */
export const openedAs = (): Plan | null => origin;

/** Puts a plan in place of the open one. Following the case on the way is not a change of the plan by the user. */
export function showPlan(loaded: LoadedPlan, { name, stageId }: { name?: string; stageId?: string | null } = {}): void {
  const { plan } = loaded;
  clearLive();
  resetMeasures();
  resetExposure();
  resetAcPc();
  putMeshes((meshes) => withListed(meshes, loaded));
  const { meshes } = useCase.getState();
  if (plan) putPlan(plan);
  origin = plan;
  // A plan without steps starts with the anatomy, not with what other plans have made.
  openPlan(plan, meshes.filter((mesh) => mesh.plan_id === null), name);
  changePlan('', (document) => {
    const data = adoptMeshes(document.data, meshes);
    return { ...document, data: stageId && data.stages.some((stage) => stage.id === stageId) ? { ...data, active_stage_id: stageId } : data };
  }, { undoable: false });
  usePlan.setState({ status: 'saved' });
  setView({ selectedTrajectory: null, selectedMeasurement: null, isolated: null });
  sayMissing(plan?.data ?? null, meshes);
  // Not only when a figure needs it: somebody can delete the plan, and with it what its surfaces say of the tumors. Most of it has come with the plan.
  const { data } = usePlan.getState().document;
  readTissue(tumorsLeft(data, data.stages[0], meshes).unread);
}

const NAMED = 3;
/** Objects that a plan refers to and the server does not list cannot be shown. That is said, or the next change would store the plan without them unnoticed. */
function sayMissing(data: PlanData | null, meshes: Mesh[]): void {
  const there = new Set(meshes.map((mesh) => mesh.id));
  const steps = (data?.stages ?? []).filter((stage) => stage.objects.some((o) => !there.has(o.mesh_id))).map((stage) => `“${stage.name}”`);
  if (!steps.length) return;
  const more = steps.length - NAMED;
  toast.warn('Structures of this plan are missing', {
    description: `They are no longer in the case. Steps that showed them: ${steps.slice(0, NAMED).join(', ')}${more > 0 ? ` and ${more} more` : ''}. The stored plan has not been changed.`,
    durationMs: 15_000,
  });
}
