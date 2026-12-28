# NeurOptra HTTP API

Binding contract between `backend/` (FastAPI) and `frontend/` (Next.js). The TypeScript
mirror is `frontend/src/lib/api/types.ts`; the client is `frontend/src/lib/api/client.ts`.
A running backend serves the generated OpenAPI document at `/api/openapi.json`
(development and test environments only).

* Base path `/api`. JSON unless stated otherwise.
* Timestamps: ISO-8601 UTC with `Z`. IDs: opaque strings (UUID4 hex).
* Errors: `{"detail": "<human readable>", "code": "<machine_code>"}` with a matching HTTP status.
  Validation errors are 422 with `detail` a sentence and `errors: [{field, message}]`.
* A resource the caller may not see returns **404**, never 403, so identifiers cannot be probed.
  403 is used when the caller can see the resource but lacks the permission for the action.
* Lists are plain arrays unless a `Page` is documented: `{items: [...], total: n}`.

---

## 1. Coordinate systems — read this first

| Name | Definition |
|---|---|
| voxel | `(i, j, k)` array index. `i` is fastest in memory: `index = i + j*nx + k*nx*ny` |
| series RAS | right-handed patient space, millimetres, +x Right, +y Anterior, +z Superior |
| **case world** | the series RAS of the case's *reference series*. **Every mesh vertex, point, trajectory, measurement and streamline in the system is in case world.** |

* Volumes are stored and served re-ordered to closest-canonical RAS+ axes. No resampling happens;
  an oblique acquisition keeps its obliquity in `affine`.
* `Series.affine`: 4×4 row-major, voxel → series RAS.
* `Series.to_world`: 4×4 row-major, series RAS → case world. Identity for the reference series and for
  series sharing its DICOM FrameOfReferenceUID; otherwise set by an accepted registration.
* voxel → case world is therefore `to_world · affine`.
* Segmentation masks share dims and affine of their `series_id`.

## 2. Binary encodings

All little-endian. Every binary response below is sent with `Content-Encoding: gzip`.
Request bodies may be sent gzip-compressed with `Content-Encoding: gzip`.

* **Volume**: raw voxels, dtype per `Series.dtype` (`int16`, `uint8`, `float32`).
* **Mask**: raw `uint8`, 0 or 1, one byte per voxel.
* **NPMG mesh geometry** (lossless):

```
u8[4]  magic "NPMG"
u32    version = 1
u32    vertexCount  (V)
u32    triangleCount (T)
u8[12V] positions: for each component c in x,y,z:
          take the V float32 values as u32 bit patterns, delta-encode against the previous
          vertex (wrapping subtraction, first value kept), then byte-shuffle into 4 planes
          (all least-significant bytes, ..., all most-significant bytes)
u8[12T] indices: the 3T u32 indices, delta-encoded against the previous index (wrapping),
          zig-zag mapped ((d << 1) ^ (d >> 31) on the signed value), byte-shuffled into 4 planes
```

  Triangles are counter-clockwise seen from outside. The SHA-256 of these bytes (before gzip) is the
  geometry's `sha256`.
* **NPST streamlines**: `"NPST"`, u32 version=1, u32 streamlineCount (S), u32 pointCount (P),
  u32[S+1] point offsets, float32[3P] points in case world.

---

## 3. Authentication

Server-side sessions in an `np_session` cookie: 256-bit random token, `HttpOnly`,
`SameSite=Strict`, `Path=/`, `Secure` outside development. Only its SHA-256 is stored.
Every state-changing request (anything but GET/HEAD/OPTIONS) with a session must send
`X-CSRF-Token` equal to the session's `csrf_token`; otherwise 403 `csrf_failed`.

Sessions end after the idle timeout (default 30 min, configurable per institution 5–240) or an absolute
12 h. Background polling must not keep a session alive: requests carrying `X-Background: 1` do not
refresh `last_seen`. An expired session answers 401 with code `session_expired`; no session is 401
`not_authenticated`.

`AuthState = {status, user: User|null, csrf_token: string|null, idle_timeout_seconds: int, expires_at: string|null}`
with `status`: `anonymous` | `mfa_required` | `mfa_enrollment_required` | `authenticated`.
The two intermediate states only grant access to the endpoints needed to complete them.

`User = {id, email, full_name, title: string|null, specialty: string|null, role, institution: {id, name}|null,
email_verified, mfa_enabled, created_at}`

