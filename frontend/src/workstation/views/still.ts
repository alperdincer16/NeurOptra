/**
 * Pictures of any step from any side, independent of what is on screen: thumbnails, exported
 * images, report figures and the frames of a video.
 */
import type { CameraState, PlanStage, StageObject } from '@/lib/api/types';
import { session, type Session } from '../session';
import { setPaper } from './pane';
import { scenePanes } from './panes';
import { SCENE_BACKGROUND, ScenePane } from './scene-pane';

export interface Still {
  stage: PlanStage;
  /** Shown instead of the step's own objects, e.g. halfway to the next step */
  objects?: StageObject[];
  /** False leaves the fiber tracts out, as the 3D view does while a structure is isolated */
  tracts?: boolean;
  camera: CameraState | null;
  /** Pixels */
  width: number;
  height: number;
  background?: string;
  /** Labels, measurements and the orientation marker */
  marks?: boolean;
  /** With `marks`: the names of all structures too, if the view shows them */
  names?: boolean;
  /** Fewer triangles, for small pictures */
  coarse?: boolean;
}

/** Labels are laid out for a picture this high and scaled with it. */
const LAYOUT_HEIGHT = 720;

class StillPane extends ScenePane {
  constructor() {
    super(document.createElement('div'));
    scenePanes.delete(this); // never on screen: not redrawn with the others, and not counted as one
  }
  override invalidate(): void {}

  paint(ctx: CanvasRenderingContext2D, still: Still): void {
    const unit = Math.max(1, still.height / LAYOUT_HEIGHT);
    this.width = still.width / unit;
    this.height = still.height / unit;
    this.names = !!still.names;
    this.source = { label: '', stage: still.stage, camera: still.camera, objects: still.objects ?? still.stage.objects, tracts: still.tracts ?? true };
    this.render(still.width, still.height, still);
    session().gpu.present(ctx, still.width, still.height);
    setPaper(ctx.canvas, still.background ?? SCENE_BACKGROUND);
    if (!still.marks) return;
    ctx.save();
    ctx.scale(unit, unit);
    this.drawOverlay(ctx);
    ctx.restore();
  }
}

const panes = new WeakMap<Session, StillPane>();
function stillPane(): StillPane {
  const current = session();
  let pane = panes.get(current);
  if (!pane) {
    pane = new StillPane();
    panes.set(current, pane);
    current.signal.addEventListener('abort', () => panes.get(current)?.dispose(), { once: true });
  }
  return pane;
}

/** Draws with the surfaces that are loaded; the caller makes sure that they are. */
export function drawStill(ctx: CanvasRenderingContext2D, still: Still): void {
  stillPane().paint(ctx, still);
}
export function stillCanvas(still: Still): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = still.width;
  canvas.height = still.height;
  drawStill(canvas.getContext('2d')!, still);
  return canvas;
}
/** Large pictures need large buffers. Gives them back when an export is done. */
export function releaseStills(): void {
  const current = session();
  panes.get(current)?.dispose();
  panes.delete(current);
  current.gpu.trim();
}
