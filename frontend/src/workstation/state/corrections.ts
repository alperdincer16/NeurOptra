/**
 * Surfaces between this window and the case. New geometry is stored, corrections become the
 * reconstructions of the case or are taken back, and the plan follows what changes in the case.
 * Other people work on the same structures: nothing of theirs is replaced without a question.
 */
import { toast } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Mesh } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { session } from '../session';
import { caseId, findMesh, isJustBuilt, isReserved, OWNER_ONLY, putMesh, updateMesh, useCase, withSurface } from './case';
import { finalId, noteFinalIds, remapIds } from './ids';
import { isLeftBehind } from './places';
import { applyIds, caseVersion, lineage, localVersions, onFinalIds, replaced, uploaded, usePlan, type HistoryEntry, type PlanDocument } from './plan';
import { adoptMeshes, referencedIds } from './plan-data';
import { whyNotEverywhere } from './protected';
import { noteVersions, recordFor } from './tissue';

// ------------------------------------------------------ what stops storing

/** The plan or the case is no longer as it was when storing began. It starts anew with the plan as it is now. */
export class Again extends Error {}
/** The owner of the case keeps a structure for themselves that was corrected here. */
class Reserved extends Again {}
/** The server no longer knows a structure. */
export class Missing extends Error {
  readonly meshId: string;
  constructor(meshId: string, message: string) {
    super(message);
    this.meshId = meshId;
  }
}
/** Whether it is open what became of a request: the server could not be reached, or did not say. */
export const noAnswer = (error: unknown): boolean => error instanceof ApiError && (error.status === 0 || error.status >= 500);
/** A change of a surface has failed that is no new shape. After a lost answer the surface is read again, because the case may have the change. */
export async function sayUnsaved(mesh: Mesh, error: unknown, what: string, isStored: (now: Mesh) => boolean): Promise<void> {
  if (noAnswer(error)) {
    const now = await api.meshes.get(mesh.id).catch(() => null);
    if (!now) return void toast.warn('The server did not answer', { description: `It is not known whether ${what.toLowerCase()} of “${mesh.name}” was saved. What you see here is from before.` });
    updateMesh(now);
    if (isStored(now)) return;
  }
  toast.error(`${what} was not saved`, error);
}

// ---------------------------------------------------- what the case has now

let storing = false;
/**
 * Surfaces of the case as saving leaves them. The plan asked for these changes, so it must not
 * follow them in turn: that would put back what the user has undone meanwhile.
 */
export function putMeshes(change: (meshes: Mesh[]) => Mesh[]): void {
  storing = true;
  try {
    useCase.setState((s) => ({ meshes: change(s.meshes) }));
  } finally {
    storing = false;
  }
}
const putRecord = (record: Mesh, id = record.id): void => putMeshes((meshes) => meshes.map((mesh) => (mesh.id === id ? record : mesh)));

/**
 * Structures whose reconstruction a request is changing, or of which it is not known what became of
 * the last one. Until that is known, nothing that a list says about their current version counts.
 */
const unsure = new Set<string>();
/** Structures of which a list had news that had to wait for that */
const withheld = new Set<string>();
/**
 * What requests without an answer asked for, by structure: ids of versions, and checksums of
 * surfaces. When the case has one of them after all, it came from here. As soon as the case has
 * another version than those requests named as the present one, the server refuses them.
 */
const sent = new Map<string, Set<string>>();
/** The corrections that belong to the plan as it is stored */
let kept: Record<string, string> = {};
/** The first surface of structures that were deleted from the case */
const firstOf = new Map<string, string>();

/** What is known here belongs to the plan that was open. */
export function forgetCorrections(): void {
  for (const memory of [replaced, unsure, withheld, sent, disputed, uploaded, firstOf]) memory.clear();
  kept = {};
}
export const noteStored = ({ corrected }: PlanDocument): void => void (kept = corrected);

