/**
 * Everything that changes geometry goes through here: an operation reads surfaces of the step,
 * computes new ones, and is committed as one undoable change that never touches its inputs.
 * Operations whose parameters fully describe them can be run again on changed anatomy.
 */
import { create } from 'zustand';
import type { FlapPose, HandState, Matrix4Elements, OperationMetric, PlanStage, StageKind, StageObject } from '@/lib/api/types';
import { toast } from '@/components/ui';
import { GeometryError } from '@/lib/geometry/contract';
import type { MeshData } from '@/lib/geometry/mesh';
import { foldFlap, type FlapFold } from '@/lib/surgery/flap';
import { IDENTITY } from '@/lib/vec';
import { clearLive } from '../engine/live';
import { session } from '../session';
import { worldMesh } from './analysis';
import { tissueOf, type Tissue } from './anatomy';
import { findMesh, useCase } from './case';
import { withFinalIds } from './ids';
import { addMesh, addVersion, caseVersion, changePlan, currentStage, planData, usePlan, type NewMesh, type PlanDocument } from './plan';
import { clearAdjusted, createStage, handOf, markAdjusted, mergeUpdated, newId, now, placeByHand, STAGE_KINDS, stageIndex, updateObject, updateStage } from './plan-data';
import { useUi } from './ui';
import { view } from './view';
import { mainScene } from '../views/panes';

export interface MeshChange {
  meshId: string;
  mesh: MeshData;
  flap?: FlapPose | null;
  hidden?: boolean;
  /** Shown solid from now on, so that an opening in it can be seen */
  solid?: boolean;
}
export interface MeshCreation extends NewMesh {
  mesh: MeshData;
  /** The piece is stored flat and folded; the angle can be changed later */
  fold?: FlapFold | null;
  /** Where it is put, e.g. a bone flap lifted off */
  transform?: Matrix4Elements;
  hidden?: boolean;
  material?: StageObject['material'];
}
export interface OperationResult {
  label: string;
  params?: Record<string, unknown>;
  changes?: MeshChange[];
  created?: MeshCreation[];
  /** Objects that no longer exist after this step */
  removed?: string[];
  metrics?: OperationMetric[];
  /** Layers that an opening lays bare. They are shown solid from now on, unless the user chose an opacity */
  uncovers?: Tissue[];
  /** Notes for the user, e.g. small loose fragments that were removed */
  notes?: string[];
  /** Step of a surgery it belongs to; without one it changes the step it is made in */
  step?: StageKind;
}

/** What an operation can read: the step as it is at that moment. */
export interface OperationContext {
  objects: StageObject[];
  /** Exact surface in the world, transforms applied */
  mesh(meshId: string): Promise<MeshData>;
  name(meshId: string): string;
  structure(meshId: string): string;
}
export interface OperationType<P = Record<string, unknown>> {
  type: string;
  /** False when the result depends on hand movements that parameters do not capture */
  replayable: boolean;
  step?: StageKind;
  run(context: OperationContext, params: P): Promise<OperationResult>;
}
const registry = new Map<string, OperationType>();
export function defineOperation<P extends object>(operation: OperationType<P>): OperationType<P> {
  registry.set(operation.type, operation as unknown as OperationType);
  return operation;
}
export const operationType = (type: string): OperationType | undefined => registry.get(type);

/**
 * Work that a tool still holds back, e.g. the strokes of a drill. It is written before anything
 * else reads the geometry, or dropped by undo.
 */
export const pending: { current: { finish(): Promise<void>; drop(): void } | null } = { current: null };

export const useBusy = create<{ label: string | null; since: number }>(() => ({ label: null, since: 0 }));

/** Runs one task at a time with a visible label; failures become a message. */
export async function busy<R>(label: string, task: () => Promise<R>): Promise<R | null> {
  if (useBusy.getState().label) {
    toast.info('Please wait', { description: `“${useBusy.getState().label}” is still running.` });
    return null;
  }
  useBusy.setState({ label, since: performance.now() });
  try {
    await pending.current?.finish();
    return await task();
  } catch (error) {
    if (!session().signal.aborted) toast.error(`${label} did not work`, error);
    return null;
  } finally {
    useBusy.setState({ label: null });
  }
}

