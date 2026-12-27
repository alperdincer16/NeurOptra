'use client';
/** Properties of the selected path: geometry, corridor or implant, and what it comes close to. */
import clsx from 'clsx';
import { Crosshair, Star, Trash2 } from 'lucide-react';
import { useMemo } from 'react';
import { Banner, Button, IconButton, NumberField, Section, SelectField, Slider, Spinner, TextArea, Tooltip } from '@/components/ui';
import type { Implant, Trajectory, Vec3 } from '@/lib/api/types';
import { formatMm } from '@/lib/format';
import { centroid, dist, formatPoint } from '@/lib/vec';
import { useAnalysis, type Clearance } from '../state/analysis';
import { tissueOf } from '../state/anatomy';
import { useCase, findMesh } from '../state/case';
import { currentStage, usePlan } from '../state/plan';
import { removeTrajectory, updateTrajectory } from '../state/objects';
import { options, setOptions, useOptions } from '../state/tool-options';
import { setView, useView, view } from '../state/view';
import { addBend, fitImplant, straighten } from '../tools/trajectory';
import { chooseTool } from '../tools/choose';
import { session } from '../session';
import { endoscope, lookAlong, microscope } from '../views/look';

/** Middle of the tumor surface in this step, as a starting point for the target. */
export function tumorCenter(): Vec3 | null {
  const object = currentStage().objects.find((o) => tissueOf(findMesh(o.mesh_id)?.structure ?? '') === 'tumor');
  const sphere = object && session().meshes.peek(object.version_id)?.gpu.sphere;
  return sphere ? sphere.center : null;
}

export function TrajectoryPanel({ trajectory: t }: { trajectory: Trajectory }) {
  const analysis = useAnalysis((s) => s.results[t.id]);
  const readOnly = useCase((s) => s.readOnly);
  const acpc = usePlan((s) => s.document.data.acpc);
  const tool = useView((s) => s.tool);
  const straight = t.points.length === 2;
  const setPoint = (index: number, point: Vec3) => updateTrajectory(t.id, { points: fitImplant({ points: t.points.with(index, point), implant: t.implant }) }, index ? 'Move target' : 'Move entry', false);
  const center = tumorCenter();
  const editing = ['trajectory', 'screw', 'electrode'].includes(tool);
  const critical = analysis?.structures.filter((s) => s.critical && s.marginMm < 0) ?? [];
  return (
    <>
      <Section title={t.name} id="ws-trajectory" actions={
        <>
          <IconButton size="sm" label={t.preferred ? 'Preferred approach' : 'Mark as preferred'} active={t.preferred} onClick={() => updateTrajectory(t.id, { preferred: !t.preferred }, 'Preferred approach', false)}><Star size={14} className={clsx(t.preferred && 'fill-current')} /></IconButton>
          <IconButton size="sm" label="Delete trajectory" onClick={() => removeTrajectory(t.id)}><Trash2 size={14} /></IconButton>
        </>
      }>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[13px]">
          <dt className="text-dim">Length</dt>
          <dd className="num text-right">{analysis ? formatMm(analysis.lengthMm) : '–'}</dd>
          <dt className="text-dim"><Tooltip title="Angle to the anatomical planes" description="Between the line from entry to target and the sagittal, coronal and axial plane."><span className="underline decoration-line-strong decoration-dotted underline-offset-2">Angles S / C / A</span></Tooltip></dt>
          <dd className="num text-right">{analysis ? `${analysis.angles.sagittal.toFixed(0)}° / ${analysis.angles.coronal.toFixed(0)}° / ${analysis.angles.axial.toFixed(0)}°` : '–'}</dd>
          {!straight && <><dt className="text-dim">Sharpest bend</dt><dd className="num text-right">{analysis?.bendDeg.toFixed(0)}°</dd></>}
        </dl>
        <div className="mt-3 space-y-1.5">
          {t.points.map((point, i) => (
            <div key={i} className="flex h-7 items-center gap-2 text-[13px]">
              <span className="w-12 text-dim">{i === 0 ? 'Entry' : i === t.points.length - 1 ? 'Target' : `Bend ${i}`}</span>
              <button type="button" onClick={() => setView({ cursor: point })} className="num min-w-0 flex-1 truncate text-left text-xs hover:text-accent" title="Show in all panes">{formatPoint(point)}</button>
              {!readOnly && <IconButton size="sm" label="Set to the crosshair" onClick={() => setPoint(i, view().cursor)}><Crosshair size={13} /></IconButton>}
            </div>
          ))}
        </div>
        {!readOnly && (
          <div className="mt-2 flex flex-wrap gap-1.5">
            <Button size="sm" variant={editing ? 'primary' : 'secondary'} onClick={() => chooseTool(editing ? 'navigate' : t.purpose === 'surgical' ? 'trajectory' : t.purpose)}>{editing ? 'Done' : 'Move points'}</Button>
            {center && t.purpose === 'surgical' && <Button size="sm" onClick={() => setPoint(t.points.length - 1, center)}>Target tumor center</Button>}
            {t.purpose !== 'screw' && <Button size="sm" onClick={() => addBend(t)}>Add bend</Button>}
            {!straight && <Button size="sm" onClick={() => straighten(t)}>Straighten</Button>}
          </div>
        )}
        {acpc && <AcPcCoordinates point={t.points[t.points.length - 1]} acpc={acpc} />}
      </Section>

      {t.implant ? <ImplantSection trajectory={t} implant={t.implant} readOnly={readOnly} /> : <CorridorSection trajectory={t} readOnly={readOnly} />}

      <Section title="Nearby structures" id="ws-clearance" actions={analysis?.status === 'running' ? <Spinner size={13} label="Calculating" /> : undefined}>
        {critical.length > 0 && <div className="mb-2"><Banner tone="danger" title={`Conflict with ${critical.length === 1 ? critical[0].name.toLowerCase() : `${critical.length} critical structures`}`}>The path or its corridor cuts into a structure marked as critical.</Banner></div>}
        {analysis?.status === 'error' && <Banner tone="warn">{analysis.error}</Banner>}
        {analysis?.structures.length ? <ClearanceTable rows={analysis.structures} /> : analysis?.status === 'ready' ? <p className="text-[13px] text-dim">No visible structures to compare with.</p> : null}
        <p className="mt-2 text-xs text-faint">Shortest distance from the edge of the corridor to each surface. Geometry only: brain shift and image accuracy are not included.</p>
      </Section>

      <Section title="Views along the path" id="ws-scopes"><Scopes trajectory={t} /></Section>
      <Section title="Notes" id="ws-trajectory-notes" defaultOpen={!!t.notes}>
        <TextArea label="" aria-label="Notes" rows={3} value={t.notes} disabled={readOnly} placeholder="Why this path, what to watch for" onChange={(e) => updateTrajectory(t.id, { notes: e.target.value }, 'Edit notes')} />
      </Section>
    </>
  );
}

