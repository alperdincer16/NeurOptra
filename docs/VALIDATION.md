# Validation and limitations

**NeurOptra is not clinically validated.** It is not a medical device, has no regulatory clearance, and
nobody has compared its results with measurements on patients. Everything below is engineering
evidence: it shows that the calculations do what they claim on the data they were tried on. It does not
show how often something goes wrong in a hospital. NeurOptra must not be the only basis of a surgical
decision.

## How each part was checked

| Part | How | Details |
|---|---|---|
| Import, orientation, de-identification, registration, surfaces | Generated files with known content; public scans of ten persons; comparison with independent readers | [validation/imaging.md](validation/imaging.md) |
| Automatic segmentation | Computed heads with known layers; public scans of 20 persons, of which nine have a reference for the brain and two a CT of the same head | [validation/segmentation.md](validation/segmentation.md) |
| Mesh editing | Unit tests with shapes of known volume and area; damaged surfaces; timing | Below |
| Surgical simulation and measurements | Unit tests with known geometry; the two demonstration cases in a browser | Below |
| Accounts, access, encryption, audit, jobs, exports | Tests of the HTTP interface, on SQLite and PostgreSQL | [SECURITY.md](SECURITY.md) and below |
| The whole application | Browser tests against a running installation, and the workflows listed below by hand | Below |

Automated tests at the time of writing: 897 for the backend (411 platform, 486 imaging library, of
which 39 run only on request because they are slow), 329 for the frontend, and the browser tests in
`frontend/e2e`.

## Data

* **Generated data.** Most tests write their own images, masks and surfaces, so that the right answer
  is known exactly.
* **Demonstration cases.** The cranial case is built on the public ICBM 152 average brain, with an
  invented tumor, edema, vessels and nerves. The spinal case is entirely computed. Neither shows a
  patient.
* **Public examinations**, de-identified by their publishers and loaded on request by
  `backend/scripts/fetch_public_data.py`. They are not part of the repository.
* **One clinical 3 T examination supplied for testing, not included.** A ZIP file of 501 MB with DICOM
  images was uploaded through the web page with de-identification switched on: 19 series were imported
  in 133 seconds, calculated maps and reformats were recognized as such, and five groups of files that
  are not images were listed as not imported. Scalp, brain and ventricles were segmented automatically
  from the 3D T1 with contrast agent; the vault of the skull, hemispheres, cerebellum and brainstem
  were added as estimates; a tumor was outlined with the thresholded brush and turned into a surface.
  Then a plan was made through the interface: skin incision, craniotomy, trajectory, corridor and
  complete resection, followed by the report, the presentation, the table of measurements, the
  surfaces and the masks. The exported volumes add up to within 0.01 mL (the skull lost what the bone
  flap and the drill took; the brain lost what the corridor took). The outlines were looked at on the
  slices by an engineer, not by a physician, and the outline of the tumor was a rough one made for
  this test. No thresholds were tuned to this examination. What the server stored, listed and
  exported was then searched for the identifiers in the headers of the original files. None was found
  in the stored images, the exports, the answers of the API or the logs. One was found in the
  database: the name of the uploaded archive, which de-identification did not cover.

## Mesh editing

The geometry engine (`frontend/src/lib/geometry`) runs in the browser. Its tests use spheres, boxes,
tori and tubes, for which volume, area and distances are known, and surfaces from the demonstration
cases.

* Every operation was run in Chromium on a brain surface of 262,000 triangles.
* 757 damaged surfaces (holes, flipped triangles, duplicated or stray vertices, zero-area triangles,
  crossing parts) went through 23 operations without an exception and without invalid numbers.
* Boolean operations use Manifold and require closed surfaces; an open surface is refused with a
  message instead of being cut wrongly.
* An edited surface is compared with its original. The largest and the mean distance are stored with
  every version, and a version beyond the tolerance of the case is marked.
* The tools of the workstation are tested on structures that were moved, turned and scaled by hand: every
  length is in millimeters of the case. A calculation ends after 10 minutes, or when the user stops it,
  and then changes nothing.

Time for a surface of 200,000 triangles on one core of a shared computer, in milliseconds:

