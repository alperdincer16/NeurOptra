/** Pure operations on the plan document. Nothing here knows about the server or the screen. */
import type { HandMark, HandState, Mesh, PlanData, PlanStage, StageKind, StageObject } from '@/lib/api/types';
import { IDENTITY } from '@/lib/vec';
import { stageObject } from './anatomy';

export const newId = (): string => crypto.randomUUID().replaceAll('-', '');
export const now = (): string => new Date().toISOString();

export const STAGE_KINDS: Record<StageKind, { label: string; description: string }> = {
  initial: { label: 'Initial anatomy', description: 'The reconstruction before any surgical step.' },
  scalp_incision: { label: 'Skin incision', description: 'Incision line and first opening of the skin.' },
  scalp_reflection: { label: 'Flap reflection', description: 'Scalp flap folded back.' },
  muscle_dissection: { label: 'Muscle dissection', description: 'Temporalis or paraspinal muscle reflected.' },
  craniotomy: { label: 'Craniotomy', description: 'Burr holes and bone flap.' },
  skull_base_drilling: { label: 'Skull base drilling', description: 'Sphenoid wing, clinoid or petrous bone removal.' },
  dural_opening: { label: 'Dural opening', description: 'Dural incision and reflection.' },
  corridor: { label: 'Surgical corridor', description: 'Corticectomy, retraction or tubular access.' },
  tumor_exposure: { label: 'Tumor exposure', description: 'Lesion in view, critical structures identified.' },
  resection: { label: 'Tumor resection', description: 'Partial or complete removal.' },
  spinal_exposure: { label: 'Spinal exposure', description: 'Posterior elements exposed.' },
  bone_removal: { label: 'Bone removal', description: 'Laminectomy, laminotomy or facetectomy.' },
  instrumentation: { label: 'Instrumentation', description: 'Screws, rods or electrodes placed.' },
  trajectory: { label: 'Trajectory planning', description: 'Entry points, targets and corridors.' },
  final: { label: 'Final exposure', description: 'The result of all steps.' },
  custom: { label: 'Custom step', description: 'Any other step.' },
};

/** Suggested sequence for a new plan; offered, never filled in by itself. */
export const CRANIAL_SEQUENCE: StageKind[] = ['scalp_incision', 'scalp_reflection', 'muscle_dissection', 'craniotomy', 'dural_opening', 'corridor', 'resection', 'final'];
export const SPINAL_SEQUENCE: StageKind[] = ['spinal_exposure', 'bone_removal', 'dural_opening', 'resection', 'instrumentation', 'final'];

export function createStage(name: string, kind: StageKind, from: PlanStage | null, objects: StageObject[] = from?.objects ?? []): PlanStage {
  const at = now();
  return {
    id: newId(), name, kind, notes: '', created_at: at, updated_at: at,
    based_on: from ? { stage_id: from.id, updated_at: from.updated_at } : null,
    objects, camera: from?.camera ?? null, clips: from?.clips ?? [],
    // Results carry over: a craniotomy's measurements still describe the next stage.
    measurements: from?.measurements ?? [], annotations: from?.annotations ?? [], trajectories: from?.trajectories ?? [], operations: [],
  };
}

export function initialPlanData(meshes: Mesh[]): PlanData {
  const stage = createStage(STAGE_KINDS.initial.label, 'initial', null, meshes.map((mesh) => stageObject(mesh, meshes)));
  return { schema: 1, stages: [stage], active_stage_id: stage.id, viewpoints: [], critical_mesh_ids: meshes.filter(isCriticalByDefault).map((mesh) => mesh.id), acpc: null };
}
const CRITICAL = /^(brainstem|ventricles|arteries|veins|venous_sinuses|cranial_nerves|white_matter_tracts|spinal_canal|spinal_cord|nerve_roots|spinal_vessels)$/;
export const isCriticalByDefault = (mesh: Mesh): boolean => CRITICAL.test(mesh.structure);

