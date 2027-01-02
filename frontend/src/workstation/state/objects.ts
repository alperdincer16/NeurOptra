/** Changes to single objects that several panels and shortcuts share. */
import { Unknown } from '@/components/case/remove-plan';
import { confirm, toast } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Mesh, StageObject, Trajectory } from '@/lib/api/types';
import { session } from '../session';
import { shownScene } from '../views/panes';
import { caseId, findMesh, isReserved, OWNER_ONLY, putMesh, untilAnswered, updateMesh, useCase, whileOpen, whyNotDelete } from './case';
import { noAnswer, sayUnsaved } from './corrections';
import { sayLocked } from './edit';
import { finalId } from './ids';
import { changeObject, changeStage, currentStage, planData, stageObjectOf } from './plan';
import { isOutdated, newId, now, startingVersion, updateObject } from './plan-data';
import { baseVersion, commit, contextFor, busy, pending, replaceReconstruction, storing } from './operations';
import { isLeftBehind } from './places';
import { whyNotEverywhere } from './protected';
import { absent } from './rescue';
import { CHANGED, objectIn, stepHere } from './target';
import { setView, view } from './view';

export const setVisible = (meshIds: string[], visible: boolean): void =>
  changeStage(visible ? 'Show' : 'Hide', (stage) => meshIds.reduce((s, id) => updateObject(s, id, { visible }), stage));
export const setObject = (meshId: string, change: Partial<StageObject>, label: string): void => changeObject(label, meshId, change, { merge: `${label}:${meshId}` });
/** Locks a structure in the step that is shown, or unlocks it. What was done before that and is not in the plan yet is stored first. */
export async function setLocked(meshId: string, locked: boolean): Promise<void> {
  const here = stepHere();
  try {
    const before = [...storing];
    if (locked && pending.current) await pending.current.finish();
    if (locked && before.length) await Promise.all(before);
    const step = here();
    const object = objectIn(step, meshId);
    // It can have been taken out of the step by then. And pressed a second time while it waited, it changes nothing any more.
    if (object && object.locked !== locked) changeStage(locked ? 'Lock' : 'Unlock', (stage) => updateObject(stage, finalId(meshId), { locked }), { stageId: step.id });
  } catch (error) {
    toast.error('The structure was not locked', error);
  }
}

export function selectMesh(meshId: string | null): void {
  if (view().selectedMesh !== meshId) setView({ selectedMesh: meshId });
}
export function toggleIsolate(meshId: string): void {
  const { isolated } = view();
  const next = isolated?.includes(meshId) ? null : [meshId];
  if (next && !stageObjectOf(meshId)?.visible) setVisible([meshId], true);
  setView({ isolated: next });
  // The others showed where it is. Alone and outside the picture, it would leave an empty view.
  const scene = shownScene();
  if (next && scene && !scene.shows(meshId)) scene.frame(meshId);
}
export const focusOn = (meshId: string): void => shownScene()?.frame(meshId);

export async function renameMesh(mesh: Mesh, name: string): Promise<void> {
  const text = name.trim();
  if (!text || text === mesh.name) return;
  if (isReserved(mesh)) return void toast.info('The name was not saved', { description: OWNER_ONLY });
  putMesh({ ...mesh, name: text });
  // Objects made here and not stored yet are created on the server with the new name.
  if (mesh.id.startsWith('local-')) return;
  try {
    updateMesh(await api.meshes.update(mesh.id, { name: text }));
  } catch (error) {
    updateMesh(mesh);
    await sayUnsaved(mesh, error, 'The name', (now) => now.name === text);
  }
}
export async function regroupMesh(mesh: Mesh, group: string): Promise<void> {
  if (isReserved(mesh)) return void toast.info('The group was not saved', { description: OWNER_ONLY });
  putMesh({ ...mesh, group });
  if (mesh.id.startsWith('local-')) return;
  try {
    updateMesh(await api.meshes.update(mesh.id, { group }));
  } catch (error) {
    updateMesh(mesh);
    await sayUnsaved(mesh, error, 'The group', (now) => now.group === group);
  }
}
/** Keeps a surface for the owner of the case, or lets everybody change it who may edit the case. It is shown as soon as the server has stored it. */
export async function reserveMesh(mesh: Mesh, owner_only: boolean): Promise<void> {
  try {
    updateMesh(await api.meshes.update(mesh.id, { owner_only }));
  } catch (error) {
    await sayUnsaved(mesh, error, 'The change', (now) => !!now.owner_only === owner_only);
  }
}

