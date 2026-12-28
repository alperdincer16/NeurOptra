'use client';
/** Left panel: everything that is in the scene, with visibility, opacity, color and lock. */
import clsx from 'clsx';
import { AlertCircle, ChevronRight, Eye, EyeOff, Layers, Loader2, Lock, LockOpen, MoreHorizontal, Search, Star } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ColorPicker, Menu, Section, Tooltip, type MenuItem } from '@/components/ui';
import type { Annotation, Measurement, Mesh, Series, StageObject, Trajectory, Tractogram } from '@/lib/api/types';
import { formatMeasure } from '@/lib/format';
import { pathLength } from '@/lib/vec';
import { useImages, useMeshes } from '../hooks';
import { SEE_THROUGH, tissueOf } from '../state/anatomy';
import { useCase } from '../state/case';
import { changeData, changeStage, isSimulated, usePlan, useStage } from '../state/plan';
import {
  deleteFromCase, duplicateObject, focusOn, regroupMesh, removeObject, removeTrajectory, renameMesh, selectMesh, setObject, setVisible, toggleIsolate, updateTrajectory,
} from '../state/objects';
import { setTractView, useTracts, DEFAULT_TRACT_VIEW } from '../state/tracts';
import { setView, useView } from '../state/view';
import { lookAlong } from '../views/look';
import { inSecondPane } from '../views/slice-pane';

export function AnatomyPanel() {
  const hasTracts = useCase((s) => s.tractograms.length > 0);
  return (
    <div className="scroll-slim h-full overflow-y-auto bg-surface">
      <ImagesSection />
      <StructuresSection />
      <TrajectoriesSection />
      {hasTracts && <TractsSection />}
      <MarksSection />
    </div>
  );
}

const Row = ({ selected, onClick, onDoubleClick, onHover, children }: { selected?: boolean; onClick?: () => void; onDoubleClick?: () => void; onHover?: (on: boolean) => void; children: ReactNode }) => (
  <div
    onClick={onClick}
    onDoubleClick={onDoubleClick}
    onPointerEnter={onHover && (() => onHover(true))}
    onPointerLeave={onHover && (() => onHover(false))}
    className={clsx('group/row -mx-2 flex h-7 cursor-default items-center gap-1.5 rounded-md px-2 text-[13px]', selected ? 'bg-accent-soft' : 'hover:bg-raised')}
  >
    {children}
  </div>
);
const RowMenu = ({ items, label }: { items: MenuItem[]; label: string }) => (
  <Menu
    align="end"
    trigger={
      <button type="button" aria-label={label} onClick={(e) => e.stopPropagation()} className="flex size-5 shrink-0 items-center justify-center rounded-sm text-faint opacity-0 hover:text-text focus-visible:opacity-100 group-hover/row:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"><MoreHorizontal size={14} /></button>
    }
    items={items}
  />
);
const EyeButton = ({ on, onChange, name }: { on: boolean; onChange: () => void; name: string }) => (
  <button type="button" aria-label={`${on ? 'Hide' : 'Show'} ${name}`} aria-pressed={on} onClick={(e) => { e.stopPropagation(); onChange(); }} className={clsx('flex size-5 shrink-0 items-center justify-center rounded-sm hover:text-text', on ? 'text-dim' : 'text-faint opacity-60')}>
    {on ? <Eye size={14} /> : <EyeOff size={14} />}
  </button>
);

/** Name that turns into an input when it is double-clicked or renamed from the menu. */
export function EditableName({ value, onChange, editing, onEditing, className }: { value: string; onChange: (name: string) => void; editing: boolean; onEditing: (on: boolean) => void; className?: string }) {
  if (!editing) return <span title={value} className={clsx('min-w-0 flex-1 truncate', className)} onDoubleClick={(e) => { e.stopPropagation(); onEditing(true); }}>{value}</span>;
  return (
    <input
      autoFocus
      defaultValue={value}
      aria-label="Name"
      maxLength={120}
      onFocus={(e) => e.currentTarget.select()}
      onClick={(e) => e.stopPropagation()}
      onBlur={(e) => {
        onEditing(false);
        if (e.currentTarget.value.trim() && e.currentTarget.value !== value) onChange(e.currentTarget.value.trim());
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') e.currentTarget.blur();
        else if (e.key === 'Escape') {
          e.currentTarget.value = value;
          e.currentTarget.blur();
        }
      }}
      className="control control-sm h-6 min-w-0 flex-1"
    />
  );
}

