'use client';
/** What the simulated surgery achieved in this step: resection, distances to critical structures, exposure, canal, and every operation with its numbers. */
import clsx from 'clsx';
import { Check, Crosshair, Eye, EyeOff, Pin } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Banner, Button, Datum, IconButton, KindBadge, MethodBadge, Section, SelectField, Spinner, toast } from '@/components/ui';
import { formatArea, formatCount, formatExtent, formatMeasure, formatMm, formatPercent, formatVolume } from '@/lib/format';
import { formatPoint } from '@/lib/vec';
import { tissueOf } from '../state/anatomy';
import { measureCanal, type CanalSection as Canal } from '../state/canal';
import { findMesh, useCase } from '../state/case';
import { distanceMeaning, distanceSetup, distanceText, distanceTone, fiberText, groupDistances, isKept, keepDistance, keptAs, measureDistances, openMeaning, placeOfDistance, useDistances, type StepDistance } from '../state/distances';
import { exposureKey, keepExposure, measureExposure, useExposure } from '../state/exposure';
import { isEstimated } from '../state/kept';
import { measureObject, ONLY_HERE_NOTICE, OPEN_NOTICE, OVERLAP_NOTICE, REPLACED_NOTICE, resections, SIMULATED_START_NOTICE, useMeasures, whyNotMeasured, type Resection } from '../state/measures';
import { meshOptions } from '../state/operations';
import { currentSurfaceFor, setVisible, takeCurrentSurface } from '../state/objects';
import { usePlan, useStage } from '../state/plan';
import { isOutdated, stageIndex } from '../state/plan-data';
import { acpcCoordinates, clearAcPc, formatAcPc, useAcPc } from '../state/stereotaxy';
import { readTissue, useTissue } from '../state/tissue';
import { setView, useView } from '../state/view';
import { ACPC_POINTS, startAcPc } from '../tools/acpc';
import { Note } from './tool-settings';

export function SurgerySummary() {
  const spinal = useCase((s) => s.case?.region?.startsWith('spine') ?? false);
  return (
    <>
      <ResectionSection />
      <OperationsSection />
      <ExposureSection />
      {spinal ? <CanalSection /> : <StereotaxySection />}
    </>
  );
}

/** What a step leaves of the tumors, and how close that and the cavity come to critical structures. */
export function ResectionSection() {
  return (
    <>
      <ExtentSection />
      <DistancesSection />
    </>
  );
}

