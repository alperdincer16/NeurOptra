# Developer guide

How to set up NeurOptra for development, how the code is organized, how it is tested and how to extend
it. `docs/ARCHITECTURE.md` gives the overview and the rules that hold everywhere; read it first.

## Setup

Requirements: Python 3.11 or newer (developed with 3.13), Node.js 22.12 or newer. PostgreSQL and Redis
are only needed for a production-like run and for running the platform tests against PostgreSQL.

```bash
cd backend
python3 -m venv .venv && . .venv/bin/activate
pip install -e ".[dev]"
python3 -m neuroptra.cli migrate
python3 -m uvicorn neuroptra.main:app --port 8000 --timeout-keep-alive 75 --reload
```

```bash
cd frontend
npm ci
npm run dev
```

The web application runs on http://localhost:3000 and forwards `/api` to the API on port 8000
(`NEUROPTRA_API_URL` changes that), so the browser sees one origin; the session cookie depends on it.
It keeps its connections to the API open and uses them again. Without `--timeout-keep-alive 75` the API
closes an unused one after five seconds, now and then at the moment when the next request is sent on it.

Without any configuration the API runs as a development server: it creates its keys, an SQLite
database and the encrypted file storage in `backend/var`, runs background jobs in threads, and keeps
outgoing mail in an outbox that the sign-up pages link to. Delete `backend/var` to start from nothing.
All settings are listed in `.env.example` and in `docs/DEPLOYMENT.md`;
`python3 -m neuroptra.cli check-config` shows what is in effect.

The frontend is written for Next.js 16 and React 19. Next.js 16 differs from earlier versions in
places; its own documentation is in `frontend/node_modules/next/dist/docs/`, and `frontend/AGENTS.md`
(written by Next.js) says the same for coding assistants.

## Where things are

### Backend (`backend/neuroptra`)

| Path | Content |
|---|---|
| `api/` | One router per resource. Routers check access, call a service and shape the answer. |
| `services/` | What the routers do: cases, images, masks, meshes, plans, exports, sharing, retention. |
| `models.py`, `migrations/` | Database schema (SQLAlchemy 2) and Alembic migrations. |
| `security/`, `access.py`, `audit.py` | Passwords, sessions, second factor, roles, the hash-chained audit trail. |
| `storage/` | Blob stores (directory or S3) and the vault that encrypts every case with its own key. |
| `jobs/` | Job runner (inline, threads or Celery) and the handlers: ingest, register, segment, mesh, sample. |
| `reports/` | PDF and PowerPoint. |
| `engine.py` | The only door between the platform and the imaging library. |
| `imaging/` | Reading DICOM, NIfTI, NRRD, masks and surfaces; orientation; de-identification; registration; resampling. |
| `segmentation/` | The catalogue of structures, the automatic methods, and the adapter for trained models. |
| `meshing/` | Masks to surfaces and back, surface checks, the binary mesh format. |
| `samples/` | The two demonstration cases. |

`imaging/`, `segmentation/`, `meshing/` and `samples/` form a library that knows nothing about users, cases or
the database. It may not import from the rest of the package; the platform calls it only through `engine.py`
and shares the types in `imaging/types.py` with it. The platform tests replace that door with a small stand-in
(`tests/platform/fake_imaging.py`), which is why they are fast.

### Frontend (`frontend/src`)

| Path | Content |
|---|---|
| `app/` | Routes: public pages, sign-in, dashboard, case pages, administration, help, the workstation. |
| `components/ui/` | The UI kit. Most controls in the application come from here. |
| `components/` (others) | Page components: shell, cases, case, auth, settings, admin, help, landing. |
| `lib/api/` | Typed API client and the types of `docs/API.md`. |
| `lib/geometry/` | Mesh algorithms. They run in a Web Worker and are tested without a browser. |
| `lib/surgery/` | Surgical geometry: flaps, bone flaps, corridors, drilling, resection, exposure, the screw check. |
| `lib/masks/` | Voxel operations for manual segmentation. |
| `workstation/engine/` | WebGL2 renderer: slices, volume, meshes, overlays, one context for all panes. |
| `workstation/state/` | Stores: the plan document, view, selection, analysis, saving. |
| `workstation/masks/` | Sending the edits of masks, the server's answers to that, the copy that takes edits which the server refuses, and the list of segmentations after a refresh. The state of what is edited is in `state/masks.ts`, the loaded voxels and their version in `MaskStore` (`workstation/session.ts`). |
| `workstation/tools/` | Pointer tools; `catalog.ts` lists them with their modes and shortcuts. |
| `workstation/panels/`, `timeline/`, `views/` | The panels around the viewport, and the panes of the viewport itself (`views/`). |