// ------------------------------------------------------------------- images

function ImagesSection() {
  const series = useCase((s) => s.series);
  return (
    <Section title="Images" id="ws-images">
      {series.length ? series.map((s) => <ImageRow key={s.id} series={s} />) : <p className="text-[13px] text-dim">No images in this case yet. Upload them on the case page.</p>}
    </Section>
  );
}
function ImageRow({ series }: { series: Series }) {
  const { seriesId, fusion, compareSeriesId, frame, layout } = useView(useShallow((s) => ({ seriesId: s.seriesId, fusion: s.fusion, compareSeriesId: s.compareSeriesId, frame: s.frame, layout: s.layout })));
  const active = seriesId === series.id;
  const overlaid = fusion.seriesId === series.id;
  const images = useImages();
  const state = images.state(series.id, Math.min(frame, series.frames - 1));
  const worst = series.warnings.find((w) => w.severity === 'error') ?? series.warnings.find((w) => w.severity === 'warning');
  const name = series.sequence === 'OTHER' ? series.description : series.sequence;
  return (
    <Row selected={active} onClick={() => setView({ seriesId: series.id, frame: 0, ...(overlaid ? { fusion: { ...fusion, seriesId: null } } : {}) })}>
      <span className="min-w-0 flex-1 truncate" title={series.description}>
        <span className="font-medium">{name}</span>
        <span className="ml-1.5 text-faint">{name === series.description ? '' : series.description}</span>
      </span>
      {worst && <Tooltip title="Check this series" description={worst.message}><AlertCircle size={14} className="shrink-0 text-warn" /></Tooltip>}
      {state?.status === 'loading' && <span className="num text-[11px] text-faint">{Math.round(state.progress * 100)}%</span>}
      {state?.status === 'error' && <button type="button" className="text-xs text-danger underline" onClick={(e) => { e.stopPropagation(); void images.load(series, 0).catch(() => undefined); }}>Retry</button>}
      {!active && (
        <Tooltip title={overlaid ? 'Remove overlay' : 'Overlay on the main image'} description="Fuses this series in color with the main image.">
          <button type="button" aria-label={`Overlay ${name}`} aria-pressed={overlaid} onClick={(e) => { e.stopPropagation(); setView({ fusion: { ...fusion, seriesId: overlaid ? null : series.id } }); }} className={clsx('flex size-5 items-center justify-center rounded-sm', overlaid ? 'text-accent' : 'text-faint opacity-0 hover:text-text focus-visible:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100')}>
            <Layers size={14} />
          </button>
        </Tooltip>
      )}
      <RowMenu label={`Actions for ${name}`} items={[
        { label: 'Show as main image', onSelect: () => setView({ seriesId: series.id, frame: 0 }) },
        { label: overlaid ? 'Remove overlay' : 'Overlay on the main image', disabled: active, onSelect: () => setView({ fusion: { ...fusion, seriesId: overlaid ? null : series.id } }) },
        { label: 'Compare side by side', checked: inSecondPane(series, { seriesId, compareSeriesId, layout }), disabled: active, onSelect: () => setView({ compareSeriesId: series.id, layout: 'images' }) },
      ]} />
    </Row>
  );
}

// --------------------------------------------------------------- structures

