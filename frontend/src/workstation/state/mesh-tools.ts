/** Repair, optimization and combination of surfaces. Every tool reports how far it moved the surface. */
import { toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { MeshVersion, Series, StageObject, Vec3 } from '@/lib/api/types';
import { GeometryError, type MeshQuality, type RepairReport } from '@/lib/geometry/contract';
import { transformMesh, type MeshData } from '@/lib/geometry/mesh';
import { CallStopped } from '@/lib/geometry/rpc';
import { formatArea, formatCount, formatExtent, formatMm, formatPercent, formatVolume, plural } from '@/lib/format';
import { describeSeries } from '@/lib/series';
import { cross, dot, IDENTITY, isIdentity } from '@/lib/vec';
import { session } from '../session';
import { ELSEWHERE, UNCONFIRMED } from './alignment';
import { findMesh, findSeries, putSegmentation, useCase, whileOpen } from './case';
import { commitEdit, correctable, editable, followSelection, inWorld, mustNotCorrect, sayLocked, selectedFaces } from './edit';
import { finalId } from './ids';
import { withLids } from './lids';
import { TOLERANCE_MM, useMeasures, type Size } from './measures';
import { baseVersion, busy, commit, placeInStep, replaceReconstruction } from './operations';
import { ageOf, standing } from './places';
import { currentStage, isSimulated, setByHand, stageObjectOf, undo, usePlan } from './plan';
import { hasUnsaved, save } from './sync';
import { CHANGED, objectIn, startedOn, stepHere, type Shown } from './target';
import { heldBy, recordFor } from './tissue';
import { setView, view } from './view';

interface Outcome {
  mesh: MeshData;
  /** Largest distance between old and new surface, when the tool knows it */
  errorMm?: number;
  note?: string;
  /** What has to be checked in the result, in a sentence of its own */
  doubt?: string;
  /** Other structures the result was made from */
  read?: Shown[];
  /** Those of them that are in it now */
  joins?: string[];
  /** They share space with it, see `sharesSpace` */
  overlapping?: boolean;
}
interface Options {
  /** Compare old and new surface afterwards */
  compare?: boolean;
  /** Works on the selected triangles if there are some */
  region?: boolean;
  keepSelection?: boolean;
  /** Belongs to the step, and corrects no reconstruction */
  simulated?: boolean;
}

/**
 * A structure thinner than twice the tolerance can shrink to nothing without its surface moving
 * farther than that. A change of the volume by more than this share is therefore pointed out, too.
 */
export const VOLUME_TOLERANCE = 0.05;
/** A surface that would need lids of more than this share of its own area is a sheet. It encloses nothing. */
const SHEET = 0.75;
/** No tool closes an opening with a flat lid. Where lids make up more than this share, that alone could pass for a change. */
const WIDELY_OPEN = 0.25;
/** A surface around less than this many mm³ for each mm² of its area has nothing inside but what rounding leaves. */
const EMPTY = 0.001;
/**
 * The same surface for measuring only: every triangle once, and all facing the way their neighbors
 * do. Files for both sides of a surface have each triangle a second time, turned around.
 */
async function sound(mesh: MeshData): Promise<MeshData> {
  const { geometry } = session();
  const { misorientedEdges, nonManifoldEdges, duplicateVertices } = await geometry.quality(mesh);
  return misorientedEdges || nonManifoldEdges || duplicateVertices ? (await geometry.repair(mesh, {})).mesh : mesh;
}
/**
 * What a surface encloses, where parts overlap only once, also after a tool united them. An open
 * one is measured with flat lids over its openings; `lids` is their share of its own area.
 */
async function enclosed(mesh: MeshData): Promise<{ volumeMm3: number; areaMm2: number; lids: number; open: boolean }> {
  const { geometry } = session();
  const surface = await sound(mesh);
  const { areaMm2, volumeMm3, overlapMm3 } = await geometry.measure(surface);
  if (volumeMm3 !== null) return { volumeMm3: volumeMm3 - overlapMm3, areaMm2, lids: 0, open: false };
  const { mesh: closed, open } = withLids(surface);
  const measured = await geometry.measure(closed);
  return { volumeMm3: (measured.volumeMm3 ?? 0) - measured.overlapMm3, areaMm2, lids: measured.areaMm2 / areaMm2 - 1, open };
}
/** By how much a tool made what a surface encloses larger (above 0) or smaller; 0 when that cannot be told. */
async function growth(before: MeshData, after: MeshData): Promise<{ by: number; open: boolean }> {
  const from = await enclosed(before);
  if (!(from.volumeMm3 > EMPTY * from.areaMm2) || from.lids > SHEET) return { by: 0, open: from.open };
  const to = await enclosed(after);
  const closedIt = from.open && !to.open;
  return { by: closedIt && from.lids > WIDELY_OPEN ? 0 : to.volumeMm3 / from.volumeMm3 - 1, open: from.open };
}

/** Takes back what a tool did, and nothing that was done after it. */
function undoOnly(entryId: string | undefined): void {
  const { past } = usePlan.getState();
  if (!past.some((entry) => entry.id === entryId)) toast.info('This has already been undone');
  else if (past.at(-1)!.id !== entryId) toast.info('Something else was done since', { description: 'Undo that first, or go back in the history.' });
  else undo();
}

/** Runs a tool on the selected structure, stores the result and says what it did to the shape. */
async function change(label: string, busyLabel: string, run: (data: MeshData, faces: Uint32Array | undefined) => Promise<Outcome>, options: Options = {}): Promise<void> {
  const target = options.simulated ? editable() : correctable();
  if (!target) return;
  const { object, start } = target;
  const { mesh_id: id } = object;
  const name = findMesh(id)?.name ?? 'structure';
  const faces = options.region ? selectedFaces() : undefined;
  await busy(busyLabel, async () => {
    // Work that another tool held back has been written by now, possibly onto this structure.
    startedOn(id, start);
    const data = inWorld(target.data, object.transform);
    const { mesh, errorMm, note, doubt, read, joins, overlapping } = await run(data, faces);
    if (mesh === data) return void toast.info(note ?? 'Nothing had to be changed.');
    const moved = errorMm ?? (options.compare ? (await session().geometry.deviation(mesh, data)).maxMm : null);
    const far = moved !== null && moved > TOLERANCE_MM;
    const grown = moved === null || far ? null : await growth(data, mesh);
    await commitEdit(id, mesh, `${label} ${name}${faces ? ' (region)' : ''}`, { type: 'optimize', keepSelection: options.keepSelection, simulated: options.simulated, start, placed: IDENTITY, read, joins, overlapping });
    const entry = usePlan.getState().past.at(-1)?.id;
    const done = label.replace(/ of$/, '');
    const text = [note, moved === null ? null : moved < 0.005 ? 'The shape did not change.' : `The surface moved by up to ${formatMm(moved)}.`].filter(Boolean).join(' ');
    const resized = grown && Math.abs(grown.by) > VOLUME_TOLERANCE && `The volume ${grown.by < 0 ? `shrank by ${formatExtent(-grown.by)}` : `grew by ${formatPercent(grown.by)}`}${grown.open ? ', measured as if its openings were closed' : ''}.`;
    const doubts = [far && `That is more than ${TOLERANCE_MM} mm.`, resized, doubt].filter(Boolean);
    if (doubts.length) {
      toast.warn(`${done}: check the result`, { description: [text, ...doubts, 'Compare it with the images or undo.'].join(' ').trim(), action: { label: 'Undo', run: () => undoOnly(entry) }, durationMs: 12_000 });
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
    r.removedLoosePieces && `${plural(r.removedLoosePieces.count, 'loose piece')} that enclosed nothing (${formatArea(r.removedLoosePieces.areaMm2)})`,
  ].filter(Boolean);
  return parts.length ? `Repaired: ${parts.join(', ')}.` : '';
};
/** What Repair cannot do, and what can. */
const crossings = (count: number): string => `${plural(count, 'self-intersection')}. Repair cannot remove ${count === 1 ? 'it' : 'them'}, “Rebuild closed” can.`;
/** How far a surface lies from the old one where there is any. What was taken out of the old one is not measured. */
async function farthestFrom(old: MeshData, mesh: MeshData): Promise<number> {
  const { geometry } = session();
  // A deviation counts both ways. With the old surface added, nothing of it is missing.
  return (await geometry.deviation(await geometry.merge([mesh, old]), old)).maxMm;
}
export const repairMesh = (options: { holesMm: number; fragmentsMm3: number }): Promise<void> =>
  change('Repair', 'Repairing', async (data) => {
    const { mesh, report } = await session().geometry.repair(data, { fillHolesUpToPerimeterMm: options.holesMm, removeComponentsBelowMm3: options.fragmentsMm3, removeLoosePieces: true });
    if (report.leftAsItWas && report.flippedTriangles) return { mesh, note: `${describe(report)} The other steps would have opened the surface or changed its volume, so they were left out.` };
    if (report.leftAsItWas) return { mesh: data, note: 'The surface is closed and has a volume as it is. The repair would have opened it or changed its volume, so nothing was changed. “Rebuild closed” makes one closed surface of its parts.' };
    if (report.notToldApart) return { mesh: data, note: 'Parts of this structure overlap and share edges, and nothing in it tells them apart. Nothing was changed. “Rebuild closed” makes one closed surface of them.' };
    const { boundaryLoops, boundaryEdges, selfIntersections } = await session().geometry.quality(mesh, { selfIntersections: true });
    const open = boundaryLoops || boundaryEdges ? `${plural(Math.max(1, boundaryLoops), 'opening')} ${boundaryLoops > 1 ? 'are' : 'is'} left: a hole with a rim longer than ${formatMm(options.holesMm)}, or the outline of a sheet. Raise the limit or use “Fill holes”.` : '';
    const left = [open, selfIntersections ? crossings(selfIntersections) : ''].filter(Boolean).join(' ');
    const note = describe(report);
    if (!note) return { mesh: data, note: left ? `No other defects. ${left}` : 'No defects found.' };
    // The note counts the pieces that are gone. They say nothing about the shape of the rest.
    const errorMm = report.removedLoosePieces || report.removedComponents ? await farthestFrom(data, mesh) : undefined;
    return { mesh, errorMm, note: [note, left].filter(Boolean).join(' ') };
  }, { compare: true });
/** Whether one of the largest pieces of a surface is closed. Thicken would make a hollow shell of it. */
async function hasClosedPart(mesh: MeshData): Promise<boolean> {
  const { geometry } = session();
  for (const part of (await geometry.separate(mesh)).slice(0, MOST_PARTS)) if ((await geometry.checkSolid(part)).solid) return true;
  return false;
}
export const fillMeshHoles = (): Promise<void> =>
  change('Fill holes', 'Filling holes', async (data, nearFaces) => {
    const { geometry } = session();
    const { mesh, filled } = await geometry.fillHoles(data, { nearFaces });
    if (filled) return { mesh, note: `${plural(filled, 'hole')} closed. The new area is interpolated, not anatomy.` };
    const { boundaryEdges, nonManifoldEdges } = await geometry.quality(data);
    if (!boundaryEdges || (await geometry.measure(data)).volumeMm3 !== null) return { mesh: data, note: 'There are no holes.' };
    const none = nearFaces ? 'There is nothing to close at the selected triangles.' : 'There are no holes.';
    if (nearFaces && (await geometry.fillHoles(data)).filled) return { mesh: data, note: `${none} The holes are elsewhere. Clear the selection to close them.` };
    if (nonManifoldEdges) return { mesh: data, note: `${none} More than two triangles meet at some edges. Use Repair first.` };
    const beside = `${none} What is open is a sheet beside a closed part, and this structure has no volume while it is there.`;
    if (await hasClosedPart(data)) return { mesh: data, note: `${beside} “Split into loose parts” makes a structure of its own of it.` };
    // Parts that touch in a point are one piece. Repair gives each of them a point of its own.
    if (await hasClosedPart((await geometry.repair(data, {})).mesh)) return { mesh: data, note: `${beside} The two touch in a point. Use Repair first.` };
    return { mesh: data, note: nearFaces ? `${none} A flat sheet encloses nothing; Thicken gives it a volume.` : `${none} What is open is the outline of a sheet, which encloses nothing. Select triangles at the outline to close it, or use Thicken to give it a volume.` };
  }, { region: true });
/**
 * The corners of a rebuilt surface lie where the lines of its grid pass through the old one, or
 * beside that by up to 2% of the spacing. Those farther away are over an opening that was closed.
 */
const BESIDE_SURFACE = 0.021;
/** Upper bound for the distance from the old surface of the new surface over its openings; 0 when it had none. */
async function closedOver(mesh: MeshData, old: MeshData, voxelMm: number): Promise<number> {
  const { geometry } = session();
  if ((await geometry.measure(await sound(old))).volumeMm3 !== null) return 0;
  const { perVertex } = await geometry.deviation(mesh, old);
  const over: number[] = [];
  for (let c = 0; c < mesh.indices.length; c += 3) {
    const corners = mesh.indices.subarray(c, c + 3);
    if (corners.some((v) => Math.abs(perVertex[v]) > BESIDE_SURFACE * voxelMm)) over.push(...corners);
  }
  return over.length ? farthestFrom(old, { positions: mesh.positions, indices: Uint32Array.from(over) }) : 0;
}
export const closeMesh = (voxelMm: number): Promise<void> =>
  change('Make watertight', 'Rebuilding a closed surface', async (data) => {
    const { mesh, errorMm, leftOut } = await session().geometry.makeWatertight(data, { voxelMm });
    const closed = await closedOver(mesh, data, voxelMm);
    // Below that the figure would read 0.0 mm. What is said about the whole surface covers it.
    const text = closed >= 0.05 ? `Openings were closed with new surface up to ${formatMm(closed)} from the old one. It is interpolated, not anatomy.` : undefined;
    const lost = leftOut.parts > 0 && `${plural(leftOut.parts, 'separate part')} (${formatArea(leftOut.areaMm2)}) ${leftOut.parts === 1 ? 'was' : 'were'} left out. Only what encloses a volume, larger than the grid and not inside another part, is in the new surface.`;
    const doubt = [closed > TOLERANCE_MM && text, lost].filter(Boolean).join(' ');
    return { mesh, errorMm, note: closed > TOLERANCE_MM ? undefined : text, doubt: doubt || undefined };
  });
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
    const stage = await commit('separate', {
      label: `Separate part of ${mesh.name}`, params: { mesh_id: mesh.id }, changes: [{ meshId: mesh.id, mesh: world(rest) }],
      created: [{ name: `${mesh.name} (part)`, structure: mesh.structure, group: mesh.group, color: object.color, opacity: object.opacity, parentMeshId: mesh.id, partOf: mesh.id, label: 'Separated', mesh: world(selected) }],
    }, start.stageId, [object]);
    followSelection(object, objectIn(stage!, mesh.id)!.version_id, false);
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
    const spec = { structure: mesh.structure, group: mesh.group, color: object.color, opacity: object.opacity, parentMeshId: mesh.id, partOf: mesh.id, label: 'Separated' };
    const fragments = small.length ? [{ ...spec, name: `${mesh.name}, fragments`, mesh: world(await geometry.merge(small)) }] : [];
    await commit('separate', {
      label: `Separate ${mesh.name}`, params: { mesh_id: mesh.id }, changes: [{ meshId: mesh.id, mesh: world(largest) }],
      created: [...kept.map((part, i) => ({ ...spec, name: `${mesh.name}, part ${i + 2}`, mesh: world(part) })), ...fragments],
    }, start.stageId, [object]);
    toast.success(`${parts.length} parts`, { description: 'The largest keeps the name; the others are new structures in this step.' });
  });
}

