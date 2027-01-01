/** Turning a flap while the user watches. */
import type { StageObject } from '@/lib/api/types';
import { foldFlap, foldShading, type FlapFold } from '@/lib/surgery/flap';
import { boundingSphere, LiveSurface } from '../engine/scene-renderer';
import { setLive } from '../engine/live';
import { session } from '../session';
import { toast } from '@/components/ui';
import { finalId } from './ids';
import { beforeFolding } from './measures';
import { refold } from './operations';
import { currentStage, planData, stageObjectOf } from './plan';

let current: { meshId: string; restId: string; surface: LiveSurface; positions: Float32Array; shading: Int16Array } | null = null;

/** Why a flap keeps its angle. It is always folded from the shape it was cut with, which would undo what another tool has made of it since. */
export const whyNotTurn = (object: StageObject): string | null =>
  object.flap && !beforeFolding(object) ? 'Another tool has changed this flap since it was folded, so it keeps its angle. Undo that change to turn it.' : null;

export function previewFold(id: string, change: Partial<FlapFold>): void {
  const meshId = finalId(id);
  const object = stageObjectOf(meshId);
  if (!object?.flap || object.locked || whyNotTurn(object)) return;
  const { flap } = object;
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
      const object = planData().stages.find((stage) => stage.id === stageId)?.objects.find((o) => o.mesh_id === finalId(meshId));
      const flap = object?.flap;
      if (flap && Object.entries(change).some(([key, value]) => flap[key as keyof FlapFold] !== value)) {
        const why = whyNotTurn(object);
        if (why) throw new Error(why);
        await refold(finalId(meshId), change, stageId);
      }
    } catch (error) {
      toast.error('The flap could not be folded', error);
    }
    if (ticket !== wanted) return;
    setLive(finalId(meshId), null);
    current?.surface.dispose();
    current = null;
  });
  return queue;
}
