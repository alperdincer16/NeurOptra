/**
 * How close the tumor, what the simulated steps leave of it, and the resection cavity come to the
 * structures marked as critical and to the fiber tracts that are shown. Computed in the
 * background from the surfaces as the step shows them: geometry of the simulation, never a
 * prediction of the surgical result.
 */
import { create } from 'zustand';
import type { Measurement, PlanData, PlanStage, StageObject, Tractogram, Vec3 } from '@/lib/api/types';
import { formatCount, formatMeasure } from '@/lib/format';
import type { MeshData } from '@/lib/geometry/mesh';
import { dist, isIdentity } from '@/lib/vec';
import { hasSession, session } from '../session';
import { isLoose, tissueOf } from './anatomy';
import { findMesh, useCase } from './case';
import { changeStage, isSimulated } from './plan';
import { newId, now } from './plan-data';
import { placedMesh, reasonOf } from './surfaces';
import { tractLines, tractView } from './tracts';
import { setView } from './view';

/** Below this distance a row is pointed out, as the margin of a trajectory is */
export const CLOSE_MM = 5;

/** What the distances are measured from */
export interface DistanceSource {
  object: StageObject;
  name: string;
  kind: 'tumor' | 'cavity';
  /** Changed or created by a simulated step: what is left of a tumor, or a cavity */
  simulated: boolean;
}
export interface DistanceSetup {
  /** Changes with the surfaces that take part; a result is only current for the key it was computed for */
  key: string;
  sources: DistanceSource[];
  /** Structures marked as critical, also while they are hidden */
  targets: StageObject[];
  tracts: Tractogram[];
}

/**
 * What is measured in a step. Tumors count as the extent of resection counts them: the
 * reconstructed ones always, separated parts while they are shown. Cavities count also while
 * hidden: hiding one does not undo the resection.
 */
export function distanceSetup(data: Pick<PlanData, 'critical_mesh_ids'>, stage: Pick<PlanStage, 'objects'>): DistanceSetup {
  const critical = new Set(data.critical_mesh_ids);
  const sources: DistanceSource[] = [];
  const targets: StageObject[] = [];
  for (const object of stage.objects) {
    const mesh = findMesh(object.mesh_id);
    if (!mesh) continue;
    const tumor = tissueOf(mesh.structure) === 'tumor';
    if (mesh.structure === 'cavity') sources.push({ object, name: mesh.name, kind: 'cavity', simulated: true });
    else if (tumor && (object.visible || mesh.origin !== 'simulation')) sources.push({ object, name: mesh.name, kind: 'tumor', simulated: isSimulated(object) });
    else if (!tumor && critical.has(object.mesh_id) && !isLoose(mesh.structure)) targets.push(object);
  }
  const tracts = useCase.getState().tractograms.filter((tract) => tractView(tract.id).visible);
  const placed = (object: StageObject) => [object.version_id, isIdentity(object.transform) ? 0 : object.transform];
  return { key: JSON.stringify([sources.map((s) => placed(s.object)), targets.map(placed), tracts.map((t) => t.id)]), sources, targets, tracts };
}

export interface StepDistance {
  id: string;
  from: { meshId: string; versionId: string; name: string; kind: DistanceSource['kind']; simulated: boolean };
  to: { id: string; versionId: string | null; name: string; color: string; kind: 'mesh' | 'tract' };
  /** Smallest distance between the two surfaces, or between the surface and the fibers; 0 when they touch or cross */
  distanceMm: number;
  /**
   * `touching`: the surfaces touch or cross, or fibers pass through. `inside`: the structure, or
   * a separate part of it, lies inside the tumor or cavity without meeting its surface.
   * `around`: the tumor or cavity lies inside the structure. For these two the distance of the
   * surfaces is no clearance.
   */
  relation: 'apart' | 'touching' | 'inside' | 'around';
  onFrom: Vec3;
  onTo: Vec3;
  /** For tracts: fibers through the tumor or cavity, fibers within CLOSE_MM of it (those through included), those analyzed, and those in the file */
  fibers?: { through: number; within: number; total: number; inFile: number };
  /** Simulated as soon as one of the two surfaces was changed, moved or created by a simulated step */
  basis: 'original' | 'simulated';
}
export interface StepDistances {
  key: string;
  status: 'running' | 'ready';
  rows: StepDistance[];
  /** What should have been measured but could not be */
  unchecked: { name: string; reason: string }[];
}

