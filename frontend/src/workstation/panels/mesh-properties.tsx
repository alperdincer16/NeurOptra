'use client';
/** The selected structure: where it comes from, its size, its look, its versions, and tools to repair it. */
import clsx from 'clsx';
import { Boxes, Focus, Lock, LockOpen, Undo2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Badge, Banner, Button, ColorPicker, Datum, IconButton, KindBadge, MethodBadge, NumberField, ReviewBadge, Section, SelectField, Segmented, Slider, Spinner, Switch, Tooltip } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Mesh, MeshVersion, StageObject } from '@/lib/api/types';
import { formatArea, formatCount, formatDateTime, formatMm, formatVolume } from '@/lib/format';
import { isIdentity } from '@/lib/vec';
import { useMeshes } from '../hooks';
import { materialOf } from '../state/anatomy';
import { putMesh, useCase } from '../state/case';
import { useEdit } from '../state/edit';
import { commitFold, previewFold } from '../state/flaps';
import { compareWith, checkQuality, fromVersion, heatScale, showHeat, TOLERANCE_MM, useMeasures, useSize, type Size } from '../state/measures';
import {
  closeMesh, combineMeshes, deleteRegion, extrudeRegion, fillMeshHoles, findings, flipNormals, mergeMeshes, remeshMesh, repairMesh, resetToReconstruction, restoreVersion, separateParts, separateRegion, simplifyMesh, smoothMesh,
  subdivideMesh, surfaceToMask, thickenMesh, type BooleanKind,
} from '../state/mesh-tools';
import { baseVersion, meshOptions, useBusy } from '../state/operations';
import { focusOn, setObject, toggleIsolate } from '../state/objects';
import { changeData, isSimulated, localVersions, usePlan, useStage } from '../state/plan';
import { referencedIds } from '../state/plan-data';
import { setView, useView } from '../state/view';
import { resetTransform } from '../tools/edit';
import { chooseMode } from '../tools/choose';
import { Note, Pair } from './tool-settings';

export function MeshProperties({ mesh, object }: { mesh: Mesh; object: StageObject }) {
  const mode = useView((s) => s.mode);
  const readOnly = useCase((s) => s.readOnly);
  return (
    <>
      <Overview mesh={mesh} object={object} readOnly={readOnly} />
      {object.flap && !readOnly && <FlapSection object={object} />}
      {mode === 'edit' && !readOnly && !object.locked && <RegionTools />}
      {mode === 'edit' && !readOnly && !object.locked && <RepairTools object={object} />}
      {mode === 'edit' && !readOnly && !object.locked && <CombineTools mesh={mesh} />}
      <Versions mesh={mesh} object={object} readOnly={readOnly} />
    </>
  );
}

// ----------------------------------------------------------------- overview

