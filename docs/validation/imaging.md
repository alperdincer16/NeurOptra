# Validation: import, registration and surfaces

This document covers the parts of NeurOptra that decide where things are: reading files, aligning
scans, turning masks into surfaces, and writing results out again. It says what was measured, on which
data, and where these parts fail. Automatic segmentation has a document of its own, `segmentation.md`.

**This is engineering evidence, not a clinical validation.** Public scans of ten persons and generated
test data show that the calculations are right in these cases. They do not show how often something goes
wrong in a hospital, and nobody compared a result with a measurement on a patient. NeurOptra must not be
the only basis of a surgical decision.

## In short

| What | Result |
|---|---|
| Position and value of imported voxels | Identical to an independent reader in 3,472 of 3,472 slices (positions within 0.007 mm) |
| Masks from DICOM segmentations | Volume and center identical to the raw frames; within 0.3 % and 0.1 mm where the mask had to be put onto the grid of the image. Drawn on the tilted slices of a CT: centers within 0.35 mm on generated scans |
| Rigid registration, known movement | 0.0 to 0.3 mm mean error on computed scans |
| Rigid registration, MR series of one head | Found in 100 of 100 pairs. Detours over a third series end 0.3 to 0.6 mm away (median of each person), 1.4 mm at most; with slices 12 mm apart up to 3.0 mm |
| Rigid registration, MR and CT of one head | Found in 11 of 11 pairs of two persons (detours: median 1.2 mm, at most 2.7 mm). **Failed in 9 of 9 pairs of a third one, whose CT ends 7 cm below the top of the head**, and reported as failed |
| Scans that do not belong together | Left and right swapped: 114 of 114 pairs reported as failed. No common region: 12 of 12. Different persons: none of 124 pairs called good, but some got "review" |
| Surfaces | Closed and solid in all cases; volume within 0.02 % of the voxels; at most 0.6 voxel away from them |

What a person has to check, because the software cannot:

* **Every registration**, also a "good" one, on slices with the overlay. The verdict filters out gross
  errors. It is not a measurement of the error.
* **The side.** NeurOptra takes left and right from the file. A file that names the wrong side is imported
  without a warning. Registration notices it only if there is a second scan with the right sides.
* **The sequence label**, above all whether a T1 series was made with contrast agent.
* **The identity**: text burned into the pixels and faces in thin-slice scans are not removed.

## Data

None of these scans is part of the repository. `backend/scripts/fetch_public_data.py` loads them from
the NCI Imaging Data Commons and shows the license first.

| Name | Content | Source | License |
|---|---|---|---|
| `head-ct` | Head CT without contrast agent: 5 mm axial with two kernels, coronal reformat, scout | CPTAC-AML, patient C3L-05387 [1] | CC BY 4.0 |
| `glioblastoma-mr` | T1, T1 with contrast agent, T2 and FLAIR, slices 5.2 mm apart | UPENN-GBM, patient UPENN-GBM-00522 [2] | CC BY 4.0 |
| `brain-mr-segmented` | T1 with contrast agent (1 mm), T2, FLAIR (4 mm), four DICOM segmentations | ReMIND, patient ReMIND-017 [3] | CC BY 4.0 |
| `spine-ct` | CT with 3 mm slices and a DICOM segmentation of T3 to L5 | Spine-Mets-CT-SEG, patient 13800 [4] | CC BY 4.0 |
| `ct-and-head-mr` | Whole-body CT (4 mm) that ends 5 cm below the top of the head, and head MR six days apart: T1 axial and sagittal, T1 with contrast agent, T2, 5 mm apart. The sagittal T1 also holds ten slices 12 mm apart, which become a series of their own | ACRIN-NSCLC-FDG-PET, patient ACRIN-NSCLC-FDG-PET-099 [5] | CC BY 3.0 |
| `ct-and-head-mr-2` | Whole-body CT (2.5 mm) and head MR two weeks apart: T1, T1 with contrast agent, T2, FLAIR, 6 to 6.6 mm apart | The same collection, patient ACRIN-NSCLC-FDG-PET-054 [5] | CC BY 3.0 |
| `ct-and-head-mr-3` | Whole-body CT (4 mm) that ends 7 cm below the top of the head, and two head MR eleven weeks earlier: T1, T1 with contrast agent, T2, FLAIR, PD, 2.5 to 5 mm apart | The same collection, patient ACRIN-NSCLC-FDG-PET-161 [5] | CC BY 3.0 |
| `body-ct-and-head-mr` | CT (3.3 mm) that ends at the jaw, and head MR three days apart: T1, T1 with contrast agent in three planes, T2, FLAIR, 6.5 mm apart | The same collection, patient ACRIN-NSCLC-FDG-PET-134 [5] | CC BY 3.0 |
| `body-ct-and-head-mr-2` | The same kinds of scans of another person, five days apart | The same collection, patient ACRIN-NSCLC-FDG-PET-164 [5] | CC BY 3.0 |
| `spine-ct-and-mr` | Lumbar CT (2.5 mm, two kernels) and MR eight weeks apart: T1, T1 with contrast agent, T2, STIR, 4.4 to 5 mm apart | CMB-MML, patient MSB-04031 [8] | CC BY 4.0 |

