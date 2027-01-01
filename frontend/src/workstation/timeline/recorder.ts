/**
 * Videos of the model and of the plan. Frames are drawn one by one and encoded in the browser,
 * so the result is smooth on any computer and nothing is sent anywhere.
 */
import type { CameraState, Mesh, PlanData, PlanStage, StageObject } from '@/lib/api/types';
import { add, rotate, sub } from '@/lib/vec';
import { findMesh, useCase } from '../state/case';
import { withFinalIds } from '../state/ids';
import { methodBehind } from '../state/kept';
import { isSimulated, planData } from '../state/plan';
import { trajectoryParts } from '../views/marks';
import { drawText, SANS } from '../views/pane';
import { drawStill, releaseStills } from '../views/still';
import { blendStages, HOLD_SECONDS, MOVE_SECONDS, openingCamera } from './player';

export interface VideoSpec {
  /** One full turn of a step, or all steps one after the other */
  kind: 'turn' | 'plan';
  stages: PlanStage[];
  /** For a turn: the only surfaces of the step that are shown */
  objects?: StageObject[];
  /** For a turn: false leaves the fiber tracts out */
  tracts?: boolean;
  /** What each step shows (`shownInVideo`), if that was worked out when the steps were taken */
  shown?: Shown[];
  camera: CameraState | null;
  width: number;
  height: number;
  /** For a turn */
  seconds: number;
  /** For a plan; 1 = as in the timeline */
  speed: number;
  marks: boolean;
  background: string;
}
interface Frame { stage: PlanStage; objects?: StageObject[]; tracts?: boolean; camera: CameraState | null; title: string; /** What it shows, for the line at the bottom */ caption: string; marks: boolean }
const FPS = 30;
const FINAL_HOLD_SECONDS = 2;

/** Around the long axis of the patient, like a model on a turntable. */
export function turntable(camera: CameraState, angle: number): CameraState {
  const turn = (v: CameraState['up']) => rotate(v, [0, 0, 1], angle);
  return { ...camera, position: add(camera.target, turn(sub(camera.position, camera.target))), up: turn(camera.up) };
}

export const ease = (t: number): number => t * t * (3 - 2 * t);

export function videoSeconds(spec: Pick<VideoSpec, 'kind' | 'stages' | 'seconds' | 'speed'>): number {
  if (spec.kind === 'turn') return spec.seconds;
  const n = spec.stages.length;
  return (HOLD_SECONDS * (n - 1) + MOVE_SECONDS * (n - 1) + FINAL_HOLD_SECONDS) / spec.speed;
}

/** Planned paths are marks as well, with the screws, electrodes and corridors along them. */
const drawn = (stage: PlanStage, marks: boolean): PlanStage => (marks ? stage : { ...stage, trajectories: [] });
/**
 * What each step of a video shows. The steps in it stay as they were when it was begun, and this has
 * to be of the same moment: the case can get or lose a structure while the video is made, and the
 * open plan then has it, or lacks it, in every step.
 */
export const shownInVideo = ({ stages, objects, marks }: Pick<VideoSpec, 'stages' | 'objects' | 'marks'>): Shown[] => stages.map((stage) => shownOf(drawn(stage, marks), objects));

/** What is shown at a moment of the video. */
export function frameAt(spec: VideoSpec, seconds: number): Frame {
  const { stages, shown = shownInVideo(spec) } = spec;
  const name = (i: number) => `${i + 1}  ${stages[i].name}`;
  const step = (i: number): PlanStage => drawn(stages[i], spec.marks);
  if (spec.kind === 'turn') {
    return { stage: step(0), objects: spec.objects, tracts: spec.tracts, camera: spec.camera && turntable(spec.camera, (seconds / spec.seconds) * Math.PI * 2), title: stages[0].name, caption: captionFor([shown[0]]), marks: spec.marks };
  }
  const opening = openingCamera(stages) ?? spec.camera;
  const cycle = HOLD_SECONDS + MOVE_SECONDS;
  const at = seconds * spec.speed;
  const i = Math.min(stages.length - 1, Math.floor(at / cycle));
  const t = i === stages.length - 1 ? 0 : (at - i * cycle - HOLD_SECONDS) / MOVE_SECONDS;
  if (t <= 0) return { stage: step(i), camera: stages[i].camera ?? opening, title: name(i), caption: captionFor([shown[i]]), marks: spec.marks };
  const { objects, camera } = blendStages(stages[i], stages[i + 1], ease(t), opening);
  // Lines and labels belong to a step; between two of them they would point at nothing.
  const near = t < 0.5 ? i : i + 1;
  return { stage: step(near), objects, camera, title: name(near), caption: captionFor([shown[i], shown[i + 1]]), marks: false };
}