export const useDistances = create<{ result: StepDistances | null }>(() => ({ result: null }));
export const resetDistances = (): void => useDistances.setState({ result: null }, true);

/**
 * Starts measuring unless the result is current. Rows of the geometry before stay until the new
 * ones arrive; the key says which they are. `again` repeats it for what could not be measured.
 */
export function measureDistances(setup: DistanceSetup, again = false): void {
  if (!hasSession()) return;
  const before = useDistances.getState().result;
  if (before?.key === setup.key && (before.status === 'running' || !again)) return;
  useDistances.setState({ result: { key: setup.key, status: 'running', rows: before?.rows ?? [], unchecked: before?.unchecked ?? [] } });
  const current = () => useDistances.getState().result?.key === setup.key;
  void compute(setup, current).then(
    (found) => current() && useDistances.setState({ result: { key: setup.key, status: 'ready', ...found } }),
    (error: unknown) => current() && useDistances.setState({ result: { key: setup.key, status: 'ready', rows: [], unchecked: [{ name: 'The distances', reason: reasonOf(error, 'They could not be calculated.') }] } }),
  );
}

async function compute({ sources, targets, tracts }: DistanceSetup, current: () => boolean): Promise<Pick<StepDistances, 'rows' | 'unchecked'>> {
  const { background } = session();
  const rows: StepDistance[] = [];
  const unchecked: StepDistances['unchecked'] = [];
  const several = sources.length > 1;
  for (const source of sources) {
    const from = { meshId: source.object.mesh_id, versionId: source.object.version_id, name: source.name, kind: source.kind, simulated: source.simulated };
    const failed = (name: string, error: unknown) => unchecked.push({ name: several ? `${source.name} to ${name}` : name, reason: reasonOf(error, 'The distance could not be calculated.') });
    let surface: MeshData;
    try {
      surface = await placedMesh(source.object);
    } catch (error) {
      unchecked.push({ name: source.name, reason: reasonOf(error, 'The surface could not be loaded.') });
      continue;
    }
    // Nothing is left of it in this step
    if (!surface.indices.length) continue;
    for (const target of targets) {
      // The step has changed meanwhile: the rest would be thrown away
      if (!current()) return { rows, unchecked };
      const mesh = findMesh(target.mesh_id);
      if (!mesh) continue;
      try {
        const other = await placedMesh(target);
        if (!other.indices.length) continue;
        const found = await background.surfaceRelation(surface, other);
        rows.push({
          id: `${from.versionId}|${target.version_id}`, from, to: { id: target.mesh_id, versionId: target.version_id, name: mesh.name, color: target.color, kind: 'mesh' },
          distanceMm: found.distanceMm, relation: found.relation === 'b-in-a' ? 'inside' : found.relation === 'a-in-b' ? 'around' : found.relation,
          onFrom: found.pointA, onTo: found.pointB, basis: source.simulated || isSimulated(target) ? 'simulated' : 'original',
        });
      } catch (error) {
        failed(mesh.name, error);
      }
    }
    for (const tract of tracts) {
      if (!current()) return { rows, unchecked };
      try {
        const lines = await tractLines(tract);
        const found = await background.fiberClearance(lines.points, lines.offsets, surface, CLOSE_MM);
        if (!found) continue;
        rows.push({
          id: `${from.versionId}|${tract.id}`, from, to: { id: tract.id, versionId: null, name: tract.name, color: tract.color, kind: 'tract' },
          distanceMm: found.distanceMm, relation: found.distanceMm === 0 ? 'touching' : 'apart', onFrom: found.pointB, onTo: found.pointA,
          fibers: { through: found.through, within: found.within, total: found.total, inFile: Math.max(found.total, tract.streamline_count) },
          basis: source.simulated ? 'simulated' : 'original',
        });
      } catch (error) {
        failed(tract.name, error);
      }
    }
  }
  return { rows, unchecked };
}

// ----------------------------------------------------------------- showing

export interface DistanceGroup { from: StepDistance['from']; rows: StepDistance[] }
/** The rows of each tumor or cavity, the closest first. What touches, crosses or lies inside comes before any distance. */
export function groupDistances(rows: StepDistance[]): DistanceGroup[] {
  const groups: DistanceGroup[] = [];
  for (const row of rows) {
    const group = groups.find((g) => g.from.meshId === row.from.meshId);
    if (group) group.rows.push(row);
    else groups.push({ from: row.from, rows: [row] });
  }
  const rank = (row: StepDistance): number => (row.relation === 'apart' ? row.distanceMm : 0);
  for (const group of groups) group.rows.sort((a, b) => rank(a) - rank(b) || a.to.name.localeCompare(b.to.name));
  return groups;
}

