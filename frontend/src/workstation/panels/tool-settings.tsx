'use client';
/** Settings of the active tool, at the top of the right panel. */
import clsx from 'clsx';
import { useMemo, useState, type ComponentType, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Banner, Button, NumberField, Section, SelectField, Segmented, Slider, Switch, Tooltip, type ButtonProps } from '@/components/ui';
import type { StageObject } from '@/lib/api/types';
import type { SculptBrush, SelectionMode } from '@/lib/geometry/contract';
import { formatCount, formatMeasure, formatPercent, formatVolume } from '@/lib/format';
import { incisionPreset, INCISIONS } from '@/lib/surgery/presets';
import { isIdentity, pathLength, rotationAbout, scale, translation } from '@/lib/vec';
import { applyBox, applyCorridor, clearAccess, corridorPath, corridorSize, corridorTargets, currentCorridor, isLevelwise, placeBox, resizeCorridor, setBox, showCorridor, spineTargets, useSpineBox } from '../state/access';
import { tissueOf } from '../state/anatomy';
import { useCarving } from '../state/carving';
import { findMesh, useCase } from '../state/case';
import { applyCut, cancelCut, showCut, useCut } from '../state/cut';
import { changeSelection, editable, sayLocked, setSelection, useEdit } from '../state/edit';
import { applyOutline, coveredBy, heldOpenBy, isOnlyCut, lastIncision, lockedLayers, reflectLastIncision, refreshOutline, setDraft, useOutline, usesPreset, type OutlineTool } from '../state/outline';
import { PLAYING, runOperation, useBusy } from '../state/operations';
import { usePlan, useStage } from '../state/plan';
import { lockedAround, objectsOf, removalStep, resect, scalpFlaps, SPINE_LABELS, tissueAround } from '../state/surgery';
import { setOptions, technique, useOptions, type ToolOptions } from '../state/tool-options';
import { setView, useView } from '../state/view';
import { usePlayer } from '../timeline/player';
import { toolInfo } from '../tools/catalog';
import { chooseTool, refreshTool } from '../tools/choose';
import { cutByShape, moveShape, resetTransform, transformBy, transformFrame } from '../tools/edit';
import { scaling } from '../tools/gizmo';
import { showHint } from '../tools/outline';
import { meantBy } from '../tools/remove';

export const Pair = ({ label, children, tip }: { label: ReactNode; children: ReactNode; tip?: string }) => (
  <div className="flex min-h-7 items-center justify-between gap-3 text-[13px]">
    <span className="min-w-0 flex-1 text-dim">{tip ? <Tooltip title={typeof label === 'string' ? label : ''} description={tip}><span className="underline decoration-line-strong decoration-dotted underline-offset-2">{label}</span></Tooltip> : label}</span>
    <div className="shrink-0">{children}</div>
  </div>
);
const Num = ({ label, tip, unit = 'mm', width = 'w-24', decimals = 1, ...field }: { label: string; tip?: string; unit?: string; width?: string; decimals?: number; value: number; min?: number; max?: number; step?: number; onChange: (value: number) => void }) => (
  <Pair label={label} tip={tip}><NumberField ariaLabel={label} unit={unit} decimals={decimals} className={width} {...field} /></Pair>
);
export const Note = ({ children }: { children: ReactNode }) => <p className="text-xs leading-relaxed text-faint">{children}</p>;
/** What the tool would change as well if this step had not locked it */
const LeftLocked = ({ objects }: { objects: StageObject[] }) =>
  objects.length > 0 && <p className="text-xs text-dim">Locked and left as {objects.length > 1 ? 'they are' : 'it is'}: {objects.map((o) => findMesh(o.mesh_id)?.name).join(', ')}</p>;
const mm = (v: number) => `${v % 1 ? v.toFixed(1) : v} mm`;
const degrees = (v: number) => `${Math.round(v)}°`;

const SETTINGS: Record<string, ComponentType> = {
  select: SelectSettings, sculpt: SculptSettings, cut: CutSettings, erase: EraseSettings, transform: TransformSettings,
  incision: IncisionSettings, muscle: MuscleSettings, craniotomy: CraniotomySettings, dura: DuraSettings, laminectomy: LaminectomySettings,
  drill: DrillSettings, corridor: CorridorSettings, resect: ResectSettings,
};
/** What the panel on the right is needed for now: the settings of the active tool and the button that applies it. */
export function useWhatToSet(): string | null {
  const { tool, mode, path } = useView(useShallow((s) => ({ tool: s.tool, mode: s.mode, path: s.selectedTrajectory })));
  const readOnly = useCase((s) => s.readOnly);
  const chosen = useStage().trajectories.some((t) => t.id === path);
  if (readOnly) return null;
  if (mode === 'segment') return 'Segmentation';
  const info = toolInfo(tool);
  // The tools that place a path have their settings in the panel of the path.
  return info && (SETTINGS[tool] || (info.group === 'plan' && chosen)) ? info.label : null;
}

export function ToolSettings() {
  const tool = useView((s) => s.tool);
  const readOnly = useCase((s) => s.readOnly);
  const Settings = SETTINGS[tool];
  if (!Settings || readOnly) return null;
  return <Section title={toolInfo(tool)?.label ?? 'Tool'} id={`ws-tool-${tool}`}><div className="space-y-3"><Settings /></div></Section>;
}

/** A button that changes the step. While the steps play, another one is on the screen: the button waits, and says so. */
function Apply({ className, ...button }: ButtonProps) {
  const playing = usePlayer((s) => s.playing);
  if (!playing) return <Button size="sm" className={className} {...button} />;
  return <Tooltip title={PLAYING.title} description={PLAYING.description}><span tabIndex={0} className={clsx('inline-flex cursor-not-allowed rounded-md', className)}><Button size="sm" className="pointer-events-none flex-1" {...button} disabled /></span></Tooltip>;
}

// ------------------------------------------------------------------ editing

