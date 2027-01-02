/**
 * How close the tumor, what the simulated steps leave of it, and the resection cavity come to the
 * structures marked as critical and to the fiber tracts, shown or not. Computed in the background
 * from the surfaces as the step has them: geometry of the simulation, never a prediction of the
 * surgical result.
 */
import { create } from 'zustand';
import type { Matrix4Elements, Measurement, PlanData, PlanStage, StageObject, Tractogram, Vec3 } from '@/lib/api/types';
import { formatCount, formatMeasure } from '@/lib/format';
import type { MeshData } from '@/lib/geometry/mesh';
import { dist, isIdentity } from '@/lib/vec';
import { hasSession, session } from '../session';
import { placeNote, placesItself, seriesBehind, tractNote, unalignedNote, type PlaceNote } from './alignment';
import { isLoose, tissueOf } from './anatomy';
import { findMesh, useCase } from './case';
import { isEstimated, keptLabel, onSameSurfaces } from './kept';
import { pieceAs, sourceOf } from './places';
import { changeStage, isSimulated } from './plan';
import { newId, now } from './plan-data';
import { placedMesh, reasonOf } from './surfaces';
import { tractLines } from './tracts';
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
  /** Changes with the surfaces that take part and with their names; a result is only current for the key it was computed for */
  key: string;
  sources: DistanceSource[];
  /** Structures marked as critical, also while they are hidden */
  targets: StageObject[];
  /** Also while they are hidden */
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
  const tracts = useCase.getState().tractograms;
  const placed = (object: StageObject) => [object.version_id, isIdentity(object.transform) ? 0 : object.transform, findMesh(object.mesh_id)?.name];
  return { key: JSON.stringify([sources.map((s) => placed(s.object)), targets.map(placed), tracts.map((t) => [t.id, t.name])]), sources, targets, tracts };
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
  /** Names of those of the two whose surface is open. What lies inside of it cannot be determined, so the distance is no clearance either. */
  open: string[];
  onFrom: Vec3;
  onTo: Vec3;
  /** For tracts: fibers through the tumor or cavity, fibers within CLOSE_MM of it (those through included), those analyzed, and those in the file */
  fibers?: { through: number; within: number; total: number; inFile: number };
  /** Simulated as soon as one of the two surfaces was changed, moved or created by a simulated step */
  basis: 'original' | 'simulated';
  /** Where the surfaces lay that it was measured between, that of the tumor or cavity first */
  transforms: Matrix4Elements[];
}
export interface StepDistances {
  key: string;
  status: 'running' | 'ready';
  rows: StepDistance[];
  /** What should have been measured but could not be */
  unchecked: { name: string; reason: string }[];
}

/** Whether surfaces enclose a volume, by version: where a step shows one makes no difference */
const closed = new Map<string, boolean>();
export const useDistances = create<{ result: StepDistances | null }>(() => ({ result: null }));
export const resetDistances = (): void => {
  closed.clear();
  useDistances.setState({ result: null }, true);
};

async function isClosed({ version_id }: StageObject, surface: MeshData): Promise<boolean> {
  const known = closed.get(version_id);
  if (known !== undefined) return known;
  const { volumeMm3 } = await session().background.measure(surface);
  closed.set(version_id, volumeMm3 !== null);
  return volumeMm3 !== null;
}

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
    let open: string[];
    try {
      surface = await placedMesh(source.object);
      // Nothing is left of it in this step
      if (!surface.indices.length) continue;
      open = (await isClosed(source.object, surface)) ? [] : [source.name];
    } catch (error) {
      unchecked.push({ name: source.name, reason: reasonOf(error, 'The surface could not be loaded.') });
      continue;
    }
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
          open: (await isClosed(target, other)) ? open : [...open, mesh.name],
          onFrom: found.pointA, onTo: found.pointB, basis: source.simulated || isSimulated(target) ? 'simulated' : 'original', transforms: [source.object.transform, target.transform],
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
          distanceMm: found.distanceMm, relation: found.distanceMm === 0 ? 'touching' : 'apart', open, onFrom: found.pointB, onTo: found.pointA,
          fibers: { through: found.through, within: found.within, total: found.total, inFile: Math.max(found.total, tract.streamline_count) },
          basis: source.simulated ? 'simulated' : 'original', transforms: [source.object.transform],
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

