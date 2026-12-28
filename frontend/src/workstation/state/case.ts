/** What the server knows about the open case, plus meshes made here that are not stored yet. */
import { create } from 'zustand';
import { api, isJobActive, waitForJob } from '@/lib/api/client';
import { finalId } from './ids';
import type { Case, Job, Mesh, Plan, Registration, Segmentation, Series, StructureInfo, SystemCapabilities, Tractogram } from '@/lib/api/types';

export interface CaseState {
  status: 'loading' | 'ready' | 'error';
  error: string | null;
  case: Case | null;
  readOnly: boolean;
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
  status: 'loading', error: null, case: null, readOnly: true, series: [], segmentations: [], meshes: [], tractograms: [], registrations: [], plans: [],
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
export const findSeries = (id: string | null): Series | undefined => useCase.getState().series.find((series) => series.id === id);

export async function loadCase(id: string, role: string): Promise<void> {
  const [record, series, segmentations, meshes, tractograms, registrations, plans, structures, system, jobs] = await Promise.all([
    api.cases.get(id), api.series.list(id), api.segmentations.list(id), api.meshes.list(id), api.tractograms.list(id), api.series.registrations(id),
    api.plans.list(id), api.system.structures(), api.system.capabilities(), api.cases.jobs(id, true),
  ]);
  useCase.setState({
    status: 'ready', error: null, case: record, readOnly: record.permission === 'view' || role === 'viewer' || record.status === 'archived',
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

/** Series, masks, surfaces and tracts; keeps meshes that only exist here. */
export async function refreshImagery(): Promise<void> {
  const id = caseId();
  const [record, series, segmentations, meshes, tractograms, registrations] = await Promise.all([
    api.cases.get(id, true), api.series.list(id), api.segmentations.list(id), api.meshes.list(id), api.tractograms.list(id), api.series.registrations(id),
  ]);
  useCase.setState((s) => {
    const known = new Set(meshes.map((mesh) => mesh.id));
    return { case: record, series, segmentations, tractograms, registrations, meshes: [...meshes, ...s.meshes.filter((mesh) => mesh.plan_id !== null && !known.has(mesh.id))] };
  });
}

export const putSegmentation = (segmentation: Segmentation): void =>
  useCase.setState((s) => ({
    segmentations: s.segmentations.some((other) => other.id === segmentation.id)
      ? s.segmentations.map((other) => (other.id === segmentation.id ? segmentation : other))
      : [...s.segmentations, segmentation],
  }));
export const putMesh = (mesh: Mesh): void =>
  useCase.setState((s) => ({ meshes: s.meshes.some((other) => other.id === mesh.id) ? s.meshes.map((other) => (other.id === mesh.id ? mesh : other)) : [...s.meshes, mesh] }));
export const putPlan = (plan: Plan): void =>
  useCase.setState((s) => {
    const header = { ...plan, data: null };
    return { plans: s.plans.some((other) => other.id === plan.id) ? s.plans.map((other) => (other.id === plan.id ? header : other)) : [...s.plans, header] };
  });