export function contextFor(objects: StageObject[]): OperationContext {
  const cache = new Map<string, Promise<MeshData>>();
  const find = (meshId: string) => {
    const object = objects.find((o) => o.mesh_id === meshId);
    if (!object) throw new GeometryError('invalid_input', 'This step no longer contains one of the structures the operation needs.');
    return object;
  };
  return {
    objects,
    mesh(meshId) {
      let mesh = cache.get(meshId);
      if (!mesh) {
        const object = find(meshId);
        const version = findMesh(meshId)?.current_version;
        const ready = session().meshes.exact(object.version_id) || object.version_id.startsWith('local-')
          ? Promise.resolve()
          : session().meshes.load({ id: object.version_id, triangle_count: version?.triangle_count ?? 0 }, 0).then(() => undefined);
        mesh = ready.then(() => worldMesh(object));
        cache.set(meshId, mesh);
      }
      return mesh;
    },
    name: (meshId) => findMesh(meshId)?.name ?? 'Structure',
    structure: (meshId) => findMesh(meshId)?.structure ?? 'custom',
  };
}

/** Runs an operation on the active step and commits it. Returns false when nothing changed. */
export async function runOperation<P extends object>(operation: OperationType<P>, params: P, busyLabel: string, step = operation.step): Promise<OperationResult | null> {
  const stage = currentStage();
  return busy(busyLabel, async () => {
    const result = await operation.run(contextFor(stage.objects), params);
    if (currentStage().id !== stage.id) throw new Error('The step was changed while the operation was running. Try again.');
    await commit(operation.type, { step, ...result, params: { ...(params as Record<string, unknown>), ...result.params } });
    result.notes?.forEach((note) => toast.info(note));
    return result;
  });
}

/** Writes new geometry into a step. The previous versions stay as they are. */
export async function applyResult(stage: PlanStage, type: string, result: OperationResult, reuse: string[] = []): Promise<PlanStage> {
  const changes: PlanStage['operations'][number]['changes'] = [];
  let { objects } = stage;
  for (const change of result.changes ?? []) {
    const object = objects.find((o) => o.mesh_id === change.meshId);
    if (!object) continue;
    const versionId = await addVersion(change.meshId, change.mesh, { kind: 'simulated', label: result.label, parent: object.version_id });
    changes.push({ mesh_id: change.meshId, before_version_id: object.version_id, after_version_id: versionId });
    objects = objects.map((o) =>
      o === object ? { ...o, version_id: versionId, transform: IDENTITY, flap: change.flap === undefined ? (o.flap ?? null) : change.flap, visible: change.hidden ? false : o.visible, opacity: change.solid ? 1 : o.opacity } : o,
    );
  }
  for (const [i, creation] of (result.created ?? []).entries()) {
    const { mesh, fold, transform, hidden, material, ...spec } = creation;
    // A step that is computed again keeps the objects it created before, with their colors and names.
    const known = reuse[i] && findMesh(reuse[i]) ? reuse[i] : null;
    let object: StageObject = known
      ? { ...(objects.find((o) => o.mesh_id === known) ?? (await blankObject(known))), version_id: await addVersion(known, mesh, { kind: 'simulated', label: result.label, parent: null }), flap: null }
      : { ...(await addMesh(spec, mesh)), visible: !hidden, ...(material ? { material } : {}) };
    object = { ...object, transform: transform ?? IDENTITY };
    if (fold) {
      const rest = object.version_id;
      const folded = await addVersion(object.mesh_id, foldFlap(mesh, fold), { kind: 'simulated', label: result.label, parent: rest });
      object = { ...object, version_id: folded, flap: { ...fold, rest_version_id: rest } };
    }
    changes.push({ mesh_id: object.mesh_id, before_version_id: null, after_version_id: object.version_id });
    objects = [...objects.filter((o) => o.mesh_id !== object.mesh_id), object];
  }
  objects = objects.map((o) => {
    const mesh = findMesh(o.mesh_id);
    return mesh && o.opacity === mesh.opacity && result.uncovers?.includes(tissueOf(mesh.structure)) ? { ...o, opacity: 1 } : o;
  });
  for (const id of result.removed ?? []) {
    const object = objects.find((o) => o.mesh_id === id);
    if (!object) continue;
    changes.push({ mesh_id: id, before_version_id: object.version_id, after_version_id: null });
    objects = objects.filter((o) => o !== object);
  }
  // The operation worked on the anatomy as it was set by hand. Repeating it needs that again.
  const hand = handOf(stage);
  return {
    // What was set by hand no longer holds for the objects this operation made.
    ...clearAdjusted(stage, changes.map((change) => change.mesh_id)),
    objects,
    updated_at: now(),
    operations: [...stage.operations, { id: newId(), type, label: result.label, at: now(), params: result.params ?? {}, changes, metrics: result.metrics ?? [], ...(hand ? { hand } : {}) }],
  };
}
async function blankObject(meshId: string): Promise<StageObject> {
  const mesh = findMesh(meshId);
  return {
    mesh_id: meshId, version_id: '', visible: true, opacity: mesh?.opacity ?? 1, color: mesh?.color ?? '#cccccc', wireframe: false, locked: false, transform: IDENTITY, flap: null,
  };
}