Roles: `admin` (administers the institution; **no implicit access to patient cases**), `surgeon`,
`resident`, `researcher`, `viewer` (can never modify anything). Users without an institution are
individual accounts with role `surgeon`.

| Method | Path | Body → Response |
|---|---|---|
| POST | /auth/register | `{email, password, full_name, account_type: "individual"\|"institutional", institution_name?, invite_token?}` → 201 `{message}`. `institutional` creates a **new** institution whose admin is this user. An institution can only be joined with an `invite_token` (then account_type and institution_name are ignored). An already registered email gets the same 201 response, and the existing owner is notified by email. |
| POST | /auth/verify-email | `{token}` → `{message}` |
| POST | /auth/resend-verification | `{email}` → 202 `{message}` always |
| POST | /auth/login | `{email, password}` → `AuthState`. Wrong credentials 401 `invalid_credentials`; unverified 403 `email_not_verified`; locked 429 `locked` with `Retry-After` |
| POST | /auth/mfa | `{code}` (TOTP or recovery code) → `AuthState` |
| POST | /auth/logout | 204 |
| GET | /auth/session | `AuthState` (always 200; `anonymous` when there is none) |
| POST | /auth/forgot-password | `{email}` → 202 `{message}` always |
| POST | /auth/reset-password | `{token, password}` → `{message}`; revokes all sessions |
| GET | /auth/invitations/{token} | `{email, institution_name, role, expires_at}` |

Lockout: 5 failures per account in 15 min, and 30 per client address. Password policy: at least 12
characters, not containing the email's local part, not in the bundled common-password list. Argon2id.

### Account

| Method | Path | Body → Response |
|---|---|---|
| GET / PATCH | /account | `User`; PATCH `{full_name?, title?, specialty?}` |
| POST | /account/password | `{current_password, new_password}` → `{message}`; revokes other sessions |
| POST | /account/mfa/setup | `{secret, otpauth_uri, qr_svg}` |
| POST | /account/mfa/confirm | `{code}` → `{recovery_codes: string[10], auth: AuthState}` |
| POST | /account/mfa/disable | `{password, code}` → `{message}`; 403 `mfa_required_by_institution` if policy forbids it |
| POST | /account/mfa/recovery-codes | `{code}` → `{recovery_codes}` |
| GET | /account/sessions | `[{id, created_at, last_seen, ip, user_agent, current}]` |
| DELETE | /account/sessions/{id} | 204 |
| DELETE | /account/sessions | revoke all others, 204 |
| GET / PUT | /account/preferences | free-form JSON object, max 64 KB |
| GET | /account/storage | `{used_bytes, quota_bytes, by_case: [{case_id, name, bytes}]}` |

### Institution administration (role `admin`)

| Method | Path | Body → Response |
|---|---|---|
| GET | /institution | `{id, name, created_at, member_count, case_count, storage_bytes, settings}` |
| PATCH | /institution/settings | `Settings = {idle_timeout_minutes: 5..240, require_mfa: bool, allow_external_sharing: bool, max_share_days: int\|null, archived_retention_days: int\|null, force_deidentification: bool}` |
| GET | /institution/members | `[User & {disabled, last_login_at, case_count}]` |
| PATCH | /institution/members/{user_id} | `{role?, disabled?}`; an institution always keeps one active admin (409 `last_admin`) |
| POST | /institution/members/{user_id}/reset-mfa | `User & {…}` as above. Turns off the second factor of a member who lost it, ends all their sessions and sends them an email. 409 `own_account` for oneself, `mfa_not_enabled` |
| POST | /institution/members/{user_id}/transfer-cases | `{to_user_id}` → `{transferred: n}` |
| GET / POST | /institution/invitations | `[{id, email, role, expires_at, created_at}]`; POST `{email, role}` → 201 |
| DELETE | /institution/invitations/{id} | 204 |
| GET | /institution/audit | query `action?, user_id?, before?, limit=100` → `Page<AuditEntry>` |
| GET | /institution/audit/verify | `{ok, checked, first_broken_id}` verifies the hash chain |
| GET | /institution/audit.csv | CSV |

`AuditEntry = {id, created_at, user: {id, email, full_name}|null, action, resource_type, resource_id,
case_id, ip, detail: object}`. Entries never contain patient names or file contents.

### Development mail outbox

`GET /dev/outbox` → `[{id, to, subject, body, link, created_at}]`, newest first. Exists only when
`NEUROPTRA_ENV` is `development` or `test` **and** no SMTP server is configured. Otherwise 404.