Besides these: files that the tests write themselves, with known content at every position; the ICBM 152
average head [6, 7], on which the cranial demonstration case is built; and one clinical 3 T examination
supplied for testing, not included.

To repeat the measurements:

```bash
cd backend
python scripts/fetch_public_data.py                        # lists the studies and their licenses
python scripts/fetch_public_data.py head-ct --out DATA     # once for each study
python scripts/validate_imaging.py DATA                    # import, registration, surfaces
python scripts/validate_imaging.py DATA --only pairs --studies ct-and-head-mr ct-and-head-mr-2
                                                           # every series of these with every other one
python scripts/validate_imaging.py DATA --only strangers --most 15 --studies \
    ct-and-head-mr-2 ct-and-head-mr-3 body-ct-and-head-mr body-ct-and-head-mr-2
                                                           # random pairs of different persons
python -m pytest tests/imaging                             # the quick tests
python -m pytest tests/imaging -m slow                     # the thorough ones
```

All times below come from a computer with four cores that other programs used as well. Registration
uses one core.

## Import

### Real scans

Every slice was also read with SimpleITK, file by file. At 400 random pixels per slice, the position in
the patient and the gray value were compared with the imported series.

| Study | Files | Time | Series | Masks | Rejected | Slices compared | Largest offset | Largest difference in value |
|---|---|---|---|---|---|---|---|---|
| `head-ct` | 167 | 1.6 s | 3 | 0 | 1 (the scout) | 166 of 166 | 0.0000 mm | 0 |
| `glioblastoma-mr` | 120 | 0.5 s | 4 | 0 | 0 | 120 of 120 | 0.0000 mm | 0 |
| `brain-mr-segmented` | 256 | 3.6 s | 3 | 4 | 0 | 252 of 252 | 0.0010 mm | 0 |
| `spine-ct` | 222 | 4.1 s | 1 | 15 | 0 | 221 of 221 | 0.0000 mm | 0 |
| `ct-and-head-mr` | 372 | 3.2 s | 6 | 0 | 0 | 372 of 372 | 0.0000 mm | 0 |
| `ct-and-head-mr-2` | 542 | 4.5 s | 7 | 0 | 0 | 542 of 542 | 0.0000 mm | 0 |
| `ct-and-head-mr-3` | 636 | 6.7 s | 10 | 0 | 0 | 636 of 636 | 0.0003 mm | 0 |
| `body-ct-and-head-mr` | 381 | 3.3 s | 7 | 0 | 0 | 381 of 381 | 0.0014 mm | 0 |
| `body-ct-and-head-mr-2` | 398 | 3.5 s | 7 | 0 | 0 | 398 of 398 | 0.0067 mm | 0 |
| `spine-ct-and-mr` | 384 | 7.7 s | 8 | 0 | 0 | 384 of 384 | 0.0009 mm | 0 |

The small offsets come from rounded numbers in the headers. All 56 series got the right sequence label
(CT, T1, T1C, T2, FLAIR or PD; a STIR counts as T2), and the two echoes of one series were separated. One
FLAIR series lacks every fourth slice in the archive. NeurOptra interpolates the missing 17 of 71 slices
and says so.

The 19 masks were compared with the raw frames of the DICOM segmentation files. For 17 of them volume and
center of mass are identical (0.000 %, less than 0.001 mm). Two masks (brain and ventricles) are stored on
another grid than the image and had to be put onto it. This changed their volume by +0.27 % and +0.29 %
and moved their centers by 0.01 and 0.09 mm. The masks say so in the interface.

Segmentations that were drawn on the tilted slices of a CT were tried with generated scans: two balls with a
radius of 9 mm, pixels of 2 × 2.5 mm, slices 3 mm apart, tilted by 8, 15 and −12 degrees, with empty slices
stored or left out, uploaded together with the images or later. Such a mask is put onto the upright grid of the
images at the nearest voxel. Its centers were 0.02 to 0.29 mm off (Dice 0.943 to 0.971, volume 0.977 to 1.028 of
the true ball, and unchanged by the transfer). At 30 degrees they were at most 0.35 mm off.

