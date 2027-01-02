# User guide

This guide follows the work in NeurOptra in its natural order: sign in, create a case, upload the
images, find the structures, plan the operation, export the result. It is written for surgeons,
researchers and students, and it needs no technical knowledge. Somebody has to run a NeurOptra
server for you; [Deployment](DEPLOYMENT.md) is written for that person. To run one on your own
computer, follow the [README](../README.md).

Names that you see on the screen are set in **bold**, keys in `this type`. The application has the
same topics in a shorter form under **Help**.

> Research and education only. NeurOptra is not a medical device, it has no regulatory clearance,
> and it has not been clinically validated. Do not use it to make decisions about patients. Read
> [What this software is not](#what-this-software-is-not) first.

## Contents

* Before you start: [What this software is not](#what-this-software-is-not), [What you
  need](#what-you-need), [Words used in this guide](#words-used-in-this-guide), [Your
  account](#your-account)
* First steps: [A first tour with a sample case](#a-first-tour-with-a-sample-case), [Cases](#cases)
* Images: [Upload images](#upload-images), [Series and registration](#series-and-registration)
* Anatomy: [The workstation](#the-workstation), [Segmentation](#segmentation), [Surfaces](#surfaces)
* Planning: [Simulate a cranial operation](#simulate-a-cranial-operation), [Trajectories and
  electrodes](#trajectories-and-electrodes), [Simulate a spinal
  operation](#simulate-a-spinal-operation), [Steps, plans and
  alternatives](#steps-plans-and-alternatives), [Measurements and notes](#measurements-and-notes)
* Results: [Saving and resuming](#saving-and-resuming), [Export](#export), [Share and
  discuss](#share-and-discuss), [Archive and delete](#archive-and-delete)
* For administrators: [Administration](#administration)
* To look things up: [What the labels mean](#what-the-labels-mean), [Units and
  coordinates](#units-and-coordinates), [Keyboard shortcuts](#keyboard-shortcuts), [The sample
  cases](#the-sample-cases), [When something does not work](#when-something-does-not-work)

## What this software is not

* It is not a medical device. It has no regulatory clearance or approval in any country, and no
  certification of any kind.
* It has not been clinically validated. Nobody has compared its results with measurements on
  patients. [Validation and limitations](VALIDATION.md) lists what was checked, and on which data.
* It must not be used to diagnose a patient, to decide on, plan or guide a treatment, or to position
  an instrument. It is not connected to navigation or to any other device in the operating room.
* Simulated results are not predictions. The simulation changes shapes by geometry. It is not a
  biomechanical model: elasticity, tension, pressure, bleeding, swelling and brain shift are not
  calculated. The software does not know what a tissue does, or whether it can be removed without
  harm.
* It does not tell you what is safe. A structure that nobody segmented does not exist for the
  software, so a path that crosses nothing in the model can cross something in the patient.
* Automatic results are proposals. They can be wrong without any warning, most of all near lesions,
  after earlier operations and in children.
* It is not a diagnostic viewer and not an archive. Keep the original images, and your own copies of
  every result that you cannot afford to lose.

The page **Known limitations** under **Help** goes further into images, segmentation, registration,
simulation and measurements. It is part of the terms of use.

## What you need

* An account on a NeurOptra server; see [Your account](#your-account).
* A current version of Chrome or Edge. NeurOptra was tested in Chromium, which both are built on.
  Current versions of Firefox and Safari have what the workstation needs as well, WebGL 2, but it
  was not tested in them.
* A computer with a graphics card. Without one the workstation works, but slowly.
* Enough memory for the images. A thin-slice CT takes several hundred megabytes, and every series
  you display adds to it.
* A mouse with a wheel and a large window for the workstation. It also opens on a tablet, where the
  panels lie over the views, but it is made for a mouse and a keyboard. The other pages fit the
  screen of a tablet as well.

## Words used in this guide

| Word | Meaning |
|---|---|
| Case | Everything about one patient or one question: images, structures, surfaces and plans |
| Series | One stack of images from one scan, for example a T1 with contrast agent |
| Reference series | The series whose coordinates the whole case uses |
| Segmentation, or mask | The voxels of a series that belong to one structure |
| Surface, or 3D model | The surface of one structure, built from its mask or imported from a file |
| Plan | A simulated operation. It consists of steps, and each step shows the anatomy after one more part of the surgery |

## Your account

### Create an account

1. Open the address of your server and choose **Create account**.
2. Say who will use it:

   | Choice | What you get |
   |---|---|
   | **Only me** | A personal account. You can share cases with other people who have an account on the same server. |
   | **My institution** | A new institution, with you as its first administrator. You then invite colleagues and set the rules; see [Administration](#administration). |
   | **I was invited** | A place in an institution that sent you an invitation; see [Join an institution](#join-an-institution). |

3. Enter your name, your email address and a password. The password needs at least 12 characters,
   must not contain the name in your email address, and must not be a common one. A sentence of
   several unrelated words works well.
4. Read the terms, tick the box, and choose **Create account**.
5. Open the email that you receive, follow its link, and choose **Confirm email address** on the
   page that opens. The link is valid for 48 hours. Then sign in.

If nothing arrives, look in the spam folder or choose **Send the link again**. A server that was
only set up to try NeurOptra out sends no mail. It shows the message on the page itself, under
**Development mail**.

Some servers create accounts by invitation only. The page says so when you choose **Create account**;
ask the administrator of your institution to invite you.

### Join an institution

You can only join an institution by invitation. An invitation is valid for seven days.

1. Open the link in the email. You can also choose **I was invited** and paste it there.
2. If you are new, enter your name and a password and choose **Create account**. You can sign in at
   once. No second email follows, because the invitation has already reached your address.
3. If you already have a personal account with the invited address, choose **Move your account**,
   enter your current password, and choose **Move my account**. If the account has a second factor,
   the page then asks for a code from the app or a recovery code as well. Your cases move with you,
   and from then on the rules of the institution apply to them. If it deletes archived cases after
   some time, the page says so; for cases that you have archived before, the days count from the day
   you join. To keep such a case, move it back to active before you join. Its administrators can disable your account and then give your cases to a colleague.

### Sign in

Enter your email address and password and choose **Sign in**. If your account has a second factor,
the next page asks for the six digits from your authenticator app.

* If you forgot the password, choose **Forgot password?** and enter your email address. The link you
  receive is valid for one hour. A new password signs you out everywhere.
* If you registered a short time ago, confirm your address first. Until then the page answers as it
  does for a wrong password, because it does not tell strangers which addresses have an account.
  Choose **Send a new link** there if the message is gone.
* Five wrong attempts lock the account for a while. The page says how many minutes are left.

### Second factor

With a second factor, a stolen password alone does not open your account. Your institution may
require it.

1. Open the menu with your name at the top right and choose **Settings**, then **Security**.
2. Choose **Set up second factor**, enter your password, and choose **Continue**. Then scan the code
   with an authenticator app on your phone. If you cannot scan it, type in the key that is shown.
3. Enter the six digits from the app and choose **Confirm**.
4. Save the ten recovery codes with **Copy codes** or **Download**. Each works once in place of the
   app: choose **Use a recovery code** when you sign in. Keep them somewhere else than on the phone.

In the same place, **New recovery codes** replaces the codes that you have. To use another phone, choose
**Turn off**, enter your password and a code from the app or a recovery code, and set up the second factor
again. If your institution requires one, you cannot turn it off; ask an administrator to remove it first.

If you lose both the phone and the codes, an administrator of your institution can remove the second
factor. Without an institution, only the person who runs the server can help; see
[Administration](#administration).

### Automatic sign-out

NeurOptra signs you out after 30 minutes without activity, unless your institution chose another
time. It asks two minutes before; choose **Stay signed in** to go on. A session ends after 12 hours
in any case.

After signing in again you are back on the page where you were. An interrupted upload continues, and
work on the server has gone on in the meantime.

If the session ends while something in the workstation is not stored yet, the page stays and is covered, so that
nobody can read it. Sign in again in a new tab, with the same account, and come back: your changes are then stored,
and you can go on. They are lost if you close the page.

### Settings

| Section | What you find there |
|---|---|
| **Profile** | Your name, title, specialty and affiliation. The affiliation says where you work, in your own words; it gives nobody access to anything. |
| **Security** | Password, second factor, and **Where you are signed in**. End every session that you do not recognize, and change your password. |
| **Preferences** | Dark or light appearance, the arrangement of the workstation in a case you open for the first time, and the case list as cards or as a table |
| **Storage** | How much each of your cases takes up |

## A first tour with a sample case

A sample case is the quickest way to see what NeurOptra does, and nothing in it can go wrong. It
shows no patient; [The sample cases](#the-sample-cases) says where its anatomy comes from. The tour
takes about ten minutes.

1. On the page **Cases**, choose **Open the cranial sample case**. If you have cases already, it is
   in the menu **Sample cases**. The server needs a minute or two to prepare it, and you can leave
   the page meanwhile.
2. Choose **Open workstation**. You see an axial, a coronal and a sagittal slice, and the head in 3D
   with see-through layers.
3. On the axial slice, click into the tumor. It has a green outline and lies at the upper left,
   because the patient’s right is on the left of the screen. The crosshair jumps to the same point
   in all views.
4. Turn the mouse wheel over a slice to scroll through the head. Drag in the 3D view to turn it.
5. Click **Tumor** in the list on the left. The panel on the right shows its volume, 19.8 mL, and
   three labels that say where the surface comes from: **Original**, **Imported**, **Unreviewed**.
6. Press `D` and click two points on a slice. The distance is written between them, and it is listed
   under **Measurements and notes** at the bottom left. Press `Esc` to put the tool away.
7. Open **Layout** at the top right and choose **Large 3D**. Then open the menu **Views**, the
   camera in the corner of the 3D view, and choose **Pterional, right**.
8. Open the menu with the three dots next to **Structures** and choose **Solid layers**. The skin
   closes. Now click the eyes next to the scalp, the temporalis muscles, the skull and the dura, one
   after the other. Each click takes one layer away, until you look at the brain.
9. Choose the arrow at the top left, **Back to the case**. Your changes are saved first, and the
   workstation opens again as you left it.

The case belongs to you alone. Go on with [Simulate a cranial
operation](#simulate-a-cranial-operation), change what you like, or delete it and open a new one.

## Cases

### Create a case

1. On the page **Cases**, choose **New case**.
2. Enter a **Case name** and a **Case identifier**; an identifier is suggested. Both appear in
   lists, reports and exports. Use a study code or a description such as “Left temporal glioma,
   awake”, not the name or the hospital number of the patient.
3. Choose the **Region**. In a case of the cervical, thoracic or lumbar spine, the workstation
   offers the tools for the spine, in all others those for the head.
4. **Pathology**, **Procedure**, **Tags** and **Notes** are optional. They make the case easier to
   find.
5. If your institution permits identifying data and the case contains some, turn on **Contains
   identifying patient data**. The case then carries a badge in the list, on its page and in the
   workstation, and everybody is reminded before they share it or export something from it.
6. Choose **Create case**. The page of the case opens, ready for the images.

### Find a case

* **Search cases** looks in the name, the identifier, pathology, procedure, notes and tags. With
  several words, a case has to contain all of them.
* The filters narrow the list by ownership, region, modality, pathology and procedure. **Active**,
  **Archived** and **All** say whether archived cases are included.
* Search and filters are part of the address of the page, so you can bookmark a view that you need
  often.
* **Continue where you left off** leads straight back into the workstation of the case you opened
  last.

### The page of a case

| Tab | What it is for |
|---|---|
| **Imaging** | Upload files, read the notes on each series, align series with each other |
| **Segmentation** | Start automatic segmentations; review, restore and export masks |
| **Models** | The 3D models, their versions, and how far a version is from the original |
| **Plans** | The simulated operations, the preferred one, and reports |
| **Sharing** | Who may open the case |
| **Comments** | The discussion of the case |
| **Activity** | Who opened, changed, shared or exported it. Only the owner sees this tab. |

**Open workstation** at the top works as soon as the case has images or a surface. The menu **More
actions** next to it holds **Edit details**, **Duplicate**, **Archive** and **Delete permanently**.
Your notes on the case are under **Details**.

### Duplicate a case

A duplicate is an independent copy that belongs to you: images, segmentations and 3D models, with or
without the plans. Use it to let several people plan the same operation without seeing each other’s
work. Comments, shares, the activity and earlier versions of plans stay with the original.

## Upload images

### Which files

| Kind | Formats | Becomes |
|---|---|---|
| Images | DICOM, also compressed or multi-frame; NIfTI; NRRD | Series |
| Masks and label maps | NIfTI, NRRD, DICOM SEG | Segmentations |
| Surfaces | STL, OBJ, PLY, GLTF, GLB | 3D models |
| Fiber tracts | TRK, TCK | Tracts in the workstation |
| Gradient tables | bval and bvec files next to a diffusion series | Part of that series |

Files are recognized by their content, not by their name, so DICOM files without an extension are
fine. Upload a study or a disc as you received it, as a folder or as a ZIP archive. There is no need
to sort anything: what does not belong to the images is left out and listed.

Some images consist of several files, such as an `.hdr` with its `.img` file, or a diffusion series
with its bval and bvec files. Upload them together, as one folder, and do not rename them. If NeurOptra
exported all masks as one NIfTI file, upload the file `segmentation_labels.json` with it: the masks then keep
their structures, and as much of their names as [de-identification](#de-identification) leaves.

A DICOM segmentation belongs to the examination that it was drawn on. If no series of that examination is in
the case, the mask is kept on a grid of its own, which is listed as a series. It stays there when you upload
that series later: upload the mask again then, as a segmentation mask, and choose the series. If you choose a
series of another examination yourself, the mask is placed by its coordinates and may be displaced. A note
says so, and it names both series if the mask has exactly the voxel grid of another one, or of a part of it. A
mask in NIfTI or NRRD format does not name its examination. For such a mask the note comes only then, so
compare it with the images. An image of the same upload goes before the ones that were there already. A mask
that fits the images of several examinations is refused: upload it again as a segmentation mask and choose the
series. If several images fit it that name no examination, it is put onto one of them, and a note says so. If
the file of an image does not say how the patient lies in it, a mask from another program is not laid onto it.
A mask whose file gives no position is only laid onto an image with exactly its voxel grid.

If such a file has no outline on some slices between others, for example because somebody drew on every second
one, those slices stay empty. The report of the import says so, and a note on the mask says how many there are.
Complete the mask then: until you do, its volume is too small. The report also says when a mask reaches beyond its
series and was cut off there.

Pictures such as JPEG or PNG are refused, because they carry no position and no scale. So is a NIfTI or NRRD
file that does not give the size of its voxels. Unless the operator of your server set other limits, one file
may have up to 8 GB, and one upload up to 20 GB and 20,000 files. The ZIP archives of one upload may contain
up to 12 GB and 60,000 files together once they are unpacked. One image may take up to 2 GB of memory, and the
masks of one file up to 3 GB together: one byte for every voxel of the image in each mask. Of a NIfTI or NRRD
label map with more than 64 labels, only the 64 largest structures are imported. A surface file may have up to
8 million triangles and 1,000 separate surfaces, and a tract file up to 5 million fibers with 60 million
points. A file with more is refused, and the report says why.

Upload only images that you are allowed to use for your purpose, for example under an ethics
approval or with the consent of the patient.

### Upload

1. Open the tab **Imaging** of the case.
2. Drop files, a folder or a ZIP archive anywhere on the page, or use **Choose files** or **Choose
   folder**. You can add more before you start.
3. Check the options. The defaults suit an ordinary study.

   | Option | When to change it |
   |---|---|
   | **Remove identifying header fields** | It is on. Turn it off only if you are allowed to store identifying data and need them. Your institution may not allow it. |
   | **Read as** | A NIfTI or NRRD file is a segmentation mask or an activation map, and you want to be sure that it is taken for one. **Segmentation mask** also lets you name the series of a DICOM segmentation that the import could not match. |
   | **Drawn on series** | Appears when you choose **Segmentation mask**: the series that the mask belongs to. Upload that series first. If the case has several series, this starts with **Found by its grid**: the import takes the series that the file names, or one with the same voxel grid. Choose the series yourself if the report asks for it. |
   | **Belongs to series** | Appears with surfaces and fiber tracts, and when you choose **Activation map**, because these files do not say to which images they belong: the series in whose space they were made. If that series was aligned with the reference series, they are moved with it. No series is suggested for an activation map, nor for surfaces and fiber tracts once a series of the case was moved or may not be aligned. Choose the right one, for a map the one it was calculated from, or leave this open if it is not in the case: the report then says that nothing tells whether surfaces and fiber tracts lie in the right place. A map also moves along when its series is registered later. A map in DICOM format lies where its header says, and the report tells you if the series you chose was not used. Surfaces and fiber tracts are placed once, at the import, so align their series first. If it is moved later, they are marked and have to be imported again. |
   | **Sequence** | The files do not say what they show, as with most NIfTI files, and you know it. |
   | **Surface coordinates**, **Surface unit** | Appear with a surface file; see [Import a surface](#import-a-surface). |

4. Choose **Start upload**. You can go to other pages of NeurOptra meanwhile; the progress is shown
   at the top.
5. When all files have arrived, the server reads them. This takes from a few seconds to several
   minutes.

To practice with files that show no patient, ask the person who runs your server to write the two
sample cases out as files. In the folder `backend` of NeurOptra, this command does it:

```bash
python3 -m neuroptra.samples export --out ../sample-data
```

It makes one folder for each case, with the images as NIfTI, the CT also as DICOM in a ZIP archive,
and the masks. The folder of the cranial case also holds fiber tracts. Upload one of them as a whole
into a new case. The masks arrive as segmentations without surfaces; [Build a
surface](#build-a-surface) says how to add these.

### De-identification

Unless you turn it off, NeurOptra removes names, dates, numbers, institutions and free text from the headers of the
files during the import. Of the names of series and structures it keeps the technical words that it knows, such as
“arcuate”, “meningioma” or “PICA”. A side written as L, R, lt, rt, lh or rh stays as well, unless a word beside it is
not known: then it can be an initial. The name of a series keeps both of its sides or, if one of the letters can be an
initial, none. In the name of a mask, a model or a tract file such a letter only goes itself, and lh and rh in small
letters always stay, because programs such as FreeSurfer write them. If a name has none of these words, the structure is
called “Imported mask”, “Imported model” or “Imported tracts”, with its side if the name of the file tells one:
“Imported mask, L”. A mask from a file that names its masks itself, such as a DICOM SEG, is then called “Segment” with
its number. Short forms that can be a surname, such as OR or VA, go as well. Of a part of a tumor only the word “Tumor”
stays if a word beside it is not known or can leave the part out, as in “tumor except necrosis”. Equal names within one
upload get a number. A note in the report gives up to four of the names that say little now. Compare all names with your
files and rename the structures. The stored original is the cleaned file. Two things cannot be removed:

* Text that is burned into the pixels, for example on screenshots and secondary captures.
* The face. A person can be recognized from a thin-slice scan of the head.

Treat such images as identifiable.

### If an upload is interrupted

* The connection drops: the upload waits and continues by itself. **Try now** shortens the wait.
* You want to stop for a while: choose **Pause**, and later **Resume**.
* The tab was closed or the computer restarted: open the case again in the same browser. Under **An
  upload was interrupted**, choose the same files or the same folder. Only what is missing is sent. An
  unfinished upload is kept until the time that is shown next to it, normally for 24 hours.

### What the report says

After the import, a report says what was added to the case. A check mark means that it gives no warning and that no
file is missing. Read its notes all the same. If a series has a serious note, for example that images are missing or
were left out, or that left and right are not known, the report says so, and the note itself is in the list of series.
Files that were not used are in two lists, with the reason:

* **Not imported**: files that you may miss, for example damaged images, a series of only a few
  slices, or a ZIP archive with a password.
* **Left out, not needed for planning**: what most discs carry along, such as pictures, documents, a
  viewer program, and the localizer scans that only served to plan the examination.

Files of one kind share a line, for example “1,240 files of type .jpg”. What is no image at all, such as text
files and the index of a disc, is usually counted in one line.

As long as the page that sent the files is open, the report names them. Files that came in a ZIP archive
are given by the name of the archive. After a reload, the report on a
de-identified upload only says how many files of which type were meant, because the server does not keep their
names.

## Series and registration

### The list of series

The series of an examination are listed in the order in which they were acquired, and examinations in the
order in which they were uploaded. Choose a series to open its details, and correct its **Sequence** there if
it is wrong, because the automatic segmentation chooses its method by the sequence.

Not every series was measured by the scanner. A line such as “Reformat of”, “Projection of” or
“Calculated from” names the series it was made from. For segmentation and measurements, prefer the
series that was acquired. If the scanner stored several scans as one series, NeurOptra separates them, and
the name says which is which, for example “(acquisition 2)”, “(kernel H70h)” or “(echo time 20 ms)”.

A series is called what its file calls it: the description of the series, or the name of the protocol if there
is no description. When identifying fields are removed, only words that describe images remain of it, and a side
written as a letter, as [De-identification](#de-identification) says.

### Notes on a series

Errors come first, then warnings. Notes without a warning sign are for information.

| Note | What it means for you |
|---|---|
| The sequence is a guess | The header does not name the sequence clearly, and NeurOptra inferred it. Correct it if it is wrong. |
| It is not known whether contrast agent was given | The images were calculated from another series, and the header does not say for certain from which one. Find out before you compare them with others. |
| Not aligned with the reference series | The series was not acquired together with the reference series, so an overlay would be wrong. Register it. |
| Check whether it is aligned with the reference series | The files do not say whether the series fits the reference series. This is usual for NIfTI and NRRD. Compare the two in the workstation, and register the series if it does not match. |
| The registration that deformed these images has not been accepted yet | Compare the images with the series they were fitted to, then choose **Accept** or **Reject** under **Registrations**. Until then, you can look at the copy, but it is not used for segmentation or as the reference series. |
| Projection through thick slabs | Each slice sums up a block of tissue. Do not measure, segment or plan on it. |
| Missing slices, uneven spacing | Every slice is at its true position, but the gaps are empty or were filled in from the neighboring slices. Do not rely on surfaces and measurements there. Export the study again, completely. A head CT with thicker slices above the base of the skull is complete; only the values between its slices are interpolated. |
| The series may be incomplete at its beginning or end | The header speaks of more images than arrived. Compare the number of images with the source, and upload the complete series. If only a part was exported on purpose, the note does not matter. Images can also be missing without this note. |
| The first image does not have the number 1 | Images before it may be missing. Check that the series begins where it should. |
| The series has a gap in which images are missing | Its parts were imported one by one, as “part 1 of 2” and so on. Upload the complete series. |
| Slices that lie apart were left out | Fewer than four slices do not form a volume. |
| The slices were taken in several acquisitions and lie between each other | If the patient moved in the meantime, neighboring slices do not fit together. |
| Volumes or images were left out | Images of a diffusion or dynamic series were missing or there twice, or a place was scanned twice. NeurOptra shows images that belong together. If neither the numbers nor the times of the images prove that, the report says so, and one image for each position stays; these can be of two points in time. Upload the whole series if you have it. |
| It is not certain which images belong to one point in time | The numbers and times of the images do not show it for certain, for example because the images are numbered as if the series began in the middle of a volume, or because every second number is missing. A volume can then hold images of two points in time, or from before and after contrast agent was given. If you uploaded only a part of the series, upload all of it. |
| The header does not say how the images at one position differ | They are shown as several volumes. Do not read changes over time from them. If the note says that the numbers and times of the images do not tell which of them belong together, each volume can hold slices of several. Upload the original series if you have it. |
| The file with the diffusion weightings or directions was not used | It lists another number of values than the series has volumes. Upload the file that belongs to the series. |
| The file does not say where the image lies | It was placed at 0, 0, 0. Check that masks, models and other series fit it. |
| Values are not Hounsfield units | Thresholds for bone and soft tissue do not work on this CT. |
| Compressed with a loss of detail, or perhaps with one | Fine structures and small differences in brightness may be missing or false. Ask for images without lossy compression if they matter. |
| Voxels without a valid value | They were set to the background. Look where they are before you measure there. |
| Text in the images | It may name the patient, and it cannot be removed. |

### The reference series

One series defines the coordinates of the case. It carries the badge **Reference**, and every
surface, point and measurement refers to it. Choose the scan with the best resolution that covers
the whole region, usually a 3D T1 or a thin-slice CT, and then **Use as reference** in its menu. Do
this before you build surfaces and plans. Later, another reference series would displace them, so it is
refused, unless it is known to lie in the same place. Delete them first, or duplicate the case and delete them
in the copy.

For the same reason, the reference series cannot be deleted while the case has models, fiber tracts or plans,
unless another series is known to lie in the same place and takes over. The last images of a case can
therefore only be deleted after these. To replace a wrong scan, delete the models, tracts and plans, then the
series, and import the right one, or make a new case. Models that were built from masks of the series are
deleted with it. A plan has to be deleted first even if it only shows these models. Only a plan that never had
anything in it, such as a model, a path, a measurement or a view, does not stand in the way.

### Align two series

Series of the same examination usually share their coordinates already. A CT and an MRI, or scans
from different days, have to be registered first.

1. On the tab **Imaging**, choose **Register two series**.
2. Under **Move this series**, choose the one whose position is to change. Under **Onto this
   series**, choose the one that stays where it is, normally the reference series.
3. Choose the **Transformation**:

   | Transformation | What it does |
   |---|---|
   | **Rigid** | Turns and shifts. Right for two scans of the same person. |
   | **Affine** | Also scales and shears, for example to make up for distortion by the scanner. |
   | **Deformable** | Warps the image locally and stores a changed copy, unless its checks failed. It can invent anatomy that looks plausible and is wrong. |

4. Choose **Start registration**. The result appears under **Registrations**.
5. Read the result and choose **Accept** or **Reject**. Only an accepted registration changes the
   position of the series.

   | Result | What it means |
   |---|---|
   | **Checks passed** | None of the checks found a problem. Compare the images all the same. |
   | **Needs a close look** | At least one check was not clear. Its text says what to look for. |
   | **Checks failed** | The series do not fit, and the result cannot be accepted. Try another series of the same examination, because the others move along with it. Otherwise the series may show different regions or different persons. An MRI may not fit a CT that lacks the upper part of the head. |

6. Compare both series in the workstation, with one of them as **Overlay** on the other: at the
   skull, the ventricles and the target. If they do not match, go back and choose **Reject**, and
   the series returns to its own position.

The rest of the examination moves along with a series that you register. Files that do not name their
examination, such as NIfTI, move along if they have the same voxel grid and came with the same upload. Where
it is not certain that they belong together, they stay where they are, and the list asks you to check whether
they are aligned. The copy that a deformable registration makes is used only after you have accepted that
registration.

An affine registration can change the size of a series. The volumes of its segmentations are
measured in the coordinates of the case, like those of the surfaces, so they then differ from what
the scan itself shows. A note under **Know before you use it** says by how much, and how large the
segmentation is in the scan.

One of the checks compares the scan with its own mirror image. If that fits as well or better, left
and right may be swapped in one of the files.

The checks find gross errors. They cannot prove that the alignment is accurate at your target. In
the spine, a rigid registration is only valid for the vertebrae whose position to each other did not
change between the scans.

To try it, use the cranial sample case: its T2 stands for an examination on another day and is
turned and shifted against the T1.

## The workstation

![The workstation with an axial, a coronal and a sagittal slice, the 3D view, the list of structures on the left and the properties of the tumor on the right](../frontend/public/screens/workstation.webp)

### What is where

| Area | What it shows |
|---|---|
| Top bar | The way back to the case, the four modes, undo and redo, whether everything is saved, **Layout**, **Export** and help. The line below holds the tools of the mode. |
| Left: anatomy panel | Images, structures, trajectories, fiber tracts, measurements and notes |
| Middle: the views | Three slices and the 3D view. The crosshair marks the same point in all of them. |
| Right: properties panel | The settings of the active tool, then the selected object, then how the images are displayed |
| Below the views | The tabs **Timeline**, **Plans**, **Views**, **History** and **Comments** |
| Bottom edge | What the active tool expects next, and work that is still running |

Drag the lines between the areas to resize them. `[`, `]` and `\` hide and show the three panels.
**Only the views** in the menu **Layout**, or `Shift`+`Z`, puts away all bars and panels; **Show all
controls** at the bottom edge or `Esc` brings them back.

In a small window, such as on a tablet, the workstation opens with the views alone. The three buttons at the
top open a panel; in a window narrower than 700 pixels, the menu **Layout** does. The panels at the sides then
lie over the views, one at a time. When a tool has settings, a button beside the tools names it and opens
them. Where the names of all tools do not fit in a row, only the chosen tool keeps its name. Point at another
one to read what it is and what it does.

### Four modes

The mode at the top of the screen decides which tools are offered.

| Mode | What it is for |
|---|---|
| **Review** | Look at images and surfaces, compare series, measure |
| **Segment** | Create and correct masks on the images, and turn them into surfaces |
| **Edit model** | Correct the reconstructed surfaces themselves |
| **Surgery** | Simulate the operation, step by step |

### Arrange the views

The menu **Layout** offers **Four panes**, **Large 3D**, **Slices only** and **One pane**. `Z`
enlarges the view that the pointer was in last, and brings the others back.

**Compare images** shows the main image and, in a second pane, another series in the same plane.
Choose that series on the right, in **Images on the slices** under **Second pane**, or with **Compare
side by side** in the menu of a series on the left. A case with one series has nothing to compare, and
the second pane says so. **Compare steps** shows two steps or two plans in 3D, seen from the same
direction.

### Mouse and touch

| Action | 3D view | Slices |
|---|---|---|
| Drag | Turn the model, or use the tool | Move the crosshair, or use the tool |
| Click with **Navigate** | Place the crosshair and select the structure | Place the crosshair |
| Double-click with **Navigate** | Turn the model around this point from now on | |
| Right button, drag | Turn the model while a tool is active | Change contrast and brightness |
| Middle button, drag | Move the view | Move the image |
| `Shift` and right button, drag | Move the view | Change contrast and brightness |
| Wheel | Zoom | Scroll through the slices, one for each notch. With `Ctrl`: zoom |
| `Alt` and wheel | Change the size of the brush, burr or outline | Change the size of the brush or burr |
| Two fingers | Move, zoom and turn | Move and zoom |

`Esc` puts a tool away and goes back to **Navigate**. `?` opens a list of the tools of each mode and
of all keys.

### How the images are shown

Click a series under **Images** on the left to make it the main image. **Images on the slices** on
the right says how it is drawn. These settings change the picture, never the data.

| Setting | What it does |
|---|---|
| **Volume** | Appears for a series with several volumes, such as diffusion, perfusion or functional MRI: which one is shown. `Shift`+`↑` and `Shift`+`↓` go to the next one and back. |
| Window | Contrast and brightness, as **Center** and **Width**. For CT there are presets such as **Brain**, **Bone** and **Vessels**. For a series with several volumes, **This volume** fits them to the one that is shown. |
| **Overlay** | Shows a second series in color on the main image. Its name stands on the slices. It is only as accurate as the registration of the two. |
| **Slab** | Shows the maximum, the minimum or the average of several slices at once, for example for vessels |
| **Outlines of surfaces** | Draws the surfaces of the 3D view on the slices |
| **Mask fill** | How strongly masks are colored in |
| **Patient’s right** | On the left of the screen, as radiologists are used to, or on the right |
| **Smooth between voxels** | Off shows each voxel as it is stored |

A pane that is parallel to the slices of its series starts on a slice as it was acquired. Every notch
of the wheel ends on one, and so does the slider at the right edge of the pane. A click in another pane
can put the crosshair between two slices. The pane then says **between two slices**, because the picture
is a mix of both; the next notch leads to the next slice in that direction. For a series that lies at an
angle to the pane there is no acquired slice to show: the steps are then one voxel long, and the picture
is interpolated.

At the bottom left of a pane stand the window, as width (W) and center (L), and below it the value of the
image at the crosshair: Hounsfield units for a CT, the units of the scanner for an MRI.

An enlarged slice follows the crosshair: when a click in another view sets it outside of what the pane
shows, the picture moves until the crosshair can be seen.

To see oblique slices, choose **Navigate** and drag one of the circles on the crosshair.
**Straighten oblique slices** leads back. Oblique slices are always interpolated.

### The 3D view

The menu **Views** in the corner turns the model to each of its six sides, and to the surgeon’s line
of sight in common approaches such as **Pterional**, **Retrosigmoid** or **Posterior spine, prone**.
Each of them shows the whole model, with its planned paths. **Show everything** does the same without
turning it. In a **Parallel projection**, sizes do not depend on the distance.

The selected structure and the one under the pointer are named. **Names of structures** on the right, or
`Shift`+`L`, writes the names of all structures in view beside the model, each with a line to its surface.
A name says when a structure is **estimated** or **simulated**. When all names are shown, exported pictures
have them, too; reports and videos have none.

To keep a view, open the tab **Views** below and choose **Save this view**.

### Structures

Every row under **Structures** has an eye to hide the structure, its color, its name, a slider for the
opacity, and a lock. A lock belongs to the step: no tool changes the structure there, and the settings of a
tool name what it leaves as it is for that reason. Strokes of the drill, the aspirator, **Sculpt** and the
**Surface eraser** that you made before you pressed the lock are kept, and so are a region that you moved and
the angle to which you turned a flap. Double-click a name to rename the structure. The menu of a row can also
duplicate it, and mark it as **Critical structure**, so that trajectories warn about it. **Remove from this
step** takes it out of the step that you see; **Delete from the case** deletes the surface with all its
versions, for everybody. Only the owner of the case can delete a surface that was built from its images.
**Isolate** hides everything else, fiber tracts too, and brings the structure into view; **Show the others
again** leads back. **Reset the appearance** gives back the color and the opacity that the structure had at
first.

The list is ordered in groups. **Move to a group** puts a structure into another one, or into a new one
that you name. Groups belong to the case, so everybody who works on it sees them. They cannot be renamed;
move the structures instead. A group without structures is gone.

A row says what you should know about its structure:

| Mark | Meaning |
|---|---|
| Dot | A surgical step has changed or created it. This is not the anatomy of the patient. |
| **est.** | It is an estimate, or was made from one: not seen directly in the images. |
| Warning sign | The structure or fiber tract belongs to a series that is not known to be aligned with the reference series, or no series was chosen for it at the import and the series of the case do not all lie in one place. Or its mask was changed, or its series moved, after it was made or imported. Point at the sign to read which. A piece that a step has cut stays where it was cut, also when its structure is built again at another place. [Update](#change-an-earlier-step) the step then: that cuts the piece again. If an update leaves this step as it is, make the step again. |

Above the list, a line counts the structures of the step that nobody has compared with the images, or
that somebody rejected. **Review** next to it opens the mask of the first one, or the surface itself if it was
corrected by hand.

Click a structure, in the list or in the 3D view, to see its volume, its surface area and its origin
on the right. In the mode **Segment** you see the masks there instead, and **Names of structures**, **Clip
planes**, **Light** and **Units** are missing: choose another mode for them.

### Look inside

* **See through the layers**, in the menu of the list, makes skin, muscle, bone, dura and brain
  translucent. **Solid layers** leads back.
* **Clip planes** on the right cut the scene open along a plane; choose **Add** and drag the slider.
  The cut faces show the image. Nothing is removed from the structures. The drill and the aspirator do not work on
  the cut faces.
* **Image in 3D** on the right adds the slices to the 3D view, or shows the image itself as **Volume
  rendering**. A click on it sets the crosshair on what you see there.
* **Light** on the right sets how bright the surfaces are lit, and whether the light comes from the
  camera or stays above the patient’s head. Volume rendering has a light of its own.
* **Units** on the right shows volumes in mL or in cm³. The number is the same. Reports and tables are
  always in mL.

## Segmentation

![The mode Segment with colored outlines on an axial slice, and on the right the list of masks with the review of the tumor below](../frontend/public/screens/segmentation.webp)

A segmentation, or mask, says which voxels of a series belong to a structure. Surfaces, volumes and
distances are only as good as the masks behind them.

### Start an automatic segmentation

1. On the page of the case, open the tab **Segmentation** and choose a series under **Images**.
2. Read what is possible with this series. **Can be found in these images** lists structures that
   are looked for in the voxels. **Can only be estimated** lists structures that are inferred from an
   average anatomy or a geometric rule. Below them stands what has to be drawn by hand, with the reason.
3. Select what you need. Leave **Build 3D models from the result** on to get the surfaces as well.
4. Choose **Segment structures**; the button names how many. This takes up to a few minutes, and you
   can leave the page.

In the workstation, **Automatic** in the mode **Segment** does the same with the images that are
shown there.

A structure that cannot be found is left out. The result names it with the reason, on the page of the case
and in the workstation. NeurOptra does not fill the gap with generic anatomy.

### What can be found automatically

The list on the tab **Segmentation** is what counts, because it is made for your images. Without
additional models it offers this:

| Images | Found in the images | Only estimated |
|---|---|---|
| CT of the head | Skull, scalp, subcutaneous tissue, temporalis muscle, brain, ventricles | Skull base, dura |
| MRI of the head, T1 with or without contrast | Brain, ventricles; scalp if the slices are 3 mm or thinner | Hemispheres, lobes, cerebellum, brainstem; skull without its base if the slices are 3 mm or thinner |
| MRI of the head, T2 or FLAIR | Brain, ventricles | Hemispheres, lobes, cerebellum, brainstem |
| MR angiogram of the head (time of flight), slices of 2 mm or thinner, at least 3 cm of the head | Arteries | |

The dura is only estimated from a CT with slices of 2 mm or thinner.

MRI does not show bone. The skull that is estimated from a T1 is the dark layer between the scalp
and the brain, and its thickness is uncertain. Use a CT for any work on the bone.

On a CT with contrast agent, vessels next to the bone count as bone, because they are as dense. If the
images do not say whether contrast agent was given, the note at the skull tells you. On a T1 with contrast
agent, parts of a tumor that take up much of it can be missing in the mask of the brain, because they are as
bright as vessels.

An artery that is missing in the mask of an MR angiogram may still be there, and not everything in the mask is
an artery:

* The images show only blood that flows fast. Slow blood is missing, and so is clot that is not bright. That
  can be most of a large aneurysm. A note on the mask can point to a wide gray area beside a marked artery,
  but slow blood can also be there without this note.
* Arteries on the surface of the brain close to the skull are often missing. **This matters when you plan an
  opening.** Small arteries are missing, and so are most of those within about 13 mm of the skin. Parts of
  larger ones can be missing as well.
* Fat, bone marrow, the pituitary gland, veins with fast flow, bright clot and fresh bleeding can be included.
* The border of the mask is not the wall of the artery, which can lie about 1 mm further out. So a path can be
  closer to an artery than a distance says.

Choose the original time-of-flight series. A venogram, a projection (MIP) and an angiogram from which the
tissue was subtracted are refused, a venogram with the label of an arteriogram in most cases. For vessels on a
CT, veins and venous sinuses, no automatic method has proved reliable. Mark them by hand with **Region
growing** and **Threshold**.

In many T1 images with contrast agent the fat under the skin is dark, so that scalp and bone look
alike. NeurOptra then needs a second T1 of the case with bright fat, from the same examination or
registered to it. If that second T1 has thick slices, one more in another direction may be needed;
the refusal says so.

With slices thicker than 3 mm, scalp, bone and brain run into each other where the slices lie flat
on the head. Scalp and skull are then not offered, and the note at the brain says that its top can
lie several millimeters off.

Hemispheres, lobes, cerebellum and brainstem are placed with the help of an average head that is
matched with your MRI. If it fits only weakly, NeurOptra also tries the other ways in which the head could
lie. Directions can be wrong, for example, when a program that wrote a NIfTI file took LPS for RAS. If the head
clearly fits another way, brain, ventricles, scalp and skull are made where they are in the images, and the first of
their limits says by how much the head lies turned. Its parts are refused then, because the image can be mirrored as
well, and nothing in a head tells its left from its right. Do not plan on such a series: every marker of the views is
wrong in it. Correct the directions in the file, or upload the original DICOM files.

If the average head fits no way well, the parts are refused as well, and the other masks ask you, as the first of their
limits, to check that front, back, top and bottom of the image are where its markers say. If they are, outline the
parts by hand. If the average head does not fit at all, nothing is made from that series.

Tumor, edema, vessels other than these arteries, cranial nerves and all structures of the spine have to be
drawn or imported, and fiber tracts imported. The person who runs your server can add trained models that find more;
NeurOptra comes without any.

A **Functional area**, for speech or movement, comes from an activation map: show the map on the left, make a new
segmentation with this structure, and choose **Threshold**. Then build the surface. It is critical from the start,
so paths are compared with it. NeurOptra does not calculate activation maps.

Nothing can be found automatically on a series with fewer than 10 slices, with slices more than 7 mm
apart, with several images over time or in several directions, or with less than 6 cm of the body in one
direction. For an MR angiogram, 3 cm are enough. A CT needs Hounsfield units.

### Draw by hand

1. In the workstation, choose the mode **Segment**, and on the left the series on which the
   structure is seen best.
2. Choose **New** on the right, then the **Structure**, and **Create**. To correct a mask that
   exists, select it in the list instead.
3. Draw on the slices:

   | Tool | Key | How it works |
   |---|---|---|
   | **Brush** | `B` | Paints voxels. `Ctrl` removes instead, `Alt` and the wheel change the size. |
   | **Eraser** | `E` | Removes voxels |
   | **Freehand contour** | `C` | Draw around a region; the inside is filled on this slice. `Ctrl` removes it instead. |
   | **Polygon** | `G` | Click the corners. A double-click or `Enter` fills the region, `Backspace` deletes the last corner. |
   | **Region growing** | `R` | Click a voxel: connected voxels with similar intensity are added. **Tolerance** and **Stay within** limit how far it goes. The tolerance is in HU on a CT, and a share of the range of values on other images. |

4. Go through the slices in the other two planes and correct what you see there.
5. Choose **Build surface** to see the structure in 3D.

A voxel belongs to a contour, a polygon or a stroke when its center lies inside. These settings on the right
save much work. **Across slices** lets the brush paint in depth, while **This slice** paints what the slice
shows. That is one layer of voxels, or, where the slice lies at an angle to the image, the visible strip of
every layer it cuts. **Only values in a range** makes it take only voxels of a certain brightness, for example
those that enhance. The values are those of the image the mask belongs to, also while you look at another one,
and each image keeps its own range. **Leave other masks untouched** makes it leave out voxels that belong to
another mask of the same image, as long as that one is shown. Without it, masks can overlap.

At most 32 masks of one image are drawn at the same time. A mask marked **Not shown** appears when
you hide another one.

### Change a whole mask

**Refine** on the right works on the selected mask:

| Function | What it does |
|---|---|
| Threshold | **Replace** takes all voxels with values in the range. **Keep only in range** removes the others from the mask. On a CT the range begins at 150 HU, which finds bone and contrast agent. |
| **Grow**, **Shrink** | Moves the border outward or inward by the given distance |
| Smooth surface | Evens out steps between the slices. Everything thinner than about one and a half times the width disappears, and rounded surfaces lose a little, so the volume gets slightly smaller. The message says how much was added and removed, and whether a separate part is gone; undo brings it back. |
| Largest parts | Keeps only the largest separate parts and removes specks |
| Part at the crosshair | **Keep** leaves only the separate part that the crosshair is in, **Remove** takes that part away |
| Enclosed holes | Fills holes inside the mask |
| Interpolate slices | Outline a structure on every few slices, then let the slices in between be filled. The slices on screen have to show whole layers of the image. If the image lies at an angle to them, choose **Align slices** first and outline on the aligned slices. Erase what you outlined before that: NeurOptra does not fill between outlines drawn on tilted slices, and says so. |
| Combine with another mask | **Add**, **Subtract** or **Overlap only**. Masks of other images are offered as well when both images are aligned with the reference series; their voxels are then taken over by the nearest voxel. |

### Review every result

Every mask starts as **Unreviewed**. Go through the slices and compare the outline with the image,
especially at the borders to neighboring structures. Then choose **Approve** or **Reject**, in the
workstation or on the tab **Segmentation**.

Any change to the voxels sets a mask back to **Unreviewed**, because the approval was given for
something else. The approval also counts for the surface that was built from the mask, as long as both are called
the same structure; otherwise the surface says **Approved as another structure**. Some results carry a note, for example that the mask consists of separate pieces or
reaches the edge of the image. Such a note points to a likely problem. A result without one can
still be wrong.

### Go back to an earlier version

Masks are saved by themselves, and every saved change is a new version. Open **Versions** and choose
**Restore** to return to an earlier one. It becomes the newest version, so nothing is lost.

If somebody else changed the same mask while you edited it, or you did so in another window, your
edits are not stored over that version. They stay in the window until you decide:

* **Keep as new segmentation** makes a copy whose newest version is yours. It keeps the method and the limits
  of the first one, also when that was deleted. The other version stays where it is.
* **Discard edits** drops yours and loads the stored version.

You get the same choice when the segmentation was deleted elsewhere or is no longer shared with you.
**Keep as new segmentation** then makes a new one from your edits, as long as the case is still shared with you,
and **Discard edits** takes the segmentation out of the list.

While a restored version is loading, the mask takes no strokes.

**Approve**, **Reject**, **Restore**, **Build surface** and **Duplicate** wait until your edits are
stored. An approval counts for the version that you see, and is refused if there is a newer one.

## Surfaces

### Build a surface

An automatic segmentation builds the surfaces if you let it. Otherwise choose **Build surface**
below the selected mask in the mode **Segment**, or **Build 3D model** in the menu of the mask on
the page of the case.

**Smoothing** decides how much of the voxel steps remains visible: **None** keeps them, **Light**
and **Standard** round them off. The workstation starts with **Light**; the automatic segmentation and the
page of the case use **Standard**. With every setting the surface stays within 0.6 of the longest voxel
edge: 0.6 mm for voxels of 1 mm, 1.8 mm for slices of 3 mm. If that is not possible, the model says so
on the page of the case, on the tab **Models** under **Know before you use it**.

When a mask changes or its series is moved, its surface no longer matches and is marked as outdated. **Update
surface** in the workstation, or **Rebuild 3D model** on the page of the case, builds it again. For a surface that
still matches, the button in the workstation is called **Build again**, for example to try another smoothing, or
**Build again without corrections** if it was corrected by hand. The plan that is open takes over the new surface if
it showed the one before, also when somebody else built or corrected it. If a step that shows the structure as
reconstructed has it locked, the plan goes on showing the earlier surface, and a message says so: unlock the structure
there and choose **Use the current surface**. A lock cannot hold a surface that lies where its series lay before it
was moved. So if that happened in between, all steps show the new one, and a message says that. Other plans keep the
one that they show. A surface that is built again contains nothing that was corrected by hand on the one before.
NeurOptra says so when it takes the place of such a version, and the corrected version stays in the list of versions.

An imported surface or fiber tract is marked as well when the series it belongs to has been moved since.
Import it again then. Surfaces and fiber tracts are marked **Not aligned** if their series is not aligned with
the reference series, or if the files do not say whether it is. This mark stays until a registration of the
series has been accepted, even if the images fit without one. Imported surfaces and fiber tracts keep both
marks when the series is deleted. If no series was chosen for them at the import, they are marked **Not
aligned**, unless all series of the case lay in one place then. Files that were imported before any images get
this mark once the case has series that do not all lie in one place, and lose it when the others are deleted. Import
such files again and choose the series that they belong to. Files without a series can lie in the wrong place even if
they are not marked.

### Import a surface

Upload the file on the tab **Imaging**. Surface files rarely say which unit and which axes they use.
If a file says nothing, NeurOptra assumes millimeters and LPS, as 3D Slicer does. Set both in the
upload options if you know better. GLTF and GLB are read as the format prescribes, in meters and with the head
up, whatever you set there. A model that would be more than 3 m large that way is read in millimeters, in the
coordinates that you set, and a note says so.

Check an imported surface against the images before you use it. If it is turned by 180 degrees, it
was written in the other coordinate system: delete it and import it with the other setting.

A file whose points lie more than a kilometer away, or are no numbers, is refused. A wrong unit is a common
reason. Export GLTF and GLB without compression. Closed parts that face inward are turned outward, and a
note says so; cavities stay cavities. If a surface has very many such parts, NeurOptra does not find out
which are cavities, and a note says that its volume may be wrong.

A surface that NeurOptra has exported as estimated, edited or simulated keeps that word in its name when it
comes back, because nothing else in the case would say it. If a file of NeurOptra does not say how its surfaces
were made, or says that nobody knows it, a note says that they may be estimated.

### Check a surface against the images

Set **Outlines of surfaces** to **All** and scroll through the slices. Where an outline leaves the
border that you see in the image, the surface is wrong. Correct the mask and update the surface, or
correct the surface itself.

A surface is reviewed together with the mask that it was built from. If somebody corrects the surface itself
after that, it counts as **Changed since it was approved**, and the lists and reports say that nobody has
reviewed it. Compare it with the images again and choose **Approve this surface** under **Review** on the
right. This approves the version on your screen; if somebody has changed the surface in the meantime, the
approval is refused. **Withdraw approval** takes it back. A surface that is out of date cannot be approved, and
neither can one that the step shows changed or moved.

### Correct a surface

The mode **Edit model** changes the surface directly:

| Tool | Key | What it does |
|---|---|---|
| **Select** | `S` | Selects whole structures, or vertices, edges and faces by brush, lasso, polygon or box |
| **Sculpt** | `K` | Shapes the surface with a brush: push and pull, inflate, flatten, smooth, grab, pinch |
| **Cut** | `X` | Cuts with a plane, a freehand line or a shape. You see both parts before anything changes. |
| **Surface eraser** | | Deletes the triangles under the brush and leaves an open surface |
| **Transform** | `M` | Moves, turns or scales a structure or the selected region along the anatomical axes |

More is in the panel on the right:

| Section | What it is for |
|---|---|
| **Selected region** | Extrude, separate or delete the part that you selected |
| **Repair and optimize** | Check the surface, close holes, smooth, and change the number of triangles |
| **Separate and combine** | Split loose parts; unite, subtract or intersect two structures, hidden ones too; merge two structures without joining them; turn the surface into a mask |
| **Versions** | Compare the shown version with another one, or go back to it |

Repairing, making watertight, smoothing, simplifying, remeshing and subdividing say how far the surface has
moved. They warn when that is more than 1 mm, or when the volume changes by more than 5%. An open structure is
measured as if its openings were closed; a sheet has no volume. Sizes of brushes, distances and tolerances are
millimeters in the case, also for a structure that you scaled.

* A change is written to the step in which you started the tool, a cut to the step in which you
  previewed it. If the structure changed in the meantime, the tool says so and changes nothing. Start
  it again.
* Every calculation can be stopped, also those of the surgical tools: choose **Stop** in the note at the
  top of the views. The button is there while something is being calculated. Stopping changes nothing, and
  strokes of the drill or the aspirator that you made meanwhile are kept.
  Loading, saving and work of the server, such as making a mask, cannot be stopped. After 10 minutes
  without an answer the geometry engine is started again, and the tool says so.
* **Merge** puts two structures into one without joining their surfaces. Solids that overlap are not merged,
  because each would keep its surface inside the other. Neither are solids that meet where a cavity reaches out
  of one of them, because that space would be missing from the volume. The message then offers **Unite**, which
  leaves one structure. The button **Unite** in the panel keeps the second structure. A structure with a part
  that is inside out has to be repaired first.
* Two structures are neither merged nor united, subtracted or intersected while only one of them is in the right
  place. The series of the other one was moved after its surface was made, or is not aligned. The message says
  which one that is and what to do. Otherwise, nothing would show that a part of the result lies elsewhere. Two
  structures of one series fit together wherever that lies, but not if only one of them was made before it was
  moved. If nothing confirms the place of one of them, such as an implant that was imported without a series, or
  if the two belong to different series that are not aligned, the tool asks first.
* **Repair** never opens a closed surface. Where it would have to, it leaves the surface as it is and says so.
  The message counts loose pieces that were removed, and says how far the rest of the surface moved.
* **Rebuild closed** makes a surface watertight. It says how far the new surface over an opening lies from the
  old one, when that is 0.05 mm or more. That surface is interpolated; it is not anatomy. Separate parts that
  enclose no volume, that are smaller than the grid or that lie inside another part are left out. The message
  counts them, and the distance does not include them. Use it as well when a tool refuses to cut a surface
  because it runs through itself there. Strong smoothing of thin bone can cause that.
* A mask made from a surface belongs to one of the images, and the message names it with the size of its
  voxels. It warns when they are more than twice as large as those of the reference series. A mask made from a
  structure that you moved lies where the step shows the structure. It is marked as made from a simulated surface.

### Original, edited and simulated surfaces

The first surface built from a mask is the original. It is never overwritten. A correction in the
mode **Edit model** makes a new version with the label **Edited**. It applies to every step that
shows the structure as reconstructed. As long as one of these steps has the structure locked, it cannot be
corrected, and NeurOptra names that step.

Moving a structure, dividing it, and merging or uniting it with another one are different. They belong to the
step in which you do them and count as **Simulated**, because the anatomy of the patient does not look like
that. In the first step they open a new one. Where a step shows a structure changed or moved, the tools of
**Edit model** change it in that step only, and this counts as **Simulated** as well. So does **Subtract** or
**Intersect** with a second structure that is simulated or was moved: its shape comes from the plan and not from
the images.

Under **Versions**, **Compare** shows in colors where two versions differ, and **Use** makes an
earlier one the current one. A simulated version goes only into the step that you see, or into a new one after
the first step. A step that shows a simulated shape goes on showing it; **Use here** puts the
reconstruction into that step.

The owner of a case can keep a surface as it is: **Only the owner may change this surface** on the right.
Others who may edit the case can still use it in their plans, and simulated steps can change it there. Its
name, its color, its versions and the surface itself stay as they are, and nobody else can delete the mask it was
built from. If the owner turns this on while you
correct the surface, your correction cannot be stored in the case, and you are asked: **Keep it in this plan only**
keeps your shape in this plan, where it counts as simulated and not as the reconstruction, and no other plan gets
it. **Discard my correction** shows the surface of the case. Everything else in your plan is stored as soon as you
have chosen. A correction that is stored already stays in the case when you undo it. A
message says so, and your plan goes on showing the surface from before it. The lock in the list of structures
is something else: it belongs to a step of the plan, and holds for everybody.

Volume is only defined for a closed surface. If a surface has holes, NeurOptra shows no volume
instead of a wrong one. **Fill holes** closes them. The outline of a flat sheet is no hole: **Thicken** gives a
sheet a volume. A small loose piece with a rim of its own beside a closed surface takes away the volume too.
**Repair** removes such pieces, and says how many there were and how large their area was. If parts of a closed
surface share edges, only the panel on the right gives a volume. Reports, exports, the comparison of plans and
the tab **Models** give none; **Rebuild closed** makes one surface of such parts. Lines below the figures say
what limits them, for example how far an edited surface lies from the original, or that parts overlap.

The volume is the space inside the surface, so what several of its parts share counts once. **Check surface**
names parts and cavities that overlap, and parts that are inside out. Those subtract from the volume until
**Repair** turns them. A cavity that lies largely outside of its solid looks the same, so **Check surface**
names both possibilities. Use **Repair** only if it is a part, because it turns a cavity into a part.
**Repair** never opens a closed surface; what it would open stays as it was. **Rebuild closed** makes one solid
of overlapping parts, and it removes places where a surface runs through itself, which **Repair** only names. The
area includes the walls that lie inside where parts overlap or touch. If the original or the present surface has
such walls, no change of the area is shown, and no change of the volume below 0.1%.

## Simulate a cranial operation

![The mode Surgery: a flap of scalp is folded down and a bone flap is lifted from the skull, with the settings of the craniotomy on the right](../frontend/public/screens/craniotomy.webp)

In the mode **Surgery** you try out an operation on the model, layer by layer, from the skin to the
target. Every action changes a copy that belongs to the plan. The anatomy of the patient stays as it
was reconstructed.

A tool needs a surface to work on: without a model of the skin there is no skin to cut. Build
missing surfaces first; see [Segmentation](#segmentation).

### A complete example

The example uses the cranial sample case. The order is the same in a case of your own.

1. Open the workstation, choose the mode **Surgery**, and choose **Four panes** in the menu
   **Layout**.
2. Plan the path. Press `T`. On the axial slice, click the skin where you want to go in, and then
   the tumor. On the right, choose **Target tumor center**. **Nearby structures** lists how close
   the path comes to vessels, nerves and other structures.
3. Cut the skin. Choose **Large 3D** in the menu **Layout**, and **Pterional, right** in the menu
   **Views** in the corner of the 3D view, so that the path points at you. Then choose **Skin
   incision**. The shape **Horseshoe** is set already. Click the skin where the path enters it, and
   choose **Cut and reflect** on the right. The skin turns down as a flap. The timeline has a new
   step, which records the length of the incision and the area of the flap.
4. Detach the muscle. Choose **Muscle**, draw a line across the lower part of the temporalis muscle,
   and choose **Detach and reflect**.
5. Open the bone. Choose **Craniotomy** and click the skull where the path enters it. An outline
   with two burr holes appears. Drag its points, or change **Width** and **Height** on the right.
   Then choose **Cut bone flap**.
6. Open the dura. Choose **Dura**, click the dura in the middle of the bone opening, and choose
   **Open dura**.
7. Make a way through the brain. Choose **Corridor**. It follows the path from step 2. Set the
   **Diameter** and choose **Open corridor**.
8. Remove the tumor. Choose **Resect**, change **Aspirator** on the right to **What the corridor
   reaches**, and choose **Remove from Tumor**. **Extent of resection**, further down on the right,
   compares what is left with the original volume. With a corridor of 18 mm, more than half of this
   tumor remains.
9. Go through the operation with `←` and `→`, or play it with `Space`.

`Ctrl`+`Z` takes back one action at a time. To see what another approach would give, go on with
[Alternatives](#alternatives).

### Place an opening

**Skin incision**, **Muscle**, **Craniotomy** and **Dura** work in the same way:

1. Choose the tool, then a shape on the right.
2. Click on the structure to place the shape. The line at the bottom of the screen says where to
   click. With **Draw freehand**, draw the line, or click its points one by one; `Backspace` deletes
   the last point.
3. Drag the points of the outline, or change its size and rotation on the right. `Alt` and the wheel
   change the size as well.
4. Press `Enter`, or choose the button on the right, to cut. `Esc` drops the outline.

While a tool is active, the layers above its target turn translucent. **Not exposed yet** names the
layers that still cover the outline, and how much of it they hide. A reflected flap counts as well
when it hangs over the outline. This is a hint and not a barrier: you can cut all the same.

Where the structure is open already, you can click into the opening all the same. The outline then lies at the
level of the edge around it, as long as there is an edge on most sides within about 60 mm, and only what is still
closed is cut. So a craniotomy becomes larger with a click into its middle, and an incision longer from its end or
from inside the wound. In a wider opening nothing is placed, and a message says so. Burr holes that would lie over
an opening are left out. Other bone or dura that lies deeper below an earlier opening, such as the sphenoid wing or
a fragment that was pressed in, is not cut, and the step says that it stays.

| Tool | What you can choose |
|---|---|
| **Skin incision** | A common incision, its size, whether a flap is reflected and how far, and whether the muscle goes with it. An incision without a flap can be held open: **Held open by** sets how far its edges are drawn apart. |
| **Muscle** | **Detach and reflect**: draw a line across the lower part of the muscle, where the flap stays attached. The technique can be submuscular, interfascial or subfascial. **Cut along a line** only divides the muscle, along its fibers or from edge to edge. |
| **Craniotomy** | Shape and size of the bone flap, burr holes, the width of the saw cut, and whether the flap is lifted, taken away or left in place |
| **Dura** | A C-shaped flap, a straight cut with two flaps, a cruciate cut, or a round excision |

Each skin incision has its own point of reference:

| Incision | Where to click |
|---|---|
| **Linear**, **Curvilinear**, **S-shaped** | The middle of the incision |
| **Horseshoe** | The middle of the area to expose |
| **Pterional**, **Question mark** | Just in front of the ear, at the root of the zygoma |
| **Bicoronal** | The top of the head, in the midline |
| **Retrosigmoid** | Two finger widths behind the ear |
| **Midline** | The middle of the incision, in the midline of the back |

The shapes are starting points to adjust, not recommendations. To turn a flap farther back or to
close it again, select it and change **Turned back by** on the right. The fold changes the volume and the surface
of a flap, so the panel, the report and the table give both as they were before folding, or **as folded** when another
tool has changed the folded flap. Such a flap cannot be turned again, because it would lose that change: undo the change, turn the flap,
and then make the change. **Reflect a flap along the last incision** is offered only when that line goes around an
area and is not held open.

Holding a wound open is geometry only: the tissue beside it is pushed together, and its volume falls. A wound
cannot be held open wider than its line is long. Where the line runs at an angle to the way its edges are
drawn apart, as in an S-shaped incision, the wound stays narrower. If more than a tenth of the width is
missing in the middle of the line, the step and the report give the width there as **Held open square to the
line**.

To leave a cuff of muscle on the bone, cut from one edge of the muscle to the other first, alone or together
with the skin, and detach it then: what the cut has separated from the base stays on the bone. Where the line
ends short of an edge, a bridge remains, the whole muscle is reflected, and a message says that nothing stays on
the bone as a cuff.

The interfascial and the subfascial technique turn a superficial layer of the muscle back together with the
scalp flap that lay over most of it. Without such a flap the layer turns about the line, and the message says which of
the two was done. Fascia and fat pad are too thin for routine images, so the thickness of this layer is a value
that you set, and not measured.

The thickness of a layer is the mean of what the step cuts, without what an earlier opening has taken out. It is
given only where the surface shows where the layer ends.

Routine images do not show the dura, so it has to be created first: automatically from a CT as an
estimated layer, if its slices are 2 mm or thinner, or by hand.

### Drill bone

Hold the **Drill** (`B`) on the bone; if you keep still, it goes deeper. It removes only the first wall of bone
on your line of sight: once it is through, it stops, and the line at the bottom says so. Bone that follows within
8 mm counts as the same wall, so the drill goes on through it, for example through both walls of an air cell or
of a shallow sinus. To drill what lies behind a wider gap, such as the far side of the skull, add a step first.
Where an earlier step has made an opening, let go and press again to go on behind it. The shape of the burr, its
diameter and a depth limit are on the right. Choose there what you are drilling, for example **Sphenoid wing** or
**Mastoidectomy**: the name goes into the step and the report, together with the removed volume.

The depth limit counts in the 3D view, along your line of sight, from the surface as it was before you
drilled; with 0 the drill goes on until it is through. No place of the pit gets deeper than the limit, so a wall that is
thicker is not opened. All of the burr counts, also its body: at the edge of an opening, on a slope or with a wide burr,
the drill can stop before the middle of the pit has reached the limit. A smaller burr gets farther there. In a pit that
an earlier step drilled at another slant, single places under its rim can get up to about 0.6 mm deeper than the limit.
Parts of the bone that overlap count as one bone. The limit does not apply on a slice, where the drill cuts wherever you
hold it.

On the cut face that a clip plane makes, the drill removes nothing, and the line at the bottom says so. Turn the plane
off or move it to drill there. While a surface is still loading, drill and aspirator wait for it. If the surface of a
bone from before drilling cannot be loaded, the drill does not cut that bone in the 3D view, and the line at the bottom
says so: hold it there to try again. Other bones can be drilled meanwhile.

With **All bone** the drill cuts nothing else, and it does not warn you about what lies behind the
bone: watch the slices. With **Selected** it cuts the structure that you have selected, whatever that is; the
panel warns when it is not bone, and the step and the report name that structure. The aspirator works in the
same way, but without a warning.

### Corridor and resection

A **Corridor** follows a trajectory, so place that first. It runs along the approach that you have selected, never
along an electrode or a screw. **Corticectomy** removes the brain inside
the corridor. **Retraction** opens a narrow slit and pushes the tissue around it aside. What the slit
takes is counted in the step, in the report and in the comparison of plans. Where the path bends, a retraction can
leave tissue in the corridor, and a message says how much. Vessels, nerves, fluid spaces and functional areas in the
retracted brain move with it if they are shown and not locked. Everything else stays where it is, such as a tumor, the
dura and fiber tracts. Vessels and nerves inside the corridor are never cut. The figures for brain and edema leave out
the place of a tumor and of its cavity.

**Resect** (`R`) removes tumor in one of four ways:

| Choice | What it does |
|---|---|
| **Aspirator** | Removes tumor under the tip while you hold it there. In the 3D view it stops in front of a gap of more than 8 mm that was there before you pressed, and the line at the bottom says so: let go and press again to remove what lies behind it. It does not work on the cut face of a clip plane |
| **Debulk from inside** | Hollows the tumor out and leaves a rim. It is measured from the border that the tumor had before anything was taken out. If the tumor was moved by hand after it was hollowed out, the rim is left beside the hollow as well, and a message says so |
| **What the corridor reaches** | Removes the part of the tumor that lies inside the corridor. With a wide one this can be all of it |
| **Remove completely** | Removes the whole segmented tumor |

What is removed is also cut out of brain and edema that are shown and not locked. A structure of which
nothing is left goes out of the step. Where structures overlap, the shared tissue counts once.

The border of the tumor is the one that was segmented. **Extent of resection** compares the residual volume
with the original one, which is that of the first step. It reads “> 99%” as long as something is left, and
“< 1%” when less than that was removed. It describes this simulation, not what can be achieved in a patient.

Resizing a tumor by hand is no resection: both volumes are given in the size that was reconstructed, and a
line below them says so. Tumors that you merge count as one, under the names of all. A part that was separated
from a tumor counts as left until you hide it or take it out of the step. A copy of a tumor does not count.
Neither does a model of a simulated surface beside reconstructed tumors, and a line says so.

No residual volume and no extent are given if nothing tells how much of a tumor is left. A line says why:

* Another structure was joined with the tumor.
* Part of the tumor is shown twice, for example after **Unite** in the panel, which keeps the second tumor.
  Take that one out of the step: the figures are then those of both, unless the two overlapped.
* The tumor was taken out of the step, but another surface of the step has it as well, or had it when the step
  began.
* Parts were joined that overlap, or that differ in size because they were resized by hand.
* Some of the tumor is in no structure of the step, and no operation up to this step has taken it out. This
  happens when the step that removed it was deleted, or when an earlier version of a surface was put into the
  step. It also happens when a surface was exchanged by hand in a step, and the step before it was changed or
  deleted since.
* The structure was not marked as a tumor when it was operated on.
* A surface was stored without a record of what it is made of.

An open surface has no volume. If that of the tumor is open, for example after **Surface eraser**, the residual
volume and the extent are missing until you close it with **Fill holes**, and a line says so. If a surface that the
figures need cannot be loaded or measured, a line names the tumor and the reason. **Try again** loads it again.

**Distance to critical structures** on the right lists how far the tumor, what is left of it and the
cavity are from each critical structure and each fiber tract, shown or hidden, measured between the
surfaces as the step places them. “Touches” means that the surfaces touch or cross. For a tract, it
says how many of its fibers pass through or, if none does, how many come within 5 mm. Click a row to see the closest
point.

If one of the two surfaces is open, the row says **open surface** beside the number and is never green: nobody can
tell what lies inside an open surface. If one of the two is not known to be aligned, the row says **not aligned**
before the number and is never green either, unless both belong to the same series. If the series of one of them was
moved after that one was made or imported, the row says **out of date** there and is not green, also when the case has
a newer surface by now and the plan still shows this one. The row does not tell when only a mask was changed since, or
when the plan keeps an earlier surface than the case has by now. Both have a warning sign in the list of structures:
update the surface, or use the current one as in [Change an earlier step](#change-an-earlier-step), before you rely on
the distance.
Structures that were not segmented but fitted carry the mark **Estimated**. **Keep in this step** adds the distance to
the measurements, and so to the report. Its name says what the row says, and also when only a part of the fibers was
analyzed.

### Measure what is exposed

1. Turn the 3D view to the direction in which you would look.
2. Open **Exposure** on the right, choose the structure that you want to reach, and then **From this
   view**.

You see how much of the target is visible, the widest and the narrowest working angle, and what is in the way.
Every structure that is shown blocks the view, even a translucent one. **Keep in this step** adds the visible
area and the narrowest angle to the step. The numbers hold for the direction you measured from: once you turn
the view or change the step, they fade and cannot be kept any more. Choose **From this view** again.
An exposure that you have kept is marked as out of date, in reports too, once something that can be in the way was moved,
changed, hidden or shown.

## Trajectories and electrodes

### Plan and check a trajectory

1. Choose **Trajectory** (`T`), click the entry point, then the target. Slices are more exact than
   the 3D view.
2. Drag the points to adjust the path, or set them to the crosshair on the right. On a slice, a point
   moves in the plane of the slice and keeps its distance from it. A hollow dot stands for a point that
   lies in front of the slice or behind it; to bring it into the slice, set it to the crosshair. Where a slice
   shows entry and target in one place, the point that lies in the slice or next to it moves.
   **Target tumor center** moves the target into the middle of the selected tumor, or of the one nearest
   to the present target, where the step shows it. **Add bend** makes a path that is not straight.
3. Under **Corridor**, give the path the width of a tube, or of a cone for a microscope.

The panel on the right then shows the length of the path and its angles to the sagittal, coronal and
axial plane. **From outside** says what lies on the straight line in front of the entry point, and
would block a microscope or a straight instrument. Only what the step shows counts there.

**Nearby structures** lists the smallest distance between the wall of the corridor and each surface, and
which structures the path crosses. The corridor starts in front of the entry, as **Open corridor** opens it: 1.5 times its radius there, but at least 6 mm.
What it meets there counts as well. The list warns when the path cuts into a critical structure.
Vessels, ventricles, fiber tracts, the brainstem, nerves, functional areas, and the spinal cord and canal are
marked as critical from the start; you can change this in the menu of each structure. Critical structures and
fiber tracts are compared also while they are hidden, and **open surface**, **Estimated**, **Not aligned** and
**Out of date** mean the same as above. For a tract, the list says how many of its fibers pass through the
corridor. Of a large tract at most 20,000 fibers are analyzed, and the panel says so. What could not be compared
is named under **Not checked**: the margins then say nothing about it. **Not part of the model** names important
structures that the case does not have at all. While the path is being measured again, the figures of before
stay in the list and are dimmed.

**Keep in this step** adds a margin to the measurements, and so to the report and to the table of
measurements. Its name also says what the list says about the structure. If the path or the anatomy changes
later, or a structure is moved, the kept margin is called out of date in the panel, in the report and in the
table, and **Update** in the panel gives it the present figure; a name that you gave it stays. If only the
path or the structure was renamed, or the list says something else about the structure now, the panel says so,
and **Update** puts the present words into the margin. A margin to a structure that is no longer in the step,
or that is hidden and not marked as critical, cannot be updated. The panel names it: show the structure, or
delete the measurement. A report has only the margins that were kept. They stand below their path, with a cut
or a crossing as a warning, and a path without an up-to-date margin is named.

The 3D view draws the smallest margins of the selected path to critical structures as dashed lines,
from the wall of the corridor or implant to the structure, in the colors of the list. A label also says what
limits its figure: an open surface, an estimated structure, a place in doubt, or how many of the fibers were
analyzed. The lines appear once the analysis has finished, and only for the step that is open.

**Views along the path** shows what a probe, a microscope or an endoscope would see from there.

Only structures that exist as a model can be checked. Brain shift and the inaccuracy of the images
and of the registration are not part of the distances.

If a step has several trajectories, **Compare trajectories** lists the length, the smallest margin and the
conflicts of each. It says **open surface** where a critical structure is not closed, and **place in doubt**
where a critical structure or a fiber tract is **Not aligned** or **Out of date**. Mark the best one with the
star, **Mark as preferred**; a step has one at most. The comparison of plans shows its length if the last step
has this mark. If you delete a trajectory, the margins that were kept for it are deleted with it. Undo brings
both back.

### Depth electrodes

An **Electrode** is placed like a trajectory. On the right you set its **Diameter**, the number of
**Contacts**, their length and the gap between them.

For functional targets, use **AC–PC coordinates**, which appear on the right together with an
electrode. Choose **Set** and click the anterior commissure, then the posterior commissure, then any
other point in the midline, each on a slice. NeurOptra then shows the crosshair and the target of
the electrode in millimeters from the midcommissural point.

## Simulate a spinal operation

The tools for the spine appear in cases whose region is the cervical, thoracic or lumbar spine. To
practice, use the spine sample case. It has an intradural tumor at L2, and each vertebra is a
structure of its own.

### Open the spinal canal

1. In the mode **Surgery**, choose **Laminectomy**, then the procedure on the right:

   | Procedure | What it does |
   |---|---|
   | **Laminectomy** | Removes the spinous process and both laminae of a vertebra |
   | **Hemilaminectomy** | Removes the lamina of one side |
   | **Laminotomy** | Cuts a small window into one lamina |
   | **Laminoplasty** | Opens the laminae like a door on one side |
   | **Facetectomy** | Removes the facet joint of one side |

2. Click a lamina or spinous process at the level you want. A box shows the opening, aligned with
   the spinal canal there. **Level** names the vertebra you clicked.
3. Adjust the box with its handles, or change **Width**, **Height** and **Depth** on the right.
4. Choose **Remove bone**, or **Open laminae** for a laminoplasty.
5. Choose **Dura**, click the dural sac in the opening, and choose **Open dura**. In the spine, a
   straight cut with two flaps is set from the start.
6. Remove the tumor with **Resect**, as in the head.

If each vertebra is a structure of its own, laminectomy, hemilaminectomy and laminoplasty take the
whole arch of the one you click. Turn on **Also cut neighboring levels** to cut everything inside
the box. If the spinal canal is not segmented, check the direction of the opening on the slices.

### Measure the canal

Place the crosshair at the level you want, open **Spinal canal** on the right, and choose **Measure
at the crosshair**. You see the cross-section, the size from front to back and from side to side,
and how much of it cord and lesion take up. The canal is always measured as it was
reconstructed, so opening bone or dura does not change its size. Measure before and after the resection to see
how much less of it the lesion takes up.

### Pedicle screws

1. With **Navigate**, click the pedicle on the coronal slice. The axial slice now runs through it.
   Click the axial slice and press `Z` to enlarge it.
2. Choose **Pedicle screw**, click the entry point on the bone, then a point along the pedicle.
3. Set **Diameter** and **Length** on the right.

The shaft is checked against the model of the bone and of the canal:

| Result | What it means |
|---|---|
| **The shaft stays within the bone.** | No breach was found. |
| **Breach** | How far the shaft leaves the bone, in which direction, and at what depth |
| **Enters the canal** | The shaft reaches into the canal, the dural sac or a nerve. The depth is given only while the axis of the screw stays outside. When the axis runs inside, or the shaft takes up the whole thickness of the structure, the panel says that the screw passes through it, and when only the tip reaches in, it says that. A screw that ends in front of the canal does not enter it. |
| **Leaves the vertebra in front** | The tip is outside of the bone. |
| **Gertzbein–Robbins grade** | A: no breach. B: less than 2 mm. C: 2 to 4 mm. D: 4 to 6 mm. E: more. Judged along the whole shaft, not only in the pedicle |

The check compares shapes. It says nothing about bone quality, hold, or whether a screw of this size
is suitable. Without a closed surface of the bone, no breach can be found.

## Steps, plans and alternatives

![A plan with a timeline of six steps below the 3D view, up to the resection of the tumor](../frontend/public/screens/timeline.webp)

### Steps

The first step keeps the anatomy as it was reconstructed. In a plan that was made with an earlier version of
NeurOptra, it stays as it was stored. Surgery begins in a second one, and each further kind of work, such as
the craniotomy after the skin incision, starts another. Anything else that is simulated opens a step of its
own as well when you do it in the first one, such as moving, dividing or merging a structure. That step is
named after the change, for example **Move Tumor**. Corrections of a surface stay in the first step. **Add
step** adds a step yourself. If you turn off **New step for each kind of surgery** in its menu, further kinds
of work stay in the step that is open. The menu of a step can rename, duplicate, move and delete it. **Use
current view** sets the direction from which the step is shown. Each step has room for notes, which appear in
the report.

Click a step to go to it, or use `←` and `→`. `Space` plays all steps. On a narrow screen, the
button **Details** beside the steps opens the notes and what is out of date.

### Change an earlier step

You can go back to any step and work there. The later steps are then marked as out of date. So are steps that
were made from a surface, as soon as another one takes its place in the plan.
**Update** repeats their operations on the changed anatomy, so there is no need to do them again. A
flap that you turned by hand keeps its angle, and a structure that you moved stays where you put it. If an operation
cannot be repeated, no step is updated, and the message names the operation and its step: move that step, or delete
it and make it again, then update. A flap that was changed in one step and turned further in a later one would lose
that change: undo the change, or delete the later step and leave the flap as it is, then update.

Work that cannot be repeated, such as sculpting or cutting a structure apart, is left as it is, and
NeurOptra names these steps. Look at all later steps again afterwards. If you delete the step of an incision,
the flap that was reflected along it makes the cut itself at the update.

A plan that is open takes over what is built again or corrected in the case, also by somebody else, unless it already
showed an earlier surface than the case had. A plan that was not open then keeps the surface that it began with. So
does an open one in which a step that shows the structure as reconstructed has it locked, unless the series was moved
in between: then all steps show the new surface, and a message says so. An earlier surface has a warning sign in the
list of structures, and the panel on the right says more when you select it. **Use the current surface** there, or for
a tumor under **Extent of resection**, puts the newer one into the plan. If a step that shows the old one has the
structure locked, unlock it there first. The steps made from the old one are then out of date. You can undo this.

If the series was moved in between, the surface that the plan keeps lies where the series lay before. What the steps
have cut from it has the warning sign as well then, and distances and margins to these say **out of date**. Use the
current surface of every structure of that series: otherwise they do not fit each other. Then update the steps: that
cuts the pieces again. What an update leaves as it is, such as a copy that you have made, keeps its warning sign.

### Alternatives

1. Open the menu of the step after which the other approach would begin, and choose **New
   alternative from here**. A new plan with the steps up to this one opens; the first plan stays as
   it is.
2. Do the rest of the operation in the other way.
3. Open the tab **Plans** below the views. It compares the figures of all plans: length of the
   incision, area of the bone opening, removed bone and tissue, extent of resection. Every plan is counted
   with the structures that the case has now, also with a tumor that was added after the plan was made. The
   bone opening counts burr holes without an outline, too, and only bone that was not open before. A warning sign beside
   a figure means that it may not be right; point at it to see why. Steps can be out of date, the plan can have
   begun with another surface of the tumor than the case has now, the tumor can have been resized by hand, parts
   of its surface can overlap, the last step can show a model of a simulated surface, which is not counted as
   a tumor, or a step was made with an earlier version of NeurOptra that did not store all of it. A dash means
   that the plan has no such figure, or that it is not known. If a dash carries the sign, the figure is not
   known: the plan removes something and does not say how much, or nothing tells how much of a tumor is left.
4. Choose **Compare steps** in the menu **Layout** to see two of them side by side.
5. Mark the plan you settled on with the star, **Mark as preferred**. The lists of plans show this mark, and
   the report of the plan says that it is the preferred one.

On the page of the case, the tab **Plans** shows alternatives below the plan they came from.
**Branch** in the menu of a plan makes an alternative with all its steps, **Duplicate** an
independent copy.

### Earlier versions of a plan

The tab **History** below the views lists your changes since you opened the plan, and the saved
versions of the plan. **Restore** brings an older version back as the newest one, so nothing is
overwritten. If a newer version of the plan that you have open was stored elsewhere, by somebody else or by you
in another window, NeurOptra shows you that one first: look at it, then restore, export or make an alternative
again.

Every save is kept for 24 hours. After that the last version of each hour remains, and after 30 days
the last one of each day. A version without any step, which only made room for the first surfaces of the plan, is
not listed.

## Measurements and notes

| Tool | Key | What it does |
|---|---|---|
| **Distance** | `D` | A straight line between two points, on slices or on the model |
| **Angle** | `A` | Three points; the second one is the corner |
| **Path length** | | Click along a curve, and double-click to finish. On the model it follows the surface. |
| **Area** | | Outline a region: the enclosed area on a slice, or the surface area on the model. A line drawn in one go closes by itself; one made of clicks is closed with a double-click or `Enter`. On a brain that a step has changed, the area can take a moment to appear; until then, the outline stays dashed. An outline that encloses nothing of the surface is not measured. On the model, furrows and pits count with their walls, so the area can be a multiple of what you see from above. The surface area is given where the surface inside the outline closes. An outline around the widest place of a structure divides it in two, and you get the area of the smaller part. If the surface has an opening or an edge, goes deeper than 60 mm, folds back beneath itself (skin, bone and dura), or if the outline runs around the structure like a ring, for example around a neck or a vessel, around a part that is larger than the rest, or across the rim of a cavity, you get the **Area straight across** the outline instead, and a message says why. An outline that crosses itself is not measured; a small loop where you drew over its beginning is ignored. |
| **Probe** | `I` | The value of the image and the position under the pointer |
| **Note** | `N` | A text that is attached to a point |

Volumes and surface areas need no tool: they are shown on the right when you select a structure.

A measurement belongs to the step in which you take it, and it is listed on the left under **Measurements and
notes**. Click it to see on the right whether it was taken on the **original** or on the **simulated**
anatomy, and whether the structure has changed since. A new step begins with copies of the measurements, notes
and trajectories of the step before it. If you delete one of them, the other steps keep theirs. A measurement
between two structures names both, and counts as simulated as soon as one of them was changed by a step. If a
structure changes while you are setting the points, nothing is measured; set them again. When a structure was
changed or moved after the measurement, its label in the views and in pictures ends with “(out of date)”, or
with “(may be out of date)” if this cannot be told for certain. Reports and tables say it as well. The volume
of a tumor before a resection is an original value; the residual volume is a simulated one. Reports and tables
keep the two apart, and you should too when you quote them.

A measurement cannot be more exact than the images. Nothing smaller than a voxel can be resolved,
and additional decimals do not add accuracy.

## Saving and resuming

The workstation saves your work a few seconds after each change. The top bar says how things stand:

| It shows | What it means |
|---|---|
| **Saved** | Everything is stored on the server. |
| **Unsaved** | The last change will be saved in a few seconds. `Ctrl`+`S` saves it now. |
| **Not saved** | The server cannot be reached. Your work stays in the window and is saved as soon as possible. Leave the window open. It is also shown when the server refuses to store something, for example because the storage is full or your access has ended: point at the words to see the reason, and click them to try again once that is settled. And it is shown when a segmentation was changed elsewhere while you edited it: your edits are then stored only when you decide what to do with them, see [Go back to an earlier version](#go-back-to-an-earlier-version). |
| **Conflict** | The same plan was changed elsewhere, by somebody else or by you in another window. **Keep mine as a new plan** keeps both versions, **Discard mine, open theirs** drops yours. It is also shown when the plan was deleted, when a surface that you corrected here was changed elsewhere, or when the owner of the case keeps it for themselves now. Nothing of the plan is stored until you have decided; a click on the words opens the question again. |
| **View only: changes are not saved** | You may only view this case. You can look around and measure, but nothing is stored. If somebody else stored the plan in the meantime, the newer version opens instead when you export a report, the table of measurements or the models of a step. Look at it, then export again. You are asked first if you have measured or noted something, because that is lost then. |

When you leave the workstation with the arrow at the top left or with the Back button of the browser, your
changes are saved first. If something cannot be saved, or the server does not answer, you are asked before the
page closes. The question closes by itself once everything is stored.

When you open the case again, it shows the plan, the step and the views where you stopped. If that plan was
deleted in the meantime, the one that was changed last is open, and a message says so. If a stored plan
cannot be read, the case opens with its anatomy all the same; a message names the plan, and nothing is stored
over it. If your plan has to be kept as a new one and some of its surfaces are gone, the steps that show them
and the measurements on them are left out and named. Undo covers the last 200 changes since you opened the
plan. For anything older, use the saved versions; see [Earlier versions of a
plan](#earlier-versions-of-a-plan).

## Export

Everything that leaves the application starts with **Export** at the top of the workstation.

| Tab | What you get | What you can choose |
|---|---|---|
| **Report** | A PDF, or a presentation that you can edit | Which steps have a picture, which chapters it contains, notes at the beginning |
| **Models** | Surfaces as STL, OBJ, PLY or GLB | As in this step, or **As reconstructed**: without the simulated steps, but with your corrections. The coordinates, one file or several |
| **Masks** | Segmentations as NIfTI, NRRD or DICOM SEG | Which ones, one file for each image series |
| **Picture** | A PNG file of the 3D view or of all panes | For the 3D view, a size up to 3840 × 2160 and a dark or white background. For all panes, their size on the screen or a multiple of it, up to 7680 pixels wide |
| **Video** | All steps of the plan, or one turn around the model as you see it | Speed or duration, size, with or without measurements, notes and planned paths. It is made in your browser; nothing is uploaded. |

**Measurements (CSV)**, on the tab **Report**, saves a table with one row for each measurement and each result
of a step, and with the length and angles of each path, the volume and area of each surface and the extent of
resection. Every row names the case. Columns tell original from simulated anatomy, and say whether the step
still shows what a value was taken on. If a residual volume or an extent of resection is not known, its value
is empty, and its name says why. If the volume in the first step is not known either, for example because the
surface of the tumor is open there, the table has no rows for the resection of this tumor.

Every picture, every frame of a video and every picture of a step in a report carries a line that says
what it shows: a **reconstruction from medical images**, **imported models** or a **simulated surgical
plan**. The line adds when a part of a reconstruction is estimated or imported. A picture counts as
simulated as soon as it shows a planned screw, electrode or corridor, or when a structure was changed or taken
out. A path without a corridor does not count. A slice in a report has the line, too, when it shows an outline
that is simulated, planned, estimated or imported, and the words below the slice name it.

An export waits until everything it shows has been loaded: surfaces, fiber tracts, images and masks. If one
of them cannot be loaded, nothing is exported; the message names it, and you can try again.

If you can only view a case, reports, presentations and the table of measurements show the plan as it is
stored. A message names what is on your screen and not in the file: structures that the case got since,
another surface of a structure, and what you changed or measured yourself. The plan takes new structures in
when somebody who may edit opens it and changes something. Models, pictures and videos show what is on your
screen.

Before you export a report, models or masks with a structure that nobody has compared with the images, or
that somebody rejected, the window says so. **Review** leads to the first one. The button is then called
**Create report anyway** or **Export … anyway**.

Every report and every presentation has a chapter **Before you rely on this plan**, whatever else you choose,
unless there is nothing to name in it. It names structures that nobody reviewed or that were rejected,
estimates, and what is not aligned: series, surfaces and fiber tracts. It names surfaces and fiber tracts
whose series was moved since, surfaces whose mask was changed since, every step from the first one that is out
of date, and structures of which the plan shows another reconstruction than the case has now. It also names
structures of which nothing says how they were made or whether they were reviewed, and it says when the case
has no images. A tumor is named, with the reason, if nothing tells how much of it is left: no residual volume
and no extent of resection are given for it then. Models of simulated surfaces that are not counted as tumors
are named as well. Measurements that no longer fit are named there, too, and so are the critical structures
that the model does not have: distances and conflicts say nothing about them. Source and review in a report
are those of the reconstruction that the plan shows. How much of a mask a person has edited stands beside its
source, and a note beside the volume says when a registration has changed the size. The report also says in
which step a structure was moved or resized by hand.

You can also export without opening the workstation: masks on the tab **Segmentation** of the case,
surfaces on the tab **Models**, and reports in the menu of a plan on the tab **Plans**. Reports made
there have no pictures of the steps. The first reconstruction of a surface, without any correction, is
exported on the tab **Models** as well.

### Formats

| Format | Use it for |
|---|---|
| STL | 3D printing and engineering software. It has no colors. |
| OBJ, PLY | General 3D software; mesh processing. Both keep the colors, and OBJ the opacity as well. |
| GLB | Presentations, and viewers on the web or on a phone. It keeps colors and opacity. |
| NIfTI | Research tools |
| NRRD | Research tools that read names and colors from the file, such as 3D Slicer |
| DICOM SEG | Systems that expect masks as DICOM objects. It needs a series that was uploaded as DICOM. |

The file of a mask says how the mask was made and whether somebody reviewed it. Its name ends with
`_estimated` or `_simulated` where that is so. With all masks in one NIfTI file, the list
`segmentation_labels.json` says it for each of them. When you import such a file again, the mask counts as
imported. Its name or its notes keep that it was estimated, simulated or made automatically, and the file says so
again when you export the mask.

For surfaces, choose the coordinates **RAS** for research software and **LPS** for software that
follows DICOM. The file states the choice, and 3D Slicer reads it. The header also says that the surface is
for research only. Name and header say when a surface or its mask was edited, when it was simulated or
estimated, which version of a changed surface it is, whether the plan has moved it, and whether it is
outdated. A flap or another piece that was cut from an estimated structure is called estimated as well. **source unknown** means that nothing tells how the surface was made; it may be an estimate. The
name of a surface that the plan has moved contains a six-digit number that differs for every position, and so
does that of a file with several surfaces if one of them was moved, edited or simulated. An STL header is
short, so there only the name has all of it, and the header of an estimate can lack the words “research only”.

Surfaces are exported in the coordinates of the reference series, with three exceptions. Surfaces that are
marked **Not aligned** lie where their series or their file says, and nobody has confirmed that this fits; the
name of the exported file says **not aligned**. A surface that was built or imported before its series was
moved lies where the series lay then, and the name says **outdated**: update it, or import it again, before
you export it. Other imported surfaces lie where the import has placed them, and nothing says whether they fit
the images. In the workstation, the tab **Models** of the export names the chosen surfaces to which this
applies. Of more than four it names three and says how many more there are. Masks and images are exported on
the grid and in the coordinates of their own series. If such a series was registered, you get a ZIP file: its
`manifest.json` has the matrix that leads to the reference series, where the surfaces are.

Exported files leave the protection of NeurOptra. The shape of a head can identify a person, so
think of this before you pass on a surface or a picture.

## Share and discuss

Nobody sees your cases unless you share them. This includes the administrators of your institution. Only when
your account was disabled can they transfer your cases to another member, also to themselves; see
[When somebody leaves](#when-somebody-leaves).

### Share a case

1. Open the tab **Sharing** of the case.
2. Enter the email address of your colleague. They need an account on the same server, with a
   confirmed address.
3. Choose the **Permission** and when the **Access ends**, then **Share case**.

Your colleague finds the case in their list at once. If the server can send email, a message tells them that
you shared a case, without its name or any other detail. The note after sharing says whether one was sent. If
not, tell them yourself.

| Action | Can view | Can edit | Owner |
|---|---|---|---|
| Open, measure, export, comment | Yes | Yes | Yes |
| Change images, segmentations, models and plans | No | Yes | Yes |
| Share, archive or delete the case, delete surfaces that were built from a mask, see the activity | No | No | Yes |

You can change or remove access at any time, and it takes effect immediately. After 20 addresses within an
hour that a case cannot be shared with, you have to wait before you try the next. Files that somebody has
already exported are out of your control. So is a copy of the case: everybody you share it with can make one
with **Duplicate**, even if they can only view the case, and it belongs to them. Only accounts with the role
**Viewer** cannot. Your institution may forbid sharing with people outside, or limit how long a share lasts. If it
forbids it later, people outside lose their access at once, and the list under **People with access** says so.
Accounts with the role **Viewer** can neither change a case nor comment on it, whatever permission you give
them.

### Comments

Everyone with access can read the comments of a case. In the workstation, the tab **Comments** below
the views attaches a comment to the point under the crosshair and to the step of the plan. The tab
**Comments** of the case leads back to that plan, step and point. Mark a comment as resolved when it is dealt with;
it stays available under **All**.

Comments are stored as written. Do not mention the patient by name.

## Archive and delete

| | Archive | Delete |
|---|---|---|
| What happens | The case leaves the active list and can no longer be changed. You can still open and export it. | The case and everything in it is destroyed, for everyone it was shared with. |
| Can it be undone? | Yes, with **Move back to active** | No |
| Storage | Still counts | Is freed |
| Who can do it | The owner | The owner, after typing the identifier of the case |

Both are in the menu **More actions** of the case: **Archive** and **Delete permanently**.

A case cannot be archived while something is still being imported or calculated in it. Wait until it has
finished, or cancel it, and then archive the case. An upload that is still on its way is put
on hold when the case is archived. **Discard** deletes what has already arrived; otherwise the server deletes
it after a day. Before that, the upload can go on once the case was moved back to active.

Each case is encrypted with its own key. Deleting a case destroys that key first, which makes every
stored file unreadable at once. Backups of the server follow their own schedule.

Single items are deleted where they are listed: a series on the tab **Imaging**, a mask on the tab
**Segmentation**, a surface or a fiber tract on the tab **Models**, a plan on the tab **Plans**. A series
takes its masks and the surfaces built from them with it. Imported surfaces, fiber tracts and activation maps
that belong to it stay. The reference series and the last images of a case cannot always be deleted; see [The
reference series](#the-reference-series). Only the owner of the case can delete a surface that was built from
the images, or a series with such surfaces. Deleting a plan also deletes the simulated surfaces that belong to
it. Alternatives that were made from it stay. If the plan was saved elsewhere in the meantime, NeurOptra says
who saved it and asks once more. If the server does not answer, a message says that it is not known whether
the plan was deleted. The workstation says the same of a surface. Look at the list when the connection is
back. When you delete the plan that is open in the workstation, the one that was changed last takes its place.

A deleted surface leaves the list at once, and plans that show it lose it the next time they are opened.
It counts toward the storage until the server removes its files: after a day, or later if a plan or an
earlier version of a plan still refers to it.

When your storage is full, uploads are refused until you delete something, and so are copies of cases and new
or changed masks and models. An upload that is running stops as well and says why. An import can also end this
way, if the images need more room than the files that were sent; send the files again when there is room.
Plans can still be saved, but not new shapes that a surgical step makes. **Settings**, **Storage** shows how
much each case takes, and the list of series how much is stored of each one. Archived cases count as well.

## Administration

An administrator manages who can use NeurOptra in the institution, and under which rules. The page
**Administration** is in the header. The role gives no access to cases: an administrator sees a case only if
its owner shares it, or if it was transferred to them after the account of its owner was disabled.
[Security](SECURITY.md) lists what the server protects, what is missing, and what your institution has to add.

### Members and roles

Whoever registered the institution is its first administrator. Where a server creates accounts by
invitation only, the person who runs it makes the first administrator. Everybody else joins by
invitation:

1. Open **Members**. Under **Invitations**, enter the email address and choose the **Role**.
2. Choose **Send invitation**. The link works once, for this address only, until the date shown in
   the list. Tell people that it comes: the email does not name your institution, because anybody can
   register one under any name. You can invite an address three times per hour at most, and an institution
   sends at most 50 invitations per hour.

| Role | What it is for |
|---|---|
| Administrator | Manages members, policy and the audit log |
| Surgeon, Resident, Researcher | Create, edit and share cases. The three have the same rights; the names only say what somebody does. |
| Viewer | Opens cases that were shared and cannot change anything |

### When somebody leaves

1. In the menu of the member, choose **Disable account**. The person is signed out everywhere and
   loses all access at once. The account and its cases are kept.
2. Choose **Transfer cases** and name the colleague who continues the work. This works only after the
   account was disabled, and every case that moves is recorded in the audit log. Existing shares stay
   as they are. The person gets an email that says how many cases were transferred.

### When somebody is locked out

A forgotten password can be replaced from the sign-in page, if the server can send mail. For a member who
lost both the phone and the recovery codes, choose **Remove second factor** in the menu of the member on
the tab **Members**. The person is signed out everywhere, and the old recovery codes stop working. From
then on the password alone is enough until a new second factor is set up. Make sure first that the request
really comes from the owner of the account.

You cannot do this for yourself; another administrator can. For accounts without an institution, and when
there is no other administrator, the person who runs the server uses a command;
[Deployment](DEPLOYMENT.md#people-and-institutions) shows how. The second one is for a forgotten password
on a server that cannot send mail:

```bash
neuroptra reset-mfa person@example.org
neuroptra reset-password person@example.org
```

### Policy

| Rule | What it does |
|---|---|
| **Require a second factor** | Members without one must set it up before they can go on. Set up your own first. |
| **Sign out after inactivity** | Between 5 and 240 minutes |
| **Allow sharing outside the institution** | Turning it off blocks existing access from outside at once. Shares that have not expired come back when it is turned on again. |
| **Limit how long shares last** | Applies to new and changed shares |
| **Always remove identifying header fields** | Members can no longer turn the de-identification off. Files that are already stored stay as they are. |
| **Delete archived cases automatically** | Destroys archived cases for good after the number of days you set. For cases that somebody archived before joining, the days count from the day they joined. Tell your members first, and check that it agrees with the record-keeping rules that apply to you. |

### Audit log

The log records sign-ins, access to cases, changes, shares, exports and deletions, with person, time
and network address. It contains no patient names and no image content. Filter it, or save it with
**Download all as CSV**.

**Check integrity** reports the first entry that was changed, inserted or removed. Somebody with
full control over the server could still replace the whole log. That can only be seen by comparing
it with an earlier download, so store one regularly in a separate place.

### System and AI models

**System** shows the version of the server, which functions work, and which trained models are
installed. NeurOptra comes without any. Whoever runs the server can add one; [AI
models](AI_MODELS.md) describes how. NeurOptra does not know how well a model works, so test it on
images of your own before anybody relies on it.

## What the labels mean

Every mask, surface and number says where it comes from.

| Label | On | Meaning |
|---|---|---|
| **Original** | Surfaces | The first surface built from the segmentation, never changed since |
| **Edited** | Masks, surfaces | Found by an algorithm or imported, then changed by a person. The share of changed voxels is recorded. A surface that was built again, from a changed mask or only with another smoothing, is **Edited** as well. The original is kept. |
| **Simulated** | Surfaces, numbers | Changed by a simulated surgical step. This is not the anatomy of the patient. |
| **Automated** | Masks, surfaces | Found by an algorithm in the images of this patient. It needs human review. |
| **Estimated** | Masks, surfaces | Inferred from an average anatomy or a geometric rule. It was not seen directly in the images. |
| **Manual** | Masks, surfaces | Drawn by a person |
| **Imported** | Masks, surfaces | Loaded from a file. NeurOptra does not know how it was made. |
| **Unreviewed** | Masks, surfaces | Nobody has compared it with the images yet. |
| **Approved** | Masks, surfaces | A person compared it with the images and accepted it. |
| **Rejected** | Masks, surfaces | A person judged it incorrect. Do not plan with it. |

A structure can carry several labels at once. An automatic mask that nobody checked is **Automated**
and **Unreviewed**. A surface carries the labels of the mask that it was built from: the one built from this
mask is **Original**, **Automated** and **Unreviewed**. If a person had changed the mask, the surface says
**Mask edited**. An estimate that was corrected stays **Estimated** as long as anything of it is left. A mask
from a file is **Imported**, also when its file says that it was estimated, simulated or made automatically.
The surface that is built from it then says **Estimated**, **Simulated** or **Automated**. For **Estimated**
and **Simulated**, the name of the file is enough, and a new name for the mask does not change it.

## Units and coordinates

| Quantity | Unit |
|---|---|
| Distances, sizes, positions | Millimeters |
| Volumes | Milliliters, equal to cubic centimeters. The workstation can show cm³ instead, see **Units** on the right. |
| Areas | Square centimeters |
| Angles | Degrees |
| Values of a CT | Hounsfield units (HU) |
| Values of an MRI | No unit; they cannot be compared between scanners. Calculated maps state their unit, for example 10⁻⁶ mm²/s for a diffusion map. |
| Files and storage | MB and GB in steps of 1,024: one GB is 1,024 MB |

Positions are written with letters, such as `R 45.4 A 35.6 S 18.0`: 45.4 mm to the patient’s right,
35.6 mm anterior and 18.0 mm superior of the origin. The opposite directions are L, P and I. The
origin comes from the scanner and has no anatomical meaning.

All positions refer to the reference series of the case. When you export surfaces, **RAS** counts
toward right, anterior and superior, and **LPS** toward left, posterior and superior. GLB files are
in meters, as the format prescribes.

## Keyboard shortcuts

These work in the workstation. The keys of the tools are listed with the tools; `?` shows everything
at once.

| Keys | What they do |
|---|---|
| `Ctrl`+`Z`, `Ctrl`+`Shift`+`Z` | Undo, redo |
| `Ctrl`+`S` | Save now |
| `?` | Help and shortcuts |
| `Alt`+`1` to `Alt`+`4` | The modes **Review**, **Segment**, **Edit model** and **Surgery** |
| `Esc` | Put the tool away, or drop an outline |
| `V`, `H`, `W` | **Navigate**, **Pan**, **Window / level** |
| `Z` | Enlarge the active view, or show all views again |
| `Shift`+`Z` | Only the views, or all bars and panels again |
| `[`, `]`, `\` | Hide or show the panels on the left, on the right and below |
| `Shift`+`F` | Full screen |
| `1` to `6` | The whole model from the front, from behind, from the patient’s left, from the right, from above, from below |
| `F` | Show everything |
| `P` | Parallel or perspective projection |
| `L` | Labels on or off |
| `Shift`+`L` | Names of all structures in view, or only of the selected one |
| `↑`, `↓` | Next or previous slice |
| `Shift`+`↑`, `Shift`+`↓` | Next or previous volume of a series with several |
| `O` | Masks on or off |
| `U` | Outlines of surfaces: off, selected, all |
| `.` | Crosshair on or off |
| `Q` | Show only the selected structure, or the others again |
| `Y` | Hide or show the selected structure |
| `J` | Make the selected structure solid or translucent |
| `Delete` | Delete the selected trajectory or measurement |
| `←`, `→` | Previous or next step |
| `Space` | Play the steps, or pause |

On a Mac, use `Command` in place of `Ctrl`. This was not tested on one.

## The sample cases

Both cases are marked **Sample**. They show no patient, and their numbers must not be taken for
anatomical facts.

**Right frontal glioma (demonstration)** is for the tools of the head.

* The brain, cerebellum, brainstem, ventricles and the outline of the head come from the ICBM 152
  average head of the McConnell Brain Imaging Centre, McGill University. It is the average of 152
  adults, so folds are smoother than in a single person, and the brain is larger than most.
* Scalp, temporalis muscles, skull and dura are derived from it and simplified. The lower jaw, the
  cervical spine, the falx and the tentorium are missing.
* The tumor and its edema, the arteries, the venous sinuses, the optic nerves and the corticospinal
  tracts are invented. The tumor does not push the tissue aside, as a real one would.
* All images were calculated from this model: T1, T1 with contrast agent, FLAIR, T2 and CT. The T2
  is turned and shifted, as if it came from another day, so that you can try the registration.

**Intradural tumor at L2 (demonstration)** is for the tools of the spine. It is entirely synthetic:
vertebrae, discs, dural sac, nerve roots, vessels and the tumor are made from formulas with typical
adult measures. Muscles and organs appear in the images only.

## When something does not work

### Signing in

* *The email with the link does not arrive.* Look in the spam folder, then choose **Send the link
  again**. If nothing helps, ask the person who runs the server whether it can send mail.
* *“Too many failed attempts.”* Wait for the number of minutes shown. If the message offers it, you can reset
  your password instead. After wrong codes only waiting helps.

### Images

* *An upload was interrupted.* Open the case again and choose the same files; see [If an upload is
  interrupted](#if-an-upload-is-interrupted).
* *Files were not imported.* The report gives the reason:

  | Reason | What to do |
  |---|---|
  | A series of fewer than four parallel slices, or a localizer | Upload the complete series. A localizer is not needed. |
  | Damaged or incomplete files | Copy them again from the source. |
  | A ZIP archive with a password | Unpack it and upload the folder. |
  | Another kind of archive | Unpack it, or pack it as ZIP. |
  | A file that needs a second one, such as an `.hdr` without its `.img` file | Upload both together, as one folder, and do not rename them. |
  | An image that needs more memory than the server accepts | Crop it or reduce its resolution, or ask the person who runs the server for a higher limit. |
  | A compressed image whose size differs from its header | Export it again without compression. |
  | JPEG, PNG and other pictures | Ask for the original DICOM files. |

* *A series does not line up with the others.* [Register it](#align-two-series) to the reference
  series. If a registration was accepted and the images still do not match, reject it.
* *Left and right seem swapped.* Check **Patient’s right** under **Images on the slices** first. If
  the side of a known finding is wrong in every view, the file names the wrong side. Do not plan on
  it.

### Segmentation and surfaces

* *A structure cannot be found automatically.* The tab **Segmentation** gives the reason. Often the
  sequence is wrong in the details of the series, or the slices are too thick.
* *A structure shows no volume.* Its surface has a hole, or parts of it share edges. Close a hole with **Fill
  holes** in the mode **Edit model**, or build the surface again. For parts that share edges, use **Rebuild
  closed**.
* *A surface is marked as outdated.* Its mask was changed, or its series was moved, after it was made. Choose
  **Update surface**, or import it again if it came from a file.

### Workstation

* *It is slow, and “Software rendering” stands at the bottom.* The browser draws without the
  graphics card. Turn on hardware acceleration in the settings of the browser. Hiding structures and
  closing other tabs with images helps as well.
* *It does not open and says that the browser has no WebGL 2.* Use a current version of Chrome or
  Edge, and allow hardware acceleration.
* *A tool is missing.* Look at the mode first. The tools for the head and for the spine depend on
  the **Region** in the details of the case.
* *A tool does nothing.* It may need a structure that the case does not have: the panel on the right
  says so, for example **No dura in this case**. Tools also leave hidden and locked structures
  alone. For a locked one they say so; unlock it in the list on the left to change it.
* *It shows “Not saved”.* Leave the window open until the connection is back. If the connection is
  there, point at the words to see the reason. The storage may be full, only the owner may change a surface that
  you corrected, or a segmentation with a warning sign was changed elsewhere, and you have to decide about your
  edits. See [Saving and resuming](#saving-and-resuming).
* *A slice says “shown at 1/2 resolution”.* The graphics card has too little memory for this series,
  so it is drawn more coarsely. Close other tabs, and reload the page.

If you need help from the person who runs your server, tell them what you did, what the message
said, and when it happened. Do not send images or names of patients.
