/**
 * Moves between steps: directly, or as an animation in which camera, opacity, positions and
 * flaps change smoothly. The plan itself is never touched while playing.
 */
import { create } from 'zustand';
import type { CameraState, PlanStage, StageObject } from '@/lib/api/types';
import { IDENTITY, isIdentity } from '@/lib/vec';
import { interpolateCamera } from '../engine/camera';
import { live } from '../engine/live';
import type { GpuMesh } from '../engine/scene-renderer';
import { hasSession, session } from '../session';
import { changeData, planData, usePlan } from '../state/plan';
import { setView, view } from '../state/view';
import { mainScene, redrawScenes } from '../views/panes';
import { requestSurface } from '../views/scene-pane';

interface PlayerState { playing: boolean; /** Position in steps, e.g. 1.5 = halfway from the second to the third */ position: number; speed: number }
export const usePlayer = create<PlayerState>(() => ({ playing: false, position: 0, speed: 1 }));

/** Seconds a transition and the pause on a step take at normal speed */
export const MOVE_SECONDS = 1.6;
export const HOLD_SECONDS = 1.1;
const ease = (t: number) => t * t * (3 - 2 * t);

/** State between two steps; t from 0 (first) to 1 (second). */
export function blendStages(a: PlanStage, b: PlanStage, t: number, fallback: CameraState | null): { objects: StageObject[]; camera: CameraState | null; meshes: Map<string, GpuMesh> } {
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
      objects.push({ ...y, visible: true, opacity: mix(before, after), transform: isIdentity(x.transform) && isIdentity(y.transform) ? IDENTITY : x.transform.map((v, i) => mix(v, y.transform[i])) });
      continue;
    }
    // The shape changed: fade the new shape in over the old one, which then disappears.
    if (x && before) objects.push({ ...x, mesh_id: y ? `${id}:before` : id, visible: true, opacity: y && after ? (t < 0.5 ? before : before * (2 - 2 * t)) : before * (1 - t) });
    if (y && after) objects.push({ ...y, visible: true, opacity: x && before ? after * Math.min(1, 2 * t) : after * t });
  }
  const ca = a.camera ?? fallback;
  const cb = b.camera ?? ca;
  return { objects: objects.filter((o) => o.opacity > 0.01), camera: ca && cb ? interpolateCamera(ca, cb, t) : null, meshes: new Map() };
}

/** Steps without a view of their own are seen as the first step that has one. */
export const openingCamera = (stages: PlanStage[]): CameraState | null => stages.find((s) => s.camera)?.camera ?? null;

/** Shows the plan at a position without changing it. */
export function showPosition(position: number): void {
  const { stages } = planData();
  const at = Math.min(stages.length - 1, Math.max(0, position));
  const i = Math.min(stages.length - 2, Math.floor(at));
  live.playback = stages.length < 2 ? null : blendStages(stages[i], stages[i + 1], ease(at - i), openingCamera(stages) ?? view().camera);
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
    await preloadStages(data.stages);
    if (!hasSession()) return;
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

/** Loads all surfaces of the given steps, so that nothing pops in while playing. */
export async function preloadStages(stages: PlanStage[]): Promise<void> {
  const { meshes } = session();
  const wanted = new Map(stages.flatMap((s) => s.objects.filter((o) => o.visible).map((o) => [o.version_id, o] as const)));
  for (const object of wanted.values()) if (!meshes.exact(object.version_id)) requestSurface(object);
  const deadline = performance.now() + 20_000;
  while (performance.now() < deadline && [...wanted.keys()].some((id) => !meshes.exact(id) && !meshes.error(id))) await new Promise((resolve) => setTimeout(resolve, 100));
}
export const activeCamera = (): CameraState | null => mainScene()?.camera() ?? view().camera;