Many segmentation files do not say how far their slices are apart. Evenly spaced outlines up to 10.5 mm apart are
taken for neighbors, so a mask from a scan with gaps between its slices stays whole (generated scans with 3 mm
slices every 6 mm and 1 mm slices every 5 mm: voxel for voxel on their own series). On the series that the file
names, every outline is copied as it is. Slices between two outlines stay empty, and the import says how many
there are.

### Generated files with known content

The tests write DICOM files in which the value of each voxel follows from its position in the patient. A
swapped axis, a mirrored image or a shift by one voxel makes them fail.

| Situation | What NeurOptra does |
|---|---|
| Axial, sagittal, coronal and oblique slices; patient supine, prone, feet first | Every voxel ends up at its position. Voxels are reordered, never interpolated |
| Slices numbered in a wrong order | Sorted by position; the numbers are ignored |
| Missing slices, damaged files | The gap stays empty at its place, with an error message that counts the slices |
| A series without its first or last images | A warning with the number of images that the header speaks of, unless other series of the upload explain the difference |
| A series without its middle, if the gap is too wide to be left empty | Imported in numbered parts, each with a warning that counts the missing images |
| Fewer than four slices apart from the rest | Left out, with a note at the volume that stays |
| Several images of one slice in each file | Frames of that slice if the files lie at four or more positions about one slice apart, otherwise refused |
| The same image twice | Imported once; if one copy is damaged, the other one is used |
| Images with one identifier in different series, at different positions or with different numbers | All are imported |
| Slices of several acquisitions between each other | One volume, with a note |
| Many slices missing (more than a fifth), or uneven distances between slices | Resampled to even distances, with a warning |
| Thin slices through the base of the skull and thicker ones above, up to 10 mm | One volume over the whole length, resampled to the thin distance, with a warning. A slice that is missing besides is named, and its place stays empty |
| A diffusion or dynamic series that lacks an image | The volume it belongs to is left out, with a warning. If the header does not tell the volumes apart, one volume is kept and the warning says so |
| A part of a series with several volumes | Only whole volumes are kept. If the numbers and times of the images do not tell for certain which of them belong together, a warning says that the volume can hold images of two points in time. Of 4,000 random series with lost, repeated or renumbered images, 22 held such a volume without this warning |
| An image of a diffusion or dynamic series that is there twice | The second copy is left out, with a warning |
| A table position of a CT that was scanned twice | One volume; the second images are left out, with a warning |
| A CT that comes back to a region, or scans it again with contrast agent, in one series | A series of its own for each scan |
| Tilted gantry (−20°, 8°, 15°) | Resampled to an upright grid, with a warning. A DICOM segmentation that was drawn on the tilted slices moves with them, at the nearest voxel |
| A segmentation whose examination is not in the case | Kept on its own grid, with a warning; it is not laid onto a scan of another examination |
| A segmentation whose series is missing, and nothing in the files tells whether it was drawn on another one | Placed by its coordinates, with a warning |
| A mask whose grid fits DICOM series of several examinations, or several images without an orientation or a position | Refused until the series is chosen |
| A mask whose grid fits several images that name no examination | Put onto one of them, with a note |
| A mask without a position | Only laid onto an image with exactly its grid |
| An empty mask in a file with several | Left out, with a note that names it |
| A label map with numbers from the table of FreeSurfer | Named by it only if every number exists in it |
| Outlines on some slices only | The slices between them stay empty, with a warning that counts them |
| A mask that reaches beyond the chosen series | Cut at the border, with a warning that gives the share of its volume |
| NRRD files with colors, vectors or tensors | Refused with the reason |
| An NRRD file without a position | Placed at 0, 0, 0, with a warning |
| An NRRD file with lengths in cm, m, micrometers or inches | Converted to mm; another unit is refused |
| An NRRD file without a voxel size | Refused |
| A NIfTI file that leaves open where its voxels begin | Read if its length tells it, otherwise refused |
| Tables of b-values or directions with another number of values than volumes | Not used, with a warning |
| Several blocks, orientations, echoes, b-values, points in time, magnitude and phase, or acquisitions and kernels of a CT in one series | Separate series, or frames in order. The names tell echoes, magnitude and phase, acquisitions and kernels apart, but not blocks and orientations |
| Multi-frame ("enhanced") files | Same result as single frames |
| Rescaling per slice, unsigned values | Same physical values, 16-bit whole numbers where nothing is lost |
| A number for filled-up pixels that tissue can have as well | Only followed from the edge of the image inward |
| MR images in which low values are meant to be bright (MONOCHROME1) | The scale is turned around, so that bright tissue has high values |
| Compression without loss (RLE, JPEG, JPEG-LS, JPEG 2000) and other transfer syntaxes | Identical voxels |
| A compressed image that ends early | Left out like a damaged file |
| A file that holds more images than it announces, or is too short for them | Refused, before memory is used for them |
| An orientation that contradicts itself | Left out with that reason |
| A surface file (binary STL) that was cut | Refused as incomplete |
| Scouts, screenshots, dose reports, mosaics, fewer than four slices, other objects | Rejected, each with the reason |
| Entries of ZIP files with paths out of the folder, links or passwords | Refused with the reason, the rest of the archive is imported |
| ZIP files with extreme compression | Refused, nothing is left behind |

