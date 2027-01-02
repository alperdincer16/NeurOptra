# Architecture

```
browser ──── Next.js (pages, static assets)
   │
   └─ /api ─ FastAPI ─┬─ PostgreSQL        users, cases, plans, versions, audit chain
                      ├─ object storage    encrypted per case: images, masks, meshes, originals
                      └─ Redis ─ Celery workers: ingest, registration, segmentation, meshing
```

In development the API runs jobs in a thread pool and uses SQLite and a local directory, so a
single `uvicorn` process is a complete backend.

## Repository layout

| Path | Content |
|---|---|
| `backend/neuroptra/api` | HTTP routers, one per resource |
| `backend/neuroptra/services` | what the routers do: cases, images, masks, meshes, plans, exports |
| `backend/neuroptra/{models,db,config,audit,mailer}.py` | persistence and platform services |
| `backend/neuroptra/{security,storage,jobs,reports}` | sessions, encryption, blob stores, job runner, PDF and PPTX |
| `backend/neuroptra/{imaging,segmentation,meshing,samples}` | pure imaging library; may not import any of the above |
| `frontend/src/app` | routes |
| `frontend/src/components` | shared UI kit (`ui/`) and page components (the other folders) |
| `frontend/src/lib/api` | typed API client |
| `frontend/src/lib/geometry` | mesh algorithms, run in a Web Worker |
| `frontend/src/lib/surgery` | surgical geometry: flaps, bone flaps, corridors, drilling, resection, screw check |
| `frontend/src/workstation` | the clinical workspace |
| `deploy/` | Dockerfiles, compose, nginx, and the script that sets up a server with updates and backups |

## Data model

The schema is defined in `backend/neuroptra/models.py`; `backend/neuroptra/migrations` holds the
Alembic migrations that create and change it. The tables, by what they are for:

| Group | Tables | Notes |
|---|---|---|
| People | `institutions`, `users`, `invitations`, `sessions`, `recovery_codes`, `email_tokens`, `login_attempts`, `outbox` | Sessions live on the server; passwords are Argon2id hashes; codes and tokens are stored as hashes. |
| Cases | `cases`, `case_keys`, `case_user_state`, `shares`, `comments` | A case belongs to one user and, through that user, to an institution if there is one. `case_keys` holds its data key, wrapped by the master key; destroying it makes the case's files unreadable. |
| Files | `blobs`, `uploads`, `upload_files`, `upload_chunks` | Every stored file is a blob of one case, encrypted with that case's key. Uploads are resumable by chunk. |
| Imaging | `series`, `series_frames`, `registrations`, `tractograms` | A series has a voxel-to-patient matrix and a `to_world` matrix that an accepted registration sets. |
| Reconstruction | `segmentations`, `segmentation_versions`, `meshes`, `mesh_versions` | Versions are immutable. A mesh version is `original`, `edited` or `simulated` and records what it was made from. A simulated one also records what it has of the tumors; residual volume and extent of resection come from this and from the operations of the plan. |
| Planning | `plans`, `plan_versions`, `plan_geometry` | The plan is one JSON document with revisions; `plan_geometry` links all mesh versions that any of its revisions refers to. |
| Work | `jobs` | Background work with progress, result and error. |
| Audit | `audit_entries`, `audit_chains` | Entries are chained by hashes: one chain per institution, one per individual account and one for the installation. Database triggers refuse changes and deletions. |

Deleting a case removes its rows and blobs and destroys its key. The audit entry of the deletion
stays.

## Rules that hold everywhere

1. **One world.** Everything geometric is in case-world RAS millimeters (`docs/API.md`, section 1).
2. **Originals are immutable.** Source files, canonical volumes and `original` mesh versions are written
   once. Every change creates a new version.
3. **Corrections and simulations are different things.** `edited` corrects a reconstruction; `simulated`
   is a surgical step inside a plan. The interface, the API, reports and exports keep them apart.
4. **No invented anatomy.** If an algorithm cannot support a structure from the available images it is
   reported as skipped with the reason. Atlas-derived structures are labeled `estimated`.
5. **Measurements come from geometry, not from the screen**, and name what they describe: original or
   simulated anatomy.
6. **Nothing leaves the deployment.** No analytics, no external fonts, no external AI services.

## Deviations from the suggested stack

* **Own GPU viewer instead of Cornerstone3D / OHIF / VTK.js.** Slices, fusion, segmentation overlays,
  volume rendering and mesh contours must share one coordinate system and one set of GPU textures with
  an *editable* mesh scene. Two rendering stacks would duplicate every volume on the GPU and make
  oblique planes, registration transforms and mesh-to-image checks harder to keep consistent.
* **SimpleITK + scikit-image + Manifold instead of VTK and Open3D on the server.** They cover the needed
  operations at a fraction of the image size. Manifold guarantees closed, manifold Boolean results.
* **Server-side sessions instead of JWTs in the browser.** Immediate revocation, idle timeout and no
  token reachable from JavaScript.
