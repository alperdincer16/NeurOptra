/** What the server knows about the open case, plus meshes made here that are not stored yet. */
import { create } from 'zustand';
import { toast } from '@/components/ui';
import { api, ApiError, isJobActive, waitForJob } from '@/lib/api/client';
import { maskEdits } from '../masks/edits';
import { refreshRows, removedHere } from '../masks/rows';
import { finalId } from './ids';
import type { Case, Job, Mesh, MeshVersion, Plan, Registration, ReviewStatus, Segmentation, Series, StructureInfo, SystemCapabilities, Tractogram } from '@/lib/api/types';

export interface CaseState {
  status: 'loading' | 'ready' | 'error';
  error: string | null;
  case: Case | null;
  /** Role of the person in the institution, as far as this window knows */
  role: string;
  readOnly: boolean;
  /** Why the case can only be viewed since it was opened. Null while it can be changed, and when it never could. */
  ended: string | null;
  series: Series[];
  segmentations: Segmentation[];
  meshes: Mesh[];
  tractograms: Tractogram[];
  registrations: Registration[];
  /** Without their data */
  plans: Plan[];
  structures: StructureInfo[];
  system: SystemCapabilities | null;
  jobs: Job[];
}

const EMPTY: CaseState = {
  status: 'loading', error: null, case: null, role: '', readOnly: true, ended: null, series: [], segmentations: [], meshes: [], tractograms: [], registrations: [], plans: [],
  structures: [], system: null, jobs: [],
};

export const useCase = create<CaseState>(() => EMPTY);
export const resetCase = (): void => useCase.setState(EMPTY, true);

export const caseId = (): string => {
  const id = useCase.getState().case?.id;
  if (!id) throw new Error('No case is open.');
  return id;
};
export const structureInfo = (key: string): StructureInfo | undefined => useCase.getState().structures.find((s) => s.key === key);
export const findMesh = (id: string): Mesh | undefined => useCase.getState().meshes.find((mesh) => mesh.id === finalId(id));
/** The structure from the images that a structure goes back to: itself, or the one that a step has cut it from. Undefined where that is unknown. */
export function fromImages(mesh: Mesh): Mesh | undefined {
  let root: Mesh | undefined = mesh;
  while (root?.origin === 'simulation') root = findMesh(root.parent_mesh_id ?? '');
  return root;
}
export const findSeries = (id: string | null): Series | undefined => useCase.getState().series.find((series) => series.id === id);

export const OWNER_ONLY = 'Only the owner of the case may change this surface.';
/** Whether the owner of the case has kept a surface to themselves, and this person is somebody else. */
export const isReserved = (mesh: Mesh): boolean => mesh.owner_only && useCase.getState().case?.permission !== 'owner';

/** Why a person can only view a case, in the words the server uses when it refuses a change. Null when they can change it. */
export function onlyView(record: Pick<Case, 'permission' | 'status'>, role: string): string | null {
  if (role === 'viewer') return 'Your role allows viewing cases, not changing them. Ask an administrator for another role.';
  if (record.permission === 'view') return 'This case is shared with you for viewing only. Ask its owner for permission to edit.';
  if (record.status === 'archived') return 'This case is archived. Move it back to active to change it.';
  return null;
}
const NO_ACCESS = 'You no longer have access to this case.';
/** The case as the server has it now, and what follows for the person. Both can change while the case is open. */
const asOf = (record: Case, role: string, { readOnly, ended }: Pick<CaseState, 'readOnly' | 'ended'>): Pick<CaseState, 'case' | 'role' | 'readOnly' | 'ended'> => {
  const why = onlyView(record, role);
  return { case: record, role, readOnly: why !== null, ended: why === null || (readOnly && ended === null) ? null : why };
};

/** The role the case was opened with. A refusal can have taught another one since. */
let givenRole = '';
/** Takes over what a refusal says about the person's access. False when a change was refused for another reason. */
export function takeRefusal({ code }: ApiError): boolean {
  const { case: record, role } = useCase.getState();
  const known: [Partial<Case>, string] | null =
    code === 'read_only_role' ? [{}, 'viewer'] : code === 'view_only' ? [{ permission: 'view' }, role] : code === 'case_archived' ? [{ status: 'archived' }, role] : null;
  if (!record || !known) return false;
  useCase.setState((s) => asOf({ ...record, ...known[0] }, known[1], s));
  return true;
}
/**
 * Asks again what the person may do with the case. The answer does not contain their role: when a
 * refusal has said that it changed, only the next change shows whether that still holds.
 */
