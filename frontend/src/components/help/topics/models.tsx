import Link from 'next/link';
import { Caution, HelpTable, type HelpTopic } from '../parts';

export const models: HelpTopic = {
  slug: 'models',
  title: 'Models',
  summary: 'Original and corrected surfaces, deviation, and export for other software.',
  intro: <p>A model is the surface of one structure. NeurOptra builds it from a segmentation, or you import it.</p>,
  sections: [
    {
      id: 'versions',
      title: 'Original, corrected and simulated',
      body: (
        <>
          <p>The first surface built from a segmentation is the <strong>original</strong>. It can never be overwritten.</p>
          <p>A <strong>correction</strong> repairs the reconstruction, for example a spike or a hole. The newest correction is the current version, which new plans start from. You can restore the original or an earlier correction on the Models tab.</p>
          <p>A <strong>simulated</strong> version is the result of a surgical step, such as a skull after a craniotomy. It belongs to its plan and never replaces the anatomy.</p>
        </>
      ),
    },
    {
      id: 'deviation',
      title: 'Deviation',
      body: (
        <>
          <p>Smoothing makes a surface pleasant to look at and moves it away from the data. The deviation says how far: the largest and the average distance to the surface of the segmentation, or, for corrections, to the original.</p>
          <p>Compare it with the voxel size. A deviation below one voxel is within what the scan can resolve anyway.</p>
        </>
      ),
    },
    {
      id: 'closed',
      title: 'Closed and open surfaces',
      body: <p>Volume is only defined for a closed surface. If a model has holes, NeurOptra shows no volume instead of a wrong one. Repair the surface in the workstation, or build it again from the segmentation.</p>,
    },
    {
      id: 'outdated',
      title: 'Outdated models',
      body: <p>When a segmentation changes, its model no longer matches. It is marked as outdated until you choose <strong>Rebuild 3D model</strong> on the Segmentation tab. Existing plans keep the surface they were made with.</p>,
    },
    {
      id: 'import',
      title: 'Import surfaces',
      body: (
        <>
          <p>Upload STL, OBJ, PLY, GLTF or GLB files on the Imaging tab. Surface files rarely say which unit and which axes they use. Set both in the upload options if you know them.</p>
          <Caution><p>Check an imported surface against the images before you use it. If it is mirrored or rotated, it was written in the other coordinate system: delete it and import it with the other setting.</p></Caution>
        </>
      ),
    },
    {
      id: 'export',
      title: 'Export models',
      body: (
        <>
          <HelpTable
            head={['Format', 'Color', 'Typical use']}
            rows={[
              ['STL', 'No', '3D printing, engineering software'],
              ['OBJ', 'Yes', 'General 3D software'],
              ['PLY', 'Yes', 'Mesh processing'],
              ['GLB', 'Yes', 'Presentations, web and mobile viewers'],
            ]}
          />
          <p>Coordinates are millimetres in the space of the reference series. Choose <strong>RAS</strong> for research software and <strong>LPS</strong> for software that follows DICOM. The format GLB prescribes metres, and NeurOptra writes it that way.</p>
          <p>Surfaces with simulated steps are exported from the workstation. Before you upload an exported model anywhere, remember that the shape of a head can identify a person. See <Link href="/help/limitations">Known limitations</Link>.</p>
        </>
      ),
    },
  ],
};
