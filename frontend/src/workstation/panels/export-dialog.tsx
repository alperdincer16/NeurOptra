'use client';
/** Everything that leaves the application as a file. Each tab says what the file contains and what it does not. */
import { Download } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { Banner, Button, Checkbox, Dialog, NumberField, Progress, Segmented, SelectField, TabPanel, Tabs, TextArea, toast } from '@/components/ui';
import type { Mesh, PlanStage, ReviewStatus } from '@/lib/api/types';
import { formatMeasure, plural } from '@/lib/format';
import { fromImages, useCase } from '../state/case';
import { listed } from '../state/complete';
import {
  exportable, exportMasks, exportMeasurements, exportModels, exportPicture, exportReport, exportVideo, panesSize, REPORT_SECTIONS, stepsOnPanes,
  type ExportItem, type ModelExport, type ModelFormat, type PictureSpec, type Remark, type ReportSpec,
} from '../state/exports';
import { usePlan, useStage } from '../state/plan';
import { goToReview, unconfirmed, unconfirmedWords } from '../state/review';
import { useView } from '../state/view';
import { videoSeconds } from '../timeline/recorder';
import { SCENE_BACKGROUND } from '../views/scene-pane';

type Tab = 'report' | 'models' | 'masks' | 'picture' | 'video';

export function ExportDialog({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<Tab>('report');
  const [busy, setBusy] = useState(false);
  const phi = useCase((s) => s.case?.contains_phi ?? false);
  const shared = { busy, setBusy, onClose };
  return (
    <Dialog open size="lg" title="Export" preventClose={busy} onOpenChange={(open) => !open && onClose()}>
      {phi && <Banner tone="warn" className="mb-3" title="This case contains identifying patient data">Check that you are allowed to export it before you continue.</Banner>}
      <Tabs
        value={tab}
        onChange={(next) => !busy && setTab(next)}
        tabs={[{ value: 'report', label: 'Report' }, { value: 'models', label: 'Models' }, { value: 'masks', label: 'Masks' }, { value: 'picture', label: 'Picture' }, { value: 'video', label: 'Video' }]}
      >
        <TabPanel value="report" className="pt-4 [&>div]:min-h-[25rem]"><Report {...shared} /></TabPanel>
        <TabPanel value="models" className="pt-4 [&>div]:min-h-[25rem]"><Models {...shared} /></TabPanel>
        <TabPanel value="masks" className="pt-4 [&>div]:min-h-[25rem]"><Masks {...shared} /></TabPanel>
        <TabPanel value="picture" className="pt-4 [&>div]:min-h-[25rem]"><Picture {...shared} /></TabPanel>
        <TabPanel value="video" className="pt-4 [&>div]:min-h-[25rem]"><Video {...shared} /></TabPanel>
      </Tabs>
    </Dialog>
  );
}

/** A file has been handed over. What is on the screen and not in it is said beside that, until somebody closes it. */
export function sayExported(what: string, remark?: Remark | null | void): void {
  toast.success(`${remark?.made ?? what} exported`, { description: 'The file is in your downloads folder.' });
  if (remark) toast.warn(remark.title, { description: remark.description, durationMs: 0 });
}

interface TabProps { busy: boolean; setBusy: (busy: boolean) => void; onClose: () => void }
/** Runs an export and closes the dialog when the file has been handed over. */
function useExport({ setBusy, onClose }: TabProps) {
  return async (what: string, task: () => Promise<Remark | null | void>): Promise<void> => {
    setBusy(true);
    try {
      const remark = await task();
      setBusy(false);
      onClose();
      sayExported(what, remark);
    } catch (error) {
      setBusy(false);
      if (!(error instanceof DOMException && error.name === 'AbortError')) toast.error(`${what} not exported`, error);
    }
  };
}

const Row = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="grid grid-cols-[8.5rem_1fr] items-baseline gap-3 max-sm:grid-cols-1 max-sm:gap-1">
    <span className="text-[13px] font-medium">{label}</span>
    <div className="min-w-0">{children}</div>
  </div>
);
/** What the file is and is not, beside the button that makes it. */
const Finish = ({ note, children }: { note: ReactNode; children: ReactNode }) => (
  <div className="mt-auto flex items-end justify-between gap-4 border-t border-line pt-3 max-sm:flex-col max-sm:items-stretch">
    <p className="max-w-96 self-center text-[13px] text-dim">{note}</p>
    <div className="flex shrink-0 gap-2">{children}</div>
  </div>
);

