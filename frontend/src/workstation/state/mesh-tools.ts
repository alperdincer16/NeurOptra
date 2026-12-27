/** Repair, optimization and combination of surfaces. Every tool reports how far it moved the surface. */
import { toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { MeshVersion } from '@/lib/api/types';
import type { MeshQuality, RepairReport } from '@/lib/geometry/contract';
import { transformMesh, type MeshData } from '@/lib/geometry/mesh';
import { formatCount, formatMm, plural } from '@/lib/format';
import { IDENTITY, invertAffine, multiply } from '@/lib/vec';
import { session } from '../session';
import { findMesh, findSeries, putSegmentation } from './case';
import { commitEdit, editable, selectedFaces, setSelection } from './edit';
import { TOLERANCE_MM } from './measures';
import { baseVersion, busy, commit, replaceReconstruction } from './operations';
import { changeObject, stageObjectOf, undo } from './plan';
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
  const { mesh_id: id } = target.object;
  const name = findMesh(id)?.name ?? 'structure';
  const faces = options.region ? selectedFaces() : undefined;
  await busy(busyLabel, async () => {
    const { mesh, errorMm, note } = await run(target.data, faces);
    if (mesh === target.data) return void toast.info(note ?? 'Nothing had to be changed.');
    const moved = errorMm ?? (options.compare ? (await session().background.deviation(mesh, target.data)).maxMm : null);
    await commitEdit(id, mesh, `${label} ${name}${faces ? ' (region)' : ''}`, { type: 'optimize', keepSelection: options.keepSelection });
    const done = label.replace(/ of$/, '');
    const text = [note, moved === null ? null : moved < 0.005 ? 'The shape did not change.' : `The surface moved by up to ${formatMm(moved)}.`].filter(Boolean).join(' ');
    if (moved !== null && moved > TOLERANCE_MM) {
      toast.warn(`${done}: check the result`, { description: `${text} That is more than ${TOLERANCE_MM} mm. Compare it with the images or undo.`, action: { label: 'Undo', run: () => void undo() }, durationMs: 12_000 });
    } else if (text) toast.success(`${done} finished`, { description: text });
  });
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
  const { object, data } = target;
  const mesh = findMesh(object.mesh_id)!;
  await busy('Separating the region', async () => {
    const { selected, rest } = await session().geometry.extractFaces(data, faces);
    if (!rest.indices.length) return void toast.info('The whole surface is selected.');
    const world = (m: MeshData) => transformMesh(m, object.transform);
    await commit('separate', {
      label: `Separate part of ${mesh.name}`, params: { mesh_id: mesh.id }, changes: [{ meshId: mesh.id, mesh: world(rest) }],
      created: [{ name: `${mesh.name} (part)`, structure: mesh.structure, group: mesh.group, color: object.color, opacity: object.opacity, parentMeshId: mesh.id, label: 'Separated', mesh: world(selected) }],
    });
    setSelection(null, null);
  });
}

// ---------------------------------------------------------- several objects

/** More parts than this are fragments, which stay together in one structure */
const MOST_PARTS = 12;
export async function separateParts(): Promise<void> {
  const target = editable();
  if (!target) return;
  const { object, data } = target;
  const mesh = findMesh(object.mesh_id)!;
  await busy('Separating loose parts', async () => {
    const { geometry } = session();
    const parts = await geometry.separate(data);
    if (parts.length < 2) return void toast.info(`“${mesh.name}” is a single piece.`);
    const [largest, ...others] = parts;
    const kept = others.slice(0, MOST_PARTS - 1);
    const small = others.slice(MOST_PARTS - 1);
    const world = (m: MeshData) => transformMesh(m, object.transform);
    const spec = { structure: mesh.structure, group: mesh.group, color: object.color, opacity: object.opacity, parentMeshId: mesh.id, label: 'Separated' };
    await commit('separate', {
      label: `Separate ${mesh.name}`, params: { mesh_id: mesh.id }, changes: [{ meshId: mesh.id, mesh: world(largest) }],
      created: [...kept.map((part, i) => ({ ...spec, name: `${mesh.name}, part ${i + 2}`, mesh: world(part) })), ...(small.length ? [{ ...spec, name: `${mesh.name}, fragments`, mesh: world(await geometry.merge(small)) }] : [])],
    });
    toast.success(`${parts.length} parts`, { description: 'The largest keeps the name; the others are new structures in this step.' });
  });
}

