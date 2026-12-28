import clsx from 'clsx';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ReactNode } from 'react';
import { ResearchNotice } from '@/components/brand';
import { EntryLinks } from '@/components/landing/entry-links';
import { HeroDemo } from '@/components/landing/hero-demo';
import { Screens, type Screen } from '@/components/landing/screens';
import { Workflow } from '@/components/landing/workflow';
import { pageWidth } from '@/components/shell/page-width';
import { Badge, type Tone } from '@/components/ui';

const display = 'font-medium tracking-[-0.022em] [font-stretch:86%]';

const screens: Screen[] = [
  {
    name: 'workstation',
    title: 'Slices and model, linked',
    text: 'Axial, coronal and sagittal slices next to the 3D scene. A point picked in one view is found in all of them.',
    alt: 'NeurOptra workstation with three orthogonal MRI slices beside a 3D model of the head, a list of structures on the left and their properties on the right.',
  },
  {
    name: 'segmentation',
    title: 'Segmentation under review',
    text: 'Outlines over the original images, with the origin, the volume and the review state of every structure.',
    alt: 'Segmentation view: colored outlines of the structures on an MRI slice, a list of all structures with their volumes, and below it the origin and the review state of the tumor.',
  },
  {
    name: 'craniotomy',
    title: 'Craniotomy',
    text: 'A bone flap cut from the model of the skull and lifted off. The dura below is still closed.',
    alt: 'Simulated craniotomy: the scalp is folded down and a bone flap is lifted from the 3D model of the skull, which exposes the dura. The settings of the craniotomy are beside it.',
  },
  {
    name: 'timeline',
    title: 'Surgical timeline',
    text: 'A plan as a sequence of steps. Go back to any of them, or branch off to try another approach.',
    alt: 'Surgical plan with a timeline of six steps below the 3D view, up to the resection of the tumor.',
  },
];

const capabilities: { title: string; points: string[] }[] = [
  {
    title: 'Imaging',
    points: [
      'DICOM, NIfTI and NRRD as files, folders or ZIP archives. Large studies upload in parts and continue after an interruption.',
      'MRI and CT series of one patient in a common space. Every registration comes with quality checks that you accept or reject.',
    ],
  },
  {
    title: 'Segmentation',
    points: [
      'Automatic where the images show the structure, estimated from an atlas where they only suggest it, drawn by hand where neither is good enough.',
      'Every result starts as unreviewed. Approve, correct or reject it, and return to any earlier version.',
    ],
  },
  {
    title: 'Model editing',
    points: [
      'Cut, separate, smooth, move and repair single structures.',
      'The original reconstruction is never overwritten, and each edit reports how far it departs from it.',
    ],
  },
  {
    title: 'Surgical simulation',
    points: [
      'Incision and flap, craniotomy, dural opening, resection, bone removal at the spine, trajectories and implants.',
      'A plan keeps every step. Branch it to compare two approaches from the same starting point.',
    ],
  },
  {
    title: 'Measurement',
    points: [
      'Distance, angle, area, volume, and clearance to critical structures, computed from the geometry in patient space.',
      'Every number says whether it describes the original or the simulated anatomy.',
    ],
  },
  {
    title: 'Working together',
    points: [
      'Share a case with a colleague to view or to edit, until a date you set.',
      'Comments, version history and an audit log that shows who did what.',
    ],
  },
  {
    title: 'Export',
    points: [
      'Models as STL, OBJ, PLY or GLB. Segmentations as NIfTI, NRRD or DICOM SEG.',
      'Reports, presentations, measurement tables, still images and video.',
    ],
  },
];

const origins: { label: string; tone: Tone; text: string }[] = [
  { label: 'Original', tone: 'accent', text: 'The surface exactly as it was built from the segmentation.' },
  { label: 'Automated', tone: 'auto', text: 'Found by an algorithm in this patient’s images.' },
  { label: 'Estimated', tone: 'warn', text: 'Inferred from an atlas or a rule, not directly seen.' },
  { label: 'Edited', tone: 'ok', text: 'Changed by a person. The original reconstruction is kept.' },
  { label: 'Simulated', tone: 'sim', text: 'The result of a surgical step, not the patient’s anatomy.' },
];

