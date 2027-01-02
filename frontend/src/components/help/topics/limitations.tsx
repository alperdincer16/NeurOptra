import Link from 'next/link';
import type { HelpTopic } from '../parts';

export const limitations: HelpTopic = {
  slug: 'limitations',
  title: 'Known limitations',
  summary: 'What the software cannot do, and results that look right but are not.',
  intro: <p>Please read this page before you draw conclusions from a model or a plan. It is part of the <Link href="/terms">terms of use</Link>.</p>,
  sections: [
    {
      id: 'use',
      title: 'Research and education only',
      body: <p>NeurOptra is not a medical device. It has no regulatory clearance and no clinical validation, and it must not be used to diagnose a patient or to decide on, plan or guide a treatment. It is not connected to navigation or any other device in the operating room.</p>,
    },
    {
      id: 'images',
      title: 'Images',
      body: (
        <ul>
          <li>Nothing smaller than a voxel can be resolved. With 5 mm slices, a position across the slices is uncertain by millimeters.</li>
          <li>Voxels at a border contain two tissues. Thin structures such as the dura, small vessels and the orbital roof appear thickened, broken or not at all.</li>
          <li>Motion, metal, and distortion of the scanner carry over into every model. NeurOptra does not correct them.</li>
          <li>The display is not a diagnostic workstation: brightness and contrast depend on your monitor.</li>
        </ul>
      ),
    },
    {
      id: 'segmentation',
      title: 'Segmentation',
      body: (
        <ul>
          <li>Automatic results are proposals. They can be wrong without any warning, most of all near lesions, after earlier operations, and in children.</li>
          <li>Estimated structures come from an average anatomy that was fitted to the patient. A mass, edema or large ventricles displace the real structure, but not reliably the estimate.</li>
          <li>MRI does not show bone. A skull that was estimated from an MRI has an uncertain thickness and no base. Plan work on the bone on a CT.</li>
          <li>Cranial nerves, small perforating arteries, and nerve roots are usually not visible in standard sequences. Their absence in a model does not mean that they are absent in the patient.</li>
          <li>The same holds for arteries. An MR angiogram does not show slow blood, so most of a large aneurysm can be missing in the mask, and so can parts of other arteries. Clot can be missing or look like blood.</li>
          <li>A visible tumor border is not the border of its infiltration.</li>
          <li>Fiber tracts are computed models of diffusion data. They depend on the software that made them and can miss or invent connections.</li>
        </ul>
      ),
    },
    {
      id: 'registration',
      title: 'Registration',
      body: (
        <ul>
          <li>A good value for the image similarity does not guarantee alignment at a particular point.</li>
          <li>Two series that disagree about left and right are usually noticed. A single series that names the wrong side is not: check on which side a known finding lies.</li>
          <li>Between scans, the brain shifts, tumors grow, and the spine bends. A rigid registration cannot follow that.</li>
          <li>A deformable registration can invent plausible but wrong anatomy where one of the images shows something the other does not.</li>
        </ul>
      ),
    },
    {
      id: 'simulation',
      title: 'Surgical simulation',
      body: (
        <>
          <p>The simulation changes geometry. It does not know physics or physiology:</p>
          <ul>
            <li>Flaps are folded, pieces of bone are lifted off, hinged arches are opened, wounds are held open and retracted brain is pushed aside by geometric rules. Vessels, nerves, fluid spaces and functional areas in the retracted brain move with it if they are shown and not locked. Everything else stays where it is, such as a tumor, the dura and fiber tracts. Elasticity, tension, pressure and injury are not calculated. Brain shift, swelling and loss of cerebrospinal fluid are not simulated.</li>
            <li>There is no bleeding, no perfusion and no function. The software does not know which tissue can be removed without harm.</li>
            <li>A path that is free in the model is not known to be safe in the patient. Structures that were not segmented are not taken into account.</li>
            <li>Implants are simplified shapes. The check of a pedicle screw compares it with the model of the bone. Bone quality and screw hold are not assessed.</li>
          </ul>
        </>
      ),
    },
    {
      id: 'measurement',
      title: 'Measurements',
      body: (
        <ul>
          <li>Volumes are in mL; 1 mL = 1 cm³.</li>
          <li>Values are computed exactly from the geometry, but the geometry is uncertain by at least the size of a voxel. More decimals are not more accuracy.</li>
          <li>Volumes of small structures are especially uncertain: half a voxel around a 10 mm sphere changes its volume by about a third at 1 mm resolution.</li>
          <li>Values on simulated anatomy describe the model, not an expected outcome.</li>
        </ul>
      ),
    },
    {
      id: 'privacy',
      title: 'Privacy',
      body: (
        <ul>
          <li>De-identification covers file headers. Text inside the pixels stays, and a face can be reconstructed from a head scan.</li>
          <li>Exported files, screenshots and reports are no longer protected by NeurOptra.</li>
        </ul>
      ),
    },
  ],
};
