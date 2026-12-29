/** Clipping planes of a step. They hide what is in front of them; geometry stays as it is. */
import type { ClipPlane, Vec3 } from '@/lib/api/types';
import { dot, negate, normalize, scale } from '@/lib/vec';
import { cameraAxes } from '../engine/camera';
import { shownScene } from '../views/panes';
import { changeStage, currentStage } from './plan';
import { newId } from './plan-data';
import { sliceAxes, view, type SliceKind } from './view';

export const CLIP_LIMIT = 6;
const NAMES: Record<SliceKind, string> = { axial: 'Axial plane', coronal: 'Coronal plane', sagittal: 'Sagittal plane' };

/** Through the crosshair, hiding the side the viewer looks at. */
export function addClip(kind: SliceKind | 'view'): void {
  const pane = shownScene();
  const forward = pane ? cameraAxes(pane.camera()).forward : ([0, 1, 0] as Vec3);
  let normal = kind === 'view' ? forward : sliceAxes(kind).normal;
  if (dot(normal, forward) < 0) normal = negate(normal);
  normal = normalize(normal);
  const name = kind === 'view' ? 'Facing plane' : NAMES[kind];
  const clip: ClipPlane = { id: newId(), name, normal, constant: -dot(normal, view().cursor), enabled: true, scope: null };
  changeStage(`Add ${name.toLowerCase()}`, (stage) => ({ ...stage, clips: [...stage.clips, clip] }));
}
export const changeClip = (id: string, change: Partial<ClipPlane>, label = 'Move clip plane'): void =>
  changeStage(label, (stage) => ({ ...stage, clips: stage.clips.map((clip) => (clip.id === id ? { ...clip, ...change } : clip)) }), { merge: `clip:${id}:${label}` });
export const flipClip = (clip: ClipPlane): void => changeClip(clip.id, { normal: scale(clip.normal, -1) as Vec3, constant: -clip.constant }, 'Flip clip plane');
export const removeClip = (id: string): void => changeStage('Remove clip plane', (stage) => ({ ...stage, clips: stage.clips.filter((clip) => clip.id !== id) }));

/** Positions along the normal between which a plane cuts anything. */
export function clipRange(clip: ClipPlane): [number, number] {
  const sphere = shownScene()?.sphere();
  if (!sphere) return [-clip.constant - 100, -clip.constant + 100];
  const middle = dot(sphere.center, clip.normal);
  return [middle - sphere.radius, middle + sphere.radius];
}
export const clipCount = (): number => currentStage().clips.length;