/**
 * The first step keeps the anatomy as reconstructed, so surgery starts in a step of its own; and
 * each kind of work gets one, unless the user prefers to arrange the steps by hand.
 */
function startsStep(stage: PlanStage, step: StageKind | undefined): step is StageKind {
  if (!step) return false;
  if (stageIndex(planData(), stage.id) === 0) return true;
  return useUi.getState().autoSteps && stage.operations.length > 0 && stage.kind !== step && stage.kind !== 'custom';
}

/** `stageId`: the step the result belongs to, when work was finished after another one was chosen. */
export async function commit(type: string, outcome: OperationResult, stageId = currentStage().id): Promise<void> {
  const result = withFinalIds(outcome);
  if (!result.changes?.length && !result.created?.length && !result.removed?.length) return;
  const before = planData().stages.find((s) => s.id === stageId);
  if (!before) throw new Error('The step this belongs to has been deleted.');
  const { step } = result;
  if (startsStep(before, step)) {
    const stage = await applyResult({ ...createStage(STAGE_KINDS[step].label, step, before), camera: mainScene()?.camera() ?? view().camera }, type, result);
    if (currentStage().id === stageId) clearLive();
    changePlan(result.label, (document) => {
      const { data } = document;
      return { ...document, data: { ...data, stages: data.stages.toSpliced(stageIndex(data, stageId) + 1, 0, stage), active_stage_id: data.active_stage_id === stageId ? stage.id : data.active_stage_id } };
    });
    return;
  }
  const stage = await applyResult(before, type, result);
  if (currentStage().id === stageId) clearLive();
  // What was set by hand no longer holds for the objects this operation made, in the step as it is now.
  const made = stage.operations.at(-1)!.changes.map((change) => change.mesh_id);
  changePlan(result.label, (document) => ({
    ...document,
    data: updateStage(document.data, stage.id, (now_) => ({ ...clearAdjusted(now_, made), objects: stage.objects, operations: stage.operations, updated_at: stage.updated_at })),
  }));
}

/**
 * Folds a flap further open or closed. The flat shape it was cut with is never changed. The fold
 * belongs to the step it was made in, also when another step is shown by the time it is computed.
 */
