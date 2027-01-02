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

* Volumes are stored and served re-ordered to closest-canonical RAS+ axes, without resampling; an oblique
  acquisition keeps its obliquity in `affine`. Only DICOM slices of a tilted gantry or at uneven distances are
  interpolated to a regular grid at the import, with the warning `gantry_tilt` or `uneven_spacing`.
* `Series.affine`: 4×4 row-major, voxel → series RAS.
* `Series.to_world`: 4×4 row-major, series RAS → case world. Identity for the reference series and for the
  rest of its examination: series with the same DICOM FrameOfReferenceUID or, where a file names none, with
  the same voxel grid. Otherwise set by an accepted registration.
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

`AuthState = {status, user: User|null, csrf_token: string|null, idle_timeout_seconds: int, expires_at: string|null,
registration: "open"|"invitation"}` with `status`: `anonymous` | `mfa_required` | `mfa_enrollment_required` |
`authenticated`. `registration` says whether anybody can create an account here, also to somebody without a session.
The two intermediate states only grant access to the endpoints needed to complete them; all others answer
401 with the name of the state as the code. `user` is null while a code is still required. `expires_at` is
the absolute end of the session, whatever the person does; the idle timeout comes on top.

`User = {id, email, full_name, title: string|null, specialty: string|null, affiliation: string|null, role,
institution: {id, name}|null, email_verified, mfa_enabled, created_at}`. `affiliation` is what the person says about their
place of work. It gives no access; only the membership in an `institution` does.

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
| GET | /auth/invitations/{token} | `{email, institution_name, role, expires_at, archived_retention_days: int\|null}`. The last one says after how many days the institution destroys archived cases; for cases that somebody brings along, the days count from the day they join. Used, withdrawn or expired: 404 `invalid_invitation` |

With an `invite_token`, `email` must be the invited address. If it already has an account, `password` is
the current password of that account, which then moves to the institution: 409 `account_exists` if the
password is wrong, `already_member` if it is there already, `other_institution` if it belongs to another one.
If the account has a second factor, `code` takes a TOTP or recovery code; without one or with a wrong one the
answer is 422 `invalid_code` for the field `code`. This counts as a sign-in for the lockout below.

Without a mail server, register (except by invitation), resend-verification and forgot-password answer 503
`email_unavailable`. All routes of this table except logout and session take at least a fixed time (350 ms
by default), so that their duration does not show whether an account exists.

Lockout: 5 failures per account in 15 min, and 30 per client address, where all addresses of an IPv6 /64
network count as one. Codes of the second factor have a limit of their own, also 5. Password policy: 12 to 256
characters, not containing the email's local part, not in the bundled common-password list, and neither a
short unit repeated nor a straight run such as `abcdefghijkl`. Argon2id.

### Account

| Method | Path | Body → Response |
|---|---|---|
| GET / PATCH | /account | `User`; PATCH `{full_name?, title?, specialty?, affiliation?}` |
| POST | /account/password | `{current_password, new_password}` → `{message}`; revokes other sessions. 422 `invalid_password` if the current one is wrong, `weak_password` for the new one |
| POST | /account/mfa/setup | `{password}` → `{secret, otpauth_uri, qr_svg}`. 422 `validation_error` for the field `password` without one, `invalid_password` if it is wrong. Not needed within ten minutes after signing in, when the session waits for a second factor that the institution requires. 409 `mfa_already_enabled`: another phone needs the second factor to be turned off first |
| POST | /account/mfa/confirm | `{code}` → `{recovery_codes: string[10], auth: AuthState}`, and an email to the owner. 422 `invalid_code`, 409 `no_pending_setup` |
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

Everybody else gets 403 `admin_only`, and 404 on the routes that name a member or an invitation.

| Method | Path | Body → Response |
|---|---|---|
| GET | /institution | `{id, name, created_at, member_count, case_count, storage_bytes, settings}` |
| PATCH | /institution/settings | `Settings = {idle_timeout_minutes: 5..240, require_mfa: bool, allow_external_sharing: bool, max_share_days: int\|null, archived_retention_days: int\|null, force_deidentification: bool}`. 409 `mfa_not_enabled` when an administrator without a second factor turns `require_mfa` on |
| GET | /institution/members | `[User & {disabled, last_login_at, case_count}]` |
| PATCH | /institution/members/{user_id} | `{role?, disabled?}`; an institution always keeps one active admin (409 `last_admin`) |
| POST | /institution/members/{user_id}/reset-mfa | `User & {…}` as above. Turns off the second factor of a member who lost it, ends all their sessions and sends them an email. 409 `own_account` for oneself, `mfa_not_enabled` |
| POST | /institution/members/{user_id}/transfer-cases | `{to_user_id}` → `{transferred: n}`. Only for a disabled member (409 `member_active`). The new owner is an active member who is not a `viewer`. Each case gets an entry in the audit trail, and the person whose cases they were gets an email with their number |
| GET / POST | /institution/invitations | `[{id, email, role, expires_at, created_at}]`; POST `{email, role}` → 201, replaces an earlier invitation of this address. 409 `already_member`, 503 `email_unavailable`, 429 `too_many_invitations` with `Retry-After`: an institution sends three per hour to an address, and 50 per hour in all |
| DELETE | /institution/invitations/{id} | 204. 404 if it was accepted, replaced or withdrawn already |
| GET | /institution/audit | query `action?, user_id?, before?, limit=100` → `Page<AuditEntry>` |
| GET | /institution/audit/verify | `{ok, checked, first_broken_id}` verifies the hash chain |
| GET | /institution/audit.csv | CSV |

`AuditEntry = {id, created_at, user: {id, email, full_name}|null, action, resource_type, resource_id,
case_id, ip, detail: object, people: {[id]: name}}`. `people` has the names of the users whose ids stand in `detail`, also
of those who have left. Entries never contain patient names or file contents.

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
* `owner`: also archive, share and delete the case, read its audit trail, delete a model that comes from the
  images, and reserve models (`owner_only`, section 9), which nobody else may change then. Otherwise 403 `owner_only`.

A person with the role `viewer` never has more than `view`, and may neither comment nor duplicate a case nor
create one (403 `read_only_role`).

| Method | Path | Body → Response |
|---|---|---|
| GET | /cases | query `q, status=active\|archived\|all, region, pathology, procedure, modality, shared=all\|mine\|shared, sort=updated\|created\|name\|opened, limit=50, offset=0` → `Page<Case>` |
| GET | /cases/facets | query `status` as above → `{regions: [{value,count}], pathologies: [...], procedures: [...], modalities: [...]}` |
| POST | /cases | `{case_identifier, name, contains_phi?, pathology?, region?, procedure?, notes?, tags?}` → 201 `Case` |
| POST | /cases/sample | `{sample: "cranial"\|"spine"}` → 202 `{case: Case, job: Job}` |
| GET / PATCH | /cases/{id} | `Case`; GET records the visit, except with `X-Background: 1`. PATCH any editable field, `status` (owner only; 409 `jobs_running` for archiving while a job is still working in the case), or `reference_series_id` (409 `reference_in_use` if that would displace models, tracts or a plan that holds a position, see section 6). While the case is archived, only `status` |
| DELETE | /cases/{id} | owner only. Requires `?confirm=<case_identifier>`, else 422 `confirmation_required`. Destroys the case's encryption key, then its files and rows. 204 |
| POST | /cases/{id}/duplicate | `{name?, case_identifier?, include_plans: bool = false}` → 201 `Case`. The copy belongs to the caller. Shares, comments, the audit trail and earlier revisions of plans stay with the original. 413 `quota_exceeded`, also when the documents of the copied plans do not fit into the caller's space for plans; 409 `conflict` when the case kept changing while it was copied |
| GET / PUT | /cases/{id}/thumbnail | PNG or WebP, max 1 MB and 4096 × 4096 pixels (422 `bad_picture`, 413 `quota_exceeded`). Deleting a series, a segmentation, a model or a fiber tract deletes the saved picture as well, because it can show what is gone. Without a saved picture, GET answers with the one of the reference series, or 404 |
| GET / PUT | /cases/{id}/workspace | per-user JSON (layout, active plan and stage, windows), max 256 KB. `{}` when unset |

