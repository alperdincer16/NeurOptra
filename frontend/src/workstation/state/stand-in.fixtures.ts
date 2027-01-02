/**
 * A stand-in for the server, for tests of saving and of working together. It keeps meshes,
 * versions and plans, refuses what the real one refuses (docs/API.md, sections 9 and 11), and
 * lets another person work on the same case. A surface is only a name here.
 *
 *   vi.mock('@/lib/api/client', async (original) => (await import('./stand-in.fixtures')).withStandIn(await original()));
 */
import { createHash } from 'node:crypto';
import type { Job, Mesh, MeshVersion, Plan, PlanData, Segmentation, Series, TissueRecord } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import { referencedIds } from './plan-data';

interface StoredVersion { id: string; mesh_id: string; number: number; kind: string; label: string; plan_id: string | null; parent_version_id: string | null; shape: string; by: string; at: string; tissue?: TissueRecord; /** Where the series lay, if this was built from it */ built?: number; /** Where the surface lay that a piece was made from: one place, or all that come into question */ cut?: { places: number[]; version_id?: string } }
interface StoredMesh { id: string; segmentation_id?: string; plan_id: string | null; parent_mesh_id: string | null; name: string; structure: string; group: string; origin: string; original: string; current: string; updated: string; deleted: boolean; /** Only the owner of the case may change it. That is another person here. */ reserved?: boolean; review_status?: Mesh['review_status'] }
interface StoredPlan { id: string; name: string; description: string | null; approach: string | null; revision: number; preferred: boolean; data: PlanData; by: string; /** Who made each revision */ made: string[] }
type Hook = null | ((request: string) => unknown);
type Refusal = new (status: number, code: string, message: string, fields?: { field: string; message: string }[], body?: unknown) => Error;

export const ME = { id: 'me', full_name: 'Dr. Reed' };
export const THEM = { id: 'them', full_name: 'Dr. Lund' };
const personOf = (id: string) => [ME, THEM].find((person) => person.id === id) ?? null;

const meshes = new Map<string, StoredMesh>();
const versions = new Map<string, StoredVersion>();
const plans = new Map<string, StoredPlan>();
/** Jobs as the server has them. A test lets them go on. */
const jobs = new Map<string, Job>();
const state = {
  /** The case that everything here belongs to. A test that opens another one gives it another id. */
  caseId: 'case',
  count: 0,
  time: 0,
  requests: [] as string[],
  /** The bodies of the requests that store a plan */
  saves: [] as Record<string, unknown>[],
  /** Called before a request is answered. An error means that the request never reached the server. */
  before: null as Hook,
  /** Called when the server has done what was asked. An error means that the answer was lost. */
  after: null as Hook,
  permission: 'edit',
  archived: false,
  role: 'surgeon',
  /** Whether the person still has access to the case */
  access: true,
  /** Stores pieces as the server did before they kept the surface that they were made from */
  older: false,
  /** The reference series of the case, for a test that has one. Any other lies elsewhere. */
  reference: null as string | null,
  /** The images and the masks of the case, for a test that has some */
  images: { series: [] as Pick<Series, 'id' | 'warnings'>[], masks: [] as Pick<Segmentation, 'id' | 'series_id'>[] },
  /** Where the series lies that all reconstructions are made from. A number stands for the place. */
  lies: 0,
};
/** The time of the server: every change of a structure is later than the one before. */
const stamp = (): string => new Date(Date.UTC(2026, 0, 1) + ++state.time * 1000).toISOString();
const nextId = (prefix: string): string => `${prefix}${++state.count}`;

