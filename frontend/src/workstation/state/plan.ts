/** The open plan: its document, undo history and saving state. Saving itself is in sync.ts. */
import { create } from 'zustand';
import type { HandState, Mesh, MeshVersion, Plan, PlanData, PlanStage, StageObject } from '@/lib/api/types';
import { renameLive } from '../engine/live';
import { session } from '../session';
import { stageObject } from './anatomy';
import { findMesh, storedPlan, useCase } from './case';
import { finalId, noteFinalIds, remapIds, withFinalIds } from './ids';
import type { Held } from './tissue';
import { setView, view } from './view';
import { activeStage, initialPlanData, newId, now, placeByHand, referencedIds, updateObject, updateStage } from './plan-data';

export interface PlanMeta {
  /** Null until the plan is stored for the first time */
  id: string | null;
  name: string;
  description: string | null;
  approach: string | null;
  revision: number;
  preferred: boolean;
}
export interface PlanDocument {
  data: PlanData;
  /** Corrected reconstructions by mesh; they replace the mesh's current version when saved */
  corrected: Record<string, string>;
}
export interface HistoryEntry { id: string; label: string; at: string; before: PlanDocument }
/** `paused`: the plan is being deleted here, and what is not stored of it waits until that has ended. */
export type SaveStatus = 'saved' | 'dirty' | 'saving' | 'failed' | 'paused' | 'conflict';
/**
 * What the user has to decide before anything is saved again: somebody else changed the plan,
 * deleted it, or changed a structure that was corrected here as well.
 */
export type Conflict = { kind: 'changed' } | { kind: 'deleted' } | { kind: 'correction'; meshId: string };

interface PlanState {
  meta: PlanMeta;
  document: PlanDocument;
  past: HistoryEntry[];
  future: HistoryEntry[];
  status: SaveStatus;
  savedAt: string | null;
  saveError: string | null;
  /** Saving failed and is tried again by itself. What the server refused is not. */
  retrying: boolean;
  /** With the status 'conflict'. Without one, somebody else changed the plan. */
  conflict: Conflict | null;
}

const EMPTY: PlanState = {
  meta: { id: null, name: 'Plan 1', description: null, approach: null, revision: 0, preferred: false },
  document: { data: initialPlanData([]), corrected: {} },
  past: [], future: [], status: 'saved', savedAt: null, saveError: null, retrying: false, conflict: null,
};
const HISTORY_LIMIT = 200;

export const usePlan = create<PlanState>(() => EMPTY);
export const resetPlan = (): void => usePlan.setState(EMPTY, true);
storedPlan.id = () => usePlan.getState().meta.id;

/** A name or an approach as the server stores it: single spaces, and none at the ends. What is open here is compared with what the server has. */
export const inOneLine = (text: string): string => text.trim().split(/\s+/).join(' ');
const LONGEST_NAME = 200;
/** A name that no plan of the case has yet. A long one is cut, so that the server takes it with the addition. */
export function freeName(base: string, addition = ''): string {
  const taken = new Set([...useCase.getState().plans.map((plan) => plan.name), usePlan.getState().meta.name]);
  for (let i = 1; ; i++) {
    const end = i === 1 ? addition : `${addition} ${i}`;
    const name = inOneLine(`${base.slice(0, LONGEST_NAME - end.length)}${end}`);
    if (!taken.has(name)) return name;
  }
}

/** What is being drawn instead of the plan on the screen, and the masks that are not on its slices */
let drawn: { data: PlanData; withoutMasks: ReadonlySet<string> } | null = null;
/** Draws pictures of another state of the open plan: everything that asks for the plan meanwhile gets that one. Only for what does not wait, so that nobody else asks. */
export function drawnFrom<R>(data: PlanData, withoutMasks: ReadonlySet<string>, draw: () => R): R {
  drawn = { data, withoutMasks };
  try {
    return draw();
  } finally {
    drawn = null;
  }
}
export const planData = (): PlanData => drawn?.data ?? usePlan.getState().document.data;
/** Whether a mask belongs on the slices of what is being drawn. Which ones are hidden is a matter of the view. */
export const isDrawnWith = (maskId: string): boolean => !drawn?.withoutMasks.has(maskId);
export const currentStage = (): PlanStage => activeStage(planData());
export const stageObjectOf = (meshId: string): StageObject | undefined => currentStage().objects.find((object) => object.mesh_id === finalId(meshId));
/** For React: the active stage without re-rendering on unrelated plan changes. */
export const useStage = (): PlanStage => usePlan((s) => activeStage(s.document.data));