function StructuresSection() {
  const [filter, setFilter] = useState('');
  const stage = useStage();
  const { meshes, structures } = useCase(useShallow((s) => ({ meshes: s.meshes, structures: s.structures })));
  const isolated = useView((s) => s.isolated);
  const groups = useMemo(() => {
    const order = new Map<string, number>();
    structures.forEach((s, i) => order.has(s.group) || order.set(s.group, i));
    const rank = new Map(structures.map((s, i) => [s.key, i]));
    const byId = new Map(meshes.map((m) => [m.id, m]));
    const found = new Map<string, { mesh: Mesh; object: StageObject }[]>();
    for (const object of stage.objects) {
      const mesh = byId.get(object.mesh_id);
      if (!mesh || !mesh.name.toLowerCase().includes(filter.toLowerCase())) continue;
      const group = mesh.origin === 'simulation' ? 'Surgical objects' : mesh.group;
      found.set(group, [...(found.get(group) ?? []), { mesh, object }]);
    }
    for (const list of found.values()) list.sort((a, b) => (rank.get(a.mesh.structure) ?? 999) - (rank.get(b.mesh.structure) ?? 999) || a.mesh.name.localeCompare(b.mesh.name));
    return [...found].sort((a, b) => (order.get(a[0]) ?? 999) - (order.get(b[0]) ?? 999));
  }, [stage.objects, meshes, structures, filter]);
  const all = stage.objects.map((o) => o.mesh_id);
  const tissue = (object: StageObject) => tissueOf(meshes.find((m) => m.id === object.mesh_id)?.structure ?? '');
  return (
    <Section
      title="Structures"
      id="ws-structures"
      actions={
        <>
          {isolated && <button type="button" onClick={() => setView({ isolated: null })} className="mr-1 rounded-sm bg-accent-soft px-1.5 py-0.5 text-xs font-medium text-accent">Show all again</button>}
          <Menu align="end" trigger={<button type="button" aria-label="Structure actions" className="flex size-6 items-center justify-center rounded-md text-dim hover:bg-raised hover:text-text"><MoreHorizontal size={15} /></button>} items={[
            { label: 'Show all', onSelect: () => setVisible(all, true) },
            { label: 'Hide all', onSelect: () => setVisible(all, false) },
            { label: 'See through the layers', onSelect: () => changeStage('See-through layers', (s) => ({ ...s, objects: s.objects.map((o) => ({ ...o, opacity: SEE_THROUGH[tissue(o)] ?? o.opacity })) })) },
            { label: 'Solid layers', onSelect: () => changeStage('Solid layers', (s) => ({ ...s, objects: s.objects.map((o) => (SEE_THROUGH[tissue(o)] && tissue(o) !== 'edema' ? { ...o, opacity: 1 } : o)) })) },
            { label: 'Reset colors and opacity', onSelect: () => changeStage('Reset appearance', (s) => ({ ...s, objects: s.objects.map((o) => { const m = meshes.find((x) => x.id === o.mesh_id); return m ? { ...o, color: m.color, opacity: m.opacity, wireframe: false } : o; }) })) },
          ]} />
        </>
      }
    >
      {stage.objects.length > 7 && (
        <div className="relative mb-2">
          <Search size={13} className="absolute left-2 top-1/2 -translate-y-1/2 text-faint" aria-hidden />
          <input value={filter} onChange={(e) => setFilter(e.target.value)} onKeyDown={(e) => e.stopPropagation()} placeholder="Find a structure" aria-label="Find a structure" className="control control-sm !pl-7" />
        </div>
      )}
      {groups.map(([group, rows]) => <StructureGroup key={group} name={group} rows={rows} />)}
      {!stage.objects.length && <p className="text-[13px] text-dim">No surfaces yet. Switch to Segment to outline structures on the images, then build surfaces from them.</p>}
    </Section>
  );
}

const closedGroups = new Set<string>(['Lobes']);
function StructureGroup({ name, rows }: { name: string; rows: { mesh: Mesh; object: StageObject }[] }) {
  const [open, setOpen] = useState(!closedGroups.has(name));
  const shown = rows.some((r) => r.object.visible);
  return (
    <div className="mb-1">
      <div className="flex h-6 items-center gap-1 text-xs text-dim">
        <button type="button" aria-expanded={open} onClick={() => { if (open) closedGroups.add(name); else closedGroups.delete(name); setOpen(!open); }} className="flex min-w-0 flex-1 items-center gap-1 text-left hover:text-text">
          <ChevronRight size={12} className={clsx('transition-transform duration-100', open && 'rotate-90')} />
          <span className="truncate">{name}</span>
          <span className="num text-faint">{rows.length}</span>
        </button>
        <EyeButton on={shown} name={`all in ${name}`} onChange={() => setVisible(rows.map((r) => r.mesh.id), !shown)} />
      </div>
      {open && rows.map((row) => <StructureRow key={row.mesh.id} {...row} />)}
    </div>
  );
}

