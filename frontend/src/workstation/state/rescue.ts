/**
 * Work that the plan it was made in cannot hold any more: somebody else changed or deleted that
 * plan, or the server has lost shapes of it. The open plan gets objects and shapes of its own in
 * their place. What neither the server nor this window still has is not made up: the steps that
 * show it are left out, and the user is told which.
 */
import { api, ApiError } from '@/lib/api/client';
import type { Measurement, Mesh, MeshVersion, PlanData, PlanStage } from '@/lib/api/types';
import { IDENTITY } from '@/lib/vec';
import { session } from '../session';
import { findMesh } from './case';
import { dropStructure, putMeshes } from './corrections';
import { finalId } from './ids';
import { madeFromInPlan } from './places';
import { applyIds, lineage, localVersions, uploaded, usePlan, type VersionInfo } from './plan';
import { newId, referencedIds } from './plan-data';
import { heldBy, noteVersions } from './tissue';

/** Adds the versions that a state of the plan uses of each structure. */
function addVersions(byMesh: Map<string, Set<string>>, data: PlanData): void {
  const add = (meshId: string, ...versions: (string | null | undefined)[]) => {
    if (!byMesh.has(meshId)) byMesh.set(meshId, new Set());
    for (const id of versions) if (id) byMesh.get(meshId)!.add(id);
  };
  for (const stage of data.stages) {
    for (const mark of stage.adjusted ?? []) add(mark.mesh_id, mark.before_version_id);
    for (const { hand, changes } of stage.operations) {
      for (const state of hand ?? []) add(state.mesh_id, state.version_id, state.before_version_id);
      for (const change of changes) add(change.mesh_id, change.before_version_id, change.after_version_id);
    }
    for (const object of stage.objects) add(object.mesh_id, object.flap?.rest_version_id, object.version_id);
  }
}
/** The plan in all states that undo and redo lead to, the one on the screen first */
function states(): PlanData[] {
  const { document, past, future } = usePlan.getState();
  return [document, ...[...past, ...future].map((entry) => entry.before)].map(({ data }) => data);
}
/** Every structure and surface the plan refers to, in all states that undo and redo lead to. */
function referenced(): { versions: Set<string>; byMesh: Map<string, Set<string>> } {
  const versions = new Set<string>();
  const byMesh = new Map<string, Set<string>>();
  for (const data of states()) {
    referencedIds(data).versions.forEach((id) => versions.add(id));
    addVersions(byMesh, data);
  }
  return { versions, byMesh };
}

/** For a request about something that can have been deleted: null when it was. */
export const absent = (error: unknown): null => {
  if (error instanceof ApiError && error.status === 404) return null;
  throw error;
};
/** The versions of a structure on the server, oldest first. Null when it no longer has the structure. */
const storedVersions = (meshId: string): Promise<MeshVersion[] | null> =>
  api.meshes.versions(meshId).then((versions) => {
    noteVersions(versions);
    return [...versions].sort((a, b) => a.number - b.number);
  }, absent);
/** What this window knows of the versions of a structure, oldest first: those it has stored itself, and the operations of the plan */
function rememberedVersions(mesh: Mesh, used: Iterable<string>): MeshVersion[] {
  const operations = states().flatMap((data) => data.stages).flatMap((stage) => stage.operations);
  const about = (id: string): { label?: string; parent?: string | null } => {
    const operation = operations.find(({ changes }) => changes.some((change) => change.after_version_id === id));
    return uploaded.get(id) ?? { label: operation?.label, parent: operation?.changes.find((change) => change.after_version_id === id)!.before_version_id };
  };
  const made = [...uploaded].filter(([, info]) => info.mesh_id === mesh.id).map(([id]) => id);
  // An update can have cut a later version from another surface than the first one, so that one does not speak for it.
  const { cut_from: _, ...quality } = mesh.original_version.quality ?? {};
  return [...new Set([mesh.original_version.id, ...made, ...used])].filter((id) => !id.startsWith('local-')).map((id, i) => {
    const { label = mesh.original_version.label, parent = null } = about(id);
    return { ...mesh.original_version, id, number: i + 1, label, parent_version_id: parent, ...(i > 0 && { quality }) };
  });
}

/**
 * A structure whose shapes the plan gets anew. `copy`: its id when it is another object from here
 * on. `there`: the versions that a structure which stays the same still has on the server.
 */
interface Renewed { mesh: Mesh; copy: string | null; versions: MeshVersion[]; there: ReadonlySet<string> }

/**
 * The version of a structure that a version of a piece was cut from, as far as this window, the server or the plan tells it.
 * One that was only changed lies where the one before it does. `versions`: all that are known of the piece
 */