NIfTI files were tested in every storage order, with conflicting and with missing orientation. NRRD files
were tested in both coordinate conventions and with separate data files.

**Files that belong together.** Some formats spread one image over several files: `.hdr` and `.img`, an NRRD
header and its data, tables of b-values, models with separate geometry. NeurOptra joins files only if they lie
in the same folder of the same upload, or if the header names the other file with its folder, and if no other
file could be meant. Otherwise it leaves the file out and says why, so that no header gets the voxels of
another scan. 138 tests cover this, among them equal file names in different folders, as single files, folders
and ZIP archives.

### Calculated series

Scanners and workstations add images that nobody acquired. NeurOptra looks for them in the DICOM header
and names them:

* **Reformats** get "(reformat)". If the source is certain (named in the header, or the only series with
  the same acquisition), its sequence and contrast agent hold for the reformat too. Otherwise a T1
  whose header says nothing about contrast agent gets a warning that this is unknown.
* **Projections** (MIP, MinIP) get a warning that each slice is a slab.
* **Maps** (ADC, exponential ADC, fractional anisotropy, perfusion, relaxation) are named. Only the plain
  ADC gets the label ADC, because the exponential one has the opposite brightness.
* **Mean diffusion images** say so and give the b-value.

In calculated images, a stored zero means "no value" and stays zero, even if the header defines an offset.
The rules were developed with synthetic files and with the clinical examination mentioned above. Other
manufacturers may mark calculated images differently.

### Removing the identity

De-identification follows the basic profile of DICOM PS3.15. The test fills more than 1,500 attributes of
the DICOM dictionary with a name, dates, times and identifiers, and also nested sequences, private
attributes, the file header and the file name. After the import, none of this is found in the bytes of the
stored files, the pixels are identical, and the files can be imported again.

**What stays:** text drawn into the pixels (NeurOptra warns only if the header mentions it) and the face in
thin-slice head scans (a note says so). Descriptions keep only technical words from a list, so an unusual
sequence name may get lost. “No”, “not” and “without” are kept with the word they belong to, and so is a short side
(L, R, lt, rt, lh, rh) if the words on both sides of it are known. This was tried with names made by chance: of 4,000
with a surname and an initial, none kept the initial, and of 4,000 with one side, none got the other one. Of 4,000
with both sides, 482 kept only one of them. In these, one side is a word and the other one a letter that can also be
an initial or a treatment: “right foot LT Miller” becomes “right foot”.

### Known limits of the import

* Whether contrast agent was given is often missing in the header. NeurOptra then relies on words such as
  "post" or "Gd" in the description, but not where a treatment follows, as in "post resection". Without them,
  an enhanced T1 is labeled T1. "T1 C-" means that none was given; "T1-C" says nothing, because the sign can be
  a hyphen.
* NIfTI and NRRD files rarely say which sequence they hold. Without a JSON file next to them, the file name
  is the only hint, and the label says so.
* An image without orientation is imported with an error message. Its left and right are unknown. A mask
  without orientation is refused, unless it is clear which image of the same kind it belongs to voxel by voxel:
  the series that the user named, or the only image without orientation in the same upload. A mask that has an
  orientation is not laid onto such an image by its coordinates, because those of the image are made up. It is
  placed only if it was written on exactly the grid of this image, as NeurOptra exports it. Otherwise it is kept
  on a grid of its own with a warning, or refused if the user named the series.
* A CT is labeled CT angiography by the name of the series (CTA, angio). The name of the protocol counts only if
  the series has no name of its own or the header names a contrast agent. The label is marked as a guess if the
  header names no contrast agent, or if the series has a name of its own and only the protocol speaks for it.
* Resampled series (tilted gantry, uneven distances) contain interpolated values.
* A slice that is missing exactly where the thickness of the slices changes can be bridged by interpolation without
  being named, or be counted one too many or too few. If the header has neither usable image numbers nor a slice
  thickness that fits, nobody can tell lost slices from a part that was scanned with wider distances. The volume
  then keeps all its slices, and the warning says that this is open.
* A wrong voxel size or position in the header cannot be noticed.

## Registration

### How the verdict comes about

Two scans of one person are aligned by maximizing their mutual information. This always finds *some* best
position, even for a head and a spine. The verdict therefore rests on further evidence:

