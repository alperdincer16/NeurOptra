/**
 * Names of structures in the 3D view, as in an atlas: beside the model, each with a line to a place on its surface that can
 * be seen. Finding these places takes rays through the whole scene, so they are looked for once the view rests. While it
 * turns, the lines stay with the places found last.
 */
import type { CameraState, StageObject, Vec3 } from '@/lib/api/types';
import { transformPoint } from '@/lib/vec';
import type { ViewProjection } from '../engine/camera';
import { raycast, type SceneItem, type VolumeRendering } from '../engine/scene-renderer';
import { veilAlong } from '../engine/transfer';
import { findMesh } from '../state/case';
import { isEstimated } from '../state/kept';
import { isSimulated } from '../state/plan';
import { view } from '../state/view';
import { SANS, type Label } from './pane';

type Spot = { x: number; y: number };
/** What the names need of a 3D pane */
export interface NamedPane {
  width: number;
  height: number;
  /** Neither the camera nor a surface is being moved */
  resting: boolean;
  source: { camera?: CameraState | null } | null;
  items(): SceneItem[];
  /** The structures as the pane shows them */
  objects(): StageObject[];
  /** The images drawn in the scene, which can hide what lies in them */
  volume(): VolumeRendering | null;
}

/** The name of a structure as it is written in the view. What is only estimated says so, and so does what a step has made or changed. */
export function nameOf(id: string, shown?: StageObject): string | null {
  const mesh = findMesh(id);
  if (!mesh) return null;
  return [mesh.name, isEstimated(id, shown) && 'estimated', shown && isSimulated(shown) && 'simulated'].filter(Boolean).join(', ');
}

// ----------------------------------------------------------------- places

/** How much of a structure has to be seen through the ones in front of it, and how solid it has to be itself */
const [THROUGH, VISIBLE] = [0.25, 0.05];
/** Structures smaller than this on screen, in pixels, get no name. */
const SMALLEST = 5;
const [SAMPLES, NEAREST, SPREAD] = [96, 8, 16];

/**
 * A place on a structure that is in view, as close as possible to the middle of what the pane shows of it. Where several
 * lie over each other like veils, it is a place where the structure itself makes up more of the picture than any other.
 */
export function placeInView(item: SceneItem, scene: SceneItem[], projection: ViewProjection, width: number, height: number, volume: VolumeRendering | null = null): { at: Vec3; size: number } | null {
  const { positions } = item.mesh.data;
  const count = positions.length / 3;
  const step = Math.max(1, Math.floor(count / SAMPLES));
  const spots: Spot[] = [];
  for (let v = 0; v < count; v += step) {
    const spot = projection.project(transformPoint(item.matrix, [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]]));
    if (spot.visible) spots.push(spot);
  }
  const inside = (value: number, size: number) => Math.max(0, Math.min(size, value));
  const range = (values: number[]) => (values.length ? [Math.min(...values), Math.max(...values)] : [0, 0]);
  const [left, right] = range(spots.map((s) => inside(s.x, width)));
  const [top, bottom] = range(spots.map((s) => inside(s.y, height)));
  const size = Math.hypot(right - left, bottom - top);
  if (size < SMALLEST) return null;
  const middle = { x: (left + right) / 2, y: (top + bottom) / 2 };
  const nearest = spots
    .filter((s) => s.x >= 0 && s.y >= 0 && s.x <= width && s.y <= height)
    .sort((a, b) => Math.hypot(a.x - middle.x, a.y - middle.y) - Math.hypot(b.x - middle.x, b.y - middle.y));
  const rest = nearest.slice(NEAREST);
  const tried = [middle, ...nearest.slice(0, NEAREST), ...rest.filter((_, i) => i % Math.max(1, Math.ceil(rest.length / SPREAD)) === 0)];
  const opacity = new Map(scene.map((other) => [other.id, other.opacity]));
  let best: { at: Vec3; clear: number } | null = null;
  for (const { x, y } of tried) {
    const ray = projection.rayAt(x, y);
    const passed = new Set<string>();
    let [through, others] = [1, 0];
    let own: { at: Vec3; share: number } | null = null;
    for (const hit of raycast(scene, ray.origin, ray.direction)) {
      // Of a closed surface both walls are hit; it is drawn as one veil.
      if (passed.has(hit.id)) continue;
      passed.add(hit.id);
      const reaches = through * (volume ? veilAlong(volume, ray.origin, ray.direction, hit.distance).passing : 1);
      const share = reaches * opacity.get(hit.id)!;
      if (hit.id !== item.id) others = Math.max(others, share);
      else if (reaches < THROUGH) break;
      else own = { at: hit.point, share };
      through *= 1 - opacity.get(hit.id)!;
      if (through < (own?.share ?? THROUGH)) break;
    }
    if (!own) continue;
    const clear = own.share / Math.max(others, 1e-6);
    if (clear >= 1) return { at: own.at, size };
    if (!best || clear > best.clear) best = { at: own.at, clear };
  }
  return best && { at: best.at, size };
}

interface Place { id: string; at: Vec3; size: number }
interface Found { camera: CameraState; seen: unknown[]; places: Place[] }
const last = new WeakMap<NamedPane, Found>();
const same = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((value, i) => value === b[i]);

/** The structures that are named: all of them, or the selected one while no tool is in use. */
function named(pane: NamedPane, items: SceneItem[]): SceneItem[] {
  const { names, selectedMesh, tool } = view();
  if (names === 'all') return items.filter((item) => item.opacity > VISIBLE);
  return names === 'selected' && !pane.source && tool === 'navigate' ? items.filter((item) => item.id === selectedMesh) : [];
}