/** The record of a structure that a list or an answer brings, as far as it is newer than the known one. */
export function newer(known: Mesh, listed: Mesh): Mesh {
  // An answer that the server gave before saving changed a reconstruction can arrive after it.
  if (Date.parse(listed.updated_at) < Date.parse(known.updated_at)) return known;
  if (!unsure.has(known.id) || listed.current_version.id === known.current_version.id) return listed;
  withheld.add(known.id);
  // What the list says about the place of its own current version says nothing about this one.
  const left_behind = listed.left_behind_ids?.includes(known.current_version.id) ?? known.left_behind;
  return { ...listed, current_version: known.current_version, left_behind, outdated: left_behind || listed.outdated, updated_at: known.updated_at };
}

/** Notes in `replaced` what saving made the reconstruction of a structure. */
function noteCurrent(mesh: Mesh, versionId: string): void {
  const was = mesh.current_version.id;
  if (was === versionId) return;
  let entry = replaced.get(mesh.id);
  // Changed by somebody else in between: theirs is the version to go back to.
  if (!entry || (was !== entry.before && !entry.own.has(was))) replaced.set(mesh.id, (entry = { before: was, own: new Set() }));
  if (versionId !== entry.before) entry.own.add(versionId);
}

/** Reads how the case has a structure now. What somebody else made of it reaches the plan like every change of the case. */
async function look(meshId: string): Promise<void> {
  const record = await about(meshId, api.meshes.get(meshId));
  unsure.delete(meshId);
  withheld.delete(meshId);
  if (findMesh(meshId)) putMesh(record);
}
/** The answer to a request about one structure. */
const about = <R>(meshId: string, request: Promise<R>): Promise<R> =>
  request.catch((error: unknown) => {
    throw error instanceof ApiError && error.status === 404 ? new Missing(meshId, error.message) : error;
  });

/** Finds out what became of the requests that got no answer. */
export async function settle(gone: () => boolean): Promise<void> {
  for (const meshId of [...unsure]) {
    if (!findMesh(meshId)) unsure.delete(meshId);
    else await look(meshId);
    if (gone()) return;
  }
}

/**
 * Sends a request that makes a version the current one of a structure. It names the version that is
 * replaced, and the server refuses when that is no longer the current one. `mark`: by what the
 * result can be recognized when the answer gets lost.
 */
async function change<R>(mesh: Mesh, request: (base: string) => Promise<R>, mark: () => Promise<string>, gone: () => boolean): Promise<R> {
  unsure.add(mesh.id);
  try {
    const answer = await about(mesh.id, request(mesh.current_version.id));
    unsure.delete(mesh.id);
    sent.delete(mesh.id);
    return answer;
  } catch (error) {
    if (noAnswer(error)) {
      unsure.add(mesh.id); // also when another plan is open by now: it has to find out as well
      const asked = await mark().catch(() => null);
      if (asked && !gone()) sent.set(mesh.id, (sent.get(mesh.id) ?? new Set()).add(asked));
      throw error;
    }
    unsure.delete(mesh.id);
    const code = error instanceof ApiError ? error.code : null;
    if (code === 'version_conflict' || code === 'owner_only') {
      await look(mesh.id);
      throw code === 'owner_only' ? new Reserved() : new Again();
    }
    if (withheld.has(mesh.id)) await look(mesh.id).catch(() => undefined);
    throw error;
  }
}
/** The case has the version that was asked for. */
function took(record: Mesh, gone: () => boolean): void {
  const known = findMesh(record.id);
  if (!known) return;
  // The correction belongs to a plan that is no longer open. For the one that is, it is a change of the case.
  if (gone()) return putMesh(record);
  noteCurrent(known, record.current_version.id);
  putRecord(record);
}
async function makeCurrent(mesh: Mesh, versionId: string, gone: () => boolean): Promise<void> {
  took(await change(mesh, (base) => api.meshes.restore(mesh.id, versionId, base), async () => versionId, gone), gone);
  if (withheld.has(mesh.id)) await look(mesh.id).catch(() => undefined);
}

