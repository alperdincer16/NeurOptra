# NeurOptra HTTP API

Binding contract between `backend/` (FastAPI) and `frontend/` (Next.js). The TypeScript
mirror is `frontend/src/lib/api/types.ts`; the client is `frontend/src/lib/api/client.ts`.
A running backend serves the generated OpenAPI document at `/api/openapi.json`
(development and test environments only).

* Base path `/api`. JSON unless stated otherwise.
* Timestamps: ISO-8601 UTC with `Z`. IDs: opaque strings (UUID4 hex).
* Errors: `{"detail": "<human readable>", "code": "<machine_code>"}` with a matching HTTP status.
  Validation errors are 422 `validation_error` with `detail` a sentence and `errors: [{field, message}]`.
  `detail` is written for the user and may change; programs use `code`. Section 15 lists all codes.
* A resource the caller may not see returns **404**, never 403, so identifiers cannot be probed.
  403 is used when the caller can see the resource but lacks the permission for the action.
* Lists are plain arrays unless a `Page` is documented: `{items: [...], total: n}`.
* A request body may have up to 1 MB unless another limit is given, else 413 `payload_too_large`.
* Every answer has an `X-Request-ID`. The log of the server has the same number.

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
`SameSite=Strict`, `Path=/`, `Secure` outside development. Only its SHA-256 is stored. Signing in ends
the session that the browser had before. A session that gains rights gets a new token and a new
`csrf_token`: at `/auth/mfa` and at `/account/mfa/confirm`.

Requests that change something (anything but GET/HEAD/OPTIONS) are protected against other websites:

* With a session they must send `X-CSRF-Token` equal to the session's `csrf_token`; otherwise 403
  `csrf_failed`. This includes `/auth/mfa` and `/auth/logout`.
* The public routes register, verify-email, resend-verification, login, forgot-password and
  reset-password do not act for a session and need no token, even if the browser has one.
* A request that the browser marks with `Sec-Fetch-Site: cross-site` is refused with 403 `csrf_failed`
  on every route, with or without a session.

Sessions end after the idle timeout (default 30 min, configurable per institution 5–240) or an absolute
time (default 12 h). Background polling must not keep a session alive: requests carrying `X-Background: 1`
do not refresh `last_seen`. An expired session answers 401 with code `session_expired`; no session is 401
`not_authenticated`.

`AuthState = {status, user: User|null, csrf_token: string|null, idle_timeout_seconds: int, expires_at: string|null}`
with `status`: `anonymous` | `mfa_required` | `mfa_enrollment_required` | `authenticated`.
The two intermediate states only grant access to the endpoints needed to complete them; all others answer
401 with the name of the state as the code. `user` is null while a code is still required. `expires_at` is
the absolute end of the session, whatever the person does; the idle timeout comes on top.

`User = {id, email, full_name, title: string|null, specialty: string|null, role, institution: {id, name}|null,
email_verified, mfa_enabled, created_at}`

Roles: `admin` (administers the institution; **no implicit access to patient cases**), `surgeon`,
`resident`, `researcher`, `viewer` (can never modify anything). Users without an institution are
individual accounts with role `surgeon`.

| Method | Path | Body → Response |
|---|---|---|
| POST | /auth/register | `{email, password, full_name, account_type: "individual"\|"institutional", institution_name?, invite_token?, code?}` → 201 `{message}`. `institutional` creates a **new** institution whose admin is this user. An institution can only be joined with an `invite_token` (then account_type and institution_name are ignored). An already registered email gets the same 201 response, and the existing owner is notified by email. Refused passwords: 422 `weak_password`. Where `NEUROPTRA_REGISTRATION=invitation`, 403 `invitation_required` without an `invite_token` |
| POST | /auth/verify-email | `{token}` → `{message}`. Used or expired: 400 `invalid_token`; a second click on the link that confirmed the address answers like the first |
| POST | /auth/resend-verification | `{email}` → 202 `{message}`, whether or not there is such an account |
| POST | /auth/login | `{email, password}` → `AuthState`. Wrong credentials 401 `invalid_credentials`, and the same for an address that is not confirmed yet; with the right password of a disabled account 403 `account_disabled`; locked 429 `locked` with `Retry-After` |
| POST | /auth/mfa | `{code}` (TOTP or recovery code) → `AuthState`. Wrong or already used: 422 `invalid_code`. 409 `no_code_needed` if the session does not wait for a code |
| POST | /auth/logout | 204, also without a session |
| GET | /auth/session | `AuthState` (always 200; `anonymous` when there is none) |
| POST | /auth/forgot-password | `{email}` → 202 `{message}`, whether or not there is such an account |
| POST | /auth/reset-password | `{token, password}` → `{message}`; revokes all sessions. 400 `invalid_token`, 422 `weak_password` (the link stays valid) |
| GET | /auth/invitations/{token} | `{email, institution_name, role, expires_at}`. Used, withdrawn or expired: 404 `invalid_invitation` |

