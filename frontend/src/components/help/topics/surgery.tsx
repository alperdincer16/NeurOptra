import Link from 'next/link';
import { Kbd } from '@/components/ui';
import { Caution, HelpTable, type HelpTopic } from '../parts';
import { ToolTable } from '../tool-table';

export const surgery: HelpTopic = {
  slug: 'surgery',
  title: 'Surgery',
  summary: 'Openings, drilling, resection, trajectories, screws, and the steps of a plan.',
  intro: <p>In the mode Surgery you try out an operation on the model: layer by layer, from the skin to the target. Every action changes a copy that belongs to the plan. The anatomy of the patient stays as it was reconstructed.</p>,
  sections: [
    {
      id: 'tools',
      title: 'The tools',
      body: (
        <>
          <ToolTable groups={['access', 'remove', 'plan']} />
          <p>Tools for the skull and for the spine appear in cases about these regions. A tool needs a surface to work on: without a model of the skin there is no skin to cut. Build missing surfaces in the mode Segment first.</p>
          <p>The usual order is from the outside to the inside. While a tool is active, the layers above its target turn translucent. When you outline an opening, <strong>Not exposed yet</strong> names the layers that still cover it and how much of the outline they hide.</p>
          <Caution><p>The simulation changes shapes by geometry. It knows no elasticity, bleeding or function, and its result is not a prediction of the real operation. See <Link href="/help/limitations#simulation">Known limitations</Link>.</p></Caution>
        </>
      ),
    },
    {
      id: 'openings',
      title: 'Open skin, muscle, bone and dura',
      body: (
        <>
          <p>These four tools work in the same way:</p>
          <ol>
            <li>Choose the tool, then a shape on the right.</li>
            <li>Click on the structure to place the shape; the line at the bottom of the screen says where. With <strong>Draw freehand</strong>, draw the line, or click its points one by one.</li>
            <li>Drag the points of the outline, or change size and rotation on the right.</li>
            <li>Press <Kbd>Enter</Kbd> or the button on the right to cut. <Kbd>Esc</Kbd> drops the outline.</li>
          </ol>
          <HelpTable
            nameWidth="8rem"
            head={['Tool', 'What you can choose']}
            rows={[
              ['Skin incision', 'Common incisions such as Pterional, Question mark or Bicoronal; whether a flap is reflected, how far, and whether the muscle goes with it. An incision without a flap is held open by the distance you set; this is geometry only. One that bends both ways, such as S-shaped, can stay narrower, and the step then gives its width at the narrowest.'],
              ['Muscle', 'Detach and reflect: draw a line across the lower part of the muscle, where the flap stays attached. The technique can be submuscular, interfascial or subfascial. Cut along a line only divides the muscle; cut from edge to edge before you detach it, and a cuff stays on the bone.'],
              ['Craniotomy', 'Shape and size of the bone flap, burr holes, the width of the saw cut, and whether the flap is lifted, taken away or left in place'],
              ['Dura', 'A C-shaped flap, a straight cut with two flaps, a cruciate cut, or a round excision'],
            ]}
          />
          <p>The shapes are starting points to adjust, not recommendations. Select a flap to turn it farther back or to close it again. The fold changes its volume, so the panel and the report give the volume before folding. A flap that another tool has changed since cannot be turned again: undo that change first. Routine images do not show the dura, so it has to be created first, automatically as an estimated layer from a CT with slices of 2 mm or thinner, or by hand.</p>
        </>
      ),
    },
    {
      id: 'drill',
      title: 'Drill bone',
      body: <p>Hold the <strong>Drill</strong> on the bone; if you keep still, it goes deeper. It removes only the first wall of bone on your line of sight and stops once it is through. Bone that follows within 8 mm, for example behind an air cell, counts as the same wall. To drill what lies behind a wider gap, add a step first; where an earlier step has made an opening, let go and press again. Burr, diameter and a depth limit are on the right. Choose there what you are drilling, for example the sphenoid wing: the name goes into the step and the report together with the removed volume. The depth limit counts in 3D, along your line of sight, and parts of the bone that overlap count as one. It does not apply on slices. With <strong>All bone</strong> the drill cuts nothing else, so watch the slices for what lies behind the bone. With <strong>Selected</strong> it cuts the structure that you have selected, whatever that is, and the step and the report name that structure.</p>,
    },
    {
      id: 'resection',
      title: 'Corridor and resection',
      body: (
        <>
          <p>A <strong>Corridor</strong> follows a trajectory, so place that first. It runs along the approach that you have selected, never along an electrode or a screw. <strong>Corticectomy</strong> removes the brain inside the corridor. <strong>Retraction</strong> opens a narrow slit and pushes the tissue around it aside; what the slit takes is counted. Vessels and nerves inside the corridor are never cut.</p>
          <p><strong>Resect</strong> removes tumor in one of four ways: with an <strong>Aspirator</strong> that you hold, by <strong>Debulk from inside</strong> with a rim that remains, by taking <strong>What the corridor reaches</strong>, or with <strong>Remove completely</strong>. In 3D, the aspirator stops in front of a gap of more than 8 mm; let go and press again to remove what lies behind it. The border is the one that was segmented. What is removed is also cut out of brain and edema that are shown and not locked. The settings of the tool name what is locked and stays as it is.</p>
          <p><strong>Extent of resection</strong> compares the residual volume with the original one. It refers to the segmented tumor in this simulation, and reads “&gt; 99%” as long as something is left. Resizing a tumor by hand is no resection: both volumes are given in the size that was reconstructed. Merged tumors count as one, and a copy of a tumor does not count. A part that was separated from a tumor counts as left until you hide it or take it out of the step. If nothing tells how much of a tumor is left, for example because it was joined with another structure, no extent is given, and a line says why.</p>
          <p><strong>Distance to critical structures</strong> lists how far the tumor, what is left of it and the cavity are from each critical structure and each fiber tract, shown or hidden. If a surface is open, the row says <strong>open surface</strong> beside the number, because nobody can tell what lies inside it. If one of the two belongs to a series that is not known to be aligned, the row says <strong>not aligned</strong>, unless both belong to the same series. For an imported surface or a fiber tract whose series was moved since, it says <strong>out of date</strong>. Such a number is never green. A model that still has its segmentation is not marked as out of date here: look for a warning sign under <strong>Structures</strong>, and update its surface before you rely on the distance. Structures that were not segmented but fitted carry the mark <strong>Estimated</strong>. <strong>Keep in this step</strong> adds a distance to the measurements, and so to the report.</p>
        </>
      ),
    },
    {
      id: 'trajectories',
      title: 'Plan and check a trajectory',
      body: (
        <>
          <ol>
            <li>Choose <strong>Trajectory</strong> and click the entry point, then the target. Slices are more exact than the 3D view.</li>
            <li>Drag the points to adjust the path, or set them to the crosshair. On a slice, a point keeps its distance from the slice; a hollow dot lies in front of it or behind it. Where entry and target appear in one place, the point next to the slice moves. <strong>Target tumor center</strong> moves the target into the middle of the selected tumor, or of the nearest one. <strong>Add bend</strong> makes a path that is not straight.</li>
            <li>Under <strong>Corridor</strong>, give the path the width of a tube or of a cone for a microscope.</li>
          </ol>
          <p><strong>Nearby structures</strong> lists the smallest distance between the wall of the corridor and each surface, and which structures it crosses. A corridor starts in front of the entry, as <strong>Open corridor</strong> opens it, and what it meets there counts. It warns when the path cuts into a structure that is marked as critical. Vessels, ventricles, fiber tracts, the brainstem, nerves, functional areas, and the spinal cord and canal are marked from the start; you can change this in the menu of each structure. Critical structures and fiber tracts are compared also while they are hidden. What could not be compared is named under <strong>Not checked</strong>. If a structure or fiber tract belongs to a series that is not known to be aligned, or is an imported surface or a fiber tract whose series was moved since, <strong>Not aligned</strong> or <strong>Out of date</strong> stands under its name, and its margin is never green. A model that still has its segmentation is not marked as out of date here: look for a warning sign under <strong>Structures</strong>. <strong>Keep in this step</strong> adds a margin to the measurements, and so to the report, which names every path without one. The panel, the report and the table of measurements tell when a kept margin is out of date, also because a structure was moved. <strong>Update</strong> then gives it the present figure and keeps its name; a hidden structure that is not marked as critical has to be shown for that.</p>
          <p>If a step has several trajectories, <strong>Compare trajectories</strong> shows their lengths, smallest margins and conflicts side by side. One of them can be marked as preferred. If you delete a trajectory, the margins that were kept for it are deleted with it.</p>
          <p><strong>Views along the path</strong> shows what a probe, a microscope or an endoscope would see from there.</p>
          <Caution><p>Only structures that exist as a model can be checked. Brain shift and the inaccuracy of images and registration are not included in the distances.</p></Caution>
        </>
      ),
    },
    {
      id: 'electrodes',
      title: 'Depth electrodes',
      body: (
        <>
          <p>An <strong>Electrode</strong> is placed like a trajectory. On the right you set its diameter, the number of contacts, their length and the gap between them.</p>
          <p>For functional targets, set the anterior commissure, the posterior commissure and one more point in the midline under <strong>AC–PC coordinates</strong>. NeurOptra then shows the crosshair and the target in millimeters from the midcommissural point.</p>
        </>
      ),
    },
    {
      id: 'spine',
      title: 'Open the spinal canal',
      body: (
        <>
          <ol>
            <li>Choose <strong>Laminectomy</strong>, then the procedure on the right.</li>
            <li>Click a lamina or spinous process at the level you want. The opening is aligned with the spinal canal there.</li>
            <li>Adjust it with its handles or on the right, then choose <strong>Remove bone</strong>, or <strong>Open laminae</strong> for a laminoplasty.</li>
          </ol>
          <HelpTable
            nameWidth="10rem"
            head={['Procedure', 'What it does']}
            rows={[
              ['Laminectomy', 'Removes the spinous process and both laminae of a vertebra'],
              ['Hemilaminectomy', 'Removes the lamina of one side'],
              ['Laminotomy', 'Cuts a small window into one lamina'],
              ['Laminoplasty', 'Opens the laminae like a door on one side'],
              ['Facetectomy', 'Removes the facet joint of one side'],
            ]}
          />
          <p>If each vertebra is a structure of its own, laminectomy, hemilaminectomy and laminoplasty take the whole arch of the one you click. Turn on <strong>Also cut neighboring levels</strong> to cut everything inside the outline. If the spinal canal is not segmented, check the direction of the opening on the slices.</p>
          <p>Open the dura as in the head. <strong>Spinal canal</strong> on the right measures the canal at the crosshair, always as it was reconstructed, and how much of it cord and lesion take up in the step.</p>
        </>
      ),
    },
    {
      id: 'screws',
      title: 'Pedicle screws',
      body: (
        <>
          <p>Choose <strong>Pedicle screw</strong>, click the entry point on the bone, then a point along the pedicle, best on the axial slice. Set diameter and length on the right. The shaft is then checked against the model of the bone and of the canal:</p>
          <HelpTable
            nameWidth="11rem"
            head={['Result', 'What it means']}
            rows={[
              ['Breach', 'How far the shaft leaves the bone, in which direction, and at what depth'],
              ['Enters the canal', 'The shaft reaches into the canal, the dural sac or a nerve. A depth is given only while its axis stays outside and it does not pass through the whole structure'],
              ['Leaves the vertebra in front', 'The tip is outside of the bone'],
              ['Gertzbein–Robbins grade', 'A: no breach. B: less than 2 mm. C: 2 to 4 mm. D: 4 to 6 mm. E: more. Judged along the whole shaft, not only in the pedicle'],
            ]}
          />
          <p>The check compares shapes. It says nothing about bone quality, hold, or whether a screw of this size is suitable. Without a closed surface of the bone, no breach can be found.</p>
        </>
      ),
    },
    {
      id: 'exposure',
      title: 'Measure what is exposed',
      body: <p>Turn the 3D view to the direction in which you would look, open <strong>Exposure</strong> on the right, and choose <strong>From this view</strong>. You see how much of the target is visible, the widest and the narrowest working angle, and what is in the way. Every structure that is shown blocks the view, even a translucent one. <strong>Keep in this step</strong> adds the visible area and the narrowest angle to the step. Once you turn the view or change the step, the numbers no longer hold: measure again. A kept exposure is marked as out of date once something that can be in the way was moved, changed, hidden or shown.</p>,
    },
    {
      id: 'timeline',
      title: 'Steps',
      body: (
        <>
          <p>The first step keeps the anatomy as it was reconstructed. Surgery begins in a second one, and each further kind of work, such as the craniotomy after the skin incision, starts another. Anything else that is simulated in the first step opens a step of its own as well, such as moving or dividing a structure. <strong>Add step</strong> adds one yourself. The menu of a step can rename, duplicate, move and delete it, and set the view it is shown from. Each step has room for notes.</p>
          <p>When you change an earlier step, the later ones are marked as out of date. So are steps that were made from a surface that has been corrected or built again since. <strong>Update</strong> repeats their operations on the changed anatomy. A flap that you turned by hand keeps its angle, and a structure that you moved stays where you put it. If an operation cannot be repeated, no step is updated, and the message says what to do. Steps with work that cannot be repeated, such as sculpting or cutting a structure apart, are left as they are, and NeurOptra names them. Look at all of these steps again afterwards.</p>
          <p>A plan keeps the surface that it began with. If the tumor of the case has a newer one, <strong>Use the current surface</strong> under <strong>Extent of resection</strong> puts it into the plan.</p>
          <p>Play the steps with <Kbd>Space</Kbd>, or go through them with <Kbd>←</Kbd> and <Kbd>→</Kbd>. On a narrow screen, the button <strong>Details</strong> beside the steps opens the notes and what is out of date.</p>
        </>
      ),
    },
    {
      id: 'alternatives',
      title: 'Alternatives',
      body: (
        <p><strong>New alternative from here</strong>, in the menu of a step, makes another plan with the steps up to this one. The tab <strong>Plans</strong> below the views compares the figures of all plans, and the layout <strong>Compare steps</strong> shows two of them side by side. <Link href="/help/plans">More about plans</Link></p>
      ),
    },
  ],
};