export type BooleanKind = 'union' | 'subtract' | 'intersect';
const VERBS: Record<BooleanKind, string> = { union: 'Unite', subtract: 'Subtract', intersect: 'Intersect' };
export async function combineMeshes(otherId: string, kind: BooleanKind): Promise<void> {
  const other = stageObjectOf(otherId);
  const otherName = findMesh(otherId)?.name;
  if (!other) return;
  await change(kind === 'subtract' ? `Subtract ${otherName} from` : `${VERBS[kind]} ${otherName} with`, 'Combining', async (data) => {
    const { geometry, meshes } = session();
    const own = stageObjectOf(view().selectedMesh!)!;
    const second = transformMesh(await meshes.data(other.version_id), multiply(invertAffine(own.transform), other.transform));
    return { mesh: await geometry.boolean(data, second, kind) };
  });
}
/** One structure with the triangles of both, without joining them. */
export async function mergeMeshes(otherId: string): Promise<void> {
  const target = editable();
  const other = stageObjectOf(otherId);
  if (!target || !other) return;
  const { object, data } = target;
  const [a, b] = [findMesh(object.mesh_id)!, findMesh(otherId)!];
  await busy('Merging', async () => {
    const { geometry, meshes } = session();
    const mesh = await geometry.merge([transformMesh(data, object.transform), transformMesh(await meshes.data(other.version_id), other.transform)]);
    await commit('merge', { label: `Merge ${b.name} into ${a.name}`, params: { mesh_id: a.id, other_id: b.id }, changes: [{ meshId: a.id, mesh }], removed: [b.id] });
  });
}

// ---------------------------------------------------------------- versions

export async function restoreVersion(version: Pick<MeshVersion, 'id' | 'kind' | 'number'>, meshId: string): Promise<void> {
  const name = findMesh(meshId)?.name;
  if (version.kind === 'simulated') return changeObject(`Show version ${version.number} of ${name}`, meshId, { version_id: version.id, transform: IDENTITY, flap: null });
  await busy('Restoring the version', async () => {
    await session().meshes.load({ id: version.id, triangle_count: 0 }, 0);
    replaceReconstruction(meshId, version.id, `Restore version ${version.number} of ${name}`);
  });
}
/** Takes back everything surgery did to a structure in this step. */
export function resetToReconstruction(meshId: string): void {
  const version = baseVersion(meshId);
  if (version) changeObject(`Reset ${findMesh(meshId)?.name}`, meshId, { version_id: version, transform: IDENTITY, flap: null });
}

/** Turns the selected surface, as shown, into a mask on the active image, to check or refine it there. */
export async function surfaceToMask(): Promise<void> {
  const series = findSeries(view().seriesId);
  if (!series) return void toast.info('Choose an image first.');
  await busy('Creating the mask', async () => {
    if (hasUnsaved()) await save();
    // Saving may have given the structure its final id.
    const object = stageObjectOf(view().selectedMesh ?? '');
    const mesh = object && findMesh(object.mesh_id);
    if (!object || !mesh) return;
    if (object.version_id.startsWith('local-')) throw new Error('The surface has to be saved first. Check the connection and try again.');
    const made = await api.meshes.voxelize(mesh.id, { series_id: series.id, version_id: object.version_id, name: `${mesh.name} (from surface)` });
    putSegmentation(made);
    toast.success('Mask created', { description: `“${made.name}” on ${series.description}. You find it in Segment mode.` });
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