export type BooleanKind = 'union' | 'subtract' | 'intersect';
const VERBS: Record<BooleanKind, string> = { union: 'Unite', subtract: 'Subtract', intersect: 'Intersect' };
/** The second structure of a combination, where the step showed it. It may be hidden, and then nothing has loaded it yet. */
const secondSurface = async ({ version_id, transform }: Shown): Promise<MeshData> =>
  inWorld(await session().meshes.load({ id: version_id, triangle_count: 0 }, 0), transform);
/**
 * Says so, and is true, when two structures do not fit together, or nothing tells whether they do. What becomes of both would have
 * the place of the first one, and nothing would tell any more that a part of it lies, or was cut, somewhere else. They fit when both
 * are in the right place, belong to one series, or were both left behind. Where nothing is certain the user can go on with `anyway`,
 * which is null when that was chosen.
 */
function lieApart([first, other]: [StageObject, StageObject], verb: string, anyway: (() => Promise<void>) | null): boolean {
  const places = [first, other].map(({ mesh_id, version_id }) => {
    const { doubt, series } = standing(mesh_id, version_id);
    // A series that is not aligned either does not hide that its surface was left behind.
    const left = series === null ? ageOf(findMesh(mesh_id)!, version_id) : null;
    return { name: findMesh(mesh_id)!.name, series, left, doubt: left ?? doubt };
  });
  const [a, b] = places;
  const isOneLeft = !a.left !== !b.left;
  if (!isOneLeft && (a.left || (!a.doubt === !b.doubt && (!a.doubt || a.series === b.series)))) return false;
  const [off, more] = places.filter(({ left, doubt }) => (isOneLeft ? left : doubt?.title === ELSEWHERE));
  if (off && !more) {
    const on = off === a ? b : a;
    toast.warn(`“${off.name}” is not in the right place`, { description: `“${on.name}” ${!on.doubt ? 'is' : on.doubt.title === UNCONFIRMED ? 'may lie elsewhere' : 'lies elsewhere'}, so these two cannot be combined. ${off.doubt!.description}`, durationMs: 12_000 });
    return true;
  }
  if (!anyway) return false;
  const { id, name } = currentStage();
  const action = {
    label: `${verb} anyway`,
    run: () => {
      if (currentStage().id !== id) return void toast.warn('Another step is shown now', { description: `Open “${name}” to combine these two there.` });
      setView({ selectedMesh: finalId(first.mesh_id) });
      void anyway();
    },
  };
  if (a.doubt && b.doubt) toast.warn(`“${a.name}” and “${b.name}” may not fit together`, { description: `Neither is known to be in the right place, and they do not come from the same series. The result would say so only of “${a.name}”.`, durationMs: 12_000, action });
  // The result keeps what is said of the first one.
  else toast.warn(`“${(a.doubt ? a : b).name}” may not be in the right place`, { description: a.doubt ? a.doubt.description : `${b.doubt!.description} The result would not show that any more.`, durationMs: 12_000, action });
  return true;
}
/**
 * Whether a combination belongs to the step and corrects no reconstruction: none has the tissue of two structures, or a shape that
 * came from something simulated, such as a structure that was moved.
 */
