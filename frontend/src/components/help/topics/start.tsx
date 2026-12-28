import Link from 'next/link';
import type { HelpTopic } from '../parts';

export const start: HelpTopic = {
  slug: 'getting-started',
  title: 'Getting started',
  summary: 'The first ten minutes, with a sample case or with your own images.',
  intro: <p>A case in NeurOptra holds everything about one patient or one question: the images, the structures found in them, the 3D models, and the surgical plans built on top.</p>,
  sections: [
    {
      id: 'sample',
      title: 'Try it with a sample case',
      body: (
        <>
          <p>A sample case is the quickest way to see what the software does, and nothing in it can go wrong. Neither of the two shows a patient:</p>
          <ul>
            <li>The cranial case has a right frontal glioma. Brain, ventricles and the outline of the head come from the ICBM 152 average, which was made from the scans of many people. The tumor, the vessels and the nerves are invented.</li>
            <li>The spinal case has a tumor inside the dura at L2. Everything in it was built from formulas with typical measures.</li>
          </ul>
          <p>The notes of each case say what was simplified. They are on the page of the case, under <strong>Details</strong>.</p>
          <ol>
            <li>Open <Link href="/cases">Cases</Link> and choose <strong>Open the cranial sample case</strong> or <strong>Open the spine sample case</strong>. Once you have cases, both are in the menu <strong>Sample cases</strong>.</li>
            <li>Wait until the case is prepared. You can leave the page meanwhile.</li>
            <li>Choose <strong>Open workstation</strong> to see the slices and the model side by side.</li>
          </ol>
          <p>The sample case belongs to you alone. Change it, plan in it, delete it, and open a new one whenever you like.</p>
        </>
      ),
    },
    {
      id: 'own-images',
      title: 'Work with your own images',
      body: (
        <ol>
          <li><strong>Create a case.</strong> Give it an identifier and a name that do not reveal who the patient is. <Link href="/help/cases">More about cases</Link></li>
          <li><strong>Upload the images.</strong> Drag the study folder onto the Imaging tab. <Link href="/help/imaging">More about imaging</Link></li>
          <li><strong>Find the structures.</strong> Start an automatic segmentation, then check every result against the images. <Link href="/help/segmentation">More about segmentation</Link></li>
          <li><strong>Refine the models.</strong> Correct what is wrong in the workstation. <Link href="/help/models">More about models</Link></li>
          <li><strong>Plan the approach.</strong> Simulate it step by step, compare alternatives, and measure. <Link href="/help/surgery">More about surgery</Link></li>
          <li><strong>Share and export.</strong> Give a colleague access, or export models, a report or a presentation. Saving happens by itself. <Link href="/help/sharing">More about sharing</Link></li>
        </ol>
      ),
    },
    {
      id: 'requirements',
      title: 'What your computer needs',
      body: (
        <ul>
          <li>A current version of Chrome or Edge. NeurOptra was tested in Chromium, which both are built on. Current versions of Firefox and Safari have what the workstation needs as well, WebGL 2, but it was not tested in them. If the workstation does not start, hardware acceleration may be turned off in the settings of the browser.</li>
          <li>Enough memory for the images. A thin-slice CT is several hundred megabytes in memory, and every series you display adds to it.</li>
          <li>A mouse with a wheel and a large window are recommended for the workstation. It also opens on a tablet, where the panels lie over the views, but it is made for a mouse and a keyboard. The other pages fit the screen of a tablet as well.</li>
        </ul>
      ),
    },
    {
      id: 'words',
      title: 'Words used in this guide',
      body: (
        <dl className="mt-3 [&_dd]:mb-3 [&_dt]:font-medium [&_dt]:text-text">
          <dt>Series</dt>
          <dd>One stack of images from one scan, for example a T1 with contrast.</dd>
          <dt>Segmentation</dt>
          <dd>The voxels of a series that belong to one structure, also called a mask.</dd>
          <dt>Model</dt>
          <dd>The surface built from a segmentation, or a surface you imported.</dd>
          <dt>Plan</dt>
          <dd>A simulated operation: a sequence of steps, each showing the anatomy after one more part of the surgery.</dd>
          <dt>Reference series</dt>
          <dd>The series whose coordinates the whole case uses. Every model, point and measurement refers to it.</dd>
        </dl>
      ),
    },
  ],
};
