# Validation: automatic segmentation

This document covers the masks that NeurOptra makes by itself from an MR or CT of the head: how they are
made, how well they agree with independent references, and where they fail. Import, registration and
surfaces have a document of their own, `imaging.md`.

**This is engineering evidence, not a clinical validation.** It rests on public scans of 35 persons and on
images computed by the tests. It does not show how often something goes wrong in a hospital, and no
physician has judged the outlines. Every mask has to be checked on the slices before it is used. NeurOptra
must not be the only basis of a surgical decision.

## In short

| Structure | Image | Kind | Result |
|---|---|---|---|
| Brain, outline without the furrows | T1, healthy | automated | Dice 0.97 to 0.98, surface 0.9 to 1.1 mm off on average, 4 to 6 % too large |
| | T1 with contrast agent, T2, FLAIR; tumors | automated | Dice 0.89 to 0.94, surface 1.8 to 3.0 mm off, 11 to 24 % too large |
| Ventricles | T1, T1 with contrast agent, T2, FLAIR | automated | Dice 0.58 to 0.89. Narrow parts are missing, in one person about half of the ventricles |
| Hemispheres, cerebellum, brainstem, lobes | T1 | estimated | Dice 0.87 to 0.97; occipital lobe and insula 0.71 to 0.88 |
| Scalp | T1, slices up to 3 mm | automated | **Accuracy not measured** for these slices. With slices of 5 to 6.6 mm: 1.1 to 1.5 mm off, 16 to 63 % too large |
| Vault of the skull | T1, slices up to 3 mm | estimated | **Accuracy not measured** for these slices. With slices of 5 to 6.6 mm: 0.8 to 1.6 mm off, up to 25 % too small |
| Skull, scalp, fat, temporalis, brain, ventricles | CT | automated | **No reference.** Looked at on slices only |
| Skull base, dura | CT | estimated | **No reference.** Looked at on slices only |
| Arteries | MR angiogram (time of flight), slices up to 2 mm | automated | In seven scans, the mask holds 63 to 94 % of what experts outlined at an aneurysm, and 95 to 100 % lies in it or in a voxel next to it. Arteries on the surface of the brain are often missing. **Of two aneurysms with slow blood, it holds 30 and 18 %** |
| Vessels on CT, veins, venous sinuses | | not offered | See [What is not offered](#what-is-not-offered) |
| Tumor, edema | | not offered | See [What is not offered](#what-is-not-offered) |

What a person has to check, because the software cannot:

* **Every outline, on the slices.** A mask can be wrong where the image looked clear to the software.
* **The skull from MR.** MR does not show bone. For work on the bone, a CT is the image to use.
* **Side and region.** The parts of the brain are laid over the patient from an average head. They do not
  follow this patient's furrows and say nothing about function.

"Automated" means that the border was found in the patient's own voxels. "Estimated" means that an average
head or a rule supplied part of it. Every mask in the program names its kind, method, version and limits, and
a confidence where the method can measure one. Arteries from an angiogram, for example, have none. The
confidence is a measured share that its text explains, not a probability that the mask is right.

## Data

None of these scans is part of the repository. `backend/scripts/fetch_public_data.py` loads those with a
short name.

| Name | Content | Source | License | Used for |
|---|---|---|---|---|
| Six healthy heads | T1, 1 mm, with segmentations by FreeSurfer | AOMIC-PIOP1, subjects 0001, 0011, 0021, 0032, 0043, 0054 [1] | CC0 | Brain, ventricles, parts; scalp and skull without reference |
| Eight heads with brain tumors, 017 after an earlier operation | T1 with contrast agent, 1 to 1.2 mm; T2 and FLAIR, 4 to 5 mm | ReMIND, patients 014, 017 (`brain-mr-segmented`), 025, 050, 075, 099, 110, 112 [2] | CC BY 4.0 | 017, 075 and 099: cerebrum and ventricles. All: scalp and skull without reference |
| `glioblastoma-mr` | T1, T1 with contrast agent, T2, FLAIR, 5.2 mm apart | UPENN-GBM, patient UPENN-GBM-00522 [3] | CC BY 4.0 | Thick slices, without reference |
| `ct-and-head-mr` | Whole-body CT (4 mm) that ends 5 cm below the top of the head; T1 axial and sagittal, T1 with contrast agent coronal, 5 mm apart | ACRIN-NSCLC-FDG-PET, patient 099 [4] | CC BY 3.0 | Scalp and skull from MR against CT |
| `ct-and-head-mr-2` | Whole-body CT (2.5 mm); T1 axial and sagittal, T1 with contrast agent axial and coronal, 6 to 6.6 mm apart | The same collection, patient 054 [4] | CC BY 3.0 | The same |
| `head-ct` | 5 mm axial with two kernels, coronal reformat | CPTAC-AML, patient C3L-05387 [5] | CC BY 4.0 | CT |
| Head CT with contrast agent | 0.8 mm | CPTAC-CM, patient C3L-05554 [6] | CC BY 4.0 | CT |
| Head CT with a gap in the skull | 1.2 mm, bone kernel | EAY131, patient EAY131-368292 [7] | CC BY 4.0 | CT |
| Thirteen MR angiograms of eleven persons | 0.3 to 0.7 mm, slices of 0.4 to 0.9 mm | Royal Brisbane database of aneurysms, subjects 000, 004 (three dates), 011, 013, 019, 022, 023, 027, 031, 046, 059 [10] | CC0 | Arteries; 000, 004 (2019), 011, 013, 019, 023, 031, 046 and 059 with an outline of an aneurysm |
| Four MR angiograms | 0.3 to 0.4 mm, slices of 0.5 to 1 mm | Lausanne cohort of aneurysms, subjects 074, 147, 194, 299 [11] | CC0 | Arteries, without reference |

Head CTs with contrast agent of two more persons (CPTAC-CM, C3L-06113 and C3L-06715 [6]) and T1 with contrast
agent of nine more (ReMIND, patients 009, 024, 031, 048, 055, 062, 077, 094 and 103 [2]) were used to try methods for
vessels on CT and for venous sinuses. Both were left out, see [What is not offered](#what-is-not-offered).

The average head is the ICBM 152 2009c template [8, 9]. The tests also compute heads whose layers are
known at every position. **One clinical 3 T examination supplied for testing, not included**, was used as
a check from outside. It has no reference, so it shows whether a result is plausible, not whether it is
accurate.

The numbers for MR belong to commit 50e92b0 and those for CT to 927ef2d, unless a line says otherwise. The
scripts that made these comparisons are not in the repository. The numbers can therefore not be repeated
with one command yet. Since 50e92b0, pieces of the brain below 0.1 ml that hang on nothing are left out. In the
two public scans that were compared before and after, these were six and ten pieces of a few voxels, less than
0.01 % of the volume. The upright start of the average head and the search in other directions, described below,
came later as well. With right headers, this search left the average head where it was in all 26 public series of the
table that were laid again.

## How the masks are made

**MR.** The average head is laid over the image, first by moving and stretching it, then by bending. This starts from
two positions: from the brain as it was first found in the image, and from a head that is held upright. The second one
counts only if it fits clearly better, by more than 0.1 on the scale under [Known limits](#known-limits). Contrast agent
can hide a part of the brain at first, and the average head would otherwise be turned by it. If the result is 0.55 or
less, the headers may name wrong directions. The program then looks at the 23 other ways in which the axes of an image
can be exchanged and laid backward, and follows the three that fit best. One of them counts if it fits better by more
than 0.1. The uneven brightness of the coils is removed on the way. From then on, brightness counts relative to the
brain.

* *Brain and ventricles*: The brightness of fluid, gray and white matter is measured in the image itself.
  Pools of fluid belong to the ventricles as a whole or not at all, depending on where they lie on the
  average head.
* *Hemispheres, lobes, cerebellum, brainstem*: The brain found in the image is divided as the average head
  says.
* *Scalp and vault of the skull* (T1 only): The image is unrolled along rays from the middle of the head.
  Skin, outside and inside of the bone are then three smooth surfaces. The skull is the dark layer between
  scalp and dura. It ends above the frontal sinus, the orbits and the air cells behind the ear, because
  air is as dark as bone.
* *Dark scalps*: With fat suppression, a layer of the scalp can be as dark as bone. NeurOptra then reads
  the image in both ways. Where the two disagree, another T1 of the case with bright fat decides, as far
  as its voxels are at most 3 mm long in that direction. Two such images in different directions therefore
  help more than one. If less than 70 % of the border is clear in the end, there is neither scalp nor
  skull.

**CT.** Bone, fat, muscle and brain are told apart by their density. The average head says where the skull
base begins, where the neck is cut off, and where to look for the ventricles. The dura is drawn as a layer
of 1 mm along the inside of the skull, because CT does not show it.

**Arteries from an MR angiogram.** In these images, blood that flows fast is brighter than everything around it.
The method looks for bright lines, from thin to wide, and divides them into pieces. Brightness counts relative to
the tissue within some centimeters. Clear, long pieces count, and weaker ones only where they hang on them or lead
from one artery to another. Wide pieces that are less bright are left out as fat or marrow, and so are vessels close
under the skin. The border lies halfway between the brightness of the blood and of the tissue.

What was measured decides, not only the label of the series. An image whose brightest tissue does not lie in
vessels gets a reason instead of a mask. So do a venogram, a projection (MIP), and an angiogram from which the tissue
was subtracted or suppressed. For the last three there were only computed examples. Of 56 computed venograms with the
label of an arteriogram, 54 got a reason. The other two showed the lower part of the head with the jugular veins, and
most of their mask was veins. So check the label of a series whose mask looks unusual.

Voxels that only touch at an edge or a corner count as connected. A thin artery that runs at an angle through the
voxels therefore stays one piece.

The same input gives the same mask every time, voxel by voxel. Tests check this for MR and CT.

## Brain, ventricles and parts from MR

"Outline" means the brain with all furrows narrower than 12 mm filled. "95 %" is the distance that 95 % of
the surface keep. Volumes are given as the difference from the reference.

| Reference | Structure | Scans | Dice | Surface, mean | 95 % | Volume |
|---|---|---|---|---|---|---|
| FreeSurfer, T1 | Brain, outline | 6 | 0.971 to 0.976 | 0.9 to 1.1 mm | 2.5 to 3.3 mm | +4 to +6 % |
| | Brain without fluid | 6 | 0.931 to 0.944 | 1.9 to 2.8 mm | 9.4 to 13.2 mm | +9 to +13 % |
| | Ventricles | 6 | 0.76 to 0.88 | 0.8 to 1.2 mm | 1.7 to 4.5 mm | −12 to +8 % |
| | Cerebellum | 6 | 0.91 to 0.94 | 0.7 to 1.1 mm | 1.7 to 3.1 mm | +5 to +14 % |
| | Brainstem | 6 | 0.87 to 0.91 | 0.7 to 1.0 mm | 1.7 to 3.2 mm | +7 to +25 % |
| | Hemispheres | 6 | 0.92 to 0.94 | 1.5 to 2.0 mm | 6.5 to 8.6 mm | +10 to +16 % |
| | Cortex of the frontal, parietal and temporal lobes | 6 | 0.89 to 0.97 | 0.5 to 0.7 mm | 0.5 to 2.0 mm | −8 to +5 % |
| | Cortex of the occipital lobes | 6 | 0.76 to 0.88 | 0.7 to 1.1 mm | 1.7 to 4.6 mm | −17 to +3 % |
| | Cortex of the insula | 6 | 0.71 to 0.88 | 0.6 to 1.1 mm | 1.5 to 3.9 mm | −40 to +13 % |
| ReMIND, T1 with contrast agent | Cerebrum, outline | 3 | 0.90 to 0.93 | 2.1 to 3.0 mm | 4.9 to 7.3 mm | +12 to +17 % |
| | Ventricles: 017, 075, 099 | 3 | 0.70, 0.87, 0.82 | 3.6, 1.1, 1.3 mm | 24.6, 3.0, 3.2 mm | −43, −5, −9 % |
| ReMIND, FLAIR | Cerebrum, outline: 017, 075, 099 | 3 | 0.91, 0.89, 0.94 | 2.7, 3.0, 1.8 mm | 7.0, 7.3, 5.1 mm | +18, +24, +11 % |
| | Ventricles: 017, 075, 099 | 3 | 0.58, 0.89, 0.88 | 4.5, 0.7, 0.8 mm | 28.4, 2.1, 1.8 mm | −49, +5, +4 % |
| ReMIND, T2 | Cerebrum, outline: 017 | 1 | 0.92 | 2.4 mm | 5.2 mm | +18 % |
| | Ventricles: 017 | 1 | 0.73 | 2.5 mm | 19.6 mm | −36 % |

* FreeSurfer opens every furrow, NeurOptra only those with visible fluid. This explains the large
  distances of the brain without fluid and of the hemispheres.
* The outline is too large on every scan. Dura and vessels that touch the brain are included.
* **In ReMIND-017, a large part of the ventricles is missing in every series**: 10 to 13 of 21 ml were
  found. The cause is not known. The reference was drawn on the T1. FLAIR and T2 are shifted against it by
  about 1 mm, which is contained in the numbers but does not explain them.
* The lobes were compared where both see cortex. Their borders inside the white matter have no reference.

**Slices above 3 mm.** In `ct-and-head-mr-2` (6 to 6.6 mm), the outline of the brain was compared with the
inside of the skull in the CT. At the top of the head it was 9 to 14 % too large in the four T1 series.
One place in twenty lay more than 3 to 4 mm too high there, and one in twenty more than 2 to 7 mm too low.
Below that, it was 6 to 10 % too large. The program says so in the offer and with the mask.

## Scalp and skull from MR

### Against CT

Two persons had a CT and an MR of the head within six days and within two weeks. NeurOptra segmented the
CT as well, and registered it to the MR. The error of this registration (0.3 to 1.8 mm between the two
directions) is contained in the numbers. They cover the part of the vault that both images show.

| Head | Series, slices | Scalp: Dice | Volume MR / CT | Mean / 95 % | Skull: Dice | Volume MR / CT | Mean / 95 % |
|---|---|---|---|---|---|---|---|
| `ct-and-head-mr` | T1 axial, 5 mm | 0.89 | 163 / 141 ml | 1.2 / 2.5 mm | 0.80 | 53 / 59 ml | 0.9 / 2.0 mm |
| | T1 sagittal, 5 mm | 0.82 | 65 / 54 ml | 1.2 / 2.7 mm | 0.84 | 33 / 32 ml | 0.8 / 1.7 mm |
| | T1 with contrast agent, coronal, 5 mm | 0.89 | 128 / 106 ml | 1.5 / 3.5 mm | 0.82 | 31 / 34 ml | 0.9 / 2.2 mm |
| `ct-and-head-mr-2` | T1 axial, 6 mm | 0.80 | 317 / 251 ml | 1.2 / 3.0 mm | 0.73 | 158 / 212 ml | 1.2 / 2.7 mm |
| | T1 sagittal, 6 mm | 0.72 | 301 / 207 ml | 1.4 / 3.5 mm | 0.68 | 203 / 239 ml | 1.6 / 3.7 mm |
| | T1 with contrast agent, axial, 6 mm | 0.82 | 332 / 255 ml | 1.1 / 2.9 mm | 0.77 | 159 / 211 ml | 1.0 / 2.7 mm |
| | T1 with contrast agent, coronal, 6.6 mm | 0.75 | 302 / 185 ml | 1.3 / 3.2 mm | 0.75 | 160 / 195 ml | 1.1 / 2.8 mm |

**The program refuses scalp and skull on all seven series**, because their slices are thicker than 3 mm.
The refusals were switched off for this comparison. No public T1 with thin slices and a CT of the same
head was at hand. **How exact scalp and skull are on the images they are offered for has therefore not
been measured.** There, the layers were only looked at on slices.

The second head was used for the first time when the method seemed finished (commit 927ef2d), and it did
worse than the first. At the top of the head, the border between scalp and bone lay 4 to 5.5 mm too deep
in all four series, and the scalp was 30 to 84 % too large. Two changes followed. Scalp and skull are now
refused above 3 mm; before, a scalp was offered up to 7 mm. And bone can no longer be placed deep inside
the brain. The table shows the results after these changes. At the top of the second head the border is
still 1.2 to 3.1 mm (median) too deep. The skull from MR came out 15 to 25 % smaller than in CT in this
head. It is no longer an independent check.

### Scalps with dark fat

Fat suppression makes a layer of the scalp as dark as bone. No public head with fat suppression and a CT
was at hand. So the fat of public heads was darkened by calculation, to a third of the brightness of the
brain.

| Heads | Compared with | Other T1 series | Outside of the bone, mean / 95 % | Border clear over |
|---|---|---|---|---|
| `ct-and-head-mr`, three series | CT | none | 3.5 to 8.5 / 8.8 to 17.6 mm | 1 to 7 % |
| | | the two others | 1.3 to 2.2 / 3.7 to 8.8 mm | 33 to 58 % |
| Nine heads, voxels of 1 to 1.2 mm | the original image | none | 0.3 to 3.0 / 1.1 to 7.9 mm | 13 to 85 % |
| | | axial, 6 mm | 0.3 to 2.0 / 0.9 to 7.3 mm | 51 to 90 % |
| | | axial and sagittal, 6 mm | 0.3 to 1.7 / 0.7 to 6.8 mm | 65 to 91 % |

Below 70 % the program refuses. Without another T1 it would have made a scalp in two of the nine heads and
a skull in one, with an axial and a sagittal one a scalp in seven and a skull in six. In these six, the
outside of the bone was 0.3 to 0.8 mm away from the one in the original image on average, and 95 % of it
within 0.7 to 5.3 mm. All three series of `ct-and-head-mr` would have been refused. The other T1 series of
the nine heads were calculated from the same image. Real ones have noise and movement of their own.

### How often scalp and skull are found

Fourteen public heads have a T1, with or without contrast agent, with voxels of 1 to 1.2 mm. Each was
segmented alone, without the help of other series.

| Result | Heads |
|---|---|
| Scalp and skull | 12 |
| Scalp only | 1 (ReMIND-075: both sides of the bone visible over 57 % of the vault) |
| Neither | 1 (AOMIC 0043: dark scalp, border to the bone clear over 69 %) |

Every skull is one piece, and no two layers overlap. A result does not mean that it is right: no CT exists
for these heads. In ReMIND-099, air under the frontal bone was taken for bone.

## CT

There is no reference for these scans. The masks were looked at on slices, and the table shows their
volumes in ml, measured at commit 927ef2d.

| Scan | Voxels (mm) | Skull | Skull base | Temporalis | Fat | Scalp without fat | Ventricles | Brain | Dura | Time |
|---|---|---|---|---|---|---|---|---|---|---|
| C3L-05554 | 0.4 x 0.4 x 0.8 | 380 | 146 | 24 | 142 | 355 | 14 | 1,122 | 111 | 29 s |
| EAY131-368292, gap in the skull | 0.43 x 0.43 x 1.2 | 415 | 230 | refused | 324 | 212 | 55 | refused | refused | 33 s |
| `head-ct`, first kernel | 0.5 x 0.5 x 5 | 448 | 122 | 54 | 90 | 362 | 37 | 1,157 | refused | 17 s |
| `head-ct`, second kernel | 0.5 x 0.5 x 5 | 436 | 118 | 55 | 110 | 354 | 36 | 1,119 | refused | 17 s |
| `head-ct`, coronal reformat of a part of the head | 0.32 x 2 x 0.32 | 287 | 39 | 39 | 53 | 212 | refused | 1,004 | 70 | 19 s |
| `ct-and-head-mr`, without the top of the head | 0.98 x 0.98 x 4 | 266 | 143 | 44 | 359 | 464 | 6 | 703 | refused | 9 s |
| `ct-and-head-mr-2`, with the neck | 0.98 x 0.98 x 2.5 | 384 | 149 | 11 | 286 | 840 | 14 | 1,113 | refused | 34 s |

* The two kernels of one scan differ by 3 % in skull and brain.
* Where 13 cm² of bone are missing, the program makes no brain and no dura, because the image does not
  show where they end there.
* The dura needs slices of 2 mm or less.
* In the coronal reformat of `head-ct`, the ventricles were refused as too narrow, although the axial
  images of the same scan show 37 ml. The cause is not known.

## Arteries from MR angiograms

Eight of the scans were used to develop the method. Nine others, marked with *, were kept for a check by somebody
else. **That check found defects that were corrected since, so these nine are no longer unseen.** On other scans, the
method may do worse.

Experts outlined an aneurysm in nine scans, mostly with a part of the arteries beside it. There is no reference for
the other arteries.

| Scan | Voxels (mm) | Mask (ml) | Parts | Outline (ml) | Of it in the mask | In it or in a voxel next to it |
|---|---|---|---|---|---|---|
| Brisbane 000 | 0.31 x 0.31 x 0.45 | 6.1 | 32 | 0.36 | 77 % | 99 % |
| Brisbane 004, 2016-05 | 0.39 x 0.39 x 0.6 | 6.8 | 11 | | | |
| Brisbane 004, 2016-08 * | 0.39 x 0.39 x 0.6 | 6.9 | 10 | | | |
| Brisbane 004, 2019-02 * | 0.39 x 0.39 x 0.6 | 7.7 | 10 | 0.44 | 69 % | 99 % |
| Brisbane 011, slow blood | 0.52 x 0.52 x 0.8 | 8.5 | 18 | 3.85 | **18 %** | **27 %** |
| Brisbane 013 | 0.39 x 0.39 x 0.4 | 10.8 | 19 | 0.38 | 94 % | 100 % |
| Brisbane 019 * | 0.35 x 0.35 x 0.5 | 7.6 | 24 | 1.00 | 63 % | 95 % |
| Brisbane 022 | 0.39 x 0.39 x 0.9 | 6.3 | 14 | | | |
| Brisbane 023 * | 0.39 x 0.39 x 0.6 | 9.0 | 22 | 0.47 | 68 % | 98 % |
| Brisbane 027 | 0.39 x 0.39 x 0.7 | 3.1 | 6 | | | |
| Brisbane 031 * | 0.31 x 0.31 x 0.4 | 7.9 | 26 | 0.95 | 72 % | 98 % |
| Brisbane 046, head and neck, slow blood * | 0.66 x 0.66 x 0.7 | 16.3 | 10 | 0.97 | **30 %** | **60 %** |
| Brisbane 059 * | 0.35 x 0.35 x 0.5 | 6.1 | 18 | 0.23 | 65 % | 97 % |
| Lausanne 074 | 0.39 x 0.39 x 1 | 3.5 | 3 | | | |
| Lausanne 147 * | 0.35 x 0.35 x 0.5 | 8.0 | 22 | | | |
| Lausanne 194 * | 0.27 x 0.27 x 0.5 | 9.2 | 25 | | | |
| Lausanne 299 | 0.41 x 0.41 x 0.55 | 8.5 | 32 | | | |

* **Slow blood is missing.** It is nearly as gray as brain. The outline of the aneurysm in 046 lies up to 5 mm outside
  of the mask, in 011 up to 12.5 mm. Where a wide gray area touches a marked artery, the mask says so. It did in 046 and
  147, but not in 011.
* **With fast blood, the mask is mostly smaller than the outline**: 0.69 to 1.11 times its volume. The outline lies 0 to
  0.5 mm (median) away from the mask, 95 % of it within 0.4 to 0.9 mm, and all of it within 1.2 to 2.3 mm. A path can
  therefore be closer to an artery than a distance to the mask says.
* The carotid, basilar, middle, anterior and posterior cerebral arteries could be seen in the masks of all nine scans
  of the check. Missing were small arteries, branches of the dura, and nearly everything within about 13 mm of the
  skin.
* **Arteries on the surface of the brain close to the skull are often missing.** Of long bright structures 14 to 25 mm
  under the skin, the masks of all 17 scans held 45 % of the length, against 85 % at 25 to 35 mm and 93 % deeper. Not
  all of these structures are arteries.
* **Up to about a sixth of a mask was no artery**, as far as somebody who is no radiologist could tell from pictures:
  fat, bone marrow, and the pituitary gland where it touches a carotid artery.
* More noise (2 to 4 %) and an image cut by 12 voxels at the sides changed the volume of five masks by at most 1 %, in
  046 by up to 5 %. When the computing grid lies half a voxel elsewhere, 11 of the 17 masks change by at most 1.3 % and
  the others by 3 to 11 %. Single darker stretches of a large artery can disappear then. In 046 it was a bend of an
  internal carotid artery, 16 mm long.
* Slices of about 2 mm, computed from the thin ones of four scans, showed 75 to 89 % of their arteries within one
  voxel, and slices of 3 mm only 64 to 77 %. Above 2 mm the program therefore refuses, and above 1.2 mm the mask says that
  arteries can be missing.

## The clinical examination

One clinical 3 T examination supplied for testing, not included. The 3D T1 with contrast agent (1.0 x 0.75
x 0.75 mm) has dark fat, and six other series of the examination were available to the program. There is
no reference, so this is a check of plausibility only.

* Brain, ventricles, scalp and the vault of the skull were made. The border between scalp and bone
  counts as clear over 97 % of the vault, both sides of the bone over 95 %. Two axial and one sagittal T1
  helped.
* The skull is one piece, no place over the brain is without bone, and no two layers overlap.
* It took 77 s on a busy computer, with 37 s of processor time.
* Volumes and thicknesses of this person are not given here, because they are data of a patient.

The method for dark scalps was built after the first version had refused this examination. Its limits were
set with public scans only. When they became stricter later, no volume changed by more than 0.1 %.

## Time and memory

On a computer with four cores that other programs used as well. Memory is the maximum of a whole run.

| Images | Time | Processor time | Memory |
|---|---|---|---|
| T1 with voxels of 1 to 1.2 mm, all structures (14 heads) | 19 to 77 s | 23 to 49 s | 2.3 GB |
| T2 and FLAIR with slices of 4 to 5 mm (4 series) | 7 to 9 s | 8 to 11 s | 1.2 GB |
| T1 with slices of 6 to 6.6 mm (4 series, commit 927ef2d) | 16 to 24 s | 13 to 17 s | 1.1 GB |
| CT, all structures (7 series, commit 927ef2d) | 9 to 34 s | 9 to 27 s | 2.1 GB |
| MR angiogram, arteries (17 series) | 9 to 88 s | not measured | 1.9 GB |

Where the average head fits an MR only weakly, the search in other directions takes one to two minutes more.

## What is not offered

* **Tumor and edema.** On MR, the program says that there is no automatic method without an installed AI
  model. A simple idea was tried on public scans with contrast agent: a compact area, at least 8 mm wide,
  that is much brighter than the brain. It marked a part of the tumor in ReMIND-014, ReMIND-050 and
  UPENN-GBM-00522, but also places without tumor in ReMIND-014, 075 and 099, among them the confluence of
  the venous sinuses. The thin bright rims of the tumors in 025 and 112 fell into small pieces, and the
  tumor in 110 took up no contrast agent. A rule that tells these cases apart would have been fitted to
  the scans it was tested on. For edema, no outline made by an expert was at hand. Both need a trained
  model that was tested on scans it has never seen; [AI_MODELS.md](../AI_MODELS.md) says how to install
  one.
* **Vessels on CT.** A method for arteries and veins on a CT with contrast agent looked right on the one head that it was
  developed with. On two others it marked 4 and 5 % of the visible course of the large sinuses, and 36 and 56 % of what
  it marked was calcium, bone or dura: these are as dense as the contrast agent. No CT angiogram of the arterial phase
  was at hand. The program therefore names the reason and the tools for marking them by hand.
* **Venous sinuses on a T1 with contrast agent.** On four heads that it was not developed with, a method marked 59 to
  82 % of the visible course of the large sinuses, and it refused a fifth one. In one head it took a strip of scalp for a
  sinus. In another one it did so, too, as soon as the image was cut a little or got a little more noise.
* **Veins and sinuses in an MR venogram.** No real one was at hand to check a method with. Some angiograms of arteries
  are named like venograms. For them, set the sequence to MR angiography.
* **Cranial nerves, fiber tracts.** They have to be drawn or imported.
* **Spine.** Work on it is on hold, and nothing is offered.

## Known limits

* **Scalp and skull from MR were never compared with a CT on thin slices**, the only ones they are offered
  for.
* **An average head that lies wrongly on an MR can go unnoticed**, for example when the headers name a wrong
  direction. The program measures how well the average head fits, from 0 to 1. At 0.55 or less it tries other
  directions. If one of them fits clearly better, the masks are made there, and the first of their limits says by how
  much the head lies turned. Otherwise, below 0.48, they carry a warning. In both cases hemispheres, lobes, cerebellum
  and brainstem are refused, because wrong borders and sides are hard to see on the slices. Below 0.36 the program
  refuses everything.
* **These values rest on few images.** With right headers, 30 public series and four of the clinical
  examination reached 0.49 to 0.73. The lowest was a T1 with contrast agent of a person with a large brain
  tumor. For a test, the headers of six public series were given six wrong directions each. In five of these series,
  two T1, two T2 and a FLAIR, the program found the right place in all 30 tests, to within 2 degrees, and reached
  0.59 to 0.70. The sixth was the T1 with the large tumor. Its right place was found once, at 0.49. In the other five
  tests the average head lay wrongly and reached 0.35 to 0.46. Once everything was refused. Four times the parts were
  refused, but for the other masks there is only the warning.
* These tests measured the place of the average head, not how wrong brain and ventricles get if it is not found. With
  an earlier version, a head that had stayed upside down went through the whole program. Brain, ventricles, scalp and
  skull were made with the warning, and the checks that scalp and skull have of their own did not notice it.
* **A mirrored image is not noticed.** Nothing in a head tells its left from its right. If a program exchanged
  the sides before the import, they are wrong on every slice and in every structure.
* **For CT, nothing tells a wrong match with the average head from a right one.** The program also tries the
  other directions of the head, and the masks say so when the head lies turned by more than 45 degrees. If the
  match still fails, the skull base begins at the wrong place, and the ventricles are looked for in the wrong
  place.
* **The lower edge of the vault comes from the average head**, in MR and in CT. It does not follow the
  frontal sinus and the orbits of this patient.
* **On a CT with contrast agent, some vessels get into the mask of the skull**, because they can be as dense
  as bone. Dense parts that reach more than 3 mm inside are left out as vessels. The carotid arteries below, in
  and beside the skull base, arteries in front of the brainstem, and venous sinuses on the inner table stay
  in the mask. If the header does not say whether contrast agent was given, the mask says that it is not known.
* **An artery that is not in a mask may still be there.** Small arteries, slow blood and clot are missing, and parts of
  larger arteries can be, too. The border is halfway between blood and tissue, not the wall of the artery.
* Angiograms of the neck, MR angiograms with contrast agent, and heads with clips or coils were not tried.
* The third ventricle, the temporal horns and the aqueduct are often missing. The confidence of the
  ventricles only judges the noise of the image. It was 100 % on all 26 public series, also where half of
  them was missing.
* Tumor and edema count as brain. With contrast agent, parts of a tumor can be as bright as vessels and be missing
  from the brain: 15 % of the computed tumor of the sample case. The borders between the lobes do not follow a shift by a
  tumor.
* In MR, air directly under the bone counts as bone, and gaps from earlier operations are closed.
* Thirty-five persons and one clinical examination are few. Children, metal, motion, and MR of a skull with a
  missing piece of bone were not tested.

## References

1. Snoek L, van der Miesen M, van der Leij A, Beemsterboer T, Eigenhuis A, Scholte S. AOMIC-PIOP1, version
   2.0.0. OpenNeuro. https://doi.org/10.18112/openneuro.ds002785.v2.0.0
2. Juvekar P, Dorent R, Kögl F, et al. The Brain Resection Multimodal Imaging Database (ReMIND). The
   Cancer Imaging Archive, 2023. https://doi.org/10.7937/3RAG-D070
3. Bakas S, Sako C, Akbari H, et al. Multi-parametric magnetic resonance imaging (mpMRI) scans for de novo
   Glioblastoma (GBM) patients from the University of Pennsylvania Health System (UPENN-GBM). The Cancer
   Imaging Archive, 2021. https://doi.org/10.7937/TCIA.709X-DN49
4. Kinahan P, Muzi M, Bialecki B, Herman B, Coombs L. Data from the ACRIN 6668 Trial NSCLC-FDG-PET. The
   Cancer Imaging Archive, 2019. https://doi.org/10.7937/tcia.2019.30ilqfcl
5. National Cancer Institute Clinical Proteomic Tumor Analysis Consortium (CPTAC). The Clinical Proteomic
   Tumor Analysis Consortium Acute Myeloid Leukemia Collection (CPTAC-AML). The Cancer Imaging Archive,
   2019. https://doi.org/10.7937/tcia.2019.b6foe619
6. National Cancer Institute Clinical Proteomic Tumor Analysis Consortium (CPTAC). The Clinical Proteomic
   Tumor Analysis Consortium Cutaneous Melanoma Collection (CPTAC-CM). The Cancer Imaging Archive, 2018.
   https://doi.org/10.7937/k9/tcia.2018.odu24gze
7. EAY131, a collection of the National Cancer Institute's MATCH Screening Trial. The Cancer Imaging
   Archive. https://doi.org/10.7937/c5ke-yx42
8. Fonov V, Evans AC, Botteron K, et al. Unbiased average age-appropriate atlases for pediatric studies.
   NeuroImage 2011;54:313-327. https://doi.org/10.1016/j.neuroimage.2010.07.033
9. Fonov VS, Evans AC, McKinstry RC, Almli CR, Collins DL. Unbiased nonlinear average age-appropriate
   brain templates from birth to adulthood. NeuroImage 2009;47:S102.
   https://doi.org/10.1016/S1053-8119(09)70884-5
10. de Nys CM, Liang ES, Prior M, et al. Time-of-Flight MRA of Intracranial Aneurysms with Interval
    Surveillance, Clinical Segmentation and Annotations. Scientific Data 2024.
    https://doi.org/10.1038/s41597-024-03397-8. Data: OpenNeuro, ds005096, version 1.0.3
11. Di Noto T, Marie G, Tourbier S, et al. Towards Automated Brain Aneurysm Detection in TOF-MRA: Open Data,
    Weak Labels, and Anatomical Knowledge. Neuroinformatics 2022.
    https://doi.org/10.1007/s12021-022-09597-0. Data: OpenNeuro, ds003949, version 1.0.0