export const activeStage = (data: PlanData): PlanStage => data.stages.find((stage) => stage.id === data.active_stage_id) ?? data.stages[0];
export const stageIndex = (data: PlanData, id: string): number => data.stages.findIndex((stage) => stage.id === id);

export function updateStage(data: PlanData, id: string, change: (stage: PlanStage) => PlanStage): PlanData {
  return { ...data, stages: data.stages.map((stage) => (stage.id === id ? change(stage) : stage)) };
}
export function updateObject(stage: PlanStage, meshId: string, change: Partial<StageObject>): PlanStage {
  return { ...stage, objects: stage.objects.map((object) => (object.mesh_id === meshId ? { ...object, ...change } : object)) };
}
/** Notes what was set by hand for an object of a stage, so that computing the stage again keeps it. */
export function markAdjusted(stage: PlanStage, meshId: string, what: Exclude<keyof HandMark, 'mesh_id'>): PlanStage {
  const before = stage.adjusted?.find((mark) => mark.mesh_id === meshId);
  if (before?.[what]) return stage;
  if (!before) return { ...stage, adjusted: [...(stage.adjusted ?? []), { mesh_id: meshId, [what]: true }] };
  return { ...stage, adjusted: stage.adjusted!.map((mark) => (mark === before ? { ...mark, [what]: true } : mark)) };
}
/** Forgets what was set by hand for objects that an operation has replaced since. */
export function clearAdjusted(stage: PlanStage, meshIds: string[]): PlanStage {
  if (!stage.adjusted?.some((mark) => meshIds.includes(mark.mesh_id))) return stage;
  return { ...stage, adjusted: stage.adjusted.filter((mark) => !meshIds.includes(mark.mesh_id)) };
}
/** What is set by hand in a stage as it stands: versions, positions and folds of the marked objects. */
export function handOf(stage: PlanStage): HandState[] | undefined {
  const hand = (stage.adjusted ?? []).flatMap((mark): HandState[] => {
    const object = stage.objects.find((o) => o.mesh_id === mark.mesh_id);
    if (!object) return [];
    return [{
      mesh_id: mark.mesh_id,
      ...(mark.reset ? { reconstruction: true as const } : mark.version ? { version_id: object.version_id } : {}),
      ...(mark.moved ? { transform: object.transform } : {}),
      ...(mark.folded && object.flap ? { fold: { angle_deg: object.flap.angle_deg, bend_radius_mm: object.flap.bend_radius_mm } } : {}),
    }];
  });
  return hand.length ? hand : undefined;
}
/**
 * Sets versions and positions by hand: now, or again after the stage was computed anew. Folds need
 * the geometry of the flap, so the caller makes them.
 */
export function placeByHand(stage: PlanStage, hand: HandState[], reconstruction: (meshId: string) => string | null): PlanStage {
  let next = stage;
  for (const state of hand) {
    if (!next.objects.some((o) => o.mesh_id === state.mesh_id)) continue;
    const versionId = state.reconstruction ? reconstruction(state.mesh_id) : state.version_id;
    // Another version starts in its own place and is no flap, whatever was set for the one before.
    if (versionId) next = markAdjusted(clearAdjusted(updateObject(next, state.mesh_id, { version_id: versionId, transform: IDENTITY, flap: null }), [state.mesh_id]), state.mesh_id, state.reconstruction ? 'reset' : 'version');
    if (state.transform) next = markAdjusted(updateObject(next, state.mesh_id, { transform: state.transform }), state.mesh_id, 'moved');
  }
  return next;
}

export function insertStage(data: PlanData, afterId: string, name: string, kind: StageKind): PlanData {
  const at = stageIndex(data, afterId);
  const stage = createStage(name, kind, data.stages[at]);
  return { ...data, stages: data.stages.toSpliced(at + 1, 0, stage), active_stage_id: stage.id };
}