The audit trail notes that somebody uses a case (`case.accessed`), once in 15 minutes per person. Seeing it
in the list of cases, with its thumbnail, does not count as use.

An archived case cannot be changed. Every request that needs edit access and changes something in it answers
403 `case_archived`, also for the owner. Viewing, commenting, exporting, copying, sharing and deleting the case
go on working. The one exception is DELETE /uploads/{id}: giving up an upload adds nothing and deletes its parts.

## 5. Uploads

Resumable and chunked. Chunks are encrypted at rest the moment they arrive. All of it needs edit access.

| Method | Path | Body → Response |
|---|---|---|
| POST | /cases/{id}/uploads | `{files: [{name, size}], options: UploadOptions}`, up to 16 MB → 201 `Upload` |
| GET | /cases/{id}/uploads | Uploads of this case that were not finished, newest first: `[{id, status: "receiving"\|"failed", created_by, created_at, expires_at, file_count, total_bytes, received_bytes}]` |
| GET | /uploads/{id} | `Upload` |
| PUT | /uploads/{id}/files/{file_id}/chunks/{index} | raw bytes; optional `X-Chunk-SHA256` (mismatch 422 `checksum_mismatch`). Idempotent. 204. 413 `quota_exceeded` when the storage of the owner has filled up since the upload was announced |
| POST | /uploads/{id}/complete | 202 `Job` (kind `ingest`). Asking again returns the same job. 409 `incomplete_upload` with `missing: [{file_id, name, chunks: int[]}]` |
| DELETE | /uploads/{id} | 204. Also stops the import if it is running. Possible while the case is archived, too |

`Upload = {id, case_id, status: "receiving"|"processing"|"done"|"failed"|"aborted", chunk_size,
files: [{id, name, size, chunks, received: int[]}], options, expires_at}`

`UploadOptions = {deidentify: bool = true, kind: "auto"|"mask"|"activation" = "auto", sequence?: Sequence,
reference_series_id?: string, mesh_space: "auto"|"RAS"|"LPS" = "auto", mesh_unit: "mm"|"cm"|"m" = "mm"}`

* A chunk has `chunk_size` bytes, the last one of a file the rest. A shorter one is 422, a longer one 413
  `payload_too_large`.
* Every chunk moves `expires_at` (24 h by default). After that time 410 `upload_expired`, and 404 once the hourly
  cleanup has removed the upload. After the end of an upload 409 `upload_closed`.
* `status: "failed"`: after a problem of the server the files are kept until `expires_at`, and `complete` starts
  the import again. If the files themselves could not be read, they are deleted, and `complete` answers 409
  `upload_closed`.
* `files[].name` is the relative path without anything that could lead out of a folder. Files of different
  folders stay apart, and names that would be the same get a number, as in `a/IM1 (2)`. With `deidentify` they are
  replaced (`file_0001.dcm`) as soon as the import has used the files or the upload is given up.
* Limits: 413 `too_many_files`, `file_too_large`, `upload_too_large`, and `quota_exceeded` for the storage of
  the owner of the case. Only empty files: 422 `empty_upload`.
* `deidentify` is always true if the institution of the owner demands it.
* `reference_series_id` gives surfaces, fiber tracts and, with the kind `activation`, activation maps the place of that
  series. A map moves along with the series from then on, unless the frames of reference of the two contradict each
  other. When the series is deleted, the map goes by another one in the same place that is of the same examination or
  has the voxels of the map. Without one it stays where it is, and nothing confirms its place. Surfaces and tracts are
  placed once: when the series is moved later, they are `outdated`. A deformed copy that nobody has accepted cannot be
  chosen (409 `registration_unreviewed`). The import fails with the reason if the series was deleted in the meantime,
  or moved, when there are surfaces or tracts.
* Masks are put onto the series that `reference_series_id` names if the kind is `mask` or `activation`, or
  `auto` and none of the uploaded files has the ending of a surface or tract file; what a ZIP file holds does not count. A file is rejected with the
  reason if its masks lie wholly outside of that series, or if one of the two does not say how or where the patient lies
  in it and their voxel grids differ.
* If no series is named for a mask, the import takes the one that its file names, else one with the same voxel grid, else
  one that shows the place of the mask. Where several fit, it takes the one with the most similar voxels. Of several with
  the same voxels, this is the series of the case that was added first, which need not be the reference series, or else
  the image of the upload that would become the reference series. If nothing says that the images are of one examination,
  those of the upload go before the series of the case, and the warning `several_series_fit` names the series and the
  masks that were put onto it, of many the first four and how many more there are. It is `warning` if the choice decides
  where they lie in the case, else `info`. The file is rejected with the reason if the images that fit are of several
  examinations and none of them came with the mask, or those that did are of several as well. If no image fits, the mask
  is stored on a grid of its own (`metadata.role` `label_map`, section 6). A file that does not say how the patient lies
  in it is rejected, unless exactly one image of the same upload does not say it either and has the same voxel grid.
* The warning `mask_grid` says that a mask was put onto the series that was named, although it has the voxels of another
  one or was cut out of it, and nothing says that both lie in the same place. It names both, and so do the
  `limitations` of the mask.
* The warning `map_grid` is about a map with the voxels of another series of the case than the one that was named. As
  `info` it says that the map was not placed like the reference series for that reason; as `warning`, that it was
  nevertheless placed like the series that was named. It also comes with images that are added after the map.
* An activation map in DICOM format lies where its header says. The warning `map_frame` says that the series that was
  named for it was not used.
* The warning `unregistered` (`warning`) of an import says that nothing confirms where its surfaces or fiber tracts lie:
  the series that was named for them is not aligned with the reference series, or none was named although not all series
  of the case are known to lie in one place, because one is not aligned with the reference series or was moved by a
  registration. Files without a named series then count as not aligned until they are uploaded again with one: a surface
  has `quality.placed_with = {unnamed: true}`, a tract `unaligned: true` with `series_id: null`. Files that come before
  the first series bring no warning, and a surface has `placed_with = {before_images: true}`. Once an import adds series
  and not all series of the case are known to lie in one place, such a surface gets `unnamed` too, and such a tract is
  `unaligned`. Both lose the mark when series are deleted and all others lie in one place again.
* The warning `series_faults` says how many of the imported series have a note of the severity `error`, or a note that
  images are missing, were left out, or may stand in the wrong volume (`fewer_images`, `series_in_parts`,
  `incomplete_frames`, `extra_images`, `uncertain_frames`, `unexplained_images`). The notes themselves are in `warnings`
  of the series.
* When names are removed (`deidentify`), masks, models and tracts of one upload whose names became equal get a number.
  One without a known word is called "Imported mask", "Imported model" or "Imported tracts", with its side if the name tells one ("Imported mask, L"), but a segment of a file with
  named segments goes by its number, as in "Segment 3". The note `names_shortened` (`info`) names them, of many the first
  four, except the segments that have only their own number.
* A full disk or a lack of memory during the import is not the fault of a file: the job fails, and the uploaded
  files are kept for another try.

Accepted, detected **by content**: DICOM (any extension, single, multi-frame, compressed), ZIP (nested
folders), NIfTI-1/2, NRRD/NHDR, STL, OBJ, PLY, GLTF/GLB, TRK, TCK, FSL `bval`/`bvec`.

