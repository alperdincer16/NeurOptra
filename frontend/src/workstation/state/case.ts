/** What the server knows about the open case, plus meshes made here that are not stored yet. */
import { create } from 'zustand';
import { toast } from '@/components/ui';
import { api, ApiError, waitForJob } from '@/lib/api/client';
import { useAuth } from '@/lib/auth';
import { OWNER_DELETES, OWNER_ONLY } from '@/lib/labels';
import { maskEdits } from '../masks/edits';
import { refreshRows, removedHere } from '../masks/rows';
import { finalId } from './ids';
import type { Case, Job, Mesh, MeshVersion, Plan, Registration, Segmentation, Series, StructureInfo, SystemCapabilities, Tractogram } from '@/lib/api/types';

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
/** Counts how often a case was opened */
let opened = 0;
/** For what goes on after an answer: whether the case is still open that it began in. One that was left and opened again counts as another: the answer can be older than what is here. */
export function whileOpen(): () => boolean {
  const [id, times] = [useCase.getState().case?.id, opened];
  return () => useCase.getState().case?.id === id && opened === times;
}
/** The same for a task that cannot go on without its case: everything it would read then can belong to another one. */
export function withinCase(): () => void {
  const isOpen = whileOpen();
  return () => {
    if (!isOpen()) throw new Error('The case was closed in the meantime.');
  };
}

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
/** Whether a record belongs to the open case. An answer can arrive when another case is open by now, or none: it changes nothing there. */
export const ofOpenCase = ({ case_id }: { case_id: string }): boolean => case_id === useCase.getState().case?.id;

export { OWNER_ONLY };
/** Whether the owner of the case has kept a surface to themselves, and this person is somebody else. */
export const isReserved = (mesh: Mesh): boolean => mesh.owner_only && useCase.getState().case?.permission !== 'owner';
/** Why this person cannot delete a surface from the case. Null when they can. */
export const whyNotDelete = (mesh: Mesh): string | null =>
  isReserved(mesh) ? OWNER_ONLY : mesh.origin === 'imaging' && useCase.getState().case?.permission !== 'owner' ? OWNER_DELETES : null;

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
  const isOpen = whileOpen();
  let record: Case | null = null;
  try {
    record = await api.cases.get(caseId(), true);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
  }
  if (!isOpen()) return;
  // Its reference series stays the one that the images here lie by. Another one comes with the series, or the server could not tell that plans for it do not fit these.
  useCase.setState((s) => (record ? asOf({ ...record, reference_series_id: s.case!.reference_series_id }, givenRole, s) : { readOnly: true, ended: NO_ACCESS }));
}