let RefusalType: Refusal;
const refuse = (status: number, code: string, message: string, field?: string, body?: unknown): never => {
  throw new RefusalType(status, code, message, field ? [{ field, message }] : [], { detail: message, code, ...(body as object) });
};
const invalid = (message: string, field: string): never => refuse(422, 'invalid_value', message, field);
const absent = (what: string): never => refuse(404, 'not_found', `This ${what} does not exist, or you do not have access to it.`);
/** The name of a surface. Its points spell it as well, so that a copy of them is not without one. */
export const nameIn = (mesh: unknown): string => {
  const { name, positions } = mesh as { name?: string; positions: Float32Array };
  return name ?? String.fromCharCode(...positions).trimEnd();
};
/** The bytes of a surface are its name. Tests that ask the server themselves give the shape. */
const nameOf = (geometry: unknown): string => (geometry instanceof Uint8Array ? new TextDecoder().decode(geometry) : nameIn(geometry));
const digestOf = (shape: string): string => createHash('sha256').update(shape).digest('hex');

// What the server knows of places, as in backend/neuroptra/services/builds.py
const worldAt = (x: number): number[][] => [[1, 0, 0, x], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
const ofMesh = (id: string): StoredVersion[] => [...versions.values()].filter((version) => version.mesh_id === id);
const buildsOf = (id: string): StoredVersion[] => ofMesh(id).filter(({ built }) => built !== undefined);
/** The build that a version of a structure goes back to, as far as anything tells */
function buildBehind({ id, mesh_id }: StoredVersion): StoredVersion | undefined {
  for (let version = versions.get(id); version; version = versions.get(version.parent_version_id ?? '')) if (version.built !== undefined) return version;
  const builds = buildsOf(mesh_id);
  return builds.length === 1 ? builds[0] : undefined;
}
/** As it was stored before pieces kept the version: only where the structure had been built by then, and of later versions nothing */
const forgetBuild = (cut: StoredVersion['cut']): StoredVersion['cut'] => cut && { places: cut.places };
/** Where a version of a piece was cut: it says so itself, or it lies where the first one does */
const cutOf = (version: StoredVersion): StoredVersion['cut'] => version.cut ?? versions.get(meshes.get(version.mesh_id)!.original)!.cut;
/** What a piece keeps of the surface that it is made from. Without the version of that, it is what holds for all of its builds. */
function cutFrom(from: StoredVersion | undefined, parentId: string | null | undefined): StoredVersion['cut'] {
  const mesh = meshes.get(from?.mesh_id ?? parentId ?? '');
  if (!mesh) return undefined;
  if (mesh.origin === 'simulation') return cutOf(from ?? versions.get(mesh.original)!) ?? cutFrom(undefined, mesh.parent_mesh_id);
  const build = from && buildBehind(from);
  return build ? { places: [build.built!], version_id: build.id } : { places: [...new Set(buildsOf(mesh.id).map(({ built }) => built!))] };
}
/** Whether a version lies where its series lay before */
function isBehind(version: StoredVersion): boolean {
  if (meshes.get(version.mesh_id)!.origin === 'simulation') return cutOf(version)?.places.includes(state.lies) === false;
  return buildsOf(version.mesh_id).some(({ built }) => built !== state.lies) && buildBehind(version)?.built !== state.lies;
}

const presentVersion = ({ built, cut, ...version }: StoredVersion): MeshVersion => ({
  ...version, sha256: digestOf(version.shape), volume_ml: 10, created_at: version.at, created_by: personOf(version.by),
  quality: {
    ...(version.tissue && { tissue: version.tissue }), ...(built !== undefined && { built_from: { to_world: worldAt(built) } }),
    ...(cut && { cut_from: { version_id: cut.version_id, ...(cut.places.length === 1 ? { to_world: worldAt(cut.places[0]) } : { places: cut.places.map(worldAt) }) } }),
  },
}) as unknown as MeshVersion;
const present = (mesh: StoredMesh): Mesh => ({
  id: mesh.id, case_id: state.caseId, plan_id: mesh.plan_id, parent_mesh_id: mesh.parent_mesh_id, segmentation_id: mesh.segmentation_id ?? null, name: mesh.name, structure: mesh.structure, group: mesh.group,
  color: '#ffffff', opacity: 1, origin: mesh.origin, source_method: null, source_edited_fraction: null, review_status: mesh.review_status ?? null, changed_since_review: false, reviewed_by: null, reviewed_at: null, owner_only: !!mesh.reserved,
  original_version: presentVersion(versions.get(mesh.original)!), current_version: presentVersion(versions.get(mesh.current)!),
  left_behind: isBehind(versions.get(mesh.current)!), left_behind_ids: ofMesh(mesh.id).filter(isBehind).map(({ id }) => id), outdated: isBehind(versions.get(mesh.current)!),
  reconstruction_ids: ofMesh(mesh.id).filter(({ kind }) => kind !== 'simulated').map(({ id }) => id), version_count: ofMesh(mesh.id).length, created_at: '', updated_at: mesh.updated,
}) as unknown as Mesh;
const presentPlan = (plan: StoredPlan, data: PlanData | null = null): Plan => ({
  id: plan.id, case_id: state.caseId, name: plan.name, revision: plan.revision, is_preferred: plan.preferred, description: plan.description, approach: plan.approach, parent_plan_id: null, parent_stage_id: null,
  stage_count: plan.data.stages.length, created_by: personOf(plan.by)!, created_at: '', updated_at: `at-${plan.revision}`, data,
}) as unknown as Plan;
const meshOf = (id: string): StoredMesh => {
  const mesh = meshes.get(id);
  return mesh && !mesh.deleted ? mesh : absent('mesh');
};
const planOf = (id: string): StoredPlan => plans.get(id) ?? absent('plan');
const refuseOther = (reference?: string | null): void => {
  if (reference && state.reference && reference !== state.reference) refuse(409, 'reference_changed', 'Another reference series was chosen for this case after you opened it. Open the case again.');
};
const setCurrent = (mesh: StoredMesh, versionId: string): void => {
  if (mesh.current !== versionId) Object.assign(mesh, { current: versionId, updated: stamp() });
};
const refuseReserved = (mesh: StoredMesh): void => void (mesh.reserved && refuse(403, 'owner_only', 'Only the owner of the case may change this surface.'));
const refuseStale = (mesh: StoredMesh, known?: string | null): void => {
  if (known && known !== mesh.current) refuse(409, 'version_conflict', 'Somebody else changed this model in the meantime. Look at its current version before you replace it.', undefined, { current_version_id: mesh.current });
};
const refuseOutdated = (plan: StoredPlan, seen: number, advice: string): void => {
  if (plan.revision !== seen) refuse(409, 'revision_conflict', `Somebody else saved this plan in the meantime. ${advice}`, undefined, { current_revision: plan.revision });
};
const check = (data: PlanData): void => {
  const missing = [...referencedIds(data).versions].filter((id) => !versions.has(id));
  if (missing.length) refuse(422, 'unknown_mesh_version', `The plan refers to ${missing.length} surfaces that do not exist in this case. Reload the case and try again.`, undefined, { missing: missing.slice(0, 50) });
};
const mayEdit = (): void => {
  if (!state.access) absent('case');
  if (state.role === 'viewer') refuse(403, 'read_only_role', 'Your role allows viewing cases, not changing them. Ask an administrator for another role.');
  if (state.permission === 'view') refuse(403, 'view_only', 'This case is shared with you for viewing only. Ask its owner for permission to edit.');
  if (state.archived) refuse(403, 'case_archived', 'This case is archived. Move it back to active to change it.');
};
/** What a plan keeps on the server: every version that a document refers to */
const inUse = (): Set<string> => new Set([...plans.values()].flatMap((plan) => [...referencedIds(plan.data).versions]));

/** What GET /plans/{id} tells of the versions that a plan names. Nothing has to be told of what the case has reconstructed. */
const tissueOf = (data: PlanData): Plan['tissue'] => Object.fromEntries([...referencedIds(data).versions].map((id) => versions.get(id) ?? { id, kind: '', mesh_id: '', tissue: undefined })
  .filter(({ kind, mesh_id }) => kind === 'simulated' || meshes.get(mesh_id)?.deleted !== false).map(({ id, tissue }) => [id, tissue ?? null]));
const checkTissue = (tissue?: TissueRecord): void => void (tissue?.tumors.every((id) => meshes.has(id)) === false && invalid('This case has no such mesh.', 'tissue.tumors'));
/** Whether a stored version says the same of the tumors. What was reconstructed needs no record. */
const sameTissue = (version: StoredVersion, tissue?: TissueRecord): boolean =>
  (version.kind === 'simulated' ? JSON.stringify(version.tissue) === JSON.stringify(tissue) : !tissue || (tissue.scale === 1 && !tissue.other && tissue.tumors.every((id) => id === version.mesh_id)));

interface VersionMeta { kind: string; label: string; plan_id: string | null; parent_version_id: string; base_version_id?: string | null; made_from_version_id?: string; tissue?: TissueRecord }
const routes = {
  createMesh(meta: { name: string; structure: string; group?: string; origin: string; plan_id: string | null; parent_mesh_id: string | null; label: string; made_from_version_id?: string; tissue?: TissueRecord }, geometry: unknown, by: string): Mesh {
    if (!meta.plan_id || !plans.has(meta.plan_id)) invalid('This case has no such plan.', 'plan_id');
    if (meta.parent_mesh_id && !meshes.has(meta.parent_mesh_id)) invalid('This case has no such mesh.', 'parent_mesh_id');
    checkTissue(meta.tissue);
    const [id, versionId] = [nextId('M'), nextId('V')];
    versions.set(versionId, { id: versionId, mesh_id: id, number: 1, kind: 'simulated', label: meta.label, plan_id: meta.plan_id, parent_version_id: null, shape: nameOf(geometry), by, at: stamp(), tissue: meta.tissue, cut: state.older ? forgetBuild(cutFrom(undefined, meta.parent_mesh_id)) : cutFrom(versions.get(meta.made_from_version_id ?? ''), meta.parent_mesh_id) });
    meshes.set(id, { id, plan_id: meta.plan_id, parent_mesh_id: meta.parent_mesh_id, name: meta.name, structure: meta.structure, group: meta.group ?? 'Group', origin: meta.origin, original: versionId, current: versionId, updated: stamp(), deleted: false });
    return present(meshes.get(id)!);
  },
  addVersion(id: string, meta: VersionMeta, geometry: unknown, by: string): MeshVersion {
    const mesh = meshOf(id);
    const edited = meta.kind === 'edited';
    if (!edited && (!meta.plan_id || !plans.has(meta.plan_id))) invalid('This case has no such plan.', 'plan_id');
    if (versions.get(meta.parent_version_id)?.mesh_id !== id) invalid('This mesh has no such version.', 'parent_version_id');
    checkTissue(meta.tissue);
    if (meta.made_from_version_id && mesh.origin !== 'simulation') invalid('Only an object that a plan makes is cut from a surface.', 'made_from_version_id');
    if (edited && meta.tissue) invalid('Only a surface that a plan has made says what it is made of.', 'tissue');
    if (edited) refuseStale(mesh, meta.base_version_id);
    const own = ofMesh(id);
    const shape = nameOf(geometry);
    const from = versions.get(meta.made_from_version_id ?? '');
    const cut = mesh.origin === 'simulation' && !state.older ? (from ? cutFrom(from, null) : cutOf(versions.get(meta.parent_version_id)!)) : undefined;
    // The same shape that was cut elsewhere is another version.
    let version = own.find((v) => v.shape === shape && (edited ? v.kind !== 'simulated' : sameTissue(v, meta.tissue)) && JSON.stringify(cut && cutOf(v)) === JSON.stringify(cut));
    if (!version) {
      const at = stamp();
      version = { id: nextId('V'), mesh_id: id, number: Math.max(...own.map((v) => v.number)) + 1, kind: meta.kind, label: meta.label, plan_id: edited ? null : meta.plan_id, parent_version_id: meta.parent_version_id, shape, by, at, tissue: meta.tissue, cut };
      versions.set(version.id, version);
      mesh.updated = at;
    }
    if (edited) setCurrent(mesh, version.id);
    return presentVersion(version);
  },
  restore(id: string, versionId: string, base?: string | null): Mesh {
    const mesh = meshOf(id);
    refuseStale(mesh, base);
    if (versions.get(versionId)?.mesh_id !== id) invalid('This mesh has no such version.', 'version_id');
    if (versions.get(versionId)!.kind === 'simulated') refuse(409, 'simulated_version', 'This version shows a surgical step. Only the original and its corrections can be made current.');
    setCurrent(mesh, versionId);
    return present(mesh);
  },
  createPlan(body: { name: string; description?: string; approach?: string; data: PlanData; reference_series_id?: string }, by: string): Plan {
    refuseOther(body.reference_series_id);
    check(body.data);
    const plan: StoredPlan = { id: nextId('P'), name: body.name, description: body.description || null, approach: body.approach || null, revision: 1, preferred: false, data: structuredClone(body.data), by, made: [by] };
    plans.set(plan.id, plan);
    return presentPlan(plan, structuredClone(plan.data));
  },
  savePlan(id: string, body: { revision: number; name?: string; description?: string; approach?: string; is_preferred?: boolean; data?: PlanData; reference_series_id?: string }, by: string): Plan {
    const plan = planOf(id);
    if (body.data) refuseOther(body.reference_series_id);
    refuseOutdated(plan, body.revision, 'Load their version, or save yours as a branch.');
    if (body.data) check(body.data);
    // At most one plan is preferred. The others lose the mark without a new revision.
    if (body.is_preferred) for (const other of plans.values()) other.preferred = false;
    Object.assign(plan, {
      revision: plan.revision + 1, name: body.name ?? plan.name, description: body.description === undefined ? plan.description : body.description || null, approach: body.approach === undefined ? plan.approach : body.approach || null,
      preferred: body.is_preferred ?? plan.preferred, data: body.data ? structuredClone(body.data) : plan.data, made: [...plan.made, by],
    });
    return presentPlan(plan);
  },
  /** Its objects go with it, and the shapes its steps gave the anatomy, unless another plan shows them. */
  removePlan(id: string, seen = planOf(id).revision): void {
    refuseOutdated(planOf(id), seen, 'Look at their version before you delete it.');
    plans.delete(id);
    const used = inUse();
    for (const mesh of [...meshes.values()]) {
      const own = ofMesh(mesh.id);
      if (mesh.plan_id === id && !own.some((version) => used.has(version.id))) {
        meshes.delete(mesh.id);
        own.forEach((version) => versions.delete(version.id));
      } else own.filter((version) => version.plan_id === id && version.kind === 'simulated' && !used.has(version.id) && version.id !== mesh.original).forEach((version) => versions.delete(version.id));
    }
  },
};

export const server = {
  meshes, versions, plans, jobs, state, stamp,
  reset(): void {
    [meshes, versions, plans, jobs].forEach((stored) => stored.clear());
    Object.assign(state, { caseId: 'case', count: 0, time: 0, requests: [], saves: [], before: null, after: null, permission: 'edit', archived: false, role: 'surgeon', access: true, reference: null, images: { series: [], masks: [] }, lies: 0 });
  },
  mesh: (id: string): Mesh => present(meshes.get(id)!),
  /** As GET /cases/{id}/meshes?plan_id= lists them: the anatomy and what the plan owns */
  list: (planId: string | null): Mesh[] => [...meshes.values()].filter((m) => !m.deleted && (m.plan_id === null || m.plan_id === planId)).map(present),
  /** The name of the surface that is the reconstruction of a structure now */
  current: (id: string): string => versions.get(meshes.get(id)!.current)!.shape,
  /** A reconstruction of the case with its original version */
  anatomy(id: string, name: string): Mesh {
    versions.set(`${id}-v1`, { id: `${id}-v1`, mesh_id: id, number: 1, kind: 'original', label: 'Reconstruction', plan_id: null, parent_version_id: null, shape: id, by: ME.id, at: stamp(), built: state.lies });
    meshes.set(id, { id, plan_id: null, parent_mesh_id: null, name, structure: id, group: 'Group', origin: 'imaging', original: `${id}-v1`, current: `${id}-v1`, updated: stamp(), deleted: false });
    return present(meshes.get(id)!);
  },
  /** A job builds the surface again where the series lies now, and calls it "tumor@30" then. The same place gives the same surface. */
  build(id: string): void {
    const mesh = meshOf(id);
    const again = buildsOf(id).find(({ built }) => built === state.lies);
    if (again) return setCurrent(mesh, again.id);
    const version: StoredVersion = { id: nextId('V'), mesh_id: id, number: ofMesh(id).length + 1, kind: 'edited', label: 'Built again', plan_id: null, parent_version_id: mesh.current, shape: `${id}@${state.lies}`, by: ME.id, at: stamp(), built: state.lies };
    versions.set(version.id, version);
    setCurrent(mesh, version.id);
  },
  /** A request waits here until it is let through, before it reaches the server or before its answer comes back */
  hold(request: string, when: 'before' | 'after' = 'before'): { arrived: Promise<void>; release: (outcome?: Error) => void } {
    const arrived = Promise.withResolvers<void>();
    const released = Promise.withResolvers<Error | void>();
    state[when] = (name) => {
      if (name !== request) return undefined;
      state[when] = null;
      arrived.resolve();
      return released.promise;
    };
    return { arrived: arrived.promise, release: (outcome) => released.resolve(outcome) };
  },
};

/** The least that makes another version of a plan */
const lookedAround = (data: PlanData): PlanData => ({ ...data, viewpoints: [...data.viewpoints, { id: nextId('view'), name: 'Their view' } as PlanData['viewpoints'][number]] });
/** What another person does in the same case, in a browser of their own */
export const they = {
  correct: (id: string, shape: string): string => routes.addVersion(id, { kind: 'edited', label: 'Their correction', plan_id: null, parent_version_id: meshes.get(id)!.current }, { name: shape }, THEM.id).id,
  restore: (id: string, versionId: string): Mesh => routes.restore(id, versionId),
  reserve: (id: string, reserved = true): void => void Object.assign(meshes.get(id)!, { reserved, updated: stamp() }),
  removeMesh: (id: string): void => void Object.assign(meshes.get(id)!, { deleted: true, updated: stamp() }),
  save: (planId: string, change: (data: PlanData) => PlanData = lookedAround): Plan => routes.savePlan(planId, { revision: plans.get(planId)!.revision, data: change(structuredClone(plans.get(planId)!.data)) }, THEM.id),
  prefer: (planId: string): Plan => routes.savePlan(planId, { revision: plans.get(planId)!.revision, is_preferred: true }, THEM.id),
  removePlan: (planId: string): void => routes.removePlan(planId),
  createPlan: (name: string, data: PlanData): Plan => routes.createPlan({ name, data }, THEM.id),
};

async function ask<R>(request: string, answer: () => R): Promise<R> {
  state.requests.push(request);
  const lost = await state.before?.(request);
  if (lost instanceof Error) throw lost;
  const result = structuredClone(answer());
  const unheard = await state.after?.(request);
  if (unheard instanceof Error) throw unheard;
  return result;
}
const edit = <R>(request: string, answer: () => R): Promise<R> => ask(request, () => {
  mayEdit();
  return answer();
});
const caseRecord = () => (state.access ? { id: state.caseId, name: 'Case', permission: state.permission, status: state.archived ? 'archived' : 'active', reference_series_id: state.reference, region: null } : absent('case'));
const fake = {
  cases: {
    get: () => ask('GET /cases', caseRecord),
    jobs: async () => [],
    workspace: async () => ({}),
    saveWorkspace: async () => undefined,
    saveThumbnail: async () => undefined,
  },
  series: { list: async () => [...state.images.series], registrations: async () => [] },
  segmentations: { list: async () => [...state.images.masks] },
  tractograms: { list: async () => [] },
  system: { structures: async () => [], capabilities: async () => ({}) },
  jobs: { get: (id: string) => ask(`GET /jobs/${id}`, () => jobs.get(id) ?? absent('job')) },
  meshes: {
    list: (_case: string, planId?: string) => ask('GET /meshes', () => server.list(planId ? planOf(planId).id : null)),
    get: (id: string) => ask(`GET /meshes/${id}`, () => present(meshOf(id))),
    update: (id: string, { owner_only, ...body }: { name?: string; group?: string; owner_only?: boolean; review_status?: 'approved' | 'unreviewed' }) => edit(`PATCH /meshes/${id}`, () => {
      refuseReserved(meshOf(id));
      return present(Object.assign(meshOf(id), body, owner_only !== undefined && { reserved: owner_only }, { updated: stamp() }));
    }),
    versions: (id: string) => ask(`GET /meshes/${id}/versions`, () => [...versions.values()].filter((version) => version.mesh_id === meshOf(id).id).reverse().map(presentVersion)),
    create: (_case: string, meta: Parameters<typeof routes.createMesh>[0], geometry: unknown) => edit('POST /meshes', () => routes.createMesh(meta, geometry, ME.id)),
    addVersion: (id: string, meta: VersionMeta, geometry: unknown) => edit(`POST /meshes/${id}/versions`, () => {
      if (meta.kind === 'edited') refuseReserved(meshOf(id));
      return routes.addVersion(id, meta, geometry, ME.id);
    }),
    restore: (id: string, versionId: string, base?: string) => edit(`POST /meshes/${id}/restore`, () => {
      refuseReserved(meshOf(id));
      return routes.restore(id, versionId, base);
    }),
  },
  plans: {
    list: () => ask('GET /plans', () => [...plans.values()].map((plan) => presentPlan(plan))),
    get: (id: string, reference?: string | null) => ask(`GET /plans/${id}`, () => {
      refuseOther(reference);
      return { ...presentPlan(planOf(id), planOf(id).data), tissue: tissueOf(planOf(id).data) };
    }),
    create: (_case: string, body: Parameters<typeof routes.createPlan>[0]) => edit('POST /plans', () => routes.createPlan(body, ME.id)),
    save(id: string, body: Parameters<typeof routes.savePlan>[1]) {
      state.saves.push({ ...body });
      return edit(`PUT /plans/${id}`, () => routes.savePlan(id, body, ME.id));
    },
    remove: (id: string, revision: number) => edit(`DELETE /plans/${id}`, () => routes.removePlan(id, revision)),
    duplicate: (id: string, name: string) => edit(`POST /plans/${id}/duplicate`, () => routes.createPlan({ name, data: planOf(id).data }, ME.id)),
    /** What a version had in it is not kept here. Only the new revision counts. */
    restore: (id: string, _revision: number) => edit(`POST /plans/${id}/restore`, () => routes.savePlan(id, { revision: planOf(id).revision }, ME.id)),
    versions: (id: string) => ask(`GET /plans/${id}/versions`, () => planOf(id).made.map((by, i) => ({ revision: i + 1, created_at: '', created_by: personOf(by), stage_count: 1 })).reverse()),
  },
};
/** As the one of the client, which would ask the real server */
async function waitForJob(id: string, onUpdate?: (job: Job) => void): Promise<Job> {
  for (let failures = 0; ; ) {
    try {
      const job = await fake.jobs.get(id);
      failures = 0;
      onUpdate?.(job);
      if (job.status !== 'queued' && job.status !== 'running') return job;
    } catch (error) {
      if ((error as { status?: number }).status !== 0 || ++failures > 10) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
/** The client with the stand-in in place of the requests */
export function withStandIn<Client extends { ApiError: unknown }>(client: Client): Client & { api: typeof fake } {
  RefusalType = client.ApiError as Refusal;
  return { ...client, api: fake, waitForJob };
}

// ---------------------------------------------------------------- the window

/** Surfaces in memory, by version: the name each was made with */
export const memory = new Map<string, unknown>();
const quiet = { subscribe: () => () => undefined };
const opened = {
  signal: new AbortController().signal,
  gpu: { software: false },
  graphics: quiet,
  images: { ...quiet, forget: () => undefined, place: () => undefined },
  masks: { ...quiet, forget: () => undefined, place: () => undefined, remove: () => undefined, load: async () => undefined, isLoaded: () => false, arriving: () => false },
  meshes: {
    ...quiet,
    put: async (id: string, data: unknown) => void memory.set(id, data),
    exact: (id: string) => memory.get(id) ?? null,
    peek: (id: string) => memory.get(id) ?? null,
    rename(from: string, to: string): void {
      if (memory.has(from)) memory.set(to, memory.get(from));
      memory.delete(from);
    },
    async data(id: string) {
      if (!memory.has(id)) throw new Error('This surface is no longer in memory. Reload the page.');
      return memory.get(id);
    },
    // What is not in memory is read from the server, and is there from then on.
    async load({ id }: { id: string }) {
      if (!memory.has(id)) memory.set(id, shape((versions.get(id) ?? absent('mesh version')).shape));
      return memory.get(id);
    },
    release: () => undefined,
  },
  background: { encode: async (data: unknown) => new TextEncoder().encode(nameIn(data)) },
  geometry: {},
};
/** The session of the workstation with the stand-in for surfaces */
export const withStandInSession = <Module extends object>(module: Module) => ({ ...module, hasSession: () => true, openSession: () => opened, closeSession: () => undefined, session: () => opened });

export interface Question { title: string; body?: unknown; confirmLabel: string }
/** The questions that were asked, and the answer the user gives */
export const asked = { answer: false as boolean | ((question: Question) => boolean | Promise<boolean>), requests: [] as Question[] };
/** What was said in messages, as `kind: title (description)` */
export const said: string[] = [];
const say = (kind: string) => (title: string, more?: string | Error | { description?: string }): void => {
  const description = more instanceof Error ? more.message : typeof more === 'string' ? more : more?.description;
  said.push(`${kind}: ${title}${description ? ` (${description})` : ''}`);
};
export const withStandInUser = <Module extends object>(module: Module) => ({
  ...module,
  toast: { info: say('info'), success: say('success'), warn: say('warn'), error: say('error') },
  confirm: async (question: Question, over?: AbortSignal) => {
    asked.requests.push(question);
    const answer = typeof asked.answer === 'function' ? asked.answer(question) : asked.answer;
    // It can close by itself before the user has answered.
    return over ? Promise.race([answer, new Promise<boolean>((resolve) => over.addEventListener('abort', () => resolve(false), { once: true }))]) : answer;
  },
});
export function resetStandIns(): void {
  server.reset();
  memory.clear();
  said.length = 0;
  Object.assign(asked, { answer: false, requests: [] });
}

export function shape(name: string): MeshData {
  const positions = Float32Array.from(name.padEnd(3 * Math.ceil(name.length / 3)), (letter) => letter.charCodeAt(0));
  return { positions, indices: new Uint32Array(3), name } as unknown as MeshData;
}