A surface file may have up to 8,000,000 triangles, 24,000,000 points and 1,000 separate surfaces, a tract file up
to 5,000,000 streamlines and 60,000,000 points; one with more is rejected with the reason. So are GLTF files with
compressed geometry (Draco, meshopt), and surfaces with points that are no numbers or lie more than a kilometer
away. If the header of a surface has the marks `KIND` and `SOURCE` of an export of NeurOptra, the words `estimated`,
`edited` and `simulated` become part of its name. Where the marks say nothing, the words are taken from the name
of the file or of the surface in it. A joined file has them with `partly`; if it says nowhere how its surfaces
were made, or if the mark `SOURCE` of a surface, also of a single one, names `unknown`, the surface has the note
`sources_unknown`. The note `facing_unknown` says that a surface has too many
closed parts that face inward to find out which of them are cavities, so its volume may be wrong.

Files that belong together (`.hdr` and `.img`, `.nhdr` and its data file, `.gltf` and `.bin`, an image and its
`bval`/`bvec` or JSON description, a label map and its `<name>_labels.json` with the names and structures)
must lie in the same folder of the same upload or archive, unless an `.nhdr` or `.gltf` file names its data
file with another folder. If it is not certain which data file belongs to an image, the image is rejected with
the reason; it is never joined with data from a folder that it does not name. If it is not certain which table
or JSON file belongs to an image, or if a JSON description cannot be read, that file is listed under
`rejected`, and the image is imported without it; a description above 2 MB is not opened. `bval` and `bvec`
files of the same name with another number of values than volumes are not used, and the series has the warning
`diffusion_table_mismatch`.

Ingest `Job.result = {series_ids, segmentation_ids, mesh_ids, tractogram_ids, rejected: [{file, reason}], warnings: Warning[]}`
where `Warning = {code, severity: "info"|"warning"|"error", message}`. Many files that were refused for the same
reason share one entry of `rejected`, whose `file` is then a description such as `120 other files`.

The report on a de-identified upload names no files: `file` only says how many they are and of which type, as in
`3 files of type .nii`. So that whoever sent them can tell which ones are meant, an entry can have `count`, the
number of its files, `positions`, their places in the `files` of the upload (from 0), and `archives`, the places
of the ZIP files that hold its other files. Both lists end after 24 places. With `partial: true` the place of some
files is not known; these archives then hold at least one of them.

## 6. Series

`Series = {id, case_id, modality: "MR"|"CT"|"OTHER", sequence: Sequence, sequence_source: "header"|"inferred"|"user",
description, source_format: "dicom"|"nifti"|"nrrd"|"derived", dims: [nx,ny,nz], frames: int, spacing: [sx,sy,sz],
affine, to_world, dtype, unit: string, intensity: {min, max, p01, p50, p99},
window: {center, width}, acquisition_plane: "axial"|"coronal"|"sagittal"|"oblique"|"isotropic",
num_files, size_bytes, stored_bytes, warnings: Warning[], deidentified: bool, metadata: object,
derived_from: string|null, registration_id: string|null, created_at}`

`size_bytes` is what the voxels take uncompressed. `stored_bytes` is what the series takes of the storage: its compressed
voxels, its original files and its thumbnail.

`Sequence`: `T1` `T1C` `T2` `FLAIR` `DWI` `ADC` `SWI` `CT` `CTA` `MRA` `MRV` `DTI` `FMRI` `PD` `OTHER`

* `unit` is a text to show: `HU`, `a.u.` (arbitrary, as in most MR images), `z` or empty for a statistic and for
  a label map, and for maps whose header states it `10⁻⁶ mm²/s`, `10⁻³ mm²/s`, `mrad` or `rad`.
* `metadata` holds what is useful of the header and does not identify anybody, such as `series_number`,
  `slice_thickness_mm`, `image_type`, `echo_time_ms`, `contrast_agent`, `b_values`, `b_vectors_ras`,
  `frame_spacing_s`. A key without a value may be missing or null, and `b_values` has null for a volume whose
  weighting the file does not state.
* `metadata.role` is there when the values are not the plain signal of an acquisition: `reformat`,
  `projection`, `map`, `average` or `phase` (calculated by the scanner), `activation` (with `statistic`),
  `label_map` (with `labels`; the image was made to carry the masks of an uploaded label map).
  `metadata.derived_from` then describes the series it was calculated from, if that came with the same upload.
* `derived_from` is something else: the id of the series that a deformable registration resampled, or of the series of the
  same upload from which the images were calculated (a reformat, a projection, a map). It is null if that series is not in
  the case.
* `warnings` ends with `unregistered` as long as the place of the series relative to the reference series is
  not known. `severity` is `warning` if the headers contradict each other, else `info`. The copy that a
  deformable registration made has it until that registration is accepted; until then the copy can only be
  looked at (409 `registration_unreviewed` for everything that would build on it).
* The warning `uncertain_frames` says that the numbers and times of the images do not show for certain which of them
  belong to one volume. Nothing is left out for this reason. If only a part of the series was uploaded, a volume can hold
  images of two points in time, or from before and after a contrast agent was given; then the complete series should be
  uploaded.
* The warning `unexplained_images` says that the header does not tell how the images at one position differ. They are
  shown as frames, which are no time series, and `metadata.frame_spacing_s` is missing. If their numbers and times do not
  tell either which of them belong together, each frame can hold slices of several volumes.

**Order.** `GET /cases/{id}/series` lists the examinations in the order they arrived, and the series of each by
their number.

**Reference series.** The import chooses it for the first images of a case: anatomical images with one time point
first; then the best resolution, in steps of half a millimeter; then acquired images before reformats, projections and
other calculated ones; then by sequence (`T1C`, `T1`, `CTA`, `CT`, `T2`, `FLAIR`, `MRA`, `MRV`, `PD`, `SWI`, `OTHER`);
then the one with more voxels. When the reference series is deleted, another one takes over in the same order, but those
that are known to lie in its place come first. The user can choose another one (`PATCH /cases/{id}`), but no deformed
copy whose registration was not accepted.

An activation map does not take over from images. If only maps are left after images were deleted, the case has no
reference series, and the first map stands in for it: another map is `unregistered` unless its place relative to that one
is known. Images that are added then bring a new reference series. But if something in the case has a position, the map
becomes the reference series, and the new images have to be registered to it. So does another map in the same place if
the one that stands in is deleted. As long as nothing has a position, the next map only stands in.

As long as something in the case has a position, only a series can take over that is known to lie in the place of the
reference series, or of the map that stands in for it. Otherwise, choosing another one and deleting the present one are
refused with 409 `reference_in_use`, also when no other images are left. Models and fiber tracts have a position. A plan
has one if any of its revisions has `viewpoints`, `acpc` or an entry in one of the lists of a stage (section 11).

| Method | Path | Notes |
|---|---|---|
| GET | /cases/{id}/series | `Series[]` |
| GET / PATCH / DELETE | /series/{id} | PATCH `{sequence?, description?, window?}`; a new `sequence` makes `sequence_source` `user` and can change `modality` and `unit`. DELETE: 409 `in_use` with `segmentation_ids` if segmentations were drawn on it, unless `?cascade=true` (owner only if models were made from them); 409 `reference_in_use` for the reference series as described above; what `cascade` deletes does not count as a position |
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

* Accepting `rigid` or `affine` sets `to_world` of the moving series. The rest of its examination moves along,
  unless the fixed series belongs to it: series of the same frame of reference or, where a file names none, on
  the same voxel grid and of the same upload. Where that is not certain, a series stays where it is and has the
  warning `unregistered`. Series that were registered to it move along, too, and so do those that were added on
  its grid later and took over its place. Another registration that placed this series before goes back to
  `unreviewed`. Rejecting takes the placement back.
* Accepting `deformable` keeps the resampled series, which lies on the grid of the fixed one. Rejecting deletes
  it (409 `in_use` if segmentations were drawn on it); afterwards it cannot be accepted (409 `result_deleted`).
