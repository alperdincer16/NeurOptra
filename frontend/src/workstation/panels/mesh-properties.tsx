'use client';
/** The selected structure: where it comes from, its size, its look, its versions, and tools to repair it. */
import clsx from 'clsx';
import { Boxes, Check, Focus, Lock, LockOpen, Undo2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Badge, Banner, Button, ColorPicker, Datum, IconButton, KindBadge, MethodBadge, NumberField, ReviewBadge, Section, SelectField, Segmented, Slider, Spinner, Switch, Tooltip } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Mesh, MeshVersion, StageObject } from '@/lib/api/types';
import { formatArea, formatCount, formatDateTime, formatMm, formatPercent, formatRelative, formatVolume } from '@/lib/format';
import { IDENTITY, isIdentity } from '@/lib/vec';
import { useMeshes } from '../hooks';
import { LEFT_BEHIND, placeNote } from '../state/alignment';
import { materialOf } from '../state/anatomy';
import { isReserved, OWNER_ONLY, putMesh, useCase } from '../state/case';
import { useEdit } from '../state/edit';
import { commitFold, previewFold, whyNotTurn } from '../state/flaps';
import { methodBehind } from '../state/kept';
import { beforeFolding, compareWith, fromVersion, hasWallsInside, heatScale, isComplete, showHeat, TOLERANCE_MM, useMeasures, useSize, type Size } from '../state/measures';
import {
  checkKey, checkSurface, closeMesh, combineMeshes, deleteRegion, extrudeRegion, fillMeshHoles, findings, flipNormals, mergeMeshes, remeshMesh, repairMesh, resetToReconstruction, restoreVersion, separateParts, separateRegion, simplifyMesh,
  smoothMesh, staysInStep, subdivideMesh, surfaceToMask, thickenMesh, VOLUME_TOLERANCE, type BooleanKind,
} from '../state/mesh-tools';
import { baseVersion, canCorrect, meshOptions, useBusy } from '../state/operations';
import { currentSurfaceFor, focusOn, reserveMesh, setLocked, setObject, takeCurrentSurface, toggleIsolate } from '../state/objects';
import { sourceOf } from '../state/places';
import { changeData, isSimulated, localVersions, stageObjectOf, usePlan, useStage } from '../state/plan';
import { referencedIds } from '../state/plan-data';
import { whyNotChange, whyNotCorrect } from '../state/protected';
import { goToReview } from '../state/review';
import { sizeNotes } from '../state/size-notes';
import { reviewOf, reviewSurface, type SurfaceReview } from '../state/surface-review';
import { setView, useView } from '../state/view';
import { resetTransform } from '../tools/edit';
import { chooseMode } from '../tools/choose';
import { Note, Pair } from './tool-settings';

export function MeshProperties({ mesh, object }: { mesh: Mesh; object: StageObject }) {
  const mode = useView((s) => s.mode);
  const readOnly = useCase((s) => s.readOnly);
  const [stored, setStored] = useState<MeshVersion[] | null>(null);
  const refused = useCase(() => whyNotCorrect(mesh));
  // Once a step has changed or moved the structure, the tools change only the plan.
  const why = usePlan(() => canCorrect(object)) ? refused : null;
  return (
    <>
      <Overview mesh={mesh} object={object} readOnly={readOnly} stored={stored} />
      {object.flap && !readOnly && <FlapSection object={object} why={whyNotChange(mesh) ?? whyNotTurn(object)} />}
      {mode === 'edit' && !readOnly && !object.locked && <RegionTools why={why} />}
      {mode === 'edit' && !readOnly && !object.locked && <RepairTools object={object} why={why} />}
      {mode === 'edit' && !readOnly && !object.locked && <CombineTools mesh={mesh} why={why} />}
      {mode === 'edit' && !readOnly && object.locked && refused && <div className="border-b border-line p-3"><WhyOff>{refused}</WhyOff></div>}
      <Versions mesh={mesh} object={object} readOnly={readOnly} stored={stored} onStored={setStored} why={refused} />
    </>
  );
}
/** Why the buttons beside it are off */
const WhyOff = ({ children }: { children: string }) => <p className="flex gap-1.5 text-xs text-dim"><Lock size={12} className="mt-0.5 shrink-0" aria-hidden />{children}</p>;

