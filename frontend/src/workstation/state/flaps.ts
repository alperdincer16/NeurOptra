/** Turning a flap while the user watches. */
import { foldFlap, foldShading, type FlapFold } from '@/lib/surgery/flap';
import { boundingSphere, LiveSurface } from '../engine/scene-renderer';
import { setLive } from '../engine/live';
import { session } from '../session';
import { toast } from '@/components/ui';
import { finalId } from './ids';
import { refold } from './operations';
import { currentStage, planData, stageObjectOf } from './plan';

let current: { meshId: string; restId: string; surface: LiveSurface; positions: Float32Array; shading: Int16Array } | null = null;

export function previewFold(meshId: string, change: Partial<FlapFold>): void {
  const { flap, locked } = stageObjectOf(meshId) ?? {};
  if (!flap || locked) return;
  const rest = session().meshes.peek(flap.rest_version_id);
  if (!rest) return void session().meshes.load({ id: flap.rest_version_id, triangle_count: 0 }, 0).catch(() => undefined);
  const fold = { ...flap, ...change };
  if (current?.meshId !== meshId || current.restId !== flap.rest_version_id) {
    current?.surface.dispose();
    const positions = new Float32Array(rest.data.positions.length);
    const shading = new Int16Array(rest.gpu.prepared.shading.length);
    current = { meshId, restId: flap.rest_version_id, positions, shading, surface: new LiveSurface(rest.data.indices, positions, shading, boundingSphere(rest.data.positions)) };
  }
  current.positions.set(foldFlap(rest.data, fold).positions);
  foldShading(rest.data, rest.gpu.prepared.shading, fold, current.shading);
  current.surface.sphere = boundingSphere(current.positions);
  current.surface.changed();
  setLive(meshId, { surface: current.surface });
}
let queue: Promise<void> = Promise.resolve();
let wanted = 0;
/**
 * Keeps the fold in the step that is shown now. Folds asked for in quick succession, as with the
 * arrow keys, are made one after the other, and only the last one is made at all.
 */
export function commitFold(meshId: string, change: Partial<FlapFold>): Promise<void> {
  const ticket = ++wanted;
  const stageId = currentStage().id;
  queue = queue.then(async () => {
    if (ticket !== wanted) return;
    try {
      const flap = planData().stages.find((stage) => stage.id === stageId)?.objects.find((object) => object.mesh_id === finalId(meshId))?.flap;
      if (flap && Object.entries(change).some(([key, value]) => flap[key as keyof FlapFold] !== value)) await refold(finalId(meshId), change, stageId);
    } catch (error) {
      toast.error('The flap could not be folded', error);
    }
    if (ticket !== wanted) return;
    setLive(meshId, null);
    current?.surface.dispose();
    current = null;
  });
  return queue;
}