/**
 * Structures of the patient that go into the file although nobody has compared them with the images, or although
 * somebody has rejected them. What a plan has made is not in the images; it is as good as the structure it was cut from.
 */
const toReview = (meshes: Mesh[]): Mesh[] => [...new Set(meshes.flatMap((mesh) => fromImages(mesh) ?? []))];
function ReviewFirst({ items, busy, onClose }: { items: { review_status: ReviewStatus | null; segmentation_id: string | null }[]; busy: boolean; onClose: () => void }) {
  const readOnly = useCase((s) => s.readOnly);
  const found = unconfirmed(items);
  const [first] = [...found.rejected, ...found.open];
  if (!first) return null;
  const look = () => {
    onClose();
    goToReview(first.segmentation_id);
  };
  return (
    <Banner tone="warn" title={unconfirmedWords(found)} action={!readOnly && <Button size="sm" disabled={busy} onClick={look}>Review</Button>}>
      Compare every structure with the images before others rely on this file.
    </Banner>
  );
}
/** Whoever exports what nobody has approved, does it knowingly. */
const knowingly = (action: string, items: { review_status: ReviewStatus | null }[]): string => (unconfirmedWords(unconfirmed(items)) ? `${action} anyway` : action);

interface Item { id: string; name: string; color: string; note?: string }
function Choose({ items, chosen, onChange, label }: { items: Item[]; chosen: string[]; onChange: (ids: string[]) => void; label: string }) {
  const count = items.filter((item) => chosen.includes(item.id)).length;
  return (
    <fieldset>
      <legend className="sr-only">{label}</legend>
      <div className="mb-1 flex items-center gap-3 text-[13px]">
        <span className="font-medium" aria-hidden>{label}</span>
        <span className="num text-xs text-dim">{count} of {items.length}</span>
        <button type="button" className="ml-auto text-accent hover:underline" onClick={() => onChange(items.map((item) => item.id))}>All</button>
        <button type="button" className="text-accent hover:underline" onClick={() => onChange([])}>None</button>
      </div>
      <div className="scroll-slim grid max-h-52 grid-cols-2 gap-x-4 gap-y-1.5 overflow-y-auto rounded-md border border-line p-2.5 max-sm:grid-cols-1">
        {items.map((item) => (
          <Checkbox
            key={item.id}
            checked={chosen.includes(item.id)}
            onChange={(on) => onChange(on ? [...chosen, item.id] : chosen.filter((id) => id !== item.id))}
            label={<span className="flex min-w-0 items-center gap-2 text-[13px]"><span className="size-2.5 shrink-0 rounded-sm" style={{ background: item.color }} aria-hidden /><span className="truncate">{item.name}</span>{item.note && <span className="shrink-0 text-xs text-dim">{item.note}</span>}</span>}
          />
        ))}
      </div>
    </fieldset>
  );
}

// ----------------------------------------------------------------- report

