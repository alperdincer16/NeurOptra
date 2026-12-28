import Link from 'next/link';
import { Kbd } from '@/components/ui';
import { TOOLS, type ToolInfo } from '@/workstation/tools/catalog';
import { Caution, HelpTable, type HelpTopic } from '../parts';

/** Tools of one mode, taken from the catalog of the workstation so that names and keys always match. */
function ToolTable({ groups }: { groups: ToolInfo['group'][] }) {
  return (
    <HelpTable
      nameWidth="11rem"
      head={['Tool', 'What it does', 'Key']}
      rows={TOOLS.filter((tool) => groups.includes(tool.group)).map((tool) => [
        <span key="name" className="inline-flex items-center gap-2 whitespace-nowrap"><tool.icon size={15} aria-hidden className="text-faint" />{tool.label}</span>,
        tool.description,
        tool.shortcut ? <Kbd key="key">{tool.shortcut}</Kbd> : null,
      ])}
    />
  );
}

export const workstation: HelpTopic = {
  slug: 'workstation',
  title: 'Workstation',
  summary: 'Slices, 3D view, editing tools and surgical simulation.',
  intro: <p>The workstation shows the images, the model and the plan of a case on one screen. All views share the same coordinates: the crosshair marks the same point in each of them.</p>,
  sections: [
    {
      id: 'screen',
      title: 'What is where',
      body: (
        <>
          <HelpTable
            nameWidth="11rem"
            head={['Area', 'What it shows']}
            rows={[
              ['Views', 'Axial, coronal and sagittal slices and the 3D view'],
              ['Anatomy, on the left', 'Images, structures, trajectories, measurements and notes. Hide what you do not need, or make it transparent.'],
              ['Properties, on the right', 'The settings of the active tool, the selected structure, and how the images are displayed'],
              ['Below the views', 'The steps of the plan, other plans, saved views, the history of your changes, and comments'],
            ]}
          />
          <p>Choose <strong>Layout</strong> at the top to arrange the views, to compare two series in the same plane, or to hide a panel. Drag the lines between the areas to resize them. <Kbd>Z</Kbd> enlarges the view you clicked last, and brings the others back.</p>
        </>
      ),
    },
    {
      id: 'modes',
      title: 'Four modes',
      body: (
        <>
          <p>The mode at the top of the screen decides which tools are offered.</p>
          <ul>
            <li><strong>Review</strong>: look at images and models, compare series, measure.</li>
            <li><strong>Segment</strong>: create and correct masks on the images and turn them into surfaces.</li>
            <li><strong>Edit model</strong>: correct the reconstructed surfaces themselves.</li>
            <li><strong>Surgery</strong>: simulate incisions, craniotomy, drilling, resection and trajectories, step by step.</li>
          </ul>
        </>
      ),
    },
    {
      id: 'mouse',
      title: 'Mouse and touch',
      body: (
        <>
          <HelpTable
            nameWidth="11rem"
            head={['Action', '3D view', 'Slices']}
            rows={[
              ['Drag', 'Turn the model, or use the tool', 'Move the crosshair, or use the tool'],
              ['Click with Navigate', 'Place the crosshair and select the structure', 'Place the crosshair'],
              ['Double-click with Navigate', 'Turn the model around this point from now on', ''],
              ['Right button, drag', 'Turn the model while a tool is active', 'Change contrast and brightness'],
              ['Middle button, drag', 'Move the view', 'Move the image'],
              ['Wheel', 'Zoom', 'Scroll through the slices. With Ctrl: zoom'],
              ['Alt and wheel', 'Change the size of the brush or burr', 'Change the size of the brush'],
              ['Two fingers', 'Move, zoom and turn', 'Move and zoom'],
            ]}
          />
          <p>To see oblique slices, choose Navigate and drag one of the circles on the crosshair. <strong>Straighten oblique slices</strong> under Properties leads back.</p>
          <p>Press <Kbd>?</Kbd> in the workstation for a list of all keyboard shortcuts. The line at the bottom of the screen says what the active tool expects next.</p>
        </>
      ),
    },
    { id: 'view', title: 'Look around', body: <ToolTable groups={['view']} /> },
    { id: 'measure', title: 'Measure', body: <ToolTable groups={['measure']} /> },
    {
      id: 'check',
      title: 'Check a model against the images',
      body: (
        <>
          <p><strong>Outlines of surfaces</strong> under Properties draws the surfaces of the 3D view on the slices. Where an outline leaves the border that you see in the image, the model is wrong. Correct the segmentation and update the surface, or correct the surface itself.</p>
          <p>An <strong>overlay</strong> shows a second series in color on the first one, for example a CT on an MRI. It can only be as accurate as the <Link href="/help/imaging">registration</Link> of the two.</p>
        </>
      ),
    },
    {
      id: 'segment',
      title: 'Correct a segmentation',
      body: (
        <>
          <ToolTable groups={['segment']} />
          <p>Changes are saved by themselves as a new version of the segmentation. The surface follows when you choose <strong>Update surface</strong>.</p>
        </>
      ),
    },
    {
      id: 'edit',
      title: 'Edit a model',
      body: (
        <>
          <ToolTable groups={['select', 'shape']} />
          <p>An edit of a reconstruction applies to every step that shows the structure as reconstructed. The original stays in the list of versions. <strong>Compare</strong> beside it shows in colors how far the surface has moved.</p>
        </>
      ),
    },
    {
      id: 'surgery',
      title: 'Simulate surgery',
      body: (
        <>
          <ToolTable groups={['access', 'remove', 'plan']} />
          <p>Work from the outside to the inside. When you outline a craniotomy or an opening of the dura, <strong>Not exposed yet</strong> names the layers that still cover it and how much of the outline they hide.</p>
        </>
      ),
    },
    {
      id: 'timeline',
      title: 'Steps and alternatives',
      body: (
        <>
          <p>The first step shows the anatomy as reconstructed. Surgery begins in a second one, and each further kind of work, such as the craniotomy after the skin incision, starts another. You can also add, rename, reorder and delete steps on the timeline.</p>
          <p>When you change an earlier step, the later ones are marked as out of date. <strong>Update</strong> repeats their operations on the changed anatomy. Steps with work that cannot be repeated, such as sculpting, are left as they are, and NeurOptra names them.</p>
          <p><strong>New alternative from here</strong>, in the menu of a step, makes another plan with the steps up to this one. The Plans tab below the views compares the figures of all plans, and the layout <strong>Compare steps</strong> shows two of them side by side.</p>
        </>
      ),
    },
    {
      id: 'trajectories',
      title: 'Check a trajectory',
      body: (
        <>
          <p>For the selected trajectory, <strong>Nearby structures</strong> lists the distance from the edge of the corridor to each visible surface, and which structures it crosses. It warns when the path cuts into a structure that is marked as critical. Vessels, ventricles, fiber tracts, the brainstem, nerves, and the spinal cord and canal are marked from the start; you can change this in the menu of each structure.</p>
          <p><strong>Views along the path</strong> shows what a probe, a microscope or an endoscope would see from there.</p>
          <Caution><p>Only structures that exist as a model can be checked. Brain shift and the inaccuracy of images and registration are not included in the distances.</p></Caution>
        </>
      ),
    },
    {
      id: 'saving',
      title: 'Saving',
      body: (
        <>
          <p>Your work is saved a few seconds after each change. The top bar shows <strong>Saved</strong>, or <strong>Not saved</strong> when the server cannot be reached. In that case your work stays in the window and is saved as soon as possible: leave the window open.</p>
          <p>When you open the case again, it shows the plan, the step and the views where you stopped.</p>
          <p>If somebody else has changed the same plan, NeurOptra asks what to do: keep your version as a new plan, or discard it and open theirs.</p>
          <p>In a case that was shared with you for viewing you can look around and measure, but nothing is stored.</p>
        </>
      ),
    },
    {
      id: 'graphics',
      title: 'When the 3D view is slow',
      body: <p>The note <strong>Software rendering</strong> at the bottom of the screen means that the browser draws without the graphics card. Turn on hardware acceleration in the settings of the browser. Hiding structures and closing other tabs with images helps as well.</p>,
    },
  ],
};