const ELEMENTS: Record<SelectionMode, [string, string]> = { vertex: ['vertex', 'vertices'], edge: ['edge', 'edges'], face: ['triangle', 'triangles'] };
function SelectSettings() {
  const { mode, method, radiusMm, visibleOnly } = useOptions((s) => s.select);
  const selection = useEdit((s) => s.selection);
  const set = (change: Partial<ToolOptions['select']>) => setOptions('select', change);
  return (
    <>
      <Segmented
        size="sm" ariaLabel="What to select" className="flex w-full" value={mode}
        onChange={(next) => {
          set({ mode: next });
          if (next === 'object') setSelection(null, null);
          else if (selection) changeSelection(next);
        }}
        options={[{ value: 'object', label: 'Structure' }, { value: 'vertex', label: 'Vertices' }, { value: 'edge', label: 'Edges' }, { value: 'face', label: 'Faces' }]}
      />
      {mode === 'object' ? <Note>Click a structure to select it. Choose vertices, edges or faces to work on a part of its surface.</Note> : (
        <>
          <SelectField small ariaLabel="How to select" value={method} onChange={(v) => set({ method: v as typeof method })} options={[
            { value: 'brush', label: 'Brush', description: 'Paint over the surface' }, { value: 'lasso', label: 'Lasso', description: 'Draw around the region' },
            { value: 'polygon', label: 'Polygon', description: 'Click corners around the region' }, { value: 'box', label: 'Box', description: 'Drag a rectangle' },
            { value: 'connected', label: 'Connected part', description: 'Everything joined to the clicked spot' },
          ]} />
          {method === 'brush' && <Slider label="Brush diameter" value={radiusMm * 2} min={1} max={60} step={0.5} format={mm} onChange={(v) => set({ radiusMm: v / 2 })} />}
          {method !== 'brush' && method !== 'connected' && <Switch label="Visible side only" checked={visibleOnly} onChange={(on) => set({ visibleOnly: on })} />}
          <div className="flex flex-wrap gap-1.5">
            <Button size="sm" onClick={() => changeSelection('all')}>All</Button>
            <Button size="sm" disabled={!selection} onClick={() => changeSelection('expand')}>Expand</Button>
            <Button size="sm" disabled={!selection} onClick={() => changeSelection('contract')}>Contract</Button>
            <Button size="sm" disabled={!selection} onClick={() => changeSelection('invert')}>Invert</Button>
            <Button size="sm" disabled={!selection} onClick={() => setSelection(null, null)}>Clear</Button>
          </div>
          <Note>{selection ? `${formatCount(selection.elements.length)} ${ELEMENTS[selection.mode][selection.elements.length === 1 ? 0 : 1]} selected. ` : ''}Shift adds to the selection, Alt removes from it.</Note>
        </>
      )}
    </>
  );
}

const BRUSHES: { key: SculptBrush['tool']; label: string; description: string; inverse?: string }[] = [
  { key: 'draw', label: 'Push, pull', description: 'Raises or lowers the surface under the brush.', inverse: 'Push inwards' },
  { key: 'inflate', label: 'Inflate', description: 'Moves every point along its own normal.', inverse: 'Deflate' },
  { key: 'flatten', label: 'Flatten', description: 'Pulls the surface towards its mean plane.' },
  { key: 'smooth', label: 'Smooth', description: 'Evens out bumps and steps.' },
  { key: 'grab', label: 'Grab', description: 'Takes hold of the surface and moves it with the pointer.' },
  { key: 'pinch', label: 'Pinch', description: 'Draws the surface together, for ridges and creases.', inverse: 'Expand' },
];
function SculptSettings() {
  const o = useOptions((s) => s.sculpt);
  const hasSelection = useEdit((s) => !!s.selection);
  const set = (change: Partial<ToolOptions['sculpt']>) => setOptions('sculpt', change);
  const { inverse } = BRUSHES.find((b) => b.key === o.tool)!;
  return (
    <>
      <div role="group" aria-label="Brush" className="grid grid-cols-3 gap-1">
        {BRUSHES.map((b) => (
          <Tooltip key={b.key} title={b.label} description={b.description}>
            <button type="button" aria-pressed={o.tool === b.key} onClick={() => set({ tool: b.key })} className={clsx('h-7 rounded-md border text-xs', o.tool === b.key ? 'border-accent bg-accent-soft text-accent' : 'border-line-strong text-dim hover:text-text')}>{b.label}</button>
          </Tooltip>
        ))}
      </div>
      <Slider label="Diameter" value={o.radiusMm * 2} min={1} max={80} step={0.5} format={mm} onChange={(v) => set({ radiusMm: v / 2 })} />
      <Slider label="Strength" value={o.strength} min={0.02} max={1} step={0.02} format={(v) => `${Math.round(v * 100)}%`} onChange={(strength) => set({ strength })} />
      <Pair label="Falloff" tip="How the effect fades towards the edge of the brush.">
        <SelectField small className="w-32" ariaLabel="Falloff" value={o.falloff} onChange={(v) => set({ falloff: v as typeof o.falloff })} options={[{ value: 'smooth', label: 'Smooth' }, { value: 'sphere', label: 'Round' }, { value: 'linear', label: 'Linear' }, { value: 'constant', label: 'Hard edge' }]} />
      </Pair>
      <Num label="Depth limit" tip="Farthest a point may move within one stroke. 0 means no limit." value={o.maxDepthMm} min={0} max={50} step={0.5} onChange={(maxDepthMm) => set({ maxDepthMm })} />
      {inverse && <Switch label={inverse} checked={o.invert} onChange={(invert) => set({ invert })} />}
      {hasSelection && <Switch label="Selected region only" checked={o.selectedOnly} onChange={(selectedOnly) => set({ selectedOnly })} />}
      <Note>Alt+wheel changes the size. {inverse && 'Ctrl reverses the brush. '}Shift smooths.</Note>
    </>
  );
}

