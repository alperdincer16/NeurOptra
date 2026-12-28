/** Takes a stored plan to the screen, with the structures it shows. */
import { toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Mesh, Plan, PlanData } from '@/lib/api/types';
import { clearLive } from '../engine/live';
import { caseId, putPlan, useCase } from './case';
import { newer, putMeshes } from './corrections';
import { resetExposure } from './exposure';
import { resetMeasures } from './measures';
import { changePlan, kindKnown, noteKinds, openPlan, usePlan } from './plan';
import { adoptMeshes } from './plan-data';
import { resetAcPc } from './stereotaxy';
import { setView } from './view';

/** A plan as the server has it, the structures that the server lists with it, and those that were here when it was asked */
export interface LoadedPlan { plan: Plan | null; listed: Mesh[] | null; here: ReadonlySet<string> }

/** Null stands for a new plan, which starts with the anatomy of the case. */
export async function loadPlan(planId: string | null): Promise<LoadedPlan> {
  const here = new Set(useCase.getState().meshes.map((mesh) => mesh.id));
  if (!planId) return { plan: null, listed: null, here };
  // One after the other: a plan never refers to an object that was made after it was stored.
  const plan = await api.plans.get(planId);
  const listed = await api.meshes.list(caseId(), planId);
  await learnKinds(plan.data, listed);
  return { plan, listed, here };
}

/**
 * A plan can show a correction that is not the current one of the case any more. It is still a
 * reconstruction and not a simulation, but the list of structures names only the original and the
 * current version. So the versions of such a structure are read; without them the plan opens all the same.
 */
async function learnKinds(data: PlanData | null, meshes: Mesh[]): Promise<void> {
  noteKinds(meshes.flatMap((mesh) => [mesh.original_version, mesh.current_version]));
  const stages = data?.stages ?? [];
  const simulated = new Set(stages.flatMap((stage) => stage.operations.flatMap((operation) => operation.changes.map((change) => change.after_version_id))));
  const unknown = new Set(stages.flatMap((stage) => stage.objects).filter((o) => !kindKnown(o.version_id) && !simulated.has(o.version_id)).map((o) => o.mesh_id));
  await Promise.all(meshes.filter((mesh) => mesh.plan_id === null && unknown.has(mesh.id)).map((mesh) => api.meshes.versions(mesh.id).then(noteKinds, () => undefined)));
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