export function openPlan(plan: Plan | null, meshes: Mesh[], suggestedName = 'Plan 1'): void {
  usePlan.setState({
    ...EMPTY,
    meta: plan
      ? { id: plan.id, name: plan.name, description: plan.description, approach: plan.approach, revision: plan.revision, preferred: plan.is_preferred }
      : { ...EMPTY.meta, name: suggestedName },
    document: { data: plan?.data?.stages.length ? plan.data : initialPlanData(meshes), corrected: {} },
    savedAt: plan?.updated_at ?? null,
  }, true);
}

interface ChangeOptions {
  /** Successive changes with the same key within a moment become one undo step (sliders, dragging) */
  merge?: string;
  /** False for bookkeeping that undo should not visit */
  undoable?: boolean;
}
let lastMerge = { key: '', at: 0 };

export function changePlan(label: string, change: (document: PlanDocument) => PlanDocument, options: ChangeOptions = {}): void {
  usePlan.setState((state) => {
    // What is written may have been computed while the plan was being stored.
    const document = withFinalIds(change(state.document));
    if (document === state.document) return state;
    const at = performance.now();
    const merged = options.merge !== undefined && options.merge === lastMerge.key && at - lastMerge.at < 1500 && state.past.length > 0;
    lastMerge = { key: options.merge ?? '', at };
    if (options.undoable === false || merged) return { document, status: next(state.status) };
    const entry: HistoryEntry = { id: newId(), label, at: now(), before: state.document };
    return { document, past: [...state.past, entry].slice(-HISTORY_LIMIT), future: [], status: next(state.status) };
  });
}
const next = (status: SaveStatus): SaveStatus => (status === 'conflict' ? 'conflict' : 'dirty');

export const changeData = (label: string, change: (data: PlanData) => PlanData, options?: ChangeOptions): void =>
  changePlan(label, (document) => {
    const data = change(document.data);
    return data === document.data ? document : { ...document, data };
  }, options);
export const changeStage = (label: string, change: (stage: PlanStage) => PlanStage, options?: ChangeOptions & { stageId?: string }): void =>
  changeData(label, (data) => updateStage(data, options?.stageId ?? activeStage(data).id, change), options);
export const changeObject = (label: string, meshId: string, change: Partial<StageObject>, options?: ChangeOptions): void =>
  changeStage(label, (stage) => updateObject(stage, meshId, change), options);
/**
 * Sets the version or the position of an object by hand. The step remembers it, so that updating
 * the step keeps it, and the steps after it count as out of date.
 */
export const setByHand = (label: string, state: HandState, reconstruction: string | null = null, options?: ChangeOptions & { stageId?: string }): void =>
  changeStage(label, (stage) => ({ ...placeByHand(stage, [withFinalIds(state)], () => reconstruction), updated_at: now() }), options);

/** Keeps the stage the user is looking at, also when it did not exist yet or no longer does. */
function keepStage(target: PlanDocument, from: PlanDocument): PlanDocument {
  const id = from.data.active_stage_id;
  return target.data.stages.some((stage) => stage.id === id) ? { ...target, data: { ...target.data, active_stage_id: id } } : target;
}
export function undo(): string | null {
  const { past, future, document, status } = usePlan.getState();
  const entry = past.at(-1);
  if (!entry) return null;
  lastMerge = { key: '', at: 0 };
  usePlan.setState({ document: keepStage(entry.before, document), past: past.slice(0, -1), future: [{ ...entry, before: document }, ...future], status: next(status) });
  return entry.label;
}
export function redo(): string | null {
  const { past, future, document, status } = usePlan.getState();
  const entry = future[0];
  if (!entry) return null;
  // A step that the change opens is shown again, as when the change was made.
  const { stages, active_stage_id: shown } = entry.before.data;
  const opens = stages.some(({ id }) => id === shown && !document.data.stages.some((stage) => stage.id === id));
  usePlan.setState({ document: opens ? entry.before : keepStage(entry.before, document), past: [...past, { ...entry, before: document }], future: future.slice(1), status: next(status) });
  return entry.label;
}

