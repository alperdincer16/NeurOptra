/** Resources that several components read. The key is the path, so a whole case can be dropped by prefix. */
import { request } from './api/client';
import type * as T from './api/types';
import type { Query } from './resource';

const get = <R>(path: string): Query<R> => ({
  key: path,
  load: async (background) => (await request(path, { background })).json() as Promise<R>,
});

function search(params: object): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  }
  const text = query.toString();
  return text && `?${text}`;
}

export const queries = {
  cases: (q: T.CaseQuery) => get<T.Page<T.Case>>(`/cases${search(q)}`),
  /** What the cases with this status hold, for the filters beside their list */
  facets: (status: NonNullable<T.CaseQuery['status']>) => get<T.CaseFacets>(`/cases/facets${search({ status })}`),
  case: (id: string) => get<T.Case>(`/cases/${id}`),
  /** Newest first. */
  jobs: (caseId: string) => get<T.Job[]>(`/cases/${caseId}/jobs`),
  activeJobs: (caseId: string) => get<T.Job[]>(`/cases/${caseId}/jobs?active=true`),
  series: (caseId: string) => get<T.Series[]>(`/cases/${caseId}/series`),
  registrations: (caseId: string) => get<T.Registration[]>(`/cases/${caseId}/registrations`),
  capabilities: (seriesId: string) => get<T.SegmentationCapability[]>(`/series/${seriesId}/segmentation-capabilities`),
  segmentations: (caseId: string) => get<T.Segmentation[]>(`/cases/${caseId}/segmentations`),
  meshes: (caseId: string) => get<T.Mesh[]>(`/cases/${caseId}/meshes`),
  tractograms: (caseId: string) => get<T.Tractogram[]>(`/cases/${caseId}/tractograms`),
  plans: (caseId: string) => get<T.Plan[]>(`/cases/${caseId}/plans`),
  shares: (caseId: string) => get<T.Share[]>(`/cases/${caseId}/shares`),
  comments: (caseId: string) => get<T.Comment[]>(`/cases/${caseId}/comments`),
  structures: () => get<T.StructureInfo[]>('/system/structures'),
  capabilitiesOfSystem: () => get<T.SystemCapabilities>('/system/capabilities'),
  storage: () => get<T.StorageUsage>('/account/storage'),
  sessions: () => get<T.SessionInfo[]>('/account/sessions'),
  institution: () => get<T.Institution>('/institution'),
  members: () => get<T.Member[]>('/institution/members'),
  invitations: () => get<T.Invitation[]>('/institution/invitations'),
};