/** Original against residual volume of every tumor reconstructed from the images. */
function ExtentSection() {
  const data = usePlan((s) => s.document.data);
  const stage = useStage();
  const sizes = useMeasures((s) => s.sizes);
  const meshes = useCase((s) => s.meshes);
  const known = useTissue((s) => s.known);
  const notMeasured = useMeasures((s) => s.failed);
  const notRead = useTissue((s) => s.failed);
  const { rows, needed, unread, leftOut } = useMemo(() => {
    void meshes; // names and origins come from the case,
    void known; // and what surfaces are made of from the server
    return resections(data, stage, sizes);
  }, [data, stage, sizes, meshes, known]);
  useEffect(() => needed.forEach((object) => void measureObject(object)), [needed]);
  useEffect(() => readTissue(unread), [unread]);
  /** Why figures of a tumor lack that loading or measuring a surface would give */
  const failuresOf = ({ lacking = [], residualMm3, unknown }: Resection): string[] => [
    ...lacking.flatMap((object) => whyNotMeasured(object, notMeasured) ?? []),
    ...(residualMm3 === null && !unknown ? unread.flatMap(({ versionId }) => notRead[versionId] ?? []) : []),
  ];
  const failed = rows.filter((r) => failuresOf(r).length);
  const readOnly = useCase((s) => s.readOnly);
  if (!rows.length) return null;
  const outdated = data.stages.slice(0, stageIndex(data, stage.id) + 1).some((s) => isOutdated(data, s));
  return (
    <Section title="Extent of resection" id="ws-resection">
      <div className="space-y-3">
        {failed.length > 0 && (
          <Banner tone="warn" title={`Not measured: ${failed.map((r) => r.name).join(', ')}`} action={<Button size="sm" onClick={() => { needed.forEach((object) => void measureObject(object)); readTissue(unread); }}>Try again</Button>}>
            {[...new Set(failed.flatMap(failuresOf))].join(' ')}
          </Banner>
        )}
        {rows.map((r) => {
          // As in the report: "100%" only when no tumor is left, "0%" only when nothing was removed.
          const extent = r.extent === null ? null : formatExtent(r.extent, (r.residualMm3 ?? 0) > 0);
          const behind = [r.meshId, ...(r.joined ?? [])].find(currentSurfaceFor);
          return (
            <div key={r.meshId} className="text-[13px]">
              <div className="flex items-baseline justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5"><span className="size-2 shrink-0 rounded-full" style={{ background: r.color }} /><span className="truncate font-medium" title={r.joined && r.name}>{r.name}</span></span>
                <span className="num text-sm font-semibold">{extent ?? (r.originalMm3 === null || r.unknown || r.open || failed.includes(r) ? '–' : '…')}</span>
              </div>
              <div role="img" aria-label={extent === null ? 'Extent of resection unknown' : `${extent.replace('> ', 'More than ').replace('< ', 'Less than ')} resected`} className="mt-1 h-1.5 overflow-hidden rounded-full bg-sunken"><div className="h-full bg-sim" style={{ width: `${(r.extent ?? 0) * 100}%` }} /></div>
              <div className="mt-1.5 flex justify-between text-xs text-dim"><span>Original <span className="num text-text">{r.originalMm3 === null && (r.unknown || unread.length || failed.includes(r)) ? '–' : r.originalMm3 === null && r.lacking ? '…' : formatVolume(r.originalMm3)}</span></span><span className="text-sim">Residual <span className="num">{r.residualMm3 === null ? '–' : formatVolume(r.residualMm3)}</span></span></div>
              {r.overlapping && <p className="mt-1 text-xs text-warn">{OVERLAP_NOTICE}</p>}
              {r.onlyHere && <p className="mt-1 text-xs text-dim">{ONLY_HERE_NOTICE}</p>}
              {r.open && <p className="mt-1 text-xs text-warn">{OPEN_NOTICE}</p>}
              {(r.unknown ?? r.resized) && <p className="mt-1 text-xs text-warn">{r.unknown ?? r.resized}</p>}
              {meshes.find((mesh) => mesh.id === r.meshId)?.origin === 'simulation' && <p className="mt-1 text-xs text-warn">{SIMULATED_START_NOTICE}</p>}
              {r.replaced && <p className="mt-1 text-xs text-warn">{REPLACED_NOTICE}</p>}
              {r.replaced && !readOnly && behind && <Button size="sm" className="mt-1.5" onClick={() => void takeCurrentSurface(behind)}>Use the current surface</Button>}
            </div>
          );
        })}
        {leftOut && <p className="text-xs text-warn">{leftOut}</p>}
        {outdated && <p className="text-xs text-warn">Steps up to this one are out of date. The figures may change when they are updated in the timeline.</p>}
        <Note>Of the segmented tumor volume in this simulation. Not a prediction of the surgical result.</Note>
      </div>
    </Section>
  );
}

const TONES = { danger: 'text-danger', warn: 'text-warn', ok: 'text-ok' };

/**
 * How close the tumor, what the step leaves of it, and the resection cavity come to the
 * structures marked as critical and to the fiber tracts, with the colors of the margins of a
 * trajectory.
 */