const uses: { title: string; intro: string; items: { title: string; text: string }[] }[] = [
  {
    title: 'Clinical research and case preparation',
    intro: 'For neurosurgeons and study teams who want to understand a case in three dimensions before they discuss it.',
    items: [
      { title: 'See the relations', text: 'Look at a lesion together with vessels, ventricles, cranial nerves and skull instead of rebuilding them in your head from slices.' },
      { title: 'Compare approaches', text: 'Simulate two routes in separate branches and compare exposure, bone removal and clearance.' },
      { title: 'Plan a path', text: 'Place entry and target, follow the images along the path, and read the distance to what must not be touched.' },
    ],
  },
  {
    title: 'Teaching and training',
    intro: 'For departments that teach anatomy and approaches, with the bundled sample cases or their own de-identified imaging.',
    items: [
      { title: 'Take a head apart', text: 'Hide, separate and move structures one at a time until the region makes sense.' },
      { title: 'Plan as a resident', text: 'Give several residents the same case and go through their plans side by side.' },
      { title: 'Explain a procedure', text: 'Go through a stored plan step by step, or export it as a video for a lecture.' },
    ],
  },
];

const duties: { topic: string; software: string; institution: string }[] = [
  {
    topic: 'Access',
    software: 'Individual accounts, a second factor, roles, automatic sign-out and immediate revocation.',
    institution: 'Who receives an account, how identities are checked, and who reviews access.',
  },
  {
    topic: 'Patient data',
    software: 'De-identification during import, encryption per case, and no connection to outside services.',
    institution: 'The legal basis for processing, a risk assessment, backups, and the network it runs in.',
  },
  {
    topic: 'Traceability',
    software: 'Unchanged originals, versions of every edit, and an audit log that shows if entries were changed or removed.',
    institution: 'How long records are kept, and who looks at them.',
  },
  {
    topic: 'Accuracy',
    software: 'Deviation from the images, quality notes and the review state shown next to every result.',
    institution: 'Validation with your own scanners and protocols, and regulatory clearance before any clinical use.',
  },
];

function Section({ id, title, intro, children, className }: { id?: string; title: string; intro?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section id={id} aria-labelledby={id && `${id}-title`} className={clsx('scroll-mt-13 border-t border-line', className)}>
      <div className={clsx(pageWidth, 'py-16 lg:py-24')}>
        <h2 id={id && `${id}-title`} className={clsx(display, 'max-w-2xl text-[30px] leading-[1.12] lg:text-[40px]')}>{title}</h2>
        {intro && <p className="mt-4 max-w-2xl text-base text-dim">{intro}</p>}
        <div className="mt-10 lg:mt-14">{children}</div>
      </div>
    </section>
  );
}

