/** How the case is shown: layout, slices, image display and the active tool. Not part of the plan. */
import { create } from 'zustand';
import type { CameraState, Series, Vec3 } from '@/lib/api/types';
import type { VolumeUnit } from '@/lib/format';
import { cross, dot, normalize, rotate } from '@/lib/vec';
import type { LutKey } from '../engine/luts';
import type { Light } from '../engine/shading';
import type { SlabMode } from '../engine/slice-renderer';
import type { TransferKey } from '../engine/transfer';

export type Mode = 'review' | 'segment' | 'edit' | 'surgery';
export type SliceKind = 'axial' | 'coronal' | 'sagittal';
export type PaneKind = SliceKind | '3d';
export const SLICE_KINDS: SliceKind[] = ['axial', 'coronal', 'sagittal'];
export const PLANE_COLORS: Record<SliceKind, string> = { axial: '#f0847c', coronal: '#8fd694', sagittal: '#7fb2f5' };

export type LayoutKey = 'quad' | 'main3d' | 'slices' | 'single' | 'images' | 'stages';
export const LAYOUTS: Record<LayoutKey, { label: string; description: string }> = {
  quad: { label: 'Four panes', description: 'Axial, coronal, sagittal and 3D at the same size' },
  main3d: { label: 'Large 3D', description: '3D with the three slices beside it' },
  slices: { label: 'Slices only', description: 'Axial, coronal and sagittal side by side' },
  single: { label: 'One pane', description: 'The selected pane fills the workspace' },
  images: { label: 'Compare images', description: 'Two series in the same plane, synchronized' },
  stages: { label: 'Compare steps', description: 'Two steps or plans in 3D with one camera' },
};

export interface ImageWindow { center: number; width: number }
export interface Fusion { seriesId: string | null; opacity: number; lut: LutKey; threshold: number | null }
export type OblicuityAxes = [Vec3, Vec3, Vec3];
const STRAIGHT: OblicuityAxes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

/** What the second pane of the comparison layout shows. */
export interface StageRef { planId: string | null; stageId: string }

export interface ViewState {
  mode: Mode;
  layout: LayoutKey;
  /** Pane shown alone in the single layout */
  focused: PaneKind;
  /** Pane last clicked; keyboard commands go there */
  activePane: PaneKind;
  imageOnlyFullscreen: boolean;

  /** Crosshair position in the world */
  cursor: Vec3;
  /** Directions of right, anterior and superior of the slices; tilted for oblique reformats */
  axes: OblicuityAxes;
  /** Middle of each slice pane and its scale in mm per CSS pixel (null = fit) */
  slices: Record<SliceKind, { center: Vec3 | null; mmPerPixel: number | null }>;
  neurological: boolean;
  seriesId: string | null;
  compareSeriesId: string | null;
  comparePlane: SliceKind;
  compareStage: StageRef | null;
  frame: number;
  windows: Record<string, ImageWindow>;
  luts: Record<string, LutKey>;
  smooth: boolean;
  fusion: Fusion;
  slab: { mode: SlabMode; thicknessMm: number };
  masks: { visible: boolean; fill: number; outline: number };
  hiddenMasks: Record<string, boolean>;
  /** Outlines of the 3D surfaces on the slices, to check them against the image */
  contours: 'off' | 'selected' | 'all';
  crosshair: boolean;
  overlayText: boolean;

  camera: CameraState | null;
  planesIn3d: Record<SliceKind, boolean>;
  imageOnCuts: boolean;
  volume: { enabled: boolean; transfer: TransferKey; density: number };
  labels: boolean;
  /** Light on the surfaces in 3D */
  light: Light;
  /** Unit that volumes are written in; the numbers are the same */
  volumeUnit: VolumeUnit;

  tool: string;
  selectedMesh: string | null;
  hoveredMesh: string | null;
  selectedSegmentation: string | null;
  selectedTrajectory: string | null;
  selectedMeasurement: string | null;
  isolated: string[] | null;
  /** Text at the bottom of the workspace: what the active tool expects next */
  hint: string | null;
}