function StructureRow({ mesh, object }: { mesh: Mesh; object: StageObject }) {
  const [editing, setEditing] = useState(false);
  const selected = useView((s) => s.selectedMesh === mesh.id);
  const isolated = useView((s) => s.isolated);
  const readOnly = useCase((s) => s.readOnly);
  const critical = usePlan((s) => s.document.data.critical_mesh_ids.includes(mesh.id));
  const meshes = useMeshes();
  const surface = meshes.peek(object.version_id);
  const failed = meshes.error(object.version_id);
  const simulated = isSimulated(object);
  const structureGroups = useCase((s) => s.structures);
  const groupNames = [...new Set(structureGroups.map((s) => s.group))];
  const items: MenuItem[] = [
    { label: isolated?.includes(mesh.id) ? 'Show the others again' : 'Isolate', onSelect: () => toggleIsolate(mesh.id) },
    { label: 'Center in 3D', onSelect: () => focusOn(mesh.id) },
    { label: 'Wireframe', checked: object.wireframe, onSelect: () => setObject(mesh.id, { wireframe: !object.wireframe }, 'Wireframe') },
    { label: 'Critical structure', checked: critical, onSelect: () => changeData('Critical structures', (d) => ({ ...d, critical_mesh_ids: critical ? d.critical_mesh_ids.filter((id) => id !== mesh.id) : [...d.critical_mesh_ids, mesh.id] })) },
    { kind: 'separator' },
    { label: 'Rename', disabled: readOnly, onSelect: () => setTimeout(() => setEditing(true), 30) },
    { label: 'Duplicate', disabled: readOnly, onSelect: () => void duplicateObject(mesh.id) },
    ...(mesh.origin === 'simulation' ? [] : [{ label: `Move to “${mesh.group === 'Other' ? groupNames[0] : 'Other'}”`, disabled: readOnly, onSelect: () => void regroupMesh(mesh, mesh.group === 'Other' ? (structureGroups.find((s) => s.key === mesh.structure)?.group ?? 'Other') : 'Other') } satisfies MenuItem]),
    { kind: 'separator' },
    { label: 'Remove from this step', disabled: readOnly || object.locked, onSelect: () => void removeObject(mesh.id) },
    ...(mesh.origin === 'simulation' ? [] : [{ label: 'Delete from the case', danger: true, disabled: readOnly, onSelect: () => void deleteFromCase(mesh) } satisfies MenuItem]),
  ];
  return (
    <Row selected={selected} onClick={() => selectMesh(selected ? null : mesh.id)} onHover={(on) => setView({ hoveredMesh: on ? mesh.id : null })}>
      <EyeButton on={object.visible} name={mesh.name} onChange={() => setVisible([mesh.id], !object.visible)} />
      <span onClick={(e) => e.stopPropagation()} className="flex items-center px-0.5"><ColorPicker value={object.color} label={`Color of ${mesh.name}`} onChange={(color) => setObject(mesh.id, { color }, 'Change color')} /></span>
      <EditableName value={mesh.name} editing={editing} onEditing={(on) => !readOnly && setEditing(on)} onChange={(name) => void renameMesh(mesh, name)} className={clsx(!object.visible && 'text-faint')} />
      {simulated && <Tooltip title="Simulated" description="Changed or created by a surgical step. This is not the patient’s anatomy."><span className="size-1.5 shrink-0 rounded-full bg-sim" aria-label="Simulated" /></Tooltip>}
      {failed ? (
        <Tooltip title="Surface not loaded" description={failed}><AlertCircle size={13} className="shrink-0 text-danger" /></Tooltip>
      ) : object.visible && (!surface || surface.preview) ? <Loader2 size={12} className="shrink-0 animate-[np-spin_900ms_linear_infinite] text-faint" aria-label="Loading" /> : null}
      <input
        type="range" min={0.05} max={1} step={0.01} value={object.opacity} aria-label={`Opacity of ${mesh.name}`} title={`Opacity ${Math.round(object.opacity * 100)}%`}
        onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => { e.stopPropagation(); setObject(mesh.id, { opacity: object.opacity > 0.99 ? 0.3 : 1 }, 'Change opacity'); }}
        onChange={(e) => setObject(mesh.id, { opacity: Number(e.target.value) }, 'Change opacity')}
        className="h-1 w-12 shrink-0 cursor-ew-resize accent-[var(--dim)]"
      />
      <button type="button" aria-label={`${object.locked ? 'Unlock' : 'Lock'} ${mesh.name}`} aria-pressed={object.locked} title={object.locked ? 'Locked: tools cannot change it' : 'Lock against changes'} onClick={(e) => { e.stopPropagation(); setObject(mesh.id, { locked: !object.locked }, object.locked ? 'Unlock' : 'Lock'); }} className={clsx('flex size-5 shrink-0 items-center justify-center rounded-sm hover:text-text', object.locked ? 'text-warn' : 'text-faint opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100')}>
        {object.locked ? <Lock size={13} /> : <LockOpen size={13} />}
      </button>
      <RowMenu label={`Actions for ${mesh.name}`} items={items} />
    </Row>
  );
}

