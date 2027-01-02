'use client';
/** Left panel: everything that is in the scene, with visibility, opacity, color and lock. */
import clsx from 'clsx';
import { AlertCircle, ChevronRight, Eye, EyeOff, Layers, Loader2, Lock, LockOpen, MoreHorizontal, RotateCw, Search, Star } from 'lucide-react';
import { useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Button, ColorPicker, Dialog, Menu, Section, SelectField, TextField, Tooltip, type MenuItem } from '@/components/ui';
import type { Annotation, Measurement, Mesh, Series, StageObject, StructureInfo, Trajectory, Tractogram } from '@/lib/api/types';
import { formatMeasure } from '@/lib/format';
import { seriesName } from '@/lib/series';
import { pathLength } from '@/lib/vec';
import { useImages, useMeshes } from '../hooks';
import { alignmentWarning, tractNote } from '../state/alignment';
import { SEE_THROUGH, tissueOf } from '../state/anatomy';
import { fromImages, isReserved, OWNER_ONLY, useCase, whyNotDelete } from '../state/case';
import { isEstimated } from '../state/kept';
import { noteOf } from '../state/places';
import { changeData, changeStage, isSimulated, usePlan, useStage } from '../state/plan';
import {
  currentSurfaceFor, deleteFromCase, duplicateObject, focusOn, preferTrajectory, regroupMesh, removeObject, removeTrajectory, renameMesh, selectMesh, setLocked, setObject, setVisible, toggleIsolate, updateTrajectory,
} from '../state/objects';
import { loadTract, setTractView, useTracts, DEFAULT_TRACT_VIEW } from '../state/tracts';
import { goToReview, unconfirmed, unconfirmedWords } from '../state/review';
import { frameOf, setView, useView } from '../state/view';
import { lookAlong } from '../views/look';
import { requestSurface } from '../views/scene-pane';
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

/** A click anywhere on a row chooses what it stands for. For the keyboard and for screen readers, the name in it is the button that does so. */
const Row = ({ selected, onClick, onDoubleClick, onHover, children }: { selected?: boolean; onClick?: () => void; onDoubleClick?: () => void; onHover?: (on: boolean) => void; children: ReactNode }) => (
  <div
    data-row
    onClick={onClick}
    onDoubleClick={onDoubleClick}
    onPointerEnter={onHover && (() => onHover(true))}
    onPointerLeave={onHover && (() => onHover(false))}
    className={clsx('group/row -mx-2 flex h-7 cursor-default items-center gap-1.5 rounded-md px-2 text-[13px]', selected ? 'bg-accent-soft' : 'hover:bg-raised')}
  >
    {children}
  </div>
);
/**
 * For a control that takes room in its row only while the row is used: with the pointer or the focus on it, with an open
 * menu, and always on a touch screen. The name has the room otherwise. The control keeps its place for the keyboard. It
 * stands directly after the name, so that nothing else moves away from under the pointer that comes for it.
 */
const WHILE_USED = clsx(
  '-ml-1.5 w-0 overflow-hidden pointer-coarse:ml-0 pointer-coarse:w-auto',
  'group-[:is(:hover,:focus-within,:has([data-state=open]))]/row:ml-0 group-[:is(:hover,:focus-within,:has([data-state=open]))]/row:w-auto group-[:is(:hover,:focus-within,:has([data-state=open]))]/row:overflow-visible',
);
/** React hands a click on an entry of the menu to the row as well, although the menu is not drawn inside it. It must not choose the row. */
const RowMenu = ({ items, label }: { items: MenuItem[]; label: string }) => (
  <span onClick={(e) => e.stopPropagation()} className={clsx('flex shrink-0', WHILE_USED)}>
    <Menu
      align="end"
      trigger={
        <button type="button" aria-label={label} className="flex size-5 items-center justify-center rounded-sm text-faint hover:text-text"><MoreHorizontal size={14} /></button>
      }
      items={items}
    />
  </span>
);
/** For a button that goes when it is pressed: the keyboard stays in its row, on the name. */
function stayInRow({ currentTarget }: MouseEvent): void {
  if (document.activeElement === currentTarget) currentTarget.closest('[data-row]')?.querySelector<HTMLElement>('[data-name], button')?.focus();
}
/** In place of what could not be loaded */
const LoadAgain = ({ name, title, reason, onClick }: { name: string; title: string; reason: string; onClick: () => void }) => (
  <Tooltip title={title} description={`${reason} Click to load it again.`}>
    <button type="button" aria-label={`Load ${name} again`} onClick={(e) => { e.stopPropagation(); stayInRow(e); onClick(); }} className="flex size-5 shrink-0 items-center justify-center rounded-sm text-danger hover:text-text"><RotateCw size={13} /></button>
  </Tooltip>
);
const EyeButton = ({ on, onChange, name }: { on: boolean; onChange: () => void; name: string }) => (
  <button type="button" aria-label={`${on ? 'Hide' : 'Show'} ${name}`} aria-pressed={on} onClick={(e) => { e.stopPropagation(); onChange(); }} className={clsx('flex size-5 shrink-0 items-center justify-center rounded-sm hover:text-text', on ? 'text-dim' : 'text-faint opacity-60')}>
    {on ? <Eye size={14} /> : <EyeOff size={14} />}
  </button>
);

