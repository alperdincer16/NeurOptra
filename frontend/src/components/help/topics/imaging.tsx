import Link from 'next/link';
import { Caution, HelpTable, type HelpTopic } from '../parts';

export const imaging: HelpTopic = {
  slug: 'imaging',
  title: 'Imaging',
  summary: 'Upload scans, understand the notes on them, and bring series into one space.',
  intro: <p>Everything starts with the images. The Imaging tab of a case takes files, shows what was found in them, and aligns series that were acquired at different times.</p>,
  sections: [
    {
      id: 'formats',
      title: 'Files you can upload',
      body: (
        <>
          <HelpTable
            head={['Kind', 'Formats', 'Becomes']}
            rows={[
              ['Images', 'DICOM (also compressed and multi-frame), NIfTI, NRRD', 'Series'],
              ['Masks and label maps', 'NIfTI, NRRD, DICOM SEG', 'Segmentations'],
              ['Surfaces', 'STL, OBJ, PLY, GLTF, GLB', 'Models'],
              ['Fiber tracts', 'TRK, TCK', 'Tracts in the workstation'],
              ['Gradient tables', 'bval and bvec files next to a diffusion series', 'Part of that series'],
            ]}
          />
          <p>Files are recognized by their content, not by their extension, so DICOM files without one are fine. Folders and ZIP archives can be nested. Leave a study or a disc as you received it; there is no need to sort anything. What does not belong to the images, such as a viewer program, is left out and listed.</p>
          <p>Some images consist of several files, such as an .hdr with its .img file, or a diffusion series with its bval and bvec files. Upload them together, as one folder, and do not rename them. If NeurOptra exported all masks as one NIfTI file, upload the file segmentation_labels.json with it: the masks then keep their structures, and as much of their names as the de-identification leaves.</p>
          <p>Pictures such as JPEG or PNG are refused: they carry no position and no scale. So is a NIfTI or NRRD file that does not say how large its voxels are.</p>
          <p>Unless the operator of your server set other limits, one file may have up to 8 GB, and one upload up to 20 GB and 20,000 files. The ZIP archives of one upload may contain up to 12 GB and 60,000 files together once they are unpacked. One image may take up to 2 GB of memory, and the masks of one file up to 3 GB together: one byte for every voxel of the image in each mask. Of a NIfTI or NRRD label map with more than 64 labels, only the 64 largest structures are imported. A surface file may have up to 8 million triangles and 1,000 separate surfaces, and a tract file up to 5 million fibers with 60 million points.</p>
        </>
      ),
    },
    {
      id: 'upload',
      title: 'Upload',
      body: (
        <>
          <ol>
            <li>Drag files, a folder or a ZIP archive onto the Imaging tab, or use <strong>Choose files</strong> and <strong>Choose folder</strong>.</li>
            <li>Check the options. The defaults suit an ordinary study.</li>
            <li>Choose <strong>Start upload</strong>. You can go to other pages of NeurOptra while the files are sent.</li>
          </ol>
          <p>If the connection drops, the upload waits and continues by itself. You can also pause it. After closing the tab or restarting the computer, open the case again in the same browser and choose the same files under <strong>An upload was interrupted</strong>: only what is missing is sent. Unfinished uploads are kept for a limited time, which is shown next to them.</p>
        </>
      ),
    },
    {
      id: 'options',
      title: 'Options for special files',
      body: (
        <>
          <HelpTable
            nameWidth="11rem"
            head={['Option', 'When to change it']}
            rows={[
              ['Remove identifying header fields', 'Turn it off only if you are allowed to store identifying data and need it. Your institution may not allow turning it off.'],
              ['Read as', 'A NIfTI or NRRD file is a segmentation mask or an activation map, and you want to be sure that it is taken for one. “Segmentation mask” also lets you name the series of a DICOM segmentation that the import could not match.'],
              ['Drawn on series', 'Appears when you choose “Segmentation mask”: the series of this case that the mask belongs to. With more than one series it starts with “Found by its grid”: the import takes the series that the file names, or one with the same voxel grid. Choose a series yourself if the report asks for it. On a series of another examination, the mask is placed by its coordinates and may be displaced. If it has the voxels of another series of the case, a note names both series. Slices of a DICOM segmentation that have no outline between others stay empty, and the report says so: complete such a mask, because its volume is too small until then.'],
              ['Belongs to series', 'Appears with surfaces and fiber tracts, and when you choose “Activation map”: the series in whose space they were made, for a map the one it was calculated from. If that series was aligned with the reference series, they are moved with it. No series is suggested where a wrong one would displace them: leave this open if theirs is not in the case. The report then says of surfaces and fiber tracts that nothing tells whether they lie in the right place, and they are marked “Not aligned” until you import them again with their series. A map also moves along when the series is registered later. Surfaces and fiber tracts are marked then and have to be imported again, so register their series first. A map in DICOM format lies where its header says, and the report tells you if the series you chose was not used.'],
              ['Sequence', 'The files do not say what they show, as with most NIfTI files, and you know it.'],
              ['Surface coordinates, Surface unit', <>Appear with a surface file. Change them if the file states neither. <Link key="l" href="/help/models#import">More about surfaces</Link></>],
            ]}
          />
          <p>Upload surfaces and fiber tracts after the images and not in a ZIP archive: otherwise some of these options do not appear.</p>
        </>
      ),
    },
    {
      id: 'deidentification',
      title: 'De-identification',
      body: (
        <>
          <p>Unless you turn it off, NeurOptra removes identifying information during the import: names, dates, numbers, institutions and free text in the file headers. The stored original is the cleaned file.</p>
          <p>A file name can identify a patient, too. So only the technical words that NeurOptra knows stay in the names of series, masks, models and fiber tracts, and a side such as L or R if no unknown word is beside it. Without any, a structure is called “Imported mask”, “Imported model” or “Imported tracts”, with its side if the file name tells one, or “Segment 1” and so on if it comes from a file that names its segments. Equal names get a number. The report may name only some of these: compare all new structures with your files, and rename them where needed.</p>
          <Caution>
            <p>Two things cannot be removed automatically. Text that is burned into the pixels stays visible, for example on screenshots and secondary captures. And a thin-slice scan of the head shows the face, from which a person can be recognized. Treat such images as identifiable.</p>
          </Caution>
        </>
      ),
    },
    {
      id: 'report',
      title: 'After the import',
      body: (
        <>
          <p>A report says what was added to the case. A check mark means that the report gives no warning and lists no file under <strong>Not imported</strong>. Read its notes all the same. If a series has a serious note, for example that images are missing or were left out, the report says so, and the note itself is in the list of series. Files that were not used are in two lists, with the reason:</p>
          <ul>
            <li><strong>Not imported</strong>: files that you may miss, for example damaged images, a series of only a few slices, or a ZIP archive with a password.</li>
            <li><strong>Left out, not needed for planning</strong>: what most discs carry along, such as pictures, documents, a viewer program, and the localizer scans that only served to plan the examination.</li>
          </ul>
          <p>Files of one kind share a line, for example “1,240 files of type .jpg”. What is no image at all, such as text files and the index of a disc, is usually counted in one line.</p>
          <p>As long as the page that sent the files is open, the report names them. Files that came in a ZIP archive are given by the name of the archive. After a reload, the report on a de-identified upload only says how many files of which type were meant, because the server does not keep their names.</p>
        </>
      ),
    },
    {
      id: 'series',
      title: 'What the list of series says',
      body: (
        <>
          <p>The series of an examination are listed in the order in which they were acquired, and examinations in the order in which they were uploaded. Choose a series to open its details, and correct its <strong>Sequence</strong> there if it is wrong: the automatic segmentation chooses its method by the sequence.</p>
          <p>Not every series was measured by the scanner. A line such as “Reformat of” or “Projection of” names the series it was calculated from. Maps such as ADC or FA, averages and phase images are named as well. For segmentation and measurements, prefer the series that was acquired. If the scanner stored several scans as one series, NeurOptra separates them, and the name says which is which, for example “(acquisition 2)” or “(kernel H70h)”.</p>
          <HelpTable
            nameWidth="13rem"
            head={['Note', 'What it means']}
            rows={[
              ['The sequence is a guess', 'The header does not name the sequence clearly, and NeurOptra inferred it. Correct it if it is wrong.'],
              ['It is not known whether contrast agent was given', 'The images were calculated from another series, and the header does not say for certain from which one. Find out before you compare them with others.'],
              ['Not aligned with the reference series', 'The series was not acquired together with the reference series, so an overlay would be wrong. Register it.'],
              ['Check whether it is aligned', 'The files do not say whether the series fits the reference series. This is usual for NIfTI and NRRD. Compare the two in the workstation, and register the series if it does not match.'],
              ['The registration that deformed these images has not been accepted yet', 'Compare the images with the series they were fitted to, then accept or reject the registration. Until then, you can look at the copy, but it is not used for segmentation or as the reference series.'],
              ['Projection through thick slabs', 'Each slice sums up a block of tissue. Do not measure, segment or plan on it.'],
              ['Missing slices, uneven spacing', 'Every slice is at its true position, but the gaps are empty or were filled in from the neighboring slices. Do not rely on surfaces and measurements there. Export the study again, completely. A head CT with thicker slices above the base of the skull is complete; only the values between its slices are interpolated.'],
              ['The series may be incomplete at its beginning or end', 'The header speaks of more images than arrived. Compare the number of images with the source, and upload the complete series. If only a part was exported on purpose, the note does not matter. Images can also be missing without this note.'],
              ['The first image does not have the number 1', 'Images before it may be missing. Check that the series begins where it should.'],
              ['The series has a gap in which images are missing', 'Its parts were imported one by one, as “part 1 of 2” and so on. Upload the complete series.'],
              ['Slices that lie apart were left out', 'Fewer than four slices do not form a volume.'],
              ['The slices were taken in several acquisitions and lie between each other', 'If the patient moved in the meantime, neighboring slices do not fit together.'],
              ['Volumes or images were left out', 'Images of a diffusion or dynamic series were missing or there twice, or a place was scanned twice. NeurOptra shows images that belong together. If nothing proves that, the report says so, and one image for each position stays; these can be of two points in time. Upload the whole series if you have it.'],
              ['It is not certain which images belong to one point in time', 'The numbers and times of the images do not show it, for example because the images are numbered as if the series began in the middle of a volume, or because every second number is missing. A volume can then hold images of two points in time, or from before and after a contrast agent was given. If you uploaded only a part of the series, upload all of it.'],
              ['The header does not say how the images at one position differ', 'They are shown as several volumes. Do not read changes over time from them. If their numbers and times do not say which of them belong together either, each volume can hold slices of several. Upload the original series if you have it.'],
              ['The file with the diffusion weightings or directions was not used', 'It lists another number of values than the series has volumes. Upload the file that belongs to the series.'],
              ['The file does not say where the image lies', 'It was placed at 0, 0, 0. Check that masks, models and other series fit it.'],
              ['Values are not Hounsfield units', 'Thresholds for bone and soft tissue do not work on this CT.'],
              ['Compressed with a loss of detail, or perhaps with one', 'Fine structures and small differences in brightness may be missing or false. Ask for images without lossy compression if they matter.'],
              ['Voxels without a valid value', 'They were set to the background. Look where they are before you measure there.'],
              ['Text in the images', 'It may name the patient, and it cannot be removed.'],
            ]}
          />
          <p>Errors come first, then warnings. Notes without a warning sign are for information.</p>
        </>
      ),
    },
    {
      id: 'reference',
      title: 'The reference series',
      body: (
        <>
          <p>One series defines the coordinates of the case. It is marked in the list. Choose the scan with the best resolution that covers the whole region, usually a 3D T1 or a thin-slice CT, and then <strong>Use as reference</strong> in its menu.</p>
          <p>Choose it before you build models and plans. Everything geometric in the case refers to it.</p>
          <p>While plans, fiber tracts or models are positioned by the reference series, it can only be deleted if another series lies in exactly the same place and takes over. Models of its own segmentations do not count: they are deleted with it. To replace a wrong scan, delete the plans, fiber tracts and other models first, or make a new case.</p>
        </>
      ),
    },
    {
      id: 'registration',
      title: 'Align two series',
      body: (
        <>
          <p>Series from the same examination usually share their coordinates already. A CT and an MRI, or scans from different days, have to be registered first.</p>
          <ol>
            <li>Choose <strong>Register two series</strong>, then the series to move and the series that stays in place, normally the reference.</li>
            <li>Choose the transformation. <strong>Rigid</strong> is right for two scans of the same head. <strong>Affine</strong> also scales. <strong>Deformable</strong> warps the image and stores a changed copy, unless its checks failed.</li>
            <li>When it has finished, read the checks and choose <strong>Accept</strong> or <strong>Reject</strong>. Only an accepted registration changes the position of the series, and only then is a deformed copy used. The rest of the examination moves along; files that do not name their examination, such as NIfTI, do so if they have the same voxel grid and came with the same upload. Where it is not certain that they belong together, they stay where they are, and the list asks you to check them.</li>
            <li>Compare both series in the workstation, with one of them as <strong>Overlay</strong>: at the skull, the ventricles and the target. If they do not match, choose <strong>Reject</strong> after all, and the series returns to its own position.</li>
          </ol>
          <HelpTable
            nameWidth="11rem"
            head={['Result', 'What it means']}
            rows={[
              ['Checks passed', 'None of the checks found a problem. Compare the images all the same.'],
              ['Needs a close look', 'At least one check was not clear. Its text says what to look for.'],
              ['Checks failed', 'The series do not fit, and the result cannot be accepted. Try another series of the same examination, because the others move along with it. Otherwise the series may show different regions or different persons. An MRI may not fit a CT that lacks the upper part of the head.'],
            ]}
          />
          <p>One of the checks compares the scan with its own mirror image. If the mirror image fits as well or better, left and right may be swapped in one of the files.</p>
          <Caution><p>The checks find gross errors. They cannot prove that the alignment is accurate at your target. In the spine, a rigid registration is only valid for the vertebrae whose position to each other did not change between the scans.</p></Caution>
        </>
      ),
    },
  ],
};
