/**
 * Which surfaces of a plan have tissue of which tumors, and in which size. Every surface that a plan makes says so itself: its
 * record is stored with it and never changes, like its geometry (docs/API.md, section 9). So how much of a tumor is left does
 * not depend on the steps that the plan still has, nor on their order.
 */
import { create } from 'zustand';
import { api, ApiError } from '@/lib/api/client';
import type { Mesh, MeshVersion, PlanData, PlanStage, StageObject, TissueRecord } from '@/lib/api/types';
import { tissueOf } from './anatomy';
import { findMesh, useCase } from './case';
import { finalId } from './ids';
import { volumeScale } from './measures';
import { localVersions, planData } from './plan';
import type { Shown } from './target';

/** A stored version whose record has not been read yet, or that has none because it was stored before there were records */
interface Unread {
  meshId: string;
  versionId: string;
  /** By how much it was resized before it was operated on. Null when that no longer tells how much of it there is */
  scale: number | null;
  /** The sides of cuts that it lies on since, see `pieces` of a record */
  sides: readonly string[];
  /** The tumors that it can have if it has no record */
  before: readonly string[];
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

/** What the server has told about versions that plans have made, by their ids */
export const useTissue = create<{ known: Record<string, TissueRecord | 'reconstruction' | null> }>(() => ({ known: {} }));
const toldBy = ({ kind, quality }: MeshVersion): TissueRecord | 'reconstruction' | null =>
  (kind !== 'simulated' || quality?.built_from ? 'reconstruction' : ((quality?.tissue as TissueRecord | undefined) ?? null));
export const resetTissue = (): void => useTissue.setState({ known: {} });
export const noteVersions = (versions: readonly MeshVersion[]): void =>
  useTissue.setState(({ known }) => ({ known: { ...known, ...Object.fromEntries(versions.map((version) => [version.id, toldBy(version)])) } }));

/** What a surface has of tumors. Null when it does not say, and undefined as long as that has not been read. */
export function recordOf(mesh: Mesh, versionId: string): TissueRecord | null | undefined {
  const id = finalId(versionId);
  const local = localVersions.get(id);
  if (local?.kind === 'simulated') return joined(local.tissue ?? [null]);
  // What a plan makes of a reconstructed structure never becomes its current version.
  if (local || (isReal(mesh) && (mesh.reconstruction_ids.includes(id) || mesh.current_version.id === id))) return own(mesh);
  const listed = [mesh.current_version, mesh.original_version].find((version) => version.id === id && version.sha256);
  const known = listed ? toldBy(listed) : useTissue.getState().known[id];
  return known === 'reconstruction' ? own(mesh) : known;
}
/** The parts of structures that a surface has tissue of. What was never divided has all of its own structure, and of the tumors in it. */
const piecesOf = (record: TissueRecord, mesh?: Mesh): string[][] =>
  record.pieces ?? [...new Set([...(mesh && isReal(mesh) ? [mesh.id] : []), ...record.tumors])].map((id) => [id]);
const cutOf = (side: string): string => side.split('.')[0];
/** Whether no two of these surfaces have the same tissue: of a structure that both have, they lie on different sides of one cut. */
const areApart = (surfaces: readonly string[][][]): boolean => surfaces.every((one, i) => surfaces.slice(i + 1).every((other) =>
  one.every(([structure, ...sides]) => other.every(([same, ...others]) => same !== structure || sides.some((a) => others.some((b) => a !== b && cutOf(a) === cutOf(b)))))));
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
    // Nothing tells what such a part is made of. Which tumors were joined with it is known all the same.
    return record === null && held.length > 1 ? { scale: null, tumors: [...(isUnread(part) ? part.before : [])], other: true } : record;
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
  const before = (): string[] => [...heldBefore(planData(), new Map(useCase.getState().meshes.map((m) => [m.id, m])))(meshId)];
  const held: Held = record ? [record] : ((local?.kind === 'simulated' && local.tissue) || [mesh ? { meshId, versionId, scale: 1, sides: [], before: before() } : null]);
  return held.map((part) => resized(part, volumeScale(transform)));
});
/** The same for what a structure is divided into. Each of it lies on another side of the cut: `<cut>.<number>`. */
export function heldOn(side: string, from: Shown): Held {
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
/** Reads the records that figures lack. When that fails they stay open: the next change of the plan asks again. */
export function readTissue(unread: readonly Pick<Unread, 'meshId' | 'versionId'>[]): void {
  // An answer that is on its way can be older than a version that has come since, so that one is asked for by itself.
  const open = unread.filter((part) => !reading.has(part.versionId));
  for (const meshId of new Set(open.map((part) => part.meshId))) {
    const ids = open.filter((part) => part.meshId === meshId).map((part) => part.versionId);
    ids.forEach((id) => reading.add(id));
    void load(meshId, ids).catch(() => undefined).finally(() => ids.forEach((id) => reading.delete(id)));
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
  // Without its pieces a surface counts as undivided. Beside another part of the tumor it gives no figure then, and never a wrong one.
  const isShort = pieces?.length && pieces.length <= MOST && pieces.every((piece) => piece.length <= MOST);
  return { scale: record.scale, tumors, other: record.other || tumors.length < record.tumors.length, ...(isShort && { pieces }) };
}

// -------------------------------------------------------------- what is left

/** Said instead of residual and extent when nothing tells how much of a tumor is left. */
const notKnown = (why: string): string => `${why} The residual volume and the extent of resection are not known.`;
export const UNRECORDED_NOTICE = notKnown('This surface was stored before NeurOptra recorded what it is made of.');
export const UNMARKED_NOTICE = notKnown('This structure was not marked as a tumor when it was operated on.');
export const JOINED_NOTICE = notKnown('Another structure was joined with the tumor.');
export const SIZES_NOTICE = notKnown('Parts that overlap or have different sizes were joined in the tumor.');
export const TWICE_NOTICE = notKnown('Part of the tumor is shown twice.');
export const MISSING_NOTICE = notKnown('No operation of this plan has taken the tumor out. It can be in another structure.');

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
/** 'Tumor', 'Tumor and Second tumor': all of them, because the figures are those of all */
export const nameOf = ({ tumors }: TumorsLeft): string => {
  const names = tumors.map((mesh) => mesh.name);
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
};

/**
 * What a surface can hold that was stored before there were records: its own tumor, the one that it is a part or a copy of,
 * and what an older plan has merged into it. One that was merged is gone from the step, and would count as taken out.
 */
function heldBefore({ stages }: PlanData, byId: ReadonlyMap<string, Mesh>): (meshId: string) => ReadonlySet<string> {
  const held = new Map<string, Set<string>>();
  const of = (meshId: string): Set<string> => {
    const known = held.get(meshId);
    if (known) return known;
    const tumors = new Set<string>();
    held.set(meshId, tumors);
    const mesh = byId.get(meshId);
    if (mesh && isTumor(mesh)) tumors.add(meshId);
    else if (mesh && !isReal(mesh) && tissueOf(mesh.structure) === 'tumor') of(mesh.parent_mesh_id ?? '').forEach((id) => tumors.add(id));
    return tumors;
  };
  for (const { changes } of stages.flatMap((stage) => stage.operations).filter((operation) => operation.type === 'merge')) {
    const gone = changes.filter((c) => !c.after_version_id).flatMap((c) => [...of(c.mesh_id)]);
    for (const { mesh_id } of changes.filter((c) => c.before_version_id && c.after_version_id)) gone.forEach((id) => of(mesh_id).add(id));
  }
  return of;
}

/**
 * What a step leaves of the tumors that the first step shows. Every surface with tissue of a tumor counts: a part that was
 * separated until it is hidden or deleted, and a reconstructed structure also while it is hidden. `unread` are versions of which
 * it is not known yet what they have of tumors.
 *
 * The report and the table have the same rule (`resections` in backend/neuroptra/services/figures.py): change them together.
 */
export function tumorsLeft(data: PlanData, stage: PlanStage, meshes: readonly Mesh[]): { groups: TumorsLeft[]; unread: Pick<Unread, 'meshId' | 'versionId'>[] } {
  const byId = new Map(meshes.map((mesh) => [mesh.id, mesh]));
  let before: ReturnType<typeof heldBefore> | undefined;
  const unread: Pick<Unread, 'meshId' | 'versionId'>[] = [];
  type Found = Part & { pieces: string[][]; doubt: string | null; open?: boolean };
  const isOne = (id: string): boolean => byId.has(id) && isTumor(byId.get(id)!);
  const found = ({ objects }: PlanStage): Found[] => objects.flatMap((object): Found[] => {
    const mesh = byId.get(object.mesh_id);
    if (!mesh || !(object.visible || isReal(mesh))) return [];
    const record = recordOf(mesh, object.version_id);
    if (record === undefined) {
      const versionId = finalId(object.version_id);
      unread.push(...(localVersions.get(versionId)?.tissue?.filter(isUnread).filter((part) => read(part) === undefined) ?? [{ meshId: mesh.id, versionId }]));
      return isTumor(mesh) ? [{ object, tumors: [mesh.id], pieces: [], scale: 1, doubt: null, open: true }] : [];
    }
    if (!record) {
      const tumors = [...(before ??= heldBefore(data, byId))(mesh.id)];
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

  let groups = tumors.map((mesh) => new Set([mesh.id]));
  for (const part of [...first, ...now]) {
    const touched = groups.filter((group) => part.tumors.some((id) => group.has(id)));
    if (touched.length > 1) groups = [...groups.filter((group) => !touched.includes(group)), new Set(touched.flatMap((group) => [...group]))];
  }
  const order = (group: ReadonlySet<string>): number => tumors.findIndex((mesh) => group.has(mesh.id));
  /** Whether a surface of the step does not tell all that is in it: a tumor that an older plan has merged, or that was merged before it was marked */
  const isVague = (): boolean => stage.objects.some((object) => {
    const mesh = byId.get(object.mesh_id);
    const record = mesh && (object.visible || isReal(mesh)) ? recordOf(mesh, object.version_id) : undefined;
    return record === null || !!record?.other;
  });
  const isTakenOut = (id: string): boolean => data.stages.some(({ operations }) => operations.some(({ type, changes }) =>
    type !== 'merge' && changes.some((change) => change.mesh_id === id && !change.after_version_id)));
  return {
    unread,
    groups: groups.sort((a, b) => order(a) - order(b)).map((group): TumorsLeft => {
      const [start, left] = [first, now].map((parts) => parts.filter((part) => part.tumors.some((id) => group.has(id))));
      // What the first step does not show as a tumor is other tissue.
      const doubt = (part: Found): string | null => part.doubt ?? (part.tumors.every((id) => ids.has(id)) ? null : JOINED_NOTICE);
      // A part beside the whole that it was separated from, or a tumor beside the one that it was merged into
      const isTwice = (parts: Found[]): boolean => !areApart(parts.map(({ pieces }) => pieces.filter(([id]) => group.has(id))));
      const isMissing = !left.length && ![...group].every(isTakenOut) && isVague();
      const why = [...left, ...start].map(doubt).find((reason) => reason) ?? (isTwice(left) || isTwice(start) ? TWICE_NOTICE : isMissing ? MISSING_NOTICE : null);
      const mixed = isTwice(start) || start.some((part) => part.open || [JOINED_NOTICE, SIZES_NOTICE].includes(doubt(part) ?? ''));
      return { tumors: tumors.filter((mesh) => group.has(mesh.id)), start: mixed ? null : start, left: why || unread.length ? null : left, why };
    }),
  };
}