---

## 4. Cases

`Case = {id, case_identifier, name, contains_phi: bool, pathology, region, procedure, notes, tags: string[],
status: "active"|"archived", processing_status: "empty"|"processing"|"ready"|"error",
modalities: string[], reference_series_id: string|null, is_sample: bool,
owner: {id, full_name}, permission: "owner"|"edit"|"view", has_thumbnail: bool,
counts: {series, segmentations, meshes, plans, comments}, storage_bytes, created_at, updated_at, last_opened_at}`

`region`: `cranial` `skull_base` `posterior_fossa` `functional` `vascular` `spine_cervical`
`spine_thoracic` `spine_lumbar` `other`. `last_opened_at` is per user.

| Method | Path | Body → Response |
|---|---|---|
| GET | /cases | query `q, status=active\|archived\|all, region, pathology, procedure, modality, shared=all\|mine\|shared, sort=updated\|created\|name\|opened, limit=50, offset=0` → `Page<Case>` |
| GET | /cases/facets | `{regions: [{value,count}], pathologies: [...], procedures: [...], modalities: [...]}` |
| POST | /cases | `{case_identifier, name, contains_phi?, pathology?, region?, procedure?, notes?, tags?}` → 201 `Case` |
| POST | /cases/sample | `{sample: "cranial"\|"spine"}` → 202 `{case: Case, job: Job}` |
| GET / PATCH | /cases/{id} | `Case`; GET records the visit. PATCH any editable field, `status`, or `reference_series_id` |
| DELETE | /cases/{id} | owner only. Requires `?confirm=<case_identifier>`. Destroys the case's encryption key, then its files and rows. 204 |
| POST | /cases/{id}/duplicate | `{name?, case_identifier?, include_plans: bool}` → 201 `Case` |
| GET / PUT | /cases/{id}/thumbnail | PNG or WebP, max 1 MB |
| GET / PUT | /cases/{id}/workspace | per-user JSON (layout, active plan and stage, windows), max 256 KB. `{}` when unset |

## 5. Uploads

Resumable and chunked. Chunks are encrypted at rest the moment they arrive.

| Method | Path | Body → Response |
|---|---|---|
| POST | /cases/{id}/uploads | `{files: [{name, size}], options: UploadOptions}` → 201 `Upload` |
| GET | /cases/{id}/uploads | Uploads of this case that were not finished, newest first: `[{id, status: "receiving"\|"failed", created_by, created_at, expires_at, file_count, total_bytes, received_bytes}]`. Needs edit access |
| GET | /uploads/{id} | `Upload` |
| PUT | /uploads/{id}/files/{file_id}/chunks/{index} | raw bytes; optional `X-Chunk-SHA256` (mismatch 422 `checksum_mismatch`). Idempotent. 204 |
| POST | /uploads/{id}/complete | 202 `Job` (kind `ingest`). 409 `incomplete_upload` listing what is missing |
| DELETE | /uploads/{id} | 204 |

`Upload = {id, case_id, status: "receiving"|"processing"|"done"|"failed"|"aborted", chunk_size,
files: [{id, name, size, chunks, received: int[]}], options, expires_at}`

`UploadOptions = {deidentify: bool = true, kind: "auto"|"mask"|"activation" = "auto", sequence?: Sequence,
reference_series_id?: string, mesh_space: "auto"|"RAS"|"LPS" = "auto", mesh_unit: "mm"|"cm"|"m" = "mm"}`

Accepted, detected **by content**: DICOM (any extension, single, multi-frame, compressed), ZIP (nested
folders), NIfTI-1/2, NRRD/NHDR, STL, OBJ, PLY, GLTF/GLB, TRK, TCK, FSL `bval`/`bvec`.

Files that belong together (`.hdr` and `.img`, `.nhdr` and its data file, `.gltf` and `.bin`, an image
and its `bval`/`bvec` or JSON description) must lie in the same folder of the same upload or archive.
If it is not certain which files belong together, the image is rejected with the reason; it is never
joined with data from another folder.

Ingest `Job.result = {series_ids, segmentation_ids, mesh_ids, tractogram_ids, rejected: [{file, reason}], warnings: Warning[]}`
where `Warning = {code, severity: "info"|"warning"|"error", message}`.

## 6. Series