// ------------------------------------------------- trajectories and tracts

function TrajectoriesSection() {
  const { trajectories } = useStage();
  if (!trajectories.length) return null;
  return <Section title="Trajectories" id="ws-trajectories">{trajectories.map((t) => <TrajectoryRow key={t.id} trajectory={t} />)}</Section>;
}
function TrajectoryRow({ trajectory: t }: { trajectory: Trajectory }) {
  const [editing, setEditing] = useState(false);
  const selected = useView((s) => s.selectedTrajectory === t.id);
  return (
    <Row selected={selected} onClick={() => setView({ selectedTrajectory: selected ? null : t.id })}>
      <EyeButton on={t.visible} name={t.name} onChange={() => updateTrajectory(t.id, { visible: !t.visible }, t.visible ? 'Hide trajectory' : 'Show trajectory', false)} />
      <span onClick={(e) => e.stopPropagation()} className="flex items-center px-0.5"><ColorPicker value={t.color} label={`Color of ${t.name}`} onChange={(color) => updateTrajectory(t.id, { color }, 'Change color')} /></span>
      <EditableName value={t.name} editing={editing} onEditing={setEditing} onChange={(name) => updateTrajectory(t.id, { name }, 'Rename trajectory', false)} />
      {t.preferred && <Star size={13} className="shrink-0 fill-current text-warn" aria-label="Preferred" />}
      <span className="num shrink-0 text-[11px] text-dim">{pathLength(t.points).toFixed(0)} mm</span>
      <RowMenu label={`Actions for ${t.name}`} items={[
        { label: 'Look along the path', onSelect: () => lookAlong(t) },
        { label: 'Preferred approach', checked: t.preferred, onSelect: () => changeStage('Preferred approach', (s) => ({ ...s, trajectories: s.trajectories.map((x) => ({ ...x, preferred: x.id === t.id ? !t.preferred : false })) })) },
        { label: 'Rename', onSelect: () => setTimeout(() => setEditing(true), 30) },
        { label: 'Duplicate', onSelect: () => changeStage('Duplicate trajectory', (s) => ({ ...s, trajectories: [...s.trajectories, { ...t, id: crypto.randomUUID().replaceAll('-', ''), name: `${t.name} (copy)`, preferred: false }] })) },
        { kind: 'separator' },
        { label: 'Delete', danger: true, onSelect: () => removeTrajectory(t.id) },
      ]} />
    </Row>
  );
}