/** A moment after both, for a change that was made after what is known here, whatever version it chose. */
function later(known: string, made: string): string {
  const [a, b] = [Date.parse(known), Date.parse(made)];
  return b > a || Number.isNaN(a) ? made : new Date(a + 1).toISOString();
}
const checksum = async (bytes: Uint8Array): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))].map((byte) => byte.toString(16).padStart(2, '0')).join('');

// ------------------------------------------------------------- storing

/** Nearest ancestor that the server knows; steps skipped by undo or merging have no version there. */
function storedParent(versionId: string | null): string | null {
  for (let id = versionId && finalId(versionId); id; ) {
    const local = localVersions.get(id);
    if (!local) return id.startsWith('local-') ? null : id;
    id = local.parent && finalId(local.parent);
  }
  return null;
}
/**
 * The stored surfaces that a version of a piece goes back to, the nearest first, as far as this window knows them. One that was only
 * changed was cut where the version before it was. That one is not always stored, and then nothing else would tell where that was.
 * One that an update has cut again has the version before it as its parent, but it was made from another surface.
 */
function cutFrom(versionId: string): string[] {
  const source = [...lineOf(versionId)].map((id) => localVersions.get(id)?.from).find(Boolean);
  return lineage(source, ({ parent, from }) => from ?? parent).filter((id) => !id.startsWith('local-'));
}
/**
 * The structures that a piece was made from and that the server does not have yet, nearest first, and the one behind them that it
 * has: one of the open plan or of the case. A piece of another plan goes with that, or has gone, and is no origin for one that stays.
 */
function wholesOf(piece: Mesh | undefined): { local: string[]; stored: string | null } {
  const open = usePlan.getState().meta.id;
  const passed = new Set<string>();
  const local: string[] = [];
  for (let whole = piece; whole?.parent_mesh_id; ) {
    const id = finalId(whole.parent_mesh_id);
    if (passed.has(id)) break;
    passed.add(id);
    whole = findMesh(id);
    if (id.startsWith('local-')) local.push(id);
    else if (!whole || whole.plan_id === null || whole.plan_id === open) return { local, stored: id };
  }
  return { local, stored: null };
}
/** A version made here, and those it was made from that are not stored either. */
function lineOf(versionId: string | undefined): Set<string> {
  const line = new Set<string>();
  for (let id: string | null = versionId ?? null; id && !line.has(id); id = localVersions.get(id)?.parent ?? null) line.add(id);
  return line;
}

/**
 * Stores the surfaces made here that a state of the plan refers to, and gives the case the
 * reconstructions that state asks for. Returns it with the final ids, which the open plan gets as
 * soon as a surface is stored, also when the rest fails. Null when another plan was opened meanwhile.
 */