## Rules of the code

- **One coordinate system.** Everything geometric is in case-world RAS millimeters. Voxel to world is
  `to_world · affine`; masks share the grid of their series. See `docs/API.md`, section 1.
- **Originals are immutable.** A change makes a new version: mesh versions (`original`, `edited`,
  `simulated`), segmentation versions, plan revisions. Geometry made in the browser has a `local-…` id
  until it is stored (`workstation/state/ids.ts`, `sync.ts`).
- **Corrections and simulations are different things**, in the data model, the labels and the reports.
- **No invented anatomy.** A method that cannot support a structure from the images says so with a
  reason. What is derived from an average head is `estimated`.
- **The plan is a document.** `workstation/state/plan-data.ts` holds pure functions on it; undo is a
  snapshot of the document. Mask edits have their own history. What a readable plan is, `plan-check.ts` decides in
  the browser and `check_document` in `services/plans.py` on the server: change both together. Somebody who may only
  look can see more than is stored, so the pictures of their reports are drawn from the stored plan, with
  `drawnFrom()` (`workstation/state/plan.ts`). Nothing in it may wait, because whatever asks for the plan meanwhile
  gets that one.
- **Nothing leaves the workstation unsaved.** The link back and the Back button go through the same question
  (`state/workspace.ts`). `lib/history-steps.ts` has to hear of a step in the history before the router does, so
  the root layout loads it. `lib/leaving.ts` knows which page has to be asked before it is left, for links in
  messages too. When the session ends while that page has work that is not stored, it is covered and not closed.
- **An answer can arrive after its case was left.** What goes on after an `await` asks `whileOpen()` or `withinCase()`
  (`workstation/state/case.ts`), or looks at the signal of the session that it began in. What the server answers
  about a structure or a plan of the list goes through `updateMesh()` or `updatePlan()` there, so that one that was
  deleted here meanwhile does not come back.
- **Heavy geometry never runs on the main thread.** Use the worker client in `lib/geometry`. Arguments are
  copied and results are moved, so a function in the worker must not keep arrays that it has returned. A call
  ends after 10 minutes at the latest (`rpc.ts`). Run it in `busy()` (`workstation/state/operations.ts`),
  which shows what is going on and lets the user stop it. **Stop** is offered only while `session().geometry`
  has open calls (`workstation/calculations.ts`): work on `session().background`, loading, storing and
  requests to the server cannot be stopped. A task that catches errors of the engine calls `going()`, which
  `busy()` hands to it, before it writes anything; one that is given `going` through `contextFor()` ends at
  its next `context.mesh()`. Calls through `uncounted()` neither offer **Stop** nor belong to the task that is
  stopped: the strokes of the drill and the aspirator use it, and `state/carving.ts` repeats them after the
  engine was started again.
- **No patient data in browser storage.** Nothing goes to `localStorage` or IndexedDB except
  preferences of the interface and, for unfinished uploads, the random ids of upload, case and user.
- **Words.** American English, plain words, the same term for the same thing (`services/wording.py`
  and `lib/labels.ts` hold the labels shared by reports and screens).
- Python: `ruff` with a line length of 110, type hints everywhere. TypeScript: strict, ESLint 9 with
  the React hooks rules.

## Tests

### Backend

```bash
cd backend
ruff check . && ruff format --check .
python3 -m pytest -n 3
```

| Marker | Meaning | How to run |
|---|---|---|
| (none) | Default suite | `python3 -m pytest -n 3` |
| `slow` | More than about ten seconds, for example whole sample cases and registrations of computed scans | `python3 -m pytest -m slow` |
| `network` | Asks the public archive for its studies and downloads one small de-identified series | `python3 -m pytest -m network` |
| `real_library` | Runs the platform with the real imaging library instead of the stand-in. Part of the default suite | Only these: `python3 -m pytest -m real_library` |