export const staysInStep = (kind: BooleanKind, other: StageObject): boolean => kind === 'union' || isSimulated(other);
export async function combineMeshes(otherId: string, kind: BooleanKind, anyway = false): Promise<void> {
  const other = stageObjectOf(otherId);
  const otherName = findMesh(otherId)?.name;
  const first = stageObjectOf(view().selectedMesh ?? '');
  if (!other || (first && lieApart([first, other], VERBS[kind], anyway ? null : () => combineMeshes(otherId, kind, true)))) return;
  await change(kind === 'subtract' ? `Subtract ${otherName} from` : `${VERBS[kind]} ${otherName} with`, 'Combining', async (data) => {
    const second = await secondSurface(other);
    const mesh = await session().geometry.boolean(data, second, kind);
    // The result holds for the second structure as it was read.
    return { mesh, read: [other], ...(kind === 'union' && { joins: [other.mesh_id], overlapping: await sharesSpace([data, second], mesh) }) };
  }, { simulated: staysInStep(kind, other) });
}
/** Uniting two surfaces rounds off less than this share of their volume */
const ROUNDED_OFF = 0.001;
/** Whether the volume of two surfaces that were united is less than that of both, or not known. Then it does not tell how much there is of each. */
async function sharesSpace(parts: readonly MeshData[], united: MeshData): Promise<boolean> {
  const { geometry } = session();
  const [volume, ...volumes] = (await Promise.all([united, ...parts].map((mesh) => geometry.measure(mesh)))).map(({ volumeMm3 }) => volumeMm3);
  const sum = volumes.reduce<number | null>((all, one) => (all === null || one === null ? null : all + one), 0);
  return volume === null || sum === null || volume < sum * (1 - ROUNDED_OFF);
}

