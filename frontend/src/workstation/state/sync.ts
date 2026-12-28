/**
 * Saving. Geometry is stored first, as immutable versions; then the plan that refers to it.
 * The user can go on working meanwhile: what changed since is saved in the next round.
 */
import { confirm } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Mesh, MeshVersion, Plan, PlanData } from '@/lib/api/types';
import { session } from '../session';
import { caseId, findMesh, putPlan, useCase } from './case';
import { finalId, remapIds } from './ids';
import { pending, useBusy } from './operations';
import { applyIds, localVersions, openPlan, replaced, usePlan, type PlanDocument, type VersionInfo } from './plan';
import { newId, referencedIds } from './plan-data';
import { useUi } from './ui';

const QUIET_MS = 2500;
const LONGEST_MS = 20_000;

let timer: ReturnType<typeof setTimeout> | undefined;
let dirtySince = 0;
let running: Promise<void> | null = null;
let failures = 0;
/** Counts the plans that were opened. A save that is still under way belongs to the plan it began with. */
let opened = 0;
/** The state of the plan that the user agreed to give up, so that the question is asked once */
let givenUp: readonly unknown[] | null = null;
/** What saving would store of the plan as it is now */
const unsaved = (): readonly unknown[] => {
  const { document, meta } = usePlan.getState();
  return [document, meta.name, meta.description, meta.approach, meta.preferred];
};

/** Saves shortly after the last change, and at least every 20 seconds while changes go on. */
export function startAutosave(): () => void {
  forget();
  settled.clear();
  const unsubscribe = usePlan.subscribe((state, before) => {
    // Document and description are new and nothing can be undone: another plan was opened.
    if (state.document !== before.document && state.meta !== before.meta && !state.past.length && !state.future.length) forget();
    if (state.status !== 'dirty' || useCase.getState().readOnly) return;
    if (before.status !== 'dirty') dirtySince = Date.now();
    if (state.document !== before.document || state.meta !== before.meta) schedule(Math.min(QUIET_MS, Math.max(0, dirtySince + LONGEST_MS - Date.now())));
  });
  const warn = (event: BeforeUnloadEvent) => {
    if (hasUnsaved()) event.preventDefault();
  };
  const hidden = () => document.visibilityState === 'hidden' && hasUnsaved() && void save();
  window.addEventListener('beforeunload', warn);
  document.addEventListener('visibilitychange', hidden);
  return () => {
    unsubscribe();
    clearTimeout(timer);
    forget();
    settled.clear();
    window.removeEventListener('beforeunload', warn);
    document.removeEventListener('visibilitychange', hidden);
  };
}
/** What is known of the plan that was open goes with it; a save of it that is still under way writes nothing here any more. */
function forget(): void {
  opened += 1;
  failures = 0;
  givenUp = null;
  replaced.clear();
}
const schedule = (ms: number) => {
  clearTimeout(timer);
  timer = setTimeout(() => void save(), ms);
};
export const hasUnsaved = (): boolean => {
  const { status } = usePlan.getState();
  return !useCase.getState().readOnly && status !== 'saved';
};

/** Saves now. Resolves when everything up to this moment is stored, or saving failed. */
export async function save(): Promise<void> {
  if (useCase.getState().readOnly || usePlan.getState().status === 'conflict') return;
  clearTimeout(timer);
  while (running) await running;
  if (!hasUnsaved()) return;
  running = run().finally(() => (running = null));
  await running;
}

/** For everything the server does with a plan: it must know the plan exactly as it is shown. */
export async function ensureStored(): Promise<string> {
  // A new plan without changes has never been stored.
  if (!usePlan.getState().meta.id && !useCase.getState().readOnly) usePlan.setState({ status: 'dirty' });
  // Something may change while saving.
  for (let i = 0; i < 3 && (i === 0 || usePlan.getState().status === 'dirty'); i++) await save();
  const { meta, saveError } = usePlan.getState();
  if (!meta.id || hasUnsaved()) throw new Error(saveError ?? (useCase.getState().readOnly ? 'This case has no saved plan yet, and you can only view it.' : 'The plan could not be saved.'));
  return meta.id;
}

/**
 * Before another plan takes the place of the open one: stores what is not saved yet. When that is
 * not possible the user decides whether those changes may go. False means: stay with this plan.
 */