With an `invite_token`, `email` must be the invited address. If it already has an account, `password` is
the current password of that account, which then moves to the institution: 409 `account_exists` if the
password is wrong, `already_member` if it is there already, `other_institution` if it belongs to another one.
If the account has a second factor, `code` takes a TOTP or recovery code; without one or with a wrong one the
answer is 422 `invalid_code` for the field `code`. This counts as a sign-in for the lockout below.

Without a mail server, register (except by invitation), resend-verification and forgot-password answer 503
`email_unavailable`. All routes of this table except logout and session take at least a fixed time (350 ms
by default), so that their duration does not show whether an account exists.

Lockout: 5 failures per account in 15 min, and 30 per client address, where all addresses of an IPv6 /64
network count as one. Codes of the second factor have a limit of their own, also 5. Password policy: at
least 12 characters, not containing the email's local part, not in the bundled common-password list.
Argon2id.

### Account

| Method | Path | Body → Response |
|---|---|---|
| GET / PATCH | /account | `User`; PATCH `{full_name?, title?, specialty?}` |
| POST | /account/password | `{current_password, new_password}` → `{message}`; revokes other sessions. 422 `invalid_password` if the current one is wrong, `weak_password` for the new one |
| POST | /account/mfa/setup | `{password}` → `{secret, otpauth_uri, qr_svg}`. 422 `validation_error` for the field `password` without one, `invalid_password` if it is wrong. Not needed within ten minutes after signing in, when the session waits for a second factor that the institution requires. 409 `mfa_already_enabled`: another phone needs the second factor to be turned off first |
| POST | /account/mfa/confirm | `{code}` → `{recovery_codes: string[10], auth: AuthState}`. 422 `invalid_code`, 409 `no_pending_setup` |
| POST | /account/mfa/disable | `{password, code}` → `{message}`; 403 `mfa_required_by_institution` if policy forbids it, 409 `mfa_not_enabled`, 422 `invalid_password` or `invalid_code` |
| POST | /account/mfa/recovery-codes | `{code}` → `{recovery_codes}`; the earlier ones no longer work. 409 `mfa_not_enabled`, 422 `invalid_code` |
| GET | /account/sessions | `[{id, created_at, last_seen, ip, user_agent, current}]` |
| DELETE | /account/sessions/{id} | 204 |
| DELETE | /account/sessions | revoke all others, 204 |
| GET / PUT | /account/preferences | free-form JSON object, max 64 KB |
| GET | /account/storage | `{used_bytes, quota_bytes, by_case: [{case_id, name, bytes}]}` |

Somebody who lost both the phone and the recovery codes needs an administrator of the institution
(`reset-mfa` below) or, for an account without one, the command `neuroptra reset-mfa` on the server.

### Institution administration (role `admin`)

Everybody else gets 403 `admin_only`.

| Method | Path | Body → Response |
|---|---|---|
| GET | /institution | `{id, name, created_at, member_count, case_count, storage_bytes, settings}` |
| PATCH | /institution/settings | `Settings = {idle_timeout_minutes: 5..240, require_mfa: bool, allow_external_sharing: bool, max_share_days: int\|null, archived_retention_days: int\|null, force_deidentification: bool}` |
| GET | /institution/members | `[User & {disabled, last_login_at, case_count}]` |
| PATCH | /institution/members/{user_id} | `{role?, disabled?}`; an institution always keeps one active admin (409 `last_admin`) |
| POST | /institution/members/{user_id}/reset-mfa | `User & {…}` as above. Turns off the second factor of a member who lost it, ends all their sessions and sends them an email. 409 `own_account` for oneself, `mfa_not_enabled` |
| POST | /institution/members/{user_id}/transfer-cases | `{to_user_id}` → `{transferred: n}`. Only for a disabled member (409 `member_active`). The new owner is an active member who is not a `viewer`. Each case gets an entry in the audit trail |
| GET / POST | /institution/invitations | `[{id, email, role, expires_at, created_at}]`; POST `{email, role}` → 201, replaces an earlier invitation of this address. 409 `already_member`, 503 `email_unavailable`, 429 `too_many_invitations` with `Retry-After`: three per hour for an address, whoever invites it, and 50 per hour for an institution |
| DELETE | /institution/invitations/{id} | 204. 404 if it was accepted, replaced or withdrawn already |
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

