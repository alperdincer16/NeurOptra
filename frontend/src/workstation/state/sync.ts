/**
 * Saving. Geometry is stored first, as immutable versions; then the plan that refers to it.
 * The user can go on working meanwhile: what changed since is saved in the next round.
 */
import { api, ApiError } from '@/lib/api/client';
import type { Mesh, Plan, PlanData } from '@/lib/api/types';
import { session } from '../session';
import { caseId, findMesh, putPlan, useCase } from './case';
import { applyIds, localVersions, openPlan, usePlan, type PlanDocument } from './plan';
import { finalId, remapIds } from './ids';
import { referencedIds } from './plan-data';
import { useUi } from './ui';

const QUIET_MS = 2500;
const LONGEST_MS = 20_000;

let timer: ReturnType<typeof setTimeout> | undefined;
let dirtySince = 0;
let running: Promise<void> | null = null;
let failures = 0;

/** Saves shortly after the last change, and at least every 20 seconds while changes go on. */
export function startAutosave(): () => void {
  const unsubscribe = usePlan.subscribe((state, before) => {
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
    window.removeEventListener('beforeunload', warn);
    document.removeEventListener('visibilitychange', hidden);
  };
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

async function run(): Promise<void> {
  const { document, meta } = usePlan.getState();
  usePlan.setState({ status: 'saving', saveError: null });
  try {
    if (!meta.id) await createPlan();
    const stored = await storeGeometry(document);
    const current = usePlan.getState().meta;
    const plan = await api.plans.save(current.id!, {
      revision: current.revision,
      name: current.name,
      description: current.description ?? undefined,
      approach: current.approach ?? undefined,
      is_preferred: current.preferred,
      data: stored.data,
    });
    failures = 0;
    putPlan(plan);
    usePlan.setState((state) => ({
      meta: { ...state.meta, revision: plan.revision },
      savedAt: plan.updated_at,
      // Something may have changed while saving; compare what was sent with what is there now.
      status: state.document === document || sameDocument(state.document, stored) ? 'saved' : 'dirty',
    }));
    if (usePlan.getState().status === 'dirty') schedule(QUIET_MS);
  } catch (error) {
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

const sameDocument = (a: PlanDocument, b: PlanDocument) => a.data === b.data && a.corrected === b.corrected;

async function createPlan(): Promise<void> {
  const { meta } = usePlan.getState();
  // An empty envelope first: simulated meshes need the plan they belong to.
  const plan = await api.plans.create(caseId(), { name: meta.name, approach: meta.approach ?? undefined, description: meta.description ?? undefined, data: { schema: 1, stages: [], active_stage_id: null, viewpoints: [], critical_mesh_ids: [] } });
  putPlan(plan);
  usePlan.setState((state) => ({ meta: { ...state.meta, id: plan.id, revision: plan.revision } }));
  const url = new URL(window.location.href);
  url.searchParams.set('plan', plan.id);
  window.history.replaceState(null, '', url);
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

/** Stores new surfaces and returns the document with their final ids, which are also applied to the live one. */
async function storeGeometry(document: PlanDocument): Promise<PlanDocument> {
  const { meshes: geometry } = session();
  const planId = usePlan.getState().meta.id!;
  const needed = referencedIds(document.data);
  for (const version of Object.values(document.corrected)) needed.versions.add(version);
  const map = new Map<string, string>();
  const encode = async (versionId: string) => session().background.encode(await geometry.data(versionId));
  // Insertion order of localVersions is creation order, so parents come before their children.
  const versions = [...localVersions].filter(([id]) => needed.versions.has(id));

  for (const [id, info] of versions) {
    const mesh = findMesh(info.mesh_id);
    if (info.mesh_id.startsWith('local-') && !map.has(info.mesh_id)) {
      if (!mesh) continue;
      const created = await api.meshes.create(caseId(), {
        name: mesh.name, structure: mesh.structure, group: mesh.group, color: mesh.color, opacity: mesh.opacity, origin: 'simulation', plan_id: planId,
        parent_mesh_id: mesh.parent_mesh_id ? (map.get(mesh.parent_mesh_id) ?? finalId(mesh.parent_mesh_id)) : null, label: info.label,
      }, await encode(id));
      map.set(info.mesh_id, created.id);
      map.set(id, created.original_version.id);
      useCase.setState((s) => ({ meshes: s.meshes.map((other) => (other.id === info.mesh_id ? created : other)) }));
    } else {
      const meshId = map.get(info.mesh_id) ?? info.mesh_id;
      const stored = await api.meshes.addVersion(meshId, {
        kind: info.kind, label: info.label, plan_id: info.kind === 'simulated' ? planId : null,
        parent_version_id: storedParent(info.parent, map) ?? findMesh(meshId)!.original_version.id,
      }, await encode(id));
      map.set(id, stored.id);
      if (info.kind === 'edited') useCase.setState((s) => ({ meshes: s.meshes.map((m): Mesh => (m.id === meshId ? { ...m, current_version: stored, version_count: m.version_count + 1 } : m)) }));
    }
  }
  applyIds(map);
  const result = map.size ? remapIds(document, map) : document;
  await restoreCorrections(result);
  // When nothing else changed, the live document is this very one.
  const live = usePlan.getState().document;
  return JSON.stringify(live) === JSON.stringify(result) ? live : result;
}

/** A correction that was undone after it had been stored: make the wanted version current again. */
async function restoreCorrections(document: PlanDocument): Promise<void> {
  for (const [meshId, versionId] of Object.entries(document.corrected)) {
    const mesh = findMesh(meshId);
    if (!mesh || mesh.current_version.id === versionId) continue;
    const restored = await api.meshes.restore(meshId, versionId);
    useCase.setState((s) => ({ meshes: s.meshes.map((m) => (m.id === meshId ? restored : m)) }));
  }
}

/** Somebody else changed the plan: keep this work as a new plan. */
export async function saveAsBranch(name: string): Promise<void> {
  usePlan.setState((state) => ({ meta: { ...state.meta, id: null, name, revision: 0, preferred: false }, status: 'dirty' }));
  await save();
}
/** Somebody else changed the plan: take their version and drop the changes made here. */
export async function reloadPlan(): Promise<void> {
  const { meta } = usePlan.getState();
  if (!meta.id) return;
  const plan: Plan = await api.plans.get(meta.id);
  putPlan(plan);
  openPlan(plan, useCase.getState().meshes);
}

export type { PlanData };