export async function leavePlan(): Promise<boolean> {
  if (hasUnsaved() && givenUp && unsaved().every((value, i) => value === givenUp![i])) return true;
  // Something may change while saving.
  for (let i = 0; i < 3 && (i === 0 || usePlan.getState().status === 'dirty'); i++) await save();
  if (!hasUnsaved()) return true;
  const { status, saveError, meta } = usePlan.getState();
  if (status === 'conflict') {
    useUi.setState({ dialog: 'conflict' }); // it offers both ways out
    return false;
  }
  const ok = await confirm({
    title: `“${meta.name}” is not saved`,
    body: `${saveError ?? 'The latest changes are not stored yet.'} If you go on, ${meta.id ? 'the changes since it was last saved are lost' : 'this plan is lost'}.`,
    confirmLabel: 'Discard changes',
    danger: true,
  });
  if (ok) givenUp = unsaved();
  return ok;
}

async function run(): Promise<void> {
  const { document, meta } = usePlan.getState();
  const plan = opened;
  // Another plan may be opened while this one is being stored. Nothing of this one is written into it.
  const gone = () => plan !== opened;
  usePlan.setState({ status: 'saving', saveError: null });
  try {
    if (!meta.id && !(await createPlan(gone))) return;
    const stored = await storeGeometry(document, gone);
    if (!stored) return;
    const current = usePlan.getState().meta;
    const saved = await api.plans.save(current.id!, {
      revision: current.revision,
      name: current.name,
      description: current.description ?? undefined,
      approach: current.approach ?? undefined,
      is_preferred: current.preferred,
      data: stored.data,
    });
    putPlan(saved);
    if (gone()) return;
    failures = 0;
    usePlan.setState((state) => ({
      meta: { ...state.meta, revision: saved.revision },
      savedAt: saved.updated_at,
      // Something may have changed while saving; compare what was sent with what is there now.
      status: state.document === document || sameContent(state.document, stored) ? 'saved' : 'dirty',
    }));
    if (usePlan.getState().status === 'dirty') schedule(QUIET_MS);
  } catch (error) {
    if (gone()) return;
    if (error instanceof ApiError && error.code === 'revision_conflict') {
      usePlan.setState({ status: 'conflict', saveError: 'Somebody else saved this plan in the meantime.' });
      useUi.setState({ dialog: 'conflict' }); // nothing is saved from here on until this is decided
      return;
    }
    failures += 1;
    usePlan.setState({ status: 'failed', saveError: error instanceof Error ? error.message : 'Saving failed.' });
    if (!(error instanceof ApiError) || error.status === 0 || error.status >= 500) {
      setTimeout(() => usePlan.getState().status === 'failed' && void save(), Math.min(60_000, 3000 * 2 ** failures));
    }
  }
}

/** Whether two states of the plan hold the same. The step that is shown is not a change of the plan: looking stores nothing. */
const sameContent = (a: PlanDocument, b: PlanDocument): boolean =>
  a.corrected === b.corrected && (Object.keys({ ...a.data, ...b.data }) as (keyof PlanData)[]).every((key) => key === 'active_stage_id' || a.data[key] === b.data[key]);
const written = (document: PlanDocument): string => JSON.stringify({ ...document, data: { ...document.data, active_stage_id: null } });

/** False when another plan was opened meanwhile. The new one exists then, but it is not this one. */
async function createPlan(gone: () => boolean): Promise<boolean> {
  const { meta } = usePlan.getState();
  // An empty envelope first: simulated meshes need the plan they belong to.
  const plan = await api.plans.create(caseId(), { name: meta.name, approach: meta.approach ?? undefined, description: meta.description ?? undefined, data: { schema: 1, stages: [], active_stage_id: null, viewpoints: [], critical_mesh_ids: [] } });
  putPlan(plan);
  if (gone()) return false;
  usePlan.setState((state) => ({ meta: { ...state.meta, id: plan.id, revision: plan.revision } }));
  const url = new URL(window.location.href);
  url.searchParams.set('plan', plan.id);
  window.history.replaceState(null, '', url);
  return true;
}

/** Nearest ancestor that the server knows; steps skipped by undo or merging have no version there. */
function storedParent(versionId: string | null, map: Map<string, string>): string | null {
  let id = versionId;
  while (id) {
    const known = map.get(id);
    if (known) return known;
    const local = localVersions.get(id);
    if (!local) return finalId(id);
    id = local.parent;
  }
  return null;
}

