/**
 * How the margin between a path and a structure is worded: in the panel of the path, for a screw,
 * and as a measurement kept in the step. The margins come from state/analysis.ts.
 */
import type { Measurement, PlanStage, Trajectory, Vec3 } from '@/lib/api/types';
import { formatCount } from '@/lib/format';
import { dist, lerp } from '@/lib/vec';
import { cutsInto, meetsLine, openSurface, type Clearance, type PathSummary } from './analysis';
import { CLOSE_MM, placeInDoubt } from './distances';
import { changedSince, isEstimated, keptLabel } from './kept';
import { changeStage, isSimulated, stageObjectOf } from './plan';
import { newId, now } from './plan-data';

type Tone = 'danger' | 'warn' | 'ok';
/** Red where the path meets the structure, amber below 5 mm. In doubt it is never all right: the path may run inside an open surface, or the structure may not be in the right place. */
const toneOf = (meets: boolean, marginMm: number, doubt: boolean): Tone => (meets ? 'danger' : marginMm < CLOSE_MM || doubt ? 'warn' : 'ok');
export const marginTone = (c: Pick<Clearance, 'id' | 'kind' | 'marginMm' | 'distanceMm' | 'inside' | 'crossing' | 'open'>): Tone => toneOf(cutsInto(c), c.marginMm, openSurface(c) || !!placeInDoubt(c.id));
/** The same for all that a path was compared with */
export const summaryTone = (summary: PathSummary): Tone | null => (summary.marginMm === null ? null : toneOf(summary.conflicts > 0, summary.marginMm, summary.open.length > 0 || !!summary.misplaced));

/** How many fibers of a tract pass through the corridor, of those that were analyzed */
export const passingText = ({ count, total }: NonNullable<Clearance['crossing']>): string =>
  (count > 0 ? `${formatCount(count)} of ${formatCount(total)} fibers pass through` : `${formatCount(total)} fibers, none pass through`);

const CUTS: Record<NonNullable<Clearance['cut']>, string> = { through: 'the screw passes through it', tip: 'the tip of the screw reaches into it', unknown: 'the screw reaches into it' };
/**
 * What a screw does to the canal or a nerve, or null while it stays outside. How deep it reaches is
 * known only while its axis stays outside a closed surface: once the axis runs through the
 * structure the margin is the radius of the screw, and the shaft reaches deeper than that. Nor is
 * the margin the depth where only the tip reaches in, or where the shaft takes up the whole
 * thickness of the structure.
 */
export function canalBreach(canal: Pick<Clearance, 'name' | 'kind' | 'distanceMm' | 'marginMm' | 'inside' | 'open' | 'cut'>): string | null {
  if (meetsLine(canal)) return `${canal.name}: ${CUTS.through}.`;
  if (canal.marginMm >= 0) return null;
  if (openSurface(canal)) return `${canal.name}: the screw meets its surface. The surface is open, so how deep the screw reaches cannot be determined.`;
  if (canal.marginMm > -0.05) return `${canal.name}: the screw touches it.`;
  return `${canal.name}: ${canal.cut ? CUTS[canal.cut] : `the screw reaches ${(-canal.marginMm).toFixed(1)} mm into it`}.`;
}

// ----------------------------------------------------------------- keeping

type Shape = NonNullable<Measurement['trajectory_shape']>;
const shapeOf = ({ points, corridor, implant }: Trajectory): Shape => ({ points, corridor, implant });

/** From the wall of the corridor or implant to the structure, as long as the margin; from the center line where there is no room between them. */
const marginLine = (c: Clearance): [Vec3, Vec3] => [c.marginMm > 0 && c.distanceMm > 0 ? lerp(c.onStructure, c.onPath, c.marginMm / c.distanceMm) : c.onPath, c.onStructure];

/**
 * The measurement that the margin of a path is kept as, so that it reaches the report and the
 * exports: the figure of its panel, and in the label what the panel says about it. The rows have
 * to come from the present analysis of the path. "Crosses" has no figure there and is kept as 0.
 */