function CutSettings() {
  const { method, result, keep, sizeMm } = useOptions((s) => s.cut);
  const { pending, shape } = useCut();
  const solid = method === 'box' || method === 'sphere' || method === 'cylinder';
  const set = (change: Partial<ToolOptions['cut']>) => {
    setOptions('cut', change);
    showCut();
  };
  const resize = (axis: number, value: number) => {
    set({ sizeMm: sizeMm.with(axis, value) as [number, number, number] });
    if (!shape) return;
    const m = [...shape.matrix];
    const now = Math.hypot(m[axis * 4], m[axis * 4 + 1], m[axis * 4 + 2]);
    for (let i = 0; i < 3; i++) m[axis * 4 + i] *= value / now;
    moveShape(m);
  };
  const size = (axis: number) => (shape ? Math.hypot(shape.matrix[axis * 4], shape.matrix[axis * 4 + 1], shape.matrix[axis * 4 + 2]) : sizeMm[axis]);
  const [kept, other] = pending ? (keep === 'a' ? pending.volumes : [pending.volumes[1], pending.volumes[0]]) : [null, null];
  return (
    <>
      <SelectField small ariaLabel="How to cut" value={method} onChange={(v) => { cancelCut(); set({ method: v as typeof method }); refreshTool(); }} options={[
        { value: 'plane', label: 'Plane', description: 'Draw a line; the cut goes straight through' }, { value: 'freehand', label: 'Freehand', description: 'Draw around the part to cut out' },
        { value: 'box', label: 'Box' }, { value: 'sphere', label: 'Sphere' }, { value: 'cylinder', label: 'Cylinder' },
      ]} />
      {solid && ['Width', 'Depth', 'Height'].map((label, axis) => <Num key={label} label={label} value={size(axis)} min={1} max={300} step={1} onChange={(v) => resize(axis, v)} />)}
      <Segmented size="sm" ariaLabel="Result" className="flex w-full" value={result} onChange={(v) => set({ result: v })} options={[
        { value: 'remove', label: 'Remove one part', tooltip: 'Remove one part', description: 'The part shown in red is taken away.' }, { value: 'separate', label: 'Keep both', tooltip: 'Keep both parts', description: 'The second part becomes a structure of its own.' },
      ]} />
      {pending ? (
        <>
          <Pair label="Stays"><span className="num text-xs">{formatVolume(kept)}</span></Pair>
          <Pair label={result === 'remove' ? 'Removed' : 'Second part'}><span className="num text-xs">{formatVolume(other)}</span></Pair>
          <div className="flex gap-1.5">
            <Apply variant="primary" onClick={() => void applyCut()}>Apply cut</Apply>
            <Button size="sm" onClick={() => set({ keep: keep === 'a' ? 'b' : 'a' })}>Swap parts</Button>
            <Button size="sm" onClick={cancelCut}>Cancel</Button>
          </div>
        </>
      ) : shape ? (
        <div className="flex gap-1.5"><Apply variant="primary" onClick={cutByShape}>Preview cut</Apply><Button size="sm" onClick={cancelCut}>Remove shape</Button></div>
      ) : <Note>{solid ? 'Click where the shape goes. It can then be moved, turned and resized with its handles.' : 'You see both parts before anything changes. The right mouse button turns the view.'}</Note>}
    </>
  );
}

function EraseSettings() {
  const { radiusMm } = useOptions((s) => s.erase);
  return (
    <>
      <Slider label="Diameter" value={radiusMm * 2} min={1} max={80} step={0.5} format={mm} onChange={(v) => setOptions('erase', { radiusMm: v / 2 })} />
      <Note>Leaves an open surface without a volume. “Fill holes” under Repair closes it again.</Note>
    </>
  );
}

const AXES = [['Right', 'Anterior', 'Superior'], ['Axis 1', 'Axis 2', 'Axis 3']];
function TransformSettings() {
  const o = useOptions((s) => s.transform);
  const selected = useView((s) => s.selectedMesh);
  const object = useStage().objects.find((x) => x.mesh_id === selected);
  const first = usePlan(({ document: { data } }) => data.active_stage_id === data.stages[0].id);
  const hasSelection = useEdit((s) => !!s.selection);
  const [move, setMove] = useState([0, 0, 0]);
  const [turn, setTurn] = useState({ axis: 2, angle: 0 });
  const [size, setSize] = useState(100);
  const set = (change: Partial<ToolOptions['transform']>) => setOptions('transform', change);
  const names = AXES[o.space === 'anatomical' ? 0 : 1];
  if (!object) return <Note>Click a structure to move it.</Note>;
  const act = (label: string, matrix: (frame: NonNullable<ReturnType<typeof transformFrame>>) => number[]) => {
    const frame = editable() && transformFrame();
    if (frame) void transformBy(matrix(frame), label);
  };
  return (
    <>
      {hasSelection && <Segmented size="sm" ariaLabel="What moves" className="flex w-full" value={o.target} onChange={(target) => set({ target })} options={[{ value: 'object', label: 'Whole structure' }, { value: 'selection', label: 'Selected region' }]} />}
      {hasSelection && o.target === 'selection' && <Slider label="Soft edge" value={o.falloffMm} min={0} max={40} step={0.5} format={mm} onChange={(falloffMm) => set({ falloffMm })} />}
      <Pair label="Axes"><Segmented size="sm" ariaLabel="Axes" value={o.space} onChange={(space) => set({ space })} options={[{ value: 'anatomical', label: 'Anatomical' }, { value: 'object', label: 'Structure' }]} /></Pair>
      <Pair label="Pivot"><Segmented size="sm" ariaLabel="Pivot" value={o.pivot} onChange={(pivot) => set({ pivot })} options={[{ value: 'center', label: 'Center' }, { value: 'cursor', label: 'Crosshair' }]} /></Pair>
      <div className="border-t border-line pt-3">
        <div className="grid grid-cols-3 gap-1.5">{names.map((name, i) => <NumberField key={name} label={<span className="text-xs font-normal text-dim">{name}</span>} value={move[i]} step={1} unit="mm" onChange={(v) => setMove(move.with(i, v))} />)}</div>
        <Apply className="mt-1.5" disabled={!move.some(Boolean)} onClick={() => { act('Move', (f) => translation(f.axes.reduce((sum, axis, i) => { const step = scale(axis, move[i]); return [sum[0] + step[0], sum[1] + step[1], sum[2] + step[2]]; }, [0, 0, 0] as [number, number, number]))); setMove([0, 0, 0]); }}>Move</Apply>
      </div>
      <div className="flex items-center gap-1.5">
        <SelectField small className="min-w-0 flex-1" ariaLabel="Axis of rotation" value={String(turn.axis)} onChange={(axis) => setTurn({ ...turn, axis: Number(axis) })} options={names.map((name, i) => ({ value: String(i), label: `About ${name.toLowerCase()}` }))} />
        <NumberField className="w-20" ariaLabel="Angle" value={turn.angle} min={-360} max={360} step={5} unit="°" onChange={(angle) => setTurn({ ...turn, angle })} />
        <Apply disabled={!turn.angle} onClick={() => { act('Rotate', (f) => rotationAbout(f.pivot, f.axes[turn.axis], (turn.angle * Math.PI) / 180)); setTurn({ ...turn, angle: 0 }); }}>Turn</Apply>
      </div>
      <div className="flex items-center gap-1.5">
        <span className="flex-1 text-[13px] text-dim">Size</span>
        <NumberField className="w-20" ariaLabel="Size" value={size} min={5} max={500} step={5} decimals={0} unit="%" onChange={setSize} />
        <Apply disabled={size === 100} onClick={() => { act('Scale', (f) => scaling(f, null, size / 100)); setSize(100); }}>Scale</Apply>
      </div>
      {!isIdentity(object.transform) && <Apply onClick={() => resetTransform(object.mesh_id)}>Back to original position</Apply>}
      <Note>Moving anatomy is a simulation. {first ? 'The first step stays as it is, so a new step opens for it. The structure is marked as simulated there' : 'The structure is marked as simulated in this step'} and in reports.</Note>
    </>
  );
}