/** The colors of the margin of a trajectory: red where they meet, amber below 5 mm. */
export const distanceTone = (row: Pick<StepDistance, 'relation' | 'distanceMm'>): 'danger' | 'warn' | 'ok' => (row.relation !== 'apart' ? 'danger' : row.distanceMm < CLOSE_MM ? 'warn' : 'ok');

/**
 * What a row reads, in millimeters where there is a distance. A distance of 0 is written in
 * words: the surfaces touch or cross, or fibers pass through. One object inside the other has no
 * distance to show: the gap between their surfaces would read as a clearance.
 */
export function distanceText(row: Pick<StepDistance, 'relation' | 'distanceMm' | 'from' | 'to'>): string {
  if (row.relation === 'inside') return 'inside';
  if (row.relation === 'around') return `${row.from.kind} inside`;
  if (row.relation === 'touching') return row.to.kind === 'tract' ? 'crosses' : 'touches';
  // Apart, however little: never a plain zero
  return row.distanceMm < 0.05 ? '< 0.1' : row.distanceMm.toFixed(1);
}
/** The same in a sentence, for a tooltip. */
export function distanceMeaning(row: Pick<StepDistance, 'relation' | 'distanceMm' | 'from' | 'to'>): string {
  const [from, to] = [row.from.name, row.to.name];
  if (row.relation === 'inside') return `${to}, or a part of it, lies inside ${from}.`;
  if (row.relation === 'around') return `${from} lies inside ${to}.`;
  if (row.relation === 'touching') return row.to.kind === 'tract' ? `Fibers of ${to} pass through ${from}.` : `${from} and ${to} touch or cross.`;
  return `${formatMeasure(row.distanceMm, 'mm')} between ${from} and ${to} where they are closest.`;
}
/** What to say about the fibers of a tract: those that pass through, otherwise those that come close. */
export function fiberText(fibers: NonNullable<StepDistance['fibers']>): string {
  if (fibers.through > 0) return `${formatCount(fibers.through)} of ${formatCount(fibers.total)} fibers pass through`;
  if (fibers.within > 0) return `${formatCount(fibers.within)} of ${formatCount(fibers.total)} fibers within ${CLOSE_MM} mm`;
  return `${formatCount(fibers.total)} fibers, none within ${CLOSE_MM} mm`;
}

// ----------------------------------------------------------------- keeping

/**
 * The measurement a row is kept as. Null where one object lies inside the other: there is no
 * distance to keep. A distance of 0 is named as what it is, so that the report says it too.
 */
export function keptAs(row: StepDistance): Pick<Measurement, 'type' | 'label' | 'points' | 'value' | 'unit' | 'basis' | 'source' | 'mesh_version_ids'> | null {
  if (row.relation === 'inside' || row.relation === 'around') return null;
  const label = row.relation === 'touching' ? distanceMeaning(row).replace(/\.$/, '') : `Distance from ${row.from.name} to ${row.to.name}`;
  return {
    type: 'clearance', label, points: [row.onFrom, row.onTo], value: row.distanceMm, unit: 'mm',
    basis: row.basis, source: 'model', mesh_version_ids: row.to.versionId ? [row.from.versionId, row.to.versionId] : [row.from.versionId],
  };
}
/** Whether the step holds this row as a measurement already, whatever it was named since. */
export function isKept(row: StepDistance, stage: Pick<PlanStage, 'measurements'>): boolean {
  return stage.measurements.some((m) => m.type === 'clearance' && m.points.length === 2 && dist(m.points[0], row.onFrom) < 1e-6 && dist(m.points[1], row.onTo) < 1e-6);
}
/** Writes a row into the step as a measurement, so that it reaches the report and the exports. */
export function keepDistance(row: StepDistance): void {
  const kept = keptAs(row);
  if (!kept) return;
  const measurement: Measurement = { id: newId(), created_at: now(), ...kept };
  changeStage(`Measure ${formatMeasure(kept.value, kept.unit)}`, (stage) => ({ ...stage, measurements: [...stage.measurements, measurement] }));
  setView({ selectedMeasurement: measurement.id });
}