| Check | Good | Review | Failed | Why |
|---|---|---|---|---|
| Same region: tissue of the smaller scan found in the other one | ≥ 60 % | ≥ 20 % | less | Little common tissue gives little certainty |
| Outlines: agreement of the body outlines (Dice) | ≥ 0.8 | ≥ 0.6 | less | |
| Distinct optimum: loss of similarity after a shift by 5 mm or a turn by 5° | ≥ 15 % | ≥ 10 % | less | A chance position is about as good as its neighbors |
| Left and right: how the mirror image fits in comparison | ≤ 97 % | ≤ 103 % | better | See below |
| Both directions: distance between two independent registrations | ≤ 1.5 mm | ≤ 4 mm | more | The second one swaps the roles and starts elsewhere |
| Slice distance | ≤ 8 mm | more | | Nothing was measured between the slices |
| Rotation | ≤ 35° | ≤ 60° | more | |
| Change of size (affine) | ≤ 7 % | ≤ 15 % | more | A head keeps its size |
| Smallest local volume (deformable) | ≥ 0.4 | ≥ 0.1 | less | Tissue must not fold or vanish |

* If the optimum is not distinct, "Left and right" and "Both directions" must both be good. Otherwise the
  result counts as failed, even if each value alone would allow a review.
* If the two registrations end more than 4 mm apart, both are repeated with many more starting positions
  before the verdict is given.
* Two series of one examination that would move by more than 10 mm against each other get "review" at best,
  and so does a deformation that does not raise the similarity.
* A failed registration cannot be accepted.

**Left and right.** A head is almost symmetric. If one of the files names the wrong side, both scans still
fit well, and none of the other checks notices it. NeurOptra therefore also registers the mirror image. The
true sides fit better, because vessels, folds, ventricles and lesions differ from side to side.

The limits were set with the scans of five persons (`head-ct`, `glioblastoma-mr`, `brain-mr-segmented`,
`spine-ct`, `ct-and-head-mr`) and then checked with the heads of the four others. One rule was tightened
after that: 3 of the first 13 random pairs of different persons had got "review". Two of them had no distinct
optimum, and the first rule above now rejects such results. These pairs therefore do not test it
independently.

### Known movements

Computed scans of a head, moved by a known amount. The error is the distance between found and true
position over the whole head.

| Moving and fixed scan | Movement | Mean error | Largest error | Verdict |
|---|---|---|---|---|
| CT to T1 | 25° and 31 mm | 0.32 mm | 0.59 mm | good |
| T1 to CT | 25° and 52 mm | 0.05 mm | 0.09 mm | good |
| T2 to T1 | 9° and 8 mm | 0.09 mm | 0.17 mm | good |
| T2 to T1, eleven slices of 6 mm | 12° and 11 mm | 0.29 mm | 0.44 mm | good |
| T2 to T1, affine | 7° and 9 mm, size changed by up to 4 % | 0.08 mm | 0.17 mm | good |
| Cranial case: T1 with contrast agent, FLAIR | none | 0.02 and 0.06 mm | 0.08 mm | good |
| Cranial case: T2 of the second examination | 5° and 7 mm | 0.21 mm | 0.25 mm | good |
| Cranial case: CT | none | 0.25 mm | 0.32 mm | good |
| No common tissue, or 6 mm in common | | | | failed |
| The same head, but 25 % larger (affine) | | 0.26 mm | 0.45 mm | failed (size) |
| Head of another person | | | | failed |
| Left and right swapped: CT and T2 of a head | | | | failed |

Computed scans fit each other better than real ones. The errors of real scans are larger.

### Real scans of one head

The true position is not known here. What can be measured is whether independent registrations agree. Every
series of a person was registered to every other one, each time also in the opposite direction with other
starting positions.

| Scans of one head | Pairs | Good | Review | Failed | Distance between the two directions |
|---|---|---|---|---|---|
| MR to MR, slices up to 6.6 mm apart | 96 | 96 | 0 | 0 | 0.02 to 0.97 mm |
| MR to MR, one of them with slices 12 mm apart | 4 | 0 | 4 | 0 | 0.32 to 1.19 mm |
| MR to CT that shows the whole head (`ct-and-head-mr-2`) | 6 | 5 | 1 | 0 | 0.32 to 1.57 mm |
| MR to CT without the top 5 cm of the head (`ct-and-head-mr`) | 5 | 3 | 2 | 0 | 0.29 to 2.70 mm |
| MR to CT without the top 7 cm of the head (`ct-and-head-mr-3`) | 9 | 0 | 0 | 9 | 9.9 mm or more |
| CT to CT: two kernels and a coronal reformat | 3 | 3 | 0 | 0 | 0.03 to 0.49 mm |