/** Name that turns into an input when it is double-clicked or renamed from the menu. With `onPress` it is a button, `pressed` while what it names is chosen. */
export function EditableName({ value, onChange, editing, onEditing, className, pressed, onPress }: { value: string; onChange: (name: string) => void; editing: boolean; onEditing: (on: boolean) => void; className?: string; pressed?: boolean; onPress?: () => void }) {
  if (!editing) {
    const shown = { title: value, onDoubleClick: (e: MouseEvent) => { e.stopPropagation(); onEditing(true); } };
    if (!onPress) return <span {...shown} className={clsx('min-w-0 flex-1 truncate', className)}>{value}</span>;
    return <button type="button" data-name aria-pressed={pressed} {...shown} onClick={(e) => { e.stopPropagation(); onPress(); }} className={clsx('min-w-0 flex-1 truncate rounded-sm text-left', className)}>{value}</button>;
  }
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
  const { seriesId, fusion, compareSeriesId, layout } = useView(useShallow((s) => ({ seriesId: s.seriesId, fusion: s.fusion, compareSeriesId: s.compareSeriesId, layout: s.layout, chosen: s.frames[series.id] })));
  const active = seriesId === series.id;
  const overlaid = fusion.seriesId === series.id;
  const images = useImages();
  const state = images.state(series.id, frameOf(series));
  const worst = series.warnings.find((w) => w.severity === 'error') ?? series.warnings.find((w) => w.severity === 'warning') ?? alignmentWarning(series);
  const name = seriesName(series);
  const show = () => setView({ seriesId: series.id, ...(overlaid ? { fusion: { ...fusion, seriesId: null } } : {}) });
  return (
    <Row selected={active} onClick={show}>
      <button type="button" data-name aria-current={active || undefined} title={series.description} onClick={(e) => { e.stopPropagation(); show(); }} className="min-w-0 flex-1 truncate rounded-sm text-left">
        <span className="font-medium">{name}</span>
        <span className="ml-1.5 text-dim">{name === series.description ? '' : series.description}</span>
      </button>
      {!active && (
        <span className={clsx('flex shrink-0', !overlaid && WHILE_USED)}>
          <Tooltip title={overlaid ? 'Remove overlay' : 'Overlay on the main image'} description="Fuses this series in color with the main image.">
            <button type="button" aria-label={`Overlay ${name}`} aria-pressed={overlaid} onClick={(e) => { e.stopPropagation(); setView({ fusion: { ...fusion, seriesId: overlaid ? null : series.id } }); }} className={clsx('flex size-5 items-center justify-center rounded-sm', overlaid ? 'text-accent' : 'text-faint hover:text-text')}>
              <Layers size={14} />
            </button>
          </Tooltip>
        </span>
      )}
      <RowMenu label={`Actions for ${name}`} items={[
        { label: 'Show as main image', onSelect: show },
        { label: overlaid ? 'Remove overlay' : 'Overlay on the main image', disabled: active, onSelect: () => setView({ fusion: { ...fusion, seriesId: overlaid ? null : series.id } }) },
        { label: 'Compare side by side', checked: inSecondPane(series, { seriesId, compareSeriesId, layout }), disabled: active, onSelect: () => setView({ compareSeriesId: series.id, layout: 'images' }) },
      ]} />
      {worst && <Tooltip title="Check this series" description={worst.message}><AlertCircle size={14} className="shrink-0 text-warn" aria-label="Check this series" /></Tooltip>}
      {state?.status === 'loading' && <span className="num text-[11px] text-faint">{Math.round(state.progress * 100)}%</span>}
      {state?.status === 'error' && <button type="button" aria-label={`Load ${name} again`} title={state.message} className="shrink-0 text-xs text-danger underline" onClick={(e) => { e.stopPropagation(); stayInRow(e); void images.load(series, frameOf(series)).catch(() => undefined); }}>Retry</button>}
    </Row>
  );
}