// ----------------------------------------- what a picture says about itself

/**
 * What a picture shows of a step, as far as the line on it depends on that. The numbers are those of
 * surfaces that can be seen. Nothing here leads back to the case or the plan: it stays true of the
 * picture when they change.
 */
export interface Shown {
  /** Made, changed or moved by a step of the plan. One that was deleted from the case counts, too: nothing tells any more what it was. */
  simulated: number;
  /** Reconstructed from images of the case */
  reconstructed: number;
  estimated: number;
  imported: number;
  /** The solid of a planned screw, electrode or corridor can be seen as well */
  planned: boolean;
  /** A structure that was reconstructed from the images was taken out of the step, or changed by one of its operations */
  operated: boolean;
}

/** What kinds of surfaces these are, which all can be seen. */
export function surfacesIn(objects: StageObject[]): Pick<Shown, 'simulated' | 'reconstructed' | 'estimated' | 'imported'> {
  // The plan can be stored while a picture is made, and what was made here gets other ids then.
  const shown = withFinalIds(objects).map((object) => ({ object, mesh: isSimulated(object) ? undefined : findMesh(object.mesh_id) }));
  const count = (is: (mesh: Mesh, object: StageObject) => boolean): number => shown.filter(({ mesh, object }) => mesh && is(mesh, object)).length;
  return {
    simulated: shown.filter(({ mesh }) => !mesh).length,
    reconstructed: count((mesh) => mesh.origin === 'imaging'),
    estimated: count((mesh, object) => methodBehind(mesh, object) === 'estimated'),
    imported: count((mesh) => mesh.origin === 'imported'),
  };
}

/** A plan, and the structures of the case together with those that the plan has made */
export interface KnownPlan { data: PlanData; meshes: Mesh[] }
const planInUse = (): KnownPlan => ({ data: planData(), meshes: useCase.getState().meshes });
/**
 * What a picture of a step in 3D shows: its visible surfaces, all of them or only these. The plan
 * tells what an earlier step took out; when it is not known, something may have been.
 */
export const shownOf = (stage: PlanStage, objects: StageObject[] = stage.objects, plan: KnownPlan | null = planInUse()): Shown => ({
  ...surfacesIn(objects.filter((o) => o.visible)),
  planned: stage.trajectories.some((t) => t.visible && (!!trajectoryParts(t).corridor || trajectoryParts(t).implant.length > 0)),
  operated: !plan || wasOperated(stage, plan),
});
function wasOperated(stage: PlanStage, { data, meshes }: KnownPlan): boolean {
  const changesIn = (steps: PlanStage[]) => steps.flatMap((step) => step.operations).flatMap((operation) => operation.changes);
  const origins = new Map(meshes.map((mesh) => [mesh.id, mesh.origin]));
  const made = new Set(changesIn(data.stages).filter((change) => !change.before_version_id).map((change) => change.mesh_id));
  // What the case no longer has was deleted from it, but a step can still show it, lack it or have worked on it.
  const fromImages = (id: string) => (origins.get(id) ?? (made.has(id) ? 'simulation' : 'imaging')) === 'imaging';
  const present = new Set(stage.objects.map((o) => o.mesh_id));
  const soFar = data.stages.slice(0, data.stages.findIndex((step) => step.id === stage.id) + 1);
  const touched = [
    ...changesIn([stage]).filter((change) => change.before_version_id),
    // All anatomy is in every step: where a step lacks some, it was taken out.
    ...data.stages.flatMap((step) => step.objects).filter((o) => !present.has(o.mesh_id)),
    // Once it was deleted, the open plan has it in no step any more. That it was taken out before this one still counts.
    ...changesIn(soFar).filter((change) => !change.after_version_id && !present.has(change.mesh_id)),
  ];
  return touched.some(({ mesh_id }) => fromImages(mesh_id));
}