export async function duplicateObject(meshId: string): Promise<void> {
  const mesh = findMesh(meshId);
  const object = stageObjectOf(meshId);
  if (!mesh || !object) return;
  const here = stepHere();
  await busy('Copying', async () => {
    const stage = here();
    const read = stage.objects.filter((o) => o.mesh_id === finalId(meshId));
    const copy = await contextFor(read).mesh(finalId(meshId));
    await commit('duplicate', {
      label: `Duplicate ${mesh.name}`,
      params: { mesh_id: meshId },
      created: [{ name: `${mesh.name} (copy)`, structure: mesh.structure, group: mesh.group, color: object.color, opacity: object.opacity, parentMeshId: mesh.id, label: 'Copy', mesh: { positions: copy.positions.slice(), indices: copy.indices.slice() } }],
    }, stage.id, read);
  });
}

/** Takes an object out of this step. Anatomy from the images stays in the case. */
export async function removeObject(meshId: string): Promise<void> {
  const mesh = findMesh(meshId);
  const object = stageObjectOf(meshId);
  if (!mesh || !object) return;
  if (object.locked) return sayLocked(object);
  await commit('remove', { label: `Remove ${mesh.name}`, params: { mesh_id: meshId }, removed: [meshId] });
  if (view().selectedMesh === meshId) setView({ selectedMesh: null });
}
/** After a lost answer, or when it is not found, the surface is asked for again: the case may not have it any more. */
async function removeMesh(id: string): Promise<void> {
  try {
    await api.meshes.remove(id);
  } catch (error) {
    const isNotFound = error instanceof ApiError && error.status === 404;
    if (!noAnswer(error) && !isNotFound) throw error;
    if (isNotFound) await api.cases.get(caseId(), true).catch(() => { throw error; }); // or is it the whole case?
    const now = await api.meshes.get(id).catch(absent).catch(() => {
      throw new Unknown('the surface was deleted');
    });
    if (now) throw error;
  }
}
/** Deletes a surface with all its versions from the case. */
export async function deleteFromCase(mesh: Mesh): Promise<void> {
  const why = whyNotEverywhere(mesh) ?? whyNotDelete(mesh);
  if (why) return void toast.info(`“${mesh.name}” cannot be deleted`, { description: why });
  const ok = await confirm({
    title: `Delete “${mesh.name}” from the case?`,
    body: `The surface is deleted for everyone, with all its versions. Plans that show it lose it the next time they are opened. Its files are removed after a day at the earliest, once no plan and no earlier version of a plan refers to them.${mesh.segmentation_id ? ' The segmentation it was made from is kept.' : ''}`,
    confirmLabel: 'Delete surface',
    danger: true,
  });
  if (!ok) return;
  const isOpen = whileOpen();
  const leaveList = () => {
    useCase.setState((s) => ({ meshes: s.meshes.filter((m) => m.id !== mesh.id) }));
    if (view().selectedMesh === mesh.id) setView({ selectedMesh: null });
  };
  try {
    await removeMesh(mesh.id);
    leaveList();
  } catch (error) {
    if (!(error instanceof Unknown)) return void toast.error('The surface was not deleted', error);
    toast.warn('The server did not answer', { description: error.message });
    // The list tells it as soon as there is a connection again.
    void untilAnswered(isOpen, () => api.meshes.get(mesh.id).catch(absent)).then((now) => now === null && isOpen() && leaveList(), () => undefined);
  }
}

/**
 * The surface that the case has now of a structure of which the plan started from an older one, and
 * that older one. Null when the first step shows the current surface already, or something else than
 * a reconstruction. Also when the case has gone back to a surface from before its series was moved,
 * while the one of the plan lies right.
 */
export function currentSurfaceFor(meshId: string): { from: string; to: string } | null {
  const [from, to, mesh] = [startingVersion(planData(), meshId), baseVersion(meshId), findMesh(meshId)];
  if (!from || !to || finalId(from) === finalId(to)) return null;
  return mesh && isLeftBehind(mesh, to) && !isLeftBehind(mesh, from) ? null : { from, to };
}
/**
 * Puts that surface into the plan, in every step that shows the older one. What operations made of
 * the older one stays until the steps are updated; until then they are out of date.
 */