`permission` says what the caller may do in the whole case, not only on these routes:

* `view`: see everything, save an own workspace, export, make reports, comment, duplicate the case.
* `edit`: also change and add things. Otherwise 403 `view_only`.
* `owner`: also archive, share and delete the case, read its audit trail, and delete a model that comes from
  the images. Otherwise 403 `owner_only`.

A person with the role `viewer` never has more than `view`, and may neither comment nor duplicate a case nor
create one (403 `read_only_role`).

| Method | Path | Body → Response |
|---|---|---|
| GET | /cases | query `q, status=active\|archived\|all, region, pathology, procedure, modality, shared=all\|mine\|shared, sort=updated\|created\|name\|opened, limit=50, offset=0` → `Page<Case>` |
| GET | /cases/facets | query `status` as above → `{regions: [{value,count}], pathologies: [...], procedures: [...], modalities: [...]}` |
| POST | /cases | `{case_identifier, name, contains_phi?, pathology?, region?, procedure?, notes?, tags?}` → 201 `Case` |
| POST | /cases/sample | `{sample: "cranial"\|"spine"}` → 202 `{case: Case, job: Job}` |
| GET / PATCH | /cases/{id} | `Case`; GET records the visit, except with `X-Background: 1`. PATCH any editable field, `status` (owner only), or `reference_series_id` (409 `reference_in_use` if that would displace models, tracts or plans) |
| DELETE | /cases/{id} | owner only. Requires `?confirm=<case_identifier>`, else 422 `confirmation_required`. Destroys the case's encryption key, then its files and rows. 204 |
| POST | /cases/{id}/duplicate | `{name?, case_identifier?, include_plans: bool = false}` → 201 `Case`. The copy belongs to the caller. Shares, comments, the audit trail and earlier revisions of plans stay with the original. 413 `quota_exceeded` |
| GET / PUT | /cases/{id}/thumbnail | PNG or WebP, max 1 MB and 4096 × 4096 pixels (422 `bad_picture`). Without a saved picture, GET answers with the one of the reference series, or 404 |
| GET / PUT | /cases/{id}/workspace | per-user JSON (layout, active plan and stage, windows), max 256 KB. `{}` when unset |

The audit trail notes that somebody uses a case (`case.accessed`), once in 15 minutes per person. Seeing it
in the list of cases, with its thumbnail, does not count as use.

## 5. Uploads

Resumable and chunked. Chunks are encrypted at rest the moment they arrive. All of it needs edit access.

| Method | Path | Body → Response |
|---|---|---|
| POST | /cases/{id}/uploads | `{files: [{name, size}], options: UploadOptions}` → 201 `Upload` |
| GET | /cases/{id}/uploads | Uploads of this case that were not finished, newest first: `[{id, status: "receiving"\|"failed", created_by, created_at, expires_at, file_count, total_bytes, received_bytes}]` |
| GET | /uploads/{id} | `Upload` |
| PUT | /uploads/{id}/files/{file_id}/chunks/{index} | raw bytes; optional `X-Chunk-SHA256` (mismatch 422 `checksum_mismatch`). Idempotent. 204. 413 `quota_exceeded` when the storage of the owner has filled up since the upload was announced |
| POST | /uploads/{id}/complete | 202 `Job` (kind `ingest`). Asking again returns the same job. 409 `incomplete_upload` with `missing: [{file_id, name, chunks: int[]}]` |
| DELETE | /uploads/{id} | 204. Also stops the import if it is running |

`Upload = {id, case_id, status: "receiving"|"processing"|"done"|"failed"|"aborted", chunk_size,
files: [{id, name, size, chunks, received: int[]}], options, expires_at}`

`UploadOptions = {deidentify: bool = true, kind: "auto"|"mask"|"activation" = "auto", sequence?: Sequence,
reference_series_id?: string, mesh_space: "auto"|"RAS"|"LPS" = "auto", mesh_unit: "mm"|"cm"|"m" = "mm"}`

* A chunk has `chunk_size` bytes, the last one of a file the rest. Any other length is 422.
* Every chunk moves `expires_at` (24 h by default). After that time 410 `upload_expired`, and after the end of
  an upload 409 `upload_closed`.