function cutFrom(piece: Mesh, versionId: string, versions: readonly MeshVersion[]): string | undefined {
  const passed = new Set<string>();
  for (let id: string | null | undefined = versionId; id && !passed.has(id); ) {
    passed.add(id);
    const version = versions.find((one) => one.id === id);
    const from = uploaded.get(id)?.from ?? (version?.quality?.cut_from as { version_id?: string } | undefined)?.version_id ?? madeFromInPlan(piece, id, states().flatMap((data) => data.stages));
    if (from) return finalId(from);
    id = version?.parent_version_id;
  }
  return undefined;
}
/** The plan refers to the new shapes from here on, in every state that undo and redo lead to. */
function referTo(renewed: Map<string, Renewed>, shapes: Map<string, string>): void {
  // An object comes after the one it was made from, and stored surfaces before those made since: they are stored in this order.
  const ordered: Renewed[] = [];
  const place = (item: Renewed): void => {
    if (ordered.includes(item)) return;
    const origin = renewed.get(item.mesh.parent_mesh_id ?? '');
    if (origin) place(origin);
    ordered.push(item);
  };
  renewed.forEach(place);

  const map = new Map(shapes);
  const records: Mesh[] = [];
  const surfaces: [string, VersionInfo][] = [];
  for (const { mesh, copy, versions, there } of ordered) {
    const own = versions.filter((version) => shapes.has(version.id)).map((version): MeshVersion => {
      const parent = version.parent_version_id ?? '';
      return { ...version, id: shapes.get(version.id)!, mesh_id: copy ?? mesh.id, plan_id: null, parent_version_id: shapes.get(parent) ?? (there.has(parent) ? parent : null) };
    });
    // The new shapes are those of before, and so is what they are made of, and from what.
    const were = new Map(versions.map((version) => [shapes.get(version.id), version.id]));
    for (const version of own) {
      const id = were.get(version.id)!;
      const from = cutFrom(mesh, id, versions);
      surfaces.push([version.id, { mesh_id: version.mesh_id, kind: 'simulated', label: version.label, parent: version.parent_version_id, tissue: heldBy({ mesh_id: mesh.id, version_id: id, transform: IDENTITY }), from: from && (shapes.get(from) ?? from) }]);
    }
    if (!copy) continue;
    const copyOf = (version: MeshVersion): MeshVersion => own.find((v) => v.id === shapes.get(version.id)) ?? own[0] ?? { ...version, mesh_id: copy };
    map.set(mesh.id, copy);
    records.push({
      ...mesh, id: copy, plan_id: 'local', parent_mesh_id: renewed.get(mesh.parent_mesh_id ?? '')?.copy ?? mesh.parent_mesh_id,
      original_version: copyOf(mesh.original_version), current_version: copyOf(mesh.current_version), version_count: Math.max(1, own.length),
    });
  }
  if (map.size) {
    const earlier = [...localVersions];
    localVersions.clear();
    for (const [id, info] of [...surfaces, ...earlier]) localVersions.set(id, info);
    // Objects made since the last save may come from one that is a copy now.
    putMeshes((meshes) => [...meshes.map((mesh) => (mesh.id.startsWith('local-') && map.has(mesh.parent_mesh_id ?? '') ? { ...mesh, parent_mesh_id: map.get(mesh.parent_mesh_id!)! } : mesh)), ...records]);
    applyIds(map, false);
  }
  // A surface made since the last save descends from a stored one. When that is gone it descends from the one before it, and in a copy it starts its own line.
  for (const [id, info] of localVersions) {
    if (!info.parent || localVersions.has(info.parent)) continue;
    const there = info.mesh_id.startsWith('local-') ? new Set<string>() : renewed.get(info.mesh_id)?.there;
    const parent = lineage(info.parent).find((one) => !there || there.has(one)) ?? null;
    localVersions.set(id, { ...info, parent });
  }
}

/**
 * Gives the open plan shapes of its own. The objects that the plan `from` made belong to it, and the
 * server lists them only with that one: another plan needs copies, or they would be missing as soon
 * as it is opened again. With `check` the server may also have lost shapes; `lacking` are those it
 * has already named. Returns the names of the steps and of the measurements that had to be left out.
 */
