import Link from 'next/link';
import { Caution, HelpTable, type HelpTopic } from '../parts';

export const models: HelpTopic = {
  slug: 'models',
  title: 'Models',
  summary: 'Original and edited surfaces, deviation, and export for other software.',
  intro: <p>A model is the surface of one structure. NeurOptra builds it from a segmentation, or you import it.</p>,
  sections: [
    {
      id: 'versions',
      title: 'Original, edited and simulated',
      body: (
        <>
          <p>The first surface built from a segmentation is the <strong>original</strong>. It can never be overwritten.</p>
          <p>An <strong>edited</strong> version is the reconstruction after a person changed it, for example to remove a spike or close a hole, or after it was built again from the segmentation. The newest one is the current version, which new plans start from. You can restore the original or an earlier version on the Models tab.</p>
          <p>A <strong>simulated</strong> version is the result of a surgical step, such as a skull after a craniotomy. It belongs to its plan and never replaces the anatomy.</p>
          <p>The owner of a case can keep a surface as it is: select it in the workstation and turn on <strong>Only the owner may change this surface</strong>. Others can still use it in their plans. If somebody corrects the surface at that moment, the correction cannot be stored in the case: it can be kept in the plan only, where it counts as simulated, or discarded. A correction that is stored already stays in the case, even when it is undone.</p>
        </>
      ),
    },
    {
      id: 'review',
      title: 'Review of a surface',
      body: (
        <>
          <p>A surface is reviewed together with the segmentation it was built from. If somebody corrects the surface itself after that, it counts as changed since it was approved, and lists and reports say that nobody has reviewed it.</p>
          <p>Compare it with the images again: select it in the workstation, set <strong>Outlines of surfaces</strong> to All, go through the slices, and choose <strong>Approve this surface</strong>. A surface that is out of date, or that the step shows changed or moved, cannot be approved.</p>
        </>
      ),
    },
    {
      id: 'deviation',
      title: 'Deviation',
      body: (
        <>
          <p>Smoothing makes a surface pleasant to look at and moves it away from the data. The deviation says how far: the largest and the average distance to the surface of the segmentation, or, for edited versions, to the original.</p>
          <p>Compare it with the voxel size. A deviation below one voxel is within what the scan can resolve anyway.</p>
          <p>For very large or tangled surfaces, the distance can take too long to compute. The model then says that it was not measured.</p>
        </>
      ),
    },
    {
      id: 'closed',
      title: 'Closed and open surfaces',
      body: <p>Volume is only defined for a closed surface. If a model has holes, NeurOptra shows no volume instead of a wrong one. Repair the surface in the workstation, or build it again from the segmentation. On the Models tab and in reports, a closed surface whose parts share edges has <strong>no volume</strong> either: <strong>Rebuild closed</strong> in the workstation makes one closed surface of its parts.</p>,
    },
    {
      id: 'outdated',
      title: 'Outdated models',
      body: (
        <>
          <p>When a segmentation changes, or its series is moved, the model no longer matches. It is marked as outdated until you choose <strong>Rebuild 3D model</strong> on the Segmentation tab. An imported surface or fiber tract is marked as well once its series was moved: import it again. A model that is built again contains nothing that was corrected by hand on the one before. NeurOptra says so when it takes the place of such a version, and the corrected version stays in the list of versions.</p>
          <p>A plan that is open in the workstation takes over the new surface if it showed the one before, unless a step that shows the structure as reconstructed has it locked and both surfaces lie in one place. Every other plan keeps its earlier surface: see <Link href="/help/surgery#timeline">Steps</Link>. A piece that a step has cut stays where it was cut. If its structure was built again at another place, <strong>Update</strong> the step: that cuts the piece again. If an update leaves this step as it is, make the step again.</p>
          <p>A model or fiber tract of a series that is not known to be aligned with the reference series is marked <strong>Not aligned</strong>: nothing confirms where it lies. So is an imported one for which no series was named at the import, unless all series of the case lay in one place then. Imported surfaces and fiber tracts keep both marks when their series is deleted. The models of its segmentations are deleted with it.</p>
        </>
      ),
    },
    {
      id: 'import',
      title: 'Import surfaces',
      body: (
        <>
          <p>Upload STL, OBJ, PLY, GLTF or GLB files on the Imaging tab. Surface files rarely say which unit and which axes they use. If a file says nothing, NeurOptra assumes millimeters and LPS, as 3D Slicer does. Set both in the upload options if you know better. GLTF and GLB are read as the format prescribes, in meters and with the head up, whatever you set there. A model that would be more than 3 m large that way is read in millimeters, in the coordinates that you set, and a note says so.</p>
          <Caution><p>Check an imported surface against the images before you use it. If it is turned by 180 degrees, it was written in the other coordinate system: delete it and import it with the other setting.</p></Caution>
          <p>A file whose points lie more than a kilometer away is refused; a wrong unit is a common reason. Closed parts that face inward are turned outward, and a note says so; cavities stay cavities. Export GLTF and GLB without compression. A surface that NeurOptra has exported as estimated, edited or simulated keeps that word in its name when it comes back.</p>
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
          <p>Coordinates are millimeters in the space of the reference series. A surface of a series that is not aligned lies in the space of that series instead, and the name of its file says “not aligned”. The name says “outdated” if the mask was changed after the surface was made, or if the series was moved after the surface was made or imported. In the second case, the surface lies where the series lay before. Update it, or import it again, before you export it. An imported surface lies where the import has placed it, and nothing says whether it fits the images. If no series was named for it at the import, the name says “not aligned” as well, unless all series of the case lay in one place then. The export dialog of the workstation names the chosen surfaces to which this applies; of more than four it names three and says how many more there are. A name also says “source unknown” when nothing tells how a surface was made, and “moved” with a number when the plan has moved it. Choose <strong>RAS</strong> for research software and <strong>LPS</strong> for software that follows DICOM. The file states the choice, and 3D Slicer reads it. GLB prescribes meters, so NeurOptra writes that format in meters.</p>
          <p>Surfaces with simulated steps are exported from the workstation. Before you upload an exported model anywhere, remember that the shape of a head can identify a person. See <Link href="/help/limitations">Known limitations</Link>.</p>
        </>
      ),
    },
  ],
};