// ----------------------------------------------------------------- overview

const signed = (value: number, digits: number) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value).toFixed(digits)}`;
function Overview({ mesh, object, readOnly, stored }: { mesh: Mesh; object: StageObject; readOnly: boolean; stored: MeshVersion[] | null }) {
  const meshes = useMeshes();
  const isolated = useView((s) => s.isolated?.includes(mesh.id) ?? false);
  const critical = usePlan((s) => s.document.data.critical_mesh_ids.includes(mesh.id));
  const data = usePlan((s) => s.document.data);
  const flat = useMemo(() => beforeFolding(object, data), [object, data]);
  const size = useSize(flat ?? object);
  // Until it is stored, a version made here is known only to this session.
  const simulated = usePlan(() => isSimulated(object));
  const kind: MeshVersion['kind'] = simulated ? 'simulated' : object.version_id === mesh.original_version.id ? 'original' : 'edited';
  const error = meshes.error(object.version_id);
  const material = object.material ?? materialOf(mesh.structure);
  const first = mesh.origin === 'simulation' ? null : mesh.original_version;
  const unseen = first && !isExamined(null, first) ? first.id : null;
  const asMade = useMemo(() => (unseen ? { version_id: unseen, transform: IDENTITY } : null), [unseen]);
  const original = useSize(asMade) ?? (first && fromVersion(first));
  const version = [mesh.current_version, mesh.original_version, ...(stored ?? [])].find((v) => v.id === (flat ?? object).version_id);
  const base = usePlan(() => baseVersion(mesh.id));
  const another = !simulated && object.version_id !== base;
  const mask = useCase((s) => s.segmentations.find((m) => m.id === mesh.segmentation_id));
  const review = reviewOf(mesh, mask, { base, simulated, another, loaded: !!meshes.exact(object.version_id) });
  const replaced = usePlan(() => currentSurfaceFor(mesh.id) !== null);
  // The case can have a surface in the right place while this step shows one that is not, or a piece of one.
  const behind = useCase(useShallow((s) => {
    const source = sourceOf(mesh, object.version_id);
    return source.left_behind && !mesh.left_behind ? placeNote(mesh, source, s.segmentations, s.series) : null;
  }));
  const edited = another ? null : mesh.source_edited_fraction;
  const method = mesh.origin === 'simulation' ? null : methodBehind(mesh, object);
  const editing = useView((s) => s.mode === 'edit'); // the reason for a lock stands in place of the tools then
  const set = (change: Partial<StageObject>, label: string) => setObject(mesh.id, change, label);
  return (
    <Section title={mesh.name} id="ws-structure" actions={
      <>
        <IconButton size="sm" label={isolated ? 'Show the others again' : 'Isolate'} description="Shows only this structure." active={isolated} onClick={() => toggleIsolate(mesh.id)}><Boxes size={14} /></IconButton>
        <IconButton size="sm" label="Bring into view" onClick={() => focusOn(mesh.id)}><Focus size={14} /></IconButton>
        {!readOnly && <IconButton size="sm" label={object.locked ? 'Unlock' : 'Lock'} description="Locked structures cannot be changed by any tool." active={object.locked} onClick={() => void setLocked(mesh.id, !object.locked)}>{object.locked ? <Lock size={14} /> : <LockOpen size={14} />}</IconButton>}
      </>
    }>
      <div className="mb-2 flex flex-wrap gap-1.5">
        <KindBadge kind={kind} origin={mesh.origin} />
        {method && <MethodBadge method={method} onSurface />}
        {review && !simulated && !another && <ReviewBadge status={review.status} />}
      </div>
      {typeof edited === 'number' && <p className="mb-2 text-xs text-dim">Built from a segmentation that was edited by hand ({edited < 0.01 ? 'less than 1%' : formatPercent(edited)} of the voxels)</p>}
      {mesh.outdated && !mesh.segmentation_id && <div className="mb-2"><Banner tone="warn" title="Not in the right place">{LEFT_BEHIND}{mesh.origin === 'imported' && ' Import it again.'}</Banner></div>}
      {mesh.outdated && mesh.segmentation_id && <div className="mb-2"><Banner tone="warn" title="Out of date" action={<Button size="sm" onClick={() => { chooseMode('segment'); setView({ selectedSegmentation: mesh.segmentation_id }); }}>Open mask</Button>}>The mask was changed, or its series was moved, after this surface was made. Create the surface again to bring both together.</Banner></div>}
      {behind && <div className="mb-2"><Banner tone="warn" title={behind.title}>{behind.description}</Banner></div>}
      {error && <div className="mb-2"><Banner tone="danger" title="Surface not loaded">{error}</Banner></div>}
      <SizeTable now={size} original={original} examined={isExamined(size, version) && !!first && isExamined(original, first)} simulated={simulated} state={object.flap ? (flat ? ' before folding' : ' as folded') : ''} />
      {sizeNotes(size, version).map(({ text, warn }) => <p key={text} className={clsx('mt-1 text-xs', warn ? 'text-warn' : 'text-dim')}>{text}</p>)}
      {replaced && <p className="mt-1.5 text-xs text-warn">The first step of this plan shows another surface of this structure than the case has now.</p>}
      {replaced && !readOnly && <Button size="sm" className="mt-1.5" onClick={() => void takeCurrentSurface(mesh.id)}>Use the current surface</Button>}
      {!isIdentity(object.transform) && <Datum label="Position"><span className="text-sim">moved</span></Datum>}
      {(simulated || !isIdentity(object.transform)) && mesh.origin !== 'simulation' && !readOnly && (
        <Button size="sm" className="mt-1.5" disabled={object.locked} icon={<Undo2 size={13} />} onClick={() => resetToReconstruction(mesh.id)}>Back to the patient’s anatomy</Button>
      )}
      {mesh.origin === 'simulation' && !isIdentity(object.transform) && !readOnly && <Button size="sm" className="mt-1.5" disabled={object.locked} icon={<Undo2 size={13} />} onClick={() => resetTransform(mesh.id)}>Put back in place</Button>}
      {object.locked && !readOnly && !editing && (simulated || !isIdentity(object.transform)) && <div className="mt-1.5"><WhyOff>{whyNotChange(mesh)!}</WhyOff></div>}
      {review && <Review mesh={mesh} object={object} review={review} label={simulated || another ? 'Review of the surface in the case' : 'Review'} readOnly={readOnly} />}

      <div className="mt-3 space-y-2.5 border-t border-line pt-3">
        <Pair label="Color"><ColorPicker label={`Color of ${mesh.name}`} value={object.color} onChange={(color) => set({ color }, 'Color')} /></Pair>
        <Slider label="Opacity" value={object.opacity} min={0} max={1} step={0.01} format={(v) => `${Math.round(v * 100)}%`} onChange={(opacity) => set({ opacity }, 'Opacity')} />
        <Pair label="Material">
          <SelectField small className="w-32" ariaLabel="Material" value={material} onChange={(v) => set({ material: v as StageObject['material'] }, 'Material')} options={[{ value: 'tissue', label: 'Tissue' }, { value: 'bone', label: 'Bone' }, { value: 'matte', label: 'Matte' }, { value: 'glossy', label: 'Glossy' }]} />
        </Pair>
        <Switch label="Wireframe" checked={object.wireframe} onChange={(wireframe) => set({ wireframe }, 'Wireframe')} />
        <Switch label="Critical structure" description="Paths warn about it, and the distance of tumor and cavity to it is measured, also while it is hidden" checked={critical} disabled={readOnly} onChange={(on) => changeData(on ? 'Mark as critical' : 'Not critical', (data) => ({ ...data, critical_mesh_ids: on ? [...data.critical_mesh_ids, mesh.id] : data.critical_mesh_ids.filter((id) => id !== mesh.id) }))} />
        {mesh.origin !== 'simulation' && <OwnerOnly mesh={mesh} readOnly={readOnly} />}
      </div>
    </Section>
  );
}
/** What the review says about the surface, and the button that changes it. */
function Review({ mesh, object, review, label, readOnly }: { mesh: Mesh; object: StageObject; review: SurfaceReview; label: string; readOnly: boolean }) {
  const [sending, setSending] = useState(false);
  const { status, words, by, at, withMask, why } = review;
  const approved = status === 'approved';
  const send = async () => {
    setSending(true);
    await reviewSurface(mesh, object.version_id, approved ? 'unreviewed' : 'approved');
    setSending(false);
  };
  return (
    <div className="mt-3 border-t border-line pt-2">
      <Datum label={label}>{words}</Datum>
      {at && <Datum label={by ? 'Reviewed by' : 'Reviewed'}>{by && `${by.full_name}, `}{formatRelative(at)}</Datum>}
      {withMask && <p className="text-xs text-dim">The surface is reviewed with the segmentation it was built from.</p>}
      {!readOnly && (withMask
        ? !mesh.outdated && <Button size="sm" className="mt-1.5" onClick={() => goToReview(mesh.segmentation_id)}>Open mask</Button>
        : <Button size="sm" className="mt-1.5" variant={approved ? 'secondary' : 'primary'} icon={!approved && <Check size={14} />} loading={sending} disabled={why !== null} onClick={() => void send()}>{approved ? 'Withdraw approval' : 'Approve this surface'}</Button>)}
      {!readOnly && !withMask && why && <p className="mt-1 text-xs text-dim">{why}</p>}
    </div>
  );
}
/** The owner of the case can keep a surface to themselves. Everybody else sees that it is so. */
function OwnerOnly({ mesh, readOnly }: { mesh: Mesh; readOnly: boolean }) {
  const isOwner = useCase((s) => s.case?.permission === 'owner');
  const [sending, setSending] = useState(false);
  if (!isOwner) return isReserved(mesh) && <p className="text-[13px] text-dim">{OWNER_ONLY}{!readOnly && ' You can still use it in your plans, and simulated steps can change it there.'}</p>;
  const set = async (on: boolean) => {
    setSending(true);
    await reserveMesh(mesh, on);
    setSending(false);
  };
  return <Switch label="Only the owner may change this surface" description="Others can still use it in their plans, and simulated steps can change it there; its name, color, versions and the surface itself stay as they are" checked={!!mesh.owner_only} disabled={readOnly || sending} onChange={(on) => void set(on)} />;
}
/** Whether it is known if a surface has walls inside: from here, or from the server, which looks for them where it measures a volume and says when it could not. */
const isExamined = (size: Size | null, version: MeshVersion | undefined): boolean => isComplete(size) || (typeof version?.volume_ml === 'number' && version.quality?.overlap_mm3 !== null);
/** Largest error of a volume that is an estimate, as a share of it */
const ESTIMATE_ERROR = 0.001;
/** Original and current values stay in separate columns. `examined`: for both it is known whether they have walls inside. */
function SizeTable({ now, original, examined, simulated, state }: { now: Size | null; original: Size | null; examined: boolean; simulated: boolean; state: string }) {
  const walled = original && now && original.areaMm2 !== now.areaMm2 ? [original, now].filter(hasWallsInside) : [];
  // Where parts overlap, a volume is an estimate. A change smaller than its error does not even tell whether something was added or removed.
  const unsure = walled.length > 0 && Math.abs((original?.volumeMm3 ?? 0) - (now?.volumeMm3 ?? 0)) < ESTIMATE_ERROR * (now?.volumeMm3 ?? 0);
  // The server gives no volume for some closed surfaces either. Whether one is open is known once it was looked at here.
  const volumeOf = (size: Size | null): number | null | undefined => (size?.volumeMm3 === null && !isComplete(size) ? undefined : size?.volumeMm3);
  const row = (label: string, a: number | null | undefined, b: number | null | undefined, format: (v: number | null) => string, unit: number, digits: number, hasChange = true) => (
    <tr className="border-t border-line">
      <th scope="row" className="py-1 text-left font-normal text-dim">{label}</th>
      {original && <td className="num py-1 text-right text-xs">{a === undefined ? '–' : format(a)}</td>}
      <td className="num py-1 text-right text-xs">{b === undefined ? <span className="text-faint">…</span> : format(b)}</td>
      {original && <td className="num py-1 pl-2 text-right text-xs text-dim">{hasChange && typeof a === 'number' && typeof b === 'number' && Math.abs(b - a) / unit >= 0.5 * 10 ** -digits ? signed((b - a) / unit, digits) : ''}</td>}
    </tr>
  );
  return (
    <>
    <table className="w-full text-[13px]">
      <thead className="text-xs text-dim">
        <tr><td />{original && <th className="pb-1 text-right font-normal">Original</th>}<th className={clsx('pb-1 text-right font-normal', simulated && 'text-sim')}>{simulated ? 'Simulated' : 'Now'}</th>{original && <th className="pb-1 text-right font-normal">Change</th>}</tr>
      </thead>
      <tbody>
        {row(`Volume${state}`, volumeOf(original), volumeOf(now), formatVolume, 1000, 2, !unsure)}
        {row(`Surface${state}`, original?.areaMm2, now?.areaMm2, (v) => (v === null ? '–' : formatArea(v)), 100, 1, examined && !walled.length)}
      </tbody>
    </table>
    {walled.length > 0 && (
      <p className="mt-1 text-xs text-dim">
        Where parts overlap or touch, {walled.length > 1 ? 'both surfaces have walls inside, and their areas include them' : `${walled[0] === now ? 'this surface' : 'the original'} has walls inside, and its area includes them`}. So no change of the area is shown.
        {unsure && ' The volume is an estimate, and its change is smaller than the error of it.'}
      </p>
    )}
    </>
  );
}

function FlapSection({ object, why }: { object: StageObject; why: string | null }) {
  const flap = object.flap!;
  const [draft, setDraft] = useState<{ angle_deg: number; bend_radius_mm: number } | null>(null);
  const shown = draft ?? flap;
  const slide = (change: Partial<typeof shown>) => {
    const next = { angle_deg: shown.angle_deg, bend_radius_mm: shown.bend_radius_mm, ...change };
    setDraft(next);
    previewFold(object.mesh_id, next);
  };
  const keep = (change: Partial<typeof shown>) => {
    const next = { angle_deg: shown.angle_deg, bend_radius_mm: shown.bend_radius_mm, ...change };
    setDraft(next);
    // A position chosen while this one is being kept stays on the slider.
    void commitFold(object.mesh_id, next).finally(() => setDraft((now) => (now === next ? null : now)));
  };
  return (
    <Section title="Flap" id="ws-flap">
      <div className="space-y-3">
        {why && <WhyOff>{why}</WhyOff>}
        <Slider label="Turned back by" disabled={!!why} value={shown.angle_deg} min={0} max={180} step={1} format={(v) => `${Math.round(v)}°`} onChange={(angle_deg) => slide({ angle_deg })} onCommit={(angle_deg) => keep({ angle_deg })} />
        <Slider label="Bend radius at the base" disabled={!!why} value={shown.bend_radius_mm} min={1} max={40} step={0.5} format={formatMm} onChange={(bend_radius_mm) => slide({ bend_radius_mm })} onCommit={(bend_radius_mm) => keep({ bend_radius_mm })} />
        <Note>Rolled about its base. The fold stretches its outer side and changes its volume. Tissue elasticity is not simulated.</Note>
      </div>
    </Section>
  );
}

// ------------------------------------------------------------------ editing

function RegionTools({ why }: { why: string | null }) {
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
          <Button size="sm" disabled={working || !mm || !!why} onClick={() => void extrudeRegion(mm)}>Extrude</Button>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" disabled={working} onClick={() => void separateRegion()}>Make separate structure</Button>
          <Button size="sm" disabled={working || !!why} onClick={() => void deleteRegion()}>Delete triangles</Button>
        </div>
        {why && <WhyOff>{why}</WhyOff>}
        <Note>Smooth, remesh, subdivide and fill holes below also work on this region only.</Note>
      </div>
    </Section>
  );
}

function RepairTools({ object, why }: { object: StageObject; why: string | null }) {
  const quality = useMeasures((s) => s.quality[checkKey(object)]);
  const size = useSize(object);
  const triangles = useMeshes().exact(object.version_id)?.indices.length ?? 0;
  const working = useBusy((s) => !!s.label);
  const [smooth, setSmooth] = useState({ method: 'taubin' as 'taubin' | 'laplacian', iterations: 10, strength: 0.5 });
  const [tolerance, setTolerance] = useState(0.1);
  const [edge, setEdge] = useState(1.5);
  const [holes, setHoles] = useState(30);
  const [voxel, setVoxel] = useState(0.8);
  const [thickness, setThickness] = useState(1);
  const line = 'flex items-center gap-1.5 text-[13px]';
  const run = (action: () => Promise<void>, label: string, variant?: 'primary') => <Button size="sm" variant={variant} disabled={working || !!why} onClick={() => void action()}>{label}</Button>;
  const named = (label: string, title: string, description: string) => <Tooltip title={title} description={description}><span className="flex-1 text-dim underline decoration-line-strong decoration-dotted underline-offset-2">{label}</span></Tooltip>;
  return (
    <Section title="Repair and optimize" id="ws-repair">
      <div className="space-y-3">
        <div>
          <div className={line}>
            <span className="flex-1 text-dim">{formatCount(triangles / 3)} triangles</span>
            <Tooltip title="Check surface" description="Looks for holes, overlapping parts and other defects without changing anything, for example when a surface has no volume or cannot be cut."><Button size="sm" disabled={working} onClick={() => void checkSurface(object)}>Check surface</Button></Tooltip>
          </div>
          {quality && (
            <ul className="mt-2 space-y-1 text-[13px]">
              {findings(quality, size).map((f) => <li key={f.text} className="flex items-center gap-2"><Badge tone={f.tone}>{f.tone === 'ok' ? 'Good' : f.tone === 'warn' ? 'Note' : 'Defect'}</Badge>{f.text}</li>)}
              <li className="text-xs text-dim">{quality.components} {quality.components === 1 ? 'part' : 'parts'}, mean edge {quality.edgeLengthMm.mean.toFixed(2)} mm, smallest angle {quality.minAngleDeg.toFixed(0)}°</li>
            </ul>
          )}
        </div>
        {why && <WhyOff>{why}</WhyOff>}

        <div className="space-y-1.5 border-t border-line pt-3">
          <div className={line}>
            {named('Repair, holes up to', 'Repair', 'Joins duplicate vertices, removes broken triangles, fixes their direction and splits non-manifold spots. Small open pieces beside a closed surface, which enclose nothing, are removed. Holes up to the given circumference are closed.')}
            <NumberField className="w-24" ariaLabel="Largest hole" value={holes} min={0} max={1000} step={5} decimals={0} unit="mm" onChange={setHoles} />
            {run(() => repairMesh({ holesMm: holes, fragmentsMm3: 0 }), 'Repair')}
          </div>
          <div className={line}>{named('Open edges', 'Fill holes', 'Closes every hole with new triangles, so that the surface has a volume and can be cut; what closes it is interpolated, not anatomy.')}{run(fillMeshHoles, 'Fill holes')}</div>
          <div className={line}>
            {named('Rebuild closed', 'Make watertight', 'Rebuilds the whole surface on a grid. For surfaces that cannot be repaired; fine detail below the grid size is lost. An open sheet inside the structure is left out, and the distance it reports is an upper limit.')}
            <NumberField className="w-24" ariaLabel="Grid size" value={voxel} min={0.2} max={5} step={0.1} unit="mm" onChange={setVoxel} />
            {run(() => closeMesh(voxel), 'Rebuild')}
          </div>
        </div>

        <div className="space-y-2 border-t border-line pt-3">
          <Segmented size="sm" ariaLabel="Smoothing method" className="flex w-full" value={smooth.method} onChange={(method) => setSmooth({ ...smooth, method })} options={[
            { value: 'taubin', label: 'Keeps volume', tooltip: 'Taubin smoothing', description: 'Removes steps without shrinking.' }, { value: 'laplacian', label: 'Stronger', tooltip: 'Laplacian smoothing', description: 'Smooths more. Thin and small structures shrink strongly.' },
          ]} />
          <Slider label="Passes" value={smooth.iterations} min={1} max={60} onChange={(iterations) => setSmooth({ ...smooth, iterations })} />
          <Slider label="Strength" value={smooth.strength} min={0.05} max={1} step={0.05} format={(v) => `${Math.round(v * 100)}%`} onChange={(strength) => setSmooth({ ...smooth, strength })} />
          {run(() => smoothMesh(smooth.method, smooth.iterations, smooth.strength), 'Smooth')}
        </div>

        <div className="space-y-1.5 border-t border-line pt-3">
          <div className={line}>
            {named('Simplify within', 'Simplify', 'Removes triangles where the shape allows it. The surface never moves farther than this.')}
            <NumberField className="w-24" ariaLabel="Tolerance" value={tolerance} min={0.01} max={2} step={0.05} decimals={2} unit="mm" onChange={setTolerance} />
            {run(() => simplifyMesh({ toleranceMm: tolerance }), 'Simplify')}
          </div>
          <div className={line}>
            {named('Even triangles of', 'Remesh', 'Replaces the triangles by even ones with edges of about this length, for example before sculpting where they are large or uneven.')}
            <NumberField className="w-24" ariaLabel="Edge length" value={edge} min={0.2} max={10} step={0.1} unit="mm" onChange={setEdge} />
            {run(() => remeshMesh(edge), 'Remesh')}
          </div>
          <div className={line}>{named('Subdivide', 'Subdivide', 'Splits every triangle into four, for example where they are too large for sculpting; “Same shape” leaves the surface where it is, “Smoother” also rounds it off.')}{run(() => subdivideMesh('midpoint'), 'Same shape')}{run(() => subdivideMesh('loop'), 'Smoother')}</div>
          <div className={line}>
            {named('Sheet to solid', 'Thicken', 'Gives an open sheet this thickness towards the inside, so that it has a volume and can be cut or printed; a closed surface becomes a hollow shell.')}
            <NumberField className="w-24" ariaLabel="Thickness" value={thickness} min={0.1} max={20} step={0.5} unit="mm" onChange={setThickness} />
            {run(() => thickenMesh(thickness), 'Thicken')}
          </div>
          <div className={line}>{named('Inside out', 'Flip normals', 'Turns all triangles around, for a surface that is inside out as a whole, as some imported models are, and therefore cannot be cut.')}{run(flipNormals, 'Flip normals')}</div>
        </div>
        <Note>Tools that are meant to keep the shape say how far the surface moved. They warn above {TOLERANCE_MM} mm, and when the volume changes by more than {formatPercent(VOLUME_TOLERANCE)}. Where an edited surface is more than {TOLERANCE_MM} mm from the original, that stands under its size.</Note>
      </div>
    </Section>
  );
}

function CombineTools({ mesh, why }: { mesh: Mesh; why: string | null }) {
  const working = useBusy((s) => !!s.label);
  useStage(); // the list follows the step
  const others = meshOptions().filter((o) => o.id !== mesh.id);
  const [other, setOther] = useState<string | null>(null);
  const chosen = others.some((o) => o.id === other) ? other : null;
  const second = chosen ? stageObjectOf(chosen) : undefined;
  const combine = (kind: BooleanKind, label: string, description: string) => {
    const inStep = !!second && staysInStep(kind, second);
    const more = inStep && kind !== 'union' ? ' The second structure is simulated, so the result belongs to this step only.' : '';
    return <Tooltip title={label} description={description + more}><Button size="sm" disabled={working || !chosen || (!!why && !inStep)} onClick={() => void combineMeshes(chosen!, kind)}>{label}</Button></Tooltip>;
  };
  return (
    <Section title="Separate and combine" id="ws-combine" defaultOpen={false}>
      <div className="space-y-2">
        <Tooltip title="Split into loose parts" description="Makes every part that is not connected to the rest a structure of its own, for example to take out loose fragments; the largest part keeps the name."><Button size="sm" disabled={working} onClick={() => void separateParts()}>Split into loose parts</Button></Tooltip>
        <SelectField small ariaLabel="Second structure" placeholder="Combine with…" value={chosen} onChange={setOther} options={others.map((o) => ({ value: o.id, label: o.name }))} />
        <div className="flex flex-wrap gap-1.5">
          {combine('union', 'Unite', 'One solid from both. The second structure stays as well.')}
          {combine('subtract', 'Subtract', 'Cuts the second structure out of this one.')}
          {combine('intersect', 'Intersect', 'Keeps only what both share.')}
          <Tooltip title="Merge" description="Puts both into one structure without joining their surfaces. Solids that overlap are not merged: unite them."><Button size="sm" disabled={working || !chosen} onClick={() => void mergeMeshes(chosen!)}>Merge</Button></Tooltip>
        </div>
        {why && <WhyOff>{why}</WhyOff>}
        <Tooltip title="Create mask from surface" description="Makes a new segmentation of the surface as this step shows it, on the image in view, to check or correct it there slice by slice."><Button size="sm" disabled={working} onClick={() => void surfaceToMask()}>Create mask from surface</Button></Tooltip>
      </div>
    </Section>
  );
}

// ----------------------------------------------------------------- versions

interface Row { id: string; number: number | null; kind: MeshVersion['kind']; label: string; at: string | null; by: string | null; deviation: MeshVersion['deviation'] }
function Versions({ mesh, object, readOnly, stored, onStored, why }: { mesh: Mesh; object: StageObject; readOnly: boolean; stored: MeshVersion[] | null; onStored: (list: MeshVersion[]) => void; why: string | null }) {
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
        onStored(list);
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

  // Not stored yet. Shapes that were replaced before they were stored are found in the editing history.
  const waiting = [...localVersions].filter(([id, v]) => v.mesh_id === mesh.id && needed.has(id));
  const rows: Row[] = [
    ...waiting.map(([id, v]): Row => ({ id, number: null, kind: v.kind, label: v.label, at: null, by: null, deviation: null })).reverse(),
    ...(stored ?? (mesh.id.startsWith('local-') ? [] : [mesh.original_version])).filter((v) => !v.plan_id || v.plan_id === planId).toSorted((a, b) => b.number - a.number).map((v): Row => ({ id: v.id, number: v.number, kind: v.kind, label: v.label, at: v.created_at, by: v.created_by?.full_name ?? null, deviation: v.deviation })),
  ];
  // Everybody can go back to the version that the case has: that changes nothing for the others.
  const whyNot = (id: string) => (id === mesh.current_version.id ? whyNotCorrect(mesh, id) : why);
  const compare = async (id: string) => {
    setComparing(id);
    await compareWith(mesh.id, id);
    setComparing(null);
  };
  return (
    <Section title="Versions" id="ws-versions" actions={!stored && !failed && !mesh.id.startsWith('local-') ? <Spinner size={13} label="Loading" /> : undefined}>
      {failed && <p className="mb-2 text-[13px] text-danger">The versions could not be loaded.</p>}
      {why && !readOnly && rows.some((v) => v.id !== object.version_id && (object.locked || (v.kind !== 'simulated' && v.id !== base && whyNot(v.id)))) && <div className="mb-2"><WhyOff>{why}</WhyOff></div>}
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
                    {!readOnly && v.id !== base && <button type="button" disabled={v.kind === 'simulated' ? object.locked : !!whyNot(v.id)} className="hover:not-disabled:text-text disabled:opacity-50" onClick={() => void restoreVersion({ id: v.id, kind: v.kind, number: v.number ?? 0 }, mesh.id)}>Use</button>}
                    {!readOnly && v.id === base && <button type="button" disabled={object.locked} className="hover:not-disabled:text-text disabled:opacity-50" onClick={() => resetToReconstruction(mesh.id)}>Use here</button>}
                  </>
                )}
              </div>
              {v.deviation && v.deviation.max_mm > v.deviation.tolerance_mm && <p className="mt-1 text-xs text-warn">Up to {formatMm(v.deviation.max_mm)} from the {v.kind === 'original' ? 'segmentation' : 'original'}</p>}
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
      <div className="mt-2"><Note>The original is never overwritten. Versions of other plans are not listed.</Note></div>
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