/** Less than this cannot be seen in any volume that is shown */
const SHARED_MM3 = 1;
const formatShared = (mm3: number): string => (mm3 < 10 ? `${mm3.toFixed(1)} mm³` : formatVolume(mm3));
/**
 * Volume that two closed solids have in common: 0 when they are apart or one of them encloses
 * nothing, null when that cannot be told.
 */
async function sharedVolume(a: MeshData, b: MeshData): Promise<number | null> {
  const { geometry } = session();
  try {
    // An open surface has no volume, and one that is inside out is a cavity here: there is nothing to share.
    for (const mesh of [a, b]) if (!(await geometry.checkSolid(mesh)).solid) return 0;
    return (await geometry.measure(await geometry.boolean(a, b, 'intersect'))).volumeMm3;
  } catch (error) {
    // Stopped by the user, or not a matter of the surfaces
    if (error instanceof CallStopped || !(error instanceof GeometryError)) throw error;
    return error.code === 'empty_result' ? 0 : null;
  }
}
/**
 * What the volume of two solids would lack in one surface. Where a cavity of one of them reaches out of it, whatever
 * the other one has there is taken off.
 */
async function lostInCavities(parts: MeshData[], merged: MeshData): Promise<number> {
  const { geometry } = session();
  const volumeOf = async (mesh: MeshData): Promise<number> => {
    const { id, volumeMm3 } = await geometry.carverOpen(mesh);
    await geometry.carverClose(id);
    return volumeMm3;
  };
  try {
    const sizes = await Promise.all(parts.map((part) => geometry.measure(part)));
    if (!sizes.every(({ volumeMm3 }) => volumeMm3) || !sizes.some(({ sharedCavityMm3 }) => sharedCavityMm3)) return 0;
    return (await volumeOf(parts[0])) + (await volumeOf(parts[1])) - (await volumeOf(merged));
  } catch (error) {
    if (error instanceof CallStopped || !(error instanceof GeometryError)) throw error;
    return 0;
  }
}
/**
 * One structure with the triangles of both, without joining them. Solids that overlap are not
 * merged: each would keep its surface inside the other. Uniting them is offered instead.
 */
