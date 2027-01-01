# NeurOptra

**From scan to surgical strategy.**

NeurOptra is a web application for neurosurgical planning, rehearsal and teaching. It turns MRI and CT
examinations into 3D anatomy that can be taken apart, edited and measured in the browser, and lets you
rehearse an operation step by step: incision, craniotomy, dural opening, corridor, resection, screws.
Every surface stays tied to the images it came from, and no step overwrites the original.

![The workstation: three linked slice views, the 3D scene, structures and properties](frontend/public/screens/workstation.webp)

> **Research and education only.** NeurOptra is not a medical device. It has no regulatory clearance,
> no certification of any kind, and it has not been clinically validated. No compliance with HIPAA,
> GDPR or any other regulation has been established. Simulated results are geometry, not predictions.
> Do not use it to make decisions about patients.

## What works

| Step | What you can do |
|---|---|
| Accounts | Registration with mail verification, password recovery, second factor (TOTP), institutions with roles and invitations, idle sign-out |
| Cases | Create, search, filter, duplicate, archive and permanently delete cases; storage per account |
| Import | DICOM (files, folders, ZIP), NIfTI, NRRD, masks (NIfTI, NRRD, DICOM SEG), surfaces (STL, OBJ, PLY, glTF), tractograms; resumable upload; optional de-identification; a report on what became of every file |
| Images | Linked axial, coronal, sagittal and 3D views, oblique planes, window presets, fusion, MIP and MinIP slabs, volume rendering, clip planes, measurements |
| Registration | Rigid, affine and deformable registration of series, with an error estimate that you accept or reject |
| Segmentation | Automatic methods where the images support them (see below), brush, eraser, contours, region growing, thresholds, morphology, Boolean operations, review states |
| Surfaces | Masks to closed surfaces in patient coordinates, versions, deviation from the original |
| Mesh editing | Selection, sculpting, cutting, Booleans, extrusion, hole filling, remeshing, simplification, repair, transforms, all as real geometry; the long calculations run in a Web Worker |
| Surgery | Skin incisions and flaps, muscle, craniotomy with burr holes, drilling, dural opening, corridors, resection with extent of resection, trajectories and electrodes with distances to critical structures. Spinal steps (laminectomy, pedicle screws with a breach check) exist, but work on the spine is on hold: they were tried on the computed sample case only and did not take part in the reviews of the cranial workflow |
| Plans | A timeline of steps that never overwrites earlier ones, branches, comparison, playback |
| Output | Surfaces (STL, OBJ, PLY, glTF), masks (NIfTI, NRRD, DICOM SEG), screenshots, video, PDF report, PowerPoint, CSV |
| Collaboration | Sharing with view or edit rights and an expiry date, comments, version history, audit trail |

## What needs more than this repository

NeurOptra says in the interface when a function is not available. In short:

| Function | What it needs |
|---|---|
| Tumor, edema, nerves, vessels on CT, veins, venous sinuses and other structures without a reliable classical method | A trained model that you install yourself. NeurOptra ships no weights. [docs/AI_MODELS.md](docs/AI_MODELS.md) describes the adapter for nnU-Net and MONAI models and how a model is declared. A GPU worker is advisable. |
| Structures that the images cannot show (for example bone in MR) | Other images. Where a method can only estimate, the result is labeled *Estimated*. Nothing is invented. |
| Fiber tracts and activation maps | Import of a tractography or an fMRI result computed elsewhere; NeurOptra does not compute them from raw DTI or fMRI. It measures how far fibers are from a planned path, the tumor and the cavity. An activation map is shown on the images; a threshold turns it into a mask and a surface, which is measured like any other structure. |
| Tissue behavior (brain shift, retraction forces, bleeding) | Not simulated. Retraction and flaps are geometric. A biomechanical model would be new work. |
| Production operation | PostgreSQL, Redis and Celery workers, a directory or an S3-compatible bucket for the files, a reverse proxy with TLS, mail, backups: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). |
| Use with patients | Clinical validation, a quality system and regulatory work that have not been done. |

[docs/VALIDATION.md](docs/VALIDATION.md) lists what was measured, on which data, and the known limits
of each algorithm.

## Try it on your machine

Requirements: Python 3.11 or newer (tested with 3.13) and Node.js 22.12 or newer (tested with 22 and 24).

```bash
cd backend
python3 -m venv .venv && . .venv/bin/activate
pip install -e ".[dev]"
python3 -m neuroptra.cli migrate
python3 -m uvicorn neuroptra.main:app --port 8000 --timeout-keep-alive 75
```

```bash
cd frontend
npm ci
npm run dev
```

Open http://localhost:3000 and create an account. In development no mail is sent: the page shows a
link to the message with the confirmation address. The API needs no configuration in development; it
creates its keys, an SQLite database and its file storage in `backend/var`.

The dashboard offers two demonstration cases, so that nothing has to be uploaded to try the
workstation: a head with a right frontal tumor, built from the public ICBM 152 average brain with an
invented tumor, vessels and nerves, and a fully synthetic lumbar spine. Neither shows a patient.

To try the upload itself with the same data, write both cases out as files: images as NIfTI, the CT
also as a DICOM series in a ZIP, masks, and a tractogram (about 100 MB, under a minute).

```bash
cd backend
python3 -m neuroptra.samples export --out ../sample-data
```

## Tests

```bash
cd backend
ruff check . && ruff format --check .
python3 -m pytest -n 3
python3 -m pytest -m slow
```

```bash
cd frontend
npm run typecheck && npm run lint && npm test
```

The browser tests in [frontend/e2e](frontend/e2e) drive the whole application against a running backend;
[docs/DEVELOPER.md](docs/DEVELOPER.md) says how to run them.

## Documentation

| Document | Content |
|---|---|
| [docs/USER_GUIDE.md](docs/USER_GUIDE.md) | Working with the application, from the first case to the report |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Components, repository layout, rules that hold everywhere |
| [docs/API.md](docs/API.md) | HTTP interface, coordinate systems, binary formats |
| [docs/DEVELOPER.md](docs/DEVELOPER.md) | Setup, structure of the code, tests, how to add a structure, a tool or a model |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | [A server in one command](docs/DEPLOYMENT.md#a-server-in-one-command), configuration, production setup, backups, upgrades |
| [docs/SECURITY.md](docs/SECURITY.md) | Threat model, controls, security tests, what a deployment must add |
| [docs/AI_MODELS.md](docs/AI_MODELS.md) | Installing trained segmentation models |
| [docs/VALIDATION.md](docs/VALIDATION.md) | What was verified and how, limits, validation status |
| [docs/ROADMAP.md](docs/ROADMAP.md) | State of each phase and what comes next |

## Data and privacy

Patient images must never be committed to this repository; `.gitignore` refuses the usual formats.
The tests use synthetic data and public de-identified collections that are downloaded on request
(`backend/scripts/fetch_public_data.py`). NeurOptra sends nothing to external services: no analytics,
no external fonts, no external AI.

The ICBM 152 template used for the demonstration head is redistributed under its own license:
`backend/neuroptra/assets/LICENSE-ICBM152.txt`.