**Closed loops.** Three series of one person make a loop: C to B and then B to A must end where C to A ends.
The difference contains the errors of all three registrations. Registrations that failed are left out.

| Study | Scans | Loops | Median | Largest | Largest anywhere in the head |
|---|---|---|---|---|---|
| `head-ct` | CT | 1 | 0.06 mm | 0.06 mm | 0.18 mm |
| `glioblastoma-mr` | MR | 4 | 0.30 mm | 0.43 mm | 0.52 mm |
| `brain-mr-segmented` | MR | 1 | 0.39 mm | 0.39 mm | 0.51 mm |
| `ct-and-head-mr` | MR | 4 | 0.53 mm | 1.13 mm | 1.78 mm |
| | MR, with the series of 12 mm | 6 | 1.51 mm | 3.02 mm | 4.86 mm |
| | CT and MR | 10 | 1.16 mm | 2.66 mm | 5.40 mm |
| `ct-and-head-mr-2` | MR | 20 | 0.37 mm | 0.74 mm | 1.43 mm |
| | CT and MR | 15 | 1.24 mm | 1.98 mm | 4.29 mm |
| `ct-and-head-mr-3` | MR | 84 | 0.61 mm | 1.36 mm | 2.82 mm |
| `body-ct-and-head-mr` | MR | 20 | 0.35 mm | 0.64 mm | 1.03 mm |
| `body-ct-and-head-mr-2` | MR | 20 | 0.47 mm | 1.18 mm | 1.49 mm |

Median and largest refer to the mean error over the head. For MR and CT this suggests errors of about 1 mm
in a single registration, and of 2 mm or more in bad cases.

**Displaced scans.** One scan was displaced five times by up to 25° and 40 mm. The result differed from the
undisturbed one by at most 0.02 and 0.03 mm (two MR pairs) and 0.17 mm (MR to CT).

**Repetition and time.** The same images give the same result every time, bit for bit. A rigid registration
took 8 to 12 s between MR series and 22 to 28 s with a whole-body CT. Pairs that do not fit take about
twice as long, because both searches are repeated.

### Scans that do not belong together

| Scans | Pairs | Good | Review | Failed |
|---|---|---|---|---|
| One head, left and right swapped in one of the two scans | 114 | 0 | 0 | 114 |
| One person, but no common region: head MR and a CT that ends at the jaw | 12 | 0 | 0 | 12 |
| Different persons: heads, and heads against a spine; version 1.2 of the registration | 109 | 0 | 9 | 100 |
| Different persons: heads of four persons, pairs drawn at random | 15 | 0 | 1 | 14 |

The first row contains all pairs of the table above that can be registered with the right sides. Before
NeurOptra compared left and right, it called nine of ten pairs with swapped sides "good".

The current version is 1.4. It differs from the version that ran on the random pairs only in the rule for
an indistinct optimum, which was then applied to the recorded values. The nine pairs of different persons
that version 1.2 left at "review" have no distinct optimum and would now fail. In the 114 right pairs of the
table above, a shift by 5 mm or a turn by 5° lowers the similarity by at least 17 %.

### Affine and deformable registration

| Scans | Mode | Verdict | Between the two directions | 95 % of the head moved by less than | Local volume changed by factors of | Time |
|---|---|---|---|---|---|---|
| `glioblastoma-mr`: T1 with contrast agent to T1 | affine | good | 0.10 mm | | | 12 s |
| | deformable | good | 0.45 mm | 1.5 mm | 0.89 to 1.15 | 42 s |
| `brain-mr-segmented`: T2 to T1 with contrast agent | affine | good | 0.39 mm | | | 14 s |
| | deformable | good | 0.72 mm | 2.4 mm | 0.89 to 1.15 | 35 s |
| `ct-and-head-mr`: T1 to CT | affine | good | 1.14 mm | | | 35 s |
| | deformable | good | 1.36 mm | 5.3 mm | 0.75 to 1.26 | 69 s |

The movement in this table comes on top of the affine registration. These scans show the same head within
days, so most of it is not anatomy but distortion of the images and error. **The deformable mode can be
less exact than the rigid one.** It is meant for cases in which the head really changed, and its result
needs a careful look.

### Known limits of the registration

* **"Good" is not a measurement of the error.** Compare structures near the target on both scans: ventricles,
  vessels, bone edges.
* **MR cannot be registered to a CT that shows too little of the head.** Where the top 7 cm were missing, all
  nine attempts failed. NeurOptra reports this. If one series fails, try another one of the same
  examination: the others move along with it.
* Rigid and affine registration cannot follow what changes in the head: a growing lesion, an operation, or
  brain that shifts after the skull is opened.
* A deformed scan is bent to fit. Its distances and volumes are no longer those of the patient, and the
  series says so. If the checks fail, no deformed scan is kept.