export async function mergeMeshes(otherId: string, anyway = false): Promise<void> {
  const target = editable();
  const other = stageObjectOf(otherId);
  if (!target || !other) return;
  // The second structure goes: it becomes a part of the first one.
  if (other.locked) return sayLocked(other);
  const { object, data, start } = target;
  if (lieApart([object, other], 'Merge', anyway ? null : () => mergeMeshes(otherId, true))) return;
  const [a, b] = [findMesh(object.mesh_id)!, findMesh(otherId)!];
  /** Writes one surface in place of both, into the step both were read in. */
  const join = async (label: string, mesh: MeshData, overlapping = false): Promise<void> => {
    await commit('merge', { label, params: { mesh_id: a.id, other_id: b.id }, changes: [{ meshId: a.id, mesh, joins: [b.id], overlapping }], removed: [b.id] }, start.stageId, [object, other]);
  };
  await busy('Merging', async () => {
    const { geometry } = session();
    const parts = [inWorld(data, object.transform), await secondSurface(other)];
    const merged = await geometry.merge(parts);
    // Only the place of a part that faces inwards tells a cavity from one that is inside out. A cavity that lies largely outside looks like one.
    const { volumeMm3, insideOutParts } = await geometry.quality(merged);
    if (volumeMm3 !== null && insideOutParts > 0) {
      const alone = await Promise.all(parts.map((part) => geometry.quality(part)));
      const turned = [a, b].filter((_, i) => alone[i].insideOutParts > 0);
      return void toast.warn(`Part of ${(turned.length === 1 ? turned : [b, a]).map((mesh) => mesh.name).join(' or ')} is inside out`, {
        description: 'Merged, it would be taken away from the volume instead of being added. Use Repair on that structure first, unless it is a cavity that lies largely outside.', durationMs: 12_000,
      });
    }
    const shared = await sharedVolume(parts[0], parts[1]);
    const lost = shared !== null && shared <= SHARED_MM3 ? await lostInCavities(parts, merged) : 0;
    if ((shared !== null && shared > SHARED_MM3) || lost > SHARED_MM3) {
      // These two, whatever is selected by then.
      const unite = () => busy('Combining', async () => {
        const read = [startedOn(a.id, start).object, startedOn(b.id, { ...start, versionId: other.version_id, transform: other.transform }).object];
        const locked = read.find((o) => o.locked);
        if (locked) return sayLocked(locked);
        const united = await session().geometry.boolean(parts[0], parts[1], 'union');
        await join(`Unite ${b.name} with ${a.name}`, united, await sharesSpace(parts, united));
      });
      return void toast.warn(lost ? `${b.name} and ${a.name} meet at a cavity` : `${b.name} and ${a.name} overlap`, {
        description: lost ? `A cavity of one of them reaches out to where the other one is. Merged, ${formatShared(lost)} would be missing from the volume. Unite them instead.`
          : `They share ${formatShared(shared!)}. Merged, each would keep its surface inside the other. Unite them instead.`,
        action: { label: 'Unite', run: () => void unite() }, durationMs: 12_000,
      });
    }
    await join(`Merge ${b.name} into ${a.name}`, merged);
    if (shared === null) toast.warn('Check the surface', { description: `It could not be told whether ${b.name} and ${a.name} overlap. If they do, each keeps its surface inside the other. Undo and unite them instead.`, durationMs: 12_000 });
  });
}