export async function ownShapes(from: string | null, check: boolean, lacking: readonly string[] = []): Promise<LeftOut> {
  const renewed = new Map<string, Renewed>();
  const shapes = new Map<string, string>();
  const lost = new Set<string>();
  const listed = new Map<string, MeshVersion[] | null>();

  // Reading takes a moment, and the plan can change meanwhile: go on until nothing is missing. Until then the plan stays as it is.
  for (let complete = false; !complete; ) {
    complete = true;
    const { versions, byMesh } = referenced();
    for (const [meshId, used] of byMesh) {
      const mesh = findMesh(meshId);
      if (!mesh || mesh.id.startsWith('local-')) continue;
      const theirs = mesh.plan_id !== null && mesh.plan_id === from;
      if (!theirs && !check) continue;
      if (!listed.has(mesh.id)) listed.set(mesh.id, await storedVersions(mesh.id));
      const there = listed.get(mesh.id)!;
      const copied = mesh.plan_id !== null && (theirs || !there);
      if (!copied && !there) {
        dropStructure(mesh.id);
        continue;
      }
      const stays = new Set(copied ? [] : there!.map((version) => version.id));
      const item: Renewed = renewed.get(mesh.id) ?? { mesh, copy: copied ? `local-${newId()}` : null, versions: [], there: stays };
      item.versions = copied && there ? there : rememberedVersions(mesh, used).filter((version) => !stays.has(version.id));
      renewed.set(mesh.id, item);
      for (const { id } of item.versions) {
        if (!versions.has(id) || shapes.has(id) || lost.has(id)) continue;
        complete = false;
        const shape = await session().meshes.load({ id, triangle_count: 0 }, 0).catch(absent);
        if (!shape) {
          lost.add(id);
          continue;
        }
        const copy = `local-${newId()}`;
        await session().meshes.put(copy, shape);
        shapes.set(id, copy);
      }
    }
  }
  const { versions: used } = referenced();
  for (const id of lacking) if (used.has(id) && !shapes.has(id)) lost.add(id);
  if (!lost.size) {
    referTo(renewed, shapes);
    return { left: [], measurements: [] };
  }
  const { data, ...leftOut } = withoutLost(usePlan.getState().document.data, lost);
  if (!data.stages.length) throw new Error('None of its steps can be kept: the server has deleted their shapes, and this window no longer has them.');
  // Undo and redo would lead back to what is lost.
  usePlan.setState((state) => ({ document: { ...state.document, data }, past: [], future: [] }));
  const { byMesh } = referenced();
  referTo(new Map([...renewed].filter(([id]) => byMesh.has(id))), shapes);
  return leftOut;
}

/** The names of the steps that had to go, and of measurements in those that stay */
export interface LeftOut { left: string[]; measurements: string[] }
/** What a measurement without a name is called */
const NAMES: Record<Measurement['type'], string> = { distance: 'Distance', angle: 'Angle', path: 'Path', surface_area: 'Surface area', volume: 'Volume', clearance: 'Clearance', image_area: 'Area', derived: 'Result' };
/**
 * A plan without shapes that are lost. A step stays when the shapes of everything it shows are
 * there, and those its operations started from; of the shapes in between, the last one that is
 * there takes their place. What was measured on a lost surface goes, also between points on it:
 * nothing would tell any more that the step shows another one. Pure.
 */
export function withoutLost(data: PlanData, lost: ReadonlySet<string>): { data: PlanData } & LeftOut {
  const there = (id: string | null | undefined): boolean => !id || !lost.has(id);
  const stands = (stage: PlanStage): boolean => {
    const changes = stage.operations.flatMap((operation) => operation.changes);
    return stage.objects.every((o) => there(o.version_id) && there(o.flap?.rest_version_id) && there(changes.find((change) => change.mesh_id === o.mesh_id)?.before_version_id))
      && stage.operations.every(({ hand }) => (hand ?? []).every((state) => there(state.version_id)));
  };
  const isOfLost = (m: Measurement): boolean => !m.mesh_version_ids.every(there);
  /** What was set by hand stays. Only nothing tells any more what had been there before. */
  const told = <Mark extends { before_version_id?: string }>(mark: Mark): Mark => (there(mark.before_version_id) ? mark : { ...mark, before_version_id: undefined });
  const standing = data.stages.filter(stands);
  const stages = standing.map((stage): PlanStage => {
    const shown = new Set(stage.objects.map((o) => o.mesh_id));
    const last = new Map<string, string | null>();
    const operations = stage.operations.map((operation) => ({
      ...operation,
      ...(operation.hand && { hand: operation.hand.map(told) }),
      changes: operation.changes
        // Of a structure that the step does not show, nothing depends on the shapes.
        .filter((change) => shown.has(change.mesh_id) || (there(change.before_version_id) && there(change.after_version_id)))
        .map((change) => {
          const before = there(change.before_version_id) ? change.before_version_id : last.get(change.mesh_id)!;
          const after = there(change.after_version_id) ? change.after_version_id : before;
          last.set(change.mesh_id, after);
          return { ...change, before_version_id: before, after_version_id: after };
        })
        .filter((change) => change.before_version_id !== change.after_version_id),
    }));
    return { ...stage, operations, ...(stage.adjusted && { adjusted: stage.adjusted.map(told) }), measurements: stage.measurements.filter((m) => !isOfLost(m)) };
  });
  const active = stages.some((stage) => stage.id === data.active_stage_id) ? data.active_stage_id : (stages.at(-1)?.id ?? null);
  return {
    data: { ...data, stages, active_stage_id: active },
    left: data.stages.filter((stage) => !stands(stage)).map((stage) => stage.name),
    measurements: standing.flatMap((stage) => stage.measurements.filter(isOfLost)).map((m) => m.label || NAMES[m.type]),
  };
}
