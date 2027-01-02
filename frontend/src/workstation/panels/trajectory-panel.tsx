'use client';
/** Properties of the selected path: geometry, corridor or implant, and what it comes close to. */
import clsx from 'clsx';
import { Check, Crosshair, Pin, Star, Trash2 } from 'lucide-react';
import { useMemo } from 'react';
import { Banner, Button, Datum, IconButton, MethodBadge, NumberField, Section, SelectField, Slider, Spinner, TextArea, Tooltip } from '@/components/ui';
import type { Implant, Trajectory, Vec3 } from '@/lib/api/types';
import { formatCount, formatMm, formatPercent, plural } from '@/lib/format';
import { breachGrade } from '@/lib/surgery/screw';
import { along, dist, dot, formatPoint, normalize, pathLength, scale, sub } from '@/lib/vec';
import { canalAt, withCorridor } from '../state/access';
import { analysisKey, analyzeTrajectory, cutsInto, meetsLine, notInModel, openSurface, pathAngles, presentName, sharpestBend, summarize, tumorTarget, useAnalysis, withPresentNames, type Clearance, type TrajectoryAnalysis } from '../state/analysis';
import { tissueOf } from '../state/anatomy';
import { useCase, findMesh } from '../state/case';
import { currentAnalysis } from '../state/current-analysis';
import { openMeaning, placeInDoubt } from '../state/distances';
import { isEstimated } from '../state/kept';
import { canalBreach, isMarginKept, keepMargin, marginTone, onlyRenamed, outdatedMargins, passingText, summaryTone, updateMargins } from '../state/margins';
import { currentStage, usePlan, useStage } from '../state/plan';
import { preferTrajectory, removeTrajectory, updateTrajectory } from '../state/objects';
import { acpcCoordinates, formatAcPc, type AcPc } from '../state/stereotaxy';
import { options, setOptions, useOptions } from '../state/tool-options';
import { setView, useView, view } from '../state/view';
import { addBend, fitImplant, movePoint, straighten } from '../tools/trajectory';
import { chooseTool } from '../tools/choose';
import { session } from '../session';
import { endoscope, lookAlong, microscope } from '../views/look';

/**
 * Middle of a tumor that this step shows, where the step shows it, as a starting point for the
 * target: of the selected tumor, otherwise of the one nearest to the present target.
 */
export function tumorCenter(target: Vec3): Vec3 | null {
  const { meshes } = session();
  const tumors = currentStage().objects.flatMap((object) => {
    const sphere = tissueOf(findMesh(object.mesh_id)?.structure ?? '') === 'tumor' ? meshes.peek(object.version_id)?.gpu.sphere : undefined;
    return sphere ? [{ object, center: sphere.center }] : [];
  });
  return tumorTarget(tumors, view().selectedMesh, target);
}

/** What the last analysis of a path found, with the names that the structures have now. */
function useFindings(id: string): TrajectoryAnalysis | undefined {
  const analysis = useAnalysis((s) => s.results[id]);
  const meshes = useCase((s) => s.meshes);
  const tractograms = useCase((s) => s.tractograms);
  return useMemo(() => {
    void meshes; // the names come from the case
    void tractograms;
    return analysis && withPresentNames(analysis);
  }, [analysis, meshes, tractograms]);
}

/** What the margins of a path are measured from */
function measuredFrom({ corridor, implant }: Pick<Trajectory, 'corridor' | 'implant'>): string {
  if (corridor.shape !== 'none') return 'Smallest distance between the wall of the corridor and each surface. A corridor starts in front of the entry, as “Open corridor” does.';
  return implant ? `Smallest distance between the surface of the ${implant.kind} and each structure.` : 'Smallest distance between the path and each surface.';
}