// ---------------------------------------------------------------- versions

export async function restoreVersion(version: Pick<MeshVersion, 'id' | 'kind' | 'number'>, meshId: string): Promise<void> {
  const mesh = findMesh(meshId);
  const object = stageObjectOf(meshId);
  if (!mesh || !object) return;
  const { name } = mesh;
  if (version.kind === 'simulated' && object.locked) return sayLocked(object);
  if (version.kind === 'simulated') return placeInStep(`Show version ${version.number} of ${name}`, { mesh_id: meshId, version_id: version.id });
  if (mustNotCorrect(mesh, version.id)) return;
  const replaced = baseVersion(meshId);
  await busy('Restoring the version', async () => {
    await session().meshes.load({ id: version.id, triangle_count: 0 }, 0);
    // A stroke or an undo that came while the version was loaded is not wiped out.
    if (replaced && baseVersion(meshId) !== finalId(replaced)) throw new Error(CHANGED);
    if (mustNotCorrect(findMesh(meshId) ?? mesh, finalId(version.id))) return;
    replaceReconstruction(meshId, finalId(version.id), `Restore version ${version.number} of ${name}`);
    const shown = stageObjectOf(meshId);
    if (!shown || shown.version_id === baseVersion(meshId)) return;
    toast.info(`Version ${version.number} is now the reconstruction of ${name}`, {
      description: `This step shows ${isSimulated(shown) ? 'a simulated shape' : 'another version'} and goes on showing it. “Use here” puts the version into this step.`, durationMs: 12_000,
    });
  });
}
/** Takes back everything surgery did to a structure in this step. */
export function resetToReconstruction(meshId: string): void {
  const object = stageObjectOf(meshId);
  if (object?.locked) return sayLocked(object);
  const version = baseVersion(meshId);
  if (version) setByHand(`Reset ${findMesh(meshId)?.name}`, { mesh_id: meshId, reconstruction: true }, version);
}