export function marginAsKept(trajectory: Trajectory, c: Clearance): Omit<Measurement, 'id' | 'created_at'> {
  const crosses = meetsLine(c);
  const room = trajectory.corridor.shape === 'none' ? trajectory.name : `Corridor of ${trajectory.name}`;
  const name = crosses ? `${trajectory.name} crosses ${c.name}` : c.marginMm < 0 ? `${room} cuts into ${c.name}` : `Margin of ${trajectory.name} to ${c.name}`;
  const label = keptLabel(name, { estimated: isEstimated(c.id), open: openSurface(c), place: placeInDoubt(c.id), passing: c.crossing?.count ? passingText(c.crossing) : undefined, fibers: c.crossing });
  const object = c.kind === 'mesh' ? stageObjectOf(c.id) : undefined;
  return {
    type: 'clearance', label, kept_label: label,
    // Without a minus sign in front of zero
    points: marginLine(c), value: crosses || Math.abs(c.marginMm) < 0.05 ? 0 : c.marginMm, unit: 'mm',
    basis: object && isSimulated(object) ? 'simulated' : 'original', source: 'model', mesh_version_ids: object ? [object.version_id] : [], mesh_transforms: object ? [object.transform] : [],
    trajectory_id: trajectory.id, structure_id: c.id, trajectory_shape: shapeOf(trajectory),
  };
}

type Step = Pick<PlanStage, 'measurements' | 'objects'>;
const isMarginOf = (m: Measurement, trajectory: Trajectory, c: Clearance): boolean => m.trajectory_id === trajectory.id && m.structure_id === c.id;
/** Of a label that a person has changed only the figure counts: it names the path and the structure as they want. */
const says = (m: Measurement, now: Pick<Measurement, 'value' | 'points' | 'basis' | 'label'>): boolean =>
  Math.abs(m.value - now.value) < 1e-6 && m.basis === now.basis && m.points.length === now.points.length && m.points.every((p, i) => dist(p, now.points[i]) < 1e-6)
  && (m.label !== m.kept_label || m.label === now.label);
/**
 * Whether a kept margin is that of the path and the surface as the step has them, and says the
 * same as the row of the path's present analysis; without a row nothing more can be asked. By the
 * first half the panel of a measurement, reports and tables mark a margin as out of date as well.
 */
function holds(m: Measurement, trajectory: Trajectory, row: Clearance | undefined, { objects }: Step): boolean {
  if (changedSince(m, { objects, trajectories: [trajectory] })) return false;
  return !row || says(m, marginAsKept(trajectory, row));
}

/** Whether the step holds this margin as a measurement already, whatever it was named since. */
export const isMarginKept = (trajectory: Trajectory, c: Clearance, stage: Step): boolean =>
  stage.measurements.some((m) => isMarginOf(m, trajectory, c) && holds(m, trajectory, c, stage));

/** The present margin in place of an earlier one of the same path and structure. A name that a person gave that one stays. */
function inPlaceOf(earlier: Measurement | undefined, trajectory: Trajectory, c: Clearance): ReturnType<typeof marginAsKept> {
  const margin = marginAsKept(trajectory, c);
  return earlier?.kept_label !== undefined && earlier.label !== earlier.kept_label ? { ...margin, label: earlier.label } : margin;
}

/** Writes a margin into the step as a measurement. It takes the place of an earlier one of the same path and structure. */
export function keepMargin(trajectory: Trajectory, c: Clearance): void {
  changeStage(`Keep margin to ${c.name}`, (stage) => {
    const earlier = stage.measurements.find((m) => isMarginOf(m, trajectory, c));
    return { ...stage, measurements: [...stage.measurements.filter((m) => !isMarginOf(m, trajectory, c)), { id: newId(), created_at: now(), ...inPlaceOf(earlier, trajectory, c) }] };
  });
}

/**
 * Margins kept of this path that are not those of its present analysis, of which `rows` are: the
 * path was changed since, or the structure. A report would still give the earlier figure.
 */
export const outdatedMargins = (trajectory: Trajectory, rows: Clearance[], stage: Step): Measurement[] =>
  stage.measurements.filter((m) => m.trajectory_id === trajectory.id && !holds(m, trajectory, rows.find((c) => c.id === m.structure_id), stage));

/** Whether all that is out of date in these is their name: the path or the structure was called otherwise when they were kept, or something else was said about it. */
export const onlyRenamed = (margins: Measurement[], trajectory: Trajectory, rows: Clearance[], stage: Step): boolean =>
  margins.every((m) => {
    const row = rows.find((c) => c.id === m.structure_id);
    return !!row && holds({ ...m, kept_label: undefined }, trajectory, row, stage);
  });

/** Gives them their present figures. What the path is not compared with now has none, and stays as it was kept. */
export function updateMargins(trajectory: Trajectory, rows: Clearance[]): void {
  changeStage('Update kept margins', (stage) => {
    const outdated = new Set(outdatedMargins(trajectory, rows, stage));
    const updated = (m: Measurement): Measurement => {
      const row = outdated.has(m) ? rows.find((c) => c.id === m.structure_id) : undefined;
      return row ? { id: m.id, created_at: now(), ...inPlaceOf(m, trajectory, row) } : m;
    };
    return { ...stage, measurements: stage.measurements.map(updated) };
  });
}