function Report(props: TabProps) {
  const { stages } = usePlan((s) => s.document.data);
  const meshes = useCase((s) => s.meshes);
  const run = useExport(props);
  const described = new Set(stages.flatMap((s) => s.objects).map((o) => o.mesh_id));
  const inside = toReview(meshes.filter((m) => described.has(m.id)));
  const [progress, setProgress] = useState<number | null>(null);
  const [spec, setSpec] = useState<ReportSpec>({ format: 'pdf', stageIds: stages.map((s) => s.id), slices: true, sections: REPORT_SECTIONS.map((s) => s.key), notes: '' });
  const set = (change: Partial<ReportSpec>) => setSpec((s) => ({ ...s, ...change }));
  const make = () => run('Report', async () => {
    setProgress(0);
    try {
      return await exportReport(spec, setProgress);
    } finally {
      setProgress(null);
    }
  });
  return (
    <div className="flex flex-col gap-4">
      <Row label="Format">
        <Segmented ariaLabel="Format" size="sm" value={spec.format} onChange={(format) => set({ format })} options={[{ value: 'pdf', label: 'PDF report' }, { value: 'pptx', label: 'Presentation (PowerPoint)' }]} />
      </Row>
      <Choose label="Steps with a picture" items={stages.map((s, i) => ({ id: s.id, name: `${i + 1}  ${s.name}`, color: 'var(--line-strong)' }))} chosen={spec.stageIds} onChange={(stageIds) => set({ stageIds })} />
      <Row label="Contents">
        <div className="grid grid-cols-2 gap-1.5 max-sm:grid-cols-1">
          {REPORT_SECTIONS.map((s) => <Checkbox key={s.key} label={<span className="text-[13px]">{s.label}</span>} checked={spec.sections.includes(s.key)} onChange={(on) => set({ sections: on ? [...spec.sections, s.key] : spec.sections.filter((key) => key !== s.key) })} />)}
          <Checkbox label={<span className="text-[13px]">Slices as shown now</span>} checked={spec.slices} onChange={(slices) => set({ slices })} />
        </div>
      </Row>
      <TextArea label="Notes" rows={2} maxLength={4000} value={spec.notes} onChange={(e) => set({ notes: e.target.value })} placeholder="Shown at the beginning of the report" />
      {progress !== null && <Progress value={progress} label={progress < 0.8 ? 'Drawing the steps' : 'Writing the report'} />}
      <ReviewFirst items={inside} busy={props.busy} onClose={props.onClose} />
      <Finish note="Always names what nobody has reviewed, estimates, and the known limitations.">
        <Button disabled={props.busy} onClick={() => void run('Measurements', exportMeasurements)}>Measurements (CSV)</Button>
        <Button variant="primary" icon={<Download size={15} />} loading={props.busy} onClick={() => void make()}>{knowingly(spec.format === 'pdf' ? 'Create report' : 'Create presentation', inside)}</Button>
      </Finish>
    </div>
  );
}

// ----------------------------------------------------------- models, masks

const FORMATS: { value: ModelFormat; label: string; description: string }[] = [
  { value: 'stl', label: 'STL', description: '3D printing and CAD. Shape only, no colors' },
  { value: 'obj', label: 'OBJ', description: 'Modeling programs such as Blender' },
  { value: 'ply', label: 'PLY', description: 'Geometry processing, 3D Slicer' },
  { value: 'glb', label: 'GLB (glTF)', description: 'Viewers and presentations, with colors and opacity' },
];
/**
 * Size and place of the models in a file. A model of a registered series does not lie where its own
 * images have it. The reference series is only claimed for models that are known to lie in its coordinates.
 */
export function modelNote(format: ModelFormat, images: boolean, models: ExportItem[] = []): string {
  const size = `True to size, ${format === 'glb' ? 'in meters as the format requires' : 'in millimeters'}`;
  if (!images) return `${size}, in the coordinates that the models came with.`;
  const say = (place: ExportItem['place'], sentence: (names: string, many: boolean) => string): string => {
    const names = models.filter((model) => model.place === place).map((model) => model.name);
    return names.length ? ` ${sentence(listed(names), names.length > 1)}` : '';
  };
  return `${size}${!models.length || models.some((model) => model.place === 'known') ? ', in the coordinates of the reference series' : ''}.`
    + say('unaligned', (names, many) => `${names} ${many ? 'are' : 'is'} not aligned with the reference series.`)
    + say('changed', (names, many) => `${names} ${many ? 'were' : 'was'} built before the segmentation or the place of the series changed.`)
    + say('earlier', (names, many) => `${names} ${many ? 'are earlier versions of their models' : 'is an earlier version of its model'}, and the place of the series can have changed since.`)
    + say('unknown', (names, many) => `Nothing says whether ${names} ${many ? 'fit' : 'fits'} the images.`);
}