* 409 `registration_failed` for `quality: "failed"`, `registration_cycle` if the fixed series was itself placed
  relative to the moving one, `reference_series` as above, `registration_unreviewed` if the fixed series is a
  deformed copy that nobody has accepted.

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
  a geometric rule, not directly seen in the image), `manual`, `edited` (automated or imported, then corrected
  by a person), `imported`. A corrected estimate stays `estimated`, with its `edited_fraction`, as long as one
  voxel of the estimate is left in it, and becomes `edited` after that. With an `edited_fraction` of 1, `algorithm` and
  `confidence` are null, and `limitations` say what it began as and that nothing of that is left.
* `volume_ml` is measured in case world, like the volume of a model. It equals the volume in the scan unless
  an accepted affine registration has changed the size of the series. If that is more than 0.5 %, `limitations`
  ends with a sentence that names the difference in percent and the volume in the scan.
* `edited_fraction`: the voxels in which an edited mask differs from the last version that no person had
  edited, divided by all voxels in either of the two.
* `review_status`: `unreviewed` | `approved` | `rejected`. Any voxel change and another `structure` reset it to
  `unreviewed`.
* `mesh_outdated`: the current version of the model shows other voxels than the segmentation has now, or an
  earlier place of the series. It is the same as `outdated` of the model (section 9).

`MaskQuality = {components, largest_component_fraction, holes, touches_border: bool, notes: string[]}`

| Method | Path | Notes |
|---|---|---|
| GET | /series/{id}/segmentation-capabilities | `[{structure, label, group, supported, kind: "classical"\|"atlas"\|"ai_model"\|"manual", yields: "automated"\|"estimated"\|null, reason, requires: string[]}]` for **every** structure in the catalogue |
| POST | /cases/{id}/segmentations/auto | `{series_id, structures: StructureKey[], build_meshes: bool = true}` → 202 `Job`, result `{segmentation_ids, mesh_ids, skipped: [{structure, reason}]}` |
| GET | /cases/{id}/segmentations | `Segmentation[]` |
| POST | /cases/{id}/segmentations | `{series_id, name, structure, color?, origin_id?}` → 201, an empty mask. `origin_id` names the segmentation of this case whose edits it takes; that one can be deleted by now. `method`, `algorithm`, `confidence`, `limitations` and `edited_fraction` then follow the same rules as an edit of it, and it starts with the version of it that no person had edited. Nothing is left to compare with if it was deleted: `edited_fraction` stays null, and `limitations` say what it began as. 422 for an unknown one and one of another series |
| GET / PATCH / DELETE | /segmentations/{id} | PATCH `{name?, structure?, color?, review_status?, reviewed_version?, reviewed_structure?}`. The last two say which version and which structure the reviewer looked at; when one of them was changed since, the answer is 409 `version_conflict` with `current_version`. DELETE keeps a model that was built from it, with `segmentation_id: null`. With `?version=`, what the person has seen, it is refused with 409 `version_conflict` when something was stored since |
| GET | /segmentations/{id}/mask?version= | Mask bytes, header `X-Mask-Version` |
| PUT | /segmentations/{id}/mask | Mask bytes; headers `X-Base-Version` (409 `version_conflict` with `current_version` if stale) and optional `X-Edit-Note` (percent-encoded). → `Segmentation`. A mask that equals the current one makes no new version and is never refused as stale, so that a save whose answer was lost can be sent again |
| POST | /segmentations/{id}/duplicate | 201 `Segmentation`. The copy of an edited one starts with the unedited version, so that `edited_fraction` stays true. 404 if the segmentation, its series or the case is deleted while it is copied |
| GET | /segmentations/{id}/versions | `[{version, method, voxel_count, volume_ml, note, created_at, created_by}]`, newest first. `volume_ml` as above, in case world |
| POST | /segmentations/{id}/revert | `{version}` → `Segmentation` (as a new version) |
| POST | /segmentations/{id}/mesh | `MeshOptions` → 202 `Job`, result `{mesh_id, mesh_version_id, replaced_correction}`. If there is a model already, it gets an `edited` version that becomes current. `replaced_correction` is the number of the version that was current until then if a person had corrected that one, else null; `quality.notes` of the new version names it too. A model with `owner_only` is built again only for the owner of the case: anybody else gets 403 `owner_only`. If the owner reserves it after the request was accepted, the job fails and says why. Without a voxel: 422 `empty_mask` |

`MeshOptions = {smoothing: "none"|"light"|"standard" = "standard", max_deviation_mm?: number}`

* The copy that a deformable registration made can be segmented, drawn on and built from once its registration is
  accepted; until then, the answer is 409 `registration_unreviewed`, and automatic segmentation does not use it as
  a second image. If accepting it would make a structure possible, the `reason` of the capability or of the skipped
  structure says so.
* Creating, saving and duplicating a mask need free storage (413 `quota_exceeded`).

## 9. Meshes

A **Mesh** is one anatomical or simulated object. Its geometry lives in immutable **MeshVersions**.

`Mesh = {id, case_id, plan_id: string|null, parent_mesh_id: string|null, segmentation_id: string|null,
name, structure, group, color, opacity, origin: "imaging"|"imported"|"simulation",
source_method: Segmentation.method|null, source_edited_fraction: number|null,
review_status: "unreviewed"|"approved"|"rejected"|null, changed_since_review: bool,
reviewed_by: {id, full_name}|null, reviewed_at, owner_only: bool, original_version: MeshVersion,
current_version: MeshVersion, reconstruction_ids: string[], version_count, outdated: bool, left_behind: bool,
left_behind_ids: string[], created_at, updated_at}`

`MeshVersion = {id, mesh_id, number, kind: "original"|"edited"|"simulated", label, plan_id, parent_version_id, sha256,
vertex_count, triangle_count, volume_ml: number|null, area_cm2, watertight, manifold, bounds: [[x,y,z],[x,y,z]],
quality: object, deviation: {max_mm, mean_mm, tolerance_mm}|null, created_at, created_by}`

* `original` versions are written once and can never be replaced. They are deleted only together with their mesh.
* `edited` is a correction of the reconstruction and becomes `current_version`. `simulated` is a surgical step
  and never becomes `current_version`, whatever the mesh comes from. Only the first version of an object that a
  simulation has made is one, and a surface that was built from the mask of a simulated surface can be, see below.
* `reconstruction_ids` are the versions of the kinds `original` and `edited`, oldest first. Every other version
  shows something simulated.
* `volume_ml` is null when the surface is not closed, and also when more than two triangles meet at an edge or
  neighboring triangles face different ways: `watertight` or `manifold` is false then. `quality.boundary_edges` is 0 where
  such a surface has no opening; reports then say that it has no volume, and otherwise that it is open. All metrics are
  recomputed by the server. Space that parts of the surface share counts once, and so does space that one part fills twice
  because it runs into itself. What cavities share is taken off once, and what a cavity has outside of the surface is not
  taken off. `quality.overlap_mm3` says how much smaller this makes the
  volume than the sum over all parts, below 0 when the cavities make the larger part: an estimate, mostly less than 0.1 %
  off. It is missing when nothing was found, and null when it could not be measured. Then `volume_ml` may count that space
  more than once, and `quality.notes` says so. Solids that only share a point are parts of their own. Parts that are
  inside out are not corrected.
* `deviation` compares an `original` version with the voxel surface and an `edited` one with the original. It
  is null for what a plan has made, which is meant to differ, for the `original` version of an imported surface,
  and for a version that could not be compared within 60 seconds; `quality.notes` says so then.
* `outdated`: `current_version` shows other voxels than its segmentation has now, or the place where their series
  lay before. The place is also told after the segmentation or the series was deleted, for an imported surface for which
  a series was named with the upload, and for an object that a plan has cut from one of these. `left_behind` says whether
  the place is a reason: the series was moved since. It is false when only the mask was changed, and when nothing tells.
* `left_behind_ids` are all versions that lie where their series no longer does, oldest first: those that were built
  there, and every correction and surgical step that was made from one of them. A plan can go on showing one of these
  after the surface was built again. If the surface was built in several places, this includes a version of which
  nothing tells from which of them it comes. Of an object that a plan has cut from a surface, each version goes by what
  it was cut from, see `cut_from` below. `current_version` of such an object is its first one, as long as nobody stores
  an `edited` version of it, and so `outdated` and `left_behind` say nothing of its other versions.