// ------------------------------------------------------------ new geometry

export interface VersionInfo {
  mesh_id: string;
  kind: 'edited' | 'simulated';
  label: string;
  parent: string | null;
  /** Of a piece or a copy: the version of its `parent_mesh_id` that it was made from. It lies where that one lies, also when the structure is built elsewhere later */
  from?: string;
  /** What it is made of. Without it nothing tells how much of a tumor it has */
  tissue?: Held;
}
/** Versions made here and not stored yet. The surfaces themselves are in the MeshStore. */
export const localVersions = new Map<string, VersionInfo>();
/** Those stored from here since the plan was opened, for copies when the server has lost them */
export const uploaded = new Map<string, VersionInfo>();
/** A version and those that it goes back to, nearest first, as far as they were made in this window. `before` says what one was made from. */
export function lineage(versionId: string | null | undefined, before: (made: VersionInfo) => string | null | undefined = ({ parent }) => parent): string[] {
  const line = new Set<string>();
  for (let id = versionId && finalId(versionId); id && !line.has(id); ) {
    line.add(id);
    const made = localVersions.get(id) ?? uploaded.get(id);
    const next = made && before(made);
    id = next && finalId(next);
  }
  return [...line];
}

function versionStub(id: string, meshId: string, info: Omit<VersionInfo, 'mesh_id'>, triangles: number, vertices: number): MeshVersion {
  return {
    id, mesh_id: meshId, number: 0, kind: info.kind, label: info.label, plan_id: usePlan.getState().meta.id, parent_version_id: info.parent, sha256: '',
    vertex_count: vertices, triangle_count: triangles, volume_ml: null, area_cm2: 0, watertight: false, manifold: false,
    bounds: [[0, 0, 0], [0, 0, 0]], quality: {}, deviation: null, created_at: now(), created_by: null,
  };
}

/** Registers changed geometry of an existing mesh and returns its local version id. */
export async function addVersion(meshId: string, mesh: Parameters<ReturnType<typeof session>['meshes']['put']>[1], info: Omit<VersionInfo, 'mesh_id'>): Promise<string> {
  const id = `local-${newId()}`;
  localVersions.set(id, { ...info, mesh_id: finalId(meshId), parent: info.parent && finalId(info.parent), from: info.from && finalId(info.from) });
  await session().meshes.put(id, mesh);
  return id;
}

export interface NewMesh {
  name: string;
  structure: string;
  group: string;
  color: string;
  opacity: number;
  parentMeshId: string | null;
  label: string;
  tissue?: Held;
  /** The version of that structure that it is made from */
  from?: string;
}
/** Registers a new simulated object and returns its stage entry. */
export async function addMesh(spec: NewMesh, mesh: Parameters<ReturnType<typeof session>['meshes']['put']>[1]): Promise<StageObject> {
  const id = `local-${newId()}`;
  const versionId = await addVersion(id, mesh, { kind: 'simulated', label: spec.label, parent: null, from: spec.from, tissue: spec.tissue });
  const version = versionStub(versionId, id, { kind: 'simulated', label: spec.label, parent: null }, mesh.indices.length / 3, mesh.positions.length / 3);
  const at = now();
  const record: Mesh = {
    id, case_id: useCase.getState().case?.id ?? '', plan_id: usePlan.getState().meta.id ?? 'local', parent_mesh_id: spec.parentMeshId, segmentation_id: null,
    name: spec.name, structure: spec.structure, group: spec.group, color: spec.color, opacity: spec.opacity, origin: 'simulation', source_method: null, source_edited_fraction: null,
    review_status: null, changed_since_review: false, reviewed_by: null, reviewed_at: null, owner_only: false,
    original_version: version, current_version: version, reconstruction_ids: [], version_count: 1, outdated: false, left_behind: false, left_behind_ids: [], created_at: at, updated_at: at,
  };
  useCase.setState((s) => ({ meshes: [...s.meshes, record] }));
  return stageObject(record);
}