* An affine registration can change the size of a scan: by up to 7 % along each axis within "good", which is
  up to 22 % of a volume. The volumes of segmentations drawn on it are measured in the coordinates of the
  case, like those of the surfaces, and each of them says by how much it differs from the scan.
* Slices of 5 mm or more, scans that show only a part of the head, and motion during the scan make the
  result less certain.
* **NeurOptra cannot tell whether two files belong to one person.** Most wrong pairs fail because they fit
  badly, but this is not a check of the identity. In the random sample, 1 of 15 such pairs got "review"
  and could have been accepted.
* **The spine is not validated.** Work on it is on hold. Before that, one lumbar CT was registered to the MR of
  the same person (`spine-ct-and-mr`): T2 sagittal was "good", T1 axial and T1 sagittal "review", STIR and
  T1 with fat suppression failed. The axial and the sagittal results lie about 3 mm apart. Vertebrae move
  against each other between two examinations, but a rigid registration treats the region as one piece.

## Surfaces

### What every surface is checked for

Before a surface is stored, NeurOptra checks that it is closed, that its triangles face outward, and that
its volume is that of the voxels. It then measures the largest distance between the surface and the voxels
in both directions. The limit is 0.6 of the largest voxel edge: a smooth surface cannot stay closer than
half a voxel to a staircase. Where the limit is exceeded, the surface is corrected or built again with less
smoothing. The mean and the largest deviation are stored with the model and shown with it.

### Balls of known size

A ball was drawn into voxels, turned into a surface, and compared with the true ball. Straight and oblique
grids gave the same numbers.

| Voxels (mm) | Radius (mm) | Error of the radius, mean / largest | Shift of the center | Volume against the true ball |
|---|---|---|---|---|
| 1 x 1 x 1 | 3 | 0.14 / 0.37 mm | 0.05 mm | +3.5 % |
| | 6 | 0.12 / 0.38 mm | 0.02 mm | +0.1 % |
| | 25 | 0.08 / 0.49 mm | 0.01 mm | 0.0 % |
| 0.5 x 0.5 x 3 | 3 | 0.45 / 0.92 mm | 0.11 mm | +10.1 % |
| | 6 | 0.35 / 1.09 mm | 0.03 mm | +2.7 % |
| | 25 | 0.16 / 1.43 mm | 0.03 mm | +0.1 % |
| 0.94 x 0.94 x 5 | 6 | 0.69 / 2.53 mm | 0.58 mm | −1.4 % |
| | 25 | 0.35 / 2.18 mm | 0.02 mm | +0.4 % |

The surface has the volume of its voxels within 0.01 % in all cases. The errors come from the voxels:
**with 5 mm slices, the edge of a lesion can be 2.5 mm off**, however smooth the model looks.

### Segmentations of real scans and the demonstration cases

| Masks | Voxels (mm) | Triangles | Deviation, mean / largest | Volume error | Time |
|---|---|---|---|---|---|
| Cerebrum, 871 ml | 1 x 1 x 1 | 249,606 | 0.21 / 0.60 mm | 0.011 % | 21 s |
| Ventricles, 21 ml | 1 x 1 x 1 | 29,154 | 0.13 / 0.56 mm | 0.001 % | 2.1 s |
| Tumor 0.4 ml, resection cavity 2.2 ml | 1 x 1 x 1 | 426 and 1,724 | 0.14 / 0.50 mm | 0.002 % | 0.1 s |
| 15 vertebrae, 28 to 85 ml | 0.93 x 0.93 x 3 | 9,674 to 20,056 | 0.35 / 1.80 mm | 0.001 % | 0.5 to 1.2 s |
| 13 models of the cranial case | 1 x 1 x 1 | 2,366 to 132,478 | 0.19 / 0.60 mm | 0.01 % | up to 9 s |
| 12 models of the spinal case | 0.7 x 0.7 x 1 | 940 to 74,176 | 0.13 / 0.59 mm | 0.002 % | up to 6 s |

Deviation and volume error are the largest of each row. All 44 surfaces are solid and do not pass through
themselves. Turned back into voxels, the real masks reach a Dice overlap of 0.979 (cerebrum) to 1.000 with
the original.

Scalp, temporalis muscles, skull, dura and brain of the cranial case do not intersect, so that they can be
cut one after another. Other neighbors overlap a little, because each surface is smoothed on its own: brain
and ventricles by 0.49 ml, all other pairs by less than 0.2 ml.

### Distances between surfaces

The comparison of two surfaces was checked against a slow exact calculation. The largest distance is never
too small and at most 0.1 % + 0.001 mm too large. The mean distance is estimated from samples and has no
strict limit.

### Known limits of the surfaces