// ----------------------------------------------------------------- openings

function OutlineActions({ tool, label, idle, closed }: { tool: OutlineTool; label: string; idle: string; closed?: boolean }) {
  const draft = useOutline((s) => s.draft);
  const working = useBusy((s) => !!s.label);
  const mine = draft?.tool === tool ? draft : null;
  const ready = !!mine && (mine.line.length > 1 || mine.burrHoles.length > 0);
  const stage = useStage();
  const covers = useMemo(() => (mine && stage ? coveredBy(mine) : []), [mine, stage]);
  const withMuscle = useOptions((s) => tool === 'incision' && s.incision.withMuscle);
  return (
    <div className="border-t border-line pt-3">
      <LeftLocked objects={[...lockedLayers(tool), ...(withMuscle ? lockedLayers('muscle') : [])]} />
      {covers.length > 0 && (
        <Banner tone={covers.every((c) => c.closed) ? 'info' : 'warn'} title="Not exposed yet" className="mb-3">
          {covers.map((c) => <p key={c.meshId}>{formatPercent(c.share)} of the outline lies under {c.name}{c.closed ? ', still closed' : ''}.</p>)}
        </Banner>
      )}
      {mine && mine.line.length > 1 && !(tool === 'dura' && mine.line.length < 12) && <Pair label={closed ? 'Circumference' : 'Length on the surface'}><span className="num text-xs">{formatMeasure(pathLength(closed ? [...mine.line, mine.line[0]] : mine.line), 'mm')}</span></Pair>}
      <div className="mt-1 flex gap-1.5">
        <Apply variant="primary" className="flex-1" disabled={!ready || working} onClick={() => void applyOutline()}>{label}</Apply>
        <Button size="sm" disabled={!mine} onClick={() => setDraft(null)}>Clear</Button>
      </div>
      {!mine && <div className="mt-2"><Note>{idle}</Note></div>}
    </div>
  );
}
/** Options that shape an outline: the preview follows. */
function useOutlineOptions<K extends 'incision' | 'muscle' | 'craniotomy' | 'dura'>(key: K) {
  const value = useOptions((s) => s[key]);
  const set = (change: Partial<ToolOptions[K]>, shape = false) => {
    setOptions(key, change);
    if (shape) {
      // Another kind of outline: a placed one is laid out again, a drawn one is dropped.
      if (!usesPreset(key) || !useOutline.getState().draft?.placed) setDraft(null);
      showHint(key);
    }
    refreshOutline();
  };
  return [value, set] as const;
}
function FlapShape({ angleDeg, bendRadiusMm, onChange }: { angleDeg: number; bendRadiusMm: number; onChange: (change: { angleDeg?: number; bendRadiusMm?: number }) => void }) {
  return (
    <>
      <Slider label="Turned back by" value={angleDeg} min={10} max={180} step={5} format={degrees} onChange={(v) => onChange({ angleDeg: v })} />
      <Slider label="Bend radius at the base" value={bendRadiusMm} min={1} max={40} step={1} format={mm} onChange={(v) => onChange({ bendRadiusMm: v })} />
    </>
  );
}