const signed = (value: number, digits: number) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value).toFixed(digits)}`;
function Overview({ mesh, object, readOnly }: { mesh: Mesh; object: StageObject; readOnly: boolean }) {
  const meshes = useMeshes();
  const isolated = useView((s) => s.isolated?.includes(mesh.id) ?? false);
  const critical = usePlan((s) => s.document.data.critical_mesh_ids.includes(mesh.id));
  const size = useSize(object);
  // Until it is stored, a version made here is known only to this session.
  const simulated = usePlan(() => isSimulated(object));
  const kind: MeshVersion['kind'] = simulated ? 'simulated' : object.version_id === mesh.original_version.id ? 'original' : 'edited';
  const error = meshes.error(object.version_id);
  const material = object.material ?? materialOf(mesh.structure);
  const original = mesh.origin === 'simulation' ? null : fromVersion(mesh.original_version);
  const set = (change: Partial<StageObject>, label: string) => setObject(mesh.id, change, label);
  return (
    <Section title={mesh.name} id="ws-structure" actions={
      <>
        <IconButton size="sm" label={isolated ? 'Show the others again' : 'Isolate'} description="Shows only this structure." active={isolated} onClick={() => toggleIsolate(mesh.id)}><Boxes size={14} /></IconButton>
        <IconButton size="sm" label="Bring into view" onClick={() => focusOn(mesh.id)}><Focus size={14} /></IconButton>
        {!readOnly && <IconButton size="sm" label={object.locked ? 'Unlock' : 'Lock'} description="Locked structures cannot be changed by any tool." active={object.locked} onClick={() => set({ locked: !object.locked }, object.locked ? 'Unlock' : 'Lock')}>{object.locked ? <Lock size={14} /> : <LockOpen size={14} />}</IconButton>}
      </>
    }>
      <div className="mb-2 flex flex-wrap gap-1.5">
        <KindBadge kind={kind} origin={mesh.origin} />
        {mesh.origin !== 'simulation' && mesh.source_method && <MethodBadge method={mesh.source_method} />}
        {mesh.origin !== 'simulation' && mesh.review_status && <ReviewBadge status={mesh.review_status} />}
      </div>
      {mesh.outdated && <div className="mb-2"><Banner tone="warn" title="Older than its segmentation" action={<Button size="sm" onClick={() => { chooseMode('segment'); setView({ selectedSegmentation: mesh.segmentation_id }); }}>Open mask</Button>}>The mask was changed after this surface was made. Create the surface again to bring both together.</Banner></div>}
      {error && <div className="mb-2"><Banner tone="danger" title="Surface not loaded">{error}</Banner></div>}
      <SizeTable now={size} original={original} simulated={simulated} />
      {!isIdentity(object.transform) && <Datum label="Position"><span className="text-sim">moved</span></Datum>}
      {(simulated || !isIdentity(object.transform)) && mesh.origin !== 'simulation' && !readOnly && (
        <Button size="sm" className="mt-1.5" icon={<Undo2 size={13} />} onClick={() => resetToReconstruction(mesh.id)}>Back to the patient’s anatomy</Button>
      )}
      {mesh.origin === 'simulation' && !isIdentity(object.transform) && !readOnly && <Button size="sm" className="mt-1.5" icon={<Undo2 size={13} />} onClick={() => resetTransform(mesh.id)}>Put back in place</Button>}

      <div className="mt-3 space-y-2.5 border-t border-line pt-3">
        <Pair label="Color"><ColorPicker label={`Color of ${mesh.name}`} value={object.color} onChange={(color) => set({ color }, 'Color')} /></Pair>
        <Slider label="Opacity" value={object.opacity} min={0} max={1} step={0.01} format={(v) => `${Math.round(v * 100)}%`} onChange={(opacity) => set({ opacity }, 'Opacity')} />
        <Pair label="Material">
          <SelectField small className="w-32" ariaLabel="Material" value={material} onChange={(v) => set({ material: v as StageObject['material'] }, 'Material')} options={[{ value: 'tissue', label: 'Tissue' }, { value: 'bone', label: 'Bone' }, { value: 'matte', label: 'Matte' }, { value: 'glossy', label: 'Glossy' }]} />
        </Pair>
        <Switch label="Wireframe" checked={object.wireframe} onChange={(wireframe) => set({ wireframe }, 'Wireframe')} />
        <Switch label="Critical structure" description="Paths warn about it, and the distance of tumor and cavity to it is measured, also while it is hidden" checked={critical} disabled={readOnly} onChange={(on) => changeData(on ? 'Mark as critical' : 'Not critical', (data) => ({ ...data, critical_mesh_ids: on ? [...data.critical_mesh_ids, mesh.id] : data.critical_mesh_ids.filter((id) => id !== mesh.id) }))} />
      </div>
    </Section>
  );
}
/** Original and current values stay in separate columns. */
function SizeTable({ now, original, simulated }: { now: Size | null; original: Size | null; simulated: boolean }) {
  const row = (label: string, a: number | null | undefined, b: number | null | undefined, format: (v: number | null) => string, unit: number, digits: number) => (
    <tr className="border-t border-line">
      <th scope="row" className="py-1 text-left font-normal text-dim">{label}</th>
      {original && <td className="num py-1 text-right text-xs">{a === undefined ? '–' : format(a)}</td>}
      <td className="num py-1 text-right text-xs">{b === undefined ? <span className="text-faint">…</span> : format(b)}</td>
      {original && <td className="num py-1 pl-2 text-right text-xs text-dim">{typeof a === 'number' && typeof b === 'number' && Math.abs(b - a) / unit >= 0.5 * 10 ** -digits ? signed((b - a) / unit, digits) : ''}</td>}
    </tr>
  );
  return (
    <table className="w-full text-[13px]">
      <thead className="text-xs text-dim">
        <tr><th />{original && <th className="pb-1 text-right font-normal">Original</th>}<th className={clsx('pb-1 text-right font-normal', simulated && 'text-sim')}>{simulated ? 'Simulated' : 'Now'}</th>{original && <th className="pb-1 text-right font-normal">Change</th>}</tr>
      </thead>
      <tbody>
        {row('Volume', original?.volumeMm3, now?.volumeMm3, formatVolume, 1000, 2)}
        {row('Surface', original?.areaMm2, now?.areaMm2, (v) => (v === null ? '–' : formatArea(v)), 100, 1)}
      </tbody>
    </table>
  );
}

function FlapSection({ object }: { object: StageObject }) {
  const flap = object.flap!;
  const [draft, setDraft] = useState<{ angle_deg: number; bend_radius_mm: number } | null>(null);
  const shown = draft ?? flap;
  const slide = (change: Partial<typeof shown>) => {
    const next = { angle_deg: shown.angle_deg, bend_radius_mm: shown.bend_radius_mm, ...change };
    setDraft(next);
    previewFold(object.mesh_id, next);
  };
  const keep = () => {
    // A position chosen while this one is being kept stays on the slider.
    if (draft) void commitFold(object.mesh_id, draft).finally(() => setDraft((now) => (now === draft ? null : now)));
  };
  return (
    <Section title="Flap" id="ws-flap">
      <div className="space-y-3">
        <Slider label="Turned back by" value={shown.angle_deg} min={0} max={180} step={1} format={(v) => `${Math.round(v)}°`} onChange={(angle_deg) => slide({ angle_deg })} onCommit={keep} />
        <Slider label="Bend radius at the base" value={shown.bend_radius_mm} min={1} max={40} step={0.5} format={formatMm} onChange={(bend_radius_mm) => slide({ bend_radius_mm })} onCommit={keep} />
        <Note>Rolled about its base without stretching. Tissue elasticity is not simulated.</Note>
      </div>
    </Section>
  );
}

// ------------------------------------------------------------------ editing

function RegionTools() {
  const count = useEdit((s) => s.selection?.elements.length ?? 0);
  const working = useBusy((s) => !!s.label);
  const [mm, setMm] = useState(2);
  if (!count) return null;
  return (
    <Section title="Selected region" id="ws-region">
      <div className="space-y-2">
        <div className="flex items-center gap-1.5">
          <span className="flex-1 text-[13px] text-dim">Extrude</span>
          <NumberField className="w-24" ariaLabel="Distance" value={mm} min={-50} max={50} step={0.5} unit="mm" onChange={setMm} />
          <Button size="sm" disabled={working || !mm} onClick={() => void extrudeRegion(mm)}>Extrude</Button>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" disabled={working} onClick={() => void separateRegion()}>Make separate structure</Button>
          <Button size="sm" disabled={working} onClick={() => void deleteRegion()}>Delete triangles</Button>
        </div>
        <Note>Smooth, remesh, subdivide and fill holes below also work on this region only.</Note>
      </div>
    </Section>
  );
}

function RepairTools({ object }: { object: StageObject }) {
  const quality = useMeasures((s) => s.quality[object.version_id]);
  const triangles = useMeshes().exact(object.version_id)?.indices.length ?? 0;
  const working = useBusy((s) => !!s.label);
  const [checking, setChecking] = useState(false);
  const [smooth, setSmooth] = useState({ method: 'taubin' as 'taubin' | 'laplacian', iterations: 10, strength: 0.5 });
  const [tolerance, setTolerance] = useState(0.1);
  const [edge, setEdge] = useState(1.5);
  const [holes, setHoles] = useState(30);
  const [voxel, setVoxel] = useState(0.8);
  const [thickness, setThickness] = useState(1);
  const line = 'flex items-center gap-1.5 text-[13px]';
  const run = (action: () => Promise<void>, label: string, variant?: 'primary') => <Button size="sm" variant={variant} disabled={working} onClick={() => void action()}>{label}</Button>;
  return (
    <Section title="Repair and optimize" id="ws-repair">
      <div className="space-y-3">
        <div>
          <div className={line}>
            <span className="flex-1 text-dim">{formatCount(triangles / 3)} triangles</span>
            <Button size="sm" loading={checking} onClick={() => { setChecking(true); void checkQuality(object.version_id).catch(() => undefined).finally(() => setChecking(false)); }}>Check surface</Button>
          </div>
          {quality && (
            <ul className="mt-2 space-y-1 text-[13px]">
              {findings(quality).map((f) => <li key={f.text} className="flex items-center gap-2"><Badge tone={f.tone}>{f.tone === 'ok' ? 'Good' : f.tone === 'warn' ? 'Note' : 'Defect'}</Badge>{f.text}</li>)}
              <li className="text-xs text-dim">{quality.components} {quality.components === 1 ? 'part' : 'parts'}, mean edge {quality.edgeLengthMm.mean.toFixed(2)} mm, smallest angle {quality.minAngleDeg.toFixed(0)}°</li>
            </ul>
          )}
        </div>

        <div className="space-y-1.5 border-t border-line pt-3">
          <div className={line}>
            <Tooltip title="Repair" description="Joins duplicate vertices, removes broken triangles, fixes their direction and splits non-manifold spots. Holes up to the given circumference are closed."><span className="flex-1 text-dim underline decoration-line-strong decoration-dotted underline-offset-2">Repair, holes up to</span></Tooltip>
            <NumberField className="w-24" ariaLabel="Largest hole" value={holes} min={0} max={1000} step={5} decimals={0} unit="mm" onChange={setHoles} />
            {run(() => repairMesh({ holesMm: holes, fragmentsMm3: 0 }), 'Repair')}
          </div>
          <div className={line}><span className="flex-1 text-dim">Open edges</span>{run(fillMeshHoles, 'Fill holes')}</div>
          <div className={line}>
            <Tooltip title="Make watertight" description="Rebuilds the whole surface on a grid. For surfaces that cannot be repaired; fine detail below the grid size is lost."><span className="flex-1 text-dim underline decoration-line-strong decoration-dotted underline-offset-2">Rebuild closed</span></Tooltip>
            <NumberField className="w-24" ariaLabel="Grid size" value={voxel} min={0.2} max={5} step={0.1} unit="mm" onChange={setVoxel} />
            {run(() => closeMesh(voxel), 'Rebuild')}
          </div>
        </div>

        <div className="space-y-2 border-t border-line pt-3">
          <Segmented size="sm" ariaLabel="Smoothing method" className="flex w-full" value={smooth.method} onChange={(method) => setSmooth({ ...smooth, method })} options={[
            { value: 'taubin', label: 'Keeps volume', tooltip: 'Taubin smoothing', description: 'Removes steps without shrinking.' }, { value: 'laplacian', label: 'Stronger', tooltip: 'Laplacian smoothing', description: 'Smooths more, and shrinks the structure slightly.' },
          ]} />
          <Slider label="Passes" value={smooth.iterations} min={1} max={60} onChange={(iterations) => setSmooth({ ...smooth, iterations })} />
          <Slider label="Strength" value={smooth.strength} min={0.05} max={1} step={0.05} format={(v) => `${Math.round(v * 100)}%`} onChange={(strength) => setSmooth({ ...smooth, strength })} />
          {run(() => smoothMesh(smooth.method, smooth.iterations, smooth.strength), 'Smooth')}
        </div>

        <div className="space-y-1.5 border-t border-line pt-3">
          <div className={line}>
            <Tooltip title="Simplify" description="Removes triangles where the shape allows it. The surface never moves farther than this."><span className="flex-1 text-dim underline decoration-line-strong decoration-dotted underline-offset-2">Simplify within</span></Tooltip>
            <NumberField className="w-24" ariaLabel="Tolerance" value={tolerance} min={0.01} max={2} step={0.05} decimals={2} unit="mm" onChange={setTolerance} />
            {run(() => simplifyMesh({ toleranceMm: tolerance }), 'Simplify')}
          </div>
          <div className={line}>
            <span className="flex-1 text-dim">Even triangles of</span>
            <NumberField className="w-24" ariaLabel="Edge length" value={edge} min={0.2} max={10} step={0.1} unit="mm" onChange={setEdge} />
            {run(() => remeshMesh(edge), 'Remesh')}
          </div>
          <div className={line}><span className="flex-1 text-dim">Subdivide</span>{run(() => subdivideMesh('midpoint'), 'Same shape')}{run(() => subdivideMesh('loop'), 'Smoother')}</div>
          <div className={line}>
            <span className="flex-1 text-dim">Sheet to solid</span>
            <NumberField className="w-24" ariaLabel="Thickness" value={thickness} min={0.1} max={20} step={0.5} unit="mm" onChange={setThickness} />
            {run(() => thickenMesh(thickness), 'Thicken')}
          </div>
          <div className={line}><span className="flex-1 text-dim">Inside out</span>{run(flipNormals, 'Flip normals')}</div>
        </div>
        <Note>Each tool reports how far the surface moved, and warns above {TOLERANCE_MM} mm.</Note>
      </div>
    </Section>
  );
}

function CombineTools({ mesh }: { mesh: Mesh }) {
  const working = useBusy((s) => !!s.label);
  useStage(); // the list follows the step
  const others = meshOptions().filter((o) => o.id !== mesh.id);
  const [other, setOther] = useState<string | null>(null);
  const chosen = others.some((o) => o.id === other) ? other : null;
  const combine = (kind: BooleanKind, label: string, description: string) => (
    <Tooltip title={label} description={description}><Button size="sm" disabled={working || !chosen} onClick={() => void combineMeshes(chosen!, kind)}>{label}</Button></Tooltip>
  );
  return (
    <Section title="Separate and combine" id="ws-combine" defaultOpen={false}>
      <div className="space-y-2">
        <Button size="sm" disabled={working} onClick={() => void separateParts()}>Split into loose parts</Button>
        <SelectField small ariaLabel="Second structure" placeholder="Combine with…" value={chosen} onChange={setOther} options={others.map((o) => ({ value: o.id, label: o.name }))} />
        <div className="flex flex-wrap gap-1.5">
          {combine('union', 'Unite', 'One solid from both. The second structure stays as well.')}
          {combine('subtract', 'Subtract', 'Cuts the second structure out of this one.')}
          {combine('intersect', 'Intersect', 'Keeps only what both share.')}
          <Tooltip title="Merge" description="Puts both into one structure without joining their surfaces."><Button size="sm" disabled={working || !chosen} onClick={() => void mergeMeshes(chosen!)}>Merge</Button></Tooltip>
        </div>
        <Button size="sm" disabled={working} onClick={() => void surfaceToMask()}>Create mask from surface</Button>
      </div>
    </Section>
  );
}

// ----------------------------------------------------------------- versions

interface Row { id: string; number: number | null; kind: MeshVersion['kind']; label: string; at: string | null; by: string | null; deviation: MeshVersion['deviation'] }
function Versions({ mesh, object, readOnly }: { mesh: Mesh; object: StageObject; readOnly: boolean }) {
  const [stored, setStored] = useState<MeshVersion[] | null>(null);
  const [failed, setFailed] = useState(false);
  const planId = usePlan((s) => s.meta.id);
  const revision = usePlan((s) => s.meta.revision);
  const base = usePlan(() => baseVersion(mesh.id));
  const document = usePlan((s) => s.document);
  const needed = useMemo(() => new Set([...referencedIds(document.data).versions, ...Object.values(document.corrected)]), [document]);
  const deviation = useMeasures((s) => (s.deviation?.versionId === object.version_id ? s.deviation : null));
  const heat = useMeasures((s) => s.heat);
  const [comparing, setComparing] = useState<string | null>(null);
  useEffect(() => {
    if (mesh.id.startsWith('local-')) return;
    let open = true;
    api.meshes.versions(mesh.id).then(
      (list) => {
        if (!open) return;
        setStored(list);
        setFailed(false);
        // The list knows best how many versions there are.
        if (list.length !== mesh.version_count) putMesh({ ...mesh, version_count: list.length });
      },
      () => open && setFailed(true),
    );
    return () => {
      open = false;
    };
    // Saved changes appear with the next revision of the plan.
  }, [mesh.id, mesh.version_count, revision]); // eslint-disable-line react-hooks/exhaustive-deps
  // Colors belong to one structure; they go when another one is selected.
  useEffect(() => () => showHeat(false), []);

  // Not stored yet. Shapes that were replaced before they were stored are found in the editing history.
  const waiting = [...localVersions].filter(([id, v]) => v.mesh_id === mesh.id && needed.has(id));
  const rows: Row[] = [
    ...waiting.map(([id, v]): Row => ({ id, number: null, kind: v.kind, label: v.label, at: null, by: null, deviation: null })).reverse(),
    ...(stored ?? (mesh.id.startsWith('local-') ? [] : [mesh.original_version])).filter((v) => !v.plan_id || v.plan_id === planId).toSorted((a, b) => b.number - a.number).map((v): Row => ({ id: v.id, number: v.number, kind: v.kind, label: v.label, at: v.created_at, by: v.created_by?.full_name ?? null, deviation: v.deviation })),
  ];
  const compare = async (id: string) => {
    setComparing(id);
    await compareWith(mesh.id, id);
    setComparing(null);
  };
  return (
    <Section title="Versions" id="ws-versions" actions={!stored && !failed && !mesh.id.startsWith('local-') ? <Spinner size={13} label="Loading" /> : undefined}>
      {failed && <p className="mb-2 text-[13px] text-danger">The versions could not be loaded.</p>}
      <ul className="space-y-1">
        {rows.map((v) => {
          const shown = v.id === object.version_id;
          return (
            <li key={v.id} className={clsx('rounded-md border px-2 py-1.5 text-[13px]', shown ? 'border-accent bg-accent-soft' : 'border-line')}>
              <div className="flex items-center gap-2">
                <span className="num text-xs text-dim">{v.number ? `v${v.number}` : 'new'}</span>
                <span className="min-w-0 flex-1 truncate" title={v.label}>{v.label}</span>
                <KindBadge kind={v.kind} origin={mesh.origin} />
              </div>
              <div className="mt-1 flex items-center gap-1.5 text-xs text-dim">
                <span className="min-w-0 flex-1 truncate">{v.at ? `${formatDateTime(v.at)}${v.by ? `, ${v.by}` : ''}` : 'Not saved yet'}</span>
                {shown ? <span className="text-accent">Shown</span> : (
                  <>
                    <button type="button" disabled={comparing !== null} className="hover:text-text disabled:opacity-50" onClick={() => void compare(v.id)}>{comparing === v.id ? 'Comparing' : 'Compare'}</button>
                    {!readOnly && v.id !== base && <button type="button" className="hover:text-text" onClick={() => void restoreVersion({ id: v.id, kind: v.kind, number: v.number ?? 0 }, mesh.id)}>Use</button>}
                    {!readOnly && v.id === base && <button type="button" className="hover:text-text" onClick={() => resetToReconstruction(mesh.id)}>Use here</button>}
                  </>
                )}
              </div>
              {v.deviation && v.deviation.max_mm > v.deviation.tolerance_mm && <p className="mt-1 text-xs text-warn">Up to {formatMm(v.deviation.max_mm)} from the original</p>}
            </li>
          );
        })}
      </ul>
      {deviation && (
        <div className="mt-3 rounded-md border border-line bg-raised p-2.5">
          <Pair label="Difference to the shown version"><Switch label={<span className="text-xs font-normal">Colors</span>} checked={heat} onChange={showHeat} /></Pair>
          <Datum label="Largest">{formatMm(deviation.maxMm)}</Datum>
          <Datum label="Mean">{formatMm(deviation.meanMm)}</Datum>
          <Datum label="95% of the surface below">{formatMm(deviation.p95Mm)}</Datum>
          {heat && <HeatScale range={heatScale(deviation)} />}
          {deviation.maxMm > TOLERANCE_MM && <p className="mt-1.5 text-xs text-warn">More than {TOLERANCE_MM} mm in places. Check the outline against the images.</p>}
        </div>
      )}
      <div className="mt-2"><Note>The original from the images is never overwritten. Versions of other plans are not listed.</Note></div>
    </Section>
  );
}
/** Colors as in the 3D view: blue inside the reference, orange outside, pale within the tolerance. */
function HeatScale({ range }: { range: number }) {
  return (
    <div className="mt-2">
      <div className="h-2 rounded-full" style={{ background: 'linear-gradient(90deg,#2169d9,#ededed,#e65c14)' }} />
      <div className="num mt-0.5 flex justify-between text-[11px] text-dim"><span>−{range.toFixed(1)} mm</span><span>0</span><span>+{range.toFixed(1)} mm</span></div>
    </div>
  );
}