export default function LandingPage() {
  const available = screens.filter((screen) => existsSync(join(process.cwd(), 'public', 'screens', `${screen.name}.webp`)));
  return (
    <main id="content">
      <section aria-labelledby="hero-title" className="overflow-hidden">
        <div className="grid grid-cols-1 lg:min-h-[min(calc(100dvh-3.25rem),56rem)] lg:grid-cols-[minmax(23rem,38%)_minmax(0,1fr)]">
          <div className="flex flex-col justify-center px-4 py-12 sm:px-6 lg:py-16 lg:pl-[max(2rem,calc((100vw-1720px)/2+2rem))] lg:pr-6">
            <h1 id="hero-title" className={clsx(display, 'text-[clamp(2.75rem,6.6vw,3.5rem)] leading-[0.98] lg:text-[clamp(3rem,5vw,5.5rem)]')}>
              From scan to surgical strategy.
            </h1>
            <p className="mt-6 max-w-lg text-[17px] leading-relaxed text-dim">
              NeurOptra turns MRI and CT into 3D anatomy that you can take apart, edit and measure in the browser. Rehearse an approach step by step, and keep every change traceable to the original images.
            </p>
            <EntryLinks className="mt-8 flex flex-wrap gap-3" />
            <ResearchNotice className="mt-10 max-w-md border-t border-line pt-4" />
          </div>
          <div className="relative h-[min(100vw,34rem)] min-h-96 lg:h-auto"><HeroDemo /></div>
        </div>
      </section>

      <section id="workflow" aria-labelledby="workflow-title" className="scroll-mt-13 border-t border-line">
        <div className={clsx(pageWidth, 'grid gap-x-10 gap-y-12 py-16 lg:py-24 xl:grid-cols-[minmax(0,19rem)_minmax(0,1fr)]')}>
          <div className="xl:sticky xl:top-28 xl:self-start">
            <h2 id="workflow-title" className={clsx(display, 'text-[30px] leading-[1.12] lg:text-[40px]')}>One case, five steps</h2>
            <p className="mt-4 max-w-md text-base text-dim">
              Everything happens in the coordinates of the patient, from the first slice to the exported plan. What you mark in an image is at the same place in the model.
            </p>
            <p className="mt-6 max-w-md text-[13px] text-faint xl:mt-10">
              The figure is traced from the ICBM 152 average brain, © 1993–2004 Louis Collins, McConnell Brain Imaging Centre, Montreal Neurological Institute, McGill University. It shows no patient.
            </p>
          </div>
          <Workflow />
        </div>
      </section>

      {available.length > 0 && (
        <Section title="The workstation" intro="Images, models and the plan share one screen. Each tool explains itself, and the ones you reach for most have a keyboard shortcut.">
          <Screens screens={available} />
        </Section>
      )}

      <Section id="capabilities" title="What you can do with a case">
        <dl className="border-b border-line">
          {capabilities.map((group) => (
            <div key={group.title} className="grid grid-cols-1 gap-x-10 gap-y-2 border-t border-line py-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,3fr)]">
              <dt className="text-base font-medium">{group.title}</dt>
              <dd className="grid grid-cols-1 gap-x-10 gap-y-2 md:grid-cols-2">
                {group.points.map((point) => <p key={point} className="text-[15px] text-dim">{point}</p>)}
              </dd>
            </div>
          ))}
        </dl>
      </Section>

      <Section
        title="Every structure says where it comes from"
        intro="A smooth surface looks equally convincing whether it was measured or guessed. NeurOptra therefore labels each one, in the workstation, in reports and in exported files."
        className="bg-surface"
      >
        <dl className="grid grid-cols-1 gap-x-10 gap-y-6 sm:grid-cols-2 lg:grid-cols-5">
          {origins.map((origin) => (
            <div key={origin.label}>
              <dt><Badge tone={origin.tone} className="px-2 py-0.5 text-sm">{origin.label}</Badge></dt>
              <dd className="mt-2 text-dim">{origin.text}</dd>
            </div>
          ))}
        </dl>
      </Section>

      <Section title="In the department and in the classroom">
        <div className="grid grid-cols-1 gap-x-16 gap-y-12 lg:grid-cols-2">
          {uses.map((use) => (
            <div key={use.title}>
              <h3 className="text-xl font-medium">{use.title}</h3>
              <p className="mt-2 max-w-xl text-dim">{use.intro}</p>
              <dl className="mt-6">
                {use.items.map((item) => (
                  <div key={item.title} className="grid grid-cols-1 gap-x-6 gap-y-1 border-t border-line py-4 sm:grid-cols-[11rem_minmax(0,1fr)]">
                    <dt className="font-medium">{item.title}</dt>
                    <dd className="text-dim">{item.text}</dd>
                  </div>
                ))}
              </dl>
            </div>
          ))}
        </div>
      </Section>

      <Section
        id="responsibility"
        title="Research and education only"
        intro="NeurOptra is not a medical device. It has no regulatory clearance, it is not clinically validated, and it must not be used to decide on or guide the treatment of a patient. It runs on the servers of the institution that installs it, and some duties can only be met there."
      >
        <div role="table" aria-label="Division of responsibility" className="border-b border-line">
          <div role="row" className="hidden gap-x-10 pb-3 font-medium md:grid md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_minmax(0,2fr)]">
            <span role="columnheader" className="sr-only">Topic</span>
            <span aria-hidden />
            <span role="columnheader">What the software provides</span>
            <span role="columnheader">What your institution must establish</span>
          </div>
          {duties.map((duty) => (
            <div role="row" key={duty.topic} className="grid grid-cols-1 gap-x-10 gap-y-2 border-t border-line py-5 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_minmax(0,2fr)]">
              <span role="rowheader" className="text-base font-medium">{duty.topic}</span>
              <span role="cell" className="text-dim"><span className="block text-[13px] text-faint md:hidden">The software provides</span>{duty.software}</span>
              <span role="cell" className="text-dim"><span className="block text-[13px] text-faint md:hidden">Your institution must establish</span>{duty.institution}</span>
            </div>
          ))}
        </div>
      </Section>

      <section className="border-t border-line bg-surface">
        <div className={clsx(pageWidth, 'flex flex-wrap items-end justify-between gap-x-10 gap-y-8 py-16')}>
          <div>
            <h2 className={clsx(display, 'max-w-2xl text-[30px] leading-[1.12] lg:text-[40px]')}>Start with a sample case</h2>
            <p className="mt-4 max-w-xl text-base text-dim">A right frontal glioma and an intradural tumor of the lumbar spine are included, with images, segmented structures and 3D models. Both are synthetic and contain no patient data.</p>
          </div>
          <EntryLinks className="flex flex-wrap gap-3" />
        </div>
      </section>
    </main>
  );
}