const slice = () => ({ center: null, mmPerPixel: null });
const INITIAL: ViewState = {
  mode: 'review', layout: 'quad', focused: '3d', activePane: '3d', imageOnlyFullscreen: false,
  cursor: [0, 0, 0], axes: STRAIGHT, slices: { axial: slice(), coronal: slice(), sagittal: slice() }, neurological: false,
  seriesId: null, compareSeriesId: null, comparePlane: 'axial', compareStage: null, frame: 0, windows: {}, luts: {}, smooth: true,
  fusion: { seriesId: null, opacity: 0.5, lut: 'hot', threshold: null }, slab: { mode: 'none', thicknessMm: 10 },
  masks: { visible: true, fill: 0.14, outline: 0.9 }, hiddenMasks: {}, contours: 'selected', crosshair: true, overlayText: true,
  camera: null, planesIn3d: { axial: false, coronal: false, sagittal: false }, imageOnCuts: true, volume: { enabled: false, transfer: 'auto', density: 1 }, labels: true,
  light: { brightness: 1, from: 'camera' }, volumeUnit: 'mL',
  tool: 'navigate', selectedMesh: null, hoveredMesh: null, selectedSegmentation: null, selectedTrajectory: null, selectedMeasurement: null, isolated: null, hint: null,
};

export const useView = create<ViewState>(() => INITIAL);
export const view = (): ViewState => useView.getState();
export const setView = (patch: Partial<ViewState>): void => useView.setState(patch);
export const resetView = (): void => useView.setState(INITIAL, true);

export const windowOf = (series: Series): ImageWindow => view().windows[series.id] ?? series.window;
export const setWindow = (seriesId: string, window: ImageWindow): void =>
  useView.setState((s) => ({ windows: { ...s.windows, [seriesId]: { center: window.center, width: Math.max(window.width, 1e-6) } } }));

/** Screen directions of a slice pane. The viewer looks against `normal`. */
export function sliceAxes(kind: SliceKind, state: Pick<ViewState, 'axes' | 'neurological'> = view()): { right: Vec3; up: Vec3; normal: Vec3 } {
  const [r, a, s] = state.axes;
  const flip = state.neurological ? 1 : -1;
  const across: Vec3 = [r[0] * flip, r[1] * flip, r[2] * flip];
  // Radiological: the patient's right is on the left of the screen; sagittal shows anterior on the left.
  const [right, up]: [Vec3, Vec3] = kind === 'axial' ? [across, a] : kind === 'coronal' ? [across, s] : [[-a[0], -a[1], -a[2]], s];
  return { right, up, normal: cross(right, up) };
}

export const isOblique = (axes: OblicuityAxes): boolean => axes.some((axis, i) => dot(axis, STRAIGHT[i]) < 0.99999);
/** Tilts the other two planes around the viewing direction of one pane. */
export function tiltSlices(around: Vec3, angle: number): void {
  const turned = view().axes.map((axis) => normalize(rotate(axis, around, angle))) as OblicuityAxes;
  // Re-orthogonalise, so that errors of many small steps do not add up.
  const x = turned[0];
  const z = normalize(cross(x, turned[1]));
  setView({ axes: [x, normalize(cross(z, x)), z] });
}
export const straightenSlices = (): void => setView({ axes: STRAIGHT });

// ------------------------------------------------------- remembered layout

const PERSISTED = ['layout', 'focused', 'neurological', 'seriesId', 'compareSeriesId', 'smooth', 'windows', 'luts', 'masks', 'hiddenMasks', 'contours', 'crosshair', 'overlayText', 'cursor', 'camera', 'planesIn3d', 'imageOnCuts', 'volume', 'labels', 'light', 'volumeUnit', 'mode', 'slab', 'fusion'] as const;
export type SavedView = Partial<Pick<ViewState, (typeof PERSISTED)[number]>>;
export function savedView(): SavedView {
  const state = view();
  return Object.fromEntries(PERSISTED.map((key) => [key, state[key]])) as SavedView;
}
/** Restores a remembered view; unknown or broken entries are ignored. */
export function restoreView(saved: unknown): void {
  if (!saved || typeof saved !== 'object') return;
  const patch: Record<string, unknown> = {};
  for (const key of PERSISTED) {
    const value = (saved as Record<string, unknown>)[key];
    if (value !== undefined && typeof value === typeof INITIAL[key] || (value === null && INITIAL[key] === null)) patch[key] = value;
    else if (value && typeof value === 'object' && INITIAL[key] === null) patch[key] = value;
    else if (typeof value === 'string' && INITIAL[key] === null) patch[key] = value;
  }
  if (patch.layout && !((patch.layout as string) in LAYOUTS)) delete patch.layout;
  setView(patch as SavedView);
}