function Models(props: TabProps) {
  const stage = useStage();
  const run = useExport(props);
  // What is said about a model depends on its segmentation and its series as well.
  const { meshes, case: current } = useCase();
  const [source, setSource] = useState<ModelExport['source']>('step');
  const items = exportable(source, stage);
  const [chosen, setChosen] = useState<string[]>(() => items.filter((i) => i.visible).map((i) => i.id));
  const [format, setFormat] = useState<ModelFormat>('stl');
  const [space, setSpace] = useState<ModelExport['space']>('RAS');
  const [combined, setCombined] = useState(false);
  const ids = chosen.filter((id) => items.some((item) => item.id === id));
  const models = meshes.filter((m) => ids.includes(m.id));
  const face = models.some((m) => FACE.test(m.structure));
  if (!stage.objects.length) return <p className="py-6 text-center text-sm text-dim">This case has no surfaces yet. Create them from a segmentation first.</p>;
  return (
    <div className="flex flex-col gap-4">
      <Row label="Version">
        <Segmented ariaLabel="Version" size="sm" value={source} onChange={setSource} options={[
          { value: 'step', label: `As in “${stage.name.length > 24 ? `${stage.name.slice(0, 23)}…` : stage.name}”` },
          { value: 'original', label: 'As reconstructed' },
        ]} />
        {source === 'original' && items.some((i) => i.kind === 'edited') && <p className="mt-1.5 text-[13px] text-dim">Edited structures are exported with their edits. The original reconstruction is available on the case page.</p>}
      </Row>
      <Choose label="Structures" items={items.map((i) => ({ id: i.id, name: i.name, color: i.color, note: [i.kind !== 'original' && i.kind, i.estimated && 'estimated'].filter(Boolean).join(', ') || undefined }))} chosen={chosen} onChange={setChosen} />
      <div className="grid grid-cols-2 gap-4 max-sm:grid-cols-1">
        <SelectField label="Format" value={format} onChange={(v) => setFormat(v as ModelFormat)} options={FORMATS} />
        <SelectField label="Coordinates" value={space} disabled={format === 'glb'} onChange={(v) => setSpace(v as ModelExport['space'])} options={[{ value: 'RAS', label: 'RAS (3D Slicer, FreeSurfer)' }, { value: 'LPS', label: 'LPS (DICOM, ITK)' }]} hint={format === 'glb' ? 'Set by the format: meters, with Y up' : undefined} />
      </div>
      <Checkbox checked={combined} onChange={setCombined} label="Join everything in one file" description={format === 'stl' ? 'STL cannot name parts: they can no longer be told apart.' : 'The structures stay separate parts of that file.'} />
      <ReviewFirst items={toReview(models)} busy={props.busy} onClose={props.onClose} />
      <Finish note={`${modelNote(format, !!current?.reference_series_id, items.filter((item) => ids.includes(item.id)))} ${face ? 'The export includes the skin surface: a person can be recognizable by it.' : ''}`}>
        <Button variant="primary" icon={<Download size={15} />} loading={props.busy} disabled={!ids.length} onClick={() => void run(plural(ids.length, 'structure'), () => exportModels({ source, meshIds: ids, format, space, combined }))}>{knowingly(`Export ${plural(ids.length, 'structure')}`, toReview(models))}</Button>
      </Finish>
    </div>
  );
}