let storing = false;
/**
 * Surfaces of the case as saving leaves them. The plan asked for these changes, so it must not
 * follow them in turn: that would put back what the user has undone meanwhile.
 */
function putMeshes(change: (meshes: Mesh[]) => Mesh[]): void {
  storing = true;
  try {
    useCase.setState((s) => ({ meshes: change(s.meshes) }));
  } finally {
    storing = false;
  }
}
/** Whether the change of the case's surfaces that is announced right now was made by saving the plan. */
export const storesMeshes = (): boolean => storing;

/** Structures whose reconstruction saving has changed since the case was opened */
const settled = new Set<string>();
/** The structure as the server has it after saving changed its reconstruction. */
function putCurrent(record: Mesh): void {
  settled.add(record.id);
  putMeshes((meshes) => meshes.map((mesh) => (mesh.id === record.id ? record : mesh)));
}
/**
 * The surfaces of the case after a change that saving did not make. An answer that the server gave
 * before saving changed a reconstruction can arrive after it: it is older than what is known and
 * does not count, or the plan would follow the structure back to what it was.
 */
export function newestMeshes(meshes: Mesh[], before: Mesh[]): Mesh[] {
  const known = new Map(before.map((mesh) => [mesh.id, mesh]));
  const late = new Set(meshes.filter((mesh) => settled.has(mesh.id) && Date.parse(mesh.updated_at) < Date.parse(known.get(mesh.id)?.updated_at ?? '')));
  if (!late.size) return meshes;
  const newest = meshes.map((mesh) => (late.has(mesh) ? known.get(mesh.id)! : mesh));
  putMeshes(() => newest);
  return newest;
}

/** Notes in `replaced` what saving made the reconstruction of a structure. */
function noteCurrent(mesh: Mesh, versionId: string): void {
  const was = mesh.current_version.id;
  if (was === versionId) return;
  let entry = replaced.get(mesh.id);
  // Changed by somebody else in between: theirs is the version to go back to.
  if (!entry || (was !== entry.before && !entry.own.has(was))) replaced.set(mesh.id, (entry = { before: was, own: new Set() }));
  entry.own.add(versionId);
}

/**
 * Stores new surfaces and returns the document with their final ids, which are also applied to the
 * live one. Null when another plan was opened meanwhile.
 */
async function storeGeometry(document: PlanDocument, gone: () => boolean): Promise<PlanDocument | null> {
  const { meshes: geometry } = session();
  const planId = usePlan.getState().meta.id!;
  const needed = referencedIds(document.data);
  for (const version of Object.values(document.corrected)) needed.versions.add(version);
  const map = new Map<string, string>();
  const encode = async (versionId: string) => session().background.encode(await geometry.data(versionId));
  // Insertion order of localVersions is creation order, so parents come before their children.
  const versions = [...localVersions].filter(([id]) => needed.versions.has(id));

  try {
    for (const [id, info] of versions) {
      if (gone()) return null;
      const mesh = findMesh(info.mesh_id);
      if (info.mesh_id.startsWith('local-') && !map.has(info.mesh_id)) {
        if (!mesh) continue;
        const created = await api.meshes.create(caseId(), {
          name: mesh.name, structure: mesh.structure, group: mesh.group, color: mesh.color, opacity: mesh.opacity, origin: 'simulation', plan_id: planId,
          parent_mesh_id: mesh.parent_mesh_id ? (map.get(mesh.parent_mesh_id) ?? finalId(mesh.parent_mesh_id)) : null, label: info.label,
        }, await encode(id));
        map.set(info.mesh_id, created.id);
        map.set(id, created.original_version.id);
        putMeshes((meshes) => meshes.map((other) => (other.id === info.mesh_id ? created : other)));
      } else {
        const meshId = map.get(info.mesh_id) ?? info.mesh_id;
        const was = findMesh(meshId);
        const stored = await api.meshes.addVersion(meshId, {
          kind: info.kind, label: info.label, plan_id: info.kind === 'simulated' ? planId : null,
          parent_version_id: storedParent(info.parent, map) ?? was!.original_version.id,
        }, await encode(id));
        map.set(id, stored.id);
        if (info.kind === 'edited') {
          // The server has made the correction the current version of the structure. It answered with the
          // version only, so it is asked for the structure as the case has it now.
          if (was && !gone()) noteCurrent(was, stored.id);
          putCurrent(await api.meshes.restore(meshId, stored.id));
        }
      }
    }
  } finally {
    // What is stored has its final id from now on, also when the rest failed: the next attempt stores only the rest.
    applyIds(map);
  }
  if (gone()) return null;
  const result = map.size ? remapIds(document, map) : document;
  if (!(await restoreCorrections(result, gone))) return null;
  // When nothing else changed, the live document is this very one.
  const live = usePlan.getState().document;
  return written(live) === written(result) ? live : result;
}