| Operation | Time | Operation | Time |
|---|---|---|---|
| One brush dab | 0.2 to 1.1 | Simplify to half | 2,045 |
| Boolean with a small tool | 555 | Remesh | 4,815 |
| One drilling step | 204 | Make watertight | 2,120 |
| Cross-section | 10 | Thicken | 1,280 |
| Quality report | 78 to 212 | Smooth | 360 |
| Deviation from the original | 1,191 | Repair | 270 |
| Fill holes | 400 | Extrude | 135 |

### Known limits of mesh editing

| Operation | Limit |
|---|---|
| Smoothing | Taubin smoothing loses 2 to 6 % of the volume of vessels that are one voxel thick; Laplacian smoothing shrinks thin vessels visibly. |
| Remesh | Costs thin vessels 4 to 11 % of their volume. |
| Make watertight | Rounds edges and can lose walls thinner than one voxel of its grid. |
| Fill holes | Closes an opening with a flat patch. On a sphere of 40 mm the patch is 0.04 mm off for an opening of 20°, 0.7 mm for 40° and 5.5 mm for 60°. |
| Repair | Finds self-intersections but does not remove them. |
| Simplify | May keep more triangles than asked when fewer would change the shape. |
| Extrude | Can cross itself in hollows. |
| Thicken | Becomes thinner in tight grooves without saying so. |
| Mask from a surface | Within 6 % of the volume for thin vessels at 1 mm voxels. The mask of a structure that was moved lies where the step shows it. |
| Merge | Does not join surfaces. Solids that share more than 1 mm³ are refused, because the volume would count the shared part twice. A structure that was merged from overlapping solids before this rule still does. |

These operations state their effect: the properties panel shows the deviation from the original and
the change of volume after each of them.

## Surgical simulation

Every surgical step is geometry: surfaces are cut, moved and removed. **Nothing is biomechanics.**
A flap that is folded back keeps its shape; a retracted brain is displaced, not deformed by forces;
brain shift after opening the dura is not modeled. The interface and the reports say so wherever such
a result appears.

What the figures mean:

| Figure | Definition |
|---|---|
| Extent of resection | Removed share of the segmented tumor volume in this simulation. It depends on the segmentation and predicts nothing. |
| Residual volume | Volume of what is left of the tumor surface after the removal. |
| Bone removed | Volume of the intersection of the bone with the tool, kerf and burr holes included. |
| Opening area | Area of the opening on the outer and on the inner surface of the bone. |
| Trajectory length, angles | Between entry and target, against the anatomical planes. |
| Margin to a structure | Smallest gap between the corridor (or the line) and the surface of the structure. Each point of the surface is compared with the width that the corridor has at that depth; the width changes evenly from the entry to the target, and the ends are rounded. For a fiber tract it is the gap to the nearest analyzed fiber. |
| Distance to critical structures | Shortest distance between the surface of the tumor, of what is left of it or of the cavity, and that of the structure, as the step places them. 0 means that they touch or cross. If one lies inside the other, there is no distance, and the panel says "inside"; this is only decided for closed surfaces. |
| Fibers of a tract | How many of the analyzed fibers pass through the corridor, the tumor or the cavity. Of a tract with more than 20,000 fibers, 20,000 spread evenly over the file are analyzed, and the panel says so. |
| Pedicle screw breach | Largest distance by which the screw leaves the bone of the pedicle, graded A to E after Gertzbein and Robbins. |
| Spinal canal | Diameters and area of the canal on the segmented surfaces, square to the canal. |

Tests compare these figures with shapes for which they can be calculated by hand.

### Known limits of the simulation

* All figures inherit the errors of the segmentation and of the registration. A margin of 2 mm to an
  artery means 2 mm between two surfaces that somebody has to have checked.
* Structures that were not segmented do not exist for the analysis. "Crosses nothing" means: nothing
  that is in the model.
* Layers are not cut automatically. A trajectory that starts outside the head passes the scalp, the
  bone and the dura, and the analysis lists them.
* The drill removes bone only; the tumor tools remove tumor only. Other tissue behind the tool is not
  touched and not warned about.
