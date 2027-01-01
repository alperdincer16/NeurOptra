/** Settings of the tools. Kept while the workstation is open; none of it is patient data. */
import { create } from 'zustand';
import type { Series, Trajectory } from '@/lib/api/types';
import type { SculptBrush, SelectionMode } from '@/lib/geometry/contract';

export interface ToolOptions {
  brush: {
    diameterMm: number;
    /** A disc on the slice, or a ball across slices */
    shape: 'disc' | 'ball';
    /** Only voxels whose value lies in the range set for the image of the mask: see `valueRange` */
    limit: boolean;
    /** By image. What is a range of one image says nothing about another. */
    ranges: Record<string, { low: number; high: number }>;
    /** Not over voxels that belong to another visible segmentation */
    protect: boolean;
  };
  grow: { /** Share of the range of an image, for values without a unit */ tolerance: number; /** For a CT */ toleranceHu: number; radiusMm: number; flat: boolean };
  select: { mode: 'object' | SelectionMode; method: 'brush' | 'lasso' | 'polygon' | 'box' | 'connected'; radiusMm: number; visibleOnly: boolean };
  sculpt: Omit<SculptBrush, 'invert'> & { invert: boolean; selectedOnly: boolean };
  cut: {
    method: 'plane' | 'freehand' | 'box' | 'sphere' | 'cylinder';
    /** What happens with the two parts */
    result: 'remove' | 'separate';
    keep: 'a' | 'b';
    sizeMm: [number, number, number];
  };
  erase: { radiusMm: number };
  transform: { target: 'object' | 'selection'; pivot: 'center' | 'cursor'; space: 'anatomical' | 'object'; falloffMm: number };
  incision: {
    preset: 'free' | 'linear' | 'curvilinear' | 's-shape' | 'c-shape' | 'question-mark' | 'pterional' | 'bicoronal' | 'midline' | 'retrosigmoid';
    sizeMm: number;
    rotationDeg: number;
    mirrored: boolean;
    widthMm: number;
    action: 'incise' | 'flap';
    /** An incision that is only cut: how far it is held open. Null: as far as suits the shape */
    spreadMm: number | null;
    /** One layer with the temporalis */
    withMuscle: boolean;
    angleDeg: number;
    bendRadiusMm: number;
  };
  muscle: {
    /** The line is the base of a flap, or a cut of its own */
    action: 'detach' | 'cut';
    technique: 'submuscular' | 'subfascial' | 'interfascial';
    layerMm: number;
    angleDeg: number;
    bendRadiusMm: number;
    widthMm: number;
    spreadMm: number;
  };
  craniotomy: {
    shape: 'free' | 'circle' | 'ellipse' | 'rounded' | 'burr';
    widthMm: number;
    heightMm: number;
    rotationDeg: number;
    kerfMm: number;
    burrHoles: number;
    burrDiameterMm: number;
    maxDepthMm: number;
    flap: 'lift' | 'remove' | 'in-place';
    liftMm: number;
  };
  dura: { shape: 'free' | 'c-shape' | 'straight' | 'cruciate' | 'circle'; sizeMm: number; /** Of a straight opening, from hinge to hinge */ widthMm: number; rotationDeg: number; angleDeg: number; bendRadiusMm: number };
  laminectomy: { kind: 'laminectomy' | 'hemilaminectomy' | 'laminotomy' | 'laminoplasty' | 'facetectomy'; side: 'left' | 'right'; widthMm: number; heightMm: number; depthMm: number; openDeg: number; /** Also cuts neighboring levels inside the box */ neighbors: boolean };
  drill: { burr: 'round' | 'matchhead' | 'cylinder'; diameterMm: number; /** Below the original surface; 0 = no limit */ depthMm: number; targets: 'bone' | 'selected'; step: string };
  corridor: { shape: 'cylinder' | 'cone'; entryMm: number; targetMm: number; method: 'corticectomy' | 'retraction'; channelMm: number; influence: number };
  resect: { method: 'aspirate' | 'debulk' | 'complete' | 'exposed'; diameterMm: number; rimMm: number; targets: 'tumor' | 'selected' };
  trajectory: { purpose: Trajectory['purpose']; viewScope: 'microscope' | 'endoscope'; workingMm: number; fieldMm: number; depthMm: number; scopeAngle: number; scopeRotation: number };
  screw: { diameterMm: number; lengthMm: number };
  electrode: { contacts: number; contactMm: number; spacingMm: number; diameterMm: number };
}
export const DEFAULTS: ToolOptions = {
  brush: { diameterMm: 8, shape: 'disc', limit: false, ranges: {}, protect: false },
  grow: { tolerance: 0.12, toleranceHu: 50, radiusMm: 40, flat: false },
  select: { mode: 'object', method: 'brush', radiusMm: 5, visibleOnly: true },
  sculpt: { tool: 'draw', radiusMm: 8, strength: 0.5, falloff: 'smooth', invert: false, maxDepthMm: 0, selectedOnly: false },
  cut: { method: 'plane', result: 'remove', keep: 'a', sizeMm: [30, 30, 30] },
  erase: { radiusMm: 4 },
  transform: { target: 'object', pivot: 'center', space: 'anatomical', falloffMm: 0 },
  incision: { preset: 'c-shape', sizeMm: 100, rotationDeg: 0, mirrored: false, widthMm: 1.5, action: 'flap', spreadMm: null, withMuscle: false, angleDeg: 110, bendRadiusMm: 14 },
  muscle: { action: 'detach', technique: 'submuscular', layerMm: 3, angleDeg: 80, bendRadiusMm: 12, widthMm: 1.5, spreadMm: 0 },
  craniotomy: { shape: 'rounded', widthMm: 60, heightMm: 50, rotationDeg: 0, kerfMm: 2, burrHoles: 2, burrDiameterMm: 12, maxDepthMm: 25, flap: 'lift', liftMm: 45 },
  dura: { shape: 'c-shape', sizeMm: 40, widthMm: 24, rotationDeg: 0, angleDeg: 130, bendRadiusMm: 4 },
  laminectomy: { kind: 'laminectomy', side: 'left', widthMm: 22, heightMm: 26, depthMm: 45, openDeg: 45, neighbors: false },
  drill: { burr: 'round', diameterMm: 5, depthMm: 0, targets: 'bone', step: '' },
  corridor: { shape: 'cylinder', entryMm: 18, targetMm: 14, method: 'corticectomy', channelMm: 2, influence: 3 },
  resect: { method: 'aspirate', diameterMm: 8, rimMm: 3, targets: 'tumor' },
  trajectory: { purpose: 'surgical', viewScope: 'microscope', workingMm: 300, fieldMm: 60, depthMm: 40, scopeAngle: 0, scopeRotation: 0 },
  screw: { diameterMm: 6.5, lengthMm: 45 },
  electrode: { contacts: 4, contactMm: 1.5, spacingMm: 0.5, diameterMm: 1.27 },
};