/**
 * The case gets the reconstructions the plan asks for: a correction that was done again after its
 * undo had been stored, and the version of before for one that was undone after it had been
 * stored. False when another plan was opened meanwhile.
 */
async function restoreCorrections(document: PlanDocument, gone: () => boolean): Promise<boolean> {
  for (const [meshId, versionId] of Object.entries(document.corrected)) {
    const mesh = findMesh(meshId);
    if (!mesh || mesh.current_version.id === versionId) continue;
    const restored = await api.meshes.restore(meshId, versionId);
    if (!gone()) noteCurrent(mesh, versionId);
    putCurrent(restored);
    if (gone()) return false;
  }
  for (const [meshId, { before, own }] of [...replaced]) {
    if (meshId in document.corrected) continue;
    const current = findMesh(meshId)?.current_version.id;
    // Changed by somebody else since, or gone: theirs stays. Otherwise the case is told, also when it seems to
    // have the version of before already: what is known here may be older than what was stored last.
    if (current === before || (current && own.has(current))) {
      putCurrent(await api.meshes.restore(meshId, before));
      if (gone()) return false;
    }
    replaced.delete(meshId);
  }
  return true;
}

// ------------------------------------------------------------ two versions

/** An object of the plan that was open, and the copy the new plan gets of it */
interface Copy { of: Mesh; id: string; versions: MeshVersion[]; shapes: Map<string, string> }

/** Every structure and surface the plan refers to, in all states that undo and redo lead to. */
function referenced(): { meshes: Set<string>; versions: Set<string> } {
  const { document, past, future } = usePlan.getState();
  const all = { meshes: new Set<string>(), versions: new Set<string>() };
  for (const { data } of [document, ...[...past, ...future].map((entry) => entry.before)]) {
    const ids = referencedIds(data);
    ids.meshes.forEach((id) => all.meshes.add(id));
    ids.versions.forEach((id) => all.versions.add(id));
  }
  return all;
}

/** Loads the surfaces of one object that the plan refers to and keeps them under new ids. Nothing refers to them yet. */
async function copyObject(mesh: Mesh, wanted: Set<string>, copies: Map<string, Copy>): Promise<void> {
  const copy = copies.get(mesh.id) ?? { of: mesh, id: `local-${newId()}`, versions: [...(await api.meshes.versions(mesh.id))].sort((a, b) => a.number - b.number), shapes: new Map<string, string>() };
  for (const version of copy.versions) {
    if (!wanted.has(version.id) || copy.shapes.has(version.id)) continue;
    const id = `local-${newId()}`;
    await session().meshes.put(id, await session().meshes.load(version, 0));
    copy.shapes.set(version.id, id);
  }
  copies.set(mesh.id, copy);
}

