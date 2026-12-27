import { Kbd } from '@/components/ui';
import { TOOLS, type ToolInfo } from '@/workstation/tools/catalog';
import { HelpTable, type HelpTopic } from '../parts';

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
    { id: 'view', title: 'Look around', body: <ToolTable groups={['view']} /> },
    { id: 'measure', title: 'Measure', body: <ToolTable groups={['measure']} /> },
    { id: 'segment', title: 'Correct a segmentation', body: <ToolTable groups={['segment']} /> },
    { id: 'edit', title: 'Edit a model', body: <ToolTable groups={['select', 'shape']} /> },
    { id: 'surgery', title: 'Simulate surgery', body: <ToolTable groups={['access', 'remove', 'plan']} /> },
  ],
};