export async function takeCurrentSurface(meshId: string): Promise<void> {
  /** A step that shows the older one and has it locked keeps it, and so do all the others. */
  const locked = ({ from }: { from: string }): boolean => {
    const mesh = findMesh(meshId);
    const why = mesh ? whyNotEverywhere(mesh, from) : null;
    if (why) toast.info(`“${mesh!.name}” stays as it is`, { description: why });
    return why !== null;
  };
  await busy('Loading the current surface', async () => {
    const wanted = currentSurfaceFor(meshId);
    if (!wanted || locked(wanted)) return;
    await session().meshes.load({ id: wanted.to, triangle_count: 0 }, 0);
    const found = currentSurfaceFor(meshId);
    if (!found || finalId(found.to) !== finalId(wanted.to)) throw new Error(CHANGED);
    if (locked(found)) return;
    const name = findMesh(meshId)?.name;
    const outdated = () => planData().stages.filter((stage) => isOutdated(planData(), stage)).length;
    const before = outdated();
    replaceReconstruction(meshId, found.to, `Use the current surface of ${name}`, found.from);
    if (outdated() > before) toast.info('Steps are out of date', { description: `They were made from the earlier surface of ${name}. Update them in the timeline.` });
  });
}

// ------------------------------------------------------------ trajectories

/**
 * "Trajectory 3": the number after the highest one that a path of the plan has, or that a margin was kept for. Counting
 * them would give a second path the name of another as soon as one was deleted, and a margin knows its path by the name.
 */
export function nextPathName(what: string): string {
  const { stages } = planData();
  const used = stages.flatMap(({ trajectories, measurements }) => [...trajectories.map((t) => t.name), ...measurements.flatMap((m) => (m.trajectory_id ? [m.label] : []))]);
  const numbers = used.flatMap((text) => [...text.matchAll(new RegExp(`\\b${what} (\\d+)\\b`, 'g'))].map((found) => Number(found[1])));
  return `${what} ${Math.max(0, ...numbers) + 1}`;
}
export const TRAJECTORY_COLORS = ['#f2c14e', '#56c4db', '#e58fc1', '#9ccc65', '#f08a5d', '#b388eb'];
export function addTrajectory(trajectory: Partial<Trajectory> & Pick<Trajectory, 'points'>): Trajectory {
  const count = currentStage().trajectories.length;
  const next: Trajectory = {
    id: newId(), name: nextPathName('Trajectory'), purpose: 'surgical', color: TRAJECTORY_COLORS[count % TRAJECTORY_COLORS.length], visible: true, preferred: false,
    corridor: { shape: 'none', entry_radius_mm: 8, target_radius_mm: 5 }, implant: null, notes: '', created_at: now(), ...trajectory,
  };
  changeStage(`Add ${next.name}`, (stage) => ({ ...stage, trajectories: [...stage.trajectories, next] }));
  setView({ selectedTrajectory: next.id });
  return next;
}
/** Changes with the same label, or with the same key in `merge`, are one step of the history. */
export const updateTrajectory = (id: string, change: Partial<Trajectory>, label = 'Change trajectory', merge: boolean | string = true): void =>
  changeStage(label, (stage) => ({ ...stage, trajectories: stage.trajectories.map((t) => (t.id === id ? { ...t, ...change } : t)) }), merge ? { merge: `${merge === true ? label : merge}:${id}` } : {});
/** Marks a path as the preferred one of the step, or takes the mark away. No other path of the step has it then. */
export const preferTrajectory = (id: string): void =>
  changeStage('Preferred approach', (stage) => ({ ...stage, trajectories: stage.trajectories.map((t) => ({ ...t, preferred: t.id === id && !t.preferred })) }));
/** The margins that were kept from the path go with it: without the path they say nothing. */
export function removeTrajectory(id: string): void {
  const kept = currentStage().measurements.filter((m) => m.trajectory_id === id);
  changeStage('Delete trajectory', (stage) => ({ ...stage, trajectories: stage.trajectories.filter((t) => t.id !== id), measurements: stage.measurements.filter((m) => m.trajectory_id !== id) }));
  if (view().selectedTrajectory === id) setView({ selectedTrajectory: null });
  if (kept.some((m) => m.id === view().selectedMeasurement)) setView({ selectedMeasurement: null });
  if (kept.length) toast.info(kept.length === 1 ? 'The margin that was kept from this path was deleted with it' : `The ${kept.length} margins that were kept from this path were deleted with it`);
}
export const findTrajectory = (id: string | null): Trajectory | undefined => currentStage().trajectories.find((t) => t.id === id);