function IncisionSettings() {
  const [o, set] = useOutlineOptions('incision');
  const spinal = useCase((s) => s.case?.region?.startsWith('spine') ?? false);
  const preset = incisionPreset(o.preset);
  // Re-read when the plan changes: undo may bring an incision back.
  const open = usePlan(() => lastIncision());
  const slit = !!preset?.slit;
  return (
    <>
      <SelectField small ariaLabel="Shape of the incision" value={o.preset} onChange={(key) => set({ preset: key as typeof o.preset, sizeMm: incisionPreset(key)?.sizeMm ?? o.sizeMm, spreadMm: null }, true)} options={[
        { value: 'free', label: 'Draw freehand', description: 'Any line on the skin' }, ...INCISIONS.filter((p) => p.region === 'any' || !spinal).map((p) => ({ value: p.key, label: p.label, description: p.description })),
      ]} />
      {preset && (
        <>
          <Slider label="Size" value={o.sizeMm} min={20} max={340} step={5} format={mm} onChange={(sizeMm) => set({ sizeMm })} />
          <Slider label="Rotation" value={o.rotationDeg} min={-180} max={180} step={5} format={degrees} onChange={(rotationDeg) => set({ rotationDeg })} />
          {['pterional', 'question-mark', 'retrosigmoid', 's-shape'].includes(preset.key) && <Switch label="Mirrored" checked={o.mirrored} onChange={(mirrored) => set({ mirrored })} />}
        </>
      )}
      <Num label="Width of the cut" tip="Tissue the blade and coagulation take away." value={o.widthMm} min={0.2} max={6} step={0.1} onChange={(widthMm) => set({ widthMm })} />
      {!slit && <Segmented size="sm" ariaLabel="After the incision" className="flex w-full" value={o.action} onChange={(action) => set({ action })} options={[{ value: 'flap', label: 'Cut and reflect flap' }, { value: 'incise', label: 'Only cut' }]} />}
      {isOnlyCut(o) ? <Slider label="Held open by" value={heldOpenBy(o)} min={0} max={60} step={1} format={mm} onChange={(spreadMm) => set({ spreadMm })} /> : <FlapShape angleDeg={o.angleDeg} bendRadiusMm={o.bendRadiusMm} onChange={(change) => set(change)} />}
      {!spinal && <Switch label="Include the muscle" description="One layer, for a myocutaneous flap" checked={o.withMuscle} onChange={(withMuscle) => set({ withMuscle })} />}
      <OutlineActions tool="incision" label={isOnlyCut(o) ? 'Cut' : 'Cut and reflect'} idle={preset?.place ?? 'Draw on the skin, or click point by point.'} />
      {open && <div><Apply onClick={() => void reflectLastIncision()}>Reflect a flap along the last incision</Apply></div>}
    </>
  );
}

function MuscleSettings() {
  const [o, set] = useOutlineOptions('muscle');
  const turned = scalpFlaps(useStage().objects).length > 0;
  const superficial = o.technique !== 'submuscular';
  const action = <Segmented size="sm" ariaLabel="What the line does" className="flex w-full" value={o.action} onChange={(next) => set({ action: next }, true)} options={[{ value: 'detach', label: 'Detach and reflect' }, { value: 'cut', label: 'Cut along a line' }]} />;
  if (o.action === 'cut') {
    return (
      <>
        {action}
        <Num label="Width of the cut" tip="Tissue the blade and coagulation take away." value={o.widthMm} min={0.2} max={6} step={0.1} onChange={(widthMm) => set({ widthMm })} />
        <Slider label="Held open by" value={o.spreadMm} min={0} max={60} step={1} format={mm} onChange={(spreadMm) => set({ spreadMm })} />
        <OutlineActions tool="muscle" label="Cut" idle="Draw on the muscle, or click point by point." />
        <Note>Cut from edge to edge to leave a cuff. What the line separates from the base stays on the bone when the muscle is detached.</Note>
      </>
    );
  }
  return (
    <>
      {action}
      <SelectField small ariaLabel="Technique" value={o.technique} onChange={(v) => set(technique(v as typeof o.technique))} options={[
        { value: 'submuscular', label: 'Submuscular', description: 'The whole muscle is taken off the bone' },
        { value: 'interfascial', label: 'Interfascial', description: 'The thin superficial layer is turned back with the scalp.' },
        { value: 'subfascial', label: 'Subfascial', description: 'Everything above the muscle fibers is turned back with the scalp. Detach the muscle afterwards with Submuscular.' },
      ]} />
      {superficial && <Num label="Superficial layer" value={o.layerMm} min={0.5} max={10} step={0.5} onChange={(layerMm) => set({ layerMm })} />}
      <FlapShape angleDeg={o.angleDeg} bendRadiusMm={o.bendRadiusMm} onChange={(change) => set(change)} />
      {superficial && turned && <Note>A layer that lay mostly under a scalp flap turns with that flap, by the same angle. Any other one turns about the line, as set here.</Note>}
      <OutlineActions tool="muscle" label="Detach and reflect" idle="Draw a line across the lower part of the muscle. That is where the flap stays attached." />
      {superficial && <Note>Fascia and fat pad are too thin to be segmented on routine images. The layer is a fixed distance below the muscle’s surface, not a detected plane. Its thickness is a value to start with, not a measured one.</Note>}
    </>
  );
}

