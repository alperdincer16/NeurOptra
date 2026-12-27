/**
 * Videos of the model and of the plan. Frames are drawn one by one and encoded in the browser,
 * so the result is smooth on any computer and nothing is sent anywhere.
 */
import type { CameraState, PlanStage, StageObject } from '@/lib/api/types';
import { add, rotate, sub } from '@/lib/vec';
import { isSimulated } from '../state/plan';
import { drawText, SANS } from '../views/pane';
import { drawStill, releaseStills } from '../views/still';
import { blendStages, HOLD_SECONDS, MOVE_SECONDS, openingCamera } from './player';

export interface VideoSpec {
  /** One full turn of a step, or all steps one after the other */
  kind: 'turn' | 'plan';
  stages: PlanStage[];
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
interface Frame { stage: PlanStage; objects?: StageObject[]; camera: CameraState | null; title: string; marks: boolean }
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

/** What is shown at a moment of the video. */
export function frameAt(spec: VideoSpec, seconds: number): Frame {
  const { stages } = spec;
  const name = (i: number) => `${i + 1}  ${stages[i].name}`;
  if (spec.kind === 'turn') {
    return { stage: stages[0], camera: spec.camera && turntable(spec.camera, (seconds / spec.seconds) * Math.PI * 2), title: stages[0].name, marks: spec.marks };
  }
  const opening = openingCamera(stages) ?? spec.camera;
  const cycle = HOLD_SECONDS + MOVE_SECONDS;
  const at = seconds * spec.speed;
  const i = Math.min(stages.length - 1, Math.floor(at / cycle));
  const t = i === stages.length - 1 ? 0 : (at - i * cycle - HOLD_SECONDS) / MOVE_SECONDS;
  if (t <= 0) return { stage: stages[i], camera: stages[i].camera ?? opening, title: name(i), marks: spec.marks };
  const { objects, camera } = blendStages(stages[i], stages[i + 1], ease(t), opening);
  // Lines and labels belong to a step; between two of them they would point at nothing.
  const near = t < 0.5 ? i : i + 1;
  return { stage: { ...stages[near], trajectories: spec.marks ? stages[near].trajectories : [] }, objects, camera, title: name(near), marks: false };
}

export const showsSimulation = (stage: PlanStage): boolean => stage.objects.some((o) => o.visible && isSimulated(o));

/** Every exported picture says what it is, also when it is passed on without its file name. */
export function drawCaption(ctx: CanvasRenderingContext2D, width: number, height: number, title: string, simulated: boolean): void {
  const unit = Math.max(1, height / 720);
  ctx.save();
  ctx.scale(unit, unit);
  const w = width / unit;
  const h = height / unit;
  if (title) drawText(ctx, title, 24, 38, { font: `600 20px ${SANS}` });
  drawText(ctx, `${simulated ? 'Simulated surgical plan' : 'Reconstruction from medical images'}. Research and education only.`, w - 20, h - 12, { font: `13px ${SANS}`, align: 'right' });
  ctx.restore();
}

export async function recordVideo(spec: VideoSpec, onProgress: (fraction: number) => void, signal: AbortSignal): Promise<{ blob: Blob; extension: 'mp4' | 'webm' }> {
  if (!('VideoEncoder' in window)) throw new Error('This browser cannot encode video. Current versions of Chrome, Edge, Safari and Firefox can.');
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
      const frame = frameAt(spec, i / FPS);
      drawStill(ctx, { ...frame, width: spec.width, height: spec.height, background: spec.background });
      drawCaption(ctx, spec.width, spec.height, frame.title, showsSimulation(frame.stage));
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