/** A way to dissect the muscle, with a thickness of the layer to begin with. Routine images do not show how thick it is. */
export const technique = (key: ToolOptions['muscle']['technique']): Partial<ToolOptions['muscle']> => ({ technique: key, ...(key !== 'submuscular' && { layerMm: key === 'interfascial' ? 2 : 3 }) });

/** What suits a spinal case better. */
export const SPINAL_DEFAULTS = {
  dura: { ...DEFAULTS.dura, shape: 'straight', sizeMm: 30, widthMm: 9, bendRadiusMm: 1 },
} satisfies Partial<ToolOptions>;

export const useOptions = create<ToolOptions>(() => DEFAULTS);
export const options = (): ToolOptions => useOptions.getState();
export function setOptions<K extends keyof ToolOptions>(key: K, change: Partial<ToolOptions[K]>): void {
  useOptions.setState((s) => ({ [key]: { ...s[key], ...change } }) as Pick<ToolOptions, K>);
}
/** The values the brush, the contour and the polygon are limited to on an image: those set for it, or else from its middle value to its brightest ones. */
export const valueRange = (series: Pick<Series, 'id' | 'intensity'>): { low: number; high: number } =>
  options().brush.ranges[series.id] ?? { low: series.intensity.p50, high: series.intensity.p99 };
/** How far the values of a region may lie from the one that was clicked. A CT has the same scale in every image, so there it is given in HU. */
export const growTolerance = ({ unit, intensity }: Pick<Series, 'unit' | 'intensity'>): number =>
  unit === 'HU' ? options().grow.toleranceHu : (intensity.p99 - intensity.p01) * options().grow.tolerance;
/** The decimals that the values of an image need to be told apart: to a part in 200 of their range, or finer */
export const valueDecimals = ({ intensity: { min, max } }: Pick<Series, 'intensity'>): number => Math.max(0, Math.floor(Math.log10(200 / (max - min || 20))) + 1);