`Series = {id, case_id, modality: "MR"|"CT"|"OTHER", sequence: Sequence, sequence_source: "header"|"inferred"|"user",
description, source_format: "dicom"|"nifti"|"nrrd"|"derived", dims: [nx,ny,nz], frames: int, spacing: [sx,sy,sz],
affine, to_world, dtype, unit: "HU"|"a.u."|"mm2/s"|"z"|"", intensity: {min, max, p01, p50, p99},
window: {center, width}, acquisition_plane: "axial"|"coronal"|"sagittal"|"oblique"|"isotropic",
num_files, size_bytes, warnings: Warning[], deidentified: bool, metadata: object,
derived_from: string|null, registration_id: string|null, created_at}`

`Sequence`: `T1` `T1C` `T2` `FLAIR` `DWI` `ADC` `SWI` `CT` `CTA` `MRA` `MRV` `DTI` `FMRI` `PD` `OTHER`

| Method | Path | Notes |
|---|---|---|
| GET | /cases/{id}/series | `Series[]` |
| GET / PATCH / DELETE | /series/{id} | PATCH `{sequence?, description?, window?}`. DELETE 409 `in_use` if segmentations depend on it unless `?cascade=true` |
| GET | /series/{id}/volume?frame=0 | Volume bytes. Immutable; `ETag` + `Cache-Control: private, no-store` |
| GET | /series/{id}/thumbnail | PNG |
| GET | /series/{id}/download?format=nifti\|nrrd\|original | `original` is a ZIP of the stored source files, byte-identical |

### Registration

`Registration = {id, case_id, moving_series_id, fixed_series_id, mode: "rigid"|"affine"|"deformable",
matrix (moving series RAS → fixed series RAS), metric: {name, before, after}, inverse_consistency_mm: number|null,
overlap_fraction, quality: "good"|"review"|"failed", checks: [{name, passed, detail}],
status: "unreviewed"|"accepted"|"rejected", resampled_series_id: string|null, created_at}`

| Method | Path | Notes |
|---|---|---|
| POST | /series/{id}/register | `{fixed_series_id, mode}` → 202 `Job`, result `{registration_id}` |
| GET | /cases/{id}/registrations | `Registration[]` |
| PATCH | /registrations/{id} | `{status: "accepted"\|"rejected"}`. Accepting sets `to_world` of the moving series (rigid, affine) or keeps the resampled derived series (deformable). `quality: "failed"` cannot be accepted (409) |

## 7. Jobs

`Job = {id, case_id, kind: "ingest"|"segment"|"mesh"|"register"|"sample"|"export", status: "queued"|"running"|"done"|"failed"|"cancelled",
progress: 0..1, stage: string, result: object|null, error: string|null, created_at, updated_at}`

| GET | /jobs/{id} | `Job` |
|---|---|---|
| GET | /cases/{id}/jobs?active=true | `Job[]`, newest first |
| POST | /jobs/{id}/cancel | 202 `Job` |

## 8. Segmentations

`Segmentation = {id, case_id, series_id, name, structure: StructureKey, color, method, review_status,
version, voxel_count, volume_ml, algorithm: {name, version, kind: "classical"|"atlas"|"ai_model", params}|null,
confidence: {score: 0..1, basis: string}|null, limitations: string[], quality: MaskQuality|null,
edited_fraction: number|null, reviewed_by: {id, full_name}|null, reviewed_at, mesh_id: string|null,
mesh_outdated: bool, created_at, updated_at}`

* `method`: `automated` (algorithm working on this patient's voxels), `estimated` (inferred from an atlas or
  a geometric rule, not directly seen in the image), `manual`, `edited` (automated or estimated, then
  corrected by a person; `edited_fraction` is the changed share), `imported`.
* `review_status`: `unreviewed` | `approved` | `rejected`. Any voxel change resets it to `unreviewed`.

`MaskQuality = {components, largest_component_fraction, holes, touches_border: bool, notes: string[]}`