export function TrajectoryPanel({ trajectory: t }: { trajectory: Trajectory }) {
  const last = useFindings(t.id);
  const stage = useStage();
  const readOnly = useCase((s) => s.readOnly);
  const acpc = usePlan((s) => s.document.data.acpc);
  const tool = useView((s) => s.tool);
  // The last analysis can be that of another step, or of before a change. Only that of the path and the anatomy as they are tells of conflicts.
  const measured = withCorridor(t, tool);
  const analysis = currentAnalysis(measured, stage);
  const failed = !analysis && last?.status === 'error' && last.key === analysisKey(measured, stage);
  const angles = pathAngles(t.points);
  const straight = t.points.length === 2;
  const setPoint = (index: number, point: Vec3) => movePoint(t, index, point);
  const center = tumorCenter(t.points[t.points.length - 1]);
  const editing = ['trajectory', 'screw', 'electrode'].includes(tool);
  const critical = analysis?.structures.filter((s) => s.critical && cutsInto(s)) ?? [];
  const unchecked = analysis?.unchecked ?? [];
  // Only of the path as it is planned can margins be kept: not of before its last change, and not of a corridor that is still being sized.
  const present = currentAnalysis(t, stage)?.structures;
  const outdated = present ? outdatedMargins(t, present, stage) : [];
  const updatable = outdated.filter((m) => present?.some((c) => c.id === m.structure_id));
  // Why something could not be compared stands above the table already.
  const missing = outdated.filter((m) => !updatable.includes(m) && !unchecked.some((u) => u.id === m.structure_id)).map((m) => presentName(m.structure_id ?? '', m.label));
  const renamed = !!present && onlyRenamed(outdated, t, present, stage);
  // While the path is measured again the rows of before stay, dimmed, so that the table does not jump at every step of a drag.
  const rows = analysis?.structures ?? (failed ? [] : (last?.structures ?? []));
  const absent = notInModel(stage);
  return (
    <>
      <Section title={t.name} id="ws-trajectory" actions={
        <>
          <IconButton size="sm" label={t.preferred ? 'Preferred approach' : 'Mark as preferred'} active={t.preferred} onClick={() => preferTrajectory(t.id)}><Star size={14} className={clsx(t.preferred && 'fill-current')} /></IconButton>
          <IconButton size="sm" label="Delete trajectory" onClick={() => removeTrajectory(t.id)}><Trash2 size={14} /></IconButton>
        </>
      }>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[13px]">
          <dt className="text-dim">Length</dt>
          <dd className="num text-right">{formatMm(pathLength(t.points))}</dd>
          <dt className="text-dim"><Tooltip title="Angle to the anatomical planes" description="Between the line from entry to target and the sagittal, coronal and axial plane."><span className="underline decoration-line-strong decoration-dotted underline-offset-2">Angles S / C / A</span></Tooltip></dt>
          <dd className="num text-right">{angles.sagittal.toFixed(0)}° / {angles.coronal.toFixed(0)}° / {angles.axial.toFixed(0)}°</dd>
          {t.purpose === 'surgical' && (
            <>
              <dt className="text-dim"><Tooltip title="From outside to the entry" description="What lies on the straight line in front of the entry point. It would block the view of a microscope and straight instruments."><span className="underline decoration-line-strong decoration-dotted underline-offset-2">From outside</span></Tooltip></dt>
              <dd className={clsx('min-w-0 text-right', analysis && !analysis.before.length && 'text-ok')}>{!analysis ? '…' : analysis.before.length ? `through ${analysis.before.map((s) => s.name).join(', ')}` : 'free'}</dd>
            </>
          )}
          {!straight && <><dt className="text-dim">Sharpest bend</dt><dd className="num text-right">{sharpestBend(t.points).toFixed(0)}°</dd></>}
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
            {center && t.purpose === 'surgical' && <Button size="sm" onClick={() => { setPoint(t.points.length - 1, center); setView({ cursor: center }); }}>Target tumor center</Button>}
            {t.purpose !== 'screw' && <Button size="sm" onClick={() => addBend(t)}>Add bend</Button>}
            {!straight && <Button size="sm" onClick={() => straighten(t)}>Straighten</Button>}
          </div>
        )}
        {acpc && <AcPcCoordinates point={t.points[t.points.length - 1]} acpc={acpc} />}
      </Section>

      {t.implant ? <ImplantSection trajectory={t} implant={t.implant} readOnly={readOnly} /> : tool === 'corridor' && !readOnly ? null : <CorridorSection trajectory={t} readOnly={readOnly} />}

      <Section title="Nearby structures" id="ws-clearance" actions={analysis || failed ? undefined : <Spinner size={13} label="Calculating" />}>
        {critical.length > 0 && <div className="mb-2"><Banner tone="danger" title={`Conflict with ${critical.length === 1 ? critical[0].name.toLowerCase() : `${critical.length} critical structures`}`}>{critical.some((s) => s.kind === 'tract') ? 'The path or its corridor cuts into a structure marked as critical, or fibers of a tract pass through it.' : 'The path or its corridor cuts into a structure marked as critical.'}</Banner></div>}
        {unchecked.length > 0 && (
          <div className="mb-2">
            <Banner tone="warn" title={`Not checked: ${unchecked.map((u) => u.name).join(', ')}`} action={<Button size="sm" onClick={() => analyzeTrajectory(measured, currentStage(), true)}>Try again</Button>}>
              {[...new Set(unchecked.map((u) => u.reason))].join(' ')} The margins below do not include {unchecked.length === 1 ? 'it' : 'them'}.
            </Banner>
          </div>
        )}
        {failed && <Banner tone="warn" title="The margins could not be measured" action={<Button size="sm" onClick={() => analyzeTrajectory(measured, currentStage(), true)}>Try again</Button>}>{last.error}</Banner>}
        {present && outdated.length > 0 && (
          <div className="mb-2">
            <Banner tone="warn" title={renamed ? `${plural(outdated.length, 'kept margin has', 'kept margins have')} an earlier name` : `${plural(outdated.length, 'kept margin is', 'kept margins are')} out of date`} action={readOnly || !updatable.length ? undefined : <Button size="sm" onClick={() => updateMargins(t, present)}>Update</Button>}>
              {renamed ? 'The path or the structure was renamed, or something else is said about it now. Reports and exports would still give the words of before.' : `The path or the anatomy has changed since. Reports and exports would still give the earlier ${outdated.length === 1 ? 'figure' : 'figures'}.`}
              {!readOnly && missing.length > 0 && ` Cannot be updated: ${missing.join(', ')}. ${missing.length === 1 ? 'It is hidden or no longer in this step. Show it, or delete the measurement.' : 'They are hidden or no longer in this step. Show them, or delete the measurements.'}`}
            </Banner>
          </div>
        )}
        {rows.length ? <div className={clsx(!analysis && 'opacity-55')}><ClearanceTable trajectory={t} rows={rows} keepable={!!present && !readOnly} /></div> : analysis && !unchecked.length ? <p className="text-[13px] text-dim">No structures to compare with.</p> : null}
        {absent.length > 0 && <p className="mt-2 text-xs text-dim">Not part of the model: {absent.join(', ')}. Nothing is known about their distance.</p>}
        <p className="mt-2 text-xs text-faint">{measuredFrom(measured)} Critical structures and fiber tracts are compared also while they are hidden. Geometry only: brain shift and image accuracy are not included.</p>
      </Section>

      <CompareSection selected={t.id} />

      <Section title="Views along the path" id="ws-scopes"><Scopes trajectory={t} inFront={t.purpose === 'surgical' ? (analysis?.before.map((s) => s.name) ?? []) : []} /></Section>
      <Section title="Notes" id="ws-trajectory-notes" defaultOpen={!!t.notes}>
        <TextArea label="" aria-label="Notes" rows={3} value={t.notes} disabled={readOnly} placeholder="Why this path, what to watch for" onChange={(e) => updateTrajectory(t.id, { notes: e.target.value }, 'Edit notes')} />
      </Section>
    </>
  );
}