/** A structure or a tract, as far as its place is concerned: why it may not be in the right one, and the series that it lies with, wherever that is. */
function standing(id: string, versionId?: string | null): { doubt: PlaceNote | null; series?: string | null } {
  const { segmentations, series, tractograms } = useCase.getState();
  const tract = tractograms.find((t) => t.id === id);
  if (tract) return { doubt: tractNote(tract), series: tract.outdated ? null : tract.series_id };
  const found = findMesh(id);
  if (!found) return { doubt: null };
  const mesh = pieceAs(found, versionId);
  // A piece speaks for itself, and has to once the structure is gone that it was cut from.
  const source = placesItself(mesh) ? mesh : sourceOf(found, versionId);
  // "Out of date" can also mean that only the mask has changed, which moves nothing.
  const doubt = source.left_behind ? placeNote(mesh, source, segmentations, series) : unalignedNote(source, segmentations, series);
  return { doubt, series: source.left_behind ? null : seriesBehind(source, segmentations) };
}
/** Why a structure, as the step shows it, or a tract may not be in the right place. How far it is from a path then says nothing about the patient. */
export const placeInDoubt = (id: string): PlaceNote | null => standing(id).doubt;
/** The same for a distance between two. What belongs to one series lies right to each other, also where that is not aligned. */
export function placeOfDistance({ from, to }: Pick<StepDistance, 'from' | 'to'>): PlaceNote | null {
  const [a, b] = [standing(from.meshId, from.versionId), standing(to.id, to.versionId)];
  if (a.series && a.series === b.series) return null;
  const found = [{ name: from.name, doubt: a.doubt }, { name: to.name, doubt: b.doubt }].filter(({ doubt }) => doubt);
  return found.length ? { ...found[0].doubt!, description: found.map(({ name, doubt }) => `${name}: ${doubt!.description}`).join(' ') } : null;
}
/** The colors of the margin of a trajectory: red where they meet, amber below 5 mm. An open surface is never all right: one may lie inside the other. Nor is a distance to what may not be in the right place. */
export const distanceTone = (row: Pick<StepDistance, 'relation' | 'distanceMm'> & Partial<Pick<StepDistance, 'open'>>, place: PlaceNote | null = null): 'danger' | 'warn' | 'ok' =>
  (row.relation !== 'apart' ? 'danger' : row.distanceMm < CLOSE_MM || row.open?.length || place ? 'warn' : 'ok');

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
/** Why a distance to or from open surfaces is no clearance; empty when all are closed. */
export function openMeaning(open: string[]): string {
  if (!open.length) return '';
  if (open.length === 1) return `The surface of ${open[0]} is open, so what lies inside it cannot be determined.`;
  return `The surfaces of ${open.slice(0, -1).join(', ')} and ${open[open.length - 1]} are open, so what lies inside them cannot be determined.`;
}
/** What to say about the fibers of a tract: those that pass through, otherwise those that come close. Fibers that lie inside an open surface are not known to. */
export function fiberText(fibers: NonNullable<StepDistance['fibers']>, open = false): string {
  if (fibers.through > 0) return `${open ? 'at least ' : ''}${formatCount(fibers.through)} of ${formatCount(fibers.total)} fibers pass through`;
  const close = `within ${CLOSE_MM} mm${open ? ' of the open surface' : ''}`;
  return fibers.within > 0 ? `${formatCount(fibers.within)} of ${formatCount(fibers.total)} fibers ${close}` : `${formatCount(fibers.total)} fibers, none ${close}`;
}

// ----------------------------------------------------------------- keeping

/**
 * The measurement a row is kept as. Null where one object lies inside the other: there is no
 * distance to keep. A distance of 0 is named as what it is, so that the report says it too, and
 * so is what the panel says about a figure: an open surface, an estimated structure, a thinned tract,
 * a place that nothing confirms.
 */
export function keptAs(row: StepDistance): Pick<Measurement, 'type' | 'label' | 'points' | 'value' | 'unit' | 'basis' | 'source' | 'mesh_version_ids' | 'mesh_transforms'> | null {
  if (row.relation === 'inside' || row.relation === 'around') return null;
  const name = row.relation === 'touching' ? distanceMeaning(row).replace(/\.$/, '') : `Distance from ${row.from.name} to ${row.to.name}`;
  const label = keptLabel(name, { estimated: isEstimated(row.from.meshId) || isEstimated(row.to.id), open: row.open.length > 0, place: placeOfDistance(row), fibers: row.fibers });
  return {
    type: 'clearance', label, points: [row.onFrom, row.onTo], value: row.distanceMm, unit: 'mm',
    basis: row.basis, source: 'model', mesh_version_ids: row.to.versionId ? [row.from.versionId, row.to.versionId] : [row.from.versionId], mesh_transforms: row.transforms,
  };
}
/**
 * Whether the step holds this row as a measurement already, whatever it was named since. One that
 * was taken on another surface, or before one was moved, is not it, also where the two are closest
 * as before: a report calls that one out of date.
 */
export function isKept(row: StepDistance, stage: Pick<PlanStage, 'measurements' | 'objects'>): boolean {
  const now = keptAs(row);
  return !!now && stage.measurements.some((m) =>
    m.type === now.type && m.basis === now.basis && m.mesh_version_ids.join() === now.mesh_version_ids.join() && onSameSurfaces(m, stage) && m.points.length === 2 && m.points.every((p, i) => dist(p, now.points[i]) < 1e-6));
}
/** Writes a row into the step as a measurement, so that it reaches the report and the exports. */
export function keepDistance(row: StepDistance): void {
  const kept = keptAs(row);
  if (!kept) return;
  const measurement: Measurement = { id: newId(), created_at: now(), ...kept };
  changeStage(`Measure ${formatMeasure(kept.value, kept.unit)}`, (stage) => ({ ...stage, measurements: [...stage.measurements, measurement] }));
  setView({ selectedMeasurement: measurement.id });
}