function ClearanceTable({ rows }: { rows: Clearance[] }) {
  return (
    <table className="w-full text-[13px]">
      <thead className="text-left text-xs text-dim"><tr><th className="pb-1 font-normal">Structure</th><th className="pb-1 text-right font-normal">Inside</th><th className="pb-1 text-right font-normal">Margin</th></tr></thead>
      <tbody>
        {rows.map((r) => {
          const inside = r.inside.reduce((sum, s) => sum + s.toMm - s.fromMm, 0);
          const tone = !r.critical ? '' : r.marginMm < 0 ? 'text-danger' : r.marginMm < 5 ? 'text-warn' : 'text-ok';
          return (
            <tr key={r.id} className="border-t border-line hover:bg-raised">
              <td className="max-w-0 py-1 pr-2">
                <button type="button" className="flex w-full items-center gap-1.5 text-left" onClick={() => setView({ cursor: r.onStructure })} title="Show the closest point">
                  <span className="size-2 shrink-0 rounded-full" style={{ background: r.color }} />
                  <span className={clsx('truncate', r.critical && 'font-medium')}>{r.name}</span>
                </button>
              </td>
              <td className="num py-1 text-right text-dim">{r.crossing ? `${r.crossing.count} fibers` : inside ? `${inside.toFixed(1)}` : r.open ? 'open' : ''}</td>
              <td className={clsx('num py-1 text-right', tone)}>{r.inside.length ? 'crosses' : `${r.marginMm.toFixed(1)}`}</td>
            </tr>
          );
        })}
      </tbody>
      <caption className="caption-bottom pt-1 text-left text-xs text-faint">Values in mm. Critical structures are in bold.</caption>
    </table>
  );
}