/** Without a minus sign in front of zero */
const oneDecimal = (v: number) => (Math.abs(v) < 0.05 ? 0 : v).toFixed(1);

const TONES = { danger: 'text-danger', warn: 'text-warn', ok: 'text-ok' };

function ClearanceTable({ trajectory, rows, keepable }: { trajectory: Trajectory; rows: Clearance[]; keepable: boolean }) {
  const stage = useStage();
  // The server sends a large tract thinned: the counts are of the fibers that were analyzed.
  const thinned = rows.filter((r) => r.crossing && r.crossing.inFile > r.crossing.total);
  const open = rows.filter(openSurface).map((r) => r.name);
  // For what is known about their places
  useCase((s) => s.series);
  useCase((s) => s.tractograms);
  return (
    <table className="w-full text-[13px]">
      <thead className="text-left text-xs text-dim"><tr><th className="pb-1 font-normal">Structure</th><th className="pb-1 text-right font-normal">Inside</th><th className="pb-1 pl-3 text-right font-normal">Margin</th>{keepable && <th><span className="sr-only">Keep</span></th>}</tr></thead>
      <tbody>
        {rows.map((r) => {
          const inside = r.inside.reduce((sum, s) => sum + s.toMm - s.fromMm, 0);
          const kept = keepable && isMarginKept(trajectory, r, stage);
          const place = placeInDoubt(r.id);
          return (
            <tr key={r.id} className="border-t border-line hover:bg-raised">
              <td className="w-full max-w-0 py-1 pr-2">
                <button type="button" className="flex w-full items-center gap-1.5 text-left" onClick={() => setView({ cursor: r.onStructure })} title={`${r.name}: show the closest point`}>
                  <span className="size-2 shrink-0 rounded-full" style={{ background: r.color }} />
                  <span className={clsx('truncate', r.critical && 'font-medium')}>{r.name}</span>
                </button>
                {isEstimated(r.id) && <div className="pl-3.5"><MethodBadge method="estimated" /></div>}
                {place && <p className="truncate pl-3.5 text-xs text-warn" title={place.description}>{place.label}</p>}
                {r.crossing && <p className="truncate pl-3.5 text-xs text-dim" title="Fibers that pass through the corridor, of those that were analyzed.">{passingText(r.crossing)}</p>}
              </td>
              <td className="whitespace-nowrap py-1 text-right align-top text-dim">{inside ? <span className="num">{inside.toFixed(1)}</span> : openSurface(r) && <span className="text-xs">open surface</span>}</td>
              <td className={clsx('num whitespace-nowrap py-1 pl-3 text-right align-top', r.critical && TONES[marginTone(r)])}>{meetsLine(r) ? 'crosses' : oneDecimal(r.marginMm)}</td>
              {keepable && (
                <td className="w-7 py-0.5 pl-1 align-top">
                  <IconButton size="sm" label={kept ? 'Kept in this step' : 'Keep in this step'} description={kept ? undefined : 'Adds the margin to the measurements of this step, for the report and the exports.'} disabled={kept} onClick={() => keepMargin(trajectory, r)}>
                    {kept ? <Check size={13} /> : <Pin size={13} />}
                  </IconButton>
                </td>
              )}
            </tr>
          );
        })}
      </tbody>
      <caption className="caption-bottom pt-1 text-left text-xs text-faint">
        Values in mm. Critical structures are in bold.
        {open.length > 0 && <span className="block text-warn">{openMeaning(open)}</span>}
        {thinned.map((r) => <span key={r.id} className="block">{r.name}: {formatCount(r.crossing!.total)} of the {formatCount(r.crossing!.inFile)} fibers in the file were analyzed, thinned evenly.</span>)}
      </caption>
    </table>
  );
}