* The geometry must have triangles (422 `empty_mesh`) and may have up to 512 MB (`NEUROPTRA_MAX_GEOMETRY_MB`).
* A new mesh, a new version and a mask made from a mesh need free storage (413 `quota_exceeded`).
* A model built from a series that an affine registration has resized says so in `quality.notes`, like the mask,
  and so does every correction of it by hand, also one that is made from a surgical step.

**What a version was built from.** Every version that was built from a segmentation has `quality.built_from`:

`{segmentation_version: int, mask_sha256: string, method: Segmentation.method, series_id: string,
to_world: number[4][4], aligned?: bool, edited_fraction?: number, began?: string, simulated?: true}`

It names the voxels that the version shows, how they were found, where their series lay at that time, and whether it was
aligned with the reference series. If a person had changed the mask, it also keeps how much, and what the mask began as.
`method` is `estimated` or `automated` for an imported mask whose file said so, as in an export of it (section 12). When a
surface is built that is there already, that version becomes current and gets the new entry. Corrections and surgical
steps have none: they rest on the version that their `parent_version_id` leads to. Versions that were stored before
this was recorded lack it. Where nothing else tells what such a version was built from, `outdated` is true, and
`source_method` is null, or `estimated` if another version of the model is an estimate.

The first version of an imported surface has `quality.placed_with`: `{series_id, to_world}`, the series that was named for
it and where that lay then, or what section 5 says of files without one. It is missing if none was named while all
series of the case were known to lie in one place.

An object that a plan has cut or copied from a surface has `quality.cut_from` in each of its versions. This tells where
that version lies, also when the surface is built again elsewhere, because the object does not move with it. It is taken
from the version of the surface that the request names in `made_from_version_id`: `version_id`, the version that was built
from voxels and that the named one goes back to, and what the `built_from` of that one says, without
`segmentation_version` and `simulated`. For an imported surface it is `imported: true` with what its `placed_with` says.
What was cut from another such object gets the `cut_from` of that one. A later version whose request names no surface
keeps the `cut_from` of its `parent_version_id`.

If nobody has named a version, or the case does not have it any more, `cut_from` has only what all builds of the surface
with the `parent_mesh_id` have in common, and a `version_id` only if that was built once. If it was built in several
places, `places` lists them in place of `to_world`, and the object counts as left behind once the series lies in none of
them. Everything else about its origin comes from the surface then as long as that exists, and from `cut_from`
afterwards. `cut_from` is missing if there is no `parent_mesh_id` either, and if the surface was itself created in a plan
and comes from no other one.

When their series is deleted, `built_from`, `placed_with` and every `cut_from` get `deleted: {to_world, aligned}`: where
it lay last, and whether that place was known. If another series of its examination lies in the same place,
`placed_with` and the `cut_from` of an imported surface name that one from then on, and the surface goes by it.
Otherwise they go on naming the series that is gone, and `deleted` tells the place.

* `source_method`, `source_edited_fraction`, `outdated` and the review hold for `current_version`, not for what was
  built last: an earlier version that was restored is out of date when it shows earlier voxels.
* `source_edited_fraction` is the `edited_fraction` of the mask that `current_version` was built from: null if nobody
  has changed that mask, or if nothing tells. An `original` version can have one: it is the first surface, and its
  mask can have been changed before.
* A surface that is built from the mask of a simulated surface stays simulated: the mesh has `origin: "simulation"`
  without a `plan_id`, its versions are of the kind `simulated`, `built_from.simulated` is true, and `quality.notes`
  repeats the `limitations` of the mask. Its versions belong to the case and not to a plan, so each can become current.
  The same holds for an imported mask that only the name of its file calls simulated.

**What a surface has of the tumors.** A surface that a plan makes says it itself, in `quality.tissue`:

`{scale: number|null, tumors: string[], other: bool, pieces?: string[][]}`

`tumors` are the ids of the reconstructed tumors whose tissue the surface can have. `scale` says by how much its volume is
larger than it was reconstructed, because something was resized by hand before the operation: null when parts that overlap
or have different sizes were joined, because then the volume does not tell how much there is of each. Parts overlap if the
joined surface has over 0.1 % less volume than they have together, or if one of these volumes cannot be measured. `other`:
something that is no tumor was joined with it, such as another tissue or a copy, or a surface without `tissue`. The
workstation sends it with the geometry, and it never changes. An operation or a correction of a simulated surface gives its
result what the version had that it started from, with `scale` times the size in which the step shows that one. A part that
is separated from a structure has the same. Structures that are joined have the tumors of all, and one that stays in the
step beside the result, as after **Unite**, keeps its own. What else is created, such as a copy, a cavity or a flap, has
`tumors: []`. A version of the kind `original` or `edited`, and one that was built from voxels, has no `tissue`: it is in
its own size, and a tumor has its own tissue. A surgical step that was stored before this was recorded lacks `tissue` as
well.

`pieces` is there once a structure was divided, and says which parts of it the surface has. Each piece is the id of a mesh,
whether it is a tumor or not, and then the sides of the cuts that it lies on: `<cut>.<side>`, or `<cut>.<side>/<sides>` if
there are more than two. `<cut>` is the id of the operation, and everything that it makes of a structure lies on another
side. Two surfaces have the same tissue of a structure unless one cut lies between them. Of a side that begins with `?`
nobody knows the others: more of the structure can be elsewhere. A surface with more than 64 pieces has such sides in their
place, and one that was joined with a surface without `tissue` can have them. Without `pieces` a surface can have all of
its structure and of its `tumors`.

Extent of resection and residual volume in the workstation, in the report and in the table come from this and from the
operations of the plan. Every surface with tissue of a tumor that the first step shows counts with its volume divided by
`scale`, a part that was separated from a tumor only while it is visible. Tumors that one surface holds together are one
row. Nothing tells how much is left without `tissue`, with `scale` null, with `other`, with a tumor that the first step does
not show, and when the `tissue` of a tumor does not name the tumor itself, because it was marked as one only after the
operation. The same holds when a step shows the same tissue twice, such as a part beside the whole tumor, and when some of
the tumor is in no surface of the step, shown or hidden, although no operation has taken it out. Then no figure is given,
and the reason is. The same holds once a step has changed a tumor of which one of the surfaces that count has no
`volume_ml`.

An operation takes out what the surfaces had that it removed, except what another surface of its step has at the end or
had when the step began. A `merge` takes out nothing. A step begins with what the step in its `based_on` shows, as long
as that one was not changed since; otherwise with the first `before_version_id` of each structure, and with what the
step shows of the others. If a structure was exchanged or reset by hand in that case, the `before_version_id` beside it
in `adjusted` of the step, or in `hand` of an operation, tells which version it had at the start. Plans of earlier
versions of NeurOptra do not have it. Then nothing tells, and the operations of the step count as having taken nothing
out, unless no version of that structure in the plan can have any of a tumor and the step in `based_on` still exists.
The operations up to the step count, and those of the steps that it was made from. A part of a tumor is accounted for if
one surface or one such operation has all of it, or if all sides of a further cut are. For a surface without `tissue`,
the operations of the plan tell which tumors it had.

A model that was built from a mask of a simulated surface is no second tumor: it counts only in a plan whose first step
shows no reconstructed one. Where it does not count, the workstation, the report and the table say so.

**Review.** `review_status` is that of the segmentation as long as `current_version` is what was built from it, and
`unreviewed` while the model is `outdated`. A surface that a person has corrected needs a review of its own. Until then
it is `unreviewed`, with `changed_since_review: true` if the segmentation was reviewed. Once `current_version` was
approved it is `approved`, with `reviewed_by` and `reviewed_at`, which are null for a review of the segmentation.
Another `structure` withdraws the approval. The approval of a segmentation counts for its model only while both have the
same structure; otherwise the model is `unreviewed`, and a review of it is 422. A model without a segmentation has
`review_status: null`.