function CorridorSection({ trajectory: t, readOnly }: { trajectory: Trajectory; readOnly: boolean }) {
  const { corridor } = t;
  const set = (change: Partial<Trajectory['corridor']>) => updateTrajectory(t.id, { corridor: { ...corridor, ...change } }, 'Change corridor');
  return (
    <Section title="Corridor" id="ws-corridor">
      <SelectField small value={corridor.shape} disabled={readOnly} ariaLabel="Shape of the corridor" onChange={(shape) => set({ shape: shape as Trajectory['corridor']['shape'] })} options={[{ value: 'none', label: 'Line only' }, { value: 'cylinder', label: 'Cylinder (tube)' }, { value: 'cone', label: 'Cone (microsurgical)' }]} />
      {corridor.shape !== 'none' && (
        <div className="mt-3 space-y-3">
          <Slider label={corridor.shape === 'cone' ? 'Diameter at entry' : 'Diameter'} value={corridor.entry_radius_mm * 2} min={2} max={60} step={0.5} format={(v) => `${v} mm`} onChange={(v) => set({ entry_radius_mm: v / 2 })} />
          {corridor.shape === 'cone' && <Slider label="Diameter at target" value={corridor.target_radius_mm * 2} min={1} max={60} step={0.5} format={(v) => `${v} mm`} onChange={(v) => set({ target_radius_mm: v / 2 })} />}
        </div>
      )}
    </Section>
  );
}

const SCREWS = [[4.5, 30], [5.5, 40], [6.5, 45], [7.5, 50]];
function ImplantSection({ trajectory: t, implant, readOnly }: { trajectory: Trajectory; implant: Implant; readOnly: boolean }) {
  const set = (change: Partial<Implant>) => {
    const next = { ...implant, ...change } as Implant;
    updateTrajectory(t.id, { implant: next, points: fitImplant({ points: t.points, implant: next }) }, 'Change implant');
    if (next.kind === 'screw') setOptions('screw', { diameterMm: next.diameter_mm, lengthMm: next.length_mm });
  };
  const row = 'flex items-center justify-between gap-3 text-[13px]';
  return (
    <Section title={implant.kind === 'screw' ? 'Screw' : 'Electrode'} id="ws-implant">
      <div className="space-y-2">
        {implant.kind === 'screw' && (
          <SelectField small ariaLabel="Common sizes" value={`${implant.diameter_mm}x${implant.length_mm}`} disabled={readOnly} onChange={(v) => { const [d, l] = v.split('x').map(Number); set({ diameter_mm: d, length_mm: l }); }}
            options={[...(SCREWS.some(([d, l]) => d === implant.diameter_mm && l === implant.length_mm) ? [] : [[implant.diameter_mm, implant.length_mm]]), ...SCREWS].map(([d, l]) => ({ value: `${d}x${l}`, label: `${d} × ${l} mm` }))} />
        )}
        <label className={row}><span className="text-dim">Diameter</span><NumberField value={implant.diameter_mm} min={0.5} max={12} step={0.1} decimals={2} unit="mm" ariaLabel="Diameter" onChange={(v) => set({ diameter_mm: v })} /></label>
        {implant.kind === 'screw' ? (
          <label className={row}><span className="text-dim">Length</span><NumberField value={implant.length_mm} min={10} max={120} step={1} decimals={0} unit="mm" ariaLabel="Length" onChange={(v) => set({ length_mm: v })} /></label>
        ) : (
          <>
            <label className={row}><span className="text-dim">Contacts</span><NumberField value={implant.contacts} min={1} max={18} step={1} decimals={0} ariaLabel="Number of contacts" onChange={(v) => set({ contacts: Math.round(v) })} /></label>
            <label className={row}><span className="text-dim">Contact length</span><NumberField value={implant.contact_length_mm} min={0.5} max={10} step={0.5} decimals={1} unit="mm" ariaLabel="Contact length" onChange={(v) => set({ contact_length_mm: v })} /></label>
            <label className={row}><span className="text-dim">Gap between contacts</span><NumberField value={implant.contact_spacing_mm} min={0} max={10} step={0.5} decimals={1} unit="mm" ariaLabel="Gap between contacts" onChange={(v) => set({ contact_spacing_mm: v })} /></label>
          </>
        )}
      </div>
      {implant.kind === 'screw' && <ScrewCheck trajectory={t} />}
    </Section>
  );
}

/** Whether the screw stays in bone and out of the canal, from the clearance analysis. */
function ScrewCheck({ trajectory }: { trajectory: Trajectory }) {
  const analysis = useAnalysis((s) => s.results[trajectory.id]);
  const structures = useCase((s) => s.meshes);
  if (!analysis || analysis.status !== 'ready') return null;
  const bone = analysis.structures.filter((c) => tissueOf(structures.find((m) => m.id === c.id)?.structure ?? '') === 'bone');
  const canal = analysis.structures.filter((c) => /canal|cord|nerve|dura/.test(structures.find((m) => m.id === c.id)?.structure ?? ''));
  const inBone = Math.max(0, ...bone.map((c) => c.inside.reduce((sum, s) => sum + s.toMm - s.fromMm, 0)));
  const nearest = canal.sort((a, b) => a.marginMm - b.marginMm)[0];
  const breach = nearest && nearest.marginMm < 0;
  return (
    <div className="mt-3 space-y-1 text-[13px]">
      {breach ? <Banner tone="danger" title="Breach">The screw enters {nearest.name.toLowerCase()} by {Math.abs(nearest.marginMm).toFixed(1)} mm.</Banner>
        : nearest ? <Banner tone={nearest.marginMm < 2 ? 'warn' : 'ok'}>{nearest.marginMm.toFixed(1)} mm to {nearest.name.toLowerCase()}.</Banner>
        : <Banner tone="info">Without a spinal canal or cord surface, a breach cannot be checked.</Banner>}
      <p className="text-dim">Axis in bone: <span className="num text-text">{inBone.toFixed(1)} of {analysis.lengthMm.toFixed(1)} mm</span></p>
    </div>
  );
}

