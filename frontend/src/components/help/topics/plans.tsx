import Link from 'next/link';
import { HelpTable, type HelpTopic } from '../parts';

export const plans: HelpTopic = {
  slug: 'plans',
  title: 'Plans',
  summary: 'Stages, branches, the preferred plan, reports and measurement tables.',
  intro: <p>A plan is a simulated operation. It consists of stages, from the intact anatomy to the final result, and it never changes the original models.</p>,
  sections: [
    {
      id: 'stages',
      title: 'Stages',
      body: (
        <>
          <p>Each stage shows the anatomy after one more step, with its own camera, measurements, notes and trajectories. You build stages in the workstation and can go back to any of them.</p>
          <p>Work in the workstation is saved automatically.</p>
        </>
      ),
    },
    {
      id: 'branches',
      title: 'Compare alternatives',
      body: (
        <>
          <p>To try another approach, create a <strong>branch</strong>: a new plan that starts from a stage of the first one. The Plans tab shows branches below the plan they came from. A <strong>duplicate</strong> copies the whole plan instead.</p>
          <p>Mark the plan you settled on as <strong>preferred</strong>. It is shown first.</p>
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
            ['Report (PDF)', 'Case details, structures with their origin and review state, stages, measurements and trajectories', 'Plans tab, or the workstation, which adds images of the stages'],
            ['Presentation (PPTX)', 'The same as slides that you can edit', 'Plans tab, or the workstation'],
            ['Measurements (CSV)', 'One row per measurement and per result of a step, with a column that tells original from simulated anatomy', 'Plans tab'],
          ]}
        />
      ),
    },
    {
      id: 'delete',
      title: 'Delete a plan',
      body: <p>Deleting a plan also deletes the simulated surfaces that belong to it. Branches that were made from it stay. The models and images of the case are not affected. To give a plan to somebody else, <Link href="/help/sharing">share the case</Link>.</p>,
    },
  ],
};