// --------------------------------------------------------------- structures

/** The group of everything that the steps of the plan make */
const SURGICAL_OBJECTS = 'Surgical objects';

/** Color, opacity and surface that a structure has where nobody has changed them */
const asMade = ({ color, opacity }: Mesh): Partial<StageObject> => ({ color, opacity, wireframe: false, material: undefined });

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
      const group = mesh.origin === 'simulation' ? SURGICAL_OBJECTS : mesh.group;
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
            { label: 'Reset the appearance', onSelect: () => changeStage('Reset appearance', (s) => ({ ...s, objects: s.objects.map((o) => { const m = meshes.find((x) => x.id === o.mesh_id); return m ? { ...o, ...asMade(m) } : o; }) })) },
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
      <ReviewNote />
      {groups.map(([group, rows]) => <StructureGroup key={group} name={group} rows={rows} />)}
      {!stage.objects.length && <p className="text-[13px] text-dim">No surfaces yet. Switch to Segment to outline structures on the images, then build surfaces from them.</p>}
    </Section>
  );
}

/** How many of the patient's structures in this step nobody has compared with the images, and the way to do it. */
function ReviewNote() {
  const { objects } = useStage();
  const { meshes, readOnly } = useCase(useShallow((s) => ({ meshes: s.meshes, readOnly: s.readOnly })));
  const shown = new Set(objects.map((o) => o.mesh_id));
  const found = unconfirmed(meshes.filter((m) => shown.has(m.id) && m.origin !== 'simulation'));
  const [first] = [...found.rejected, ...found.open];
  if (!first) return null;
  return (
    <div className="mb-1.5 flex items-start gap-1.5 text-xs text-warn">
      <AlertCircle size={13} className="mt-px shrink-0" aria-hidden />
      <span className="min-w-0 flex-1">{unconfirmedWords(found)}</span>
      {!readOnly && <button type="button" onClick={() => goToReview(first.segmentation_id, first)} className="shrink-0 font-medium text-accent hover:underline">Review</button>}
    </div>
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

/** The groups that a structure can stand in: those of this region, those of the user, and the rest. */
export function groupsFor(structures: StructureInfo[], meshes: Mesh[], region: string | null | undefined): string[] {
  const spinal = region?.startsWith('spine') ?? false;
  const usual = structures.filter((s) => s.region === 'any' || (s.region === 'spinal') === spinal).map((s) => s.group);
  return [...new Set([...usual, ...meshes.filter((m) => m.origin !== 'simulation').map((m) => m.group), 'Other'])];
}

const OWN_GROUP = ' '; // no group is called like this
/** Puts a structure into another group of the list, or into a new one. */
function GroupDialog({ mesh, onClose }: { mesh: Mesh; onClose: () => void }) {
  const { meshes, structures, region } = useCase(useShallow((s) => ({ meshes: s.meshes, structures: s.structures, region: s.case?.region })));
  const usual = structures.find((s) => s.key === mesh.structure)?.group ?? 'Other';
  const groups = groupsFor(structures, meshes, region);
  const [group, setGroup] = useState(mesh.group);
  const [name, setName] = useState('');
  const typed = name.trim();
  // The same words in other letters mean the group that is there.
  const chosen = group === OWN_GROUP ? (groups.find((g) => g.toLowerCase() === typed.toLowerCase()) ?? typed) : group;
  const taken = group === OWN_GROUP && typed.toLowerCase() === SURGICAL_OBJECTS.toLowerCase();
  const save = () => {
    if (chosen !== mesh.group) void regroupMesh(mesh, chosen);
    onClose();
  };
  return (
    <Dialog open onOpenChange={onClose} size="sm" title={`Group of ${mesh.name}`} description="Groups only order the list. Everybody who works on this case sees them." footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!chosen || taken} onClick={save}>Move</Button></>}>
      <div className="space-y-4">
        <SelectField label="Group" value={group} onChange={setGroup} options={[...groups.map((g) => ({ value: g, label: g, description: g === usual ? 'Usual for this structure' : undefined })), { value: OWN_GROUP, label: 'New group …' }]} />
        {group === OWN_GROUP && <TextField label="Name of the group" value={name} maxLength={64} error={taken ? 'This group holds what the steps of a plan make. Choose another name.' : undefined} onChange={(e) => setName(e.target.value)} />}
      </div>
    </Dialog>
  );
}