export async function storeGeometry(document: PlanDocument, gone: () => boolean): Promise<PlanDocument | null> {
  let state = document;
  const planId = usePlan.getState().meta.id!;
  const needed = referencedIds(state.data).versions;
  const corrections = new Set(Object.values(state.corrected).flatMap((version) => [...lineOf(version)]));
  Object.values(state.corrected).forEach((version) => needed.add(version));
  const encode = async (versionId: string) => session().background.encode(await session().meshes.data(versionId));
  /** The final ids reach the list of structures and the plan at once: in between, a structure would be missing or count twice. */
  const stored = (map: Map<string, string>, record: () => void = () => undefined) => {
    noteFinalIds(map);
    record();
    applyIds(map);
    state = remapIds(state, map);
  };
  /** What is done to the case must still be wanted. */
  const wanted = () => {
    const live = usePlan.getState().document;
    if (JSON.stringify(live.corrected) !== JSON.stringify(state.corrected) || disputedIn(live)) throw new Again();
  };

  // Insertion order of localVersions is creation order, so a version comes after the one that it was made from. Of a structure that
  // was divided, only the last version may still be needed, which is newer than its pieces: it has to be there before they are.
  const depthOf = (id: string): number => wholesOf(findMesh(localVersions.get(id)!.mesh_id)).local.length;
  const order = [...localVersions.keys()].filter((key) => needed.has(key)).map((id) => ({ id, depth: depthOf(id) })).sort((a, b) => a.depth - b.depth);
  for (const { id } of order) {
    if (gone()) return null;
    const info = localVersions.get(id);
    if (!info) continue;
    const bytes = await encode(id);
    const tissue = await recordFor(info.tissue);
    const sources = cutFrom(id);
    const from = sources[0] ?? info.from;
    const made_from_version_id = sources.at(-1); // the reconstruction: a step that is stored can go with its plan
    const mesh = findMesh(info.mesh_id);
    if (gone()) return null;
    if (!mesh) throw new Again(); // it was deleted just now
    if (mesh.id.startsWith('local-')) {
      const created = await api.meshes.create(caseId(), {
        name: mesh.name, structure: mesh.structure, group: mesh.group, color: mesh.color, opacity: mesh.opacity, origin: 'simulation', plan_id: planId,
        // One that the plan does not need any more, the server never gets.
        parent_mesh_id: wholesOf(mesh).stored, made_from_version_id, label: info.label, tissue,
      }, bytes);
      uploaded.set(created.original_version.id, { ...info, from, mesh_id: created.id, parent: null });
      const { name, group } = findMesh(mesh.id) ?? mesh; // it can have been renamed on its way
      stored(new Map([[mesh.id, created.id], [id, created.original_version.id]]), () => putRecord({ ...created, name, group }, mesh.id));
      if (name !== mesh.name || group !== mesh.group) await rename(created, { name, group });
      continue;
    }
    const parent = storedParent(info.parent) ?? mesh.original_version.id;
    if (info.kind === 'edited' && corrections.has(id)) {
      wanted();
      const version = await change(mesh, (base) => api.meshes.addVersion(mesh.id, { kind: 'edited', label: info.label, plan_id: null, parent_version_id: parent, base_version_id: base }, bytes), () => checksum(bytes), gone);
      const now = findMesh(mesh.id) ?? mesh;
      // When an earlier answer got lost, the case had it already. Nothing has changed then, and the next list is not older than this.
      const updated_at = now.current_version.id === version.id ? now.updated_at : later(mesh.updated_at, version.created_at);
      const reconstructions = [...new Set([...now.reconstruction_ids, version.id])];
      stored(new Map([[id, version.id]]), () => took({ ...withSurface(now, version), reconstruction_ids: reconstructions, version_count: mesh.version_count + 1, updated_at }, gone));
      // The server answered with the version only. Without the exact record nothing is wrong, only the count of versions.
      await look(mesh.id).catch(() => undefined);
    } else {
      // A correction that the plan does not ask for any more, but an operation began with, does not become current.
      const version = await about(mesh.id, api.meshes.addVersion(mesh.id, { kind: 'simulated', label: info.label, plan_id: planId, parent_version_id: parent, made_from_version_id, tissue }, bytes));
      noteVersions([version]);
      // The server gives back an earlier version if that has the same shape. What was made from that one cannot be what it was made from.
      uploaded.set(version.id, { ...info, from, kind: 'simulated', parent: version.parent_version_id === undefined ? parent : version.parent_version_id });
      stored(new Map([[id, version.id]]));
    }
  }

  // The case gets the reconstructions the plan asks for: a correction that was done again after its undo had been
  // stored, and the version of before for one that was undone after it had been stored.
  for (const [meshId, versionId] of Object.entries(state.corrected)) {
    const mesh = findMesh(meshId);
    if (gone()) return null;
    if (!mesh || mesh.current_version.id === versionId) continue;
    wanted();
    await bring(mesh, versionId, gone);
  }
  for (const meshId of [...replaced.keys()]) {
    if (gone()) return null;
    if (meshId in state.corrected || !isOwn(meshId)) continue;
    wanted();
    await withdraw(meshId, gone);
  }
  return gone() ? null : state;
}
/** Tells the server what an object is called now. `created`: as the server has it */
async function rename(created: Mesh, change: Pick<Mesh, 'name' | 'group'>): Promise<void> {
  try {
    putRecord(await api.meshes.update(created.id, change));
  } catch (error) {
    putRecord({ ...(findMesh(created.id) ?? created), name: created.name, group: created.group });
    toast.error(`The new ${change.name === created.name ? 'group' : 'name'} of “${created.name}” was not saved`, error);
  }
}
/** Whether the case has a correction from here as the reconstruction of a structure */
const isOwn = (meshId: string): boolean => !!replaced.get(meshId)?.own.has(findMesh(meshId)?.current_version.id ?? '');
/** Takes a correction back in the case that was undone here: the structure gets the version of before. False when there is none. */
export async function withdraw(meshId: string, gone: () => boolean): Promise<boolean> {
  if (!isOwn(meshId)) return false;
  await bring(findMesh(meshId)!, replaced.get(meshId)!.before, gone);
  return true;
}
/**
 * Gives a structure a version that is stored already. When the owner has kept the surface to themselves since, the case
 * stays as it is, and so does what the plan shows: that is stored, as in every plan with an earlier version.
 */
