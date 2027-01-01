/**
 * What a person does in the workstation while it is being saved, for tests with the stand-in for the
 * server. The test file itself declares what is replaced, see stand-in.fixtures.ts.
 */
import { vi } from 'vitest';
import { api, ApiError } from '@/lib/api/client';
import type { AuthState, Case, FlapPose, Mesh, PlanData } from '@/lib/api/types';
import { useAuth } from '@/lib/auth';
import { findMesh, resetCase, useCase } from './case';
import { pending, useBusy } from './operations';
import { addMesh, addVersion, changeStage, currentStage, localVersions, openPlan, resetPlan, usePlan } from './plan';
import { ME, resetStandIns, server, shape } from './stand-in.fixtures';
import { startAutosave } from './sync';
import { useUi } from './ui';
import { followMeshes } from './workspace';

export const networkDown = (): ApiError => new ApiError(0, 'network_error', 'The server cannot be reached. Check the connection.');
export const status = () => usePlan.getState().status;
export const planId = (): string => usePlan.getState().meta.id!;
export const storedData = (id = planId()): PlanData => server.plans.get(id)!.data;
export const names = (data: PlanData, meshes: Mesh[]) => data.stages.map((stage) => stage.objects.map((o) => meshes.find((m) => m.id === o.mesh_id)?.name));
export const shown = () => currentStage().objects.map((o) => findMesh(o.mesh_id)?.name);
/** The version that the step on the screen shows of a structure */
export const shownVersion = (meshId: string): string | undefined => currentStage().objects.find((o) => o.mesh_id === meshId)?.version_id;
export const note = (text: string): void => changeStage('Edit notes', (stage) => ({ ...stage, notes: text }));

let stops: (() => void)[] = [];
/** A browser window of a person who is signed in, with nothing open in it. Nothing in it waits on real time. */
export function openWindow(): void {
  vi.useFakeTimers();
  const location = { href: 'https://neuroptra.test/cases/case/workstation' };
  const listeners = { addEventListener: () => undefined, removeEventListener: () => undefined };
  const timers = { setTimeout: (run: () => void, ms?: number) => setTimeout(run, ms), clearTimeout: (id: number) => clearTimeout(id) };
  vi.stubGlobal('window', { ...listeners, ...timers, location, history: { replaceState: (_state: unknown, _title: string, url: URL) => void (location.href = String(url)) } });
  vi.stubGlobal('document', { ...listeners, visibilityState: 'visible' });
  vi.stubGlobal('requestAnimationFrame', (draw: () => void) => setTimeout(draw, 16));
  useAuth.setState({ auth: { user: ME } as unknown as AuthState });
  resetStandIns();
  resetCase();
  resetPlan();
  localVersions.clear();
  useUi.setState({ dialog: null });
  useBusy.setState({ label: null, stop: null });
  pending.current = null;
}
/** The same with what the open workstation has for saving: it saves by itself, and the plan follows the surfaces of the case. */
export function startWorking(): void {
  openWindow();
  stops = [startAutosave(), useCase.subscribe((state, before) => state.meshes !== before.meshes && followMeshes(state.meshes, before.meshes))];
}
export function closeWindow(): void {
  stops.forEach((stop) => stop());
  stops = [];
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
}

/** Opens a stored plan of a case with these reconstructions. */
export async function open(...anatomy: Mesh[]): Promise<string> {
  useCase.setState({ status: 'ready', case: { id: 'case', permission: 'edit', status: 'active' } as Case, role: 'surgeon', readOnly: false, ended: null, meshes: anatomy, plans: [] });
  openPlan(null, anatomy);
  const plan = await api.plans.create('case', { name: 'Plan 1', data: usePlan.getState().document.data });
  useCase.setState({ plans: [{ ...plan, data: null }] });
  openPlan(plan, anatomy);
  server.state.requests.length = 0;
  return plan.id;
}
/** A second plan of the case, as it is when it was just started. */
export async function otherPlan(): Promise<string> {
  const { id } = await api.plans.create('case', { name: 'Plan 2', data: storedData() });
  server.state.requests.length = 0;
  return id;
}

/** The skull gets an opening; the bone flap is a new object, stored flat and shown turned back. */
export async function craniotomy(): Promise<void> {
  const cut = await addVersion('skull', shape('opening'), { kind: 'simulated', label: 'Craniotomy', parent: 'skull-v1' });
  const flap = await addMesh({ name: 'Bone flap', structure: 'bone_flap', group: 'Simulation', color: '#eeeeee', opacity: 1, parentMeshId: 'skull', label: 'Craniotomy' }, shape('flap'));
  const turned = await addVersion(flap.mesh_id, shape('turned'), { kind: 'simulated', label: 'Reflected 60°', parent: flap.version_id });
  changeStage('Craniotomy', (stage) => ({
    ...stage,
    objects: [...stage.objects.map((o) => (o.mesh_id === 'skull' ? { ...o, version_id: cut } : o)), { ...flap, version_id: turned, flap: { rest_version_id: flap.version_id, angle_deg: 60, bend_radius_mm: 4 } as FlapPose }],
    operations: [{ id: 'op', type: 'craniotomy', label: 'Craniotomy', at: '', params: {}, metrics: [], changes: [{ mesh_id: 'skull', before_version_id: 'skull-v1', after_version_id: cut }, { mesh_id: flap.mesh_id, before_version_id: null, after_version_id: turned }] }],
  }));
}