export async function refold(meshId: string, change: Partial<FlapFold>, stageId: string = currentStage().id): Promise<void> {
  const stage = planData().stages.find((s) => s.id === stageId);
  const object = stage?.objects.find((o) => o.mesh_id === meshId);
  if (!stage || !object?.flap) return;
  const { rest_version_id, ...before } = object.flap;
  const fold = { ...before, ...change };
  const rest = await session().meshes.load({ id: rest_version_id, triangle_count: 0 }, 0);
  const versionId = await addVersion(meshId, foldFlap(rest, fold), { kind: 'simulated', label: `Reflected ${Math.round(fold.angle_deg)}°`, parent: rest_version_id });
  if (currentStage().id === stage.id) clearLive();
  changePlan(`Reflect ${findMesh(meshId)?.name ?? 'flap'}`, (document) => ({
    ...document,
    data: updateStage(document.data, stage.id, (s) => markAdjusted({ ...s, updated_at: now(), objects: s.objects.map((o) => (o.mesh_id === meshId ? { ...o, version_id: versionId, flap: { ...fold, rest_version_id } } : o)) }, meshId, 'folded')),
  }), { merge: `fold:${meshId}` });
}

/**
 * Sets by hand again what had been set by hand before: versions and positions, and the folds of
 * flaps. The hinge of a flap comes from the cut as it is now; angle and bend are the ones chosen.
 */
async function applyHand(stage: PlanStage, hand: HandState[] | undefined, made: StageObject[]): Promise<PlanStage> {
  if (!hand) return stage;
  let next = placeByHand(stage, hand, (meshId) => baseVersion(meshId));
  for (const { mesh_id: meshId, fold } of hand) {
    const object = next.objects.find((o) => o.mesh_id === meshId);
    if (!fold || !object?.flap) continue;
    if (object.flap.angle_deg !== fold.angle_deg || object.flap.bend_radius_mm !== fold.bend_radius_mm) {
      const { rest_version_id, ...cut } = object.flap;
      const pose = { ...cut, ...fold };
      // When the cut itself was not computed again, the flap folded like this exists already.
      const same = made.find((o) => o.mesh_id === meshId && o.flap?.rest_version_id === rest_version_id && o.flap.angle_deg === fold.angle_deg && o.flap.bend_radius_mm === fold.bend_radius_mm);
      const versionId = same?.version_id
        ?? (await addVersion(meshId, foldFlap(await session().meshes.load({ id: rest_version_id, triangle_count: 0 }, 0), pose), { kind: 'simulated', label: `Reflected ${Math.round(fold.angle_deg)}°`, parent: rest_version_id }));
      next = updateObject(next, meshId, { version_id: versionId, flap: { ...pose, rest_version_id } });
    }
    next = markAdjusted(next, meshId, 'folded');
  }
  return next;
}

/** Version of a mesh that counts as its reconstruction: the stored one, or a correction not saved yet. */
export function baseVersion(meshId: string, document: PlanDocument = usePlan.getState().document): string | null {
  const mesh = findMesh(meshId);
  return document.corrected[meshId] ?? (mesh ? caseVersion(mesh, document) : null);
}
/** Corrections are possible while no surgical step has changed the structure in this stage. */
export function canCorrect(object: StageObject): boolean {
  const mesh = findMesh(object.mesh_id);
  return !!mesh && mesh.origin !== 'simulation' && object.version_id === baseVersion(object.mesh_id) && object.transform.every((v, i) => Math.abs(v - IDENTITY[i]) < 1e-9);
}

/**
 * Replaces a reconstruction by a corrected one, in every step that shows it unchanged. The
 * original stays available as version 1; steps built on the old shape are flagged.
 */
