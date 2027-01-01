import Link from 'next/link';
import { HelpTable, type HelpTopic } from '../parts';

export const plans: HelpTopic = {
  slug: 'plans',
  title: 'Plans',
  summary: 'Steps, branches, the preferred plan, reports and measurement tables.',
  intro: <p>A plan is a simulated operation. It consists of steps, from the intact anatomy to the final result, and it never changes the original models.</p>,
  sections: [
    {
      id: 'steps',
      title: 'Steps',
      body: (
        <>
          <p>Each step shows the anatomy after one more part of the surgery, with its own camera, measurements, notes and trajectories. You add steps on the timeline of the workstation and can go back to any of them.</p>
          <p>Work in the workstation is saved automatically.</p>
        </>
      ),
    },
    {
      id: 'versions',
      title: 'Earlier versions',
      body: (
        <p>Every save is kept as a version for 24 hours. After that the last version of each hour remains, and after 30 days the last one of each day. Return to one with <strong>Earlier versions</strong>, in the menu of a plan on the Plans tab, or on the tab <strong>History</strong> in the workstation. It is saved as a new version, so nothing is overwritten.</p>
      ),
    },
    {
      id: 'branches',
      title: 'Compare alternatives',
      body: (
        <>
          <p>To try another approach, create a <strong>branch</strong>: a new plan that starts with the steps of the first one. In the workstation, <strong>New alternative from here</strong> does the same from an earlier step. The Plans tab shows branches below the plan they came from. A <strong>duplicate</strong> copies the whole plan instead.</p>
          <p>Mark the plan you settled on as <strong>preferred</strong>. The lists of plans show this mark, and the report of the plan says so.</p>
        </>
      ),
    },
    {
      id: 'numbers',
      title: 'What the numbers refer to',
      body: (
        <>
          <p>Every measurement says whether it was taken on the <strong>original</strong> or on the <strong>simulated</strong> anatomy. The volume of a tumor before a resection is an original value; the residual volume is a simulated one. Reports and tables keep the two apart, and you should too when you quote them.</p>
          <p>Distances and volumes are computed from the geometry in patient coordinates, not from the picture on the screen.</p>
        </>
      ),
    },
    {
      id: 'report',
      title: 'Reports and tables',
      body: (
        <HelpTable
          head={['Document', 'Content', 'Where']}
          rows={[
            ['Report (PDF)', 'What to settle before you rely on the plan, case details, structures with their origin and review state, steps, measurements and trajectories', 'Plans tab, or the workstation, which adds images of the steps'],
            ['Presentation (PPTX)', 'The same as slides that you can edit', 'Plans tab, or the workstation'],
            ['Measurements (CSV)', 'One row per measurement and per result of a step, and the paths, the surfaces and the extent of resection. Columns tell original from simulated anatomy, and whether a value still fits the step', 'Plans tab, or the workstation'],
            ['Picture (PNG)', 'The 3D view or all views as arranged, with a line that says what it shows: a reconstruction, imported models or a simulated plan', 'Workstation'],
            ['Video (MP4 or WebM)', 'All steps of a plan, or one turn around the model', 'Workstation'],
          ]}
        />
      ),
    },
    {
      id: 'delete',
      title: 'Delete a plan',
      body: <p>Deleting a plan also deletes the simulated surfaces that belong to it. Branches that were made from it stay. The models and images of the case are not affected. If somebody else has saved the plan in the meantime, NeurOptra says who it was and asks once more. To give a plan to somebody else, <Link href="/help/sharing">share the case</Link>.</p>,
    },
  ],
};