function CraniotomySettings() {
  const [o, set] = useOutlineOptions('craniotomy');
  const burr = o.shape === 'burr';
  return (
    <>
      <SelectField small ariaLabel="Shape of the opening" value={o.shape} onChange={(v) => set({ shape: v as typeof o.shape }, true)} options={[
        { value: 'rounded', label: 'Rounded rectangle' }, { value: 'ellipse', label: 'Ellipse' }, { value: 'circle', label: 'Circle' },
        { value: 'free', label: 'Draw freehand', description: 'Any outline on the bone' }, { value: 'burr', label: 'Burr holes only', description: 'Click every hole' },
      ]} />
      {!burr && o.shape !== 'free' && (
        <>
          <Slider label={o.shape === 'circle' ? 'Diameter' : 'Width'} value={o.widthMm} min={10} max={160} step={1} format={mm} onChange={(widthMm) => set({ widthMm, ...(o.shape === 'circle' ? { heightMm: widthMm } : {}) })} />
          {o.shape !== 'circle' && <Slider label="Height" value={o.heightMm} min={10} max={160} step={1} format={mm} onChange={(heightMm) => set({ heightMm })} />}
          {o.shape !== 'circle' && <Slider label="Rotation" value={o.rotationDeg} min={-90} max={90} step={5} format={degrees} onChange={(rotationDeg) => set({ rotationDeg })} />}
        </>
      )}
      {!burr && <Num label="Burr holes on the outline" unit="" decimals={0} width="w-16" value={o.burrHoles} min={0} max={8} step={1} onChange={(v) => set({ burrHoles: Math.round(v) })} />}
      {(burr || o.burrHoles > 0) && <Num label="Burr hole diameter" value={o.burrDiameterMm} min={3} max={30} step={1} onChange={(burrDiameterMm) => set({ burrDiameterMm })} />}
      {!burr && <Num label="Saw kerf" tip="Width of bone the craniotome turns into dust." value={o.kerfMm} min={0.5} max={5} step={0.1} onChange={(kerfMm) => set({ kerfMm })} />}
      <Num label="Deepest cut" tip="The cut stops at the inner table, and never goes deeper than this." value={o.maxDepthMm} min={5} max={60} step={1} onChange={(maxDepthMm) => set({ maxDepthMm })} />
      {!burr && <Segmented size="sm" ariaLabel="Bone flap" className="flex w-full" value={o.flap} onChange={(flap) => set({ flap })} options={[{ value: 'lift', label: 'Lift flap' }, { value: 'remove', label: 'Take away' }, { value: 'in-place', label: 'Leave in place' }]} />}
      <OutlineActions tool="craniotomy" closed={!burr} label={burr ? 'Drill holes' : 'Cut bone flap'} idle={burr ? 'Click on the bone for every hole.' : o.shape === 'free' ? 'Draw around the opening on the bone.' : 'Click on the bone where the middle of the opening should be.'} />
    </>
  );
}

function DuraSettings() {
  const [o, set] = useOutlineOptions('dura');
  const dura = useStage().objects.some((x) => ['dura', 'spinal_canal'].includes(findMesh(x.mesh_id)?.structure ?? ''));
  if (!dura) return <Banner tone="info" title="No dura in this case">The dura is rarely visible on routine images. Create it in Segment mode, automatically as an estimated layer or by hand.</Banner>;
  return (
    <>
      <SelectField small ariaLabel="Shape of the opening" value={o.shape} onChange={(v) => set({ shape: v as typeof o.shape }, true)} options={[
        { value: 'c-shape', label: 'C-shaped flap', description: 'Turned over its base' }, { value: 'straight', label: 'Straight, two flaps', description: 'A long cut with short cross-cuts at its ends' }, { value: 'cruciate', label: 'Cruciate', description: 'Two crossing cuts, four flaps' },
        { value: 'circle', label: 'Excision', description: 'A round piece is removed' }, { value: 'free', label: 'Draw freehand' },
      ]} />
      {o.shape !== 'free' && <Slider label={o.shape === 'straight' ? 'Length' : 'Size'} value={o.sizeMm} min={5} max={120} step={1} format={mm} onChange={(sizeMm) => set({ sizeMm })} />}
      {o.shape === 'straight' && <Slider label="Width" value={o.widthMm} min={3} max={60} step={1} format={mm} onChange={(widthMm) => set({ widthMm })} />}
      {o.shape !== 'free' && o.shape !== 'circle' && <Slider label="Rotation" value={o.rotationDeg} min={-180} max={180} step={5} format={degrees} onChange={(rotationDeg) => set({ rotationDeg })} />}
      {o.shape !== 'circle' && <FlapShape angleDeg={o.angleDeg} bendRadiusMm={o.bendRadiusMm} onChange={(change) => set(change)} />}
      <OutlineActions tool="dura" closed={o.shape === 'circle'} label="Open dura" idle={o.shape === 'free' ? 'Draw the incision on the dura.' : 'Click on the dura in the middle of the bony opening.'} />
    </>
  );
}

const LEVELS: Record<ToolOptions['laminectomy']['kind'], string> = {
  laminectomy: 'Spinous process and both laminae', hemilaminectomy: 'Lamina of one side', laminotomy: 'Small window in one lamina', laminoplasty: 'Laminae opened like a door on one side', facetectomy: 'Facet joint of one side',
};
function LaminectomySettings() {
  const o = useOptions((s) => s.laminectomy);
  const { box, level } = useSpineBox();
  const working = useBusy((s) => !!s.label);
  const set = (change: Partial<typeof o>, replace = false) => {
    setOptions('laminectomy', change);
    if (box && replace) placeBox(box.center, level);
  };
  const size = box?.size ?? [o.widthMm, o.depthMm, o.heightMm];
  useStage(); // what is locked follows the step
  const resize = (axis: number, key: 'widthMm' | 'depthMm' | 'heightMm', value: number) => {
    set({ [key]: value });
    if (box) setBox({ size: box.size.with(axis, value) as [number, number, number] });
  };
  return (
    <>
      <SelectField small ariaLabel="Procedure" value={o.kind} onChange={(kind) => set({ kind: kind as typeof o.kind }, true)} options={(Object.keys(SPINE_LABELS) as (typeof o.kind)[]).map((key) => ({ value: key, label: SPINE_LABELS[key], description: LEVELS[key] }))} />
      {o.kind !== 'laminectomy' && <Pair label={o.kind === 'laminoplasty' ? 'Opens on' : 'Side'}><Segmented size="sm" ariaLabel="Side" value={o.side} onChange={(side) => set({ side }, true)} options={[{ value: 'left', label: 'Left' }, { value: 'right', label: 'Right' }]} /></Pair>}
      {level && isLevelwise(o.kind) && (
        <>
          <Pair label="Level"><span className="truncate text-xs text-ink">{findMesh(level)?.name}</span></Pair>
          <Switch label="Also cut neighboring levels" checked={o.neighbors} onChange={(neighbors) => set({ neighbors })} />
        </>
      )}
      <Num label="Width" value={size[0]} min={3} max={80} step={1} onChange={(v) => resize(0, 'widthMm', v)} />
      <Num label="Height" value={size[2]} min={3} max={200} step={1} onChange={(v) => resize(2, 'heightMm', v)} />
      <Num label="Depth" value={size[1]} min={5} max={100} step={1} onChange={(v) => resize(1, 'depthMm', v)} />
      {o.kind === 'laminoplasty' && <Slider label="Opened by" value={o.openDeg} min={10} max={90} step={5} format={degrees} onChange={(openDeg) => set({ openDeg })} />}
      <div className="border-t border-line pt-3">
        <LeftLocked objects={spineTargets().locked} />
        <div className="flex gap-1.5">
          <Apply variant="primary" className="flex-1" disabled={!box || working} onClick={() => void applyBox()}>{o.kind === 'laminoplasty' ? 'Open laminae' : 'Remove bone'}</Apply>
          <Button size="sm" disabled={!box} onClick={clearAccess}>Clear</Button>
        </div>
        {!box && <div className="mt-2"><Note>Click a lamina or spinous process at the level you want. The opening is aligned with the spinal canal there.</Note></div>}
      </div>
    </>
  );
}

