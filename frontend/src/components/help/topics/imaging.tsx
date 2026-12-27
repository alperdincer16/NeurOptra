import { Caution, HelpTable, type HelpTopic } from '../parts';

export const imaging: HelpTopic = {
  slug: 'imaging',
  title: 'Imaging',
  summary: 'Upload scans, understand warnings, and bring series into one space.',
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
              ['Masks and label maps', 'NIfTI, NRRD', 'Segmentations'],
              ['Surfaces', 'STL, OBJ, PLY, GLTF, GLB', 'Models'],
              ['Fiber tracts', 'TRK, TCK', 'Tracts in the workstation'],
              ['Gradient tables', 'bval and bvec files next to a diffusion series', 'Part of that series'],
            ]}
          />
          <p>Files are recognized by their content, not by their extension, so DICOM files without one are fine. Folders and ZIP archives can be nested. Leave a study as it came from the scanner; there is no need to sort anything.</p>
          <p>Pictures such as JPEG or PNG are refused: they carry no position and no scale.</p>
        </>
      ),
    },
    {
      id: 'upload',
      title: 'Upload',
      body: (
        <>
          <ol>
            <li>Drag files, a folder or a ZIP archive onto the Imaging tab, or choose them.</li>
            <li>Check the options. The defaults suit an ordinary study.</li>
            <li>Choose <strong>Start upload</strong>. You can go to other pages of NeurOptra while the files are sent.</li>
          </ol>
          <p>If the connection drops, the upload waits and continues by itself. You can also pause it. After closing the tab or restarting the computer, open the case again and choose the same files: only what is missing is sent. Unfinished uploads are kept for a limited time, which is shown next to them.</p>
        </>
      ),
    },
    {
      id: 'deidentification',
      title: 'De-identification',
      body: (
        <>
          <p>Unless you turn it off, NeurOptra removes identifying information during the import: names, dates, numbers, institutions and free text in the file headers. The stored original is the cleaned file. Your institution may not allow turning this off.</p>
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
          <p>A report lists what was imported, what was refused and why. Warnings point to problems that affect later steps:</p>
          <ul>
            <li><strong>Missing slices or uneven spacing</strong> distort everything built from the series.</li>
            <li><strong>Thick slices</strong> make surfaces look stepped and hide small structures.</li>
            <li><strong>A sequence that was guessed.</strong> If the header does not name it, NeurOptra infers it from the file name or the parameters. Correct it in the list of series when it is wrong, because the automatic segmentation depends on it.</li>
            <li><strong>CT values that are not Hounsfield units</strong> make thresholds for bone and soft tissue useless.</li>
          </ul>
        </>
      ),
    },
    {
      id: 'reference',
      title: 'The reference series',
      body: (
        <>
          <p>One series defines the coordinates of the case. It is marked in the list. Choose the scan with the best resolution that covers the whole region, usually a 3D T1 or a thin-slice CT.</p>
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
            <li>Choose the mode. <strong>Rigid</strong> is right for two scans of the same head. <strong>Affine</strong> also scales. <strong>Deformable</strong> warps the image and stores a changed copy.</li>
            <li>When it has finished, look at the checks and compare both series in the workstation, at the skull, the ventricles and the target.</li>
            <li><strong>Accept</strong> or <strong>reject</strong> the result. Only an accepted registration changes the position of the series.</li>
          </ol>
          <Caution><p>The checks find gross errors. They cannot prove that the alignment is accurate at your target. In the spine, a rigid registration is only valid for the vertebrae whose position to each other did not change between the scans.</p></Caution>
        </>
      ),
    },
  ],
};
