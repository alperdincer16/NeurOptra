/** The tools a user can choose, for the toolbar, the shortcuts and the help page. */
import {
  Activity, BoxSelect, Brush, CircleDot, Cone, Drill, Eraser, FlipHorizontal2, Hand, LassoSelect, Lasso, MessageSquareText, MousePointer2, Move3d, Pentagon, Pipette, Route,
  Ruler, Scissors, Slice, Spline, Sprout, SunMedium, Syringe, Triangle, Waypoints, Wand2, Bone, type LucideIcon,
} from 'lucide-react';
import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { tissueOf, type Tissue } from '../state/anatomy';
import { useCase, type CaseState } from '../state/case';
import type { Mode } from '../state/view';

export interface ToolInfo {
  id: string;
  label: string;
  /** What it does, for the tooltip */
  description: string;
  icon: LucideIcon;
  shortcut?: string;
  modes: Mode[];
  group: 'view' | 'measure' | 'segment' | 'select' | 'shape' | 'access' | 'remove' | 'plan';
  /** Changes the plan, the model or a mask */
  edits?: boolean;
  /** Offered in cases of this region */
  region?: 'cranial' | 'spinal';
  /** Offered in other regions, too, once the case has such a structure */
  layer?: Tissue;
}

const ALL: Mode[] = ['review', 'segment', 'edit', 'surgery'];

