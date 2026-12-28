/** Repair, optimization and combination of surfaces. Every tool reports how far it moved the surface. */
import { toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { MeshVersion } from '@/lib/api/types';
import { GeometryError, type MeshQuality, type RepairReport } from '@/lib/geometry/contract';
import { transformMesh, type MeshData } from '@/lib/geometry/mesh';
import { formatCount, formatMm, formatVolume, plural } from '@/lib/format';
import { IDENTITY, isIdentity } from '@/lib/vec';
import { session } from '../session';
import { findMesh, findSeries, putSegmentation } from './case';
import { commitEdit, editable, inWorld, selectedFaces, setSelection, startedOn, stoppable, type EditStart } from './edit';
import { TOLERANCE_MM } from './measures';
import { baseVersion, busy, commit, replaceReconstruction } from './operations';
import { currentStage, setByHand, stageObjectOf, undo, usePlan } from './plan';
import { hasUnsaved, save } from './sync';
import { view } from './view';

interface Outcome { mesh: MeshData; /** Largest distance between old and new surface, when the tool knows it */ errorMm?: number; note?: string }
interface Options {
  /** Compare old and new surface afterwards */
  compare?: boolean;
  /** Works on the selected triangles if there are some */
  region?: boolean;
  keepSelection?: boolean;
}

/** Runs a tool on the selected structure, stores the result and says what it did to the shape. */
async function change(label: string, busyLabel: string, run: (data: MeshData, faces: Uint32Array | undefined) => Promise<Outcome>, options: Options = {}): Promise<void> {
  const target = editable();
  if (!target) return;
  const { object, start } = target;
  const { mesh_id: id } = object;
  const name = findMesh(id)?.name ?? 'structure';
  const faces = options.region ? selectedFaces() : undefined;
  await busy(busyLabel, () => stoppable(busyLabel, async () => {
    // Work that another tool held back has been written by now, possibly onto this structure.
    startedOn(id, start);
    const data = inWorld(target.data, object.transform);
    const { mesh, errorMm, note } = await run(data, faces);
    if (mesh === data) return void toast.info(note ?? 'Nothing had to be changed.');
    const moved = errorMm ?? (options.compare ? (await session().geometry.deviation(mesh, data)).maxMm : null);
    await commitEdit(id, mesh, `${label} ${name}${faces ? ' (region)' : ''}`, { type: 'optimize', keepSelection: options.keepSelection, start, placed: IDENTITY });
    const done = label.replace(/ of$/, '');
    const text = [note, moved === null ? null : moved < 0.005 ? 'The shape did not change.' : `The surface moved by up to ${formatMm(moved)}.`].filter(Boolean).join(' ');
    if (moved !== null && moved > TOLERANCE_MM) {
      toast.warn(`${done}: check the result`, { description: `${text} That is more than ${TOLERANCE_MM} mm. Compare it with the images or undo.`, action: { label: 'Undo', run: () => void undo() }, durationMs: 12_000 });
    } else if (text) toast.success(`${done} finished`, { description: text });
  }));
}

export const smoothMesh = (method: 'taubin' | 'laplacian', iterations: number, strength: number): Promise<void> =>
  change('Smooth', 'Smoothing', async (data, faces) => ({ mesh: await session().geometry.smooth(data, { method, iterations, strength, faces }) }), { compare: true, region: true, keepSelection: true });

export const simplifyMesh = (limit: { targetTriangles?: number; toleranceMm?: number }): Promise<void> =>
  change('Simplify', 'Reducing triangles', async (data) => {
    const { mesh, errorMm } = await session().geometry.simplify(data, limit);
    if (mesh.indices.length >= data.indices.length) return { mesh: data, note: 'The surface has no triangles to spare within that limit.' };
    return { mesh, errorMm, note: `${formatCount(data.indices.length / 3)} → ${formatCount(mesh.indices.length / 3)} triangles.` };
  });
export const remeshMesh = (edgeLengthMm: number): Promise<void> =>
  change('Remesh', 'Remeshing', async (data, faces) => {
    const { mesh, errorMm } = await session().geometry.remesh(data, { edgeLengthMm, faces });
    return { mesh, errorMm, note: `${formatCount(mesh.indices.length / 3)} even triangles.` };
  }, { region: true });
export const subdivideMesh = (method: 'midpoint' | 'loop'): Promise<void> =>
  change('Subdivide', 'Subdividing', async (data, faces) => {
    const mesh = await session().geometry.subdivide(data, { method, faces });
    return { mesh, errorMm: method === 'midpoint' ? 0 : undefined, note: `${formatCount(mesh.indices.length / 3)} triangles.` };
  }, { compare: method === 'loop', region: true });

const describe = (r: RepairReport): string => {
  const parts = [
    r.weldedVertices && plural(r.weldedVertices, 'duplicate vertex', 'duplicate vertices'), r.removedDuplicateTriangles && plural(r.removedDuplicateTriangles, 'double triangle'), r.removedDegenerate && plural(r.removedDegenerate, 'degenerate triangle'),
    r.flippedTriangles && plural(r.flippedTriangles, 'turned triangle'), r.resolvedNonManifoldEdges && plural(r.resolvedNonManifoldEdges, 'non-manifold edge'), r.resolvedNonManifoldVertices && plural(r.resolvedNonManifoldVertices, 'non-manifold vertex', 'non-manifold vertices'),
    r.filledHoles && plural(r.filledHoles, 'hole'), r.removedComponents && plural(r.removedComponents, 'loose fragment'),
  ].filter(Boolean);
  return parts.length ? `Repaired: ${parts.join(', ')}.` : '';
};
export const repairMesh = (options: { holesMm: number; fragmentsMm3: number }): Promise<void> =>
  change('Repair', 'Repairing', async (data) => {
    const { mesh, report } = await session().geometry.repair(data, { fillHolesUpToPerimeterMm: options.holesMm, removeComponentsBelowMm3: options.fragmentsMm3 });
    const { boundaryLoops, boundaryEdges } = await session().geometry.quality(mesh);
    const open = boundaryLoops || boundaryEdges ? `${plural(Math.max(1, boundaryLoops), 'hole')} with a rim longer than ${formatMm(options.holesMm)} ${boundaryLoops > 1 ? 'are' : 'is'} still open. Raise the limit or use “Fill holes”.` : '';
    const note = describe(report);
    return note ? { mesh, note: [note, open].filter(Boolean).join(' ') } : { mesh: data, note: open ? `No other defects. ${open}` : 'No defects found.' };
  }, { compare: true });
export const fillMeshHoles = (): Promise<void> =>
  change('Fill holes', 'Filling holes', async (data, nearFaces) => {
    const { mesh, filled } = await session().geometry.fillHoles(data, { nearFaces });
    return filled ? { mesh, note: `${plural(filled, 'hole')} closed. The new area is interpolated, not anatomy.` } : { mesh: data, note: 'There are no holes.' };
  }, { region: true });
export const closeMesh = (voxelMm: number): Promise<void> =>
  change('Make watertight', 'Rebuilding a closed surface', async (data) => session().geometry.makeWatertight(data, { voxelMm }));
export const flipNormals = (): Promise<void> =>
  change('Flip normals of', 'Turning triangles', (data) => {
    const indices = data.indices.slice();
    for (let i = 0; i < indices.length; i += 3) [indices[i + 1], indices[i + 2]] = [indices[i + 2], indices[i + 1]];
    return Promise.resolve({ mesh: { positions: data.positions, indices }, note: 'Inside and outside were exchanged.' });
  });
export const thickenMesh = (thicknessMm: number): Promise<void> =>
  change('Thicken', 'Building a solid sheet', async (data) => ({ mesh: await session().geometry.thicken(data, { thicknessMm }), note: `${formatMm(thicknessMm)} thick, towards the inside.` }));

// ------------------------------------------------------- selected triangles

const needRegion = (): Uint32Array | null => {
  const faces = selectedFaces();
  if (faces?.length) return faces;
  toast.info('Select a region first', { description: 'Use Select with vertices, edges or faces.' });
  return null;
};
export async function extrudeRegion(distanceMm: number): Promise<void> {
  if (needRegion()) await change('Extrude', 'Extruding', async (data, faces) => ({ mesh: await session().geometry.extrude(data, { faces: faces!, distanceMm }) }), { region: true });
}
export async function deleteRegion(): Promise<void> {
  if (needRegion()) await change('Delete triangles of', 'Deleting', async (data, faces) => ({ mesh: await session().geometry.deleteFaces(data, faces!), note: 'The surface is open there now.' }), { region: true });
}
/** The selected triangles become a structure of their own. */
export async function separateRegion(): Promise<void> {
  const faces = needRegion();
  const target = faces && editable();
  if (!target) return;
  const { object, data, start } = target;
  const mesh = findMesh(object.mesh_id)!;
  await busy('Separating the region', async () => {
    const { selected, rest } = await session().geometry.extractFaces(data, faces);
    if (!rest.indices.length) return void toast.info('The whole surface is selected.');
    const world = (m: MeshData) => inWorld(m, object.transform);
    startedOn(mesh.id, start);
    await commit('separate', {
      label: `Separate part of ${mesh.name}`, params: { mesh_id: mesh.id }, changes: [{ meshId: mesh.id, mesh: world(rest) }],
      created: [{ name: `${mesh.name} (part)`, structure: mesh.structure, group: mesh.group, color: object.color, opacity: object.opacity, parentMeshId: mesh.id, label: 'Separated', mesh: world(selected) }],
    }, start.stageId);
    setSelection(null, null);
  });
}

// ---------------------------------------------------------- several objects

/** More parts than this are fragments, which stay together in one structure */
const MOST_PARTS = 12;
export async function separateParts(): Promise<void> {
  const target = editable();
  if (!target) return;
  const { object, data, start } = target;
  const mesh = findMesh(object.mesh_id)!;
  await busy('Separating loose parts', async () => {
    const { geometry } = session();
    const parts = await geometry.separate(data);
    if (parts.length < 2) return void toast.info(`“${mesh.name}” is a single piece.`);
    const [largest, ...others] = parts;
    const kept = others.slice(0, MOST_PARTS - 1);
    const small = others.slice(MOST_PARTS - 1);
    const world = (m: MeshData) => inWorld(m, object.transform);
    const spec = { structure: mesh.structure, group: mesh.group, color: object.color, opacity: object.opacity, parentMeshId: mesh.id, label: 'Separated' };
    const fragments = small.length ? [{ ...spec, name: `${mesh.name}, fragments`, mesh: world(await geometry.merge(small)) }] : [];
    startedOn(mesh.id, start);
    await commit('separate', {
      label: `Separate ${mesh.name}`, params: { mesh_id: mesh.id }, changes: [{ meshId: mesh.id, mesh: world(largest) }],
      created: [...kept.map((part, i) => ({ ...spec, name: `${mesh.name}, part ${i + 2}`, mesh: world(part) })), ...fragments],
    }, start.stageId);
    toast.success(`${parts.length} parts`, { description: 'The largest keeps the name; the others are new structures in this step.' });
  });
}

export type BooleanKind = 'union' | 'subtract' | 'intersect';
const VERBS: Record<BooleanKind, string> = { union: 'Unite', subtract: 'Subtract', intersect: 'Intersect' };
/**
 * The second structure of a combination, where the step shows it. It may be hidden, and then
 * nothing has loaded it yet.
 */
async function secondSurface(otherId: string, read: EditStart): Promise<MeshData> {
  const data = await session().meshes.load({ id: read.versionId, triangle_count: 0 }, 0);
  startedOn(otherId, read);
  return inWorld(data, read.transform);
}
export async function combineMeshes(otherId: string, kind: BooleanKind): Promise<void> {
  const other = stageObjectOf(otherId);
  const otherName = findMesh(otherId)?.name;
  if (!other) return;
  const read: EditStart = { stageId: currentStage().id, versionId: other.version_id, transform: other.transform };
  await change(kind === 'subtract' ? `Subtract ${otherName} from` : `${VERBS[kind]} ${otherName} with`, 'Combining', async (data) => {
    const mesh = await session().geometry.boolean(data, await secondSurface(otherId, read), kind);
    // The result holds for the second structure as it was read.
    startedOn(otherId, read);
    return { mesh };
  });
}

/** Less than this cannot be seen in any volume that is shown */
const SHARED_MM3 = 1;
/**
 * Volume that two closed solids have in common: 0 when they are apart or one of them encloses
 * nothing, null when that cannot be told.
 */
async function sharedVolume(a: MeshData, b: MeshData): Promise<number | null> {
  const { geometry } = session();
  // An open surface has no volume, and one that is inside out is a cavity: nothing can count twice.
  for (const mesh of [a, b]) if (!(await geometry.checkSolid(mesh)).solid) return 0;
  try {
    return (await geometry.measure(await geometry.boolean(a, b, 'intersect'))).volumeMm3;
  } catch (error) {
    if (error instanceof GeometryError && error.code === 'empty_result') return 0;
    if (error instanceof GeometryError && error.code === 'not_solid') return null;
    throw error;
  }
}
/**
 * One structure with the triangles of both, without joining them. The volume of such a structure
 * is the sum of its parts, so solids that overlap are not merged: they would count what they
 * share twice.
 */
export async function mergeMeshes(otherId: string): Promise<void> {
  const target = editable();
  const other = stageObjectOf(otherId);
  if (!target || !other) return;
  const { object, data, start } = target;
  const read: EditStart = { ...start, versionId: other.version_id, transform: other.transform };
  const [a, b] = [findMesh(object.mesh_id)!, findMesh(otherId)!];
  await busy('Merging', () => stoppable('Merging', async () => {
    const parts = [inWorld(data, object.transform), await secondSurface(otherId, read)];
    const shared = await sharedVolume(parts[0], parts[1]);
    if (shared !== null && shared > SHARED_MM3) {
      return void toast.warn(`${b.name} and ${a.name} overlap`, {
        description: `They share ${shared < 10 ? `${shared.toFixed(1)} mm³` : formatVolume(shared)}. Merged, that part would count twice in the volume. Unite them instead.`,
        action: { label: 'Unite', run: () => void combineMeshes(otherId, 'union') }, durationMs: 12_000,
      });
    }
    const mesh = await session().geometry.merge(parts);
    startedOn(a.id, start);
    startedOn(b.id, read);
    await commit('merge', { label: `Merge ${b.name} into ${a.name}`, params: { mesh_id: a.id, other_id: b.id }, changes: [{ meshId: a.id, mesh }], removed: [b.id] }, start.stageId);
    if (shared === null) toast.warn('Check the volume', { description: `It could not be told whether ${b.name} and ${a.name} overlap. If they do, the volume counts what they share twice.`, durationMs: 12_000 });
  }));
}

// ---------------------------------------------------------------- versions

export async function restoreVersion(version: Pick<MeshVersion, 'id' | 'kind' | 'number'>, meshId: string): Promise<void> {
  const name = findMesh(meshId)?.name;
  if (version.kind === 'simulated') return setByHand(`Show version ${version.number} of ${name}`, { mesh_id: meshId, version_id: version.id });
  await busy('Restoring the version', async () => {
    await session().meshes.load({ id: version.id, triangle_count: 0 }, 0);
    replaceReconstruction(meshId, version.id, `Restore version ${version.number} of ${name}`);
  });
}
/** Takes back everything surgery did to a structure in this step. */
export function resetToReconstruction(meshId: string): void {
  const version = baseVersion(meshId);
  if (version) setByHand(`Reset ${findMesh(meshId)?.name}`, { mesh_id: meshId, reconstruction: true }, version);
}

/** Turns the selected surface, as shown, into a mask on the active image, to check or refine it there. */
export async function surfaceToMask(): Promise<void> {
  const series = findSeries(view().seriesId);
  if (!series) return void toast.info('Choose an image first.');
  await busy('Creating the mask', async () => {
    if (hasUnsaved()) await save();
    // Saving may have given the structure its final id.
    const stage = currentStage();
    const object = stageObjectOf(view().selectedMesh ?? '');
    const mesh = object && findMesh(object.mesh_id);
    if (!object || !mesh) return;
    if (object.version_id.startsWith('local-')) throw new Error('The surface has to be saved first. Check the connection and try again.');
    let versionId = object.version_id;
    const moved = !isIdentity(object.transform);
    if (moved) {
      // The server has the surface where it was made. The mask comes from a copy that lies where the step shows it.
      const planId = usePlan.getState().meta.id;
      if (!planId) throw new Error('The plan has to be saved first. Check the connection and try again.');
      const { meshes, background } = session();
      const shown = transformMesh(await meshes.load({ id: object.version_id, triangle_count: 0 }, 0), object.transform);
      const placed = await api.meshes.addVersion(mesh.id, { kind: 'simulated', label: `Position in “${stage.name}”`, plan_id: planId, parent_version_id: object.version_id }, await background.encode(shown));
      versionId = placed.id;
    }
    const made = await api.meshes.voxelize(mesh.id, { series_id: series.id, version_id: versionId, name: `${mesh.name} (from surface)` });
    putSegmentation(made);
    toast.success('Mask created', { description: `“${made.name}” on ${series.description}${moved ? ', where the structure was moved to' : ''}. You find it in Segment mode.` });
  });
}

/** What is wrong with a surface, in words, worst first. */
export function findings(q: MeshQuality): { tone: 'ok' | 'warn' | 'danger'; text: string }[] {
  const list: { tone: 'ok' | 'warn' | 'danger'; text: string }[] = [];
  if (q.boundaryLoops) list.push({ tone: 'danger', text: `${plural(q.boundaryLoops, 'open edge loop')}: no volume, no Boolean cuts` });
  if (q.nonManifoldEdges || q.nonManifoldVertices) list.push({ tone: 'danger', text: `${plural(q.nonManifoldEdges + q.nonManifoldVertices, 'non-manifold spot')}` });
  if (q.misorientedEdges) list.push({ tone: 'danger', text: `${plural(q.misorientedEdges, 'edge')} with turned triangles` });
  if (q.selfIntersections) list.push({ tone: 'warn', text: `${plural(q.selfIntersections, 'self-intersection')}` });
  if (q.degenerateTriangles) list.push({ tone: 'warn', text: plural(q.degenerateTriangles, 'degenerate triangle') });
  if (q.duplicateVertices) list.push({ tone: 'warn', text: plural(q.duplicateVertices, 'duplicate vertex', 'duplicate vertices') });
  if (q.sliverFraction > 0.05) list.push({ tone: 'warn', text: `${Math.round(q.sliverFraction * 100)} % thin triangles` });
  if (!list.length) list.push({ tone: 'ok', text: 'Closed, manifold, no defects' });
  return list;
}
