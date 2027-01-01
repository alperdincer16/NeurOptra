# Roadmap

The state of each phase of the plan, and what would come next. "Done" means: implemented, covered by
automated tests, and tried in a browser. It never means clinically validated; `docs/VALIDATION.md`
says what was checked, how, and on which data.

Work on the spine is on hold: the cranial workflow comes first. What exists for the spine was built
and tried on the computed sample case only, and it did not take part in the reviews of the cranial
workflow that `docs/VALIDATION.md` describes.

## Phase 1: Infrastructure and imaging

| Item | State |
|---|---|
| Accounts, mail verification, password recovery, second factor, sessions with idle sign-out | Done |
| Institutions, roles, invitations, isolation between accounts and institutions | Done |
| Cases: create, search, filter, duplicate, archive, delete with destruction of the case key | Done |
| Import of DICOM, NIfTI, NRRD, masks, surfaces, tractograms; resumable upload; de-identification | Done |
| Encrypted storage with one key per case, audit trail with a hash chain, retention | Done |
| Background jobs with progress (threads in development, Celery in production) | Done |
| Linked axial, coronal, sagittal and 3D views, oblique planes, window presets, measurements | Done |
| Fusion, MIP and MinIP slabs, volume rendering, clip planes, side-by-side comparison | Done |
| Light on the surfaces (brightness; from the camera or from above), volumes in mL or cm³ | Done; volume rendering has a light of its own |
| Rigid, affine and deformable registration with an error estimate and accept or reject | Done |
| 4D series (diffusion, time series) | Shown frame by frame; no analysis |

## Phase 2: Reconstruction

| Item | State |
|---|---|
| Masks to closed surfaces in patient coordinates, and back | Done |
| Manual segmentation: brush, eraser, contours, polygon, threshold, region growing, interpolation, morphology, Boolean operations, undo | Done |
| Review states, versions, origin labels (original, automatic, edited, estimated, simulated) | Done |
| Automatic segmentation from CT of the head: skin, bone and what the images support | Done; see `docs/validation/segmentation.md` |
| Automatic segmentation from MR of the head: brain, ventricles; hemispheres, lobes, cerebellum and brainstem as estimates from an average head | Done; see `docs/validation/segmentation.md` |
| Scalp and an estimated skull (without its base) from a T1 with slices of 3 mm or less | Done; refused on thicker slices and where the bone is not seen on both sides; see `docs/validation/segmentation.md` |
| Tumor and edema | Manual tools, or a trained model that you install; no classical method yet |
| Arteries from an MR angiogram; arteries and veins together from a CT with contrast agent; the large venous sinuses from a T1 with contrast agent | Done, for thin slices; tried on few scans; see `docs/validation/segmentation.md` |
| Vessels from an MR venogram, and veins apart from arteries | Thresholds and region growing by hand; no automatic method |
| Dura | An estimate from a head CT with thin slices; otherwise by hand or by import |
| Cranial nerves, small sinuses | By hand or by import |
| Spine from CT: vertebrae, levels, canal | On hold. Not automatic; the spinal sample case brings its own masks |
| Trained models (nnU-Net, MONAI) | Adapter done and tried with real model runs; no weights are shipped |

## Phase 3: Mesh editing

| Item | State |
|---|---|
| Independent structures with visibility, color, opacity, material, lock, transform, versions | Done |
| Selection: object, vertex, edge, face, brush, lasso, polygon, box, connected, grow, shrink, invert | Done |
| Sculpting: push and pull, inflate, flatten, smooth, grab, pinch, with size, strength and falloff | Done |
| Cutting: freehand, plane, box, sphere, cylinder; erase, extrude, separate, merge, duplicate | Done |
| Boolean union, subtraction, intersection (Manifold) | Done |
| Remesh, simplify, subdivide, smooth, normals, weld, repair, hole filling, watertight result | Done, with the limits listed in `docs/VALIDATION.md` |
| Detection of non-manifold edges and self-intersections | Done; **Repair** only finds self-intersections, **Rebuild closed** removes them |
| Deviation of an edited surface from its original, with a warning above a tolerance | Done |

## Phase 4: Neurosurgical planning

| Item | State |
|---|---|
| Skin incisions (straight, curved, freehand) that are held open, or with flaps that fold back | Done |
| Temporalis and other muscle: cut along a line, detach and reflect | Done as geometry; fascial planes are not modeled |
| Craniotomy with burr holes, kerf, bone flap that can be lifted, removed and put back | Done |
| Drilling with real removal of bone; removed volume | Done |
| Sphenoid wing, clinoid and skull base work | With the drill and cutting tools; no dedicated assistants |
| Dural opening with flaps | Done |
| Corridors (cylinder, cone), geometric retraction, corticectomy | Done |
| Resection: partial, complete, cavity, residual volume, extent of resection, distance to critical structures | Done |
| Trajectories and electrodes: length, angles, corridor, what they cross, margins to critical structures, microscope and endoscope views | Done |
| Spine: laminectomy, hemilaminectomy, laminotomy, laminoplasty, facetectomy, durotomy, canal measures | Done on the sample case; further work on hold |
| Pedicle screws with dimensions, breach check and grade | Done on the sample case; further work on hold |
| Tractography: import, display, distance of the fibers to planned paths, tumor, residual tumor and cavity | Done for imported results |
| Activation maps | Import and display on the images. A threshold turns a map into a mask and a surface, which is measured like any other structure |
| Timeline of non-destructive steps, branches, comparison, playback | Done |

## Phase 5: Rehearsal and collaboration

| Item | State |
|---|---|
| Saving, resuming, autosave, recovery after a lost connection | Done |
| Export: surfaces, masks, screenshots, rotating-model and plan videos, PDF report, PowerPoint, CSV | Done |
| Sharing with view or edit rights and expiry, comments, version history | Done |
| Several people editing one plan at the same moment | Not live: the later save is refused and offers to open the other version |
| Landing page with a 3D demonstration, help center, user guide | Done |

## Phase 6: Advanced

None of this is done. In an order that seems sensible:

1. **Validation.** A reader study of the automatic segmentations and of the measurements against a
   reference workstation, on data of more than one scanner vendor. Nothing else on this list matters
   for patients before that. Smaller steps that need no readers: scalp and skull from MR against a CT
   of the same head on thin slices, which was never measured; brain and ventricles against the
   outlines of more than the nine persons in `docs/validation/segmentation.md`; CT masks against a reference.
2. **More automatic methods**: tumor and edema from multi-sequence MR, vessels from MR venograms,
   arteries and veins apart in CT, vessels in the skull base, large aneurysms in which the blood flows
   slowly, scalp and skull from MR with thick slices, vertebrae and levels from CT. Where a public
   model with a suitable license exists, an installer instead of new training. For MR, a check of the directions
   that the headers of an image state: today an average head that fits only weakly leads to a
   warning or a refusal, but the program does not try the other directions to say which one is
   wrong.
3. **Diffusion and fMRI processing** from raw data (tensor fit, tractography, activation maps),
   instead of import only.
4. **Registration**: landmark-based checks, more robust deformable registration, registration of
   intraoperative images.
5. **Biomechanics**: brain shift after opening, retraction with tissue stiffness. Today all tissue
   movement is geometric and is labeled so.
6. **Live collaboration** on one plan, and review workflows for teaching.
7. **Integration**: DICOM network services (query, retrieve, store), single sign-on, export to
   navigation systems. Each needs an agreement with the system on the other side.
8. **Regulatory work**: quality system, risk management and clinical evaluation, if clinical use is
   ever intended.
