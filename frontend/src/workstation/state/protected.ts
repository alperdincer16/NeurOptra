/**
 * What may be done to a structure, and why not. A lock belongs to a step: nothing changes what that step shows of
 * the structure. A reconstruction is shared by all steps that show it and by all plans of the case, so correcting it
 * asks for more: none of these steps has it locked, and the surface is not kept for the owner of the case.
 */
import type { Mesh, PlanStage } from '@/lib/api/types';
import { isReserved, OWNER_ONLY } from './case';
import { finalId } from './ids';
import { caseVersion, currentStage, planData, usePlan } from './plan';

/** Why a step may not change what it shows of a structure. */
export function whyNotChange(mesh: Mesh, stage: PlanStage = currentStage()): string | null {
  if (!stage.objects.some((o) => o.mesh_id === finalId(mesh.id) && o.locked)) return null;
  return stage.id === currentStage().id ? 'This structure is locked in this step. Unlock it to change it.' : `This structure is locked in the step “${stage.name}”. Unlock it there to change it.`;
}
/** The same for every step that shows a version of the structure, or any version of it. */
export function whyNotEverywhere(mesh: Mesh, versionId?: string): string | null {
  const shows = (stage: PlanStage): boolean => stage.objects.some((o) => o.mesh_id === finalId(mesh.id) && (!versionId || o.version_id === finalId(versionId)));
  const here = currentStage();
  for (const stage of [here, ...planData().stages]) {
    const why = shows(stage) ? whyNotChange(mesh, stage) : null;
    if (why) return why;
  }
  return null;
}
/**
 * Why the reconstruction of a structure cannot be corrected. Simulated steps can change it all the same, unless it is locked there.
 * `versionId`: the version that would take its place. Going back to the one that the case has changes nothing for anybody else.
 */
export function whyNotCorrect(mesh: Mesh, versionId?: string): string | null {
  const { document } = usePlan.getState();
  return whyNotChange(mesh) ?? whyNotEverywhere(mesh, document.corrected[mesh.id] ?? caseVersion(mesh, document)) ?? (isReserved(mesh) && versionId !== mesh.current_version.id ? OWNER_ONLY : null);
}