function TractsSection() {
  const tracts = useCase((s) => s.tractograms);
  return <Section title="Fiber tracts" id="ws-tracts">{tracts.map((t) => <TractRow key={t.id} tract={t} />)}</Section>;
}
function TractRow({ tract }: { tract: Tractogram }) {
  const state = useTracts((s) => s.views[tract.id]) ?? DEFAULT_TRACT_VIEW;
  const error = useTracts((s) => s.errors[tract.id]);
  return (
    <Row>
      <EyeButton on={state.visible} name={tract.name} onChange={() => setTractView(tract.id, { visible: !state.visible })} />
      <span className="mx-0.5 size-3.5 shrink-0 rounded-[3px]" style={{ background: state.directional ? 'conic-gradient(#e66, #6c6, #66e, #e66)' : tract.color }} />
      <span className="min-w-0 flex-1 truncate" title={`${tract.streamline_count} streamlines`}>{tract.name}</span>
      {error && <Tooltip title="Tract not loaded" description={error}><AlertCircle size={13} className="text-danger" /></Tooltip>}
      <RowMenu label={`Actions for ${tract.name}`} items={[
        { label: 'Color by direction', checked: state.directional, onSelect: () => setTractView(tract.id, { directional: !state.directional }) },
        { label: 'Show through solid structures', checked: state.xray, onSelect: () => setTractView(tract.id, { xray: !state.xray }) },
      ]} />
    </Row>
  );
}

// ------------------------------------------------------- measurements, notes

function MarksSection() {
  const { measurements, annotations } = useStage();
  if (!measurements.length && !annotations.length) return null;
  return (
    <Section title="Measurements and notes" id="ws-marks">
      {measurements.map((m) => <MeasurementRow key={m.id} measurement={m} />)}
      {annotations.map((a) => <NoteRow key={a.id} note={a} />)}
    </Section>
  );
}
const MEASURE_NAMES: Record<Measurement['type'], string> = { distance: 'Distance', angle: 'Angle', path: 'Path', surface_area: 'Surface area', volume: 'Volume', clearance: 'Clearance', image_area: 'Area', derived: 'Result' };
function MeasurementRow({ measurement: m }: { measurement: Measurement }) {
  const [editing, setEditing] = useState(false);
  const selected = useView((s) => s.selectedMeasurement === m.id);
  const remove = () => changeStage('Delete measurement', (s) => ({ ...s, measurements: s.measurements.filter((x) => x.id !== m.id) }));
  return (
    <Row selected={selected} onClick={() => setView({ selectedMeasurement: selected ? null : m.id, ...(m.points.length ? { cursor: m.points[0] } : {}) })}>
      <span className={clsx('size-1.5 shrink-0 rounded-full', m.basis === 'simulated' ? 'bg-sim' : 'bg-accent')} title={m.basis === 'simulated' ? 'Measured on simulated geometry' : 'Measured on original anatomy'} />
      <EditableName value={m.label || MEASURE_NAMES[m.type]} editing={editing} onEditing={setEditing} onChange={(label) => changeStage('Rename measurement', (s) => ({ ...s, measurements: s.measurements.map((x) => (x.id === m.id ? { ...x, label } : x)) }))} />
      <span className="num shrink-0 text-xs">{formatMeasure(m.value, m.unit)}</span>
      <RowMenu label="Measurement actions" items={[{ label: 'Rename', onSelect: () => setTimeout(() => setEditing(true), 30) }, { label: 'Delete', danger: true, onSelect: remove }]} />
    </Row>
  );
}
function NoteRow({ note }: { note: Annotation }) {
  const [editing, setEditing] = useState(false);
  return (
    <Row onClick={() => setView({ cursor: note.point })}>
      <span className="size-1.5 shrink-0 rounded-full" style={{ background: note.color }} />
      <EditableName value={note.text} editing={editing} onEditing={setEditing} onChange={(text) => changeStage('Edit note', (s) => ({ ...s, annotations: s.annotations.map((x) => (x.id === note.id ? { ...x, text } : x)) }))} />
      <RowMenu label="Note actions" items={[
        { label: 'Edit', onSelect: () => setTimeout(() => setEditing(true), 30) },
        { label: 'Delete', danger: true, onSelect: () => changeStage('Delete note', (s) => ({ ...s, annotations: s.annotations.filter((x) => x.id !== note.id) })) },
      ]} />
    </Row>
  );
}