function placesIn(pane: NamedPane, projection: ViewProjection): Place[] {
  const items = pane.items();
  const wanted = named(pane, items);
  if (!wanted.length) return [];
  const before = last.get(pane);
  const volume = pane.volume();
  const seen = [pane.width, pane.height, wanted.length, ...items.flatMap((item) => [item.id, item.mesh, item.matrix, item.opacity, ...item.clips]), wanted[0].id, ...(volume ? [volume.image, volume.transfer, volume.density, ...volume.clips] : [])];
  if (before && (!pane.resting || (before.camera === projection.state && same(before.seen, seen)))) return before.places.filter((place) => wanted.some((item) => item.id === place.id));
  if (!pane.resting) return [];
  const places = wanted.flatMap((item): Place[] => {
    const place = placeInView(item, items, projection, pane.width, pane.height, volume);
    return place ? [{ id: item.id, ...place }] : [];
  });
  last.set(pane, { camera: projection.state, seen, places });
  return places;
}

// ----------------------------------------------------------------- layout

const ROW = 21;
const GAP = 16;
/** Room for the name of the step above, and for the letters of the orientation marker below on the left */
const MARGIN = { side: 6, top: 36, left: 96, right: 14 };

export interface Written { width: number; size: number; at: Spot }
/**
 * Puts names in two columns beside the model, each in the order of the places that they point at, so that no line crosses
 * another in its column. Where the pane is too small for all of them, the smallest structures go without: null.
 */
export function besideModel(names: Written[], model: { left: number; right: number }, width: number, height: number): (Spot | null)[] {
  const out: (Spot | null)[] = names.map(() => null);
  const rows = { left: 0, right: 0 };
  const room = (side: 'left' | 'right') => Math.max(0, Math.floor((height - MARGIN.top - MARGIN[side]) / ROW));
  const columns: Record<'left' | 'right', number[]> = { left: [], right: [] };
  const [low, high] = [Math.max(0, model.left), Math.min(width, model.right)];
  const middle = (low + high) / 2;
  const near = (high - low) / 10;
  const order = names.map((_, i) => i).sort((a, b) => names[b].size - names[a].size);
  for (const i of order) {
    // What lies in the middle goes where there is more room, the rest to its own side: a line across the whole model hides what it is about.
    const off = names[i].at.x - middle;
    const wanted = Math.abs(off) > near ? (off < 0 ? 'left' : 'right') : rows.left < rows.right ? 'left' : 'right';
    const side = rows[wanted] < room(wanted) ? wanted : wanted === 'left' ? 'right' : 'left';
    if (rows[side] >= room(side)) continue;
    rows[side]++;
    columns[side].push(i);
  }
  for (const side of ['left', 'right'] as const) {
    const column = columns[side].sort((a, b) => names[a].at.y - names[b].at.y);
    const lowest = height - MARGIN[side];
    const y: number[] = [];
    for (const i of column) y.push(Math.max(names[i].at.y, MARGIN.top + ROW / 2, (y.at(-1) ?? -Infinity) + ROW));
    for (let k = y.length - 1, limit = lowest - ROW / 2; k >= 0; k--, limit = y[k + 1] - ROW) y[k] = Math.min(y[k], limit);
    column.forEach((i, k) => {
      const half = names[i].width / 2;
      const x = side === 'left' ? Math.max(MARGIN.side + half, model.left - GAP - half) : Math.min(width - MARGIN.side - half, model.right + GAP + half);
      out[i] = { x, y: y[k] };
    });
  }
  return out;
}

/** A text no wider than this, cut off at its end */
function shortened(ctx: CanvasRenderingContext2D, text: string, widest: number): string {
  if (ctx.measureText(text).width <= widest) return text;
  let length = text.length - 1;
  while (length > 3 && ctx.measureText(`${text.slice(0, length)}…`).width > widest) length--;
  return `${text.slice(0, length).trimEnd()}…`;
}

/** The structures whose names a pane shows now */
const written = new WeakMap<NamedPane, Set<string>>();
export const isNamed = (pane: NamedPane, id: string): boolean => written.get(pane)?.has(id) ?? false;

/** The names to be drawn in a pane, together with its other labels. */
export function nameLabels(ctx: CanvasRenderingContext2D, pane: NamedPane, projection: ViewProjection): Label[] {
  const places = placesIn(pane, projection);
  written.set(pane, new Set());
  if (!places.length) return [];
  const items = new Map(pane.items().map((item) => [item.id, item]));
  const objects = new Map(pane.objects().map((object) => [object.mesh_id, object]));
  ctx.font = `500 11px ${SANS}`;
  const names = places.flatMap((place) => {
    const at = projection.project(place.at);
    const text = nameOf(place.id, objects.get(place.id));
    if (!text || !at.visible || at.x < 0 || at.y < 0 || at.x > pane.width || at.y > pane.height) return [];
    const short = shortened(ctx, text, pane.width * 0.4);
    return [{ id: place.id, text: short, width: ctx.measureText(short).width + 10, size: place.size, at: { x: at.x, y: at.y }, color: items.get(place.id)!.color }];
  });
  const across = [...items.values()].flatMap(({ mesh, matrix }) => {
    const { support } = mesh.prepared;
    return Array.from({ length: support.length / 3 }, (_, i) => projection.project(transformPoint(matrix, [support[i * 3], support[i * 3 + 1], support[i * 3 + 2]]))).filter((p) => p.visible).map((p) => p.x);
  });
  const spots = besideModel(names, { left: Math.min(...across), right: Math.max(...across) }, pane.width, pane.height);
  return names.flatMap(({ id, text, color, at }, i): Label[] => {
    const spot = spots[i];
    if (!spot) return [];
    written.get(pane)!.add(id);
    return [{ text, color, at, ...spot, lead: true }];
  });
}