* Muscle and scalp flaps are single layers. Fascial planes are not modeled.
* Implants are simple shapes with the given dimensions, not the products of a manufacturer.

## Platform

The platform tests cover sign-up, sign-in, second factor, sessions, roles, sharing, isolation between
accounts and institutions, encryption of stored files, destruction of case keys, the audit chain, jobs,
uploads, exports, reports and retention. Among them:

* Every route with an identifier is called by a stranger and must answer as if the resource did not
  exist; the application refuses to start if a route has no access rule.
* Archives are unpacked without using the names inside them as paths; links, nested or overlapping
  archives and implausible compression ratios are refused.
* The suite runs on SQLite and on PostgreSQL 16, with jobs in threads and with Celery and Redis.

Not tested: a real mail provider, a real S3 service (only an emulation), an HTTPS reverse proxy in
front, load with many users, and backups under failure. No independent party has reviewed the
security. `docs/SECURITY.md` lists what an operator has to do.

## Tried in a browser

In Chromium against the real backend, with the two demonstration cases:

* Sign-up with mail confirmation, sign-in, second factor, creating a case, upload with progress.
* Linked views, window presets, measurements, fusion, slabs, volume rendering, clip planes.
* Manual segmentation with every tool, automatic segmentation, building surfaces.
* Selection, sculpting, cutting, Boolean operations, repair, transform, versions.
* Skin incision and flap, muscle, craniotomy with bone flap, drilling, dural opening, corridor,
  resection, trajectories with analysis, microscope and endoscope views.
* Laminectomy, laminotomy, laminoplasty, facetectomy, durotomy, resection, pedicle screws.
* Timeline, alternative plans, comparison side by side, saved views, history, comments.
* Registration with review and acceptance.
* Export of the PDF report, the presentation, measurements, surfaces (STL, GLB), masks (NIfTI, NRRD),
  pictures and the plan video; the files were opened and checked.
* Saving, leaving and resuming.

One run started from files instead of a prepared case. The files written by
`python3 -m neuroptra.samples export` were uploaded through the web page: the CT as a DICOM series in
a ZIP, the T1 with contrast agent as NIfTI, a tumor mask and a tractogram. The CT was registered to
the MR (all checks passed) and accepted; scalp, temporalis muscle, skull and dura were segmented from
the CT and brain and ventricles from the MR, about 110 seconds each; then skin incision, craniotomy,
dural opening, trajectory, corridor and resection, the report and the export of the surfaces. The
exported volumes add up: the skull lost 15.3 mL, of which the bone flap has 12.5 mL and 2.85 mL were
lost to drill and saw.

A few tools of manual segmentation and of mesh editing were tried against a stand-in for the backend
only. They run in the browser and reach the server when their result is saved, which was tried with
the others.

The computer had no graphics card; Chromium rendered in software. Under these conditions a craniotomy
takes about 8 seconds, a resection 15 seconds, and a plan video of 21 seconds takes 3.5 minutes. With a
graphics card the interaction is faster; this was not measured.

Not tried: browsers other than Chromium, tablets with touch only, and very large series (above about
500 × 500 × 400 voxels). That a second person changes the same mask was tried once, with changes from two
sides: the edits were kept, and could be stored as a segmentation of their own. More people working on one
case at the same time were not tried.

## Traceability

* Every automatic result stores the name and version of the algorithm, its parameters and the series
  it came from. A trained model also stores the checksum of its files.
* Every structure carries its origin: original, automatic, edited by hand, estimated, or simulated.
  Reports list the structures that nobody has reviewed.
* Every change of a case is written to an audit trail whose entries are chained by hashes;
  `python3 -m neuroptra.cli verify-audit` checks the chain.
* Original images are never changed. Edits make new versions, and every version can be compared with
  the original on the slices.

## Before any clinical use

1. A quality management system and a risk analysis for the intended use.
2. A study of the automatic segmentations and of all measurements against a reference, with readers,
   on data from several scanner vendors and sites.
3. Validation of registration against landmarks set by experts.
4. Tests on the graphics hardware and browsers of the site.
5. An independent security review and a penetration test of the installation.
6. Regulatory clearance in the country of use.
