import Link from 'next/link';
import { Kbd } from '@/components/ui';
import { HelpTable, type HelpTopic } from '../parts';
import { ToolTable } from '../tool-table';

export const workstation: HelpTopic = {
  slug: 'workstation',
  title: 'Workstation',
  summary: 'Slices and 3D view, measuring, and the tools for segmentations and models.',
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
              ['At the top', 'The way back to the case, the mode, undo and redo, whether everything is saved, Layout, Export and help. Below it the tools of the mode'],
              ['Views', 'Axial, coronal and sagittal slices and the 3D view'],
              ['Anatomy, on the left', 'Images, structures, trajectories, fiber tracts, measurements and notes'],
              ['Properties, on the right', 'The settings of the active tool, the selected object, and how the images are displayed'],
              ['Timeline, below the views', 'The steps of the plan, other plans, saved views, the history of your changes, and comments'],
              ['At the bottom edge', 'What the active tool expects next, and work that is still running'],
            ]}
          />
          <p>Choose <strong>Layout</strong> to arrange the views, or to hide a panel. <strong>Compare images</strong> shows two series in the same plane; choose the second one on the right, under <strong>Second pane</strong>. <strong>Compare steps</strong> shows two steps or plans in 3D. Drag the lines between the areas to resize them. <Kbd>Z</Kbd> enlarges the view that the pointer was in last, and brings the others back. <strong>Only the views</strong>, or <Kbd>Shift</Kbd> <Kbd>Z</Kbd>, puts away all bars and panels until you choose <strong>Show all controls</strong> at the bottom edge.</p>
          <p>In a small window, such as on a tablet, the workstation opens with the views alone. The three buttons at the top open a panel; in a window narrower than 700 pixels, the menu <strong>Layout</strong> does. The panels at the sides then lie over the views, one at a time. Where the names of all tools do not fit in a row, only the chosen tool keeps its name. Point at another one to read what it is.</p>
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
            <li><strong>Surgery</strong>: simulate the operation, step by step. It has <Link href="/help/surgery">a page of its own</Link>.</li>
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
              ['Shift and right button, drag', 'Move the view', 'Change contrast and brightness'],
              ['Wheel', 'Zoom', 'Scroll through the slices, one for each notch. With Ctrl: zoom'],
              ['Alt and wheel', 'Change the size of the brush, burr or outline', 'Change the size of the brush or burr'],
              ['Two fingers', 'Move, zoom and turn', 'Move and zoom'],
            ]}
          />
          <p>The slider at the right edge of a slice moves by whole slices as well. <strong>Between two slices</strong> on a pane means that the crosshair lies between two of them and the picture is a mix of both.</p>
          <p>To see oblique slices, choose Navigate and drag one of the circles on the crosshair. <strong>Straighten oblique slices</strong> under Properties leads back.</p>
          <p>Press <Kbd>?</Kbd> in the workstation for a list of all keyboard shortcuts.</p>
        </>
      ),
    },
    {
      id: 'view',
      title: 'Look around',
      body: (
        <>
          <ToolTable groups={['view']} />
          <p>The menu <strong>Views</strong> in the corner of the 3D view shows the whole model from each of its six sides, and in the surgeon’s line of sight in common approaches. It can also <strong>Show everything</strong> and switch to a <strong>Parallel projection</strong>, in which sizes do not depend on the distance. On the tab <strong>Views</strong> below, <strong>Save this view</strong> keeps a view under a name.</p>
          <p>The selected structure and the one under the pointer are named. <strong>Names of structures</strong> on the right, or <Kbd>Shift</Kbd> and <Kbd>L</Kbd>, names all structures in view. When all names are shown, exported pictures have them, too; reports and videos have none.</p>
        </>
      ),
    },
    {
      id: 'images',
      title: 'How the images are shown',
      body: (
        <>
          <p>Click a series under <strong>Images</strong> on the left to make it the main image. <strong>Images on the slices</strong> on the right says how it is drawn:</p>
          <HelpTable
            nameWidth="12rem"
            head={['Setting', 'What it does']}
            rows={[
              ['Volume', 'Appears for a series with several volumes, such as diffusion, perfusion or functional MRI: which one is shown.'],
              ['Window', 'Contrast and brightness. For CT there are presets such as Brain, Bone and Vessels.'],
              ['Overlay', 'Shows a second series in color on the main image. Its name stands on the slices. It is only as accurate as the registration of the two.'],
              ['Slab', 'Shows the maximum, the minimum or the average of several slices at once, for example for vessels.'],
              ['Outlines of surfaces', 'Draws the surfaces of the 3D view on the slices.'],
              ['Mask fill', 'How strongly masks are colored in.'],
              ['Patient’s right', 'On the left of the screen, as radiologists are used to, or on the right.'],
              ['Smooth between voxels', 'Off shows each voxel as it is stored.'],
            ]}
          />
          <p>These settings change the picture, never the data.</p>
        </>
      ),
    },
    {
      id: 'structures',
      title: 'Structures in 3D',
      body: (
        <>
          <p>Every row under <strong>Structures</strong> has an eye to hide the structure, its color, its name, a slider for opacity, and a lock. A lock belongs to the step: no tool changes the structure there, and if it is built again, the step keeps the earlier surface unless the images were moved in between. What you did before you pressed the lock is kept: strokes of the drill, the aspirator, <strong>Sculpt</strong> and the <strong>Surface eraser</strong>, a region that you moved, and the angle of a flap. The menu of a row can isolate, rename and duplicate the structure, move it to another group of the list, and mark it as <strong>Critical structure</strong>, so that trajectories warn about it. <strong>Remove from this step</strong> takes it out of the step that you see; <strong>Delete from the case</strong> deletes the surface with all its versions, for everybody. Only the owner of the case can delete a surface that was built from its images.</p>
          <p>A dot marks what a surgical step changed or created, and <strong>est.</strong> an estimate. A warning sign means that the structure or fiber tract belongs to a series that is not known to be aligned with the reference series, or that its mask was changed or its series moved after it was made or imported. It also stands at a surface or fiber tract for which no series was named at the import, unless all series of the case lay in one place then, and at a piece that a step has cut from any of these. It stays when the series is deleted. It also stands at a structure of which the plan keeps an earlier surface than the case has now: see <Link href="/help/surgery#timeline">Steps</Link>. Without a sign, the place can still be wrong: compare what you imported with the images. A line above the list counts the structures that nobody has compared with the images; <strong>Review</strong> leads to them.</p>
          <p>To look inside:</p>
          <ul>
            <li><strong>See through the layers</strong>, in the menu of the list, makes skin, muscle, bone, dura and brain translucent. <strong>Solid layers</strong> leads back.</li>
            <li><strong>Clip planes</strong> on the right cut the scene open along a plane. The cut faces show the image. Nothing is removed from the structures. The drill and the aspirator do not work on the cut faces.</li>
            <li><strong>Image in 3D</strong> on the right adds the slices to the 3D view, or shows the image itself as <strong>Volume rendering</strong>. A click on it sets the crosshair on what you see there.</li>
            <li><strong>Light</strong> on the right sets how bright the surfaces are lit, and whether the light comes from the camera or stays above the patient’s head.</li>
          </ul>
          <p>In the mode <strong>Segment</strong>, the right side shows the masks instead of these settings.</p>
        </>
      ),
    },
    {
      id: 'measure',
      title: 'Measure',
      body: (
        <>
          <ToolTable groups={['measure']} />
          <p>A measurement belongs to the step in which you take it. Click it to see its value on the right, whether it was taken on the original or on the simulated anatomy, and whether the structure has changed since. Between two structures it counts as simulated as soon as one of them was changed by a step. An area on the model is that of the surface inside the outline. Where this cannot be told, for example because the surface has an opening or an edge there, you get the <strong>Area straight across</strong> the outline instead, and a message says why. An outline that crosses itself is not measured.</p>
          <p>Volumes and surface areas need no tool: they are shown for the selected structure. <strong>Units</strong> on the right shows volumes in mL or in cm³; the number is the same.</p>
        </>
      ),
    },
    {
      id: 'check',
      title: 'Check a model against the images',
      body: (
        <p>Turn on <strong>Outlines of surfaces</strong> and scroll through the slices. Where an outline leaves the border that you see in the image, the model is wrong. Correct the segmentation and update the surface, or correct the surface itself.</p>
      ),
    },
    {
      id: 'segment',
      title: 'Correct a segmentation',
      body: (
        <>
          <ToolTable groups={['segment']} />
          <p>Choose a segmentation in the list on the right first, or create an empty one with <strong>New</strong>. <strong>Automatic</strong> starts an automatic segmentation of the images shown. The brush can paint across several slices at once, spare other masks, and take only voxels with values in a range. The range is that of the image the segmentation belongs to.</p>
          <p><strong>Refine</strong> changes the whole mask: threshold, grow or shrink, smooth, keep only the largest parts, keep or remove the part at the crosshair, fill enclosed holes, fill the slices between two that you drew, and combine it with another mask, also of another aligned image. Smoothing removes thin and small parts and says so. To fill slices, the ones on screen have to show whole layers of the image; <strong>Align slices</strong> turns them that way. Erase what you outlined before that.</p>
          <p>Changes are saved by themselves as a new version of the segmentation. The surface follows when you choose <strong>Update surface</strong>. <strong>Smoothing</strong> decides how much of the voxel steps remains visible; at every setting the surface stays within 0.6 of the longest voxel edge. When you have compared the result with the images, choose <strong>Approve</strong> or <strong>Reject</strong>.</p>
          <p>If the same segmentation was changed or deleted elsewhere while you edited it, nothing is overwritten. Your edits stay in the window until you choose <strong>Keep as new segmentation</strong> or <strong>Discard edits</strong>.</p>
        </>
      ),
    },
    {
      id: 'edit',
      title: 'Edit a model',
      body: (
        <>
          <ToolTable groups={['select', 'shape']} />
          <p>Select a structure to see what else can be done with it:</p>
          <HelpTable
            nameWidth="12rem"
            head={['On the right', 'What it is for']}
            rows={[
              ['Selected region', 'Extrude, separate or delete the vertices, edges or faces you selected'],
              ['Repair and optimize', 'Check the surface for holes, overlapping parts and parts that are inside out; repair it, close holes, smooth, and change the number of triangles'],
              ['Separate and combine', 'Split loose parts; unite, subtract or intersect two structures, hidden ones too; merge solids that do not overlap; turn the surface into a mask where the step shows it'],
              ['Versions', 'Compare the shown version with another in colors, or use an earlier one'],
            ]}
          />
          <p>An edit of a reconstruction applies to every step that shows the structure as reconstructed, so it is refused while one of them has the structure locked. The original stays in the list of versions. Tools that are meant to keep the shape say how far the surface has moved, and warn when it is more than 1 mm or when the volume changes by more than 5%; an open structure is measured as if its openings were closed. While something is being calculated, you can end it with <strong>Stop</strong> in the note at the top of the views; stopping changes nothing, and strokes of the drill or the aspirator that you made meanwhile are kept. Loading, saving and work of the server cannot be stopped.</p>
          <p>Moving a structure, dividing it, and uniting or merging it with another are different: they belong to the step in which you do them and count as simulated, because the anatomy of the patient does not look like that. In the first step they open a new one. Where a step shows a structure changed or moved, the tools above change it in that step only, and this counts as simulated as well.</p>
        </>
      ),
    },
    {
      id: 'saving',
      title: 'Saving and resuming',
      body: (
        <>
          <p>Your work is saved a few seconds after each change. The top bar shows <strong>Saved</strong>, or <strong>Not saved</strong> when the server cannot be reached. In that case your work stays in the window and is saved as soon as possible: leave the window open. If the server refuses to store something, for example because the storage is full, point at the words to see the reason, and click them to try again once that is settled. A segmentation that was changed or deleted elsewhere is not saved by itself; it waits for your decision.</p>
          <p>When you leave the workstation, also with the Back button of the browser, your changes are saved first, and you are asked if something cannot be saved. When you open the case again, it shows the plan, the step and the views where you stopped. Undo covers the last 200 changes since you opened the plan. For anything older, the tab <strong>History</strong> lists the saved versions.</p>
          <p>If the same plan was changed elsewhere, by somebody else or by you in another window, NeurOptra asks what to do: keep your version as a new plan, or discard it and open the stored one.</p>
          <p>In a case that was shared with you for viewing you can look around and measure, but nothing is stored.</p>
        </>
      ),
    },
    {
      id: 'export',
      title: 'Export',
      body: (
        <>
          <HelpTable
            nameWidth="8rem"
            head={['Export', 'What you get']}
            rows={[
              ['Report', 'A PDF or a presentation with pictures of the steps you choose, or the measurements as CSV'],
              ['Models', 'Surfaces as STL, OBJ, PLY or GLB, as they are in a step, or as reconstructed with your corrections'],
              ['Masks', 'Segmentations as NIfTI, NRRD or DICOM SEG'],
              ['Picture', 'The 3D view or all views as a PNG file, with a line that says what it shows: a reconstruction, imported models or a simulated plan'],
              ['Video', 'All steps of the plan or one turn around the model. It is made in your browser; nothing is uploaded.'],
            ]}
          />
          <p>An export waits until all surfaces, fiber tracts, images and masks that it shows have been loaded. When it holds structures that nobody has compared with the images, or that somebody rejected, the window says so first, and <strong>Review</strong> leads to them. If you may only view a case, reports, presentations and the table of measurements show the plan as it is stored, and a message names what is on your screen and not in the file. Models, pictures and videos show your screen.</p>
          <p>Exported files leave the protection of NeurOptra. See <Link href="/help/plans#report">Reports and tables</Link> and <Link href="/help/models#export">Export models</Link>.</p>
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