**Models that are reserved for the owner.** While `owner_only` is true, only the owner of the case may change, correct,
restore, build again or delete the model, delete its segmentation, or switch this off: 403 `owner_only`. Everybody with
edit access can still use it in plans, make masks from it and review it.

| Method | Path | Notes |
|---|---|---|
| GET | /cases/{id}/meshes?plan_id= | case-level meshes, plus those of the plan when given |
| POST | /cases/{id}/meshes | multipart: `meta` = JSON `{name, structure, group?, color, opacity?, origin: "simulation"\|"imported", plan_id?, parent_mesh_id?, made_from_version_id?, label, tissue?}`, `geometry` = NPMG (gzip allowed) → 201 `Mesh`. `simulation` needs a `plan_id` (422 `plan_required`). `made_from_version_id`: the version that the object was cut or copied from, for its `cut_from`, see above. Only for `simulation`, otherwise 422; a version that the case does not have counts as not named. `tissue`: what it has of the tumors, see above, only for `simulation`. Each of its `tumors` and the mesh of each of its `pieces` have to be meshes of this case, at most 64 of both and 64 entries in a piece, and `scale` above 0 or null, otherwise 422 |
| GET / PATCH / DELETE | /meshes/{id} | PATCH `{name?, structure?, group?, color?, opacity?, owner_only?, review_status?: "approved"\|"unreviewed", reviewed_version_id?}`. `owner_only`: owner only. A review needs `reviewed_version_id`, the version that the reviewer looked at: 409 `version_conflict` with `current_version_id` if another one is current by now. It is for a surface that a person has corrected: 422 for one that is as it was built, whose segmentation is reviewed instead, for a model without a segmentation, and for approving an `outdated` one. DELETE of an imaging-derived mesh: owner only. A deleted mesh is no longer listed, but its geometry stays readable for the plans that show it. Its versions and files are removed a day later at the earliest, once no plan refers to one of them in any revision |
| GET | /meshes/{id}/versions | `MeshVersion[]`, newest first |
| POST | /meshes/{id}/versions | multipart: `meta` = JSON `{kind: "edited"\|"simulated", label, plan_id?, parent_version_id, base_version_id?, made_from_version_id?, tissue?}`, `geometry` → 201 `MeshVersion`. `simulated` needs a `plan_id` (422 `plan_required`); `edited` ignores it, because corrections belong to the case. `tissue` as for a new mesh, only for `simulated`. A geometry that the mesh already has returns the existing version with 200, for `edited` never a surgical step, and for `simulated` only one that says the same of the tumors and has the same `cut_from`: otherwise it becomes a version of its own. `made_from_version_id`: what an object of a plan was cut from when it is cut again, see above; 422 for a mesh that is no such object. With `edited` the existing version becomes current. `base_version_id` is the current version that the client knows: if another one is current by now, an `edited` version is refused with 409 `version_conflict` and `current_version_id`, and nothing is stored |
| POST | /meshes/{id}/restore | `{version_id, base_version_id?}` → `Mesh`. Makes a version current that is no surgical step; 409 `simulated_version` for those, and `version_conflict` as above |
| GET | /mesh-versions/{id}/geometry?lod=0\|1 | NPMG bytes. `lod=1` is a preview of at most 20 000 triangles for progressive loading; never use it for measurement or editing |
| POST | /meshes/{id}/voxelize | `{series_id, version_id?, name}` → 201 `Segmentation` (mesh → mask), from the current version by default. The surface must be closed, as for `volume_ml` (422 `mesh_not_closed`), and enclose a voxel (422 `empty_mask`). The mask must lie where the surface does: 409 `not_aligned` for a series that is not aligned with the images that the surface was built from or imported for, or with the reference series if there are none, and for an imported surface whose `placed_with` is `unnamed`; 409 `series_moved` if those images were moved since; 409 `registration_unreviewed` for a deformed copy that nobody has accepted. An object that a plan has cut from a surface goes by its `cut_from`, also after that surface was built again elsewhere. Once those images were deleted, `not_aligned` and `series_moved` go by the place that they had last or, for an imported surface, by the series that `placed_with` names in their place, if there is one. `limitations` says so if it is not known whether they were moved, and repeats those of the segmentation behind the surface. `method` is how that one was made (`imported` for an imported surface), or `edited` after a correction by hand; an estimate stays `estimated`, with `edited_fraction` for what was changed in it. A mask of a simulated surface is `manual`, or `estimated` if there is an estimate behind it, and `limitations` says that it is simulated |

## 10. Tractograms

`Tractogram = {id, case_id, name, source_format: "trk"|"tck", color, streamline_count, point_count,
length_mm: {min, mean, max}, series_id: string|null, unaligned: bool, outdated: bool, created_at}`

`series_id` is the series that was named with the upload, if one was. When that is deleted, another series of its
examination replaces it here if one lies in the same place; otherwise `series_id` can name a series that is gone.
`unaligned`: the place of that series in the case is not known, or none was named although that matters (section 5).
`outdated`: that series has been moved since, so the tract lies where the series lay before. When the series is deleted,
both go by the series that replaces it. If none does, they stay.

| GET | /cases/{id}/tractograms | `Tractogram[]` |
|---|---|---|
| GET | /tractograms/{id}/geometry?max_streamlines=20000 | NPST bytes; subsampling is reported in `X-Streamlines-Total` |
| PATCH / DELETE | /tractograms/{id} | PATCH `{name?, color?}` |

## 11. Plans

`Plan = {id, case_id, name, description, approach, parent_plan_id: string|null, parent_stage_id: string|null,
revision: int, stage_count, is_preferred: bool, created_by: {id, full_name}, created_at, updated_at,
data: PlanData|null}`

`PlanData` is defined in `frontend/src/lib/api/types.ts`. The workstation opens the last plan of a case by itself,
and it stops at a plan that lacks something it relies on. The server refuses such a plan with 422 and says which
entry of which stage needs what:

| In | Needed |
|---|---|
| the plan | `schema: 1`, the lists `stages`, `viewpoints` and `critical_mesh_ids` |
| a stage | an `id` of its own (1 to 100 characters) and the lists `objects`, `operations`, `measurements`, `annotations`, `trajectories` and `clips`, whose entries are objects |
| `objects` | the texts `mesh_id`, `version_id` and `color`, `visible`, `opacity` (0 to 1), `transform` (16 numbers) |
| `operations` | `params`, `changes`, `metrics` |
| `measurements` | `points` (can be empty), `value`, `mesh_version_ids`, `created_at` |
| `annotations` | `text`, `point` |
| `trajectories` | `name`, `color`, `corridor`, at least two `points`; an `implant`, if there is one, with its `kind` and its sizes |
| `clips` | `normal` |
| `camera` and `acpc`, unless null | `position`, `target` and `up`; `ac`, `pc` and `midline` |

A point has three numbers, and numbers are finite. Everything else may be missing. Other keys are allowed anywhere
and stored as they are. This is checked for what is sent or restored; a plan that is stored already is read, branched
and copied as it is. Every mesh version that the plan refers to must belong to the case (422 `unknown_mesh_version`
with `missing`). The document may have up to 10 MB (413 `plan_too_large`).
All revisions of the plans in the cases of one account together may be as large as its storage for files
(413 `quota_exceeded`). They are counted separately, so that a full storage keeps nobody from saving a plan.