* `status: "failed"`: after a problem of the server the files are kept until `expires_at`, and `complete` starts
  the import again. If the files themselves could not be read, they are deleted, and `complete` answers 409
  `upload_closed`.
* `files[].name` is the relative path without anything that could lead out of a folder. Files of different
  folders stay apart, and names that would be the same get a number, as in `a/IM1 (2)`.
* Limits: 413 `too_many_files`, `file_too_large`, `upload_too_large`, and `quota_exceeded` for the storage of
  the owner of the case. Only empty files: 422 `empty_upload`.
* `deidentify` is always true if the institution of the owner demands it.

Accepted, detected **by content**: DICOM (any extension, single, multi-frame, compressed), ZIP (nested
folders), NIfTI-1/2, NRRD/NHDR, STL, OBJ, PLY, GLTF/GLB, TRK, TCK, FSL `bval`/`bvec`.

Files that belong together (`.hdr` and `.img`, `.nhdr` and its data file, `.gltf` and `.bin`, an image
and its `bval`/`bvec` or JSON description) must lie in the same folder of the same upload or archive.
If it is not certain which files belong together, the image is rejected with the reason; it is never
joined with data from another folder.

Ingest `Job.result = {series_ids, segmentation_ids, mesh_ids, tractogram_ids, rejected: [{file, reason}], warnings: Warning[]}`
where `Warning = {code, severity: "info"|"warning"|"error", message}`. Many files that were refused for the same
reason share one entry of `rejected`, whose `file` is then a description such as `120 other files`.

## 6. Series

`Series = {id, case_id, modality: "MR"|"CT"|"OTHER", sequence: Sequence, sequence_source: "header"|"inferred"|"user",
description, source_format: "dicom"|"nifti"|"nrrd"|"derived", dims: [nx,ny,nz], frames: int, spacing: [sx,sy,sz],
affine, to_world, dtype, unit: string, intensity: {min, max, p01, p50, p99},
window: {center, width}, acquisition_plane: "axial"|"coronal"|"sagittal"|"oblique"|"isotropic",
num_files, size_bytes, warnings: Warning[], deidentified: bool, metadata: object,
derived_from: string|null, registration_id: string|null, created_at}`

`Sequence`: `T1` `T1C` `T2` `FLAIR` `DWI` `ADC` `SWI` `CT` `CTA` `MRA` `MRV` `DTI` `FMRI` `PD` `OTHER`

* `unit` is a text to show: `HU`, `a.u.` (arbitrary, as in most MR images), `z` or empty for a statistic and for
  a label map, and for maps whose header states it `10⁻⁶ mm²/s`, `10⁻³ mm²/s`, `mrad` or `rad`.
* `metadata` holds what is useful of the header and does not identify anybody, such as `series_number`,
  `slice_thickness_mm`, `image_type`, `echo_time_ms`, `contrast_agent`, `b_values`, `b_vectors_ras`,
  `frame_spacing_s`. A key without a value may be missing or null.
* `metadata.role` is there when the values are not the plain signal of an acquisition: `reformat`,
  `projection`, `map`, `average` or `phase` (calculated by the scanner), `activation` (with `statistic`),
  `label_map` (with `labels`; the image was made to carry the masks of an uploaded label map).
  `metadata.derived_from` then describes the series it was calculated from, if that came with the same upload.
* `derived_from` is something else: the id of the series that a deformable registration resampled.
* `warnings` ends with `unregistered` as long as the place of the series relative to the reference series is
  not known. `severity` is `warning` if the headers contradict each other, else `info`.

**Order.** `GET /cases/{id}/series` lists the examinations in the order they arrived, and the series of each by
their number.

**Reference series.** The import chooses it for the first images of a case, and again when the reference series
is deleted: anatomical images with one time point first; then the best resolution, in steps of half a
millimeter; then acquired images before reformats, projections and other calculated ones; then by sequence
(`T1C`, `T1`, `CTA`, `CT`, `T2`, `FLAIR`, `MRA`, `MRV`, `PD`, `SWI`, `OTHER`); then the one with more voxels. The user
can choose another one (`PATCH /cases/{id}`).

