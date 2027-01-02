/**
 * Which surfaces of a plan have tissue of which tumors, and in which size. Every surface that a plan makes says so itself: its
 * record is stored with it and never changes, like its geometry (docs/API.md, section 9). So what a step shows of a tumor does
 * not depend on the steps that the plan still has, nor on their order. What it does not show is only gone if an operation of the
 * plan has taken it out.
 */
import { create } from 'zustand';
import { api, ApiError } from '@/lib/api/client';
import type { HandState, Mesh, MeshVersion, Operation, Plan, PlanData, PlanStage, StageObject, TissueRecord } from '@/lib/api/types';
import { tissueOf } from './anatomy';
import { findMesh, useCase } from './case';
import { finalId } from './ids';
import { volumeScale } from './measures';
import { localVersions, planData } from './plan';
import { newId, referencedIds } from './plan-data';
import { reasonOf } from './surfaces';
import type { Shown } from './target';

/** A part of a structure: the id of that, and the sides of the cuts that it lies on, one after the other. See `pieces` of a record. */
type Piece = readonly string[];
/** A stored version whose record has not been read yet, or that has none because it was stored before there were records */
interface Unread {
  meshId: string;
  versionId: string;
  /** By how much it was resized before it was operated on. Null when that no longer tells how much of it there is */
  scale: number | null;
  /** The sides of cuts that it lies on since, see `pieces` of a record */
  sides: readonly string[];
  /** What it can have of tumors if it has no record, see `heldBefore` */
  before: readonly Piece[];
}
/**
 * What a new surface is made of: the record of everything that was joined in it, and null for what the case has lost. An
 * operation does not wait until a record is read, so its result can name the version instead.
 */
export type Held = readonly (TissueRecord | Unread | null)[];
const isUnread = (part: Held[number]): part is Unread => !!part && 'versionId' in part;

/** For everything that is created new, a copy or a cavity as well as a flap: it is no tissue of a tumor that could be left. */
export const NO_TISSUE: Held = [{ scale: 1, tumors: [], other: false }];

/** Made from voxels or a file, and not by a plan. A surface that was built from a mask of a simulated one is called simulated, too. */
const isReal = (mesh: Mesh): boolean => mesh.origin !== 'simulation' || !!mesh.source_method;
export const isTumor = (mesh: Mesh): boolean => isReal(mesh) && tissueOf(mesh.structure) === 'tumor';
/** What a plan has separated from a tumor. It counts as left only while it is shown. */
export const isTumorPart = (mesh: Mesh): boolean => !isReal(mesh) && tissueOf(mesh.structure) === 'tumor';
/** A reconstruction needs no record. It has its own size, and its own tissue alone. */
const own = (mesh: Mesh): TissueRecord => ({ scale: 1, tumors: isTumor(mesh) ? [mesh.id] : [], other: false });

/** What the server has told about versions that plans have made, by their ids, and why it could not be asked */
export const useTissue = create<{ known: Record<string, TissueRecord | 'reconstruction' | null>; failed: Record<string, string> }>(() => ({ known: {}, failed: {} }));
const toldBy = ({ kind, quality }: MeshVersion): TissueRecord | 'reconstruction' | null =>
  (kind !== 'simulated' || quality?.built_from ? 'reconstruction' : ((quality?.tissue as TissueRecord | undefined) ?? null));
export const resetTissue = (): void => useTissue.setState({ known: {}, failed: {} });
export const noteVersions = (versions: readonly MeshVersion[]): void =>
  useTissue.setState(({ known }) => ({ known: { ...known, ...Object.fromEntries(versions.map((version) => [version.id, toldBy(version)])) } }));
/**
 * The same with what the server tells along with a plan: the records of what plans have made. The other versions that the plan
 * names are reconstructions. A record never changes, so it stays known when the case has lost the surface since.
 */
export function noteRecords({ data, tissue }: Plan): void {
  if (!data || !tissue) return;
  const { known } = useTissue.getState();
  const told = [...referencedIds(data).versions].map((id) => [id, id in tissue ? (tissue[id] ?? known[id] ?? null) : 'reconstruction'] as const);
  useTissue.setState({ known: { ...known, ...Object.fromEntries(told) } });
}