/**
 * What a picture is, in words. A report says the same below the pictures of its steps, by the same
 * rule (`_shown` in backend/neuroptra/reports/content.py): change both together. It goes by the
 * surfaces alone, for the server does not know whether a picture shows images among them.
 */
export function captionFor(shown: Shown[]): string {
  const any = (what: keyof Shown): boolean => shown.some((s) => s[what]);
  if (any('simulated') || any('planned') || any('operated')) return 'Simulated surgical plan';
  if (any('imported') && !any('reconstructed')) return 'Imported models';
  return `Reconstruction from medical images${any('estimated') ? ', partly estimated' : ''}${any('imported') ? ', with imported models' : ''}`;
}

/** Every exported picture says what it is, also when it is passed on without its file name. */
export function drawCaption(ctx: CanvasRenderingContext2D, width: number, height: number, title: string, caption: string): void {
  const unit = Math.max(1, height / 720);
  ctx.save();
  ctx.scale(unit, unit);
  const w = width / unit;
  const h = height / unit;
  if (title) drawText(ctx, title, 24, 38, { font: `600 20px ${SANS}` });
  const line = `${caption}. Research and education only.`;
  const font = (px: number) => `${px}px ${SANS}`;
  ctx.font = font(13);
  // The line ends at the right edge: where a picture is too narrow for it, it would lose its beginning.
  const fits = Math.min(1, (w - 40) / ctx.measureText(line).width);
  drawText(ctx, line, w - 20, h - 12, { font: font(13 * fits), align: 'right' });
  ctx.restore();
}

export async function recordVideo(spec: VideoSpec, onProgress: (fraction: number) => void, signal: AbortSignal): Promise<{ blob: Blob; extension: 'mp4' | 'webm' }> {
  if (!('VideoEncoder' in window)) throw new Error('This browser cannot encode video. Current versions of Chrome, Edge, Safari and Firefox can.');
  const video: VideoSpec = { ...spec, shown: spec.shown ?? shownInVideo(spec) };
  const { BufferTarget, CanvasSource, getFirstEncodableVideoCodec, Mp4OutputFormat, Output, Quality, WebMOutputFormat } = await import('mediabunny');
  const size = { width: spec.width, height: spec.height };
  // H.264 in MP4 plays everywhere, presentations included; not every browser may encode it.
  const h264 = await getFirstEncodableVideoCodec(['avc'], size);
  const codec = h264 ?? (await getFirstEncodableVideoCodec(['vp9', 'vp8', 'av1'], size));
  if (!codec) throw new Error('This browser cannot encode video at this size. Try a smaller one.');
  const canvas = document.createElement('canvas');
  canvas.width = spec.width;
  canvas.height = spec.height;
  const ctx = canvas.getContext('2d', { alpha: false })!;
  const target = new BufferTarget();
  const output = new Output({ format: h264 ? new Mp4OutputFormat() : new WebMOutputFormat(), target });
  const source = new CanvasSource(canvas, { codec, quality: new Quality('high') });
  output.addVideoTrack(source, { frameRate: FPS });
  const count = Math.max(1, Math.round(videoSeconds(spec) * FPS));
  try {
    await output.start();
    for (let i = 0; i < count; i++) {
      signal.throwIfAborted();
      const frame = frameAt(video, i / FPS);
      drawStill(ctx, { ...frame, width: spec.width, height: spec.height, background: spec.background });
      drawCaption(ctx, spec.width, spec.height, frame.title, frame.caption);
      await source.add(i / FPS, 1 / FPS);
      onProgress((i + 1) / count);
      // Let the page answer, e.g. to the cancel button.
      await new Promise((resolve) => setTimeout(resolve));
    }
    await output.finalize();
  } catch (error) {
    if (output.state !== 'finalized' && output.state !== 'canceled') await output.cancel().catch(() => undefined);
    throw error;
  } finally {
    releaseStills();
  }
  const extension = h264 ? 'mp4' : 'webm';
  return { blob: new Blob([target.buffer!], { type: `video/${extension}` }), extension };
}