| Method | Path | Notes |
|---|---|---|
| GET | /series/{id}/segmentation-capabilities | `[{structure, label, group, supported, kind: "classical"\|"atlas"\|"ai_model"\|"manual", yields: "automated"\|"estimated"\|null, reason, requires: string[]}]` for **every** structure in the catalogue |
| POST | /cases/{id}/segmentations/auto | `{series_id, structures: StructureKey[], build_meshes: bool = true}` → 202 `Job`, result `{segmentation_ids, mesh_ids, skipped: [{structure, reason}]}` |
| GET | /cases/{id}/segmentations | `Segmentation[]` |
| POST | /cases/{id}/segmentations | `{series_id, name, structure, color?}` → 201, an empty mask |
| GET / PATCH / DELETE | /segmentations/{id} | PATCH `{name?, structure?, color?, review_status?}` |
| GET | /segmentations/{id}/mask?version= | Mask bytes, header `X-Mask-Version` |
| PUT | /segmentations/{id}/mask | Mask bytes; headers `X-Base-Version` (409 `version_conflict` if stale) and optional `X-Edit-Note`. → `Segmentation` |
| POST | /segmentations/{id}/duplicate | 201 `Segmentation` |
| GET | /segmentations/{id}/versions | `[{version, method, voxel_count, volume_ml, note, created_at, created_by}]` |
| POST | /segmentations/{id}/revert | `{version}` → `Segmentation` (as a new version) |
| POST | /segmentations/{id}/mesh | `MeshOptions` → 202 `Job`, result `{mesh_id, mesh_version_id}` |

`MeshOptions = {smoothing: "none"|"light"|"standard" = "standard", max_deviation_mm?: number}`

## 9. Meshes

A **Mesh** is one anatomical or simulated object. Its geometry lives in immutable **MeshVersions**.

`Mesh = {id, case_id, plan_id: string|null, parent_mesh_id: string|null, segmentation_id: string|null,
name, structure, group, color, opacity, origin: "imaging"|"imported"|"simulation",
source_method: Segmentation.method|null, review_status: "unreviewed"|"approved"|"rejected"|null,
original_version: MeshVersion, current_version: MeshVersion, version_count, outdated: bool, created_at, updated_at}`

`MeshVersion = {id, mesh_id, number, kind: "original"|"edited"|"simulated", label, plan_id, parent_version_id, sha256,
vertex_count, triangle_count, volume_ml: number|null, area_cm2, watertight, manifold, bounds: [[x,y,z],[x,y,z]],
quality: object, deviation: {max_mm, mean_mm, tolerance_mm}|null, created_at, created_by}`

* `original` versions are written once and can never be replaced or deleted while the case exists.
* `edited` is a correction of the reconstruction. `simulated` is a surgical step and never becomes
  `current_version` of an imaging-derived mesh.
* `volume_ml` is null when the surface is not closed. All metrics are recomputed by the server.
* `deviation` compares with the voxel surface (`original`) or with the original version (others).

| Method | Path | Notes |
|---|---|---|
| GET | /cases/{id}/meshes?plan_id= | case-level meshes, plus those of the plan when given |
| POST | /cases/{id}/meshes | multipart: `meta` = JSON `{name, structure, group?, color, opacity?, origin: "simulation"\|"imported", plan_id?, parent_mesh_id?, label}`, `geometry` = NPMG (gzip allowed) → 201 `Mesh` |
| GET / PATCH / DELETE | /meshes/{id} | PATCH `{name?, structure?, group?, color?, opacity?}`. DELETE of an imaging-derived mesh: owner only |
| GET | /meshes/{id}/versions | `MeshVersion[]`, newest first |
| POST | /meshes/{id}/versions | multipart: `meta` = JSON `{kind: "edited"\|"simulated", label, plan_id?, parent_version_id}`, `geometry` → 201 `MeshVersion`. An identical `sha256` returns the existing version with 200 |
| POST | /meshes/{id}/restore | `{version_id}` → `Mesh` (`original` or `edited` versions only) |
| GET | /mesh-versions/{id}/geometry?lod=0\|1 | NPMG bytes. `lod=1` is a preview of at most 20 000 triangles for progressive loading; never use it for measurement or editing |
| POST | /meshes/{id}/voxelize | `{series_id, version_id?, name}` → 201 `Segmentation` (mesh → mask) |

## 10. Tractograms

`Tractogram = {id, case_id, name, source_format: "trk"|"tck", color, streamline_count, point_count,
length_mm: {min, mean, max}, created_at}`

| GET | /cases/{id}/tractograms | `Tractogram[]` |
|---|---|---|
| GET | /tractograms/{id}/geometry?max_streamlines=20000 | NPST bytes; subsampling is reported in `X-Streamlines-Total` |
| PATCH / DELETE | /tractograms/{id} | PATCH `{name?, color?}` |

## 11. Plans

`Plan = {id, case_id, name, description, approach, parent_plan_id: string|null, parent_stage_id: string|null,
revision: int, stage_count, is_preferred: bool, created_by: {id, full_name}, created_at, updated_at, data: PlanData|null}`

