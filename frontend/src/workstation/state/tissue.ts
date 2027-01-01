/**
 * Which surfaces of a plan have tissue of which tumors, and in which size. Every surface that a plan makes says so itself: its
 * record is stored with it and never changes, like its geometry (docs/API.md, section 9). So how much of a tumor is left does
 * not depend on the steps that the plan still has, nor on their order.
 */
import { create } from 'zustand';
import { api, ApiError } from '@/lib/api/client';
import type { Mesh, MeshVersion, PlanData, PlanStage, StageObject, TissueRecord } from '@/lib/api/types';
import { tissueOf } from './anatomy';
import { findMesh } from './case';
import { finalId } from './ids';
import { volumeScale } from './measures';
import { localVersions } from './plan';
import type { Shown } from './target';

/** A stored version whose record has not been read yet, and by how much it was resized before it was operated on */
interface Unread { meshId: string; versionId: string; scale: number }
/**
 * What a new surface is made of: the record of everything that was joined in it. Null for a surface that has none, which was
 * stored before there were records. An operation does not wait until one is read, so its result can name the version instead.
 */
export type Held = readonly (TissueRecord | Unread | null)[];
const isUnread = (part: Held[number]): part is Unread => !!part && 'versionId' in part;

/** For everything that is created new, a copy or a cavity as well as a flap: it is no tissue of a tumor that could be left. */
export const NO_TISSUE: Held = [{ scale: 1, tumors: [], other: false }];

/** Made from voxels or a file, and not by a plan. A surface that was built from a mask of a simulated one is called simulated, too. */
const isReal = (mesh: Mesh): boolean => mesh.origin !== 'simulation' || !!mesh.source_method;
export const isTumor = (mesh: Mesh): boolean => isReal(mesh) && tissueOf(mesh.structure) === 'tumor';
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
const resized = <R extends TissueRecord | Unread | null | undefined>(record: R, by: number): R => {
  if (!record || record.scale === null) return record;
  const scale = record.scale * by;
  return { ...record, scale: Math.abs(scale - 1) < 1e-6 ? 1 : scale };
};
function read(part: Held[number]): TissueRecord | null | undefined {
  if (!isUnread(part)) return part;
  const mesh = findMesh(part.meshId);
  return mesh ? resized(recordOf(mesh, part.versionId), part.scale) : null;
}
/** The record of what is joined in one surface */
function joined(held: Held): TissueRecord | null | undefined {
  const records = held.map(read);
  if (records.includes(null)) return null;
  const known = records.filter((record) => !!record);
  if (known.length < records.length) return undefined;
  const scale = known.length ? known[0].scale : 1;
  return {
    scale: scale !== null && known.every((record) => record.scale !== null && Math.abs(record.scale / scale - 1) < 1e-6) ? scale : null,
    tumors: [...new Set(known.flatMap((record) => record.tumors.map(finalId)))],
    other: known.some((record) => record.other || (known.length > 1 && !record.tumors.length)),
  };
}

/** What the result of an operation is made of that works on these structures as a step shows them, and joins them when there is more than one. */
export const heldBy = (...from: readonly Shown[]): Held => from.flatMap(({ mesh_id, version_id, transform }) => {
  const [meshId, versionId] = [finalId(mesh_id), finalId(version_id)];
  const mesh = findMesh(meshId);
  const local = localVersions.get(versionId);
  const record = mesh && recordOf(mesh, versionId);
  const held: Held = record ? [record] : ((local?.kind === 'simulated' && local.tissue) || [mesh && record === undefined ? { meshId, versionId, scale: 1 } : null]);
  return held.map((part) => resized(part, volumeScale(transform)));
});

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

/** As many tumors as the server takes in one record */
const MOST = 64;
/** What is stored with a new version. Nothing when a surface that it was made from says nothing. */
export async function recordFor(held: Held = [null]): Promise<TissueRecord | undefined> {
  if (held.includes(null)) return undefined;
  for (const part of held) if (isUnread(part) && read(part) === undefined) await load(part.meshId, [part.versionId]);
  const record = joined(held);
  if (!record) return undefined;
  // A tumor that the case has lost since has no name there. What is left of it is other tissue.
  const tumors = record.tumors.filter((id) => findMesh(id)).slice(0, MOST);
  return { ...record, tumors, other: record.other || tumors.length < record.tumors.length };
}