async function bring(mesh: Mesh, versionId: string, gone: () => boolean): Promise<void> {
  try {
    if (!isReserved(mesh)) return await makeCurrent(mesh, versionId, gone);
  } catch (error) {
    if (!(error instanceof Reserved) || gone()) throw error;
    // The owner has changed the surface as well, and the plan has followed that.
    if (findMesh(mesh.id)?.current_version.id !== mesh.current_version.id) throw new Again();
  }
  const own = isOwn(mesh.id);
  replaced.delete(mesh.id);
  followEverywhere((state) => (state.corrected[mesh.id] === versionId ? { ...state, corrected: Object.fromEntries(Object.entries(state.corrected).filter(([id]) => id !== mesh.id)) } : state));
  // A newer correction waits to be stored. That one is the question, and nothing was undone.
  if (own && mesh.id in usePlan.getState().document.corrected) throw new Again();
  toast.warn(`The case keeps ${own ? 'your correction' : 'the earlier surface'} of “${mesh.name}”`, {
    description: `${OWNER_ONLY} ${own ? 'You had undone the correction after it was stored. The plan shows the surface as it was before.' : 'The plan goes on showing your correction.'}`, durationMs: 15_000,
  });
  throw new Again();
}

/** The version that a structure has with the plan as it is stored, when the case has got another one from here since */
function versionBefore(meshId: string): string | null {
  const [mesh, entry] = [findMesh(meshId), replaced.get(meshId)];
  const current = mesh?.current_version.id;
  if (!entry || !current || (current !== entry.before && !entry.own.has(current))) return null;
  const target = kept[meshId] ?? entry.before;
  return target === current ? null : target;
}
/** The structures whose corrections the case has although the stored plan does not, by name. `sure` is false when a request about one got no answer. */
export function strayCorrections(): { names: string[]; sure: boolean } {
  const stray = [...new Set([...unsure, ...replaced.keys()])].filter((id) => unsure.has(id) || (versionBefore(id) && findMesh(id)!.current_version.id !== replaced.get(id)!.before));
  return { names: stray.flatMap((id) => findMesh(id)?.name ?? []).map((name) => `“${name}”`), sure: !stray.some((id) => unsure.has(id)) };
}
/**
 * The user gives up what is not stored of the plan. Corrections that are in the case already go with
 * it: structures get the reconstruction back that they have with the plan as it is stored.
 */