function Masks(props: TabProps) {
  const segmentations = useCase((s) => s.segmentations);
  const series = useCase((s) => s.series);
  const run = useExport(props);
  const [chosen, setChosen] = useState<string[]>(() => segmentations.map((s) => s.id));
  const [format, setFormat] = useState<'nifti' | 'nrrd' | 'dicom-seg'>('nifti');
  const [combined, setCombined] = useState(false);
  const masks = segmentations.filter((s) => chosen.includes(s.id));
  const ids = masks.map((s) => s.id);
  // DICOM SEG refers to the original DICOM images; other sources have none.
  const dicom = masks.every((s) => series.find((x) => x.id === s.series_id)?.source_format === 'dicom');
  const usable = format !== 'dicom-seg' || dicom;
  if (!segmentations.length) return <p className="py-6 text-center text-sm text-dim">This case has no segmentations yet.</p>;
  return (
    <div className="flex flex-col gap-4">
      <Choose label="Segmentations" items={segmentations.map((s) => ({ id: s.id, name: s.name, color: s.color, note: [s.volume_ml && formatMeasure(s.volume_ml, 'mL'), s.method === 'estimated' && 'estimated'].filter(Boolean).join(', ') || undefined }))} chosen={chosen} onChange={setChosen} />
      <SelectField
        label="Format"
        value={format}
        onChange={(v) => setFormat(v as typeof format)}
        options={[
          { value: 'nifti', label: 'NIfTI (.nii.gz)', description: 'Research software' },
          { value: 'nrrd', label: 'NRRD', description: '3D Slicer, with names and colors' },
          { value: 'dicom-seg', label: 'DICOM SEG', description: 'Archives and DICOM viewers; needs images that were imported as DICOM' },
        ]}
        error={usable ? undefined : 'At least one of these masks was drawn on images that did not come as DICOM.'}
      />
      <Checkbox checked={combined} onChange={setCombined} label="One file for each image series" description="Masks of the same series are stored together, each with its own label." />
      <ReviewFirst items={masks.map((s) => ({ ...s, segmentation_id: s.id }))} busy={props.busy} onClose={props.onClose} />
      <Finish note="Voxel for voxel on the grid of the images they were drawn on. Masks of a registered series come as a ZIP with manifest.json, which holds the transform to the coordinates of the models.">
        <Button variant="primary" icon={<Download size={15} />} loading={props.busy} disabled={!ids.length || !usable} onClick={() => void run(plural(ids.length, 'mask'), () => exportMasks(ids, format, combined))}>{knowingly(`Export ${plural(ids.length, 'mask')}`, masks)}</Button>
      </Finish>
    </div>
  );
}

// ------------------------------------------------------- picture and video

const SIZES = [
  { value: '1280x720', label: '1280 × 720' },
  { value: '1920x1080', label: '1920 × 1080' },
  { value: '3840x2160', label: '3840 × 2160 (4K)' },
];
const BACKGROUNDS = [
  { value: SCENE_BACKGROUND, label: 'Dark' },
  { value: '#ffffff', label: 'White' },
];
/**
 * A face can be recognized from its surface alone, without any name. `asOnScreen` leaves out what
 * the 3D view hides because another structure is shown alone.
 */
const useFaceShown = (stages: PlanStage[], asOnScreen: boolean): boolean => {
  const meshes = useCase((s) => s.meshes);
  const isolated = useView((s) => (asOnScreen ? s.isolated : null));
  const shown = stages.flatMap((stage) => stage.objects).filter((o) => o.visible && o.opacity > 0.3 && (!isolated || isolated.includes(o.mesh_id)));
  return shown.some((o) => meshes.some((m) => m.id === o.mesh_id && FACE.test(m.structure)));
};
const FACE = /^(scalp|subcutaneous_tissue)$/;
const FACE_NOTE = 'The skin surface is shown: a person can be recognizable by it.';
/** The panes as they are, and drawn finer for a slide or for print. More than 8K is too much for many graphics cards. */
export const finerSizes = ({ width, height }: { width: number; height: number }): { value: string; label: string }[] =>
  [1, 2, 3, 4].filter((n) => n === 1 || Math.max(width, height) * n <= 7680).map((n) => ({ value: String(n), label: `${width * n} × ${height * n}${n === 1 ? ' (screen)' : ''}` }));
const sizeOf = (size: string) => {
  const [width, height] = size.split('x').map(Number);
  return { width, height };
};