/** The copy starts where its source ends: nothing has been done in it yet, so no operation counts twice. */
export function duplicateStage(data: PlanData, id: string): PlanData {
  const at = stageIndex(data, id);
  const source = data.stages[at];
  const copy: PlanStage = { ...createStage(`${source.name} (copy)`, source.kind === 'initial' ? 'custom' : source.kind, source), notes: source.notes };
  return { ...data, stages: data.stages.toSpliced(at + 1, 0, copy), active_stage_id: copy.id };
}

/** The first stage is the anatomy itself and stays. */
export function removeStage(data: PlanData, id: string): PlanData {
  const at = stageIndex(data, id);
  if (at <= 0) return data;
  const gone = data.stages[at];
  // A stage in which nothing was done leaves no trace: those built on it continue from its base.
  const relink = (stage: PlanStage): PlanStage =>
    !gone.operations.length && !gone.adjusted?.length && stage.based_on?.stage_id === id && stage.based_on.updated_at === gone.updated_at ? { ...stage, based_on: gone.based_on } : stage;
  const stages = data.stages.toSpliced(at, 1).map(relink);
  return { ...data, stages, active_stage_id: data.active_stage_id === id ? stages[at - 1].id : data.active_stage_id };
}

export function moveStage(data: PlanData, id: string, to: number): PlanData {
  const from = stageIndex(data, id);
  if (from <= 0 || to <= 0 || to >= data.stages.length || from === to) return data;
  const stages = data.stages.toSpliced(from, 1);
  stages.splice(to, 0, data.stages[from]);
  return { ...data, stages };
}

/**
 * The stage does not show what the one before it leads to: its base has changed, moved behind it
 * or disappeared, or another operation has been put in between.
 */
export function isOutdated(data: PlanData, stage: PlanStage): boolean {
  if (!stage.based_on) return false;
  const own = stageIndex(data, stage.id);
  const base = stageIndex(data, stage.based_on.stage_id);
  if (base < 0 || base > own || data.stages[base].updated_at !== stage.based_on.updated_at) return true;
  return data.stages.slice(base + 1, own).some((between) => between.operations.length > 0 || !!between.adjusted?.length);
}

const lookOf = ({ visible, opacity, color, wireframe, locked, material }: StageObject): string => JSON.stringify([visible, opacity, color, wireframe, locked, material ?? null]);

/**
 * Puts steps that were computed again into the plan as it is now. Computing takes a while, and
 * the plan can change meanwhile: `before` is the list the computation started from, `computed`
 * the same list with the recomputed steps. Only geometry and operations of those are taken; notes,
 * measurements, the view and steps that were not computed stay as they are now. A step whose
 * geometry was changed meanwhile is kept as it is (`skipped`): it then shows as out of date.
 *
 * The case can change meanwhile as well (a surface job ends), which `adoptMeshes` writes into
 * every step without touching `updated_at`. Those changes are kept: a structure the case gained
 * stays, one it lost stays away, and a reconstruction that was replaced stays replaced wherever
 * the computation did not change that object itself.
 */
export function mergeUpdated(current: PlanStage[], before: PlanStage[], computed: PlanStage[]): { stages: PlanStage[]; skipped: string[] } {
  const skipped: string[] = [];
  const stages = current.map((stage) => {
    const at = before.findIndex((s) => s.id === stage.id);
    if (at < 0 || computed[at] === before[at]) return stage;
    const was = before[at];
    const done = computed[at];
    if (stage.updated_at !== was.updated_at || stage.operations.length !== was.operations.length) {
      skipped.push(stage.name);
      return stage;
    }
    const earlier = new Map(was.objects.map((o) => [o.mesh_id, o]));
    const now = new Map(stage.objects.map((o) => [o.mesh_id, o]));
    const objects: StageObject[] = [];
    for (const o of done.objects) {
      const old = earlier.get(o.mesh_id);
      const own = now.get(o.mesh_id);
      if (!old) {
        objects.push(o); // made by the computation
        continue;
      }
      if (!own) continue; // the case lost it meanwhile
      let next = o;
      if (own.version_id !== old.version_id && o.version_id === old.version_id) next = { ...next, version_id: own.version_id };
      // How an object looks is chosen per step: a choice made meanwhile wins.
      if (lookOf(old) !== lookOf(own)) next = { ...next, visible: own.visible, opacity: own.opacity, color: own.color, wireframe: own.wireframe, locked: own.locked, material: own.material };
      objects.push(next);
    }
    const computedIds = new Set(done.objects.map((o) => o.mesh_id));
    for (const own of stage.objects) if (!earlier.has(own.mesh_id) && !computedIds.has(own.mesh_id)) objects.push(own); // the case gained it meanwhile
    return { ...stage, objects, operations: done.operations, based_on: done.based_on, adjusted: done.adjusted, updated_at: done.updated_at };
  });
  return { stages, skipped };
}

