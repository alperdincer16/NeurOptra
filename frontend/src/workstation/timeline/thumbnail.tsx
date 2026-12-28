'use client';
/** Small picture of a step, drawn once nothing else is going on, and again when the step looks different. */
import { useEffect, useRef } from 'react';
import type { CameraState, PlanStage } from '@/lib/api/types';
import { useMeshes } from '../hooks';
import { hasSession } from '../session';
import { useView, type ViewState } from '../state/view';
import { requestSurface } from '../views/scene-pane';
import { drawStill } from '../views/still';

const WIDTH = 264;
const HEIGHT = 160;
/** Safari has no idle callback. */
const whenIdle = (run: () => void): (() => void) => {
  if ('requestIdleCallback' in window) {
    const id = window.requestIdleCallback(run, { timeout: 3000 });
    return () => window.cancelIdleCallback(id);
  }
  const id = setTimeout(run, 50);
  return () => clearTimeout(id);
};

/** What the picture of a step depends on, besides its surfaces: it is drawn again when one of these is another one. */
export const lookOf = ({ objects, clips, trajectories }: PlanStage, camera: CameraState | null, light: ViewState['light']): readonly unknown[] => [objects, clips, trajectories, camera, light];

export function Thumbnail({ stage, camera }: { stage: PlanStage; camera: CameraState | null }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawn = useRef<readonly unknown[]>([]);
  const meshes = useMeshes();
  const { revision } = meshes;
  const light = useView((s) => s.light);
  useEffect(() => {
    const look = lookOf(stage, camera, light);
    if (look.every((part, i) => part === drawn.current[i])) return;
    const shown = stage.objects.filter((o) => o.visible);
    for (const object of shown) if (!meshes.peek(object.version_id)) requestSurface(object);
    // Called again when a surface arrives.
    if (shown.some((o) => !meshes.peek(o.version_id) && !meshes.error(o.version_id))) return;
    let stop: () => void = () => undefined;
    const timer = setTimeout(() => {
      stop = whenIdle(() => {
        const context = canvas.current?.getContext('2d', { alpha: false });
        if (!context || !hasSession()) return;
        drawStill(context, { stage, camera, width: WIDTH, height: HEIGHT, coarse: true });
        drawn.current = look;
      });
    }, 500);
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [meshes, revision, stage, camera, light]);
  return <canvas ref={canvas} width={WIDTH} height={HEIGHT} aria-hidden className="size-full bg-[#0b1220] object-cover" />;
}