/** For a plan that keeps the surface which it began with. Where that one lies at an earlier place, this is said instead. */
const ANOTHER = { label: 'The case has another surface', title: 'The case has another surface', description: 'The first step of this plan does not show the surface that the case has now of this structure. Select it for more.' };

function StructureRow({ mesh, object }: { mesh: Mesh; object: StageObject }) {
  const [editing, setEditing] = useState(false);
  const [moving, setMoving] = useState(false);
  const selected = useView((s) => s.selectedMesh === mesh.id);
  const isolated = useView((s) => s.isolated);
  const readOnly = useCase((s) => s.readOnly);
  const critical = usePlan((s) => s.document.data.critical_mesh_ids.includes(mesh.id));
  const meshes = useMeshes();
  const surface = meshes.peek(object.version_id);
  const failed = meshes.error(object.version_id);
  const simulated = isSimulated(object);
  const source = useCase(() => fromImages(mesh));
  const another = usePlan(() => currentSurfaceFor(mesh.id) !== null);
  const place = useCase(useShallow(() => noteOf(mesh, object.version_id)));
  const note = place ?? (another ? ANOTHER : null);
  const reserved = useCase(() => isReserved(mesh));
  const kept = reserved ? OWNER_ONLY : undefined;
  const stays = useCase(() => whyNotDelete(mesh)) ?? undefined;
  const items: MenuItem[] = [
    { label: isolated?.includes(mesh.id) ? 'Show the others again' : 'Isolate', onSelect: () => toggleIsolate(mesh.id) },
    { label: 'Center in 3D', onSelect: () => focusOn(mesh.id) },
    { label: 'Wireframe', checked: object.wireframe, onSelect: () => setObject(mesh.id, { wireframe: !object.wireframe }, 'Wireframe') },
    { label: 'Reset the appearance', onSelect: () => setObject(mesh.id, asMade(mesh), 'Reset appearance') },
    { label: 'Critical structure', checked: critical, onSelect: () => changeData('Critical structures', (d) => ({ ...d, critical_mesh_ids: critical ? d.critical_mesh_ids.filter((id) => id !== mesh.id) : [...d.critical_mesh_ids, mesh.id] })) },
    { kind: 'separator' },
    { label: 'Rename', disabled: readOnly || reserved, description: kept, onSelect: () => setTimeout(() => setEditing(true), 30) },
    { label: 'Duplicate', disabled: readOnly, onSelect: () => void duplicateObject(mesh.id) },
    ...(mesh.origin === 'simulation' ? [] : [{ label: 'Move to a group …', disabled: readOnly || reserved, description: kept, onSelect: () => setMoving(true) } satisfies MenuItem]),
    { kind: 'separator' },
    { label: 'Remove from this step', disabled: readOnly || object.locked, onSelect: () => void removeObject(mesh.id) },
    ...(mesh.origin === 'simulation' ? [] : [{ label: 'Delete from the case', danger: true, disabled: readOnly || object.locked || !!stays, description: stays, onSelect: () => void deleteFromCase(mesh) } satisfies MenuItem]),
  ];
  const choose = () => selectMesh(selected ? null : mesh.id);
  return (<>
    {moving && <GroupDialog mesh={mesh} onClose={() => setMoving(false)} />}
    <Row selected={selected} onClick={choose} onHover={(on) => setView({ hoveredMesh: on ? mesh.id : null })}>
      <EyeButton on={object.visible} name={mesh.name} onChange={() => setVisible([mesh.id], !object.visible)} />
      <span onClick={(e) => e.stopPropagation()} className="flex items-center px-0.5"><ColorPicker value={object.color} label={`Color of ${mesh.name}`} onChange={(color) => setObject(mesh.id, { color }, 'Change color')} /></span>
      <EditableName value={mesh.name} editing={editing} onEditing={(on) => !readOnly && !reserved && setEditing(on)} onChange={(name) => void renameMesh(mesh, name)} pressed={selected} onPress={choose} className={clsx(!object.visible && 'text-faint')} />
      <span className={clsx('flex shrink-0', !object.locked && WHILE_USED)}>
        <button type="button" aria-label={`${object.locked ? 'Unlock' : 'Lock'} ${mesh.name}`} aria-pressed={object.locked} title={object.locked ? 'Locked: tools cannot change it' : 'Lock against changes'} onClick={(e) => { e.stopPropagation(); void setLocked(mesh.id, !object.locked); }} className={clsx('flex size-5 items-center justify-center rounded-sm hover:text-text', object.locked ? 'text-warn' : 'text-faint')}>
          {object.locked ? <Lock size={13} /> : <LockOpen size={13} />}
        </button>
      </span>
      <RowMenu label={`Actions for ${mesh.name}`} items={items} />
      {simulated && <Tooltip title="Simulated" description="Changed or created by a surgical step. This is not the patient’s anatomy."><span className="size-1.5 shrink-0 rounded-full bg-sim" aria-label="Simulated" /></Tooltip>}
      {isEstimated(mesh.id, object) && <Tooltip title="Estimated" description={`${!source || source.id === mesh.id ? 'Inferred' : `Made from “${source.name}”, which was inferred`} from an atlas or a geometric rule, not directly seen in the images.`}><span className="shrink-0 text-[11px] text-warn">est.</span></Tooltip>}
      {note && <Tooltip title={note.title} description={note.description}><AlertCircle size={13} className="shrink-0 text-warn" aria-label={note.label} /></Tooltip>}
      {failed ? (
        <LoadAgain name={mesh.name} title="Surface not loaded" reason={failed} onClick={() => requestSurface(object, true)} />
      ) : object.visible && (!surface || surface.preview) ? <Loader2 size={12} className="shrink-0 animate-[np-spin_900ms_linear_infinite] text-faint" aria-label="Loading" /> : null}
      {/* Last in every row, so that it never moves under the pointer */}
      <input
        type="range" min={0.05} max={1} step={0.01} value={object.opacity} aria-label={`Opacity of ${mesh.name}`} title={`Opacity ${Math.round(object.opacity * 100)}%`}
        onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => { e.stopPropagation(); setObject(mesh.id, { opacity: object.opacity > 0.99 ? 0.3 : 1 }, 'Change opacity'); }}
        onChange={(e) => setObject(mesh.id, { opacity: Number(e.target.value) }, 'Change opacity')}
        className="h-1 w-12 shrink-0 cursor-ew-resize accent-[var(--dim)]"
      />
    </Row>
  </>);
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
  const choose = () => setView({ selectedTrajectory: selected ? null : t.id });
  return (
    <Row selected={selected} onClick={choose}>
      <EyeButton on={t.visible} name={t.name} onChange={() => updateTrajectory(t.id, { visible: !t.visible }, t.visible ? 'Hide trajectory' : 'Show trajectory', false)} />
      <span onClick={(e) => e.stopPropagation()} className="flex items-center px-0.5"><ColorPicker value={t.color} label={`Color of ${t.name}`} onChange={(color) => updateTrajectory(t.id, { color }, 'Change color')} /></span>
      <EditableName value={t.name} editing={editing} onEditing={setEditing} onChange={(name) => updateTrajectory(t.id, { name }, 'Rename trajectory', false)} pressed={selected} onPress={choose} />
      <RowMenu label={`Actions for ${t.name}`} items={[
        { label: 'Look along the path', onSelect: () => lookAlong(t) },
        { label: 'Preferred approach', checked: t.preferred, onSelect: () => preferTrajectory(t.id) },
        { label: 'Rename', onSelect: () => setTimeout(() => setEditing(true), 30) },
        { label: 'Duplicate', onSelect: () => changeStage('Duplicate trajectory', (s) => ({ ...s, trajectories: [...s.trajectories, { ...t, id: crypto.randomUUID().replaceAll('-', ''), name: `${t.name} (copy)`, preferred: false }] })) },
        { kind: 'separator' },
        { label: 'Delete', danger: true, onSelect: () => removeTrajectory(t.id) },
      ]} />
      {t.preferred && <Star size={13} className="shrink-0 fill-current text-warn" aria-label="Preferred" />}
      <span className="num shrink-0 text-[11px] text-dim">{pathLength(t.points).toFixed(0)} mm</span>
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
  const place = tractNote(tract);
  return (
    <Row>
      <EyeButton on={state.visible} name={tract.name} onChange={() => setTractView(tract.id, { visible: !state.visible })} />
      <span className="mx-0.5 size-3.5 shrink-0 rounded-[3px]" style={{ background: state.directional ? 'conic-gradient(#e66, #6c6, #66e, #e66)' : tract.color }} />
      <span className="min-w-0 flex-1 truncate" title={`${tract.streamline_count} streamlines`}>{tract.name}</span>
      <RowMenu label={`Actions for ${tract.name}`} items={[
        { label: 'Color by direction', checked: state.directional, onSelect: () => setTractView(tract.id, { directional: !state.directional }) },
        { label: 'Show through solid structures', checked: state.xray, onSelect: () => setTractView(tract.id, { xray: !state.xray }) },
      ]} />
      {place && <Tooltip title={place.title} description={place.description}><AlertCircle size={13} className="shrink-0 text-warn" aria-label={place.label} /></Tooltip>}
      {error && <LoadAgain name={tract.name} title="Tract not loaded" reason={error} onClick={() => loadTract(tract)} />}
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
  const choose = () => setView({ selectedMeasurement: selected ? null : m.id, ...(m.points.length ? { cursor: m.points[0] } : {}) });
  return (
    <Row selected={selected} onClick={choose}>
      <span className={clsx('size-1.5 shrink-0 rounded-full', m.basis === 'simulated' ? 'bg-sim' : 'bg-accent')} title={m.basis === 'simulated' ? 'Measured on simulated geometry' : 'Measured on original anatomy'} />
      <EditableName value={m.label || MEASURE_NAMES[m.type]} editing={editing} onEditing={setEditing} onChange={(label) => changeStage('Rename measurement', (s) => ({ ...s, measurements: s.measurements.map((x) => (x.id === m.id ? { ...x, label } : x)) }))} pressed={selected} onPress={choose} />
      <RowMenu label="Measurement actions" items={[{ label: 'Rename', onSelect: () => setTimeout(() => setEditing(true), 30) }, { label: 'Delete', danger: true, onSelect: remove }]} />
      <span className="num shrink-0 text-xs">{formatMeasure(m.value, m.unit)}</span>
    </Row>
  );
}
function NoteRow({ note }: { note: Annotation }) {
  const [editing, setEditing] = useState(false);
  const show = () => setView({ cursor: note.point });
  return (
    <Row onClick={show}>
      <span className="size-1.5 shrink-0 rounded-full" style={{ background: note.color }} />
      <EditableName value={note.text} editing={editing} onEditing={setEditing} onChange={(text) => changeStage('Edit note', (s) => ({ ...s, annotations: s.annotations.map((x) => (x.id === note.id ? { ...x, text } : x)) }))} onPress={show} />
      <RowMenu label="Note actions" items={[
        { label: 'Edit', onSelect: () => setTimeout(() => setEditing(true), 30) },
        { label: 'Delete', danger: true, onSelect: () => changeStage('Delete note', (s) => ({ ...s, annotations: s.annotations.filter((x) => x.id !== note.id) })) },
      ]} />
    </Row>
  );
}

