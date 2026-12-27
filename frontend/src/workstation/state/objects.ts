/** Changes to single objects that several panels and shortcuts share. */
import { confirm, toast } from '@/components/ui';
import { api } from '@/lib/api/client';
import type { Mesh, StageObject, Trajectory } from '@/lib/api/types';
import { mainScene } from '../views/panes';
import { findMesh, putMesh, useCase } from './case';
import { changeObject, changeStage, currentStage, stageObjectOf } from './plan';
import { newId, now, updateObject } from './plan-data';
import { commit, contextFor, busy } from './operations';
import { setView, view } from './view';

export const setVisible = (meshIds: string[], visible: boolean): void =>
  changeStage(visible ? 'Show' : 'Hide', (stage) => meshIds.reduce((s, id) => updateObject(s, id, { visible }), stage));
export const setObject = (meshId: string, change: Partial<StageObject>, label: string): void => changeObject(label, meshId, change, { merge: `${label}:${meshId}` });

export function selectMesh(meshId: string | null): void {
  if (view().selectedMesh !== meshId) setView({ selectedMesh: meshId });
}
export function toggleIsolate(meshId: string): void {
  const { isolated } = view();
  const next = isolated?.length === 1 && isolated[0] === meshId ? null : [meshId];
  if (next && !stageObjectOf(meshId)?.visible) setVisible([meshId], true);
  setView({ isolated: next });
}
export const focusOn = (meshId: string): void => mainScene()?.frame(meshId);

export async function renameMesh(mesh: Mesh, name: string): Promise<void> {
  const text = name.trim();
  if (!text || text === mesh.name) return;
  putMesh({ ...mesh, name: text });
  // Objects made here and not stored yet are created on the server with the new name.
  if (mesh.id.startsWith('local-')) return;
  try {
    putMesh(await api.meshes.update(mesh.id, { name: text }));
  } catch (error) {
    putMesh(mesh);
    toast.error('The name was not saved', error);
  }
}
export async function regroupMesh(mesh: Mesh, group: string): Promise<void> {
  putMesh({ ...mesh, group });
  if (mesh.id.startsWith('local-')) return;
  try {
    putMesh(await api.meshes.update(mesh.id, { group }));
  } catch (error) {
    putMesh(mesh);
    toast.error('The group was not saved', error);
  }
}

export async function duplicateObject(meshId: string): Promise<void> {
  const mesh = findMesh(meshId);
  const object = stageObjectOf(meshId);
  if (!mesh || !object) return;
  await busy('Copying', async () => {
    const copy = await contextFor(currentStage().objects).mesh(meshId);
    await commit('duplicate', {
      label: `Duplicate ${mesh.name}`,
      params: { mesh_id: meshId },
      created: [{ name: `${mesh.name} (copy)`, structure: mesh.structure, group: mesh.group, color: object.color, opacity: object.opacity, parentMeshId: mesh.id, label: 'Copy', mesh: { positions: copy.positions.slice(), indices: copy.indices.slice() } }],
    });
  });
}

/** Takes an object out of this step. Anatomy from the images stays in the case. */
export async function removeObject(meshId: string): Promise<void> {
  const mesh = findMesh(meshId);
  if (!mesh || !stageObjectOf(meshId)) return;
  await commit('remove', { label: `Remove ${mesh.name}`, params: { mesh_id: meshId }, removed: [meshId] });
  if (view().selectedMesh === meshId) setView({ selectedMesh: null });
}
/** Deletes a surface with all its versions from the case. */
export async function deleteFromCase(mesh: Mesh): Promise<void> {
  const ok = await confirm({
    title: `Delete “${mesh.name}” from the case?`,
    body: 'The surface and all its versions are deleted for everyone, in every plan. The segmentation it was made from is kept.',
    confirmLabel: 'Delete surface',
    danger: true,
  });
  if (!ok) return;
  try {
    await api.meshes.remove(mesh.id);
    useCase.setState((s) => ({ meshes: s.meshes.filter((m) => m.id !== mesh.id) }));
    if (view().selectedMesh === mesh.id) setView({ selectedMesh: null });
  } catch (error) {
    toast.error('The surface was not deleted', error);
  }
}

// ------------------------------------------------------------ trajectories

export const TRAJECTORY_COLORS = ['#f2c14e', '#56c4db', '#e58fc1', '#9ccc65', '#f08a5d', '#b388eb'];
export function addTrajectory(trajectory: Partial<Trajectory> & Pick<Trajectory, 'points'>): Trajectory {
  const count = currentStage().trajectories.length;
  const next: Trajectory = {
    id: newId(), name: `Trajectory ${count + 1}`, purpose: 'surgical', color: TRAJECTORY_COLORS[count % TRAJECTORY_COLORS.length], visible: true, preferred: false,
    corridor: { shape: 'none', entry_radius_mm: 8, target_radius_mm: 5 }, implant: null, notes: '', created_at: now(), ...trajectory,
  };
  changeStage(`Add ${next.name}`, (stage) => ({ ...stage, trajectories: [...stage.trajectories, next] }));
  setView({ selectedTrajectory: next.id });
  return next;
}
export const updateTrajectory = (id: string, change: Partial<Trajectory>, label = 'Change trajectory', merge = true): void =>
  changeStage(label, (stage) => ({ ...stage, trajectories: stage.trajectories.map((t) => (t.id === id ? { ...t, ...change } : t)) }), merge ? { merge: `${label}:${id}` } : {});
export function removeTrajectory(id: string): void {
  changeStage('Delete trajectory', (stage) => ({ ...stage, trajectories: stage.trajectories.filter((t) => t.id !== id) }));
  if (view().selectedTrajectory === id) setView({ selectedTrajectory: null });
}
export const findTrajectory = (id: string | null): Trajectory | undefined => currentStage().trajectories.find((t) => t.id === id);