/** The paths of this step side by side, each with what its own analysis found. Shown when there is more than one. */
function CompareSection({ selected }: { selected: string }) {
  const stage = useStage();
  const { trajectories } = stage;
  const results = useAnalysis((s) => s.results);
  const tool = useView((s) => s.tool);
  // For the names and the places
  useCase((s) => s.meshes);
  useCase((s) => s.tractograms);
  useCase((s) => s.series);
  if (trajectories.length < 2) return null;
  return (
    <Section title="Compare trajectories" id="ws-compare">
      <table className="w-full text-[13px]">
        <thead className="text-left text-xs text-dim"><tr><th className="pb-1 font-normal">Trajectory</th><th className="pb-1 text-right font-normal">Length</th><th className="pb-1 pl-3 text-right font-normal">Margin</th><th className="pb-1 pl-3 text-right font-normal">Conflicts</th></tr></thead>
        <tbody>
          {trajectories.map((other) => {
            // Only shown paths and the selected one are kept analyzed: numbers of an earlier geometry are not put beside current ones.
            const compared = other.visible || other.id === selected;
            const measured = withCorridor(other, tool);
            const summary = summarize((compared && currentAnalysis(measured, stage)) || undefined);
            const tone = summary && summaryTone(summary);
            const last = results[other.id];
            const failure = compared && last?.status === 'error' && last.key === analysisKey(measured, stage) ? last.error : null;
            const waiting = !compared ? 'hidden' : failure ? 'failed' : '…';
            return (
              <tr key={other.id} className={clsx('border-t border-line hover:bg-raised', other.id === selected && 'bg-raised')}>
                <td className="w-full max-w-0 py-1 pr-2">
                  <button type="button" className="flex w-full items-center gap-1.5 text-left" aria-current={other.id === selected || undefined} onClick={() => setView({ selectedTrajectory: other.id })} title={other.id === selected ? other.name : `Select ${other.name}`}>
                    <span className="size-2 shrink-0 rounded-full" style={{ background: other.color }} />
                    <span className={clsx('truncate', other.id === selected && 'font-medium')}>{other.name}</span>
                    {other.preferred && <Star size={11} aria-label="Preferred approach" className="shrink-0 fill-current text-dim" />}
                  </button>
                </td>
                <td className="num whitespace-nowrap py-1 text-right text-dim">{pathLength(other.points).toFixed(1)}</td>
                {summary ? (
                  <>
                    <td className={clsx('whitespace-nowrap py-1 pl-3 text-right', tone && TONES[tone])} title={summary.nearest ? [`Closest: ${summary.nearest}.`, openMeaning(summary.open), summary.misplaced && `May not be in the right place: ${summary.misplaced.join(', ')}.`].filter(Boolean).join(' ') : 'No critical structure or tract to compare with.'}>
                      <span className="num">{summary.marginMm === null ? '–' : summary.crosses ? 'crosses' : oneDecimal(summary.marginMm)}</span>
                      {summary.open.length > 0 && <span className="block text-xs">open surface</span>}
                      {summary.misplaced && <span className="block text-xs">place in doubt</span>}
                    </td>
                    <td className={clsx('num whitespace-nowrap py-1 pl-3 text-right', summary.conflicts > 0 ? 'text-danger' : 'text-dim')}>
                      {summary.conflicts}
                      {summary.unchecked > 0 && <span className="text-warn" title={`${plural(summary.unchecked, 'critical structure or tract was', 'critical structures or tracts were')} not checked.`}> ?</span>}
                    </td>
                  </>
                ) : <td colSpan={2} className="whitespace-nowrap py-1 pl-3 text-right text-xs text-faint" title={failure ?? undefined}>{waiting}</td>}
              </tr>
            );
          })}
        </tbody>
        <caption className="caption-bottom pt-1 text-left text-xs text-faint">Values in mm. Margin: the smallest to a structure marked as critical or to a tract. Conflicts: how many of them the path or its corridor meets. Hidden trajectories are not analyzed.</caption>
      </table>
    </Section>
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
        <label className={row}><span className="text-dim">Diameter</span><NumberField className="w-24 shrink-0" value={implant.diameter_mm} min={0.5} max={12} step={0.1} decimals={2} unit="mm" ariaLabel="Diameter" onChange={(v) => set({ diameter_mm: v })} /></label>
        {implant.kind === 'screw' ? (
          <label className={row}><span className="text-dim">Length</span><NumberField className="w-24 shrink-0" value={implant.length_mm} min={10} max={120} step={1} decimals={0} unit="mm" ariaLabel="Length" onChange={(v) => set({ length_mm: v })} /></label>
        ) : (
          <>
            <label className={row}><span className="text-dim">Contacts</span><NumberField className="w-24 shrink-0" value={implant.contacts} min={1} max={18} step={1} decimals={0} ariaLabel="Number of contacts" onChange={(v) => set({ contacts: Math.round(v) })} /></label>
            <label className={row}><span className="text-dim">Contact length</span><NumberField className="w-24 shrink-0" value={implant.contact_length_mm} min={0.5} max={10} step={0.5} decimals={1} unit="mm" ariaLabel="Contact length" onChange={(v) => set({ contact_length_mm: v })} /></label>
            <label className={row}><span className="text-dim">Gap between contacts</span><NumberField className="w-24 shrink-0" value={implant.contact_spacing_mm} min={0} max={10} step={0.5} decimals={1} unit="mm" ariaLabel="Gap between contacts" onChange={(v) => set({ contact_spacing_mm: v })} /></label>
          </>
        )}
      </div>
      {implant.kind === 'screw' && <ScrewCheck trajectory={t} />}
    </Section>
  );
}