| Method | Path | Notes |
|---|---|---|
| GET | /cases/{id}/series | `Series[]` |
| GET / PATCH / DELETE | /series/{id} | PATCH `{sequence?, description?, window?}`; a new `sequence` makes `sequence_source` `user` and can change `modality` and `unit`. DELETE: 409 `in_use` with `segmentation_ids` if segmentations were drawn on it, unless `?cascade=true` (owner only if models were made from them); 409 `reference_in_use` for a reference series that models or plans need |
| GET | /series/{id}/volume?frame=0 | Volume bytes. Immutable; `ETag` + `Cache-Control: private, no-store` |
| GET | /series/{id}/thumbnail | PNG |
| GET | /series/{id}/download?format=nifti\|nrrd\|original | `original` is a ZIP of the stored source files, byte-identical; with de-identification these are the cleaned copies. 409 `no_original` for a series that NeurOptra computed. `nifti` and `nrrd` keep the coordinates of the scan. For a series that a registration has moved they come in a ZIP with a `manifest.json`, whose `to_world_rows` leads to the case world |

### Registration

`Registration = {id, case_id, moving_series_id, fixed_series_id, mode: "rigid"|"affine"|"deformable",
matrix (moving series RAS → fixed series RAS), metric: {name, before, after}, inverse_consistency_mm: number|null,
overlap_fraction, quality: "good"|"review"|"failed", checks: [{name, passed, detail}],
status: "unreviewed"|"accepted"|"rejected", resampled_series_id: string|null, created_at}`

`resampled_series_id` is set for a `deformable` registration only, and not when its quality is `failed`: no
images are kept from a result whose checks failed.

| Method | Path | Notes |
|---|---|---|
| POST | /series/{id}/register | The series of the path is the moving one. `{fixed_series_id, mode}` → 202 `Job`, result `{registration_id}`. 409 `reference_series`: the reference series cannot be moved, except in the mode `deformable`, which moves nothing |
| GET | /cases/{id}/registrations | `Registration[]`, newest first |
| PATCH | /registrations/{id} | `{status: "accepted"\|"rejected"}`, see below |

* Accepting `rigid` or `affine` sets `to_world` of the moving series. Series of the same frame of reference
  move along, unless the fixed series is one of them; so do series that were registered to it. Another
  registration that placed this series before goes back to `unreviewed`. Rejecting takes the placement back.
* Accepting `deformable` keeps the resampled series, which lies on the grid of the fixed one. Rejecting deletes
  it (409 `in_use` if segmentations were drawn on it); afterwards it cannot be accepted (409 `result_deleted`).
* 409 `registration_failed` for `quality: "failed"`, `registration_cycle` if the fixed series was itself placed
  relative to the moving one, `reference_series` as above.

## 7. Jobs

`Job = {id, case_id, kind: "ingest"|"segment"|"mesh"|"register"|"sample"|"export", status: "queued"|"running"|"done"|"failed"|"cancelled",
progress: 0..1, stage: string, result: object|null, error: string|null, created_at, updated_at}`

| GET | /jobs/{id} | `Job` |
|---|---|---|
| GET | /cases/{id}/jobs?active=true | `Job[]`, newest first |
| POST | /jobs/{id}/cancel | 202 `Job`. Needs edit access. A running job ends at its next step, which can take some seconds |

`stage` and `error` are texts for the user. A job whose worker disappeared is started again; after the second
time it fails and says so.

## 8. Segmentations

`Segmentation = {id, case_id, series_id, name, structure: StructureKey, color, method, review_status,
version, voxel_count, volume_ml, algorithm: {name, version, kind: "classical"|"atlas"|"ai_model", params}|null,
confidence: {score: 0..1, basis: string}|null, limitations: string[], quality: MaskQuality|null,
edited_fraction: number|null, reviewed_by: {id, full_name}|null, reviewed_at, mesh_id: string|null,
mesh_outdated: bool, created_at, updated_at}`

* `method`: `automated` (algorithm working on this patient's voxels), `estimated` (inferred from an atlas or
  a geometric rule, not directly seen in the image), `manual`, `edited` (automated, estimated or imported,
  then corrected by a person), `imported`.
* `volume_ml` is measured in case world, like the volume of a model. It equals the volume in the scan unless
  an accepted affine registration has changed the size of the series; then `limitations` ends with a sentence
  that names the difference in percent and the volume in the scan.
* `edited_fraction`: the voxels in which an edited mask differs from the last version that no person had
  edited, divided by all voxels in either of the two.
* `review_status`: `unreviewed` | `approved` | `rejected`. Any voxel change and another `structure` reset it to
  `unreviewed`.
* `mesh_outdated`: the model of this segmentation shows an earlier version of the voxels or an earlier place
  of the series.

`MaskQuality = {components, largest_component_fraction, holes, touches_border: bool, notes: string[]}`