| Method | Path | Notes |
|---|---|---|
| GET | /cases/{id}/plans | `Plan[]` with `data: null` |
| POST | /cases/{id}/plans | `{name, description?, approach?, data, reference_series_id?}` → 201 `Plan`. `reference_series_id` is the reference series that the positions in the plan belong to: 409 `reference_changed` if they do not hold for the one that the case has now, and nothing is stored. They hold if that series lies in the place of this one or, once deleted, lay there, and no registration has moved the one that took over from it since. They do not if the case has no reference series any more |
| GET | /plans/{id}?reference_series_id= | `Plan` with data and with `tissue: {[version_id]: object\|null}`: the `tissue` (section 9) of every mesh version that the plan names and a plan has made, null for one without it and for one that the case no longer has. `reference_series_id`, optional, is the one that the client has the case open with: 409 `reference_changed` if the plan would be shown in the wrong place there |
| PUT | /plans/{id} | `{revision, name?, description?, approach?, is_preferred?, data?, reference_series_id?}` → `Plan` with `data: null`, because the caller has just sent it. `reference_series_id` is the one that the positions in `data` belong to: 409 `reference_changed` as for a new plan. 409 `revision_conflict` with `current_revision` when `revision` is stale. At most one plan of a case is preferred |
| POST | /plans/{id}/branch | `{name, from_stage_id?}` → 201 `Plan` (stages up to and including `from_stage_id`; 422 `unknown_stage` if there is none) |
| POST | /plans/{id}/duplicate | `{name}` → 201 `Plan` |
| DELETE | /plans/{id}?revision= | 204; its simulated meshes go with it, except those that other plans use. `revision` is required (422 without it): 409 `revision_conflict` with `current_revision` when somebody has saved the plan since |
| GET | /plans/{id}/versions | `[{revision, created_at, created_by, stage_count}]` |
| POST | /plans/{id}/restore | `{revision}` → `Plan` (as a new revision) |
| POST | /plans/{id}/report | `ReportRequest` → `application/pdf` |
| POST | /plans/{id}/presentation | `ReportRequest` → PPTX |

`ReportRequest = {images: [{stage_id: string|null, caption, png: base64}], sections: string[], notes?:
string, revision?: number}` — at most 40 images, 40 MB in total (413 `payload_too_large`); PNG, JPEG or WebP of at
most 50 megapixels each, with or without a `data:` prefix (422 `bad_picture`). `revision` is the one of the plan
that the pictures show: 409 `revision_conflict` with `current_revision` when the plan was saved since. Without it
the plan is taken as it is. `sections` chooses from `summary`,
`stages`, `trajectories`, `measurements`, `structures`, `imaging`, `notes` and `limitations`. An empty list
means all. The limitations are always included, and so is the list “Before you rely on this plan” right after
the opening, unless there is nothing to name in it. A picture with a `stage_id` gets the words “Simulated
surgical plan.”, “Imported models.” or “Reconstruction from medical images.” before its caption; the last one
can say in addition “partly estimated” and “with imported models”. A step that shows no surface gets the last
one, too, and one from which something was taken out the first, also after that structure was deleted.
Measurements, structures and operations are read from the stored plan, not from the request. Source, review
and volume of a structure are those of the version that the plan shows, and `Not known` where nothing tells.

“Before you rely on this plan” names among others every step from the first one that is out of date, steps
that were made from a surface that has been replaced since, structures of which the plan shows another
reconstruction than the case has now, those of which nothing says how they were made or whether they were
reviewed, and, in a case that has no images any more, those whose images have been deleted. It also names
measurements that no longer fit, critical structures that are not part of the model, tumors of which nothing tells how
much is left, with the reason, models of simulated surfaces that do not count as tumors, surfaces and fiber tracts whose
series was moved, is not aligned with the reference series or was not named, and surfaces whose overlap could not be
measured. Of the margins of a path, a report has only those that somebody kept in a step. They stand below their path
in the table of trajectories, which says for a path without any that no margin to a critical structure was kept, and for
one whose margins are all out of date that there is no up-to-date one. A value measured on the model whose path or
structure has changed or was moved since says so behind its label, for example “(out of date: the path has changed
since)”. In a plan that was saved before the places of structures were stored with measurements, it is “(may be out of
date: the structure has been moved)”. The same holds for `measurements.csv`.

**Revisions.** Every PUT is one, and the workstation saves by itself. Kept are the first and the current
revision, all of the last 24 hours, the last of each hour for 30 days, and then the last of each day.

**Audit trail.** `plan.updated` is written once per stretch of work and not for every revision: when the
revision before was by somebody else or more than ten minutes ago, and when the preferred plan changes.

## 12. Exports

Everybody who sees the case can export, and every export is audited. Units are millimetres unless the format
prescribes otherwise.

| Method | Path | Notes |
|---|---|---|
| POST | /cases/{id}/exports/models | `{items: [{mesh_version_id, name?, color?, opacity?: 0 to 1, transform?: number[16] column-major}], format: "stl"\|"obj"\|"ply"\|"glb", space: "RAS"\|"LPS", combined: bool}` → one file, or a ZIP with `manifest.json`. Too many triangles for one export: 422 `export_too_large` |
| POST | /cases/{id}/exports/segmentations | `{segmentation_ids, format: "nifti"\|"nrrd"\|"dicom-seg", combined: bool}` → file or ZIP. `dicom-seg` needs a series that was imported from DICOM (422 `no_dicom_source`) |
| GET | /plans/{id}/measurements.csv | CSV. The first column has the identifier of the case, and another one tells original from simulated anatomy. Besides measurements and results it has rows of the kinds `Path` (length, angles), `Resection` (volume at the start, volume left, extent) and `Surface` (volume, area). The volume at the start is that of the images, and `Simulated` if a step had already cut or moved the tumor; a size that was set by hand is left out of all three. Tumors that one surface holds together are one structure there. All tumors have these rows in the first step that takes something of one, and after that a tumor has them in each step that changes what is left of it. A tumor has none at all if the first step already shows it twice, joined with something else, in parts of different size or with a surface that has no volume. Where nothing tells how much is left, volume left and extent have no value, and their label ends with the reason, as in `(not known: …)`. `Still fits` is `Yes`, `No` or `Not known`, and empty for values on images, for results and for the rows of these three kinds |
| POST | /cases/{id}/exports/log | `{kind: "screenshot"\|"video", detail?}` → 204, audits exports produced in the browser. Of `detail` it keeps `format`, `view`, `content` (`3d`, `panes`, `turn` or `plan`), the numbers `width`, `height`, `seconds`, `frames`, `count`, `steps` and `step` (the position of the step, from 1), and `plan_id` and `stage_id`. For a picture with a second step beside the first, `compared_plan_id`, `compared_stage_id` and `compared_step` name that one. Everything else is dropped, free text above all |

**Models** lie in case world, the coordinates of the reference series. Those of a series that is not aligned lie
where NeurOptra has placed that series, which nobody has confirmed. GLB is written in metres, +Y up, as the
format requires, with a root node transform from RAS millimetres. It keeps `opacity` as the alpha of the color, OBJ as
`d` in the MTL file, and a joined PLY the color of each part. STL, OBJ and PLY say in their header or
comment `NeurOptra, research only; SPACE=RAS; UNIT=mm; KIND=…; SOURCE=…`, with `SPACE=RAS` or `SPACE=LPS`.
`KIND` is `original`, `edited` or `simulated`, and `SOURCE` how the structure was found, or `simulation` for what a
plan has made; a file with several structures joins the words with `+`. A piece that was cut from an estimated
structure has both words: `SOURCE=estimated+simulation`. Where they apply, more marks follow: `EDITED=yes` if a person has edited the mask
behind the surface, `VERSION=n` for an edited or simulated surface, `MOVED=yes`, `ALIGNED=no` and `OUTDATED=yes`
(`EDITED`, `ALIGNED` and `OUTDATED` say `partly` in a joined file if they hold for some of its surfaces). `STATE=nnnnnn` is a number that differs for every state and place of the surfaces; a moved surface has it, and
a joined file that is not all original. `SOURCE=unknown` means that nothing tells how a surface was made.
The header of an STL file has 80 bytes and holds as many of these marks as fit, and never `STATE`. Of several sources or
kinds that do not fit it names one with a plus sign, an estimate before all others: `SOURCE=estimated+`. After several
kinds there is mostly no room for a source that is no estimate. Then only the name tells it. `ALIGNED`, `OUTDATED` and
an estimate always have room. Beside the first two, or if a source is an estimate, the beginning can be shorter:
`NeurOptra, ` makes room for the kind and the source, `UNIT=mm` for the kind and an estimate, and `research only` for an
estimate alone. In a GLB file the marks are in the `extras` of each node.