/** Reads a case and shows it, unless it was left meanwhile (`signal`): another one can be open by then. */
export async function loadCase(id: string, role: string, signal?: AbortSignal): Promise<void> {
  // The case first: its reference series is never one that was chosen after the images were listed, see `checkAccess`.
  const record = await api.cases.get(id);
  const [series, segmentations, meshes, tractograms, registrations, plans, structures, system, jobs] = await Promise.all([
    api.series.list(id), api.segmentations.list(id), api.meshes.list(id), api.tractograms.list(id), api.series.registrations(id),
    api.plans.list(id), api.system.structures(), api.system.capabilities(), api.cases.jobs(id, true),
  ]);
  if (signal?.aborted) return;
  opened += 1;
  givenRole = role;
  useCase.setState({
    status: 'ready', error: null, case: record, role, readOnly: onlyView(record, role) !== null, ended: null,
    series, segmentations, meshes, tractograms, registrations, plans, structures, system, jobs,
  });
  const isOpen = whileOpen();
  for (const job of jobs) void track(job, isOpen).catch(() => undefined);
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** The session has ended, and the page waits out of sight. Resolves when somebody has signed in, or has given the page up. */
export const uncovered = (): Promise<void> => new Promise((resolve) => {
  const stop = useAuth.subscribe(({ covered }) => {
    if (covered) return;
    stop();
    resolve();
  });
});
/** Asks until the server answers, as long as the case is open and the same person is here. What it refuses is thrown. */
export async function untilAnswered<R>(isOpen: () => boolean, ask: () => Promise<R>, unanswered: (error: ApiError) => void = () => undefined): Promise<R | null> {
  const person = useAuth.getState().auth?.user?.id;
  for (let wait = 1000; ; wait = Math.min(wait * 2, 15_000)) {
    try {
      return await ask();
    } catch (error) {
      if (!isOpen()) return null;
      if (error instanceof ApiError && error.status === 401 && useAuth.getState().covered) {
        await uncovered();
        if (useAuth.getState().auth?.user?.id !== person || !isOpen()) return null;
        continue;
      }
      if (!(error instanceof ApiError) || (error.status !== 0 && error.status < 500)) throw error;
      unanswered(error);
    }
    await pause(wait);
  }
}
/** Jobs that have just ended, while what they have made is being read */
const ending = new Set<Job>();
/** Whether a surface comes from a job of this window that has just ended. */
export const isJustBuilt = (versionId: string): boolean => [...ending].some(({ kind, result }) => kind === 'mesh' && result?.mesh_version_id === versionId);

/**
 * Follows a job in the background and refreshes what it produced. Only the server knows how it ended: after an
 * interruption it is asked again. Gives the last that is known when another case was opened meanwhile. The jobs that
 * a case is opened with are followed for that time only (`isWanted`): who opens it again follows them again.
 */
export async function track(job: Job, isWanted: () => boolean = () => true): Promise<Job> {
  const isOpen = () => isWanted() && ofOpenCase(job);
  let last = job;
  const put = (next: Job) => {
    last = next;
    if (!isWanted()) throw new Error('This job is not followed any more.');
    if (ofOpenCase(job)) useCase.setState((s) => ({ jobs: [next, ...s.jobs.filter((j) => j.id !== next.id)] }));
  };
  // What has ended leaves the list. A failure stays there until it is dismissed.
  const leave = () => useCase.setState((s) => ({ jobs: s.jobs.filter((j) => j.id !== job.id) }));
  put(job);
  const done = await untilAnswered(isOpen, () => waitForJob(job.id, put)).catch((error: unknown) => {
    leave();
    throw error;
  });
  if (!done || !isOpen()) return last;
  if (done.status !== 'failed') leave();
  ending.add(done);
  let isSaid = false;
  try {
    await untilAnswered(isOpen, refreshImagery, ({ message }) => {
      if (!isSaid) toast.warn('The latest results are not shown yet', { description: `${message} They are loaded as soon as the server answers.` });
      isSaid = true;
    });
  } catch (error) {
    toast.error('The latest results could not be loaded', error);
  } finally {
    ending.delete(done);
  }
  return done;
}

/** Which stored plan is open. The plan says it itself (plan.ts). */
export const storedPlan: { id: () => string | null } = { id: () => null };
/**
 * The surfaces of the case and the objects of the open plan, whose place may not be the right one any more either. Somebody
 * can have deleted that plan. Its objects stay as they are known here then.
 */
async function listMeshes(id: string): Promise<Mesh[]> {
  const plan = storedPlan.id();
  try {
    return await api.meshes.list(id, plan ?? undefined);
  } catch (error) {
    if (!plan || !(error instanceof ApiError) || error.status !== 404) throw error;
    return api.meshes.list(id);
  }
}
/** Refreshes are counted: one that was asked for earlier and ends later knows less than what is here. */
let asked = 0;
let taken = 0;
/** Series, masks, surfaces and tracts; keeps meshes that only exist here, and what changed here in the segmentations while the lists were on their way. */
export async function refreshImagery(): Promise<void> {
  const id = caseId();
  const isOpen = whileOpen();
  const turn = ++asked;
  const record = await api.cases.get(id, true);
  const before = useCase.getState();
  const [series, segmentations, meshes, tractograms, registrations] = await Promise.all([
    api.series.list(id), api.segmentations.list(id), listMeshes(id), api.tractograms.list(id), api.series.registrations(id),
  ]);
  if (!isOpen() || turn < taken) return;
  taken = turn;
  const listed = new Map(meshes.map((mesh) => [mesh.id, mesh]));
  const deleted = useCase.getState().meshes.filter((mesh) => mesh.plan_id === null && !listed.has(mesh.id)).map((mesh) => `“${mesh.name}”`);
  useCase.setState((s) => {
    const rows = refreshRows(segmentations.filter((row) => !removedHere.has(row.id)), before.segmentations, s.segmentations, (row) => maskEdits.holds(row.id) && series.some(({ id: other }) => other === row.series_id));
    // What was deleted here while the list was on its way does not come back with it.
    const here = meshes.filter(({ id: other, plan_id }) => plan_id === null && (s.meshes.some((mesh) => mesh.id === other) || !before.meshes.some((mesh) => mesh.id === other)));
    return { ...asOf(record, s.role, s), series, segmentations: rows, tractograms, registrations, meshes: [...here, ...s.meshes.filter((mesh) => mesh.plan_id !== null).map((mesh) => listed.get(mesh.id) ?? mesh)] };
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
function reviewWith(mesh: Mesh, mask: Pick<Segmentation, 'review_status' | 'structure'> | undefined, outdated: boolean): Pick<Mesh, 'review_status' | 'changed_since_review' | 'reviewed_by' | 'reviewed_at'> {
  const none = { changed_since_review: false, reviewed_by: null, reviewed_at: null };
  if (outdated) return { ...none, review_status: 'unreviewed' };
  const status = mask?.review_status ?? 'unreviewed';
  // An approval says that the voxels are one structure. It says nothing about a surface that is called another one
  if (isBuilt(mesh)) return { ...none, review_status: status === 'approved' && (mask?.structure ?? mesh.structure) !== mesh.structure ? 'unreviewed' : status };
  if (mesh.reviewed_at) return { ...none, review_status: 'approved', reviewed_by: mesh.reviewed_by, reviewed_at: mesh.reviewed_at };
  return { ...none, review_status: 'unreviewed', changed_since_review: status !== 'unreviewed' };
}
/** A structure whose current surface becomes another one here. What was approved of the surface before does not hold for it. */
export function withSurface(mesh: Mesh, version: MeshVersion, mask = useCase.getState().segmentations.find(({ id }) => id === mesh.segmentation_id)): Mesh {
  const next = { ...mesh, current_version: version, reviewed_by: null, reviewed_at: null };
  return { ...next, ...(mesh.review_status && reviewWith(next, mask, mesh.outdated)) };
}
export const putSegmentation = (segmentation: Segmentation): void =>
  useCase.setState((s) => {
    if (!ofOpenCase(segmentation)) return s;
    const surface = s.meshes.find((mesh) => mesh.id === segmentation.mesh_id);
    const sameVoxels = s.segmentations.find((other) => other.id === segmentation.id)?.version === segmentation.version;
    // With other voxels this comes from the server, which has compared them with the current surface. With the same ones more can be known here.
    const outdated = !!surface && (sameVoxels ? surface.outdated : segmentation.mesh_outdated);
    const now = surface && { outdated, ...reviewWith(surface, segmentation, outdated) };
    const changed = now && Object.entries(now).some(([key, value]) => surface[key as keyof Mesh] !== value);
    return {
      segmentations: s.segmentations.some((other) => other.id === segmentation.id)
        ? s.segmentations.map((other) => (other.id === segmentation.id ? segmentation : other))
        : [...s.segmentations, segmentation],
      ...(changed && { meshes: s.meshes.map((mesh) => (mesh === surface ? { ...mesh, ...now } : mesh)) }),
    };
  });
export const putMesh = (mesh: Mesh): void =>
  useCase.setState((s) => (!ofOpenCase(mesh) ? s : { meshes: s.meshes.some((other) => other.id === mesh.id) ? s.meshes.map((other) => (other.id === mesh.id ? mesh : other)) : [...s.meshes, mesh] }));
/** The answer about a structure of the list. One that was deleted here while it was on its way does not come back with it. */
export const updateMesh = (mesh: Mesh): void => void (findMesh(mesh.id) && putMesh(mesh));
/** The plans that others have made, renamed, marked or deleted since the list was read. */
export async function refreshPlans(): Promise<void> {
  const isOpen = whileOpen();
  const before = new Set(useCase.getState().plans.map((plan) => plan.id));
  const listed = await api.plans.list(caseId());
  if (!isOpen()) return;
  useCase.setState((s) => {
    const known = new Map(s.plans.map((plan) => [plan.id, plan]));
    // What was stored, made or deleted here while the list was on its way is newer.
    const newest = listed.filter((plan) => known.has(plan.id) || !before.has(plan.id)).map((plan) => (known.get(plan.id)?.revision ?? 0) > plan.revision ? known.get(plan.id)! : plan);
    const plans = [...newest, ...s.plans.filter((plan) => !before.has(plan.id) && !listed.some((other) => other.id === plan.id))];
    const marked = plans.find((plan) => plan.is_preferred && !listed.includes(plan));
    return { plans: marked ? plans.map((plan) => (plan === marked ? plan : { ...plan, is_preferred: false })) : plans };
  });
}
/** The answer about a plan of the list. One that was deleted here while it was on its way does not come back with it. */
export const updatePlan = (plan: Plan): void => void (useCase.getState().plans.some((other) => other.id === plan.id) && putPlan(plan));
/** What the server says about a plan, unless something newer is known here. At most one is preferred: when this one is, the others are not any more. */
export const putPlan = (plan: Plan): void =>
  useCase.setState((s) => {
    if (!ofOpenCase(plan) || (s.plans.find((other) => other.id === plan.id)?.revision ?? 0) > plan.revision) return s;
    const header = { ...plan, data: null };
    const others = plan.is_preferred ? s.plans.map((other) => ({ ...other, is_preferred: false })) : s.plans;
    return { plans: others.some((other) => other.id === plan.id) ? others.map((other) => (other.id === plan.id ? header : other)) : [...others, header] };
  });
