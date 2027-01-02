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
            [<MethodBadge key="c" method="edited" />, 'Found by an algorithm or imported, then changed by a person. The share of changed voxels is recorded. An estimate stays Estimated as long as anything of it is left.'],
            [<MethodBadge key="i" method="imported" />, 'Came with an uploaded file. NeurOptra did not verify how it was made. If the file says that it was estimated, simulated or made automatically, a model built from it says so as well.'],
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
              ['MRI of the head, T1 with or without contrast', 'Brain, ventricles; scalp if the slices are 3 mm or thinner', 'Hemispheres, lobes, cerebellum, brainstem; skull without its base if the slices are 3 mm or thinner'],
              ['MRI of the head, T2 or FLAIR', 'Brain, ventricles', 'Hemispheres, lobes, cerebellum, brainstem'],
              ['MR angiogram of the head (time of flight), slices of 2 mm or thinner, at least 3 cm of the head', 'Arteries', ''],
            ]}
          />
          <p>The dura is only estimated from a CT with slices of 2 mm or thinner.</p>
          <p>MRI does not show bone. The skull that is estimated from a T1 is the dark layer between the scalp and the brain, and its thickness is uncertain. Use a CT for any work on the bone.</p>
          <p>On a CT with contrast agent, vessels next to the bone count as bone, because they are as dense. If the images do not say whether contrast agent was given, the note at the skull tells you.</p>
          <p>An artery that is missing in the mask of an MR angiogram may still be there:</p>
          <ul>
            <li>The images show only blood that flows fast. Slow blood is missing, and that can be most of a large aneurysm. Clot is missing as well, unless it is bright.</li>
            <li>Arteries on the surface of the brain close to the skull are often missing. This matters when you plan an opening. Small arteries are missing, and so are most of those close to the skin. Parts of larger ones can be missing as well. Fat, bone marrow, the pituitary gland, a fresh bleeding and veins with fast flow can be included.</li>
            <li>The border of the mask is not the wall of the artery, which can lie about 1 mm further out. So a path can be closer to an artery than a distance says.</li>
          </ul>
          <p>Choose the original time-of-flight series: venograms, projections (MIP) and angiograms from which the tissue was subtracted are refused. A venogram that is labeled as an arteriogram is not always noticed. Mark vessels on a CT, veins and venous sinuses by hand with <strong>Region growing</strong> and <strong>Threshold</strong>.</p>
          <p>In many T1 images with contrast agent the fat under the skin is dark, so that scalp and bone look alike. NeurOptra then needs a second T1 of the case with bright fat, from the same examination or registered to it. If that second T1 has thick slices, one more in another direction may be needed; the refusal says so.</p>
          <p>With slices thicker than 3 mm, scalp, bone and brain run into each other where the slices lie flat on the head. Scalp and skull are then not offered, and the note at the brain says that its top can lie several millimeters off.</p>
          <p>Hemispheres, lobes, cerebellum and brainstem are placed with the help of an average head that is matched with your MRI. If it fits only weakly, these parts are refused, and brain, ventricles, scalp and skull ask you, as the first of their limits, to check that front, back, top and bottom of the image are where its markers say. If they are, outline the parts by hand. If the average head does not fit at all, nothing is made from that series.</p>
          <p>If the head clearly lies another way than the image says, the first limit of these masks says by how much it is turned, and the parts are refused, because the image can be mirrored as well. Do not plan on such a series: every marker of the views is wrong in it. Correct the directions in the file, or upload the original DICOM files.</p>
          <p>Tumor, edema, vessels other than these arteries, cranial nerves and all structures of the spine have to be drawn or imported, and fiber tracts imported. The operator of your server can add trained models that find more; see <Link href="/help/administration#system">System and AI models</Link>.</p>
          <p>A <strong>Functional area</strong>, for speech or movement, comes from an activation map: show the map in the workstation, make a new segmentation with this structure, choose <strong>Threshold</strong>, and build the surface. It is critical from the start, so paths are compared with it.</p>
          <p>Nothing can be found automatically on a series with fewer than 10 slices, with slices more than 7 mm apart, with several images over time or in several directions, or with less than 6 cm of the body in one direction. For an MR angiogram, 3 cm are enough. A CT needs Hounsfield units.</p>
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
          <Caution><p>Some results carry a note, for example that the mask consists of separate pieces or reaches the edge of the image. Such a note points to a likely problem. A result without one can still be wrong.</p></Caution>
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
        <>
          <HelpTable
            nameWidth="8rem"
            head={['Format', 'Use it for']}
            rows={[
              ['NIfTI', 'Research tools. One file per structure, or one label map with all of them.'],
              ['NRRD', 'Research tools that read names and colors from the file.'],
              ['DICOM SEG', 'Systems that expect segmentations as DICOM objects. Needs a series that was uploaded as DICOM.'],
            ]}
          />
          <p>The file says how a segmentation was made and whether somebody reviewed it. Its name ends with _estimated or _simulated where that is so.</p>
        </>
      ),
    },
  ],
};
