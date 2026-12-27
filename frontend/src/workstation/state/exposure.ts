/** What an opening gives access to: visible surface and room for instruments, from the current geometry. */
import { create } from 'zustand';
import { toast } from '@/components/ui';
import type { MeshData } from '@/lib/geometry/mesh';
import { boundsOf } from '@/lib/geometry/mesh';
import { add, normalize, scale, sub } from '@/lib/vec';
import { session } from '../session';
import { mainScene } from '../views/panes';
import { worldMesh } from './analysis';
import { findMesh } from './case';
import { addMeasurement } from '../tools/basic';
import { currentStage, stageObjectOf } from './plan';

export interface Exposure {
  /** Changes with the step; the result is only shown for the geometry it was computed from */
  key: string;
  targetId: string;
  targetName: string;
  visibleMm2: number;
  facingMm2: number;
  totalMm2: number;
  angles: { widestDeg: number; narrowestDeg: number } | null;
}
export const useExposure = create<{ result: Exposure | null; running: boolean }>(() => ({ result: null, running: false }));
export const resetExposure = (): void => useExposure.setState({ result: null, running: false });
export const exposureKey = (targetId: string): string => JSON.stringify([targetId, currentStage().objects.filter((o) => o.visible).map((o) => [o.version_id, o.transform.join()])]);

/** From the position the user looks from now: the surgeon's eye or microscope. */
export async function measureExposure(targetId: string): Promise<void> {
  const target = stageObjectOf(targetId);
  const pane = mainScene();
  if (!target || !pane) return void toast.info('Show the 3D view first', { description: 'The exposure is calculated for the direction you look from.' });
  useExposure.setState({ running: true });
  try {
    const { background } = session();
    const key = exposureKey(targetId);
    const mesh = await worldMesh(target);
    // Hidden structures count as removed; translucent ones are still in the way.
    const blockers: MeshData[] = [];
    for (const object of currentStage().objects) if (object.visible && object.mesh_id !== targetId && findMesh(object.mesh_id)?.structure !== 'cavity') blockers.push(await worldMesh(object));
    const camera = pane.camera();
    const eye = camera.orthographic ? { direction: normalize(sub(camera.target, camera.position)) } : { eye: camera.position };
    const area = await background.visibleArea(mesh, blockers, eye, 20_000);
    const { min, max } = boundsOf(mesh);
    const center = scale(add(min, max), 0.5);
    const angles = area.visibleMm2 > 0 ? await background.workingAngles(center, normalize(sub(camera.position, center)), blockers, 250) : null;
    useExposure.setState({ result: { key, targetId, targetName: findMesh(targetId)?.name ?? 'Target', ...area, angles: angles && { widestDeg: angles.widestDeg, narrowestDeg: angles.narrowestDeg } } });
  } catch (error) {
    toast.error('The exposure could not be calculated', error);
  } finally {
    useExposure.setState({ running: false });
  }
}
export function keepExposure(): void {
  const { result } = useExposure.getState();
  const target = result && stageObjectOf(result.targetId);
  if (!result || !target) return;
  addMeasurement('derived', result.visibleMm2 / 100, 'cm²', [], { basis: 'simulated', source: 'model', mesh_version_ids: [target.version_id], label: `Exposed surface of ${result.targetName}` });
  if (result.angles) addMeasurement('derived', result.angles.narrowestDeg, '°', [], { basis: 'simulated', source: 'model', mesh_version_ids: [target.version_id], label: `Narrowest working angle at ${result.targetName}` });
}