// ------------------------------------------------------------------ removal

const STEPS: { group: 'cranial' | 'spinal'; name: string }[] = [
  ...['Sphenoid wing', 'Anterior clinoidectomy', 'Posterior clinoidectomy', 'Orbital roof', 'Orbital rim', 'Zygomatic arch', 'Middle fossa floor', 'Anterior petrosectomy', 'Mastoidectomy', 'Suboccipital bone', 'Occipital condyle'].map((name) => ({ group: 'cranial' as const, name })),
  ...['Lamina', 'Facet joint', 'Pedicle', 'Osteophytes', 'Vertebral body'].map((name) => ({ group: 'spinal' as const, name })),
];
function DrillSettings() {
  const o = useOptions((s) => s.drill);
  const { active, writing, lastRemovedMl } = useCarving();
  const spinal = useCase((s) => s.case?.region?.startsWith('spine') ?? false);
  const { objects } = useStage();
  const selected = useView((s) => s.selectedMesh); // what is drilled can follow the selection
  const mesh = useCase((s) => s.meshes.find((m) => m.id === selected));
  const meant = meantBy(o.targets, 'bone');
  const other = o.targets === 'selected' && mesh && tissueOf(mesh.structure) !== 'bone' && !meant.some((x) => x.locked) ? mesh.name : null;
  const soft = meant.some((x) => tissueOf(findMesh(x.mesh_id)?.structure ?? '') !== 'bone');
  const set = (change: Partial<typeof o>) => setOptions('drill', change);
  const known = STEPS.filter((s) => (s.group === 'spinal') === spinal);
  return (
    <>
      <SelectField small ariaLabel="What is drilled" value={o.step || 'none'} onChange={(v) => set({ step: v === 'none' ? '' : v })} options={[{ value: 'none', label: 'Bone, no name' }, ...known.map((s) => ({ value: s.name, label: s.name }))]} />
      <Segmented size="sm" ariaLabel="Burr" className="flex w-full" value={o.burr} onChange={(burr) => set({ burr })} options={[
        { value: 'round', label: 'Round' }, { value: 'matchhead', label: 'Match head', tooltip: 'Match head', description: 'Round tip with a straight shaft; cuts to the side as well.' }, { value: 'cylinder', label: 'Flat', tooltip: 'Flat end', description: 'Cylinder with a flat end, like a router.' },
      ]} />
      <Slider label="Diameter" value={o.diameterMm} min={0.5} max={16} step={0.5} format={mm} onChange={(diameterMm) => set({ diameterMm })} />
      <Num label="Depth limit" tip="Farthest below the surface as it was before drilling, along the line of sight. Does not apply on slices. 0 means no limit: the drill stops when it is through the bone." value={o.depthMm} min={0} max={60} step={1} onChange={(depthMm) => set({ depthMm })} />
      <Pair label="Drills"><Segmented size="sm" ariaLabel="What the drill cuts" value={o.targets} onChange={(targets) => set({ targets })} options={[{ value: 'bone', label: 'All bone' }, { value: 'selected', label: 'Selected' }]} /></Pair>
      {other && <Banner tone="warn" title="The selected structure is not bone">The drill cuts {other} all the same. The step and the report then name {other}, not the bone that is set above.</Banner>}
      <Removed ml={lastRemovedMl} busy={active || writing} />
      <LeftLocked objects={[...meant.filter((x) => x.locked), ...(soft ? lockedAround(objects, meant.map((x) => x.mesh_id)) : [])]} />
      <Note>The name goes with the removed volume into the step and the report. {o.targets === 'bone' ? 'Only bone is cut, so watch the slices for what lies behind.' : 'Only the selected structure is cut, so watch the slices for what lies behind. If it is not bone, what is removed is also cut out of brain and edema that are shown and not locked.'}</Note>
    </>
  );
}
const Removed = ({ ml, busy }: { ml: number | null; busy: boolean }) => (ml === null && !busy ? null : <Pair label="Removed"><span className="num text-xs">{busy ? 'calculating' : formatMeasure(ml!, 'mL')}</span></Pair>);

