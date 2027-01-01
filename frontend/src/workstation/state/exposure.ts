/** What an opening gives access to: visible surface and room for instruments, from the current geometry. */
import { create } from 'zustand';
import { toast } from '@/components/ui';
import type { CameraState, StageObject, Vec3 } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import { boundsOf } from '@/lib/geometry/mesh';
import { add, normalize, scale, sub } from '@/lib/vec';
import { viewDirection } from '../engine/camera';
import { hasSession, session } from '../session';
import { mainScene } from '../views/panes';
import { worldMesh } from './analysis';
import { findMesh } from './case';
import { remapIds } from './ids';
import { canHide } from './kept';
import { addMeasurement } from '../tools/basic';
import { takenOn } from '../tools/measured';
import { currentStage, onFinalIds, stageObjectOf, usePlan } from './plan';
import { useView, view } from './view';

export interface Exposure {
  /** Changes with the step and the view; the result only holds for the geometry it was computed from, seen from the same place */
  key: string;
  targetId: string;
  targetName: string;
  visibleMm2: number;
  facingMm2: number;
  totalMm2: number;
  angles: { widestDeg: number; narrowestDeg: number } | null;
  /** Shown structures that cover the target, with the share of its visible side that each hides on its own */
  inTheWay: { meshId: string; name: string; share: number }[];
}
/** `current` says whether the result holds for the step and the view as they are now. */
export const useExposure = create<{ result: Exposure | null; running: boolean; current: boolean }>(() => ({ result: null, running: false, current: false }));
export const resetExposure = (): void => useExposure.setState({ result: null, running: false, current: false });

/** Where somebody looks from. A parallel view is one from far away: only its direction counts, not where the picture was moved to. */
const eyeOf = (camera: CameraState): { eye: Vec3 } | { direction: Vec3 } => (camera.orthographic ? { direction: viewDirection(camera) } : { eye: camera.position });
/** The same for the key, rounded: an eye that was moved and came back is where it was. */
const seenFrom = (camera: CameraState): [string, number[]] =>
  camera.orthographic ? ['direction', viewDirection(camera).map((v) => Math.round(v * 100_000))] : ['eye', camera.position.map((v) => Math.round(v * 100))];

/** The target counts also while it is hidden: it is measured where the step has it. */
export const exposureKey = (targetId: string, camera: CameraState | null = mainScene()?.camera() ?? view().camera): string =>
  JSON.stringify([targetId, currentStage().objects.filter((o) => o.visible || o.mesh_id === targetId).map((o) => [o.version_id, o.transform.join()]), camera && seenFrom(camera)]);

/** The panel follows the step, but not the movements of the camera. This tells it when the result no longer holds, and when it does again. */
function check(): void {
  useExposure.setState((s) => {
    const current = hasSession() && !!s.result && s.result.key === exposureKey(s.result.targetId);
    return current === s.current ? s : { current };
  });
}
useView.subscribe((s, before) => s.camera !== before.camera && check());
usePlan.subscribe((s, before) => s.document !== before.document && check());
/** Saving gives structures and surfaces other ids. What was measured on them still holds. */
onFinalIds((map) => {
  const { result } = useExposure.getState();
  if (!result) return;
  useExposure.setState({ result: { ...remapIds(result, map), key: JSON.stringify(remapIds(JSON.parse(result.key), map)) } });
  check();
});

const aroundOf = (targetId: string): StageObject[] => currentStage().objects.filter((object) => object.mesh_id !== targetId && canHide(object));

/** From the position the user looks from now: the surgeon's eye or microscope. */
export async function measureExposure(targetId: string): Promise<void> {
  const target = stageObjectOf(targetId);
  const pane = mainScene();
  if (!target || !pane) return void toast.info('Show the 3D view first', { description: 'The exposure is calculated for the direction you look from.' });
  // The step and the view of this moment: both can change while the surfaces are loaded and compared.
  const camera = pane.camera();
  const key = exposureKey(targetId, camera);
  const from = eyeOf(camera);
  const around = aroundOf(targetId);
  const { background, signal } = session();
  useExposure.setState({ running: true });
  try {
    const mesh = await worldMesh(target);
    const blockers: MeshData[] = await Promise.all(around.map(worldMesh));
    const area = await background.visibleArea(mesh, blockers, from, 20_000);
    const { min, max } = boundsOf(mesh);
    const center = scale(add(min, max), 0.5);
    const towardsEye = 'eye' in from ? normalize(sub(from.eye, center)) : scale(from.direction, -1);
    const angles = area.visibleMm2 > 0 ? await background.workingAngles(center, towardsEye, blockers, 250) : null;
    const inTheWay: Exposure['inTheWay'] = [];
    if (area.visibleMm2 < area.facingMm2 * 0.995) {
      // Folds of the target hide parts of it as well; what is in the way is counted from there.
      const free = await background.visibleArea(mesh, [], from, 4000);
      for (const [i, object] of around.entries()) {
        const alone = await background.visibleArea(mesh, [blockers[i]], from, 4000);
        const share = free.visibleMm2 ? 1 - alone.visibleMm2 / free.visibleMm2 : 0;
        if (share >= 0.005) inTheWay.push({ meshId: object.mesh_id, name: findMesh(object.mesh_id)?.name ?? 'Structure', share });
      }
      inTheWay.sort((a, b) => b.share - a.share);
    }
    if (signal.aborted) return; // another case can be open by now
    useExposure.setState({ result: { inTheWay, key, targetId, targetName: findMesh(targetId)?.name ?? 'Target', ...area, angles: angles && { widestDeg: angles.widestDeg, narrowestDeg: angles.narrowestDeg } } });
    check();
  } catch (error) {
    if (!signal.aborted) toast.error('The exposure could not be calculated', error);
  } finally {
    if (!signal.aborted) useExposure.setState({ running: false });
  }
}
export function keepExposure(): void {
  const { result } = useExposure.getState();
  const target = result && stageObjectOf(result.targetId);
  if (!result || !target) return;
  if (result.key !== exposureKey(result.targetId)) return void toast.info('Measure the exposure again first', { description: 'The step or the view has changed since.' });
  const on = { basis: 'simulated', source: 'model', ...takenOn([target]), in_the_way: takenOn(aroundOf(result.targetId)) } as const;
  addMeasurement('derived', result.visibleMm2 / 100, 'cm²', [], { ...on, label: `Exposed surface of ${result.targetName}` });
  if (result.angles) addMeasurement('derived', result.angles.narrowestDeg, '°', [], { ...on, label: `Narrowest working angle at ${result.targetName}` });
}
