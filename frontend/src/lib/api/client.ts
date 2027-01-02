/**
 * HTTP client for the NeurOptra API (docs/API.md).
 *
 * Authentication is an HttpOnly session cookie that this code never sees. The
 * per-session CSRF token is kept in memory only and sent with every request that
 * changes state. Patient data is never written to localStorage or IndexedDB.
 */
import type * as T from './types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fields: { field: string; message: string }[];
  readonly body: unknown;
  constructor(status: number, code: string, message: string, fields: { field: string; message: string }[] = [], body: unknown = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.fields = fields;
    this.body = body;
  }
}

/** How often this page has stored the picture of a case. The date of the case does not change with it, so its address has to. */
const pictures = new Map<string, number>();

let csrfToken: string | null = null;
export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

type SessionLostListener = (code: 'session_expired' | 'not_authenticated') => void;
const sessionLostListeners = new Set<SessionLostListener>();
export function onSessionLost(listener: SessionLostListener): () => void {
  sessionLostListeners.add(listener);
  return () => sessionLostListeners.delete(listener);
}

type SecondFactorListener = () => void;
const secondFactorListeners = new Set<SecondFactorListener>();
/** Called when a request is refused because the session now needs a second factor. */
export function onSecondFactorNeeded(listener: SecondFactorListener): () => void {
  secondFactorListeners.add(listener);
  return () => secondFactorListeners.delete(listener);
}

type ActivityListener = () => void;
const activityListeners = new Set<ActivityListener>();
/** Called after every successful foreground request, i.e. whenever the server extended the session. */
export function onSessionActivity(listener: ActivityListener): () => void {
  activityListeners.add(listener);
  return () => activityListeners.delete(listener);
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  json?: unknown;
  body?: BodyInit;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Polling: must not keep an unattended session alive. */
  background?: boolean;
  /** Finishes even if the page is closed meanwhile; the browser allows 64 KB for this */
  keepalive?: boolean;
}

async function toApiError(response: Response): Promise<ApiError> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // Not JSON, e.g. a proxy error page.
  }
  const b = (body ?? {}) as { detail?: unknown; code?: string; errors?: { field: string; message: string }[] };
  const message =
    typeof b.detail === 'string'
      ? b.detail
      : response.status >= 500
        ? 'The server could not complete the request. Try again, and check the server log if it keeps failing.'
        : `Request failed (${response.status}).`;
  return new ApiError(response.status, b.code ?? `http_${response.status}`, message, b.errors ?? [], body);
}

const SECOND_TRY_MS = 500;
/** A failure that the API itself did not report: something in between could not reach it, or lost the connection. */
const unanswered = (response: Response): boolean => response.status >= 500 && !response.headers.get('Content-Type')?.includes('json');
/**
 * A request that only reads is sent once more when it got no answer, so that one lost connection does not
 * leave a surface or an image missing. A request that changes something never is: it may have arrived.
 */
async function exchange(url: string, init: RequestInit): Promise<Response> {
  if (init.method !== 'GET') return fetch(url, init);
  const response = await fetch(url, init).catch((error: unknown) => {
    if (init.signal?.aborted) throw error;
    return null;
  });
  if (response && !unanswered(response)) return response;
  await new Promise((resolve) => setTimeout(resolve, SECOND_TRY_MS));
  return fetch(url, init);
}

export async function request(path: string, options: RequestOptions = {}): Promise<Response> {
  const method = options.method ?? 'GET';
  const headers = new Headers(options.headers);
  let body = options.body;
  if (options.json !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(options.json);
  }
  if (method !== 'GET' && csrfToken) headers.set('X-CSRF-Token', csrfToken);
  if (options.background) headers.set('X-Background', '1');

  let response: Response;
  try {
    response = await exchange(`/api${path}`, { method, headers, body, signal: options.signal, keepalive: options.keepalive, credentials: 'same-origin', cache: 'no-store' });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError(0, 'network_error', 'The server cannot be reached. Check the connection.');
  }
  if (!response.ok) {
    const error = await toApiError(response);
    if (error.status === 401 && (error.code === 'session_expired' || error.code === 'not_authenticated')) {
      sessionLostListeners.forEach((listener) => listener(error.code as 'session_expired' | 'not_authenticated'));
    } else if (error.status === 401 && error.code.startsWith('mfa_')) {
      secondFactorListeners.forEach((listener) => listener());
    }
    throw error;
  }
  if (!options.background) activityListeners.forEach((listener) => listener());
  return response;
}