The platform tests use SQLite. To run them on PostgreSQL, set `NEUROPTRA_TEST_DATABASE_URL` to a
database that the tests may empty.

`tests/platform` covers the HTTP interface, access rules, sessions, encryption, the audit trail, jobs,
exports and retention, including most of the security tests named in `docs/SECURITY.md`. `tests/imaging`
covers the library with synthetic images whose true answer is known.

`scripts/validate_imaging.py` measures import, registration and surfaces on public data and prints the
tables of `docs/validation/imaging.md`.

### Frontend

```bash
cd frontend
npm run typecheck && npm run lint && npm test
```

`npm test` runs Vitest: the geometry engine, surgical geometry, mask operations, stores, helpers and
pages. Pages are rendered to text without a browser; `src/components/page.fixtures.ts` has the helpers and
explains how to use them. Vitest shows `console.log` in a terminal. When a coding
agent runs it, it hides the output of tests that pass; `npm test -- --silent=false` shows it.

### Browser tests

`frontend/e2e` drives the application in Chromium against a running installation. Nothing is mocked,
so start the API (development mode, no mail server) and the web application first. Playwright is not
a dependency of the project; install it once with `npm install -g playwright` and
`playwright install chromium`.

```bash
cd frontend
NODE_PATH=$(npm root -g) NEUROPTRA_E2E_URL=http://localhost:3000 playwright test -c e2e
```

Use a production build (`npm run build && npm start`) rather than `npm run dev` for these tests: the
development server recompiles pages while they run. The run takes several minutes.

### Continuous integration

`.github/workflows/ci.yml` runs for every pull request and for every push to `main` or to a branch below
`claude/`: the backend checks (`ruff`, the default suite on SQLite, `tests/platform` on PostgreSQL 16, the slow
tests), the frontend checks (types, lint, unit tests, production build), and an installation with
`deploy/install.sh` on an empty server, with an update, a backup and its restoration. The browser tests run for the
branches below `claude/`, and otherwise when the workflow is started by hand with that option. The workflow has
read permission only and uses no secrets. Servers that update themselves wait until it has passed.

## Extending

### A structure

Add it to `segmentation/catalogue.py` (key, label, group, region, color, default opacity, whether it is
critical). The key becomes available in the API, the interface and the exports. In `workstation/state`,
`anatomy.ts` tells by the key which tissue it is for the tools, and `plan-data.ts` whether a new plan marks it
as critical. If a method can find it, register the method in `segmentation/offers.py` with the images it needs
and with what it yields: `automated` or `estimated`. A structure without a method can still be drawn, imported
or produced by a trained model.

### An automatic method

A method takes volumes and returns masks with notes; it never touches files or the database. State
when it refuses and why (`offers.py`), give it an algorithm name and version (they are stored with
every result), test it with synthetic images in `tests/imaging`, and add its figures to
`docs/validation/segmentation.md`.

### A trained model

No code is needed. A model is a folder with a `neuroptra-model.json` in `NEUROPTRA_MODELS_DIR`; it runs in its
own process, and in its own Python environment if `NEUROPTRA_MODELS_PYTHON` names one. `docs/AI_MODELS.md` has
the format.

### A tool in the workstation

Declare it in `workstation/tools/catalog.ts`, implement the pointer handling next to the similar tools
(`tools/*.ts`), keep its options in `state/tool-options.ts` and its panel in `panels/tool-settings.tsx`.
A tool that changes anatomy records an operation in the active step of the plan
(`state/surgery.ts`, `state/operations.ts`); the geometry itself belongs in `lib/surgery` or
`lib/geometry`, with tests.

A tool that changes a surface gets it from `editable()` (`state/edit.ts`) together with the start of the work:
the step, the version and the position. It hands that start to `commitEdit()`, or what it read to `commit()`.
Both compare it with the plan as it is by then (`state/target.ts`), also when saving has replaced an id in the
meantime. They put the result into the step in which the tool was started, or into a new one after it
(`startsStep()`), or refuse it when something the tool had read was changed. Everything else that waits
between reading and writing the plan uses the same module. A tool works on the surface as it lies in the case,
so that every length is in millimeters also for a structure that was scaled.