// -------------------------------------------------------------- what is left

/** Said instead of residual and extent when nothing tells how much of a tumor is left. */
const notKnown = (why: string): string => `${why} The residual volume and the extent of resection are not known.`;
export const UNRECORDED_NOTICE = notKnown('This surface was stored before NeurOptra recorded what it is made of.');
export const UNMARKED_NOTICE = notKnown('This structure was not marked as a tumor when it was operated on.');
export const JOINED_NOTICE = notKnown('Another structure was joined with the tumor.');
export const SIZES_NOTICE = notKnown('Parts of different size were joined in the tumor.');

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
  type Found = Part & { doubt: string | null; open?: boolean };
  const found = ({ objects }: PlanStage): Found[] => objects.flatMap((object): Found[] => {
    const mesh = byId.get(object.mesh_id);
    if (!mesh || !(object.visible || isReal(mesh))) return [];
    const record = recordOf(mesh, object.version_id);
    if (record === undefined) {
      const versionId = finalId(object.version_id);
      unread.push(...(localVersions.get(versionId)?.tissue?.filter(isUnread) ?? [{ meshId: mesh.id, versionId }]));
      return isTumor(mesh) ? [{ object, tumors: [mesh.id], scale: 1, doubt: null, open: true }] : [];
    }
    if (!record) {
      const tumors = [...(before ??= heldBefore(data, byId))(mesh.id)];
      return tumors.length ? [{ object, tumors, scale: 1, doubt: UNRECORDED_NOTICE }] : [];
    }
    const itself = own(mesh).tumors;
    const tumors = [...new Set([...itself, ...record.tumors])];
    // Parts that were separated from it before it was marked do not say that they are tumor, either.
    const unmarked = itself.some((id) => !record.tumors.includes(id));
    return tumors.length ? [{ object, tumors, scale: record.scale ?? 1, doubt: unmarked ? UNMARKED_NOTICE : record.other ? JOINED_NOTICE : record.scale === null ? SIZES_NOTICE : null }] : [];
  });
  const first = found(data.stages[0]);
  const now = stage.id === data.stages[0].id ? first : found(stage);
  const tumors = [...new Set(first.flatMap((part) => part.tumors))].map((id) => byId.get(id)).filter((mesh) => mesh && isTumor(mesh)) as Mesh[];
  const ids = new Set(tumors.map((mesh) => mesh.id));

  let groups = tumors.map((mesh) => new Set([mesh.id]));
  for (const part of [...first, ...now]) {
    const touched = groups.filter((group) => part.tumors.some((id) => group.has(id)));
    if (touched.length > 1) groups = [...groups.filter((group) => !touched.includes(group)), new Set(touched.flatMap((group) => [...group]))];
  }
  const order = (group: ReadonlySet<string>): number => tumors.findIndex((mesh) => group.has(mesh.id));
  return {
    unread,
    groups: groups.sort((a, b) => order(a) - order(b)).map((group): TumorsLeft => {
      const [start, left] = [first, now].map((parts) => parts.filter((part) => part.tumors.some((id) => group.has(id))));
      // What the first step does not show as a tumor is other tissue.
      const doubt = (part: Found): string | null => part.doubt ?? (part.tumors.every((id) => ids.has(id)) ? null : JOINED_NOTICE);
      const why = [...left, ...start].map(doubt).find((reason) => reason) ?? null;
      const mixed = start.some((part) => part.open || [JOINED_NOTICE, SIZES_NOTICE].includes(doubt(part) ?? ''));
      return { tumors: tumors.filter((mesh) => group.has(mesh.id)), start: mixed ? null : start, left: why || unread.length ? null : left, why };
    }),
  };
}