/** What a surface has of tumors. Null when it does not say, and undefined as long as that has not been read. Nobody can read it of a structure that the case has lost. */
export function recordOf(mesh: Mesh | undefined, versionId: string): TissueRecord | null | undefined {
  const id = finalId(versionId);
  const local = localVersions.get(id);
  if (local?.kind === 'simulated') return joined(local.tissue ?? [null]);
  const told = useTissue.getState().known[id];
  if (!mesh) return told && told !== 'reconstruction' ? told : null;
  // What a plan makes of a reconstructed structure never becomes its current version.
  if (local || (isReal(mesh) && (mesh.reconstruction_ids.includes(id) || mesh.current_version.id === id))) return own(mesh);
  const listed = [mesh.current_version, mesh.original_version].find((version) => version.id === id && version.sha256);
  const known = listed ? toldBy(listed) : told;
  return known === 'reconstruction' ? own(mesh) : known;
}
/** The parts of structures that a surface has tissue of. What was never divided has all of its own structure, and of the tumors in it. */
const piecesOf = (record: TissueRecord, mesh?: Mesh): string[][] =>
  record.pieces ?? [...new Set([...(mesh && isReal(mesh) ? [mesh.id] : []), ...record.tumors])].map((id) => [id]);
/** The name of a side that something lies on once it was divided. With more than two sides it says how many there are. */
const sideOf = (cut: string, side: number, sides: number): string => `${cut}.${side}${sides > 2 ? `/${sides}` : ''}`;
const cutOf = (side: string): string => side.split('.')[0];
/** Begins the name of a side when nobody knows the others: more of the structure can be somewhere else. */
const UNSURE = '?';
/** Whether no two of these surfaces have the same tissue: of a structure that both have, they lie on different sides of one cut. */
const areApart = (surfaces: readonly (readonly Piece[])[]): boolean => surfaces.every((one, i) => surfaces.slice(i + 1).every((other) =>
  one.every(([structure, ...sides]) => other.every(([same, ...others]) => same !== structure || sides.some((a) => others.some((b) => a !== b && cutOf(a) === cutOf(b)))))));
/**
 * Whether all of a part of a structure is among what these surfaces have: one of them has all of it, or it was divided further
 * and every side of that cut is there, one after the other. `known` are the parts that the plan knows. Of a cut that has more
 * sides than these, one is missing.
 */
function isThere(piece: Piece, held: readonly Piece[], known: readonly Piece[]): boolean {
  if (held.some((other) => other.every((side) => piece.includes(side)))) return true;
  const further = known.filter((other) => other.length > piece.length && piece.every((side, i) => other[i] === side));
  const sides = [...new Set(further.map((other) => other[piece.length]))];
  return [...new Set(sides.map(cutOf))].some((cut) => {
    const of = sides.filter((side) => cutOf(side) === cut);
    return of.length >= Math.max(2, Number(of[0].split('/')[1] || 2)) && of.every((side) => isThere([...piece, side], held, further));
  });
}
const tumorsIn = (pieces: readonly Piece[]): string[] => [...new Set(pieces.map(([id]) => id))];
const onSides = (record: TissueRecord, sides: readonly string[], mesh?: Mesh): TissueRecord =>
  (sides.length ? { ...record, pieces: piecesOf(record, mesh).map((piece) => [...piece, ...sides]) } : record);

const resized = <R extends TissueRecord | Unread | null | undefined>(record: R, by: number | null): R => {
  if (!record || record.scale === null) return record;
  const scale = by === null ? null : record.scale * by;
  return { ...record, scale: scale !== null && Math.abs(scale - 1) < 1e-6 ? 1 : scale };
};
function read(part: Held[number]): TissueRecord | null | undefined {
  if (!isUnread(part)) return part;
  const mesh = findMesh(part.meshId);
  const record = mesh ? recordOf(mesh, part.versionId) : null;
  return record && resized(onSides(record, part.sides, mesh), part.scale);
}
/** The record of what is joined in one surface */
function joined(held: Held): TissueRecord | null | undefined {
  const records = held.map((part): TissueRecord | null | undefined => {
    const record = read(part);
    if (record !== null || held.length === 1) return record;
    // Nothing tells what such a part is made of. Which tumors were joined with it is known all the same.
    const before = isUnread(part) ? part.before.map((piece) => [...piece, ...part.sides]) : [];
    return { scale: null, tumors: tumorsIn(before), other: true, ...(before.some((piece) => piece.length > 1) && { pieces: before }) };
  });
  if (records.includes(null)) return null;
  const known = records.filter((record) => !!record);
  if (known.length < records.length) return undefined;
  const scale = known.length ? known[0].scale : 1;
  const isOneSize = scale !== null && known.every((record) => record.scale !== null && Math.abs(record.scale / scale - 1) < 1e-6);
  const pieces = known.map((record) => piecesOf(record));
  return {
    scale: isOneSize && areApart(pieces) ? scale : null,
    tumors: [...new Set(known.flatMap((record) => record.tumors.map(finalId)))],
    other: known.some((record) => record.other || (known.length > 1 && !record.tumors.length)),
    ...(known.some((record) => record.pieces) && { pieces: pieces.flat() }),
  };
}