An operation states what its results are made of: `joins` names the structures that a change has in it now,
`overlapping` says that they share space, and `partOf` names the one that a new object was separated from.
Everything else that is created is no tissue of a tumor. A structure that is joined and leaves the step has to be
in `removed` too. Of one that stays in the step, as after **Unite**, both surfaces have the tissue, and no figure is
given while both count. Each surface is stored with this as its record (`state/tissue.ts`, `tissue` in
`docs/API.md`). `tumorsLeft()` there and `resections()` in `services/figures.py` work out from the records and the
operations of the plan what is left of a tumor. The first uses `isThere()`, the second `is_there()` in
`services/tissue.py`: change both sides together.

A tool that corrects the reconstruction uses `correctable()` instead. It also asks `whyNotCorrect(mesh,
versionId)` (`state/protected.ts`), which knows the locks of the steps that show the reconstruction and the
surfaces that only the owner may change; the version that the case has can always be used. `commit()` refuses
what is locked in its step, and puts a simulated change of the first step into a new one. A position or a
version that is set by hand goes through `placeInStep()`. A lock is set with `setLocked()`
(`state/objects.ts`), which first stores strokes that are still held back and waits for changes by hand that are
still being stored. A tool registers such a change with `whileStored()` (`state/operations.ts`). When the server
refuses to take a stored correction back, `bring()` (`state/corrections.ts`) leaves it in the case and stores the
plan as it is shown.

### A geometry operation

Add it to `lib/geometry` with tests, expose it through the worker (`geometry.worker.ts`, `client.ts`), and
document its limits in the comment of its function: `docs/VALIDATION.md` quotes them. To work out what a tool
takes out of a structure, use `cutOut()` (`cut-out.ts`): it also measures rightly where the walls of thin bone
have passed each other. Where it cannot tell how much is there, it throws an error that names **Rebuild closed**.
The worker serves three groups: the mesh engine (`engine.ts`), the surgical operations
(`lib/surgery/worker-ops.ts`), and the measurements of a plan (`analysis.ts`: what a path crosses, margins,
distances from tumor and cavity).

### An API route

Add the route to its router in `api/`, the logic to a service, types to `schemas/`, the description to
`docs/API.md` and the TypeScript types to `frontend/src/lib/api/types.ts`. Every route that reads a case
must go through the access dependencies in `deps.py`; what a user cannot see answers 404. Routes that
change something write an audit entry.

### A database change

Change `models.py`, then create a migration:

```bash
cd backend
python3 -m alembic revision --autogenerate -m "what changes"
python3 -m neuroptra.cli migrate
```

Check the generated file by hand; the tests run the migrations on SQLite and, with
`NEUROPTRA_TEST_DATABASE_URL`, on PostgreSQL.

### A package

The backend installs from lock files with checksums. After a change of the dependencies in
`backend/pyproject.toml`, write both again (a test checks that they name the same versions):

```bash
cd backend
uv pip compile --universal --python-version 3.13 --generate-hashes --extra worker --extra s3 -o requirements.lock pyproject.toml
uv pip compile --universal --python-version 3.13 --generate-hashes --extra worker --extra s3 --extra dev -c requirements.lock -o requirements-dev.lock pyproject.toml
```

The frontend is locked by `package-lock.json`; use `npm ci`, and `npm install <package>` to change it.

## Generated files

| File | Made by | When to rebuild |
|---|---|---|
| `backend/neuroptra/assets/*` | `backend/scripts/build_assets.py` from the public ICBM 152 template | When the atlas or its labels change |
| `frontend/public/demo/head.{json,bin}` | `backend/scripts/build_demo.py` from the cranial sample case | When the sample case changes |
| `frontend/public/screens/*.webp` | Screenshots of the cranial sample case, 3200 × 2000 | When the workstation looks different |
| `frontend/public/manifold.wasm` | `frontend/scripts/copy-wasm.mjs` after `npm install`; not committed | Never by hand |

`python scripts/build_assets.py --source DIR --download`, run in `backend`, fetches the eight files
of the template into `DIR` and takes about two minutes. Tried once from an empty folder, it made
`icbm152/template.npz` and `cranial/head.npz` byte for byte as they are committed.

## Data

Never commit patient images. Use the sample cases, the synthetic images of the tests, or the public
collections of `scripts/fetch_public_data.py`, which stay outside the repository. If you test with
clinical images on your own responsibility, de-identify them first and keep them, and every screenshot
of them, out of the repository and out of issue trackers.