export async function takeBack(): Promise<void> {
  const left: string[] = [];
  for (const meshId of new Set([...unsure, ...replaced.keys()])) {
    try {
      if (unsure.has(meshId)) await look(meshId);
      const target = versionBefore(meshId);
      if (target) await makeCurrent(findMesh(meshId)!, target, () => false);
    } catch (error) {
      // Somebody else has changed the structure or deleted it: then nothing of it is left to take back.
      if (error instanceof Reserved || !(error instanceof Again || error instanceof Missing)) left.push(`“${findMesh(meshId)?.name}”`);
    }
  }
  if (left.length) toast.warn(`The case keeps your correction of ${left.join(', ')}`, { description: 'It was stored before the changes were discarded and could not be taken back now. The earlier surface is still in the list of versions.', durationMs: 15_000 });
}

// ----------------------------------------------------- following the case

/**
 * Corrections made here, in any state that undo and redo lead to, of structures that somebody else
 * has changed since. None of them replaces what the case has now before the user has said so.
 */
const disputed = new Map<string, Set<string>>();
onFinalIds((map) => disputed.forEach((own, id) => disputed.set(id, new Set([...own].map((version) => map.get(version) ?? version)))));
const isDisputed = (meshId: string, versionId: string | undefined): boolean => [...lineOf(versionId)].some((id) => disputed.get(meshId)?.has(id));
/** Whether a correction cannot become the reconstruction just like that: somebody else has changed the structure since, or only the owner may change it now. For a shape that is stored already, see `bring`. */
function isOpen(meshId: string, versionId: string | undefined): boolean {
  const mesh = findMesh(meshId);
  return !!mesh && !!versionId && mesh.current_version.id !== versionId && (isDisputed(meshId, versionId) || (isReserved(mesh) && localVersions.has(versionId)));
}
/** A structure whose reconstruction the user has to decide about before this state of the plan can be stored. */
export const disputedIn = ({ corrected }: PlanDocument): string | null => Object.keys(corrected).find((id) => isOpen(id, corrected[id])) ?? null;

/**
 * One state of the plan after structures changed in the case. `yields` says for a structure that
 * changed whether the state gives up a correction of its own; without one it always follows.
 * A structure in `held` keeps the surface that the plan shows, which then is not that of the case any more.
 */
function followed(document: PlanDocument, meshes: Mesh[], before: Mesh[], yields: ReadonlyMap<string, (own: string) => boolean>, held: ReadonlyMap<string, string> = new Map()): PlanDocument {
  const { corrected } = document;
  const follows = (id: string) => yields.has(id) && (!(id in corrected) || yields.get(id)!(corrected[id]));
  // What counts as the reconstruction in this state: its own correction, or what the case had. A correction that was undone does not count, also while the case still has it.
  const counts = new Map(before.map((mesh) => [mesh.id, corrected[mesh.id] ?? caseVersion(mesh, document)]));
  const counted = (mesh: Mesh): Mesh => (counts.has(mesh.id) ? { ...mesh, current_version: { ...mesh.current_version, id: counts.get(mesh.id)! } } : mesh);
  const data = adoptMeshes(document.data, meshes.map((mesh) => (follows(mesh.id) && !held.has(mesh.id) ? mesh : counted(mesh))), before.map(counted));
  const stays = Object.entries(corrected).filter(([id]) => !follows(id) && meshes.some((mesh) => mesh.id === id));
  if (stays.length === Object.keys(corrected).length) return data === document.data ? document : { data, corrected };
  return { data, corrected: Object.fromEntries(stays) };
}
/** Follows in the open plan and in every state that undo and redo lead to: undo takes back what was done here, not what changed in the case. */
function followEverywhere(follow: (document: PlanDocument) => PlanDocument): void {
  usePlan.setState((state) => {
    const entry = (e: HistoryEntry): HistoryEntry => {
      const before = follow(e.before);
      return before === e.before ? e : { ...e, before };
    };
    const document = follow(state.document);
    return { document, past: state.past.map(entry), future: state.future.map(entry), status: document === state.document || state.status === 'conflict' ? state.status : 'dirty' };
  });
}

