/**
 * What a tool works on: a structure, its version and its position in the step the tool was started in.
 *
 * Between reading a surface and writing a result the plan can change. The user undoes, moves or
 * hides something, or chooses another step, and the autosave gives new structures the ids of the
 * server. A result reaches exactly what it was made from, or it is refused with a message.
 */
import { toast } from '@/components/ui';
import type { Matrix4Elements, PlanStage, StageObject } from '@/lib/api/types';
import { finalId, withFinalIds } from './ids';
import { currentStage, planData } from './plan';

/** Where a tool read the surface it changes: the step, and what that step showed of the structure. */
export interface EditStart { stageId: string; versionId: string; transform: Matrix4Elements }
/** A structure as a step showed it when a tool read it */
export type Shown = Pick<StageObject, 'mesh_id' | 'version_id' | 'transform'>;

export const CHANGED = 'The structure was changed while the tool was running. Try again.';

/** A structure in a step that was read or written before. Saving may have given it, or the caller, the final id since. */
export const objectIn = (stage: PlanStage, meshId: string): StageObject | undefined => withFinalIds(stage.objects).find((o) => o.mesh_id === finalId(meshId));
/** A step as it is now, also when it is not the one on the screen any more. */
export function stageNow(id: string): PlanStage {
  const stage = planData().stages.find((s) => s.id === id);
  if (!stage) throw new Error('The step this belongs to has been deleted.');
  return stage;
}

/** Refuses when a step no longer shows structures as they were read. Whatever else has changed in it does not matter. */
export function stillShown(stage: PlanStage, read: readonly Shown[]): void {
  for (const { mesh_id, version_id, transform } of withFinalIds(read)) {
    const now = stage.objects.find((o) => o.mesh_id === mesh_id);
    if (!now || now.version_id !== version_id || now.transform.some((v, i) => v !== transform[i])) throw new Error(CHANGED);
  }
}

/**
 * The structure in the step an edit was started in, as long as that step still shows what the
 * tool read. Otherwise the result belongs to a shape that is gone, and must not be written.
 */
export function startedOn(id: string, { stageId, versionId, transform }: EditStart): { stage: PlanStage; object: StageObject } {
  const stage = stageNow(stageId);
  stillShown(stage, [{ mesh_id: id, version_id: versionId, transform }]);
  return { stage, object: objectIn(stage, id)! };
}
/** Whether the step an edit was started in still shows what the tool read. */
export function stands(id: string, start: EditStart): boolean {
  try {
    return !!startedOn(id, start);
  } catch {
    return false;
  }
}

/**
 * Remembers the step that is shown now. The function it returns gives that step as it is later,
 * or the step that work held back until then, like the strokes of a drill, was put into.
 */
export function stepHere(): () => PlanStage {
  const known = new Set(planData().stages.map((s) => s.id));
  const { id } = currentStage();
  return () => planData().stages.find((s) => !known.has(s.id) && s.based_on?.stage_id === id && s.operations.length > 0) ?? stageNow(id);
}

/** Says where a result went, when that is not the step on the screen. `startedIn`: the step the tool was started in. */
export function sayWhere(stage: PlanStage, startedIn: string): void {
  if (stage.id === currentStage().id) return;
  toast.info(`The change was made in “${stage.name}”`, { description: stage.id === startedIn ? 'That is the step the tool was started in.' : 'It follows the step the tool was started in.' });
}