function Picture(props: TabProps) {
  const run = useExport(props);
  const [what, setWhat] = useState<PictureSpec['what']>('3d');
  const [size, setSize] = useState('1920x1080');
  const [finer, setFiner] = useState('1');
  const [background, setBackground] = useState(SCENE_BACKGROUND);
  const [marks, setMarks] = useState(true);
  const stage = useStage();
  const face = useFaceShown(what === 'panes' ? stepsOnPanes() : [stage], true);
  const panes = what === 'panes' ? panesSize() : null;
  return (
    <div className="flex flex-col gap-4">
      <Row label="Content">
        <Segmented ariaLabel="Content" size="sm" value={what} onChange={setWhat} options={[{ value: '3d', label: '3D view' }, { value: 'panes', label: 'All panes as arranged' }]} />
      </Row>
      {what === '3d' && (
        <>
          <Row label="Size"><SelectField small className="w-48" ariaLabel="Size" value={size} onChange={setSize} options={SIZES} /></Row>
          <Row label="Background"><Segmented ariaLabel="Background" size="sm" value={background} onChange={setBackground} options={BACKGROUNDS} /></Row>
          <Checkbox checked={marks} onChange={setMarks} label="Measurements, notes and orientation" />
        </>
      )}
      {panes && <Row label="Size"><SelectField small className="w-48" ariaLabel="Size" value={finer} onChange={setFiner} options={finerSizes(panes)} /></Row>}
      <Finish note={`A line at the bottom says what the picture shows: a reconstruction, imported models or a simulated plan. ${face ? FACE_NOTE : ''}`}>
        <Button variant="primary" icon={<Download size={15} />} loading={props.busy} onClick={() => void run('Picture', () => exportPicture({ what, ...sizeOf(size), finer: Number(finer), background, marks }))}>Save picture</Button>
      </Finish>
    </div>
  );
}

function Video(props: TabProps) {
  const { stages } = usePlan((s) => s.document.data);
  const stage = useStage();
  const run = useExport(props);
  const [kind, setKind] = useState<'turn' | 'plan'>(stages.length > 1 ? 'plan' : 'turn');
  const [size, setSize] = useState('1280x720');
  const [background, setBackground] = useState(SCENE_BACKGROUND);
  const [marks, setMarks] = useState(true);
  const [seconds, setSeconds] = useState(10);
  const [speed, setSpeed] = useState('1');
  const [progress, setProgress] = useState<number | null>(null);
  const abort = useRef<AbortController | null>(null);
  const face = useFaceShown(kind === 'turn' ? [stage] : stages, kind === 'turn');
  const length = videoSeconds({ kind, stages, seconds, speed: Number(speed) });
  const make = () => run('Video', async () => {
    abort.current = new AbortController();
    setProgress(0);
    try {
      await exportVideo({ kind, ...sizeOf(size), seconds, speed: Number(speed), marks, background }, setProgress, abort.current.signal);
    } finally {
      setProgress(null);
    }
  });
  return (
    <div className="flex flex-col gap-4">
      <Row label="Content">
        <Segmented ariaLabel="Content" size="sm" value={kind} onChange={setKind} options={[{ value: 'plan', label: 'All steps of the plan', disabled: stages.length < 2 }, { value: 'turn', label: `One turn of “${stage.name.length > 24 ? `${stage.name.slice(0, 23)}…` : stage.name}”` }]} />
      </Row>
      <Row label={kind === 'turn' ? 'Duration' : 'Speed'}>
        {kind === 'turn' ? <div className="w-28"><NumberField ariaLabel="Duration" value={seconds} onChange={setSeconds} min={3} max={60} step={1} decimals={0} unit="s" /></div>
          : <Segmented ariaLabel="Speed" size="sm" value={speed} onChange={setSpeed} options={['0.5', '1', '2'].map((v) => ({ value: v, label: `${v}×` }))} />}
      </Row>
      <Row label="Size"><SelectField small className="w-48" ariaLabel="Size" value={size} onChange={setSize} options={SIZES.slice(0, 2)} /></Row>
      <Row label="Background"><Segmented ariaLabel="Background" size="sm" value={background} onChange={setBackground} options={BACKGROUNDS} /></Row>
      <Checkbox checked={marks} onChange={setMarks} label="Measurements, notes and trajectories" />
      {progress !== null && <Progress value={progress} label={progress ? 'Drawing and encoding on this computer' : 'Loading the surfaces of all steps'} />}
      <Finish note={`${Math.round(length)} seconds. Drawn and encoded in this browser; nothing is uploaded. ${face ? FACE_NOTE : ''}`}>
        {props.busy && <Button onClick={() => abort.current?.abort()}>Cancel</Button>}
        <Button variant="primary" icon={<Download size={15} />} loading={props.busy} onClick={() => void make()}>Create video</Button>
      </Finish>
    </div>
  );
}
