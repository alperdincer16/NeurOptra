/**
 * Moves between steps: directly, or as an animation in which camera, opacity and positions change
 * smoothly. A changed shape, such as a flap that is folded further, fades in over the one before.
 * The plan itself is never touched while playing.
 */
import { create } from 'zustand';
import type { CameraState, PlanStage, StageObject, Vec3 } from '@/lib/api/types';
import { interpolateCamera, withAngle } from '../engine/camera';
import { live } from '../engine/live';
import type { GpuMesh } from '../engine/scene-renderer';
import { hasSession, session } from '../session';
import { whileOpen } from '../state/case';
import { changeData, planData, usePlan } from '../state/plan';
import { setView, view } from '../state/view';
import { mainScene, redrawScenes } from '../views/panes';
import { requestSurface } from '../views/scene-pane';
import { transformBetween } from './motion';

interface PlayerState { playing: boolean; /** Position in steps, e.g. 1.5 = halfway from the second to the third */ position: number; speed: number }
export const usePlayer = create<PlayerState>(() => ({ playing: false, position: 0, speed: 1 }));
/** Whether the 3D view leaves the active step: the steps play, or somebody drags the position. */
export const isPlaying = (): boolean => usePlayer.getState().playing || live.playback !== null;

/** Seconds a transition and the pause on a step take at normal speed */
export const MOVE_SECONDS = 1.6;
export const HOLD_SECONDS = 1.1;
const ease = (t: number) => t * t * (3 - 2 * t);

/** Middle of a structure in its own coordinates. One that is not loaded is not drawn, wherever it turns about. */
const middleOf = (versionId: string): Vec3 => (hasSession() ? session().meshes.peek(versionId)?.gpu.sphere.center : null) ?? [0, 0, 0];

/** State between two steps; t from 0 (first) to 1 (second). */
export function blendStages(a: PlanStage, b: PlanStage, t: number, fallback: CameraState | null): { objects: StageObject[]; camera: CameraState | null; angle?: number; meshes: Map<string, GpuMesh> } {
  const from = new Map(a.objects.map((o) => [o.mesh_id, o]));
  const to = new Map(b.objects.map((o) => [o.mesh_id, o]));
  const objects: StageObject[] = [];
  const mix = (x: number, y: number) => x + (y - x) * t;
  for (const id of new Set([...from.keys(), ...to.keys()])) {
    const x = from.get(id);
    const y = to.get(id);
    const before = x?.visible ? x.opacity : 0;
    const after = y?.visible ? y.opacity : 0;
    if (!before && !after) continue;
    if (x && y && x.version_id === y.version_id) {
      // Color, wireframe and material do not blend: they are those of the nearer step, or of the only one that shows it.
      // What only one of them shows stays where that one has it. Where the other keeps it out of sight, nobody has seen.
      const near = !after || (before && t < 0.5) ? x : y;
      const moved = before > 0 && after > 0 && x.transform.some((v, i) => v !== y.transform[i]);
      objects.push({ ...near, visible: true, opacity: mix(before, after), transform: moved ? transformBetween(x.transform, y.transform, t, middleOf(y.version_id)) : near.transform });
      continue;
    }
    // The shape changed: fade the new shape in over the old one, which then disappears.
    if (x && before) objects.push({ ...x, mesh_id: y ? `${id}:before` : id, visible: true, opacity: y && after ? (t < 0.5 ? before : before * (2 - 2 * t)) : before * (1 - t) });
    if (y && after) objects.push({ ...y, visible: true, opacity: x && before ? after * Math.min(1, 2 * t) : after * t });
  }
  const ca = a.camera ?? fallback;
  const cb = b.camera ?? ca;
  return { objects: objects.filter((o) => o.opacity > 0.01), camera: ca && cb ? interpolateCamera(ca, cb, t) : null, angle: ca && cb ? mix(ca.fov, cb.fov) : undefined, meshes: new Map() };
}

/** Steps without a view of their own are seen as the first step that has one. */
export const openingCamera = (stages: PlanStage[]): CameraState | null => stages.find((s) => s.camera)?.camera ?? null;

/** Shows the plan at a position without changing it. */
export function showPosition(position: number): void {
  const { stages } = planData();
  const at = Math.min(stages.length - 1, Math.max(0, position));
  const i = Math.min(stages.length - 2, Math.floor(at));
  // Clip planes and trajectories belong to a step and do not blend: they change half way, as in the video.
  live.playback = stages.length < 2 ? null : { ...blendStages(stages[i], stages[i + 1], ease(at - i), openingCamera(stages) ?? view().camera), stage: stages[at - i < 0.5 ? i : i + 1] };
  usePlayer.setState({ position: at });
  redrawScenes();
}