function CorridorSettings() {
  const o = useOptions((s) => s.corridor);
  const trajectories = useStage().trajectories.filter((t) => t.purpose === 'surgical');
  const selected = useView((s) => s.selectedTrajectory);
  const working = useBusy((s) => !!s.label);
  const path = trajectories.find((t) => t.id === selected) ?? corridorPath();
  const { cut, locked } = corridorTargets();
  const set = (change: Partial<typeof o>) => {
    setOptions('corridor', change);
    showCorridor();
  };
  const size = corridorSize(path);
  if (!path) return <Banner tone="info" title="Place a trajectory first" action={<Button size="sm" onClick={() => chooseTool('trajectory')}>Trajectory</Button>}>The corridor runs from its entry to its target.</Banner>;
  return (
    <>
      <SelectField small ariaLabel="Along" value={path.id} onChange={(id) => { setView({ selectedTrajectory: id }); showCorridor(); }} options={trajectories.map((t) => ({ value: t.id, label: t.name }))} />
      <Segmented size="sm" ariaLabel="How the brain is opened" className="flex w-full" value={o.method} onChange={(method) => set({ method })} options={[
        { value: 'corticectomy', label: 'Corticectomy', tooltip: 'Corticectomy', description: 'Tissue inside the corridor is removed.' }, { value: 'retraction', label: 'Retraction', tooltip: 'Retraction', description: 'A narrow slit is opened by pushing tissue aside. Nothing but the slit is removed.' },
      ]} />
      <Segmented size="sm" ariaLabel="Shape" className="flex w-full" value={size.shape} onChange={(shape) => resizeCorridor(path, { shape })} options={[{ value: 'cylinder', label: 'Tube' }, { value: 'cone', label: 'Cone' }]} />
      <Slider label={size.shape === 'cone' ? 'Diameter at entry' : 'Diameter'} value={size.entryMm} min={2} max={60} step={0.5} format={mm} onChange={(entryMm) => resizeCorridor(path, { entryMm })} />
      {size.shape === 'cone' && <Slider label="Diameter at target" value={size.targetMm} min={1} max={60} step={0.5} format={mm} onChange={(targetMm) => resizeCorridor(path, { targetMm })} />}
      {o.method === 'retraction' && (
        <>
          <Num label="Slit before retraction" value={o.channelMm} min={0.5} max={10} step={0.5} onChange={(channelMm) => set({ channelMm })} />
          <Num label="Reach of the displacement" tip="How far around the corridor tissue moves, in corridor radii." unit="×" value={o.influence} min={1.2} max={8} step={0.2} onChange={(influence) => set({ influence })} />
        </>
      )}
      <LeftLocked objects={locked} />
      <Apply variant="primary" disabled={working || (!cut.length && locked.length > 0)} onClick={() => void applyCorridor()}>{o.method === 'retraction' ? 'Retract' : 'Open corridor'}</Apply>
      <Note>{o.method === 'retraction' ? 'Tissue is displaced by geometry alone. Stiffness, pressure and injury are not calculated.' : 'Vessels and nerves inside the corridor are not cut. The list of nearby structures counts from its walls: a negative margin means that something lies inside.'}</Note>
    </>
  );
}

function ResectSettings() {
  const o = useOptions((s) => s.resect);
  const { active, writing, lastRemovedMl } = useCarving();
  const working = useBusy((s) => !!s.label);
  const selected = useView((s) => s.selectedMesh);
  const stage = useStage();
  const tumors = objectsOf(['tumor'], { objects: stage.objects });
  const target = o.targets === 'selected' ? stage.objects.find((x) => x.mesh_id === selected) : (tumors.find((x) => x.mesh_id === selected) ?? tumors.find((x) => !x.locked) ?? tumors[0]);
  const meant = o.method === 'aspirate' ? meantBy(o.targets, 'tumor') : target ? [target] : [];
  const name = useCase((s) => s.meshes.find((m) => m.id === target?.mesh_id)?.name);
  const set = (change: Partial<typeof o>) => setOptions('resect', change);
  const run = () => {
    if (!target || o.method === 'aspirate') return;
    if (target.locked) return sayLocked(target);
    void runOperation(resect, { meshId: target.mesh_id, method: o.method, rimMm: o.rimMm, corridor: o.method === 'exposed' ? currentCorridor() : null, around: tissueAround(stage.objects, [target.mesh_id]) }, 'Resecting', removalStep(target.mesh_id));
  };
  const path = corridorPath();
  return (
    <>
      <SelectField small ariaLabel="How" value={o.method} onChange={(v) => { set({ method: v as typeof o.method }); refreshTool(); }} options={[
        { value: 'aspirate', label: 'Aspirator', description: 'Held by hand, piece by piece' }, { value: 'debulk', label: 'Debulk from inside', description: 'Hollow out and leave a rim' },
        { value: 'exposed', label: 'What the corridor reaches', description: 'Straight down the planned path' }, { value: 'complete', label: 'Remove completely', description: 'Along the segmented border' },
      ]} />
      <Pair label="Removes"><Segmented size="sm" ariaLabel="What is removed" value={o.targets} onChange={(targets) => set({ targets })} options={[{ value: 'tumor', label: 'Tumor' }, { value: 'selected', label: 'Selected' }]} /></Pair>
      {o.method === 'aspirate' && <Slider label="Diameter" value={o.diameterMm} min={1} max={40} step={0.5} format={mm} onChange={(diameterMm) => set({ diameterMm })} />}
      {o.method === 'aspirate' && <Removed ml={lastRemovedMl} busy={active || writing} />}
      {o.method === 'debulk' && <Slider label="Remaining rim" value={o.rimMm} min={0.5} max={20} step={0.5} format={mm} onChange={(rimMm) => set({ rimMm })} />}
      {o.method === 'exposed' && <Note>{path ? `Uses the corridor along “${path.name}”, with the size of its corridor.` : 'Place a trajectory first; the corridor follows it.'}</Note>}
      <LeftLocked objects={[...meant.filter((x) => x.locked), ...lockedAround(stage.objects, meant.map((x) => x.mesh_id))]} />
      {o.method !== 'aspirate' && <Apply variant="primary" disabled={!target || target.locked || working || (o.method === 'exposed' && !path)} onClick={run}>Remove{name ? ` from ${name.length > 22 ? 'tumor' : name}` : ''}</Apply>}
      {!target && <Note>{o.targets === 'selected' ? 'Select the structure to remove.' : 'There is no visible tumor in this step.'}</Note>}
      <Note>What is removed is also cut out of brain and edema that are shown and not locked. The border is the segmented one. Whether tissue can be removed safely is not something this simulation can tell.</Note>
    </>
  );
}