/** What the result of an operation is made of that works on these structures as a step shows them, and joins them when there is more than one. */
export const heldBy = (...from: readonly Shown[]): Held => from.flatMap(({ mesh_id, version_id, transform }) => {
  const [meshId, versionId] = [finalId(mesh_id), finalId(version_id)];
  const mesh = findMesh(meshId);
  const local = localVersions.get(versionId);
  const record = mesh && recordOf(mesh, versionId);
  const before = (): readonly Piece[] => heldBefore(planData(), new Map(useCase.getState().meshes.map((m) => [m.id, m])))(meshId, versionId);
  const held: Held = record ? [record] : ((local?.kind === 'simulated' && local.tissue) || [mesh ? { meshId, versionId, scale: 1, sides: [], before: before() } : null]);
  return held.map((part) => resized(part, volumeScale(transform)));
});
/** The same for what a structure is divided into. Each of it lies on another side of the cut. */
export function heldOn(cut: string, number: number, sides: number, from: Shown): Held {
  const side = sideOf(cut, number, sides);
  const held = heldBy(from);
  const mesh = held.length === 1 ? findMesh(finalId(from.mesh_id)) : undefined;
  return held.map((part) => (isUnread(part) ? { ...part, sides: [...part.sides, side] } : part && onSides(part, [side], mesh)));
}
/** The same for what was joined although it shares space: the volumes do not add up, so the result does not tell how much there is of each. */
export const overlapping = (held: Held): Held => held.map((part) => resized(part, null));

/** Asks the server what versions of a structure have of tumors. One that it no longer has says nothing. */
async function load(meshId: string, versionIds: readonly string[]): Promise<void> {
  const versions = await api.meshes.versions(meshId).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 404) return [];
    throw error;
  });
  noteVersions(versions);
  useTissue.setState(({ known }) => ({ known: { ...Object.fromEntries(versionIds.filter((id) => !(id in known)).map((id) => [id, null])), ...known } }));
}
const reading = new Set<string>();
const setFailures = (ids: readonly string[], reason: string | null): void => {
  const { failed } = useTissue.getState();
  const others = Object.entries(failed).filter(([id]) => !ids.includes(id));
  if (reason || others.length < Object.keys(failed).length) useTissue.setState({ failed: Object.fromEntries([...others, ...(reason ? ids.map((id) => [id, reason]) : [])]) });
};
/** Reads the records that figures lack. When that fails they stay open: the next change of the plan asks again, and so does the user. */
export function readTissue(unread: readonly Pick<Unread, 'meshId' | 'versionId'>[]): void {
  // An answer that is on its way can be older than a version that has come since, so that one is asked for by itself.
  const open = unread.filter((part) => !reading.has(part.versionId));
  for (const meshId of new Set(open.map((part) => part.meshId))) {
    const ids = open.filter((part) => part.meshId === meshId).map((part) => part.versionId);
    ids.forEach((id) => reading.add(id));
    setFailures(ids, null);
    void load(meshId, ids).catch((error: unknown) => setFailures(ids, reasonOf(error, 'The server did not tell what the surface is made of.'))).finally(() => ids.forEach((id) => reading.delete(id)));
  }
}