function Scopes({ trajectory: t }: { trajectory: Trajectory }) {
  const { viewScope, workingMm, fieldMm, depthMm, scopeAngle, scopeRotation } = useOptions((s) => s.trajectory);
  const length = useMemo(() => t.points.slice(1).reduce((sum, p, i) => sum + dist(p, t.points[i]), 0), [t.points]);
  const look = (change: Partial<ReturnType<typeof options>['trajectory']> = {}) => {
    setOptions('trajectory', change);
    const o = options().trajectory;
    if (o.viewScope === 'microscope') microscope(t, { workingDistanceMm: o.workingMm, fieldMm: o.fieldMm });
    else endoscope(t, { depthMm: Math.min(length - 1, o.depthMm), angleDeg: o.scopeAngle, rotationDeg: o.scopeRotation, fovDeg: 80 });
  };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-1.5">
        <Button size="sm" onClick={() => lookAlong(t)}>Probe’s eye</Button>
        <Button size="sm" onClick={() => look({ viewScope: 'microscope' })}>Microscope</Button>
        <Button size="sm" onClick={() => look({ viewScope: 'endoscope' })}>Endoscope</Button>
      </div>
      {viewScope === 'microscope' ? (
        <>
          <Slider label="Working distance" value={workingMm} min={200} max={600} step={10} format={(v) => `${v} mm`} onChange={(v) => look({ workingMm: v })} />
          <Slider label="Field of view" value={fieldMm} min={15} max={160} step={1} format={(v) => `${v} mm`} onChange={(v) => look({ fieldMm: v })} />
        </>
      ) : (
        <>
          <Slider label="Depth of the tip" value={Math.min(length, depthMm)} min={0} max={Math.max(1, length)} step={0.5} format={(v) => `${v.toFixed(1)} mm`} onChange={(v) => look({ depthMm: v })} />
          <Slider label="Viewing angle" value={scopeAngle} min={0} max={70} step={5} format={(v) => `${v}°`} onChange={(v) => look({ scopeAngle: v })} />
          <Slider label="Rotation" value={scopeRotation} min={0} max={360} step={5} format={(v) => `${v}°`} onChange={(v) => look({ scopeRotation: v })} />
        </>
      )}
      <p className="text-xs text-faint">Hidden layers are not cut away automatically. Open them first, or hide them.</p>
    </div>
  );
}

/** Position relative to the middle of the line between anterior and posterior commissure. */
function AcPcCoordinates({ point, acpc }: { point: Vec3; acpc: { ac: Vec3; pc: Vec3; midline: Vec3 } }) {
  const c = acpcCoordinates(point, acpc);
  return (
    <p className="mt-3 text-[13px] text-dim">
      Target from the midcommissural point:{' '}
      <span className="num text-text">{Math.abs(c.lateral).toFixed(1)} {c.lateral > 0 ? 'R' : 'L'}, {Math.abs(c.anterior).toFixed(1)} {c.anterior > 0 ? 'A' : 'P'}, {Math.abs(c.superior).toFixed(1)} {c.superior > 0 ? 'S' : 'I'}</span>
    </p>
  );
}
export function acpcCoordinates(point: Vec3, { ac, pc, midline }: { ac: Vec3; pc: Vec3; midline: Vec3 }): { lateral: number; anterior: number; superior: number } {
  const unit = (v: Vec3): Vec3 => { const l = Math.hypot(...v) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
  const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const anterior = unit(minus(ac, pc));
  // World axes are right, anterior, superior: the normal of the midsagittal plane points to the right.
  let right = unit(cross(anterior, minus(midline, pc)));
  if (right[0] < 0) right = [-right[0], -right[1], -right[2]];
  const superior = cross(right, anterior);
  const d = minus(point, centroid([ac, pc]));
  return { lateral: dot(d, right), anterior: dot(d, anterior), superior: dot(d, superior) };
}