/** The surfaces of the case changed: the open plan follows. */
export function followCase(listed: Mesh[], before: Mesh[]): void {
  // What saving the plan changed in the case is what the plan asked for. It is not a change to follow.
  if (storing) return;
  const known = new Map(before.map((mesh) => [mesh.id, mesh]));
  const meshes = listed.map((mesh) => (known.has(mesh.id) ? newer(known.get(mesh.id)!, mesh) : mesh));
  if (meshes.some((mesh, i) => mesh !== listed[i])) putMeshes(() => meshes);

  const { document, past, future } = usePlan.getState();
  const theirs: { was: Mesh; mesh: Mesh }[] = [];
  for (const mesh of meshes) {
    const was = known.get(mesh.id);
    const { id, sha256 } = mesh.current_version;
    if (!was || was.current_version.id === id) continue;
    const own = sent.get(mesh.id);
    sent.delete(mesh.id);
    if (!own?.has(id) && !own?.has(sha256)) theirs.push({ was, mesh });
    else {
      // A request of this window that got no answer reached the case all the same. When it was undone since, the case is told with the next save.
      noteCurrent(was, id);
      if (!(mesh.id in document.corrected)) usePlan.setState((s) => (s.status === 'saved' ? { status: 'dirty' } : s));
    }
  }
  const there = new Set(meshes.map((mesh) => mesh.id));
  const lost = before.filter((mesh) => !there.has(mesh.id));
  if (!theirs.length && !lost.length && !meshes.some((mesh) => mesh.plan_id === null && !known.has(mesh.id))) return;

  // Nothing changes what a step shows of a structure that it has locked, and all steps with that surface stay alike.
  const held = new Map<string, string>();
  // But not a surface that lies where its series lay before once the case has one where it lies now: how far that is from everything else says nothing any more.
  const released = new Set<string>();
  const behind = new Map<string, Mesh>();
  for (const { was, mesh } of theirs) {
    const shown = document.corrected[was.id] ?? caseVersion(was, document);
    const why = whyNotEverywhere(was, shown);
    const stays = (version: string): boolean => mesh.left_behind || !isLeftBehind(mesh, version);
    if (why && stays(shown)) {
      held.set(was.id, why);
      continue;
    }
    if (why) released.add(was.id);
    // One that was kept at an earlier change does not stay behind either.
    for (const { objects } of document.data.stages) for (const { mesh_id, version_id, locked } of objects) {
      if (mesh_id === was.id && locked && version_id !== shown && was.reconstruction_ids.includes(version_id) && !stays(version_id)) behind.set(version_id, was);
    }
  }
  const yields = new Map(theirs.map(({ was }) => [was.id, (own: string) => own === was.current_version.id]));
  followEverywhere((state) => followed(state, meshes, before, yields, held));
  for (const [id, was] of behind) {
    released.add(was.id);
    followEverywhere((state) => {
      const data = adoptMeshes(state.data, meshes, [{ ...was, current_version: { ...was.current_version, id } }]);
      return data === state.data ? state : { ...state, data };
    });
  }
  for (const { was, mesh } of theirs) {
    replaced.delete(mesh.id);
    const own = [document, ...[...past, ...future].map((entry) => entry.before)].map((state) => state.corrected[mesh.id]);
    disputed.set(mesh.id, new Set(own.filter((version): version is string => !!version && version !== was.current_version.id && version !== mesh.current_version.id)));
  }
  for (const { id, original_version: first } of lost) {
    for (const memory of [replaced, unsure, withheld, sent, disputed]) memory.delete(id);
    firstOf.set(id, first.id);
  }
  for (const { was, mesh } of theirs) {
    // An own correction that is not stored yet stays. Which of the two counts is asked with the next save.
    if (mesh.id in usePlan.getState().document.corrected) continue;
    const why = held.get(mesh.id);
    if (!why && (mesh.id in document.corrected || released.has(mesh.id))) sayReplaced(was, mesh, mesh.id in document.corrected, released.has(mesh.id));
    if (why) toast.warn(`“${mesh.name}” ${whatHappened(was, mesh).text}`, { description: `This plan goes on showing the earlier surface. ${why.replace('to change it.', 'and choose “Use the current surface” to take the new one.')}`, durationMs: 15_000 });
  }
}