function DistancesSection() {
  const critical = usePlan((s) => s.document.data.critical_mesh_ids);
  const stage = useStage();
  const meshes = useCase((s) => s.meshes);
  const tractograms = useCase((s) => s.tractograms);
  const readOnly = useCase((s) => s.readOnly);
  const result = useDistances((s) => s.result);
  const setup = useMemo(() => {
    void meshes; // names and kinds of the structures come from the case,
    void tractograms; // and so do the tracts
    return distanceSetup({ critical_mesh_ids: critical }, stage);
  }, [critical, stage, meshes, tractograms]);
  const wanted = setup.sources.length > 0 && setup.targets.length + setup.tracts.length > 0;
  useEffect(() => {
    if (!wanted) return;
    // Not at every step of a drag
    const timer = setTimeout(() => measureDistances(setup), 350);
    return () => clearTimeout(timer);
  }, [setup, wanted]);
  if (!wanted) return null;
  // Rows of the geometry before stay, dimmed, until those of this one have arrived.
  const current = result?.key === setup.key && result.status === 'ready';
  const groups = groupDistances(result?.rows ?? []);
  const unchecked = current && result ? result.unchecked : [];
  const rows = groups.flatMap((group) => group.rows);
  const thinned = new Map(rows.flatMap((row) => (row.fibers && row.fibers.inFile > row.fibers.total ? [[row.to.id, row] as const] : [])));
  const open = [...new Set(rows.flatMap((row) => row.open))];
  return (
    <Section title="Distance to critical structures" id="ws-distances" actions={current ? undefined : <Spinner size={13} label="Calculating" />}>
      <div className="space-y-3">
        {unchecked.length > 0 && (
          <Banner tone="warn" title={`Not measured: ${unchecked.map((u) => u.name).join(', ')}`} action={<Button size="sm" onClick={() => measureDistances(setup, true)}>Try again</Button>}>
            {[...new Set(unchecked.map((u) => u.reason))].join(' ')}
          </Banner>
        )}
        {groups.map((group) => (
          <div key={group.from.meshId} className={clsx(!current && 'opacity-55')}>
            <p className="mb-1 flex items-center gap-1.5 text-xs text-dim"><span className="truncate">From {group.from.name}</span>{isEstimated(group.from.meshId) && <MethodBadge method="estimated" />}{group.from.simulated && <KindBadge kind="simulated" />}</p>
            <table className="w-full text-[13px]">
              <tbody>{group.rows.map((row) => <DistanceRow key={row.id} row={row} kept={isKept(row, stage)} keepable={current && !readOnly} />)}</tbody>
            </table>
          </div>
        ))}
        {current && !groups.length && !unchecked.length && <p className="text-[13px] text-dim">This step shows no surface of a tumor or cavity to measure from.</p>}
        {groups.length > 0 && (
          <p className="text-xs text-faint">
            Values in mm. “Touches”: the surfaces touch or cross. “Crosses”: fibers pass through.
            {open.length > 0 && <span className="block text-warn">{openMeaning(open)}</span>}
            {[...thinned.values()].map((row) => <span key={row.to.id} className="block">{row.to.name}: {formatCount(row.fibers!.total)} of the {formatCount(row.fibers!.inFile)} fibers in the file were analyzed, thinned evenly.</span>)}
          </p>
        )}
        <Note>Between the surfaces as this step shows them. Critical structures and fiber tracts count also while they are hidden. Geometry of this simulation, not a prediction of the surgical result: brain shift and image accuracy are not included.</Note>
      </div>
    </Section>
  );
}

function DistanceRow({ row, kept, keepable }: { row: StepDistance; kept: boolean; keepable: boolean }) {
  const place = useCase(useShallow(() => placeOfDistance(row)));
  return (
    <tr className="border-t border-line hover:bg-raised">
      <td className="w-full max-w-0 py-1 pr-2">
        <span className="flex items-center gap-1.5">
          <button type="button" className="flex min-w-0 items-center gap-1.5 text-left" onClick={() => setView({ cursor: row.onTo })} title={`${row.to.name}: show the closest point`}>
            <span className="size-2 shrink-0 rounded-full" style={{ background: row.to.color }} />
            <span className="truncate">{row.to.name}</span>
            {row.basis === 'simulated' && !row.from.simulated && <span className="shrink-0 text-xs text-sim" title="This step shows the structure changed or moved, not as it was reconstructed.">simulated</span>}
          </button>
          {isEstimated(row.to.id) && <MethodBadge method="estimated" />}
        </span>
        {row.fibers && <p className="truncate pl-3.5 text-xs text-dim">{fiberText(row.fibers, row.open.length > 0)}</p>}
      </td>
      <td className={clsx('whitespace-nowrap py-1 text-right align-top', TONES[distanceTone(row, place)])} title={[distanceMeaning(row), openMeaning(row.open), place?.description].filter(Boolean).join(' ')}>
        {place && <span className="mr-1.5 text-xs">{place.label.toLowerCase()}</span>}
        {row.relation === 'apart' && row.open.length > 0 && <span className="mr-1.5 text-xs">open surface</span>}
        <span className="num">{distanceText(row)}</span>
      </td>
      {keepable && (
        <td className="w-7 py-0.5 pl-1 align-top">
          {keptAs(row) && (
            <IconButton size="sm" label={kept ? 'Kept in this step' : 'Keep in this step'} description={kept ? undefined : 'Adds the distance to the measurements of this step, for the report and the exports.'} disabled={kept} onClick={() => keepDistance(row)}>
              {kept ? <Check size={13} /> : <Pin size={13} />}
            </IconButton>
          )}
        </td>
      )}
    </tr>
  );
}