/** The plan refers to the copies from here on, in every state that undo and redo lead to. */
function referToCopies(copies: Map<string, Copy>): void {
  if (!copies.size) return;
  // An object comes after the one it was made from, and stored surfaces before those made since: they are stored in this order.
  const ordered: Copy[] = [];
  const place = (copy: Copy): void => {
    if (ordered.includes(copy)) return;
    const origin = copies.get(copy.of.parent_mesh_id ?? '');
    if (origin) place(origin);
    ordered.push(copy);
  };
  copies.forEach(place);

  const map = new Map<string, string>();
  const records: Mesh[] = [];
  const surfaces: [string, VersionInfo][] = [];
  for (const copy of ordered) {
    const versions = copy.versions.filter((version) => copy.shapes.has(version.id)).map((version): MeshVersion => ({
      ...version, id: copy.shapes.get(version.id)!, mesh_id: copy.id, plan_id: null, parent_version_id: copy.shapes.get(version.parent_version_id ?? '') ?? null,
    }));
    const copyOf = (version: MeshVersion): MeshVersion => versions.find((v) => v.id === copy.shapes.get(version.id)) ?? versions[0] ?? { ...version, mesh_id: copy.id };
    map.set(copy.of.id, copy.id);
    copy.shapes.forEach((to, from) => map.set(from, to));
    for (const version of versions) surfaces.push([version.id, { mesh_id: copy.id, kind: 'simulated', label: version.label, parent: version.parent_version_id }]);
    records.push({
      ...copy.of, id: copy.id, plan_id: 'local', parent_mesh_id: copies.get(copy.of.parent_mesh_id ?? '')?.id ?? copy.of.parent_mesh_id,
      original_version: copyOf(copy.of.original_version), current_version: copyOf(copy.of.current_version), version_count: Math.max(1, versions.length),
    });
  }
  const earlier = [...localVersions];
  localVersions.clear();
  for (const [id, info] of [...surfaces, ...earlier]) localVersions.set(id, info);
  // Objects made since the last save may come from one that is a copy now.
  putMeshes((meshes) => [...meshes.map((mesh) => (mesh.id.startsWith('local-') && map.has(mesh.parent_mesh_id ?? '') ? { ...mesh, parent_mesh_id: map.get(mesh.parent_mesh_id!)! } : mesh)), ...records]);
  applyIds(map, false);
  // A surface made since the last save descends from a stored one. Without a copy of that, it starts its own line.
  for (const [id, info] of localVersions) if (info.parent && info.mesh_id.startsWith('local-') && !localVersions.has(info.parent)) localVersions.set(id, { ...info, parent: null });
}

/**
 * Somebody else changed the plan: keep this work as a new plan. The objects it made belong to the
 * plan they were stored with, and the server lists them only with that one. So the new plan gets
 * copies of its own, or they would be missing as soon as it is opened again.
 */
export async function saveAsBranch(name: string): Promise<void> {
  const working = useBusy.getState().label;
  // Running work still knows the objects by the ids they have now.
  if (working) throw new Error(`“${working}” is still running. Try again when it has finished.`);
  const from = usePlan.getState().meta.id;
  const copies = new Map<string, Copy>();
  // Copying is work like any other: nothing else starts meanwhile, and no surface is let go of.
  useBusy.setState({ label: 'Copying the objects of the plan', since: performance.now() });
  try {
    // What a tool still holds back is part of this work as well.
    await pending.current?.finish();
    // Reading takes a moment, and the plan can change meanwhile: go on until nothing is missing. Until then the plan stays as it is.
    for (;;) {
      const { meshes, versions } = referenced();
      const lacks = (mesh: Mesh) => !copies.has(mesh.id) || copies.get(mesh.id)!.versions.some((version) => versions.has(version.id) && !copies.get(mesh.id)!.shapes.has(version.id));
      const next = from ? useCase.getState().meshes.find((mesh) => mesh.plan_id === from && !mesh.id.startsWith('local-') && meshes.has(mesh.id) && lacks(mesh)) : undefined;
      if (!next) break;
      await copyObject(next, versions, copies);
    }
    referToCopies(copies);
  } finally {
    useBusy.setState({ label: null });
  }
  usePlan.setState((state) => ({ meta: { ...state.meta, id: null, name, revision: 0, preferred: false }, status: 'dirty' }));
  await save();
  const { status, saveError } = usePlan.getState();
  if (status !== 'failed') return;
  // The conflict is decided all the same: what is left is a new plan that is not stored yet.
  useUi.setState((state) => (state.dialog === 'conflict' ? { dialog: null } : state));
  throw new Error(`“${name}” is open here, but it is not stored yet. ${saveError ?? 'Saving failed.'}`);
}

/** Anatomy of the case plus the simulated objects of one plan. */
export async function planMeshes(plan: Plan | null): Promise<Mesh[]> {
  const { case: record, meshes } = useCase.getState();
  if (!plan || !record) return meshes;
  const all = await api.meshes.list(record.id, plan.id);
  const merged = [...meshes.filter((m) => m.plan_id === null || !all.some((other) => other.id === m.id)), ...all.filter((m) => !meshes.some((other) => other.id === m.id && other.plan_id === null))];
  useCase.setState({ meshes: merged });
  return merged;
}

/** Somebody else changed the plan: take their version and drop the changes made here. */
export async function reloadPlan(): Promise<void> {
  const { meta } = usePlan.getState();
  if (!meta.id) return;
  const plan: Plan = await api.plans.get(meta.id);
  // Their version may show objects they made since. Without those it would lose them at the next change.
  const meshes = await planMeshes(plan);
  putPlan(plan);
  openPlan(plan, meshes);
}

export type { PlanData };
