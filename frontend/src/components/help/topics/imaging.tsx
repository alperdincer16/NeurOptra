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
          <p>Some images consist of several files, such as an .hdr with its .img file, or a diffusion series with its bval and bvec files. Upload them together, as one folder, and do not rename them.</p>
          <p>Pictures such as JPEG or PNG are refused: they carry no position and no scale.</p>
          <p>Unless the operator of your server set other limits, one file may have up to 8 GB, and one upload up to 20 GB and 20,000 files.</p>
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
          <p>If the connection drops, the upload waits and continues by itself. You can also pause it. After closing the tab or restarting the computer, open the case again and choose the same files: only what is missing is sent. Unfinished uploads are kept for a limited time, which is shown next to them.</p>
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
              ['Read as', 'A NIfTI or NRRD file is a segmentation mask or an activation map, and you want to be sure that it is taken for one.'],
              ['Drawn on series', 'Appears with a mask or an activation map: the series of this case that it belongs to.'],
              ['Sequence', 'The files do not say what they show, as with most NIfTI files, and you know it.'],
              ['Surface coordinates, Surface unit', <>Appear with a surface file. Change them if the file states neither. <Link key="l" href="/help/models#import">More about surfaces</Link></>],
            ]}
          />
        </>
      ),
    },
    {
      id: 'deidentification',
      title: 'De-identification',
      body: (
        <>
          <p>Unless you turn it off, NeurOptra removes identifying information during the import: names, dates, numbers, institutions and free text in the file headers. The stored original is the cleaned file.</p>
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
          <p>A report says what was added to the case. A check mark means that nothing needs your attention. Files that were not used are in two lists, with the reason:</p>
          <ul>
            <li><strong>Not imported</strong>: files that you may miss, for example damaged images, a series of only a few slices, or a ZIP archive with a password.</li>
            <li><strong>Left out, not needed for planning</strong>: what most discs carry along, such as pictures, documents, a viewer program, and the localizer scans that only served to plan the examination.</li>
          </ul>
          <p>Files of one kind share a line, for example “1,240 .jpg files”.</p>
        </>
      ),
    },
    {
      id: 'series',
      title: 'What the list of series says',
      body: (
        <>
          <p>Series are listed in the order in which they were acquired. Choose one to open its details, and correct its <strong>Sequence</strong> there if it is wrong: the automatic segmentation chooses its method by the sequence.</p>
          <p>Not every series was measured by the scanner. A line such as “Reformat of” or “Projection of” names the series it was calculated from. Maps such as ADC or FA, averages and phase images are named as well. For segmentation and measurements, prefer the series that was acquired.</p>
          <HelpTable
            nameWidth="13rem"
            head={['Note', 'What it means']}
            rows={[
              ['The sequence is a guess', 'The header does not name the sequence clearly, and NeurOptra inferred it. Correct it if it is wrong.'],
              ['It is not known whether contrast agent was given', 'The images were calculated from a series that was not part of the upload. Find out before you compare them with others.'],
              ['Not aligned with the reference series', 'The series was not acquired together with the reference series, so an overlay would be wrong. Register it.'],
              ['Check whether it is aligned', 'The files do not say whether the series fits the reference series. This is usual for NIfTI and NRRD. Compare the two in the workstation, and register the series if it does not match.'],
              ['Projection through thick slabs', 'Each slice sums up a block of tissue. Do not measure, segment or plan on it.'],
              ['Missing slices, uneven spacing', 'Every slice is at its true position, but the gaps are empty or were filled in from the neighboring slices. Do not rely on surfaces and measurements there. Export the study again, completely.'],
              ['Values are not Hounsfield units', 'Thresholds for bone and soft tissue do not work on this CT.'],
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
            <li>When it has finished, read the checks and choose <strong>Accept</strong> or <strong>Reject</strong>. Only an accepted registration changes the position of the series.</li>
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