| Method | Path | Notes |
|---|---|---|
| GET | /series/{id}/segmentation-capabilities | `[{structure, label, group, supported, kind: "classical"\|"atlas"\|"ai_model"\|"manual", yields: "automated"\|"estimated"\|null, reason, requires: string[]}]` for **every** structure in the catalogue |
| POST | /cases/{id}/segmentations/auto | `{series_id, structures: StructureKey[], build_meshes: bool = true}` → 202 `Job`, result `{segmentation_ids, mesh_ids, skipped: [{structure, reason}]}` |
| GET | /cases/{id}/segmentations | `Segmentation[]` |
| POST | /cases/{id}/segmentations | `{series_id, name, structure, color?}` → 201, an empty mask |
| GET / PATCH / DELETE | /segmentations/{id} | PATCH `{name?, structure?, color?, review_status?}`. DELETE keeps a model that was built from it, with `segmentation_id: null` |
| GET | /segmentations/{id}/mask?version= | Mask bytes, header `X-Mask-Version` |
| PUT | /segmentations/{id}/mask | Mask bytes; headers `X-Base-Version` (409 `version_conflict` with `current_version` if stale) and optional `X-Edit-Note` (percent-encoded). → `Segmentation`. Unchanged voxels make no new version |
| POST | /segmentations/{id}/duplicate | 201 `Segmentation`. The copy of an edited one starts with the unedited version, so that `edited_fraction` stays true |
| GET | /segmentations/{id}/versions | `[{version, method, voxel_count, volume_ml, note, created_at, created_by}]`, newest first |
| POST | /segmentations/{id}/revert | `{version}` → `Segmentation` (as a new version) |
| POST | /segmentations/{id}/mesh | `MeshOptions` → 202 `Job`, result `{mesh_id, mesh_version_id}`. If there is a model already, it gets an `edited` version that becomes current. Without a voxel: 422 `empty_mask` |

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
* `edited` is a correction of the reconstruction and becomes `current_version`. `simulated` is a surgical step
  and never becomes `current_version`, whatever the mesh comes from.
* `volume_ml` is null when the surface is not closed. All metrics are recomputed by the server.
* `deviation` compares an `original` version with the voxel surface and an `edited` one with the original. It
  is null for `simulated` versions, which are meant to differ, and for surfaces that were not built from voxels.
* `outdated` has the same meaning as `mesh_outdated` of a segmentation.
* The geometry must have triangles (422 `empty_mesh`) and may have up to 512 MB (`NEUROPTRA_MAX_GEOMETRY_MB`).

| Method | Path | Notes |
|---|---|---|
| GET | /cases/{id}/meshes?plan_id= | case-level meshes, plus those of the plan when given |
| POST | /cases/{id}/meshes | multipart: `meta` = JSON `{name, structure, group?, color, opacity?, origin: "simulation"\|"imported", plan_id?, parent_mesh_id?, label}`, `geometry` = NPMG (gzip allowed) → 201 `Mesh`. `simulation` needs a `plan_id` (422 `plan_required`) |
| GET / PATCH / DELETE | /meshes/{id} | PATCH `{name?, structure?, group?, color?, opacity?}`. DELETE of an imaging-derived mesh: owner only. A deleted mesh is no longer listed, but its geometry stays readable for the plans that show it |
| GET | /meshes/{id}/versions | `MeshVersion[]`, newest first |
| POST | /meshes/{id}/versions | multipart: `meta` = JSON `{kind: "edited"\|"simulated", label, plan_id?, parent_version_id}`, `geometry` → 201 `MeshVersion`. `simulated` needs a `plan_id` (422 `plan_required`); `edited` ignores it, because corrections belong to the case. A geometry that the mesh already has returns the existing version with 200, for `edited` never a simulated one; with `edited` that version becomes current |
| POST | /meshes/{id}/restore | `{version_id}` → `Mesh`. Makes an `original` or `edited` version current; 409 `simulated_version` for others |
| GET | /mesh-versions/{id}/geometry?lod=0\|1 | NPMG bytes. `lod=1` is a preview of at most 20 000 triangles for progressive loading; never use it for measurement or editing |
| POST | /meshes/{id}/voxelize | `{series_id, version_id?, name}` → 201 `Segmentation` (mesh → mask), from the current version by default. The surface must be closed (422 `mesh_not_closed`) and enclose a voxel (422 `empty_mask`). From a `simulated` version, `method` is `manual` and `limitations` says so |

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
| PUT | /plans/{id} | `{revision, name?, description?, approach?, is_preferred?, data?}` → `Plan` with `data: null`, because the caller has just sent it. 409 `revision_conflict` with `current_revision` when `revision` is stale. At most one plan of a case is preferred |
| POST | /plans/{id}/branch | `{name, from_stage_id?}` → 201 `Plan` (stages up to and including `from_stage_id`; 422 `unknown_stage` if there is none) |
| POST | /plans/{id}/duplicate | `{name}` → 201 `Plan` |
| DELETE | /plans/{id} | 204; its simulated meshes go with it, except those that other plans use |
| GET | /plans/{id}/versions | `[{revision, created_at, created_by, stage_count}]` |
| POST | /plans/{id}/restore | `{revision}` → `Plan` (as a new revision) |
| POST | /plans/{id}/report | `ReportRequest` → `application/pdf` |
| POST | /plans/{id}/presentation | `ReportRequest` → PPTX |