export async function checkAccess(): Promise<void> {
  const id = caseId();
  let record: Case | null = null;
  try {
    record = await api.cases.get(id, true);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
  }
  if (useCase.getState().case?.id !== id) return;
  useCase.setState((s) => (record ? asOf(record, givenRole, s) : { readOnly: true, ended: NO_ACCESS }));
}

export async function loadCase(id: string, role: string): Promise<void> {
  const [record, series, segmentations, meshes, tractograms, registrations, plans, structures, system, jobs] = await Promise.all([
    api.cases.get(id), api.series.list(id), api.segmentations.list(id), api.meshes.list(id), api.tractograms.list(id), api.series.registrations(id),
    api.plans.list(id), api.system.structures(), api.system.capabilities(), api.cases.jobs(id, true),
  ]);
  givenRole = role;
  useCase.setState({
    status: 'ready', error: null, case: record, role, readOnly: onlyView(record, role) !== null, ended: null,
    series, segmentations, meshes, tractograms, registrations, plans, structures, system, jobs,
  });
  for (const job of jobs) void track(job);
}

const listeners = new Set<(job: Job) => void>();
/** Called once for every job that ends while the workstation is open. */
export function onJobEnd(listener: (job: Job) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Follows a job in the background and refreshes what it produced. */
export async function track(job: Job): Promise<Job> {
  const put = (next: Job) => useCase.setState((s) => ({ jobs: [next, ...s.jobs.filter((j) => j.id !== next.id)] }));
  put(job);
  const open = useCase.getState().case?.id;
  const done = await waitForJob(job.id, put);
  if (useCase.getState().case?.id !== open) return done;
  await refreshImagery();
  useCase.setState((s) => ({ jobs: s.jobs.filter((j) => isJobActive(j) || j.id === done.id || j.status === 'failed') }));
  listeners.forEach((listener) => listener(done));
  return done;
}

/** Refreshes are counted: one that was asked for earlier and ends later knows less than what is here. */
let asked = 0;
let taken = 0;
/** Series, masks, surfaces and tracts; keeps meshes that only exist here, and what changed here in the segmentations while the lists were on their way. */
export async function refreshImagery(): Promise<void> {
  const id = caseId();
  const turn = ++asked;
  const before = useCase.getState();
  const [record, series, segmentations, meshes, tractograms, registrations] = await Promise.all([
    api.cases.get(id, true), api.series.list(id), api.segmentations.list(id), api.meshes.list(id), api.tractograms.list(id), api.series.registrations(id),
  ]);
  if (useCase.getState().case?.id !== id || turn < taken) return;
  taken = turn;
  const listed = new Set(meshes.map((mesh) => mesh.id));
  const deleted = useCase.getState().meshes.filter((mesh) => mesh.plan_id === null && !listed.has(mesh.id)).map((mesh) => `“${mesh.name}”`);
  useCase.setState((s) => {
    const rows = refreshRows(segmentations.filter((row) => !removedHere.has(row.id)), before.segmentations, s.segmentations, (row) => maskEdits.holds(row.id) && series.some(({ id: other }) => other === row.series_id));
    // What was deleted here while the list was on its way does not come back with it.
    const here = meshes.filter(({ id: other }) => s.meshes.some((mesh) => mesh.id === other) || !before.meshes.some((mesh) => mesh.id === other));
    return { ...asOf(record, s.role, s), series, segmentations: rows, tractograms, registrations, meshes: [...here, ...s.meshes.filter((mesh) => mesh.plan_id !== null && !listed.has(mesh.id))] };
  });
  // The person's own deletions have left the list before this.
  if (deleted.length) toast.warn(`${deleted.join(', ')} ${deleted.length > 1 ? 'were' : 'was'} deleted from the case`, { description: `The plan goes on without ${deleted.length > 1 ? 'them' : 'it'}.`, durationMs: 12_000 });
}

/** Whether the current surface of a structure was built from its segmentation, and nobody has corrected it since. */
export const isBuilt = ({ origin, original_version, current_version: { id, quality } }: Mesh): boolean =>
  (origin === 'imaging' && id === original_version.id) || !!(quality?.built_from || quality?.algorithm);
/**
 * The review of the current surface of a structure, from that of its segmentation. A surface that was built from a mask is
 * reviewed with it, one that a person corrected since has a review of its own. The server says the same.
 */
function reviewWith(mesh: Mesh, mask: ReviewStatus, outdated: boolean): Pick<Mesh, 'review_status' | 'changed_since_review' | 'reviewed_by' | 'reviewed_at'> {
  const none = { changed_since_review: false, reviewed_by: null, reviewed_at: null };
  if (outdated) return { ...none, review_status: 'unreviewed' };
  if (isBuilt(mesh)) return { ...none, review_status: mask };
  if (mesh.reviewed_at) return { ...none, review_status: 'approved', reviewed_by: mesh.reviewed_by, reviewed_at: mesh.reviewed_at };
  return { ...none, review_status: 'unreviewed', changed_since_review: mask !== 'unreviewed' };
}
/** A structure whose current surface becomes another one here. What was approved of the surface before does not hold for it. */
export function withSurface(mesh: Mesh, version: MeshVersion, mask = useCase.getState().segmentations.find(({ id }) => id === mesh.segmentation_id)): Mesh {
  const next = { ...mesh, current_version: version, reviewed_by: null, reviewed_at: null };
  return { ...next, ...(mesh.review_status && reviewWith(next, mask?.review_status ?? 'unreviewed', mesh.outdated)) };
}
export const putSegmentation = (segmentation: Segmentation): void =>
  useCase.setState((s) => {
    const surface = s.meshes.find((mesh) => mesh.id === segmentation.mesh_id);
    const sameVoxels = s.segmentations.find((other) => other.id === segmentation.id)?.version === segmentation.version;
    // The segmentation knows this of the surface that was built last. An earlier one that was chosen again stays out of date.
    const outdated = segmentation.mesh_outdated || (sameVoxels && !!surface?.outdated);
    const now = surface && { outdated, ...reviewWith(surface, segmentation.review_status, outdated) };
    const changed = now && Object.entries(now).some(([key, value]) => surface[key as keyof Mesh] !== value);
    return {
      segmentations: s.segmentations.some((other) => other.id === segmentation.id)
        ? s.segmentations.map((other) => (other.id === segmentation.id ? segmentation : other))
        : [...s.segmentations, segmentation],
      ...(changed && { meshes: s.meshes.map((mesh) => (mesh === surface ? { ...mesh, ...now } : mesh)) }),
    };
  });
export const putMesh = (mesh: Mesh): void =>
  useCase.setState((s) => ({ meshes: s.meshes.some((other) => other.id === mesh.id) ? s.meshes.map((other) => (other.id === mesh.id ? mesh : other)) : [...s.meshes, mesh] }));
/** The plans that others have made, renamed, marked or deleted since the list was read. */
export async function refreshPlans(): Promise<void> {
  const id = caseId();
  const before = new Set(useCase.getState().plans.map((plan) => plan.id));
  const listed = await api.plans.list(id);
  if (useCase.getState().case?.id !== id) return;
  useCase.setState((s) => {
    const known = new Map(s.plans.map((plan) => [plan.id, plan]));
    // What was stored, made or deleted here while the list was on its way is newer.
    const newest = listed.filter((plan) => known.has(plan.id) || !before.has(plan.id)).map((plan) => (known.get(plan.id)?.revision ?? 0) > plan.revision ? known.get(plan.id)! : plan);
    const plans = [...newest, ...s.plans.filter((plan) => !before.has(plan.id) && !listed.some((other) => other.id === plan.id))];
    const marked = plans.find((plan) => plan.is_preferred && !listed.includes(plan));
    return { plans: marked ? plans.map((plan) => (plan === marked ? plan : { ...plan, is_preferred: false })) : plans };
  });
}
/** What the server says about a plan. At most one is preferred: when this one is, the others are not any more. */
export const putPlan = (plan: Plan): void =>
  useCase.setState((s) => {
    const header = { ...plan, data: null };
    const others = plan.is_preferred ? s.plans.map((other) => ({ ...other, is_preferred: false })) : s.plans;
    return { plans: others.some((other) => other.id === plan.id) ? others.map((other) => (other.id === plan.id ? header : other)) : [...others, header] };
  });