/** Edges of the voxels of a series: one figure when they are equal */
const voxels = ({ spacing }: Series): string => {
  const edges = spacing.map((mm) => mm.toFixed(1));
  return `${edges.every((edge) => edge === edges[0]) ? edges[0] : edges.join(' × ')} mm`;
};
/** Turns the selected surface, as shown, into a mask on the active image, to check or refine it there. */
export async function surfaceToMask(): Promise<void> {
  const series = findSeries(view().seriesId);
  if (!series) return void toast.info('Choose an image first.');
  // What is selected and shown now counts, whatever the user turns to while the plan is being saved.
  const { selectedMesh } = view();
  const here = stepHere();
  const isOpen = whileOpen();
  await busy('Creating the mask', async () => {
    const stage = here();
    const read = selectedMesh && objectIn(stage, selectedMesh);
    if (!read) return;
    if (hasUnsaved()) await save();
    const { object } = startedOn(read.mesh_id, { stageId: stage.id, versionId: read.version_id, transform: read.transform });
    const mesh = findMesh(object.mesh_id);
    if (!mesh) return;
    if (object.version_id.startsWith('local-')) throw new Error('The surface has to be saved first. Check the connection and try again.');
    let versionId = object.version_id;
    const moved = !isIdentity(object.transform);
    if (moved) {
      // The server has the surface where it was made. The mask comes from a copy that lies where the step shows it.
      const planId = usePlan.getState().meta.id;
      if (!planId) throw new Error('The plan has to be saved first. Check the connection and try again.');
      const { meshes, background } = session();
      const shown = transformMesh(await meshes.load({ id: object.version_id, triangle_count: 0 }, 0), object.transform);
      const placed = await api.meshes.addVersion(mesh.id, { kind: 'simulated', label: `Position in “${stage.name}”`, plan_id: planId, parent_version_id: object.version_id, tissue: await recordFor(heldBy(object)) }, await background.encode(shown));
      versionId = placed.id;
    }
    const made = await api.meshes.voxelize(mesh.id, { series_id: series.id, version_id: versionId, name: `${mesh.name} (from surface)` });
    putSegmentation(made);
    if (!isOpen()) return;
    const text = `“${made.name}” on ${describeSeries(series)} (voxels of ${voxels(series)})${moved ? ', where the structure was moved to' : ''}. You find it in Segment mode.`;
    const reference = findSeries(useCase.getState().case?.reference_series_id ?? null);
    if (!reference || Math.max(...series.spacing) <= 2 * Math.max(...reference.spacing)) toast.success('Mask created', { description: text });
    else toast.warn('Mask created', { description: `${text} Those of the reference series measure ${voxels(reference)}. Show the reference series first for a finer mask.`, durationMs: 12_000 });
  });
}