export async function commitCorrection(meshId: string, mesh: MeshData, label: string): Promise<void> {
  const before = baseVersion(meshId);
  if (!before) return;
  replaceReconstruction(meshId, await addVersion(meshId, mesh, { kind: 'edited', label, parent: before }), label);
}
/** Makes another version of a structure its reconstruction, wherever the current one is shown unchanged. */
export function replaceReconstruction(meshId: string, versionId: string, label: string): void {
  const before = baseVersion(meshId);
  if (!before || before === versionId) return;
  clearLive();
  changePlan(label, (document) => {
    const at = now();
    const touched = new Set<string>();
    const stages = document.data.stages.map((stage) => {
      if (!stage.objects.some((o) => o.mesh_id === meshId && o.version_id === before)) return stage;
      touched.add(stage.id);
      const base = stage.based_on && touched.has(stage.based_on.stage_id) ? { ...stage.based_on, updated_at: at } : stage.based_on;
      return { ...stage, based_on: base, updated_at: at, objects: stage.objects.map((o) => (o.mesh_id === meshId && o.version_id === before ? { ...o, version_id: versionId } : o)) };
    });
    return { corrected: { ...document.corrected, [meshId]: versionId }, data: { ...document.data, stages } };
  });
}

/**
 * Runs the operations of the following steps again on the changed anatomy. Steps with
 * operations that cannot be repeated keep their geometry and stay flagged. What was set by hand
 * in a step (a position, the fold of a flap, another version) is set again in the same order:
 * before the operations that followed it, and at the end.
 */
export async function updateFollowing(fromStageId: string): Promise<{ updated: string[]; kept: string[]; changed: string[] } | null> {
  return busy('Updating the following steps', async () => {
    const start = planData().stages;
    let stages = start;
    const updated: string[] = [];
    const kept: string[] = [];
    for (let i = stageIndex(planData(), fromStageId) + 1; i < stages.length; i++) {
      const base = stages[i - 1];
      const stage = stages[i];
      const manual = stage.operations.find((o) => !operationType(o.type)?.replayable);
      if (manual) {
        kept.push(stage.name);
        continue;
      }
      // Appearance chosen in this step wins over the previous step's.
      const look = new Map(stage.objects.map((o) => [o.mesh_id, o]));
      let next: PlanStage = {
        ...stage,
        adjusted: undefined,
        operations: [],
        based_on: { stage_id: base.id, updated_at: base.updated_at },
        objects: base.objects.map((o) => {
          const own = look.get(o.mesh_id);
          return own ? { ...o, visible: own.visible, opacity: own.opacity, color: own.color, wireframe: own.wireframe, locked: own.locked, material: own.material } : o;
        }),
      };
      for (const operation of stage.operations) {
        next = await applyHand(next, operation.hand, stage.objects);
        const result = await operationType(operation.type)!.run(contextFor(next.objects), operation.params);
        const reuse = operation.changes.filter((c) => c.before_version_id === null).map((c) => c.mesh_id);
        next = await applyResult(next, operation.type, { ...result, params: { ...operation.params, ...result.params } }, reuse);
        next = {
          ...next,
          objects: next.objects.map((o) => {
            const own = reuse.includes(o.mesh_id) ? look.get(o.mesh_id) : undefined;
            return own ? { ...o, visible: own.visible, opacity: own.opacity, color: own.color, wireframe: own.wireframe, material: own.material } : o;
          }),
        };
      }
      stages = stages.with(i, await applyHand(next, handOf(stage), stage.objects));
      updated.push(stage.name);
    }
    // The plan may have changed while this was computing: only what was computed is written.
    let changed: string[] = [];
    if (updated.length) {
      changePlan('Update following steps', (document) => {
        const merged = mergeUpdated(document.data.stages, start, stages);
        changed = merged.skipped;
        return { ...document, data: { ...document.data, stages: merged.stages } };
      });
    }
    return { updated: updated.filter((name) => !changed.includes(name)), kept, changed };
  });
}

export const visibleObjects = (): StageObject[] => currentStage().objects.filter((o) => o.visible);
export const meshOptions = (test?: (structure: string) => boolean): { id: string; name: string; structure: string }[] =>
  currentStage().objects.flatMap((o) => {
    const mesh = useCase.getState().meshes.find((m) => m.id === o.mesh_id);
    return mesh && (!test || test(mesh.structure)) ? [{ id: mesh.id, name: mesh.name, structure: mesh.structure }] : [];
  });