function OperationsSection() {
  const { operations } = useStage();
  if (!operations.length) return null;
  return (
    <Section title="In this step" id="ws-operations">
      <ol className="space-y-2.5">
        {operations.map((op, i) => (
          <li key={op.id} className="text-[13px]">
            <div className="flex gap-2"><span className="num w-4 shrink-0 text-right text-xs leading-5 text-faint">{i + 1}</span><span className="font-medium">{op.label}</span></div>
            {op.metrics.length > 0 && <div className="ml-6">{op.metrics.map((m) => <Datum key={m.key} label={m.label}><span className={clsx(m.basis === 'simulated' && 'text-sim')}>{formatMeasure(m.value, m.unit)}</span></Datum>)}</div>}
          </li>
        ))}
      </ol>
    </Section>
  );
}

export function ExposureSection() {
  const { result, running } = useExposure();
  const stage = useStage();
  const readOnly = useCase((s) => s.readOnly);
  const selected = useView((s) => s.selectedMesh);
  const targets = meshOptions((s) => !['skin', 'bone', 'muscle', 'instrument'].includes(tissueOf(s)) && s !== 'cavity');
  const first = targets.find((t) => tissueOf(t.structure) === 'tumor') ?? targets.find((t) => tissueOf(t.structure) === 'brain') ?? targets[0];
  const [choice, setChoice] = useState<string | null>(null);
  const target = targets.find((t) => t.id === choice) ?? targets.find((t) => t.id === selected) ?? first;
  // `stage` makes this current after every change.
  const current = result && stage && result.key === exposureKey(result.targetId);
  if (!target) return null;
  return (
    <Section title="Exposure" id="ws-exposure" defaultOpen={false}>
      <div className="space-y-2.5">
        <div className="flex gap-1.5">
          <SelectField small className="min-w-0 flex-1" ariaLabel="Structure to expose" value={target.id} onChange={setChoice} options={targets.map((t) => ({ value: t.id, label: t.name }))} />
          <Button size="sm" loading={running} onClick={() => void measureExposure(target.id)}>From this view</Button>
        </div>
        {result && (
          <div className={clsx(!current && 'opacity-55')}>
            <Datum label={`Visible surface, ${result.targetName}`}>{formatArea(result.visibleMm2)}</Datum>
            <Datum label="Of the side facing you">{result.facingMm2 ? formatPercent(result.visibleMm2 / result.facingMm2) : '–'}</Datum>
            {result.angles ? (
              <>
                <Datum label="Working angle, widest">{result.angles.widestDeg.toFixed(0)}°</Datum>
                <Datum label="Working angle, narrowest">{result.angles.narrowestDeg.toFixed(0)}°</Datum>
              </>
            ) : <Datum label="Working angle">none</Datum>}
            {result.inTheWay.length > 0 && (
              <div className="mt-2">
                <p className="text-xs text-dim">In the way, each on its own</p>
                {result.inTheWay.slice(0, 5).map((b) => {
                  // Several layers can be hidden before the next measurement, although the figures no longer hold after the first one.
                  const shown = stage.objects.find((o) => o.mesh_id === b.meshId)?.visible;
                  return (
                    <div key={b.meshId} className="flex h-6 items-center gap-2 text-[13px]">
                      <span className="min-w-0 flex-1 truncate" title={b.name}>{b.name}</span>
                      <span className="num text-xs text-dim">{formatPercent(b.share)}</span>
                      {shown !== undefined && <IconButton size="sm" label={`${shown ? 'Hide' : 'Show'} ${b.name}`} description={shown ? 'Counts as retracted or removed.' : undefined} onClick={() => setVisible([b.meshId], !shown)}>{shown ? <EyeOff size={13} /> : <Eye size={13} />}</IconButton>}
                    </div>
                  );
                })}
              </div>
            )}
            {!current && <p className="mt-1 text-xs text-warn">The step or the view has changed since. Measure again.</p>}
            {current && !readOnly && <Button size="sm" className="mt-1.5" onClick={keepExposure}>Keep in this step</Button>}
          </div>
        )}
        <Note>Seen from the current direction of the 3D view. Every shown structure blocks the view, even a translucent one. Hide what is retracted.</Note>
      </div>
    </Section>
  );
}