/** As many tumors as the server takes in one record, and pieces, and entries of a piece */
const MOST = 64;
/** What is stored with a new version. Nothing when a surface that it was made from says nothing. */
export async function recordFor(held: Held = [null]): Promise<TissueRecord | undefined> {
  for (const part of held) if (isUnread(part) && read(part) === undefined) await load(part.meshId, [part.versionId]);
  const record = joined(held);
  if (!record) return undefined;
  // A tumor that the case has lost since has no name there. What is left of it is other tissue.
  const tumors = record.tumors.filter((id) => findMesh(id)).slice(0, MOST);
  const pieces = record.pieces?.filter(([id]) => findMesh(id));
  // A surface that cannot tell its pieces does not say that it has all of a tumor, either. It gives no figure then, and never a wrong one.
  const isShort = !pieces || (pieces.length <= MOST && pieces.every((piece) => piece.length <= MOST));
  const told = isShort ? pieces : tumors.map((id) => [id, `${UNSURE}${newId()}.0`]);
  return { scale: record.scale, tumors, other: record.other || tumors.length < record.tumors.length, ...(told?.length && { pieces: told }) };
}

// -------------------------------------------------------------- what is left

/** Said instead of residual and extent when nothing tells how much of a tumor is left. */
const notKnown = (why: string): string => `${why} The residual volume and the extent of resection are not known.`;
export const UNRECORDED_NOTICE = notKnown('This surface was stored before NeurOptra recorded what it is made of.');
export const UNMARKED_NOTICE = notKnown('This structure was not marked as a tumor when it was operated on.');
export const JOINED_NOTICE = notKnown('Another structure was joined with the tumor.');
export const SIZES_NOTICE = notKnown('Parts that overlap or have different sizes were joined in the tumor.');
export const TWICE_NOTICE = notKnown('Part of the tumor is shown twice.');
export const MISSING_NOTICE = notKnown('Some of the tumor is in no structure of this step, and no operation up to this step has taken it out.');

/** A surface that has tissue of tumors */
export interface Part {
  object: StageObject;
  tumors: readonly string[];
  /** By how much its volume is larger than it was reconstructed, because somebody has resized it by hand before an operation */
  scale: number;
}
/** A tumor, or several that one surface holds together and that cannot be told apart */
export interface TumorsLeft {
  /** In the order of the first step */
  tumors: Mesh[];
  /** The surfaces that the first step shows of them. Null when nothing tells how much of these is tumor, or a record is still being read */
  start: Part[] | null;
  /** Those that the step shows. Null when nothing tells how much is left: `why` says it, or the records are still being read */
  left: Part[] | null;
  why: string | null;
}
const listed = (names: readonly string[]): string => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]);
/** 'Tumor', 'Tumor and Second tumor': all of them, because the figures are those of all */
export const nameOf = ({ tumors }: TumorsLeft): string => listed(tumors.map((mesh) => mesh.name));
/** Said of the models that a step shows as tumors and that do not count */
const notCounted = (models: readonly Mesh[]): string =>
  `${listed(models.map((mesh) => `“${mesh.name}”`))} ${models.length > 1 ? 'are models of simulated surfaces. They are not counted as tumors.' : 'is a model of a simulated surface. It is not counted as a tumor.'}`;

/** The same as if that was all of it */
const asAll = (piece: Piece): Piece => {
  const at = piece.findIndex((side) => side.startsWith(UNSURE));
  return at < 0 ? piece : piece.slice(0, at);
};
/**
 * The parts of tumors that a version has. One that was stored before there were records has what the operations of the plan tell:
 * what was there before, on a side of its own when that was divided, and everything that was merged. Where no operation tells how it
 * was made, because that step was deleted, it can have its own tumor, the one that it is a part or a copy of, and what was ever
 * merged into that structure. Nothing tells whether that is all of it then.
 */
