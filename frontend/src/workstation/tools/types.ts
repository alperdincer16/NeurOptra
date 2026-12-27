/** Contract between panes and tools. A tool receives pointer events in world coordinates. */
import type { Vec3 } from '@/lib/api/types';
import type { PickHit } from '../engine/scene-renderer';
import type { PanePointer } from '../views/pane';
import type { ScenePane } from '../views/scene-pane';
import type { SlicePane } from '../views/slice-pane';

export interface SlicePointer extends PanePointer {
  on: 'slice';
  pane: SlicePane;
  /** Point of the slice plane under the pointer */
  world: Vec3;
}
export interface ScenePointer extends PanePointer {
  on: '3d';
  pane: ScenePane;
  /** Nearest visible surface under the pointer that the tool may act on */
  hit: PickHit | null;
}
export type ToolPointer = SlicePointer | ScenePointer;

export interface Tool {
  id: string;
  /** Panes the tool works in; elsewhere the pointer navigates */
  works: 'slice' | '3d' | 'both';
  cursor?: (p: ToolPointer) => string;
  /** Meshes the tool can hit; null = every visible one */
  targets?: () => string[] | null;
  /** Return false to leave the gesture to navigation */
  down?: (p: ToolPointer) => boolean | void;
  move?: (p: ToolPointer, dx: number, dy: number) => void;
  up?: (p: ToolPointer) => void;
  /** Pressed and released in place, when the gesture was left to navigation */
  click?: (p: ToolPointer) => void;
  hover?: (p: ToolPointer) => void;
  leave?: () => void;
  doubleClick?: (p: ToolPointer) => void;
  /** Alt/Shift + wheel, usually brush size. Return true when used. */
  wheel?: (p: ToolPointer, delta: number) => boolean;
  /** Return true when used */
  key?: (event: KeyboardEvent) => boolean;
  drawSlice?: (ctx: CanvasRenderingContext2D, pane: SlicePane) => void;
  drawScene?: (ctx: CanvasRenderingContext2D, pane: ScenePane) => void;
  /** The tool was chosen or left. Leaving must drop unfinished work or commit it. */
  activate?: () => void;
  deactivate?: () => void;
}

const registry = new Map<string, Tool>();
export function registerTool(tool: Tool): Tool {
  registry.set(tool.id, tool);
  return tool;
}
export const toolById = (id: string): Tool | null => registry.get(id) ?? null;