/** Whether the screw stays in bone and out of the canal. */
function ScrewCheck({ trajectory }: { trajectory: Trajectory }) {
  useFindings(trajectory.id); // draws this again once the screw is analyzed
  const analysis = currentAnalysis(trajectory, useStage());
  const structures = useCase((s) => s.meshes);
  if (!analysis) return null;
  const { screw } = analysis;
  const canal = analysis.structures.filter((c) => /canal|cord|nerve|dura/.test(structures.find((m) => m.id === c.id)?.structure ?? '')).sort((a, b) => a.marginMm - b.marginMm)[0];
  const entered = canal ? canalBreach(canal) : null;
  const side = screw?.direction ? breachSide(trajectory.points, screw.atMm, screw.direction) : null;
  return (
    <div className="mt-3 space-y-2 text-[13px]">
      {entered && <Banner tone="danger" title="Enters the canal">{entered}</Banner>}
      {!screw ? <Banner tone="info">There is no closed bone surface around the screw, so a breach cannot be checked.</Banner>
        : entered ? null
        : side ? (
          <Banner tone={screw.breachMm < 2 && side !== 'front' ? 'warn' : 'danger'} title={side === 'front' ? 'Leaves the vertebra in front' : 'Breach'}>
            {side === 'front' ? `The tip lies ${screw.breachMm.toFixed(1)} mm outside of the bone.` : `The shaft leaves the bone by ${screw.breachMm.toFixed(1)} mm ${SIDES[side]}, ${screw.atMm.toFixed(0)} mm from the entry point.`}
          </Banner>
        ) : <Banner tone={canal && (canal.marginMm < 2 || openSurface(canal)) ? 'warn' : 'ok'}>The shaft stays within the bone.</Banner>}
      <div>
        {screw && side !== 'front' && <Datum label="Gertzbein–Robbins grade" title="A: no breach, B: less than 2 mm, C: 2 to 4 mm, D: 4 to 6 mm, E: more. Judged along the whole shaft, not only in the pedicle.">{breachGrade(screw.breachMm)}</Datum>}
        {screw && <Datum label="Shaft in bone">{formatPercent(screw.inBone)}</Datum>}
        {canal && !entered && <Datum label="Margin to the canal" title={`Smallest distance between the shaft and “${canal.name}”.`}>{oneDecimal(canal.marginMm)} mm{openSurface(canal) && ', open surface'}</Datum>}
      </div>
    </div>
  );
}
type Side = 'medial' | 'lateral' | 'up' | 'down' | 'front';
const SIDES: Record<Exclude<Side, 'front'>, string> = { medial: 'towards the canal', lateral: 'to the side', up: 'upwards', down: 'downwards' };
function breachSide(points: Vec3[], atMm: number, direction: Vec3): Side {
  const axis = normalize(sub(points[points.length - 1], points[0]));
  if (dot(direction, axis) > 0.9) return 'front';
  const at = along(points[0], axis, atMm);
  const canal = canalAt(at[2]);
  const up = canal?.up ?? [0, 0, 1];
  // Without a canal the middle of the body is taken for it.
  const inwards = canal ? sub(canal.center, at) : ([-at[0], 0, 0] as Vec3);
  const medial = normalize(sub(inwards, scale(up, dot(inwards, up))));
  const [m, u] = [dot(direction, medial), dot(direction, up)];
  return Math.abs(m) > Math.abs(u) ? (m > 0 ? 'medial' : 'lateral') : u > 0 ? 'up' : 'down';
}

function Scopes({ trajectory: t, inFront }: { trajectory: Trajectory; inFront: string[] }) {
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
      {inFront.length > 0 && viewScope === 'microscope' ? (
        <p className="text-xs text-warn">In front of the entry point: {inFront.join(', ')}. A view from outside is blocked until {inFront.length === 1 ? 'it is' : 'they are'} opened, taken away or hidden.</p>
      ) : (
        <p className="text-xs text-faint">Closed layers are not cut away automatically. Open them first, or hide them.</p>
      )}
    </div>
  );
}

/** Position relative to the middle of the line between anterior and posterior commissure. */
function AcPcCoordinates({ point, acpc }: { point: Vec3; acpc: AcPc }) {
  return <p className="mt-3 text-[13px] text-dim">Target from the midcommissural point: <span className="num text-text">{formatAcPc(acpcCoordinates(point, acpc))}</span></p>;
}