let frame = 0;
let last = 0;
let hold = 0;
function tick(time: number): void {
  if (!hasSession() || !usePlayer.getState().playing) return;
  const { position, speed } = usePlayer.getState();
  const count = planData().stages.length;
  const dt = Math.min(0.1, (time - last) / 1000) * speed;
  last = time;
  if (hold > 0) hold -= dt;
  else {
    const next = position + dt / MOVE_SECONDS;
    if (Math.floor(next) > Math.floor(position) || next >= count - 1) {
      showPosition(Math.min(count - 1, Math.floor(next)));
      if (next >= count - 1) return player.stop();
      hold = HOLD_SECONDS;
    } else showPosition(next);
  }
  frame = requestAnimationFrame(tick);
}

export const player = {
  /** Goes to a step and takes over its camera. */
  show(stageId: string): void {
    player.cancel();
    const { stages } = planData();
    const stage = stages.find((s) => s.id === stageId);
    if (!stage) return;
    // Looking at a step is not a change of the plan: nothing is stored for it, so that somebody who only looks never
    // causes a conflict for the one who edits. The workspace remembers the step for each user.
    const { status } = usePlan.getState();
    changeData('Go to step', (data) => ({ ...data, active_stage_id: stageId }), { undoable: false });
    usePlan.setState({ status });
    if (stage.camera) setView({ camera: stage.camera });
    setView({ selectedMeasurement: null, ...(stage.trajectories.some((t) => t.id === view().selectedTrajectory) ? {} : { selectedTrajectory: null }) });
    usePlayer.setState({ position: stages.indexOf(stage) });
  },
  async toggle(): Promise<void> {
    if (usePlayer.getState().playing) return player.stop();
    const data = planData();
    if (data.stages.length < 2) return;
    const isOpen = whileOpen();
    // Nothing should pop in while playing, but nobody wants to wait for long either.
    await Promise.race([preloadSurfaces(data.stages.flatMap((s) => s.objects.filter((o) => o.visible))), new Promise((resolve) => setTimeout(resolve, PATIENCE_MS))]);
    if (!hasSession() || !isOpen()) return;
    const at = data.stages.findIndex((s) => s.id === data.active_stage_id);
    usePlayer.setState({ playing: true, position: at >= data.stages.length - 1 ? 0 : at });
    hold = 0.3;
    last = performance.now();
    frame = requestAnimationFrame(tick);
  },
  /** Ends the animation on the nearest step. */
  stop(): void {
    const { position } = usePlayer.getState();
    const { stages } = planData();
    player.show(stages[Math.min(stages.length - 1, Math.round(position))].id);
  },
  cancel(): void {
    cancelAnimationFrame(frame);
    live.playback = null;
    usePlayer.setState({ playing: false });
    redrawScenes();
  },
};

export const PATIENCE_MS = 20_000;
/** A surface that did not arrive, and why. Without a reason it is still on its way. */
export interface MissingSurface { object: StageObject; reason: string | null }

/**
 * Loads the surfaces of these objects, also those that failed before. Waits as long as surfaces keep arriving, and
 * for the next one up to 20 seconds. Returns those that are still missing: who makes a picture has to know.
 */
export async function preloadSurfaces(objects: StageObject[], signal?: AbortSignal): Promise<MissingSurface[]> {
  const { meshes } = session();
  const wanted = [...new Map(objects.map((o) => [o.version_id, o])).values()];
  const failed = new Map<string, string>();
  let pending = 0;
  let last = performance.now();
  for (const object of wanted) {
    if (meshes.exact(object.version_id)) continue;
    pending += 1;
    requestSurface(object);
    // Waits for that request, or asks again: after a failure `requestSurface` does not.
    void meshes.load({ id: object.version_id, triangle_count: 0 })
      .then(redrawScenes, (error: unknown) => failed.set(object.version_id, error instanceof Error ? error.message : 'The surface could not be loaded.'))
      .finally(() => {
        pending -= 1;
        last = performance.now();
      });
  }
  while (pending && !signal?.aborted && performance.now() - last < PATIENCE_MS) {
    // The store lets go of what nobody has used for a while. Together these can be more than it likes to keep.
    for (const object of wanted) meshes.peek(object.version_id);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return wanted.filter((o) => !meshes.exact(o.version_id)).map((object) => ({ object, reason: failed.get(object.version_id) ?? null }));
}
/** What the 3D view shows, to be kept for a step or as a saved view. */
export function activeCamera(): CameraState | null {
  const camera = mainScene()?.camera() ?? view().camera;
  const angle = live.playback?.angle;
  return camera && angle !== undefined ? withAngle(camera, angle) : camera;
}
