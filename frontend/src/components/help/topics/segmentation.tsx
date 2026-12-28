import Link from 'next/link';
import { MethodBadge, ReviewBadge } from '@/components/ui';
import { Caution, HelpTable, type HelpTopic } from '../parts';

export const segmentation: HelpTopic = {
  slug: 'segmentation',
  title: 'Segmentation',
  summary: 'What can be found automatically, what is estimated, and how to review it.',
  intro: <p>A segmentation says which voxels belong to a structure. Models, volumes and distances are only as good as the segmentation behind them, so NeurOptra shows for each one where it comes from and whether somebody has checked it.</p>,
  sections: [
    {
      id: 'origin',
      title: 'Where a segmentation comes from',
      body: (
        <HelpTable
          nameWidth="8rem"
          head={['Label', 'Meaning']}
          rows={[
            [<MethodBadge key="a" method="automated" />, 'An algorithm found the structure in the voxels of this patient.'],
            [<MethodBadge key="e" method="estimated" />, 'Inferred from an atlas or a geometric rule. The structure is not directly seen in the images, and its true position can differ.'],
            [<MethodBadge key="m" method="manual" />, 'Drawn by a person.'],
            [<MethodBadge key="c" method="edited" />, 'Automated or estimated, then changed by a person. The share of changed voxels is recorded.'],
            [<MethodBadge key="i" method="imported" />, 'Came with an uploaded file. NeurOptra does not know how it was made.'],
          ]}
        />
      ),
    },
    {
      id: 'automatic',
      title: 'Start an automatic segmentation',
      body: (
        <>
          <ol>
            <li>Open the Segmentation tab and choose a series.</li>
            <li>The list shows for this series which structures can be produced, which would only be estimates, and which have to be drawn by hand. Each entry gives the reason. In a case about the spine, structures of the head are left out until you choose <strong>List them too</strong>, and the other way round.</li>
            <li>Select what you need and choose <strong>Segment structures</strong>. The 3D models are built in the same step, unless you turn off <strong>Build 3D models from the result</strong>.</li>
          </ol>
          <p>In the workstation, <strong>Automatic</strong> in the mode Segment does the same with the images that are shown there.</p>
          <p>If a structure cannot be found in the images, it is skipped and the report says why. NeurOptra does not fill the gap with generic anatomy.</p>
        </>
      ),
    },
    {
      id: 'possible',
      title: 'What can be found automatically',
      body: (
        <>
          <p>The list on the Segmentation tab is what counts, because it is made for your images. Without additional models it offers this:</p>
          <HelpTable
            head={['Images', 'Found in the images', 'Only estimated']}
            rows={[
              ['CT of the head', 'Skull, scalp, subcutaneous tissue, temporalis muscle, brain, ventricles', 'Skull base, dura'],
              ['MRI of the head: T1 with or without contrast, T2, FLAIR', 'Brain, ventricles', 'Hemispheres, lobes, cerebellum, brainstem'],
            ]}
          />
          <p>Tumor, edema, vessels, cranial nerves and all structures of the spine have to be drawn or imported, and fiber tracts imported. The operator of your server can add trained models that find more; see <Link href="/help/administration#system">System and AI models</Link>.</p>
          <p>Nothing can be found automatically on a series with fewer than 10 slices, with slices more than 7 mm apart, or with several images over time. A CT needs Hounsfield units.</p>
        </>
      ),
    },
    {
      id: 'review',
      title: 'Review every result',
      body: (
        <>
          <p>Every segmentation starts as unreviewed. Open it in the workstation, in the mode Segment, go through the slices, and compare the outline with the image, especially at the borders to neighboring structures. Then choose <strong>Approve</strong> or <strong>Reject</strong>, there or on the Segmentation tab.</p>
          <HelpTable
            nameWidth="8rem"
            head={['Label', 'Meaning']}
            rows={[
              [<ReviewBadge key="u" status="unreviewed" />, 'Nobody has compared it with the images yet.'],
              [<ReviewBadge key="a" status="approved" />, 'A person compared it with the images and accepted it.'],
              [<ReviewBadge key="r" status="rejected" />, 'A person judged it incorrect. Do not plan with it.'],
            ]}
          />
          <p>Any change to the voxels sets it back to unreviewed, because the approval was given for something else.</p>
          <Caution><p>Quality notes such as “several separate parts” or “touches the edge of the image” point to likely problems. Their absence does not mean that the result is right.</p></Caution>
        </>
      ),
    },
    {
      id: 'correct',
      title: 'Correct and restore',
      body: (
        <>
          <p>Use the workstation in the mode <strong>Segment</strong> to paint, erase, outline or grow a region, and to refine a whole mask at once. Each saved change is a new version. <Link href="/help/workstation#segment">Tools for segmentations</Link></p>
          <p>Under <strong>Versions</strong> you can return to any earlier state. The restored state becomes the newest version; nothing is lost. A model built before the change is marked as outdated until you rebuild it.</p>
        </>
      ),
    },
    {
      id: 'export',
      title: 'Export segmentations',
      body: (
        <HelpTable
          nameWidth="8rem"
          head={['Format', 'Use it for']}
          rows={[
            ['NIfTI', 'Research tools. One file per structure, or one label map with all of them.'],
            ['NRRD', 'Research tools that read names and colors from the file.'],
            ['DICOM SEG', 'Systems that expect segmentations as DICOM objects. Needs a series that was uploaded as DICOM.'],
          ]}
        />
      ),
    },
  ],
};
