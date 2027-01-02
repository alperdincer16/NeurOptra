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
| Automatic segmentation | Computed heads with known layers; public scans of 35 persons, of which nine have a reference for the brain, nine for an aneurysm, and two a CT of the same head | [validation/segmentation.md](validation/segmentation.md) |
| Mesh editing | Unit tests with shapes of known volume and area; damaged surfaces; timing | Below |
| Surgical simulation and measurements | Unit tests with known geometry; the two demonstration cases in a browser | Below |
| Accounts, access, encryption, audit, jobs, exports | Tests of the HTTP interface, on SQLite and PostgreSQL | [SECURITY.md](SECURITY.md) and below |
| The whole application | Browser tests against a running installation, and the workflows listed below by hand | Below |

Automated tests cover the platform, the imaging library and the frontend; browser tests in `frontend/e2e` go
through the whole application. Those and the tests that take long or need the network are started separately, see
[DEVELOPER.md](DEVELOPER.md#tests).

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
  slices by the AI assistant that wrote the program, not by a physician, and the outline of the tumor
  was a rough one made for this test. No thresholds were tuned to this examination. What the server stored, listed and
  exported was then searched for the identifiers in the headers of the original files. None was found
  in the stored images, the exports, the answers of the API or the logs. One was found in the
  database: the name of the uploaded archive. De-identification has covered the names of files since then.

## Mesh editing

The geometry engine (`frontend/src/lib/geometry`) runs in the browser. Its tests use spheres, boxes,
tori and tubes, for which volume, area and distances are known, and surfaces from the demonstration
cases.

* Every operation was run in Chromium on a brain surface of 262,000 triangles.
* 757 damaged surfaces (holes, flipped triangles, duplicated or stray vertices, zero-area triangles,
  crossing parts) went through 23 operations without an exception and without invalid numbers.
* Boolean operations use Manifold and require closed surfaces; an open surface, or one with a part that
  is inside out, is refused with a message instead of being cut wrongly. **Repair** turns such a part the
  right way. A cavity that lies largely outside of its solid cannot be told from such a part: the message
  names both, and **Repair** would make a part of the cavity.
* An edited surface is compared with its original. The largest and the mean distance are stored with
  every version, and a version that is more than 1 mm away somewhere is marked.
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
| Smoothing | Taubin smoothing loses 2 to 6 % of the volume of vessels that are one voxel thick; Laplacian smoothing shrinks thin vessels visibly. The tool warns above 1 mm of movement or 5 % of the volume; a thin branch on a thick structure can still shrink without a warning. The volume of an open structure is measured with flat lids over its openings. A sheet has none, and where a tool closes openings whose lids would be more than a quarter of the surface, the volumes are not compared. |
| Remesh | Costs thin vessels 4 to 11 % of their volume. |
| Make watertight | Rounds edges and can lose walls thinner than one voxel of its grid. Openings are closed with interpolated surface; the tool names its distance from the old one from 0.05 mm on and warns above 1 mm. |
| Fill holes | Closes an opening with a patch that continues the slope of the surface around it. At the cut end of a vessel it is flat. On a sphere of 40 mm the patch is 0.04 mm off for an opening of 20°, 0.7 mm for 40° and 5.5 mm for 60°. |
| Repair | Finds self-intersections but does not remove them. A closed surface stays closed and keeps the space inside: where a repair would open it or change its volume, at most the parts that are inside out are turned. Of 1,232 random solids none was opened. A loose piece with a rim of its own is removed if it encloses nothing and has less than 1 % of the area of the closed surface beside it; the message gives the number and the area of such pieces. Parts that overlap and have edges in common are left as they are when nothing tells them apart. Where nothing is changed for one of these two reasons, the message names **Rebuild closed**. **Repair** turns parts that are inside out. A part that faces inwards is taken for a cavity, and left as it is, while at least two thirds of it lie in the solid around it; what lies in another cavity is left out of this count. |
| Simplify | May keep more triangles than asked when fewer would change the shape. |
| Extrude | Can cross itself in hollows. |
| Thicken | Becomes thinner in tight grooves without saying so. |
| Mask from a surface | Within 6 % of the volume for thin vessels at 1 mm voxels. The mask of a structure that was moved lies where the step shows it. |
| Merge | Does not join surfaces. Solids that share more than 1 mm³ are refused, because each would keep its surface inside the other. So are solids that would lack more than 1 mm³ of their volume, because a cavity of one reaches out to where the other one is. Unite is offered instead. A structure with a part that is inside out is refused as well. If the overlap cannot be calculated, the structures are merged with a warning to check the surface. |
| Volume | The space inside a closed surface, in the browser and on the server. If parts of it share edges, only the panel gives a volume; reports, exports and the comparison of plans give none. What several parts share counts once. What cavities share is taken off once, and what a cavity has outside of the solid is not taken off. How much that is, is an estimate on a grid: in a structure as large as a head, an overlap of a few cubic millimeters can be missed. Parts that are inside out subtract from the volume until **Repair** turns them; a surface that is inside out as a whole has the right volume. The panel says beside the volume when one of these is the case. Cuts, Boolean operations and the drill take such a surface for the space inside it as well, so what two parts share is removed and counted once. Where a cavity reaches out of the solid, tools count only what is inside. They keep the walls that it has outside of the solid, unless a tool reaches them or the result would measure wrong with them; then the result is the space inside. The area includes the walls that parts have inside of each other. If one of two compared surfaces has such walls, no change of the area is shown, and none of the volume below 0.1 %. Space that a single part fills twice, because it runs into itself, counts once as well, and the panel says about how much that is. The tools do not look for it, and count it twice in the volumes that they name. Where the inner wall of a single part lies outside of its outer wall, as smoothing can leave it in thin bone, the tools that open, drill, aspirate or resect count and take only what is inside. Where they cannot tell how much that is, they refuse with a message that names **Rebuild closed**. Boolean operations, **Cut** and a laminectomy count too little right there. |

Smoothing, remeshing, making watertight, repairing, simplifying and subdividing say how far the surface moved.
Where that is no more than 1 mm, they also name the change of the volume when it is more than 5 %. Filling
holes, extruding, thickening and merging say neither. The list of versions of a structure keeps the deviation
from the original, unless it could not be measured.

## Surgical simulation

Every surgical step is geometry: surfaces are cut, moved and removed. **Nothing is biomechanics.**
A flap is folded along its base by a rule of geometry, not by the mechanics of skin. The fold stretches its outer
side and changes its volume, so volume and surface are given as they were before folding. A wound that is held
open is spread by a rule of geometry, too: the tissue beside it is pushed together. A retracted brain is displaced,
not deformed by forces; brain shift after opening the dura is not modeled. The interface and the reports say so
wherever such a result appears.

What the figures mean:

| Figure | Definition |
|---|---|
| Extent of resection | Removed share of the segmented tumor volume in this simulation. It depends on the segmentation and predicts nothing. |
| Residual volume | Volume of what is left of the tumor surface after the removal. A part that was separated from it counts while it is visible, and tumors that one surface holds together count as one. Where nothing tells how much is left, for example because another structure was joined with the tumor, or because some of it is in no structure of the step although no operation has taken it out, neither a residual volume nor an extent of resection is given. |
| Bone removed | Volume of the intersection of the bone with the tool, kerf and burr holes included. Bone that two overlapping structures share counts once. In the comparison of plans, a bone flap that is taken away counts as well, one that is put back does not. |
| Opening area | Area of bone that the cut opens on the outer and on the inner surface, kerf and burr holes included, also for burr holes alone. Bone that was open before does not count. |
| Trajectory length, angles | Between entry and target, against the anatomical planes. |
| Margin to a structure | Smallest gap between the corridor (or the line) and the surface of the structure. It is measured at a right angle to the wall of the corridor, whose width changes evenly from the entry to the target. A negative margin says how far the structure reaches in behind that wall. The corridor has the shape that **Open corridor** removes: it starts in front of the entry, at 1.5 times its radius there but at least 6 mm. A corridor ends flat, as it is opened, and so does the tip of a screw; the tip of an electrode is round. Where an end cuts into a structure, the figure counts that end as rounded, so it can be too deep, never too small. A retraction cuts nothing of a structure that lies wholly in front of the corridor or beyond its target. An open surface is named beside the number, because the path may run inside it, and so is a structure or fiber tract whose place is in doubt, for example because its series is not aligned, was moved since or was not named at the import. The margin is then never shown as all right. A surface of which only the segmentation was changed since is not named: the margin can then be shown as all right, although the list of structures calls the surface out of date and the report names it. For a fiber tract it is the gap to the nearest analyzed fiber. |
| Distance to critical structures | Shortest distance between the surface of the tumor, of what is left of it or of the cavity, and that of the structure, as the step places them. 0 means that they touch or cross. If one lies inside the other, there is no distance, and the panel says "inside"; this is only decided for closed surfaces. An open one is named beside the number, which is then never shown as all right. The same holds where the place of one of the two is in doubt, unless both belong to one series and lie where it lies. A surface that is out of date is treated as for the margin. |
| Fibers of a tract | How many of the analyzed fibers pass through the corridor, the tumor or the cavity. Hidden tracts count as well. Of a tract with more than 20,000 fibers, 20,000 spread evenly over the file are analyzed, and the panel says so. |
| Area inside an outline on the model | Area of the surface that the outline encloses, with the walls of furrows and pits. An outline around the widest place gives the area of the smaller part. Where the surface does not close inside the outline, or where the outline runs around the structure like a ring or across the rim of a cavity, the program gives the area straight across the outline and says so. **On a brain that has a cavity in the images which is open to the outside, such as an earlier resection, an outline across the rim of the opening can count walls of the cavity that lie beyond it, and give too large an area**: keep outlines away from that rim. Where a deep furrow runs slanted below the outline, how much of its walls belongs to it has no single answer. Of 382 round outlines on the brain of the synthetic sample case, 92 % agreed within 5 % with a second, independent way of counting, and 98 % within 15 %. In the other 2 %, the two differed by up to a factor of three. |
| Pedicle screw breach | Largest distance from the shaft of the screw back to the bone, along the whole shaft and not only in the pedicle, graded A to E after Gertzbein and Robbins. |
| Spinal canal | Diameters and area of the canal on the segmented surfaces, square to the canal. |

Tests compare these figures with shapes for which they can be calculated by hand.

### Known limits of the simulation

* All figures inherit the errors of the segmentation and of the registration. A margin of 2 mm to an
  artery means 2 mm between two surfaces that somebody has to have checked.
* Structures that were not segmented do not exist for the analysis. "Crosses nothing" means: nothing
  that is in the model.
* Layers are not cut automatically. A trajectory that starts outside the head passes the scalp, the
  bone and the dura, and the analysis lists them.
* Unless it is set to the selected structure, the drill removes bone only. The tumor tools remove tumor, and
  with it the brain and edema in the same place, if these are shown and not locked. Other tissue behind a tool
  is not touched and not warned about.
* In the 3D view, the drill removes only the first wall of bone on the line of sight. Parts of the bone that
  overlap, or that follow each other within 8 mm, count as one wall, so that diploe and air cells do not end it. The
  depth limit counts from the surface of this wall. On computed plates, shells, uneven skulls and edges of openings,
  no place of a pit was deeper than the limit by more than 0.02 mm. Where an older pit was drilled again at another
  slant, single places were up to 0.6 mm deeper. The aspirator also stops in front of a gap of more than 8 mm
  that was there when it was pressed, but only until it is pressed again. None of this applies on slices.
* Muscle and scalp flaps are single layers. Fascial planes are not modeled: the superficial layer of the
  interfascial technique has a constant thickness that the user sets, and is not a plane found in the images.
* Where a surface curves much more across an incision than along it, as on the neck, the skin beside a wound that
  is held open can stand off or sink in by a few millimeters. This is an estimate and was not measured.
* Where the line of an incision runs at an angle to the way its edges are drawn apart, as in the middle of an S,
  the wound is narrower than the distance that was set. If more than a tenth of it is missing, the step and the
  report give the width at the narrowest.
* Implants are simple shapes with the given dimensions, not the products of a manufacturer.

## Platform

The platform tests cover sign-up, sign-in, second factor, sessions, roles, sharing, isolation between
accounts and institutions, encryption of stored files, destruction of case keys, the audit chain, jobs,
uploads, exports, reports and retention. Among them:

* Every route with an identifier is called by a stranger and must answer as if the resource did not
  exist; the application refuses to start if a route has no access rule.
* Archives are unpacked without using the names inside them as paths; links, overlapping entries,
  archives nested more than once and implausible compression ratios are refused.
* The suite runs on SQLite and on PostgreSQL 16, with jobs in threads and with Celery and Redis.

The installation of a server was tried on trial servers with the systems that
[DEPLOYMENT.md](DEPLOYMENT.md#what-was-tested) names, never on a public one. The same place lists what was not tried,
such as a real mail provider. No independent party has reviewed the security. [SECURITY.md](SECURITY.md) lists what an
operator has to do.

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
case at the same time were not tried in a browser. Random sessions of two people who edit, save and lose their
connection were played against a real server (about 100 sessions) and against a stand-in for it (about 5,500): what
was stored, shown and listed agreed in the end. In other random sessions, one person moved series, built surfaces
again, cut pieces from them, and copied or deleted plans, in any order. They found several defects. Once these were
corrected, what the program said about the places of surfaces was right after every action of about 88,000 sessions.
Four hundred of them are part of the automated tests.

An automatic check for accessibility (axe-core 4.14, in the dark and in the light theme) of 19 pages of the
application and of the workstation found one heading that skipped a level, which was corrected. While a menu is open,
it also reports the page behind it, which is hidden from screen readers for that time. Such a check finds missing
labels, weak contrast and a wrong structure of a page. It does not show that somebody can plan an operation with the
keyboard or with a screen reader: points in the views are placed with a pointer.

## Reviews

Beside the tests, the program was reviewed in rounds by AI reviewers that had not written the part they
looked at. They were not engineers or physicians, and nobody outside this project took part. Each reviewer
took one area, tried things out where possible, and reported defects with the way to reproduce them. In the first
two rounds another one then tried to refute every report.

| Round | What | Defects |
|---|---|---|
| 1 | The cranial workflow, area by area | 98 (of 101 reported) |
| 2 | What the first round had not covered, mostly by experiment | 55 (of 55 reported) |
| 3 | An independent check of the corrections from rounds 1 and 2 | 93 new ones |
| 4 | The same for the corrections from round 3, in two passes | 68 and 106 new ones |
| 5 | The same for the corrections from round 4 | 81 new ones |
| 6 | The same for the corrections from round 5 | 74 new ones |
| 7 | The same for the corrections from round 6 | 99 new ones |
| 8 | The finished program in a browser, along the user guide; another reviewer repeated each report | 40 (of 40 reported) |
| 9 | The same as in rounds 3 to 7 for the corrections from rounds 7 and 8, in three passes | 69 new ones |
| 10 | The same for the last corrections from round 9; another reviewer tried to refute each report | 16 (of 17 reported) |
| 11 | The same for the corrections from round 10 | 14 (of 15 reported) |

The installation of a server had reviews of its own: one for security (10 defects) and one by a reader who followed
the instructions as a beginner would (31 defects).

Each round found defects that the one before had overlooked or brought in, so there are certainly more.
Those with serious consequences were corrected, except for two that concern only plans which development versions of
NeurOptra had stored. Most of the minor ones were corrected as well. The rest is among the limits in these documents.
The kinds of defects say something about where to look first in a review of your own: figures that were a little
better than the truth, results stored under the wrong step or the wrong plan, files that were read in a wrong place
or with a wrong label, work lost when two people or two windows met, and rules that only the page enforced, not the
server.

What this does not replace is in the last section of this document.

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