export const TOOLS: ToolInfo[] = [
  { id: 'navigate', label: 'Navigate', description: 'Drag in 3D to turn, click to place the crosshair in all panes. On slices, drag the crosshair.', icon: MousePointer2, shortcut: 'V', modes: ALL, group: 'view' },
  { id: 'pan', label: 'Pan', description: 'Moves the image or the model.', icon: Hand, shortcut: 'H', modes: ALL, group: 'view' },
  { id: 'window', label: 'Window / level', description: 'Drag on a slice: sideways changes contrast, up and down brightness. The right mouse button always does this.', icon: SunMedium, shortcut: 'W', modes: ALL, group: 'view' },

  { id: 'distance', label: 'Distance', description: 'Straight line between two points, on slices or on the model.', icon: Ruler, shortcut: 'D', modes: ALL, group: 'measure', edits: true },
  { id: 'angle', label: 'Angle', description: 'Three points; the second one is the corner.', icon: Triangle, shortcut: 'A', modes: ALL, group: 'measure', edits: true },
  { id: 'path', label: 'Path length', description: 'Click along a curve; double-click to finish. On the model it follows the surface.', icon: Spline, modes: ALL, group: 'measure', edits: true },
  { id: 'area', label: 'Area', description: 'Outline a region: enclosed area on a slice, surface area on the model.', icon: Pentagon, modes: ALL, group: 'measure', edits: true },
  { id: 'probe', label: 'Probe', description: 'Shows the image value and position under the pointer.', icon: Pipette, shortcut: 'I', modes: ALL, group: 'measure' },
  { id: 'annotate', label: 'Note', description: 'Attaches a text to a point.', icon: MessageSquareText, shortcut: 'N', modes: ALL, group: 'measure', edits: true },

  { id: 'brush', label: 'Brush', description: 'Paints voxels into the selected segmentation. Alt+wheel changes the size, Ctrl erases.', icon: Brush, shortcut: 'B', modes: ['segment'], group: 'segment', edits: true },
  { id: 'eraser', label: 'Eraser', description: 'Removes voxels from the selected segmentation.', icon: Eraser, shortcut: 'E', modes: ['segment'], group: 'segment', edits: true },
  { id: 'contour', label: 'Freehand contour', description: 'Draw around a region; the inside is filled on this slice.', icon: Lasso, shortcut: 'C', modes: ['segment'], group: 'segment', edits: true },
  { id: 'polygon', label: 'Polygon', description: 'Click the corners of a region, double-click to fill it.', icon: Waypoints, shortcut: 'G', modes: ['segment'], group: 'segment', edits: true },
  { id: 'grow', label: 'Region growing', description: 'Click a voxel: connected voxels with similar intensity are added.', icon: Sprout, shortcut: 'R', modes: ['segment'], group: 'segment', edits: true },

  { id: 'select', label: 'Select', description: 'Selects whole structures, or vertices, edges and faces by brush, lasso, polygon or box.', icon: LassoSelect, shortcut: 'S', modes: ['edit'], group: 'select' },
  { id: 'sculpt', label: 'Sculpt', description: 'Shapes the surface with a brush: push and pull, inflate, flatten, smooth, grab, pinch.', icon: Wand2, shortcut: 'K', modes: ['edit'], group: 'shape', edits: true },
  { id: 'cut', label: 'Cut', description: 'Cuts the structure with a plane, a freehand line or a shape.', icon: Slice, shortcut: 'X', modes: ['edit'], group: 'shape', edits: true },
  { id: 'erase', label: 'Surface eraser', description: 'Deletes the triangles under the brush. Leaves an open surface; repair closes it.', icon: Eraser, modes: ['edit'], group: 'shape', edits: true },
  { id: 'transform', label: 'Transform', description: 'Moves, turns or scales a structure or the selected region along anatomical axes.', icon: Move3d, shortcut: 'M', modes: ['edit', 'surgery'], group: 'shape', edits: true },

  { id: 'incision', label: 'Skin incision', description: 'Draw or choose an incision, cut it through the scalp and reflect the flap.', icon: Scissors, shortcut: 'S', modes: ['surgery'], group: 'access', edits: true, region: 'cranial', layer: 'skin' },
  { id: 'muscle', label: 'Muscle', description: 'Draw the base of the flap across the muscle; the part above it is detached and reflected. Or cut the muscle along a line.', icon: FlipHorizontal2, shortcut: 'K', modes: ['surgery'], group: 'access', edits: true, region: 'cranial', layer: 'muscle' },
  { id: 'craniotomy', label: 'Craniotomy', description: 'Outline a bone flap, place burr holes and lift the flap.', icon: Bone, shortcut: 'C', modes: ['surgery'], group: 'access', edits: true, region: 'cranial' },
  { id: 'laminectomy', label: 'Laminectomy', description: 'Places a bone removal at a level: laminectomy, laminotomy, laminoplasty or facetectomy.', icon: Bone, modes: ['surgery'], group: 'access', edits: true, region: 'spinal' },
  { id: 'dura', label: 'Dura', description: 'Opens the dura as a flap, with a straight cut or a cruciate one.', icon: BoxSelect, shortcut: 'X', modes: ['surgery'], group: 'access', edits: true },
  { id: 'drill', label: 'Drill', description: 'Removes bone where you hold it, with a burr of the chosen size and shape.', icon: Drill, shortcut: 'B', modes: ['surgery'], group: 'remove', edits: true },
  { id: 'corridor', label: 'Corridor', description: 'Corticectomy or tube along a planned path, with optional retraction.', icon: Cone, shortcut: 'G', modes: ['surgery'], group: 'remove', edits: true },
  { id: 'resect', label: 'Resect', description: 'Aspirator, debulking or complete removal of a tumor, with residual volume and extent of resection.', icon: CircleDot, shortcut: 'R', modes: ['surgery'], group: 'remove', edits: true },
  { id: 'trajectory', label: 'Trajectory', description: 'Place entry and target; the path is checked against the surrounding structures.', icon: Route, shortcut: 'T', modes: ['surgery'], group: 'plan', edits: true },
  { id: 'screw', label: 'Pedicle screw', description: 'Places a screw and checks for a breach of the pedicle and canal.', icon: Syringe, modes: ['surgery'], group: 'plan', edits: true, region: 'spinal' },
  { id: 'electrode', label: 'Electrode', description: 'Places a depth electrode with its contacts.', icon: Activity, shortcut: 'E', modes: ['surgery'], group: 'plan', edits: true, region: 'cranial' },
];
/** The tools of a mode that suit the open case. */
export function toolsFor(mode: Mode, { case: record, meshes }: Pick<CaseState, 'case' | 'meshes'> = useCase.getState()): ToolInfo[] {
  const region = record?.region?.startsWith('spine') ? 'spinal' : 'cranial';
  return TOOLS.filter((t) => t.modes.includes(mode) && (!t.region || t.region === region || (!!t.layer && meshes.some((m) => tissueOf(m.structure) === t.layer))));
}
export function useTools(mode: Mode): ToolInfo[] {
  const { case: record, meshes } = useCase(useShallow((s) => ({ case: s.case, meshes: s.meshes })));
  return useMemo(() => toolsFor(mode, { case: record, meshes }), [mode, record, meshes]);
}
export const toolInfo = (id: string): ToolInfo | undefined => TOOLS.find((tool) => tool.id === id);
export const GROUP_ORDER: ToolInfo['group'][] = ['view', 'segment', 'select', 'shape', 'access', 'remove', 'plan', 'measure'];