/** State of the stage's objects before its first operation; the starting point of a replay. */
export function stageStart(stage: PlanStage): StageObject[] {
  const first = new Map<string, string | null>();
  for (const operation of stage.operations) for (const change of operation.changes) if (!first.has(change.mesh_id)) first.set(change.mesh_id, change.before_version_id);
  return stage.objects
    .filter((object) => first.get(object.mesh_id) !== null)
    .map((object) => {
      const version = first.get(object.mesh_id);
      return version ? { ...object, version_id: version, flap: null } : object;
    });
}

/**
 * Follows changes of the case: new anatomy appears in every stage, deleted anatomy disappears,
 * and corrected reconstructions replace the version they were made from. Anatomy the plan already
 * knows is never put back: where a stage lacks it, it was removed there.
 */
export function adoptMeshes(data: PlanData, meshes: Mesh[], previous: Mesh[] = []): PlanData {
  const anatomy = meshes.filter((mesh) => mesh.plan_id === null);
  const known = new Set(meshes.map((mesh) => mesh.id));
  const familiar = referencedIds(data).meshes;
  const missing = anatomy.filter((mesh) => !familiar.has(mesh.id));
  const before = new Map(previous.map((mesh) => [mesh.id, mesh.current_version.id]));
  let changed = false;
  const stages = data.stages.map((stage) => {
    const objects = stage.objects.filter((object) => known.has(object.mesh_id) || object.mesh_id.startsWith('local-')).map((object) => {
      const mesh = meshes.find((m) => m.id === object.mesh_id);
      const replaced = mesh && mesh.current_version.id !== object.version_id && before.get(mesh.id) === object.version_id;
      if (!replaced) return object;
      changed = true;
      return { ...object, version_id: mesh.current_version.id };
    });
    if (!missing.length && objects.length === stage.objects.length && !changed) return stage;
    changed = true;
    return { ...stage, objects: [...objects, ...missing.map((mesh) => stageObject(mesh, anatomy))] };
  });
  if (!changed) return data;
  return { ...data, stages, critical_mesh_ids: [...data.critical_mesh_ids.filter((id) => known.has(id)), ...missing.filter(isCriticalByDefault).map((mesh) => mesh.id)] };
}

/** Every mesh and version a plan refers to. */
export function referencedIds(data: PlanData): { meshes: Set<string>; versions: Set<string> } {
  const meshes = new Set<string>();
  const versions = new Set<string>();
  for (const stage of data.stages) {
    for (const object of stage.objects) {
      meshes.add(object.mesh_id);
      versions.add(object.version_id);
      if (object.flap) versions.add(object.flap.rest_version_id);
    }
    for (const operation of stage.operations) {
      for (const change of operation.changes) {
        meshes.add(change.mesh_id);
        if (change.before_version_id) versions.add(change.before_version_id);
        if (change.after_version_id) versions.add(change.after_version_id);
      }
      // A version chosen by hand before the operation is needed to compute the stage again.
      for (const state of operation.hand ?? []) if (state.version_id) versions.add(state.version_id);
    }
    for (const measurement of stage.measurements) for (const id of measurement.mesh_version_ids) versions.add(id);
  }
  return { meshes, versions };
}