`PlanData` is defined in `frontend/src/lib/api/types.ts`. The server checks what the workstation cannot do
without and refuses anything else with 422: `schema: 1`; the lists `stages`, `viewpoints` and
`critical_mesh_ids`; in every stage an `id` of its own (1 to 100 characters) and the lists `objects`,
`operations`, `measurements`, `annotations`, `trajectories` and `clips`, whose entries are objects. Every mesh
version that the plan refers to must belong to the case (422 `unknown_mesh_version` with `missing`). Other keys
are allowed anywhere and stored as they are. The document may have up to 10 MB (413 `plan_too_large`).

| Method | Path | Notes |
|---|---|---|
| GET | /cases/{id}/plans | `Plan[]` with `data: null` |
| POST | /cases/{id}/plans | `{name, description?, approach?, data}` → 201 `Plan` |
| GET | /plans/{id} | `Plan` with data |
| PUT | /plans/{id} | `{revision, name?, description?, approach?, is_preferred?, data?}` → `Plan`. 409 `revision_conflict` when `revision` is stale |
| POST | /plans/{id}/branch | `{name, from_stage_id?}` → 201 `Plan` (stages up to and including `from_stage_id`) |
| POST | /plans/{id}/duplicate | `{name}` → 201 `Plan` |
| DELETE | /plans/{id} | 204; its simulated meshes go with it |
| GET | /plans/{id}/versions | `[{revision, created_at, created_by, stage_count}]` |
| POST | /plans/{id}/restore | `{revision}` → `Plan` |
| POST | /plans/{id}/report | `ReportRequest` → `application/pdf` |
| POST | /plans/{id}/presentation | `ReportRequest` → PPTX |

`ReportRequest = {images: [{stage_id: string|null, caption, png: base64}], sections: string[], notes?: string}` — at most
40 images, 40 MB in total. Measurements, structures and operations are read from the stored plan, not from the request.

## 12. Exports

Every export is audited. Units are millimetres unless the format prescribes otherwise.

| Method | Path | Notes |
|---|---|---|
| POST | /cases/{id}/exports/models | `{items: [{mesh_version_id, name?, color?, transform?: number[16] column-major}], format: "stl"\|"obj"\|"ply"\|"glb", space: "RAS"\|"LPS", combined: bool}` → one file, or a ZIP with `manifest.json` |
| POST | /cases/{id}/exports/segmentations | `{segmentation_ids, format: "nifti"\|"nrrd"\|"dicom-seg", combined: bool}` → file or ZIP |
| GET | /plans/{id}/measurements.csv | CSV with a column telling original from simulated anatomy |
| POST | /cases/{id}/exports/log | `{kind: "screenshot"\|"video", detail?}` → 204, audits exports produced in the browser |

GLB is written in metres, +Y up, as the format requires, with a root node transform from RAS millimetres.
STL, OBJ and PLY carry `SPACE=RAS` or `SPACE=LPS` in their header or comment.

## 13. Collaboration

| Method | Path | Notes |
|---|---|---|
| GET | /cases/{id}/shares | `[{id, user: {id, email, full_name}, permission, expires_at, created_at}]` |
| POST | /cases/{id}/shares | `{email, permission: "view"\|"edit", expires_at?}` → 201. The grantee must be a verified user; outside the owner's institution only if its settings allow it. Unknown address: 404 `no_such_user` |
| PATCH / DELETE | /shares/{id} | PATCH `{permission?, expires_at?}` |
| GET / POST | /cases/{id}/comments | `Comment = {id, user: {id, full_name}, body, anchor: {plan_id?, stage_id?, point?: [x,y,z]}\|null, resolved, created_at}` |
| PATCH / DELETE | /comments/{id} | PATCH `{body?, resolved?}`; body only by its author |
| GET | /cases/{id}/audit | `Page<AuditEntry>`, owner only |

## 14. System

| GET | /health | `{status: "ok", version}` — unauthenticated liveness |
|---|---|---|
| GET | /health/ready | 200 or 503 `{database, storage, queue}` |
| GET | /system/capabilities | `{version, environment, job_backend, features: {[name]: {available, reason}}, models: [{id, name, version, structures, required_sequences, available, reason, license, intended_use}]}` |
| GET | /system/structures | the structure catalogue: `[{key, label, group, region: "cranial"\|"spinal"\|"any", color, opacity, critical: bool}]` |
