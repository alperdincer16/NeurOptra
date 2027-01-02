/**
 * Everything that changes geometry goes through here: an operation reads surfaces of the step,
 * computes new ones, and is committed as one undoable change that never touches its inputs.
 * Operations whose parameters fully describe them can be run again on changed anatomy.
 */
import { create } from 'zustand';
import type { FlapPose, HandState, Matrix4Elements, Operation, OperationMetric, PlanStage, StageKind, StageObject } from '@/lib/api/types';
import { toast } from '@/components/ui';
import { ApiError } from '@/lib/api/client';
import { GeometryError } from '@/lib/geometry/contract';
import type { MeshData } from '@/lib/geometry/mesh';
import { CallStopped } from '@/lib/geometry/rpc';
import { foldFlap, type FlapFold } from '@/lib/surgery/flap';
import { IDENTITY } from '@/lib/vec';
import { onCalculating, stopCalculation } from '../calculations';
import { clearLive, live } from '../engine/live';
import { session } from '../session';
import { worldMesh } from './analysis';
import { tissueOf, type Tissue } from './anatomy';
import { findMesh, isReserved, OWNER_ONLY, useCase } from './case';
import { finalId, withFinalIds } from './ids';
import { addMesh, addVersion, caseVersion, changePlan, currentStage, planData, setByHand, usePlan, type NewMesh, type PlanDocument } from './plan';
import { clearAdjusted, createStage, exchangeVersion, handOf, isReshaped, markAdjusted, mergeUpdated, newId, now, placeByHand, STAGE_KINDS, stageIndex, updateObject, updateStage } from './plan-data';
import { whyNotChange, whyNotEverywhere } from './protected';
import { CHANGED, objectIn, sayWhere, stageNow, stepHere, stillShown, type Shown } from './target';
import { heldBy, heldOn, NO_TISSUE, overlapping, type Held } from './tissue';
import { useUi } from './ui';
import { setView, view } from './view';
import { mainScene } from '../views/panes';

