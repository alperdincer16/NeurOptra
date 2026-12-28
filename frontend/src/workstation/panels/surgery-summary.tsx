'use client';
/** What the simulated surgery achieved in this step: resection, exposure, canal, and every operation with its numbers. */
import clsx from 'clsx';
import { Crosshair, EyeOff } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Button, Datum, IconButton, Section, SelectField, toast } from '@/components/ui';
import { formatArea, formatMeasure, formatMm, formatPercent, formatVolume } from '@/lib/format';
import { formatPoint } from '@/lib/vec';
import { tissueOf } from '../state/anatomy';
import { measureCanal, type CanalSection as Canal } from '../state/canal';
import { findMesh, useCase } from '../state/case';
import { exposureKey, keepExposure, measureExposure, useExposure } from '../state/exposure';
import { measureObject, resections, useMeasures } from '../state/measures';
import { meshOptions } from '../state/operations';
import { setVisible } from '../state/objects';
import { usePlan, useStage } from '../state/plan';
import { acpcCoordinates, clearAcPc, formatAcPc, useAcPc } from '../state/stereotaxy';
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

/** Original against residual volume of every tumor reconstructed from the images. */
export function ResectionSection() {
  const data = usePlan((s) => s.document.data);
  const stage = useStage();
  const sizes = useMeasures((s) => s.sizes);
  const meshes = useCase((s) => s.meshes);
  const { rows, needed } = useMemo(() => {
    void meshes; // names and origins come from the case
    return resections(data, stage, sizes);
  }, [data, stage, sizes, meshes]);
  useEffect(() => needed.forEach((object) => void measureObject(object)), [needed]);
  if (!rows.length) return null;
  return (
    <Section title="Extent of resection" id="ws-resection">
      <div className="space-y-3">
        {rows.map((r) => (
          <div key={r.meshId} className="text-[13px]">
            <div className="flex items-baseline justify-between gap-2">
              <span className="flex min-w-0 items-center gap-1.5"><span className="size-2 shrink-0 rounded-full" style={{ background: r.color }} /><span className="truncate font-medium">{r.name}</span></span>
              <span className="num text-sm font-semibold">{r.extent === null ? (r.originalMm3 === null ? '–' : '…') : formatPercent(r.extent)}</span>
            </div>
            <div role="img" aria-label={r.extent === null ? 'Extent of resection unknown' : `${formatPercent(r.extent)} resected`} className="mt-1 h-1.5 overflow-hidden rounded-full bg-sunken"><div className="h-full bg-sim" style={{ width: `${(r.extent ?? 0) * 100}%` }} /></div>
            <div className="mt-1.5 flex justify-between text-xs text-dim"><span>Original <span className="num text-text">{r.originalMm3 === null ? 'open surface' : formatVolume(r.originalMm3)}</span></span><span className="text-sim">Residual <span className="num">{r.residualMm3 === null ? '–' : formatVolume(r.residualMm3)}</span></span></div>
          </div>
        ))}
        <Note>Of the segmented tumor volume in this simulation. Not a prediction of the surgical result.</Note>
      </div>
    </Section>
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

function ExposureSection() {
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
                {result.inTheWay.slice(0, 5).map((b) => (
                  <div key={b.meshId} className="flex h-6 items-center gap-2 text-[13px]">
                    <span className="min-w-0 flex-1 truncate" title={b.name}>{b.name}</span>
                    <span className="num text-xs text-dim">{formatPercent(b.share)}</span>
                    <IconButton size="sm" label={`Hide ${b.name}`} description="Counts as retracted or removed." disabled={!current} onClick={() => setVisible([b.meshId], false)}><EyeOff size={13} /></IconButton>
                  </div>
                ))}
              </div>
            )}
            {!current && <p className="mt-1 text-xs text-warn">The step has changed since. Measure again.</p>}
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