/** What became of a surface in the case, and by whom if that is known: "was built again by Dr. Lund" */
function whatHappened(was: Mesh, mesh: Mesh): { text: string; person: Mesh['current_version']['created_by'] } {
  const { id, created_by: maker, number } = mesh.current_version;
  // An earlier surface can have been chosen again by anybody.
  const person = was.reconstruction_ids.includes(id) || number <= was.current_version.number ? null : maker;
  const by = person ? ` by ${person.full_name}` : '';
  // The same mask gives the same surface, so a job can lead back to an earlier one.
  return { text: isJustBuilt(id) ? `was built again${by}` : `was changed${by || ' elsewhere'}`, person };
}

/** A correction of the open plan that was stored no longer counts, because the structure was changed after it, or a step shows another surface although it has the structure locked. */
function sayReplaced(was: Mesh, mesh: Mesh, corrected: boolean, locked: boolean): void {
  const { text, person } = whatHappened(was, mesh);
  // Somebody who builds the surface again from its mask knows what they have done, but not that the lock did not hold.
  if (!locked && person && person.id === useAuth.getState().auth?.user?.id) return;
  toast.warn(`“${mesh.name}” ${text}`, { description: `The plan shows that surface now.${corrected ? ' Your correction is still in the list of versions of the structure.' : ''}`, durationMs: 15_000 });
}

/**
 * The user has decided about a structure that was corrected here and changed by somebody else: `mine` replaces theirs
 * with the next save. 'here' leaves the surface of the case as it is: the plan shows the correction as something that it has changed itself.
 */
export function decideCorrection(meshId: string, mine: boolean | 'here'): void {
  const { meshes } = useCase.getState();
  if (!mine) followEverywhere((state) => followed(state, meshes, meshes, new Map([[meshId, (own) => isOpen(meshId, own)]])));
  if (mine === 'here') {
    followEverywhere((state) => (isOpen(meshId, state.corrected[meshId]) ? { ...state, corrected: Object.fromEntries(Object.entries(state.corrected).filter(([id]) => id !== meshId)) } : state));
    for (const [id, info] of localVersions) if (info.mesh_id === meshId) localVersions.set(id, { ...info, kind: 'simulated' });
  }
  disputed.delete(meshId);
}

// -------------------------------------------------- structures that are gone

/** Shapes made here of structures that the case no longer has cannot be stored. What refers to them gets the last stored shape, or the first one when that is not known. */
export function dropShapes(): void {
  const map = new Map<string, string>();
  for (const [id, info] of localVersions) {
    if (info.mesh_id.startsWith('local-') || findMesh(info.mesh_id)) continue;
    const instead = storedParent(info.parent) ?? firstOf.get(info.mesh_id);
    if (instead) map.set(id, instead);
  }
  applyIds(map, false);
}
/** Somebody else has deleted a structure: the plan goes on without it, as after every change of the case. */
export function dropStructure(meshId: string): void {
  const mesh = findMesh(meshId);
  if (!mesh) return;
  useCase.setState((s) => ({ meshes: s.meshes.filter((other) => other.id !== mesh.id) }));
  toast.warn(`“${mesh.name}” was deleted from the case`, { description: 'The plan goes on without it.', durationMs: 12_000 });
}