/** Versions the plan needs: those it shows or was made from, and those that undo and redo return to. */
function versionsInUse(): Set<string> {
  const { document, past, future } = usePlan.getState();
  const used = new Set<string>();
  for (const { data, corrected } of [document, ...[...past, ...future].map((entry) => entry.before)]) {
    for (const id of referencedIds(data).versions) used.add(id);
    for (const id of Object.values(corrected)) used.add(id);
  }
  return used;
}
const RELEASE_EVERY_MS = 60_000;
const RELEASE_IDLE_MS = 5 * 60_000;
/**
 * Intermediate shapes, like the positions of a slider, pile up in long sessions. Nothing is let go
 * of while `working` says that a computation is running: the plan does not refer yet to what that
 * has made so far. Returns the function that stops it.
 */
export function startReleasing(working: () => boolean = () => false): () => void {
  const timer = setInterval(() => {
    if (working()) return;
    const used = versionsInUse();
    session().meshes.release((id) => !used.has(id), RELEASE_IDLE_MS);
  }, RELEASE_EVERY_MS);
  return () => clearInterval(timer);
}

const followers = new Set<(map: ReadonlyMap<string, string>) => void>();
/** For state outside the plan that refers to structures or their versions. */
export const onFinalIds = (follow: (map: ReadonlyMap<string, string>) => void): void => void followers.add(follow);

/**
 * Stored objects got their final ids: replace the local ones everywhere, history included. With
 * `stored` false the map leads to copies made for a new plan: the ids of before keep their meaning
 * for the plan they belong to.
 */
export function applyIds(map: ReadonlyMap<string, string>, stored = true): void {
  if (!map.size) return;
  if (stored) noteFinalIds(map);
  usePlan.setState((state) => {
    const entry = (e: HistoryEntry): HistoryEntry => ({ ...e, before: remapIds(e.before, map) });
    return { document: remapIds(state.document, map), past: state.past.map(entry), future: state.future.map(entry) };
  });
  for (const [from, to] of map) {
    if (stored) session().meshes.rename(from, to);
    localVersions.delete(from);
  }
  for (const [id, info] of localVersions) if ([info.mesh_id, info.parent, info.from].some((other) => other && map.has(other))) {
    localVersions.set(id, { ...info, mesh_id: map.get(info.mesh_id) ?? info.mesh_id, parent: info.parent && (map.get(info.parent) ?? info.parent), from: info.from && (map.get(info.from) ?? info.from) });
  }
  const { selectedMesh, hoveredMesh, isolated } = view();
  setView(remapIds({ selectedMesh, hoveredMesh, isolated }, map));
  renameLive(map);
  followers.forEach((follow) => follow(map));
}

/**
 * Reconstructions that saving this plan replaced in the case: the version each had before, and the
 * versions that were made current from here. Undoing a correction that is stored already takes it
 * back in the case as well, as long as nobody else changed the structure since.
 */
export const replaced = new Map<string, { before: string; own: Set<string> }>();
/**
 * The version that counts as the reconstruction of a structure in the case. A correction made here
 * and undone since does not count any more, also while the case has not been told yet.
 */
export function caseVersion(mesh: Mesh, document: PlanDocument = usePlan.getState().document): string {
  const current = mesh.current_version.id;
  const entry = mesh.id in document.corrected ? undefined : replaced.get(mesh.id);
  return entry?.own.has(current) ? entry.before : current;
}

/**
 * Whether what is shown of a mesh differs from its reconstruction because of a surgical step. An
 * earlier correction is a reconstruction as well: a plan can show one that is no longer current.
 */
export function isSimulated(object: StageObject): boolean {
  if (object.transform.some((value, i) => Math.abs(value - (i % 5 === 0 ? 1 : 0)) > 1e-6)) return true;
  const local = localVersions.get(object.version_id);
  if (local) return local.kind === 'simulated';
  const mesh = findMesh(object.mesh_id);
  return !mesh || mesh.origin === 'simulation' || !mesh.reconstruction_ids.includes(object.version_id);
}