`ReportRequest = {images: [{stage_id: string|null, caption, png: base64}], sections: string[], notes?: string}` — at most
40 images, 40 MB in total (413 `payload_too_large`); PNG, JPEG or WebP, with or without a `data:` prefix
(422 `bad_picture`). `sections` chooses from `summary`, `stages`, `trajectories`, `measurements`, `structures`,
`imaging`, `notes` and `limitations`. An empty list means all. The limitations are always included, and so is
the list “Before you rely on this plan” right after the opening. A picture with a `stage_id` gets the words
“Simulated surgical plan.” or “Reconstruction from medical images.” before its caption. Measurements,
structures and operations are read from the stored plan, not from the request.

**Revisions.** Every PUT is one, and the workstation saves by itself. Kept are the first and the current
revision, all of the last 24 hours, the last of each hour for 30 days, and then the last of each day.

**Audit trail.** `plan.updated` is written once per stretch of work and not for every revision: when the
revision before was by somebody else or more than ten minutes ago, and when the preferred plan changes.

## 12. Exports

Everybody who sees the case can export, and every export is audited. Units are millimetres unless the format
prescribes otherwise.

| Method | Path | Notes |
|---|---|---|
| POST | /cases/{id}/exports/models | `{items: [{mesh_version_id, name?, color?, transform?: number[16] column-major}], format: "stl"\|"obj"\|"ply"\|"glb", space: "RAS"\|"LPS", combined: bool}` → one file, or a ZIP with `manifest.json`. Too many triangles for one export: 422 `export_too_large` |
| POST | /cases/{id}/exports/segmentations | `{segmentation_ids, format: "nifti"\|"nrrd"\|"dicom-seg", combined: bool}` → file or ZIP. `dicom-seg` needs a series that was imported from DICOM (422 `no_dicom_source`) |
| GET | /plans/{id}/measurements.csv | CSV. The first column has the identifier of the case, and another one tells original from simulated anatomy |
| POST | /cases/{id}/exports/log | `{kind: "screenshot"\|"video", detail?}` → 204, audits exports produced in the browser. Of `detail` it keeps `format`, `view`, `content` (`3d`, `panes`, `turn` or `plan`), the numbers `width`, `height`, `seconds`, `frames`, `count` and `steps`, and `plan_id` and `stage_id`. Everything else is dropped, free text above all |

**Models** lie in case world, the coordinates of the reference series. GLB is written in metres, +Y up, as the
format requires, with a root node transform from RAS millimetres. STL, OBJ and PLY say in their header or
comment `NeurOptra, research only; SPACE=RAS; UNIT=mm; KIND=…; SOURCE=…`, with `SPACE=RAS` or `SPACE=LPS`.
`KIND` is `original`, `edited` or `simulated`, and `SOURCE` how the structure was found; a file with several
structures joins the words with `+`. The header of an STL file has 80 bytes and holds as many of these marks as
fit. In a GLB file they are in the `extras` of each node. The name of a model that is not a plain
reconstruction ends with `, estimated`, `, edited` or `, simulated`, in the name of the file and inside it.
In `manifest.json`, a model that the plan has moved has `transform_rows` besides the `kind` of its stored
version.

**Masks** stay voxel for voxel on the grid of their series and in its coordinates. `manifest.json` names for each
series `coordinates` (a sentence) and `to_world_rows`: the matrix from the series to case world, 4 × 4, row by
row, or null if the series is not aligned. A single file of a series that a registration has moved comes in a
ZIP with this list.

## 13. Collaboration