async function json<R>(path: string, options?: RequestOptions): Promise<R> {
  const response = await request(path, options);
  return (response.status === 204 ? undefined : await response.json()) as R;
}
const post = <R>(path: string, body?: unknown) => json<R>(path, { method: 'POST', json: body ?? {} });
const patch = <R>(path: string, body: unknown) => json<R>(path, { method: 'PATCH', json: body });
const put = <R>(path: string, body: unknown) => json<R>(path, { method: 'PUT', json: body });
const del = (path: string) => json<void>(path, { method: 'DELETE' });

function query(params: object): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

/** Gzip using the platform's CompressionStream. */
export async function gzip(data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
export async function gunzip(data: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer> {
  return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

export interface DownloadedFile { blob: Blob; filename: string }
async function download(path: string, options?: RequestOptions): Promise<DownloadedFile> {
  const response = await request(path, options);
  const disposition = response.headers.get('Content-Disposition') ?? '';
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  const plain = /filename="?([^";]+)"?/i.exec(disposition)?.[1];
  return { blob: await response.blob(), filename: encoded ? decodeURIComponent(encoded) : (plain ?? 'download') };
}

export interface MeshCreateMeta {
  name: string;
  structure: string;
  group?: string;
  color: string;
  opacity?: number;
  origin: 'simulation' | 'imported';
  plan_id?: string | null;
  parent_mesh_id?: string | null;
  /** The version of that mesh that it was made from, which tells where it lies. Only for an object that a plan makes. */
  made_from_version_id?: string;
  label: string;
  /** Only for an object that a plan makes, like `tissue` of MeshVersionMeta. */
  tissue?: T.TissueRecord;
}
export interface MeshVersionMeta {
  kind: 'edited' | 'simulated';
  label: string;
  plan_id?: string | null;
  parent_version_id: string;
  /** The current version as far as the client knows. A correction is refused (409 version_conflict) when it is another one by now. */
  base_version_id?: string | null;
  /** As in MeshCreateMeta, for an object that is made again from another version. Left out, it lies where the parent version does. */
  made_from_version_id?: string;
  /** What a simulated version has of the tumors. The server keeps it in `quality.tissue`. */
  tissue?: T.TissueRecord;
}
async function meshForm(meta: MeshCreateMeta | MeshVersionMeta, npmg: Uint8Array): Promise<FormData> {
  const form = new FormData();
  form.append('meta', JSON.stringify(meta));
  form.append('geometry', new Blob([await gzip(npmg)], { type: 'application/gzip' }), 'geometry.npmg.gz');
  return form;
}

export const api = {
  auth: {
    session: (background = false) => json<T.AuthState>('/auth/session', { background }),
    register: (body: {
      email: string;
      password: string;
      full_name: string;
      account_type?: 'individual' | 'institutional';
      institution_name?: string;
      invite_token?: string;
      /** With an invitation for an account that uses a second factor */
      code?: string;
    }) => post<{ message: string }>('/auth/register', body),
    verifyEmail: (token: string) => post<{ message: string }>('/auth/verify-email', { token }),
    resendVerification: (email: string) => post<{ message: string }>('/auth/resend-verification', { email }),
    login: (email: string, password: string) => post<T.AuthState>('/auth/login', { email, password }),
    mfa: (code: string) => post<T.AuthState>('/auth/mfa', { code }),
    logout: () => post<void>('/auth/logout'),
    forgotPassword: (email: string) => post<{ message: string }>('/auth/forgot-password', { email }),
    resetPassword: (token: string, password: string) => post<{ message: string }>('/auth/reset-password', { token, password }),
    invitation: (token: string) =>
      json<{ email: string; institution_name: string; role: T.Role; expires_at: string; archived_retention_days: number | null }>(`/auth/invitations/${encodeURIComponent(token)}`),
    outbox: () => json<T.OutboxEmail[]>('/dev/outbox'),
  },

  account: {
    update: (body: { full_name?: string; title?: string | null; specialty?: string | null; affiliation?: string | null }) => patch<T.User>('/account', body),
    changePassword: (current_password: string, new_password: string) =>
      post<{ message: string }>('/account/password', { current_password, new_password }),
    /** The password is needed, except right after signing in where a second factor is required. */
    mfaSetup: (password?: string) =>
      post<{ secret: string; otpauth_uri: string; qr_svg: string }>('/account/mfa/setup', password === undefined ? undefined : { password }),
    mfaConfirm: (code: string) => post<{ recovery_codes: string[]; auth: T.AuthState }>('/account/mfa/confirm', { code }),
    mfaDisable: (password: string, code: string) => post<{ message: string }>('/account/mfa/disable', { password, code }),
    mfaRecoveryCodes: (code: string) => post<{ recovery_codes: string[] }>('/account/mfa/recovery-codes', { code }),
    sessions: () => json<T.SessionInfo[]>('/account/sessions'),
    revokeSession: (id: string) => del(`/account/sessions/${id}`),
    revokeOtherSessions: () => del('/account/sessions'),
    preferences: () => json<Record<string, unknown>>('/account/preferences'),
    savePreferences: (body: Record<string, unknown>) => put<Record<string, unknown>>('/account/preferences', body),
    storage: () => json<T.StorageUsage>('/account/storage'),
  },

  institution: {
    get: () => json<T.Institution>('/institution'),
    saveSettings: (settings: T.InstitutionSettings) => patch<T.Institution>('/institution/settings', settings),
    members: () => json<T.Member[]>('/institution/members'),
    updateMember: (id: string, body: { role?: T.Role; disabled?: boolean }) => patch<T.Member>(`/institution/members/${id}`, body),
    transferCases: (id: string, to_user_id: string) =>
      post<{ transferred: number }>(`/institution/members/${id}/transfer-cases`, { to_user_id }),
    resetSecondFactor: (id: string) => post<T.Member>(`/institution/members/${id}/reset-mfa`),
    invitations: () => json<T.Invitation[]>('/institution/invitations'),
    invite: (email: string, role: T.Role) => post<T.Invitation>('/institution/invitations', { email, role }),
    revokeInvitation: (id: string) => del(`/institution/invitations/${id}`),
    audit: (q: { action?: string; user_id?: string; before?: string; limit?: number } = {}) =>
      json<T.Page<T.AuditEntry>>(`/institution/audit${query(q)}`),
    verifyAudit: () => json<{ ok: boolean; checked: number; first_broken_id: string | null }>('/institution/audit/verify'),
    auditCsv: () => download('/institution/audit.csv'),
  },

  cases: {
    list: (q: T.CaseQuery = {}) => json<T.Page<T.Case>>(`/cases${query(q)}`),
    facets: (status?: T.CaseQuery['status']) => json<T.CaseFacets>(`/cases/facets${query({ status })}`),
    create: (body: T.CaseInput) => post<T.Case>('/cases', body),
    createSample: (sample: 'cranial' | 'spine') => post<{ case: T.Case; job: T.Job }>('/cases/sample', { sample }),
    get: (id: string, background = false) => json<T.Case>(`/cases/${id}`, { background }),
    update: (id: string, body: Partial<T.CaseInput> & { status?: T.Case['status']; reference_series_id?: string }) =>
      patch<T.Case>(`/cases/${id}`, body),
    remove: (id: string, confirm: string) => del(`/cases/${id}${query({ confirm })}`),
    duplicate: (id: string, body: { name?: string; case_identifier?: string; include_plans: boolean }) =>
      post<T.Case>(`/cases/${id}/duplicate`, body),
    thumbnailUrl: (c: Pick<T.Case, 'id' | 'updated_at'>) => `/api/cases/${c.id}/thumbnail?v=${encodeURIComponent(c.updated_at)}${pictures.has(c.id) ? `-${pictures.get(c.id)}` : ''}`,
    saveThumbnail: async (id: string, image: Blob) => {
      await json<void>(`/cases/${id}/thumbnail`, { method: 'PUT', body: image, headers: { 'Content-Type': image.type } });
      pictures.set(id, (pictures.get(id) ?? 0) + 1);
    },
    workspace: (id: string) => json<Record<string, unknown>>(`/cases/${id}/workspace`),
    saveWorkspace: (id: string, body: Record<string, unknown>) =>
      json<unknown>(`/cases/${id}/workspace`, { method: 'PUT', json: body, background: true, keepalive: JSON.stringify(body).length < 30_000 }),
    jobs: (id: string, active = false) => json<T.Job[]>(`/cases/${id}/jobs${query({ active: active || undefined })}`, { background: true }),
    audit: (id: string, q: { before?: string; limit?: number } = {}) => json<T.Page<T.AuditEntry>>(`/cases/${id}/audit${query(q)}`),
  },

  uploads: {
    create: (caseId: string, files: { name: string; size: number }[], options: T.UploadOptions) =>
      post<T.Upload>(`/cases/${caseId}/uploads`, { files, options }),
    get: (id: string) => json<T.Upload>(`/uploads/${id}`),
    putChunk: (id: string, fileId: string, index: number, chunk: Blob, signal?: AbortSignal) =>
      json<void>(`/uploads/${id}/files/${fileId}/chunks/${index}`, {
        method: 'PUT',
        body: chunk,
        headers: { 'Content-Type': 'application/octet-stream' },
        signal,
      }),
    complete: (id: string) => post<T.Job>(`/uploads/${id}/complete`),
    abort: (id: string) => del(`/uploads/${id}`),
  },

  jobs: {
    get: (id: string) => json<T.Job>(`/jobs/${id}`, { background: true }),
    cancel: (id: string) => post<T.Job>(`/jobs/${id}/cancel`),
  },

  series: {
    list: (caseId: string) => json<T.Series[]>(`/cases/${caseId}/series`),
    get: (id: string) => json<T.Series>(`/series/${id}`),
    update: (id: string, body: { sequence?: T.Sequence; description?: string; window?: { center: number; width: number } }) =>
      patch<T.Series>(`/series/${id}`, body),
    remove: (id: string, cascade = false) => del(`/series/${id}${query({ cascade: cascade || undefined })}`),
    /** Streams the voxels into one buffer of the known size, so that large images show real progress. */
    volume: async (id: string, frame = 0, options: { signal?: AbortSignal; bytes?: number; onProgress?: (fraction: number) => void } = {}): Promise<ArrayBuffer> => {
      const response = await request(`/series/${id}/volume${query({ frame })}`, { signal: options.signal });
      if (!options.bytes || !response.body) return response.arrayBuffer();
      const target = new Uint8Array(options.bytes);
      const reader = response.body.getReader();
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (received + value.length > target.length) throw new ApiError(0, 'bad_volume', 'The image has a different size than announced.');
        target.set(value, received);
        received += value.length;
        options.onProgress?.(received / target.length);
      }
      if (received !== target.length) throw new ApiError(0, 'bad_volume', 'The image did not arrive completely. Load it again.');
      return target.buffer;
    },
    thumbnailUrl: (id: string) => `/api/series/${id}/thumbnail`,
    download: (id: string, format: 'nifti' | 'nrrd' | 'original') => download(`/series/${id}/download${query({ format })}`),
    register: (id: string, fixed_series_id: string, mode: T.Registration['mode']) =>
      post<T.Job>(`/series/${id}/register`, { fixed_series_id, mode }),
    registrations: (caseId: string) => json<T.Registration[]>(`/cases/${caseId}/registrations`),
    reviewRegistration: (id: string, status: 'accepted' | 'rejected') => patch<T.Registration>(`/registrations/${id}`, { status }),
    capabilities: (id: string) => json<T.SegmentationCapability[]>(`/series/${id}/segmentation-capabilities`),
  },

  segmentations: {
    list: (caseId: string) => json<T.Segmentation[]>(`/cases/${caseId}/segmentations`),
    get: (id: string) => json<T.Segmentation>(`/segmentations/${id}`),
    auto: (caseId: string, series_id: string, structures: string[], build_meshes = true) =>
      post<T.Job>(`/cases/${caseId}/segmentations/auto`, { series_id, structures, build_meshes }),
    /** With `origin_id`, a segmentation that was deleted, the new one keeps its method and its limitations. */
    create: (caseId: string, body: { series_id: string; name: string; structure: string; color?: string; origin_id?: string }) =>
      post<T.Segmentation>(`/cases/${caseId}/segmentations`, body),
    /** With `reviewed_version` and `reviewed_structure`, what the reviewer looked at, a review is refused (409) when one of them was changed since. */
    update: (id: string, body: { name?: string; structure?: string; color?: string; review_status?: T.ReviewStatus; reviewed_version?: number; reviewed_structure?: string }) =>
      patch<T.Segmentation>(`/segmentations/${id}`, body),
    /** With `version`, the deletion is refused (409) when somebody has stored something since. */
    remove: (id: string, version?: number) => del(`/segmentations/${id}${query({ version })}`),
    mask: async (id: string, version?: number, signal?: AbortSignal): Promise<Uint8Array> =>
      new Uint8Array(await (await request(`/segmentations/${id}/mask${query({ version })}`, { signal })).arrayBuffer()),
    saveMask: async (id: string, mask: Uint8Array, baseVersion: number, note?: string) =>
      json<T.Segmentation>(`/segmentations/${id}/mask`, {
        method: 'PUT',
        body: await gzip(mask),
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'gzip',
          'X-Base-Version': String(baseVersion),
          ...(note ? { 'X-Edit-Note': encodeURIComponent(note) } : {}),
        },
      }),
    duplicate: (id: string) => post<T.Segmentation>(`/segmentations/${id}/duplicate`),
    versions: (id: string) => json<T.SegmentationVersion[]>(`/segmentations/${id}/versions`),
    revert: (id: string, version: number) => post<T.Segmentation>(`/segmentations/${id}/revert`, { version }),
    buildMesh: (id: string, options: { smoothing?: 'none' | 'light' | 'standard'; max_deviation_mm?: number } = {}) =>
      post<T.Job>(`/segmentations/${id}/mesh`, options),
  },

  meshes: {
    list: (caseId: string, planId?: string) => json<T.Mesh[]>(`/cases/${caseId}/meshes${query({ plan_id: planId })}`),
    create: async (caseId: string, meta: MeshCreateMeta, npmg: Uint8Array) =>
      json<T.Mesh>(`/cases/${caseId}/meshes`, { method: 'POST', body: await meshForm(meta, npmg) }),
    /** A review is for a surface that a person has corrected. It needs `reviewed_version_id`, what the reviewer looked at, and is refused (409) when another version is current by now. */
    update: (id: string, body: { name?: string; structure?: string; group?: string; color?: string; opacity?: number; owner_only?: boolean; review_status?: 'approved' | 'unreviewed'; reviewed_version_id?: string }) =>
      patch<T.Mesh>(`/meshes/${id}`, body),
    remove: (id: string) => del(`/meshes/${id}`),
    get: (id: string) => json<T.Mesh>(`/meshes/${id}`),
    versions: (id: string) => json<T.MeshVersion[]>(`/meshes/${id}/versions`),
    addVersion: async (id: string, meta: MeshVersionMeta, npmg: Uint8Array) =>
      json<T.MeshVersion>(`/meshes/${id}/versions`, { method: 'POST', body: await meshForm(meta, npmg) }),
    /** `base_version_id` as in MeshVersionMeta. */
    restore: (id: string, version_id: string, base_version_id?: string) => post<T.Mesh>(`/meshes/${id}/restore`, { version_id, base_version_id }),
    geometry: async (versionId: string, lod: 0 | 1 = 0, signal?: AbortSignal): Promise<ArrayBuffer> =>
      (await request(`/mesh-versions/${versionId}/geometry${query({ lod })}`, { signal })).arrayBuffer(),
    voxelize: (id: string, body: { series_id: string; version_id?: string; name: string }) =>
      post<T.Segmentation>(`/meshes/${id}/voxelize`, body),
  },

  tractograms: {
    list: (caseId: string) => json<T.Tractogram[]>(`/cases/${caseId}/tractograms`),
    geometry: async (id: string, maxStreamlines = 20_000): Promise<ArrayBuffer> =>
      (await request(`/tractograms/${id}/geometry${query({ max_streamlines: maxStreamlines })}`)).arrayBuffer(),
    update: (id: string, body: { name?: string; color?: string }) => patch<T.Tractogram>(`/tractograms/${id}`, body),
    remove: (id: string) => del(`/tractograms/${id}`),
  },

  plans: {
    list: (caseId: string) => json<T.Plan[]>(`/cases/${caseId}/plans`),
    /** `reference_series_id` is the one that the positions of the plan are relative to: 409 `reference_changed` if the case has another one by now. */
    create: (caseId: string, body: { name: string; description?: string; approach?: string; data: T.PlanData; reference_series_id?: string }) =>
      post<T.Plan>(`/cases/${caseId}/plans`, body),
    /** `reference_series_id` is the one that the case is open with where the plan is to be shown, and the same refusal if its positions belong elsewhere. */
    get: (id: string, reference_series_id?: string | null) => json<T.Plan>(`/plans/${id}${query({ reference_series_id })}`),
    save: (
      id: string,
      body: { revision: number; name?: string; description?: string; approach?: string; is_preferred?: boolean; data?: T.PlanData; reference_series_id?: string },
    ) => put<T.Plan>(`/plans/${id}`, body),
    branch: (id: string, name: string, from_stage_id?: string) => post<T.Plan>(`/plans/${id}/branch`, { name, from_stage_id }),
    duplicate: (id: string, name: string) => post<T.Plan>(`/plans/${id}/duplicate`, { name }),
    /** `revision`: the one the person has seen. Refused (409 revision_conflict) when the plan was saved since. */
    remove: (id: string, revision: number) => del(`/plans/${id}${query({ revision })}`),
    versions: (id: string) => json<T.PlanVersion[]>(`/plans/${id}/versions`),
    restore: (id: string, revision: number) => post<T.Plan>(`/plans/${id}/restore`, { revision }),
    report: (id: string, body: T.ReportRequest) => download(`/plans/${id}/report`, { method: 'POST', json: body }),
    presentation: (id: string, body: T.ReportRequest) => download(`/plans/${id}/presentation`, { method: 'POST', json: body }),
    measurementsCsv: (id: string) => download(`/plans/${id}/measurements.csv`),
  },

  exports: {
    models: (
      caseId: string,
      body: {
        items: { mesh_version_id: string; name?: string; color?: string; opacity?: number; transform?: number[] }[];
        format: 'stl' | 'obj' | 'ply' | 'glb';
        space: 'RAS' | 'LPS';
        combined: boolean;
      },
    ) => download(`/cases/${caseId}/exports/models`, { method: 'POST', json: body }),
    segmentations: (caseId: string, body: { segmentation_ids: string[]; format: 'nifti' | 'nrrd' | 'dicom-seg'; combined: boolean }) =>
      download(`/cases/${caseId}/exports/segmentations`, { method: 'POST', json: body }),
    /**
     * For the audit trail: what a picture or video made in the browser shows. Only these names are kept, and no free text.
     * `step` counts from 1; `compared_…` is what the pane for comparison shows beside it.
     */
    log: (caseId: string, kind: 'screenshot' | 'video', detail?: { content: '3d' | 'panes' | 'turn' | 'plan'; width: number; height: number; plan_id?: string; stage_id?: string; step?: number; steps?: number; compared_plan_id?: string; compared_stage_id?: string; compared_step?: number }) =>
      post<void>(`/cases/${caseId}/exports/log`, { kind, detail }),
  },

  collaboration: {
    shares: (caseId: string) => json<T.Share[]>(`/cases/${caseId}/shares`),
    share: (caseId: string, body: { email: string; permission: 'view' | 'edit'; expires_at?: string | null }) =>
      post<T.Share & { notified: boolean }>(`/cases/${caseId}/shares`, body),
    updateShare: (id: string, body: { permission?: 'view' | 'edit'; expires_at?: string | null }) => patch<T.Share>(`/shares/${id}`, body),
    revokeShare: (id: string) => del(`/shares/${id}`),
    comments: (caseId: string) => json<T.Comment[]>(`/cases/${caseId}/comments`),
    comment: (caseId: string, body: { body: string; anchor?: T.Comment['anchor'] }) => post<T.Comment>(`/cases/${caseId}/comments`, body),
    updateComment: (id: string, body: { body?: string; resolved?: boolean }) => patch<T.Comment>(`/comments/${id}`, body),
    removeComment: (id: string) => del(`/comments/${id}`),
  },

  system: {
    capabilities: () => json<T.SystemCapabilities>('/system/capabilities'),
    structures: () => json<T.StructureInfo[]>('/system/structures'),
  },
};

export function isJobActive(job: T.Job): boolean {
  return job.status === 'queued' || job.status === 'running';
}

/** Polls until the job ends. Resolves for done, failed and cancelled alike: inspect `status`. */
export async function waitForJob(id: string, onUpdate?: (job: T.Job) => void, signal?: AbortSignal): Promise<T.Job> {
  let interval = 400;
  let failures = 0;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const job = await api.jobs.get(id);
      failures = 0;
      onUpdate?.(job);
      if (!isJobActive(job)) return job;
    } catch (error) {
      // A short network interruption must not lose track of a running job.
      if (!(error instanceof ApiError) || error.status !== 0 || ++failures > 10) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
    interval = Math.min(interval * 1.25, 2000);
  }
}

/** Hand a file to the browser's download manager. */
export function saveFile(file: DownloadedFile): void {
  const url = URL.createObjectURL(file.blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = file.filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