/**
 * A check holds for a version wherever it lies. Once it is scaled its lengths are others, so they
 * are kept for the size in which a step shows it.
 */
export function checkKey({ version_id, transform: m }: Pick<StageObject, 'version_id' | 'transform'>): string {
  const [x, y, z] = [0, 4, 8].map((c): Vec3 => [m[c], m[c + 1], m[c + 2]]);
  const same = (v: number) => Math.abs(v - 1) < 1e-6;
  return same(dot(cross(x, y), z)) && [x, y, z].every((v) => same(Math.hypot(...v))) ? version_id : `${version_id}|${[...x, ...y, ...z].map((v) => v.toFixed(5)).join(',')}`;
}
/** Looks for defects of a surface as the step shows it. Lengths are millimeters in the world. */
export async function checkSurface(object: StageObject): Promise<void> {
  await busy('Checking the surface', async () => {
    const { geometry, meshes } = session();
    const quality = await geometry.quality(inWorld(await meshes.load({ id: object.version_id, triangle_count: 0 }, 0), object.transform), { selfIntersections: true });
    // Saving may have given the version its final id meanwhile.
    useMeasures.setState((s) => ({ quality: { ...s.quality, [checkKey({ ...object, version_id: finalId(object.version_id) })]: quality } }));
  });
}
/** Nothing but the place tells a part that is inside out from a cavity that lies largely outside. Repair takes both for a part. */
const insideOut = ({ insideOutParts: count, overlapMm3 }: MeshQuality): string => {
  const isOne = count === 1;
  // As a whole it can be no cavity, and then nothing is wrong in the volume
  if (!(overlapMm3 < 0)) return `${plural(count, 'part')} inside out. Repair turns ${isOne ? 'it' : 'them'} the right way.`;
  return isOne ? '1 part inside out, or a cavity that lies largely outside. Repair turns it as if it were a part.' : `${count} parts inside out, or cavities that lie largely outside. Repair turns them as if they were parts.`;
};
/** What is wrong with a surface, in words, worst first. `size` is what is shown as its size: its volume can still count what parts share more than once, or be missing. */
export function findings(q: MeshQuality, size: Size | null): { tone: 'ok' | 'warn' | 'danger'; text: string }[] {
  const allowed = (text: string): string => (size && size.volumeMm3 !== null && size.sharedMm3 !== undefined ? ` ${text}` : '');
  const list: { tone: 'ok' | 'warn' | 'danger'; text: string }[] = [];
  if (q.boundaryLoops) list.push({ tone: 'danger', text: `${plural(q.boundaryLoops, 'open edge loop')}: no volume, no Boolean cuts` });
  if (q.nonManifoldEdges || q.nonManifoldVertices) list.push({ tone: 'danger', text: `${plural(q.nonManifoldEdges + q.nonManifoldVertices, 'non-manifold spot')}` });
  if (q.misorientedEdges) list.push({ tone: 'danger', text: `${plural(q.misorientedEdges, 'edge')} with turned triangles` });
  // What these do to the volume decides which of them comes first.
  const space: [number, (typeof list)[number]][] = [];
  if (q.insideOutParts) space.push([-q.overlapMm3, { tone: 'danger', text: insideOut(q) }]);
  if (q.sharedMm3 > SHARED_MM3) space.push([q.sharedMm3, { tone: 'warn', text: `Parts overlap by about ${formatShared(q.sharedMm3)}.${allowed('The volume counts this space once.')}` }]);
  if (q.sharedCavityMm3 > SHARED_MM3) space.push([q.sharedCavityMm3, { tone: 'warn', text: `Cavities overlap or reach out of the surface by about ${formatShared(q.sharedCavityMm3)}.${allowed('The volume takes this into account.')}` }]);
  list.push(...space.sort(([a], [b]) => b - a).map(([, finding]) => finding));
  if (q.selfIntersections) list.push({ tone: 'warn', text: crossings(q.selfIntersections) });
  if (q.degenerateTriangles) list.push({ tone: 'warn', text: plural(q.degenerateTriangles, 'degenerate triangle') });
  if (q.duplicateVertices) list.push({ tone: 'warn', text: plural(q.duplicateVertices, 'duplicate vertex', 'duplicate vertices') });
  if (q.sliverFraction > 0.05) list.push({ tone: 'warn', text: `${Math.round(q.sliverFraction * 100)} % thin triangles` });
  if (!list.length) list.push({ tone: 'ok', text: 'Closed, manifold, no defects' });
  return list;
}