| Method | Path | Notes |
|---|---|---|
| GET | /cases/{id}/shares | `[{id, user: {id, email, full_name}, permission, expires_at, created_at}]`, for everybody who sees the case |
| POST | /cases/{id}/shares | owner only. `{email, permission: "view"\|"edit", expires_at?}` → 201; changes the share if this person has one. The grantee must be a verified user (404 `no_such_user`); outside the owner's institution only if its settings allow it (403 `external_sharing_disabled`). Nobody is notified |
| PATCH / DELETE | /shares/{id} | PATCH `{permission?, expires_at?}`, owner only. DELETE: the owner, or the person it was given to |
| GET / POST | /cases/{id}/comments | `Comment = {id, user: {id, full_name}, body, anchor: {plan_id?, stage_id?, point?: [x,y,z]}\|null, resolved, created_at}` |
| PATCH / DELETE | /comments/{id} | PATCH `{body?, resolved?}`; body only by its author (403 `not_the_author`), `resolved` by everybody who may comment. DELETE: its author or the owner of the case |
| GET | /cases/{id}/audit | query `action?, before?, limit=100` → `Page<AuditEntry>`, owner only |

`max_share_days` of the owner's institution limits `expires_at`: a later end or none becomes the latest one
allowed. A share stops working when it expires, and as soon as the institution forbids sharing outside.

## 14. System

| GET | /health | `{status: "ok", version}` — unauthenticated liveness |
|---|---|---|
| GET | /health/ready | 200 if all three are `ok`, else 503: `{database, storage, queue}`, each `ok` or `unavailable`, the database also `migrations pending`. Unauthenticated |
| GET | /system/capabilities | `{version, environment, job_backend, features: {[name]: {available, reason}}, models: [{id, name, version, structures, required_sequences, available, reason, license, intended_use, source: string\|null}]}` |
| GET | /system/structures | the structure catalogue: `[{key, label, group, region: "cranial"\|"spinal"\|"any", color, opacity, critical: bool}]` |

`features`: `import`, `registration`, `segmentation`, `meshing`, `model_export`, `segmentation_export`,
`sample_cases`, `reports`, `presentations`, `email`. A function is not available if it is not installed or not
configured, and one that works in the background also not while no worker is running. `reason` says which.

## 15. Error codes

| Status | Codes |
|---|---|
| 400 | `bad_request`, `invalid_gzip`, `invalid_token` |
| 401 | `not_authenticated`, `session_expired`, `invalid_credentials`, `mfa_required`, `mfa_enrollment_required` |
| 403 | The case: `owner_only`, `view_only`, `read_only_role`, `not_the_author`, `external_sharing_disabled`. The account: `account_disabled`, `invitation_required`, `admin_only`, `mfa_required_by_institution`. The request: `csrf_failed` |
| 404 | `not_found`, `invalid_invitation`, `no_such_user` |
| 405 | `method_not_allowed` |
| 409 | Somebody else was faster: `revision_conflict`, `version_conflict`, `conflict` (what the request refers to was changed or deleted at the same moment). Images: `in_use`, `reference_in_use`, `reference_series`, `registration_failed`, `registration_cycle`, `result_deleted`, `no_original`. Models: `simulated_version`. Uploads: `incomplete_upload`, `upload_closed`. Accounts: `account_exists`, `already_member`, `other_institution`, `last_admin`, `own_account`, `member_active`, `mfa_already_enabled`, `mfa_not_enabled`, `no_pending_setup`, `no_code_needed` |
| 410 | `upload_expired` |
| 413 | `payload_too_large`, `plan_too_large`, `too_many_files`, `file_too_large`, `upload_too_large`, `quota_exceeded` |
| 415 | `unsupported_encoding` (a request body that is compressed with anything but gzip) |
| 422 | `validation_error`, `invalid_value`, `confirmation_required`, `weak_password`, `invalid_password`, `invalid_code`, `checksum_mismatch`, `empty_upload`, `empty_mask`, `empty_mesh`, `too_large`, `plan_required`, `unknown_mesh_version`, `unknown_stage`, `bad_picture`, `export_too_large`, and the codes of the imaging library when a request uses it directly, such as `mesh_not_closed`, `bad_mesh` and `no_dicom_source` |
| 429 | `locked` and `too_many_invitations`, with `Retry-After`. The reverse proxy of `deploy/` adds `too_many_requests` |
| 500 | `internal_error` (`detail` names the number of the request in the log), `stored_file_damaged` |
| 503 | `database_unavailable`, `email_unavailable`, `engine_unavailable` (a part of the program is not installed). The reverse proxy of `deploy/` adds `unavailable` |

Errors of background jobs have no code: the job is `failed`, and its `error` is a sentence for the user.