function heldBefore({ stages }: PlanData, byId: ReadonlyMap<string, Mesh>): (meshId: string, versionId: string) => readonly Piece[] {
  const ones = new Set([...byId.values()].filter(isTumor).map((mesh) => mesh.id));
  const operations = stages.flatMap((stage) => stage.operations);
  const can = new Map<string, Set<string>>();
  const of = (meshId: string): Set<string> => {
    const known = can.get(meshId);
    if (known) return known;
    const tumors = new Set<string>();
    can.set(meshId, tumors);
    const mesh = byId.get(meshId);
    if (ones.has(meshId)) tumors.add(meshId);
    else if (mesh && !isReal(mesh) && tissueOf(mesh.structure) === 'tumor') of(mesh.parent_mesh_id ?? '').forEach((id) => tumors.add(id));
    return tumors;
  };
  for (const { changes } of operations.filter((operation) => operation.type === 'merge')) {
    const gone = changes.filter((c) => !c.after_version_id).flatMap((c) => [...of(c.mesh_id)]);
    for (const { mesh_id } of changes.filter((c) => c.before_version_id && c.after_version_id)) gone.forEach((id) => of(mesh_id).add(id));
  }
  const makers = new Map<string, { operation: Operation; number: number }>();
  for (const operation of operations) for (const [number, { after_version_id }] of operation.changes.entries()) {
    const id = after_version_id && finalId(after_version_id);
    if (id && !makers.has(id)) makers.set(id, { operation, number });
  }
  const held = new Map<string, readonly Piece[]>();
  const before = (meshId: string, versionId: string): readonly Piece[] => {
    const id = finalId(versionId);
    const known = held.get(id);
    if (known) return known;
    const mesh = byId.get(meshId);
    const record = recordOf(mesh, id);
    const unsure = (tumors: ReadonlySet<string>): Piece[] => [...tumors].map((tumor) => [tumor, `${UNSURE}${id}.0`]);
    // Operations can lead back to it, because equal surfaces are stored once.
    held.set(id, record ? piecesOf(record, mesh).filter(([tumor]) => ones.has(tumor)) : unsure(of(meshId)));
    const maker = record ? undefined : makers.get(id);
    if (maker) {
      const { operation: { id: cut, type, label, changes }, number } = maker;
      const left = changes.filter((c) => c.after_version_id);
      const from = type === 'merge' ? changes : type === 'separate' ? left : [changes[number]];
      const pieces = from.flatMap((c) => (c.before_version_id ? before(c.mesh_id, c.before_version_id) : []));
      // What was united with it in the panel has stayed in the step. Nothing but the name of the operation tells what that was.
      const united = type === 'optimize' ? [...byId.values()].filter((other) => label.startsWith(`Unite ${other.name} with `)) : [];
      held.set(id, [...(type === 'separate' ? pieces.map((piece) => [...piece, sideOf(cut, number, left.length)]) : pieces), ...united.flatMap((other) => unsure(of(other.id)))]);
    }
    return held.get(id)!;
  };
  return before;
}

/**
 * The version of each structure that a step had before anything was done in it: what the step shows that it was made from. Where
 * that has changed since, it is what the operations began with, and for the rest what the step shows. Null for a version that was
 * exchanged by hand in a plan of an older version: nothing tells what it was.
 */
function versionsAtStart({ based_on, objects, operations, adjusted }: PlanStage, stages: readonly PlanStage[]): Map<string, string | null> {
  const base = stages.find((stage) => stage.id === based_on?.stage_id && stage.updated_at === based_on.updated_at);
  const began = new Map<string, string | null>((base ?? { objects }).objects.map((object) => [object.mesh_id, object.version_id]));
  const seen = new Set<string>();
  const byHand = (marks: readonly { mesh_id: string; before_version_id?: string }[]): void => marks.forEach(({ mesh_id: id, before_version_id: before }) => {
    if (!seen.has(id) && (before || !base)) began.set(id, before ?? null);
    seen.add(id);
  });
  for (const { hand, changes } of operations) {
    byHand((hand ?? []).filter((state) => state.version_id || state.reconstruction));
    for (const { mesh_id: id, before_version_id: before } of changes) {
      if (!seen.has(id) && !before) began.delete(id);
      else if (!seen.has(id)) began.set(id, before);
      seen.add(id);
    }
  }
  byHand((adjusted ?? []).filter((mark) => mark.version || mark.reset));
  return began;
}

/**
 * What a step leaves of the tumors that the first step shows. Every surface with tissue of a tumor counts: a part that was
 * separated until it is hidden or deleted, and a reconstructed structure also while it is hidden. All of a tumor has to be in
 * a surface of the step, or an operation of the plan has taken out the surface that had it. Otherwise nothing tells how much is
 * left. `unread` are versions of which it is not known yet what they have of tumors. `leftOut` says which tumors of the step do
 * not count, because they were built from a simulated surface.
 *
 * The report and the table have the same rule (`resections` in backend/neuroptra/services/figures.py): change them together.
 */