function CanalSection() {
  const stage = useStage();
  const cursor = useView((s) => s.cursor);
  const [result, setResult] = useState<Canal | null>(null);
  const [running, setRunning] = useState(false);
  if (!stage.objects.some((o) => findMesh(o.mesh_id)?.structure === 'spinal_canal')) return null;
  const run = async () => {
    setRunning(true);
    try {
      const found = await measureCanal(cursor);
      setResult(found);
      setView({ cursor: found.at });
    } catch (error) {
      toast.error('The canal could not be measured', error);
    } finally {
      setRunning(false);
    }
  };
  return (
    <Section title="Spinal canal" id="ws-canal">
      <div className="space-y-2">
        <Button size="sm" loading={running} onClick={() => void run()}>Measure at the crosshair</Button>
        {result && (
          <div>
            <Datum label="Height">{formatPoint(result.at)}</Datum>
            <Datum label="Cross-section">{formatArea(result.areaMm2)}</Datum>
            <Datum label="Front to back">{formatMm(result.apMm)}</Datum>
            <Datum label="Side to side">{formatMm(result.widthMm)}</Datum>
            {result.cordMm2 !== null && <Datum label="Cord">{formatArea(result.cordMm2)} ({formatPercent(result.cordMm2 / result.areaMm2)})</Datum>}
            {result.lesionMm2 !== null && <Datum label="Lesion">{formatArea(result.lesionMm2)} ({formatPercent(result.lesionMm2 / result.areaMm2)})</Datum>}
          </div>
        )}
        <Note>Measured on the segmented surfaces, square to the canal.</Note>
      </div>
    </Section>
  );
}

/** Shown when functional planning starts: with electrodes, or once the points are set. */
function StereotaxySection() {
  const tool = useView((s) => s.tool);
  const cursor = useView((s) => s.cursor);
  const readOnly = useCase((s) => s.readOnly);
  const acpc = usePlan((s) => s.document.data.acpc);
  const electrodes = useStage().trajectories.some((t) => t.purpose === 'electrode');
  const { marked, next } = useAcPc();
  if (!acpc && !electrodes && tool !== 'electrode' && tool !== 'acpc') return null;
  const points = acpc ?? marked;
  return (
    <Section title="AC–PC coordinates" id="ws-acpc">
      <div className="space-y-1.5 text-[13px]">
        {ACPC_POINTS.map(({ key, label, full }) => (
          <div key={key} className="flex h-7 items-center gap-2">
            <span className="w-14 text-dim" title={`Click ${full}`}>{label}</span>
            {points[key] ? <button type="button" className="num min-w-0 flex-1 truncate text-left text-xs hover:text-accent" title="Show in all panes" onClick={() => setView({ cursor: points[key] })}>{formatPoint(points[key])}</button> : <span className="flex-1 text-xs text-faint">not set</span>}
            {!readOnly && <Button size="sm" icon={<Crosshair size={13} />} aria-label={`Set ${label}`} aria-pressed={next === key} className={clsx(next === key && 'border-accent text-accent')} onClick={() => startAcPc(key)}>{next === key ? 'Click it' : 'Set'}</Button>}
          </div>
        ))}
        {acpc && <Datum label="Crosshair">{formatAcPc(acpcCoordinates(cursor, acpc))}</Datum>}
        {acpc && !readOnly && <Button size="sm" onClick={clearAcPc}>Remove points</Button>}
        <Note>Values are millimeters from the midcommissural point.</Note>
      </div>
    </Section>
  );
}