* A surface is as good as its mask. Its deviation says how well it follows the voxels, not the anatomy.
* A structure thinner than a voxel appears as thick as the voxels that were marked.
* A cerebrum with its folds needs more triangles (250,000) and time (20 s) than the 150,000 and 5 s that were
  the goal. A smooth brain-sized mask takes 4 s.

## Files that are written and read again

| Files | Tested with | Result |
|---|---|---|
| Masks: NIfTI, NRRD, DICOM SEG | Axial, oblique, tilted and multi-frame sources; overlapping masks | Identical voxels for files that NeurOptra wrote, and in NRRD and DICOM SEG also names (in any script) and structures. A NIfTI file with several masks holds only one number for each voxel: where masks overlap, the later one is kept. Names and structures stand in the JSON file beside it, and are read from there when both are uploaded together |
| Surfaces: STL, OBJ, PLY, GLB | Both coordinate conventions (RAS and LPS), several models | Identical coordinates; STL and GLB also checked with another reader |
| Streamlines: TRK, TCK | Generated lines and the cranial case | Positions within 0.0001 mm |
| Both demonstration cases: NIfTI, and the CT as DICOM | Complete cases | Identical voxels |

* When identifying fields are removed, a name in a language that NeurOptra does not know is replaced by that of
  the structure, or by "Segment 1" and so on where the structure is not known. The structure stays.
* A DICOM segmentation can only be written for a series that came from DICOM.
* STL, OBJ and PLY do not define a coordinate system. NeurOptra writes a remark into its own files. Files
  without one are taken as LPS in millimeters, as 3D Slicer does, with a warning.
* Some programs pack the frames of a DICOM segmentation wrongly, which shears the mask. NeurOptra detects
  this, corrects it and says so. It was seen in 2 of the 10 public files that were tried.

## Demonstration cases

The two cases that every new user can open are **not patients**. Their notes and the label of each mask say
where it comes from.

* **Cranial:** The brain, cerebellum, brainstem, ventricles and head outline come from the ICBM 152 average
  head. Scalp, temporalis muscles, skull and dura are derived from it and simplified. The tumor, edema,
  arteries, venous sinuses, optic nerves and corticospinal tracts are invented. All five series were computed
  from this model. The tumor does not displace anything, as a real one would.
* **Spinal:** Everything is synthetic. Vertebrae, discs, dural sac, nerve roots, vessels and tumor are built
  from formulas with typical measures of an adult.

They are made for learning and for testing the software. Results on them say nothing about results on
patients: the images have no artifacts, and the masks fit them perfectly.

## References

1. National Cancer Institute Clinical Proteomic Tumor Analysis Consortium (CPTAC). The Clinical Proteomic
   Tumor Analysis Consortium Acute Myeloid Leukemia Collection (CPTAC-AML). The Cancer Imaging Archive,
   2019. https://doi.org/10.7937/tcia.2019.b6foe619
2. Bakas S, Sako C, Akbari H, et al. Multi-parametric magnetic resonance imaging (mpMRI) scans for de novo
   Glioblastoma (GBM) patients from the University of Pennsylvania Health System (UPENN-GBM). The Cancer
   Imaging Archive, 2021. https://doi.org/10.7937/TCIA.709X-DN49
3. Juvekar P, Dorent R, Kögl F, et al. The Brain Resection Multimodal Imaging Database (ReMIND). The Cancer
   Imaging Archive, 2023. https://doi.org/10.7937/3RAG-D070
4. Pieper S, Haouchine N, Hackney DB, et al. Spine metastatic bone cancer: pre and post radiotherapy CT
   (Spine-Mets-CT-SEG). The Cancer Imaging Archive, 2024. https://doi.org/10.7937/kh36-ds04
5. Kinahan P, Muzi M, Bialecki B, Herman B, Coombs L. Data from the ACRIN 6668 Trial NSCLC-FDG-PET. The
   Cancer Imaging Archive, 2019. https://doi.org/10.7937/tcia.2019.30ilqfcl
6. Fonov V, Evans AC, Botteron K, et al. Unbiased average age-appropriate atlases for pediatric studies.
   NeuroImage 2011;54:313-327. https://doi.org/10.1016/j.neuroimage.2010.07.033
7. Fonov VS, Evans AC, McKinstry RC, Almli CR, Collins DL. Unbiased nonlinear average age-appropriate brain
   templates from birth to adulthood. NeuroImage 2009;47:S102. https://doi.org/10.1016/S1053-8119(09)70884-5
8. Cancer Moonshot Biobank. Cancer Moonshot Biobank - Multiple Myeloma Collection (CMB-MML), version 1. The
   Cancer Imaging Archive, 2022. https://doi.org/10.7937/szkb-sw39. The data were generated by the National
   Cancer Institute's Cancer Moonshot Biobank.