The name of a model that is not a plain reconstruction says so at its end, in the name of the file and inside it:
`, estimated`, `, source unknown`, `, edited` (the mask behind it, also after the one before: `, estimated, edited`), `, edited v2` (the surface), `, simulated v3`, `, moved 483920`, `, not aligned`, `, outdated`, or `, partly …`
for a joined file, which ends with the number of its state. A long case identifier is shortened in the middle, never this end.

In `manifest.json`, `kind` is what the file shows and `stored_kind` that of the stored version: a
reconstruction that the plan has only moved is `simulated` with `stored_kind: "original"` and
`transform_rows`. `aligned` and `outdated` are true, false, or null where nothing tells, as for surfaces from
before each version kept what it was built from. A sentence `coordinates` is there if a model does not lie in
case world, or if nothing says whether it does. `source_method` is that of the exported version, `unknown`
where nothing tells, and null for imported surfaces. A surgical step on a reconstruction has the one of the
reconstruction, and so has a piece that was cut from it, such as a bone flap; where nothing tells that of a
piece, or where it was cut from an imported surface, it is null. `source_edited_fraction` is the share of the
voxels behind it that a person has changed, null if nobody has or nothing tells. A flap that its plan has turned
back has `folded: true` and `volume_before_folding_ml`, which is null if the flap was changed after it was turned
back. If the plan no longer shows a simulated surface, the first 20 revisions that were saved after it was made are
searched for it. If none of them shows it, or if it belongs to no plan, `folded` is null, and `volume_before_folding_ml` is
missing. `volume_ml` stays the volume of the surface in the file.

**Masks** stay voxel for voxel on the grid of their series and in its coordinates. `manifest.json` names for each
series `aligned`, `coordinates` (a sentence) and `to_world_rows`: the matrix from the series to case world, 4 × 4, row
by row. For a series that is not aligned it leads to where NeurOptra puts its models, and the sentence says that this
place is not confirmed. Each mask has `volume_ml`, the volume that the application shows, and `volume_in_scan_ml`, that of
the voxels in the file; they differ after an affine registration, and `limitations` says so. A single file of a series
that a registration has moved comes in a ZIP with this list.

Each file says how its masks were made and whether they were reviewed: NIfTI in `descrip`, `.seg.nrrd` in the tags
`NeurOptra.Method`, `NeurOptra.Review` and `NeurOptra.Algorithm` of each segment, `segmentation_labels.json` in
`method`, `edited`, `simulated`, `algorithm` and `review_status`, and DICOM SEG in SegmentDescription,
SegmentAlgorithmType (`MANUAL` drawn, `AUTOMATIC` automated or estimated, `SEMIAUTOMATIC` edited, imported or
simulated) and SegmentAlgorithmName. An import reads this again: the mask has the method `imported`, and its name
or its `limitations` keep that it was estimated, simulated or made automatically. A note that begins with `Its file name
says` means that only the name of the file said so. The next export of such a mask says it again, `estimated` only as
long as one voxel of the estimate is left, and `automated` only as long as nobody has edited the mask. File names end
with `_estimated` or `_simulated` where that is so, and each name occurs once in an archive.

## 13. Collaboration

| Method | Path | Notes |
|---|---|---|
| GET | /cases/{id}/shares | `[{id, user: {id, email, full_name}, permission, expires_at, blocked, created_at}]`, for everybody who sees the case. `blocked`: the institution of the owner does not allow access from outside, so this person has none |
| POST | /cases/{id}/shares | owner only. `{email, permission: "view"\|"edit", expires_at?}` → 201; changes the share if this person has one. The grantee must be a verified user (404 `no_such_user`); outside the owner's institution only if its settings allow it (403 `external_sharing_disabled`). After 20 of these refusals within an hour 429 `too_many_attempts` with `Retry-After`. A wrong `expires_at` is refused before the address is looked up. The answer is the share with `notified`: whether an email went out. It goes out for a new share, not for a changed one, names the email address of the owner and nothing about the case, and is limited to one a day for the same case and person and to five a day from one owner to one person. Without a mail server nobody is notified |
| PATCH / DELETE | /shares/{id} | PATCH `{permission?, expires_at?}`, owner only. DELETE: the owner, or the person it was given to |
| GET / POST | /cases/{id}/comments | `Comment = {id, user: {id, full_name}, body, anchor: {plan_id?, stage_id?, point?: [x,y,z]}\|null, resolved, created_at}` |
| PATCH / DELETE | /comments/{id} | PATCH `{body?, resolved?}`; body only by its author (403 `not_the_author`), `resolved` by everybody who may comment. DELETE: its author or the owner of the case |
| GET | /cases/{id}/audit | query `action?, before?, limit=100` → `Page<AuditEntry>`, owner only |

`max_share_days` of the owner's institution limits `expires_at`: a later end or none becomes the latest one
allowed, also when only the permission changes. A share stops working when it expires, and as soon as the institution forbids sharing outside.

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
| 403 | The case: `owner_only`, `view_only`, `read_only_role`, `case_archived` (nothing in it can be changed until its owner makes it active again), `not_the_author`, `external_sharing_disabled`. The account: `account_disabled`, `invitation_required`, `admin_only`, `mfa_required_by_institution`. The request: `csrf_failed` |
| 404 | `not_found`, `invalid_invitation`, `no_such_user` |
| 405 | `method_not_allowed` |
| 409 | Somebody else was faster: `revision_conflict`, `version_conflict`, `conflict` (what the request refers to was changed or deleted at the same moment). The case: `jobs_running` (it cannot be archived while something is still being imported or calculated in it). Images: `in_use`, `reference_in_use`, `reference_changed`, `reference_series`, `registration_failed`, `registration_unreviewed`, `registration_cycle`, `result_deleted`, `no_original`. Models: `simulated_version`; no mask of a surface where it would lie at the wrong place: `not_aligned`, `series_moved`. Uploads: `incomplete_upload`, `upload_closed`. Accounts: `account_exists`, `already_member`, `other_institution`, `last_admin`, `own_account`, `member_active`, `mfa_already_enabled`, `mfa_not_enabled`, `no_pending_setup`, `no_code_needed` |
| 410 | `upload_expired` |
| 413 | `payload_too_large`, `plan_too_large`, `too_many_files`, `file_too_large`, `upload_too_large`, `quota_exceeded` |
| 415 | `unsupported_encoding` (a request body that is compressed with anything but gzip) |
| 422 | `validation_error`, `invalid_value`, `confirmation_required`, `weak_password`, `invalid_password`, `invalid_code`, `checksum_mismatch`, `empty_upload`, `empty_mask`, `empty_mesh`, `too_large`, `plan_required`, `unknown_mesh_version`, `unknown_stage`, `bad_picture`, `export_too_large`, and the codes of the imaging library when a request uses it directly, such as `mesh_not_closed`, `bad_mesh` and `no_dicom_source` |
| 429 | `locked`, `too_many_invitations` and `too_many_attempts` (sharing with addresses that cases cannot be shared with), with `Retry-After`. The reverse proxy of `deploy/` adds `too_many_requests` |
| 500 | `internal_error` (`detail` names the number of the request in the log), `stored_file_damaged` |
| 503 | `database_unavailable`, `email_unavailable`, `engine_unavailable` (a part of the program is not installed). The reverse proxy of `deploy/` adds `unavailable` |

Errors of background jobs have no code: the job is `failed`, and its `error` is a sentence for the user.