export interface MeshChange {
  meshId: string;
  mesh: MeshData;
  flap?: FlapPose | null;
  hidden?: boolean;
  /** Shown solid from now on, so that an opening in it can be seen */
  solid?: boolean;
  /** Structures that were joined with it. One that stays in the step is joined as a copy */
  joins?: readonly string[];
  /** They share space, which the result has only once */
  overlapping?: boolean;
}
export interface MeshCreation extends Omit<NewMesh, 'tissue'> {
  mesh: MeshData;
  /** The structure it was separated from, whose tissue it is. Everything else that is created is no tissue of a tumor */
  partOf?: string;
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
  /** The operations of the plan before this one. Left out where nothing is known about them */
  before?: readonly Operation[];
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
/** Changes by hand that are finished on the screen and still being stored, e.g. a stroke that was sculpted. None of them fails: it says so itself. */
export const storing = new Set<Promise<unknown>>();
export function whileStored(work: Promise<unknown>): void {
  storing.add(work);
  void work.finally(() => storing.delete(work));
}

/** `stop` ends the task. It is there while something is being calculated, because only that can be stopped. */
export const useBusy = create<{ label: string | null; since: number; stop: (() => void) | null }>(() => ({ label: null, since: 0, stop: null }));

/**
 * Runs one task at a time with a visible label; failures become a message. The user can stop it
 * while it calculates, see `stoppable`.
 */
export async function busy<R>(label: string, task: (going: () => void) => Promise<R>): Promise<R | null> {
  if (useBusy.getState().label) {
    toast.info('Please wait', { description: `“${useBusy.getState().label}” is still running.` });
    return null;
  }
  const { signal } = session();
  useBusy.setState({ label, since: performance.now() });
  try {
    // Strokes that a tool still holds back are not part of the task: stopping it does not lose them.
    await pending.current?.finish();
    return await stoppable(label, task);
  } catch (error) {
    if (!signal.aborted) toast.error(`${label} did not work`, error);
    return null;
  } finally {
    useBusy.setState({ label: null });
  }
}

const OFFER_STOP_AFTER_MS = 5000;
const OFFER_STOP_FOR_MS = 15_000;
/**
 * Runs a task that the user waits for. While the geometry engine calculates for it, the user can
 * stop it: the engine is restarted and nothing is changed. When that takes long, a message says so.
 * A task that goes on after an error of the engine asks with `going` whether it still may, before it
 * writes.
 */
export async function stoppable<R>(what: string, task: (going: () => void) => Promise<R>): Promise<R | null> {
  const { geometry } = session();
  let ended = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let calculation = new AbortController();
  const stop = (): void => {
    if (ended) return void toast.info(`${what} has already ended`);
    if (stopCalculation(geometry)) stopped = true;
    else toast.info('This cannot be stopped right now', { description: 'A surface is being loaded or the result is being stored.' });
  };
  const offer = (): void => {
    // The offer goes when there is nothing left to stop.
    toast.info(`${what} is taking a while`, { description: 'You can wait or stop it. Stopping changes nothing.', action: { label: 'Stop', run: stop }, durationMs: OFFER_STOP_FOR_MS, signal: calculation.signal });
    timer = setTimeout(offer, OFFER_STOP_FOR_MS);
  };
  const withdraw = (): void => {
    clearTimeout(timer);
    calculation.abort();
    useBusy.setState({ stop: null });
  };
  const unwatch = onCalculating(geometry, (calculating) => {
    if (!calculating) return withdraw();
    calculation = new AbortController();
    timer = setTimeout(offer, OFFER_STOP_AFTER_MS);
    useBusy.setState({ stop });
  });
  try {
    return await task(() => {
      if (stopped) throw new CallStopped();
    });
  } catch (error) {
    if (!(error instanceof CallStopped)) throw error;
    toast.info(`${what} was stopped`, { description: 'Nothing was changed.' });
    return null;
  } finally {
    ended = true;
    unwatch();
    withdraw();
  }
}

/**
 * `read` collects the structures whose surface the operation asks for. With `going`, an operation
 * that was stopped does not get to the next one, also when it carries on after an error.
 */
export function contextFor(objects: StageObject[], read?: Set<string>, going?: () => void, before?: readonly Operation[]): OperationContext {
  const cache = new Map<string, Promise<MeshData>>();
  const find = (meshId: string) => {
    const object = objects.find((o) => o.mesh_id === meshId);
    if (!object) throw new GeometryError('invalid_input', 'This step no longer contains one of the structures the operation needs.');
    return object;
  };
  return {
    objects,
    mesh(meshId) {
      going?.();
      read?.add(meshId);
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
    before,
  };
}

/** Why nothing can be applied while the steps play */
export const PLAYING = { title: 'The steps are playing', description: 'Pause them first. What is on the screen now is not the step that would be changed.' };

/**
 * Runs an operation on the step that is shown and commits it there, also when another step is
 * chosen meanwhile. Returns null when nothing was changed.
 */
export async function runOperation<P extends object>(operation: OperationType<P>, params: P, busyLabel: string, step = operation.step): Promise<OperationResult | null> {
  if (live.playback) {
    toast.info(PLAYING.title, { description: PLAYING.description });
    return null;
  }
  const here = stepHere();
  return busy(busyLabel, async (going) => {
    const stage = here();
    const wanted = withFinalIds(params);
    const read = new Set<string>();
    const { stages } = planData();
    const result = await operation.run(contextFor(stage.objects, read, going, stages.slice(0, stages.findIndex((s) => s.id === stage.id) + 1).flatMap((s) => s.operations)), wanted);
    going();
    touchedBy(result).forEach((id) => read.add(id));
    await commit(operation.type, { step, ...result, params: { ...(wanted as Record<string, unknown>), ...result.params } }, stage.id, stage.objects.filter((o) => read.has(o.mesh_id)));
    result.notes?.forEach((note) => toast.info(note));
    return result;
  });
}
/** Structures that a result changes or takes out of the step */
const touchedBy = ({ changes, removed }: OperationResult): string[] => [...(changes ?? []).map((change) => change.meshId), ...(removed ?? [])];

/** What a surface is made of that was made from a version where that lies, and not as a step shows it. */
const madeFrom = (meshId: string, versionId: string): Held => heldBy({ mesh_id: meshId, version_id: versionId, transform: IDENTITY });

/** New geometry of a result as it was put into the store: a version for each change, null where the step lacks the structure, and what was created. `id` is that of the operation. */
interface Stored { id: string; versions: (string | null)[]; created: StageObject[] }
/** Stores new geometry for a step. The previous versions stay as they are, and so does the step. */
async function store(stage: PlanStage, result: OperationResult, reuse: string[] = []): Promise<Stored> {
  const latest = new Map<string, Shown>(stage.objects.map((o) => [o.mesh_id, o]));
  const id = newId(); // also of the cut where a structure is divided: what stays of it lies on side 0
  const sidesOf = (meshId: string): number => Number(!!result.changes?.some((change) => change.meshId === meshId)) + (result.created ?? []).filter((creation) => creation.partOf === meshId).length;
  const versions: Stored['versions'] = [];
  for (const { meshId, mesh, joins = [], overlapping: shared } of result.changes ?? []) {
    const from = latest.get(meshId);
    const sides = sidesOf(meshId);
    const held = from && [...(sides > 1 ? heldOn(id, 0, sides, from) : heldBy(from)), ...heldBy(...joins.flatMap((other) => latest.get(other) ?? []))];
    const tissue = held && shared ? overlapping(held) : held;
    const versionId = from ? await addVersion(meshId, mesh, { kind: 'simulated', label: result.label, parent: from.version_id, tissue }) : null;
    if (versionId) latest.set(meshId, { mesh_id: meshId, version_id: versionId, transform: IDENTITY });
    versions.push(versionId);
  }
  const created: StageObject[] = [];
  for (const [i, creation] of (result.created ?? []).entries()) {
    const { mesh, fold, transform, hidden, material, partOf, ...spec } = creation;
    const whole = stage.objects.find((o) => o.mesh_id === partOf);
    const tissue = whole ? heldOn(id, i + 1, sidesOf(whole.mesh_id), whole) : NO_TISSUE;
    const from = stage.objects.find((o) => o.mesh_id === spec.parentMeshId)?.version_id;
    // A step that is computed again keeps the objects it created before, with their colors and names.
    const known = reuse[i] && findMesh(reuse[i]) ? reuse[i] : null;
    let object: StageObject = known
      ? { ...(stage.objects.find((o) => o.mesh_id === known) ?? blankObject(known)), version_id: await addVersion(known, mesh, { kind: 'simulated', label: result.label, parent: null, from, tissue }), flap: null }
      : { ...(await addMesh({ ...spec, from, tissue }, mesh)), visible: !hidden, ...(material ? { material } : {}) };
    object = { ...object, transform: transform ?? IDENTITY };
    if (fold) {
      const rest = object.version_id;
      const folded = await addVersion(object.mesh_id, foldFlap(mesh, fold), { kind: 'simulated', label: result.label, parent: rest, tissue });
      object = { ...object, version_id: folded, flap: { ...fold, rest_version_id: rest } };
    }
    created.push(object);
  }
  return { id, versions, created };
}
/** A step with a stored result in it. Whatever the result does not touch stays as the step has it. */
function withResult(stage: PlanStage, type: string, result: OperationResult, { id: operationId, versions, created }: Stored): PlanStage {
  const changes: PlanStage['operations'][number]['changes'] = [];
  let { objects } = stage;
  for (const [i, change] of (result.changes ?? []).entries()) {
    const object = objects.find((o) => o.mesh_id === change.meshId);
    const versionId = versions[i];
    if (!object || !versionId) continue;
    changes.push({ mesh_id: change.meshId, before_version_id: object.version_id, after_version_id: versionId });
    objects = objects.map((o) =>
      o === object ? { ...o, version_id: versionId, transform: IDENTITY, flap: change.flap === undefined ? (o.flap ?? null) : change.flap, visible: change.hidden ? false : o.visible, opacity: change.solid ? 1 : o.opacity } : o,
    );
  }
  for (const object of created) {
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
    operations: [...stage.operations, { id: operationId, type, label: result.label, at: now(), params: result.params ?? {}, changes, metrics: result.metrics ?? [], ...(hand ? { hand } : {}) }],
  };
}
function blankObject(meshId: string): StageObject {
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
  if (isFirst(stage)) return true;
  return useUi.getState().autoSteps && (stage.before_surgery || (stage.operations.length > 0 && stage.kind !== 'custom')) && stage.kind !== step;
}
const isFirst = (stage: PlanStage): boolean => stageIndex(planData(), stage.id) === 0;
const stepAfter = (stage: PlanStage, name: string, kind: StageKind): PlanStage => ({ ...createStage(name, kind, stage), camera: mainScene()?.camera() ?? view().camera });
/** For what else is simulated in the first step: moving a structure, dividing it or making another one. */
const stepBeforeSurgery = (first: PlanStage, name: string): PlanStage => ({ ...stepAfter(first, name, 'custom'), before_surgery: true });
/** Writes the step back that a change was started in, or puts the one that the change has opened after it. */
function putStep(label: string, next: PlanStage, stageId: string): void {
  changePlan(label, (document) => {
    const { data } = document;
    if (next.id === stageId) return { ...document, data: updateStage(data, stageId, () => next) };
    return { ...document, data: { ...data, stages: data.stages.toSpliced(stageIndex(data, stageId) + 1, 0, next), active_stage_id: data.active_stage_id === stageId ? next.id : data.active_stage_id } };
  });
  if (next.before_surgery && next.id !== stageId && next.id === currentStage().id) toast.info(`New step “${next.name}”`, { description: 'The first step stays as it is. Undo takes the new step back.' });
  else sayWhere(next, stageId);
}
/** Sets a simulated version or a position by hand, as one change: in the step, or in a new one after the first. */
export function placeInStep(label: string, state: HandState, stageId: string = currentStage().id): void {
  const stage = stageNow(stageId);
  if (isFirst(stage)) putStep(label, placeByHand(stepBeforeSurgery(stage, label), [withFinalIds(state)], () => null), stageId);
  else setByHand(label, state, null, { stageId });
}

/** No result reaches a structure that is locked in its step, whatever tool made it, also when the lock came while it was computed. */
function notLocked(stage: PlanStage, meshIds: readonly string[]): void {
  const mesh = meshIds.map(findMesh).find((m) => m && whyNotChange(m, stage));
  if (mesh) throw new Error(`“${mesh.name}” is locked${stage.id === currentStage().id ? '. Unlock it in the list on the left' : ` in the step “${stage.name}”. Unlock it there`} to change it.`);
}

/**
 * Writes a result into the step it was made in, or into a new step after that one, as one change
 * that can be undone. `read`: the structures as the tool read them there; the ones the result
 * changes count as they are now when the tool does not say. The result is refused when the step
 * shows them otherwise by the time it is stored. Whatever else happened in the step meanwhile
 * stays. Returns the step that was written.
 */
export async function commit(type: string, outcome: OperationResult, stageId = currentStage().id, read: readonly Shown[] = []): Promise<PlanStage | null> {
  if (!outcome.changes?.length && !outcome.created?.length && !outcome.removed?.length) return null;
  const before = stageNow(stageId);
  const made = withFinalIds(outcome);
  const touched = touchedBy(made);
  const known = withFinalIds(read);
  const basis: Shown[] = [...known, ...before.objects.filter((o) => touched.includes(o.mesh_id) && !known.some((k) => k.mesh_id === o.mesh_id))];
  if (made.changes?.some(({ meshId }) => !basis.some((o) => o.mesh_id === meshId))) throw new Error(CHANGED);
  stillShown(before, basis);
  notLocked(before, touched);
  const stored = withFinalIds(await store(before, made));

  // From here on nothing waits: the result goes into the step as it is at this moment.
  const stage = stageNow(stageId);
  stillShown(stage, basis);
  const result = withFinalIds(made);
  notLocked(stage, touchedBy(result));
  const { step } = result;
  // What is only left out of the first step changes no shape in it.
  const into = startsStep(stage, step) ? stepAfter(stage, STAGE_KINDS[step].label, step) : isFirst(stage) && (result.changes?.length || result.created?.length) ? stepBeforeSurgery(stage, result.label) : stage;
  const next = withResult(into, type, result, stored);
  if (currentStage().id === stageId) clearLive();
  putStep(result.label, next, stageId);
  // What a structure was divided into stays in view when that was shown alone.
  const { isolated } = view();
  const parts = stored.created.filter((_, i) => isolated?.includes(result.created?.[i]?.partOf ?? ''));
  if (isolated && parts.length) setView({ isolated: [...isolated, ...parts.map((part) => part.mesh_id)] });
  return next;
}

/** Why a flap cannot be turned that an operation has changed since: the fold starts from the flap as it was cut. */
export const CHANGED_FLAP = 'This flap was changed after it was turned back. Turned again, it would lose that change. Undo the change, turn the flap, and then change it.';
/**
 * Folds a flap further open or closed. The flat shape it was cut with is never changed. The fold
 * belongs to the step it was made in, also when another step is shown by the time it is computed.
 */
export async function refold(meshId: string, change: Partial<FlapFold>, stageId: string = currentStage().id): Promise<void> {
  const stage = planData().stages.find((s) => s.id === stageId);
  const object = stage && objectIn(stage, meshId);
  if (!object?.flap) return;
  notLocked(stage!, [object.mesh_id]);
  if (isReshaped(planData().stages, object.version_id)) throw new Error(CHANGED_FLAP);
  const { rest_version_id, ...before } = object.flap;
  const fold = { ...before, ...change };
  const rest = await session().meshes.load({ id: rest_version_id, triangle_count: 0 }, 0);
  const versionId = await addVersion(meshId, foldFlap(rest, fold), { kind: 'simulated', label: `Reflected ${Math.round(fold.angle_deg)}°`, parent: rest_version_id, tissue: madeFrom(meshId, rest_version_id) });
  // The cut, or the fold before this one, may have been undone meanwhile. A flap that was only moved is folded where it is.
  const shown = objectIn(stageNow(stageId), meshId);
  if (shown?.version_id !== finalId(object.version_id) || shown.flap?.rest_version_id !== finalId(rest_version_id)) throw new Error(CHANGED);
  notLocked(stageNow(stageId), [shown.mesh_id]);
  if (currentStage().id === stageId) clearLive();
  const id = finalId(meshId);
  changePlan(`Reflect ${findMesh(id)?.name ?? 'flap'}`, (document) => ({
    ...document,
    data: updateStage(document.data, stageId, (s) => markAdjusted({ ...updateObject(s, id, { version_id: versionId, flap: { ...fold, rest_version_id } }), updated_at: now() }, id, 'folded')),
  }), { merge: `fold:${id}` });
}

/**
 * Sets by hand again what had been set by hand before: versions and positions, and the folds of
 * flaps. The hinge of a flap comes from the cut as it is now; angle and bend are the ones chosen.
 */
async function applyHand(stage: PlanStage, hand: HandState[] | undefined, made: StageObject[], earlier: PlanStage[]): Promise<PlanStage> {
  if (!hand) return stage;
  let next = placeByHand(stage, hand, (meshId) => baseVersion(meshId));
  for (const { mesh_id: meshId, fold } of hand) {
    const object = next.objects.find((o) => o.mesh_id === meshId);
    if (!fold || !object?.flap) continue;
    if (object.flap.angle_deg !== fold.angle_deg || object.flap.bend_radius_mm !== fold.bend_radius_mm) {
      const { rest_version_id, ...cut } = object.flap;
      if (isReshaped([...earlier, next], object.version_id)) throw new Error(`Step ${earlier.length + 1}, “${stage.name}”: ${findMesh(meshId)?.name ?? 'The flap'} was changed in a step before, after it was turned back. Turned further here, it would lose that change. No step was updated. Undo that change, or delete this step and leave the flap as it is turned, then update.`);
      const pose = { ...cut, ...fold };
      // When the cut itself was not computed again, the flap folded like this exists already.
      const same = made.find((o) => o.mesh_id === meshId && o.flap?.rest_version_id === rest_version_id && o.flap.angle_deg === fold.angle_deg && o.flap.bend_radius_mm === fold.bend_radius_mm);
      const versionId = same?.version_id
        ?? (await addVersion(meshId, foldFlap(await session().meshes.load({ id: rest_version_id, triangle_count: 0 }, 0), pose), { kind: 'simulated', label: `Reflected ${Math.round(fold.angle_deg)}°`, parent: rest_version_id, tissue: madeFrom(meshId, rest_version_id) }));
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
 * original stays available as version 1; steps built on the old shape are flagged. Refused when
 * one of these steps has the structure locked, when only the owner of the case may change it, and when
 * the reconstruction is another one by the time the new one is stored. `check` is asked then as
 * well and throws when what the correction was made from is gone. Returns the new version.
 */
export async function commitCorrection(meshId: string, mesh: MeshData, label: string, check?: () => void): Promise<string | null> {
  const before = baseVersion(meshId);
  if (!before) return null;
  // Only the steps that show the reconstruction have a say, not one with a shape of its own that is on the screen by the time it is stored.
  const allowed = (): void => {
    const structure = findMesh(finalId(meshId));
    const why = structure && (whyNotEverywhere(structure, before) ?? (isReserved(structure) ? OWNER_ONLY : null));
    if (why) throw new Error(why);
  };
  allowed();
  const versionId = await addVersion(meshId, mesh, { kind: 'edited', label, parent: before, tissue: madeFrom(meshId, before) });
  check?.();
  allowed();
  if (baseVersion(meshId) !== finalId(before)) throw new Error(CHANGED);
  replaceReconstruction(meshId, versionId, label);
  return versionId;
}
/**
 * Makes another version of a structure its reconstruction, in every step that shows `shown` of it:
 * the current reconstruction, or the older one that a plan started from. Steps whose operations
 * worked on that one are flagged.
 */
export function replaceReconstruction(meshId: string, versionId: string, label: string, shown = baseVersion(meshId)): void {
  if (!shown || shown === versionId) return;
  clearLive();
  changePlan(label, (document) => ({
    // What counts as the reconstruction already is no correction that the case has to be told.
    corrected: versionId === baseVersion(meshId, document) ? document.corrected : { ...document.corrected, [meshId]: versionId },
    data: exchangeVersion(document.data, meshId, shown, versionId),
  }));
}

/**
 * Runs the operations of the following steps again on the changed anatomy. Steps with
 * operations that cannot be repeated keep their geometry and stay flagged. What was set by hand
 * in a step (a position, the fold of a flap, another version) is set again in the same order:
 * before the operations that followed it, and at the end.
 */
export async function updateFollowing(fromStageId: string): Promise<{ updated: string[]; kept: string[]; changed: string[] } | null> {
  return busy('Updating the following steps', async (going) => {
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
        next = await applyHand(next, operation.hand, stage.objects, stages.slice(0, i));
        const result = await operationType(operation.type)!.run(contextFor(next.objects, undefined, going, [...stages.slice(0, i), next].flatMap((s) => s.operations)), operation.params).catch((error: unknown) => {
          // What the operation itself refuses ends the update. It is said where that was, and what can be done.
          if (!(error instanceof Error) || error instanceof CallStopped || error instanceof ApiError) throw error;
          const refused = error instanceof GeometryError && error.code !== 'internal';
          throw new Error(`“${operation.label}” in step ${i + 1}, “${stage.name}”: ${error.message} No step was updated.${refused ? ' Move this step, or delete it and make it again, then update.' : ''}`, { cause: error });
        });
        going();
        const reuse = operation.changes.filter((c) => c.before_version_id === null).map((c) => c.mesh_id);
        next = withResult(next, operation.type, { ...result, params: { ...operation.params, ...result.params } }, await store(next, result, reuse));
        next = {
          ...next,
          objects: next.objects.map((o) => {
            const own = reuse.includes(o.mesh_id) ? look.get(o.mesh_id) : undefined;
            return own ? { ...o, visible: own.visible, opacity: own.opacity, color: own.color, wireframe: own.wireframe, material: own.material } : o;
          }),
        };
      }
      stages = stages.with(i, await applyHand(next, handOf(stage), stage.objects, stages.slice(0, i)));
      updated.push(stage.name);
    }
    // The plan may have changed while this was computing: only what was computed is written. Its new
    // structures may have their final ids by now, which the steps this started from do not know.
    let changed: string[] = [];
    if (updated.length) {
      const before = withFinalIds(start);
      const computed = stages.map((stage, i) => (stage === start[i] ? before[i] : withFinalIds(stage)));
      changePlan('Update following steps', (document) => {
        const merged = mergeUpdated(document.data.stages, before, computed);
        changed = merged.skipped;
        return { ...document, data: { ...document.data, stages: merged.stages } };
      });
    }
    return { updated: updated.filter((name) => !changed.includes(name)), kept, changed };
  });
}

export const meshOptions = (test?: (structure: string) => boolean): { id: string; name: string; structure: string }[] =>
  currentStage().objects.flatMap((o) => {
    const mesh = useCase.getState().meshes.find((m) => m.id === o.mesh_id);
    return mesh && (!test || test(mesh.structure)) ? [{ id: mesh.id, name: mesh.name, structure: mesh.structure }] : [];
  });