export function tumorsLeft(data: PlanData, stage: PlanStage, meshes: readonly Mesh[]): { groups: TumorsLeft[]; unread: Pick<Unread, 'meshId' | 'versionId'>[]; leftOut: string | null } {
  const byId = new Map(meshes.map((mesh) => [mesh.id, mesh]));
  const operations = data.stages.flatMap((one) => one.operations);
  /** Every version that the plan names, with its structure: together they tell into what the tumors were divided */
  const versions = new Map(data.stages.flatMap(({ objects }) => objects.map((object) => [object.version_id, object.mesh_id] as const)));
  for (const { mesh_id, before_version_id, after_version_id } of operations.flatMap(({ changes }) => changes)) for (const id of [before_version_id, after_version_id]) if (id) versions.set(id, mesh_id);
  const byHand: readonly HandState[] = [...operations.flatMap(({ hand }) => hand ?? []), ...data.stages.flatMap(({ adjusted }) => adjusted ?? [])];
  for (const { mesh_id, version_id, before_version_id } of byHand) for (const id of [version_id, before_version_id]) if (id) versions.set(id, mesh_id);
  const open = new Map<string, Pick<Unread, 'meshId' | 'versionId'>>();
  for (const [id, meshId] of versions) {
    if (recordOf(byId.get(meshId), id) !== undefined) continue;
    const versionId = finalId(id);
    for (const part of localVersions.get(versionId)?.tissue?.filter(isUnread).filter((one) => read(one) === undefined) ?? [{ meshId, versionId }]) open.set(part.versionId, part);
  }
  const has = heldBefore(data, byId);
  const known = [...versions].flatMap(([id, meshId]) => has(meshId, id));
  // An operation takes out what the surfaces had that it removed, but not what another surface of its step has then. A merge takes out nothing.
  // Those of the steps before this one count, and of the steps that it was made from, wherever these are now.
  // A surface can have been exchanged by hand after the operation, or used up by a later one. So those count that the step has at its end
  // and those that it had at its start. Where nothing tells what these were, nothing tells what was taken out, either.
  // A structure that never has any tissue of a tumor in the plan had none then, either, as long as the step is there that this one was made from.
  const holders = new Set([...versions].flatMap(([id, meshId]) => (has(meshId, id).length ? [meshId] : [])));
  const made = new Set<string>();
  for (let one: PlanStage | undefined = stage; one && !made.has(one.id); one = data.stages.find(({ id }) => id === one!.based_on?.stage_id)) made.add(one.id);
  const at = data.stages.findIndex(({ id }) => id === stage.id);
  const taken = data.stages.filter(({ id }, i) => i <= at || made.has(id)).flatMap((one) => {
    const states = [new Map<string, string | null>(one.objects.map((object) => [object.mesh_id, object.version_id])), versionsAtStart(one, data.stages)];
    const isThere = data.stages.some(({ id }) => id === one.based_on?.stage_id);
    return one.operations.flatMap(({ type, changes, hand }): readonly Piece[] => {
      for (const shown of states) {
        for (const { mesh_id, version_id, reconstruction } of hand ?? []) { const id = reconstruction ? byId.get(mesh_id)?.current_version.id : version_id; if (id) shown.set(mesh_id, id); }
        for (const { mesh_id, after_version_id } of changes) if (after_version_id) shown.set(mesh_id, after_version_id); else shown.delete(mesh_id);
      }
      const versionsBeside = states.flatMap((shown) => [...shown]);
      const beside = versionsBeside.flatMap(([meshId, id]) => (id ? has(meshId, id) : []));
      const isUnknown = versionsBeside.some(([meshId, id]) => !id && (!isThere || holders.has(meshId)));
      const gone = type === 'merge' || isUnknown ? [] : changes.flatMap((c) => (c.before_version_id && !c.after_version_id ? has(c.mesh_id, c.before_version_id) : []));
      return gone.flatMap((piece) => known.filter((one) => piece.every((side, i) => one[i] === side) && areApart([[one], beside])));
    });
  });
  type Found = Part & { pieces: readonly Piece[]; doubt: string | null; open?: boolean };
  const isOne = (id: string): boolean => byId.has(id) && isTumor(byId.get(id)!);
  const found = ({ objects }: PlanStage): Found[] => objects.flatMap((object): Found[] => {
    const mesh = byId.get(object.mesh_id);
    if (!mesh || !(object.visible || isReal(mesh))) return [];
    const record = recordOf(mesh, object.version_id);
    if (record === undefined) return isTumor(mesh) ? [{ object, tumors: [mesh.id], pieces: [], scale: 1, doubt: null, open: true }] : [];
    if (!record) {
      const tumors = tumorsIn(has(mesh.id, object.version_id));
      return tumors.length ? [{ object, tumors, pieces: [], scale: 1, doubt: UNRECORDED_NOTICE }] : [];
    }
    const pieces = piecesOf(record, mesh);
    // What has been separated from a structure before that was marked as a tumor does not say that it is one, either.
    const marked = [...own(mesh).tumors, ...pieces.map(([id]) => id).filter(isOne)];
    const tumors = [...new Set([...marked, ...record.tumors])];
    const unmarked = marked.some((id) => !record.tumors.includes(id));
    return tumors.length ? [{ object, tumors, pieces, scale: record.scale ?? 1, doubt: unmarked ? UNMARKED_NOTICE : record.other ? JOINED_NOTICE : record.scale === null ? SIZES_NOTICE : null }] : [];
  });
  const first = found(data.stages[0]);
  const now = stage.id === data.stages[0].id ? first : found(stage);
  const named = [...new Set(first.flatMap((part) => part.tumors))].filter(isOne).map((id) => byId.get(id)!);
  // A model of what a step has left of a tumor is no second one. It counts where the plan starts with such models alone.
  const reconstructed = named.filter((mesh) => mesh.origin !== 'simulation');
  const tumors = reconstructed.length ? reconstructed : named;
  const ids = new Set(tumors.map((mesh) => mesh.id));
  const models = reconstructed.length ? stage.objects.filter((object) => object.visible).flatMap(({ mesh_id: id }) => byId.get(id) ?? []).filter((mesh) => isTumor(mesh) && mesh.origin === 'simulation') : [];

  let groups = tumors.map((mesh) => new Set([mesh.id]));
  for (const part of [...first, ...now]) {
    const touched = groups.filter((group) => part.tumors.some((id) => group.has(id)));
    if (touched.length > 1) groups = [...groups.filter((group) => !touched.includes(group)), new Set(touched.flatMap((group) => [...group]))];
  }
  const order = (group: ReadonlySet<string>): number => tumors.findIndex((mesh) => group.has(mesh.id));
  const there = [...stage.objects.flatMap(({ mesh_id, version_id }) => (byId.has(mesh_id) ? has(mesh_id, version_id) : [])), ...taken];
  /** Why nobody can tell where some of what the first step shows of these tumors is now */
  const missing = (pieces: readonly Piece[]): string | null => {
    const lost = pieces.filter((piece) => !isThere(piece, there, known));
    if (!lost.length || open.size) return null;
    return lost.every((piece) => isThere(piece, there.map(asAll), known)) ? UNRECORDED_NOTICE : MISSING_NOTICE;
  };
  return {
    unread: [...open.values()],
    leftOut: models.length ? notCounted(models) : null,
    groups: groups.sort((a, b) => order(a) - order(b)).map((group): TumorsLeft => {
      const [start, left] = [first, now].map((parts) => parts.filter((part) => part.tumors.some((id) => group.has(id))));
      // What the first step does not show as a tumor is other tissue.
      const doubt = (part: Found): string | null => part.doubt ?? (part.tumors.every((id) => ids.has(id)) ? null : JOINED_NOTICE);
      // A part beside the whole that it was separated from, or a tumor beside the one that it was merged into
      const isTwice = (parts: Found[]): boolean => !areApart(parts.map(({ pieces }) => pieces.filter(([id]) => group.has(id))));
      const why = [...left, ...start].map(doubt).find((reason) => reason) ?? (isTwice(left) || isTwice(start) ? TWICE_NOTICE : missing(start.flatMap(({ pieces }) => pieces.filter(([id]) => group.has(id)))));
      const mixed = isTwice(start) || start.some((part) => part.open || [JOINED_NOTICE, SIZES_NOTICE].includes(doubt(part) ?? ''));
      return { tumors: tumors.filter((mesh) => group.has(mesh.id)), start: mixed ? null : start, left: why || open.size ? null : left, why };
    }),
  };
}
