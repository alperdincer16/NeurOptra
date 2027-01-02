/** Tools that take tissue away where they are held: drill and aspirator; and placing corridors and spinal openings. */
import { toast } from '@/components/ui';
import type { StageObject, Vec3 } from '@/lib/api/types';
import type { ToolSolid } from '@/lib/geometry/contract';
import type { MeshData } from '@/lib/geometry/mesh';
import { segmentDistance } from '@/lib/geometry/segments';
import { solidIntervals } from '@/lib/surgery/chart';
import { beside, BRIDGE_MM, cornersOf, firstWall, limitedBite, reachBelow, throughCapsule, type Bite } from '@/lib/surgery/depth';
import { along, dist, dot, frameMatrix, multiply, normalize, scale, sub, transformPoint } from '@/lib/vec';
import { aimAt, live } from '../engine/live';
import type { Capsule, HalfSpace, PickHit } from '../engine/scene-renderer';
import { session } from '../session';
import { applyBox, applyCorridor, clearAccess, corridorPath, placeBox, setBox, showCorridor, useSpineBox } from '../state/access';
import { tissueOf, type Tissue } from '../state/anatomy';
import { findMesh, useCase } from '../state/case';
import { carve, drop, finish, isCarving, notStoredOn, rest } from '../state/carving';
import { drillReference, referenceSurface } from '../state/drill-reference';
import { sayLocked } from '../state/edit';
import { currentStage, stageObjectOf } from '../state/plan';
import { layersAbove } from '../state/outline';
import { boxMatrix, objectsOf, removalStep, unpackTools, type CarveParams } from '../state/surgery';
import { options, setOptions } from '../state/tool-options';
import { setView, useView, view } from '../state/view';
import { drawDot } from '../views/pane';
import { redrawOverlays } from '../views/panes';
import type { ScenePane } from '../views/scene-pane';
import { drawGizmo, GizmoDrag, handleAt, sliceView, viewOf, type GizmoFrame } from './gizmo';
import { registerTool, type ScenePointer, type Tool, type ToolPointer } from './types';

// ------------------------------------------------------------- held in hand

interface Contact { point: Vec3; normal: Vec3; meshId: string; /** Distance from the viewer */ at: number }
/**
 * What the tool touches: the first tissue on the line of sight that is still there, taking into
 * account what has been removed since the shown surface was computed.
 */
function contact(pane: ScenePane, x: number, y: number, targets: string[]): Contact | null {
  const ray = pane.projection().rayAt(x, y);
  let best: Contact | null = null;
  for (const meshId of targets) {
    const hits = pane.pickAll(x, y, [meshId]);
    const removed = live.objects.get(meshId)?.carve ?? [];
    for (let i = 0; i < hits.length; i++) {
      if (hits[i].back) continue;
      const leaves = leavesAt(hits, i);
      let at = hits[i].distance;
      let normal = hits[i].normal;
      // A line that has left a hole does not enter it again.
      for (let holes = removed.length; holes > 0; holes--) {
        const p = along(ray.origin, ray.direction, at + 1e-3);
        const hole = removed.find((c) => dist(p, onAxis(c, p)) < c.radius);
        if (!hole) break;
        at = (throughCapsule(hole, ray.origin, ray.direction)?.[1] ?? at) + 1e-3;
        const q = along(ray.origin, ray.direction, at);
        normal = normalize(sub(onAxis(hole, q), q));
      }
      if (at >= leaves) continue;
      if (!best || at < best.at) best = { at, point: along(ray.origin, ray.direction, at), normal, meshId };
      break;
    }
  }
  return best;
}
/** Where a line that meets a surface comes out of it. Parts that overlap have walls inside of each other. */
function leavesAt(hits: PickHit[], first: number): number {
  let inside = 0;
  for (let i = first; i < hits.length; i++) {
    inside += hits[i].back ? -1 : 1;
    if (!inside) return hits[i].distance;
  }
  return Infinity;
}
function onAxis({ a, b }: Capsule, p: Vec3): Vec3 {
  const ab = sub(b, a);
  return along(a, ab, Math.min(1, Math.max(0, dot(sub(p, a), ab) / Math.max(dot(ab, ab), 1e-9))));
}
type Range = [from: number, to: number];
interface Found { surface: MeshData; /** What earlier presses have taken out of it and is not stored yet */ holes: Capsule[]; clips: readonly { normal: Vec3; constant: number }[] }
interface Held {
  p: ToolPointer;
  last: Vec3 | null;
  /** The wall that the last bite was made in, by distance from the viewer, and where the pointer was */
  wall: { range: Range; x: number; y: number } | null;
  /** What the press of the aspirator began on */
  found: Found[] | null;
  timer: ReturnType<typeof setInterval>;
}
interface Handpiece { id: 'drill' | 'resect'; meant(): StageObject[]; radius(): number; label(meshId: string): string; shape(center: Vec3, last: Vec3 | null, axis: Vec3): ToolSolid; depth(): number; /** Stops when it is through, in the next press as well */ throughStops: boolean; /** What it says on the cut face of a clip plane */ cutFace: 'cutBone' | 'cutTissue'; missing: string }
let held: Held | null = null;
let hovered: ToolPointer | null = null;
const unlocked = (objects: StageObject[]): string[] => objects.filter((o) => !o.locked).map((o) => o.mesh_id);
/** What a tool held in hand is for in this step, locked structures included: the selected structure, or all of a kind. */
export const meantBy = (targets: string, tissue: Tissue): StageObject[] => (targets === 'selected' ? [stageObjectOf(view().selectedMesh ?? '')].flatMap((o) => o ?? []) : objectsOf([tissue]));
/** Says why there is nothing to work on, when that is so. */
function hasNone({ meant, missing }: Handpiece): boolean {
  const objects = meant();
  if (unlocked(objects).length) return false;
  if (objects.length) sayLocked(...objects);
  else toast.info(missing);
  return true;
}
/** What an operation is called: after what the tool is made for, or after the other structure that was chosen for it. */
const named = (meshId: string, verb: string, tissue: Tissue, usual: string): string => {
  const mesh = findMesh(meshId);
  return !mesh || tissueOf(mesh.structure) === tissue ? usual : `${verb} ${mesh.name}`;
};

const DRILL_HINT = 'Hold on the bone to drill; keep still to go deeper. Drag beside it to turn the view. Shift+wheel changes the size.';
const ASPIRATOR_HINT = 'Hold on the tumor to remove it, or choose a method on the right.';
/** Why the tool does not cut where it is held, or that the drill cuts there without the limit that is set */
const LIMIT_HINTS = {
  sight: 'Depth limit reached. The depth is measured along the line of sight, from the surface as it was before drilling.',
  slice: 'The depth limit does not apply on slices. The drill cuts where you hold it.',
  loading: 'Loading the surface from before drilling. The drill starts when it is there.',
  failed: 'The surface of the bone here from before drilling could not be loaded. Without it the drill cannot tell how deep it is or when it is through. Hold it here to try again.',
  through: 'The drill is through here. It does not go on behind a gap. To drill what lies there, add a step first.',
  apart: 'What lies here is behind a gap. Let go and press again to drill it.',
  behind: 'What lies here is behind a gap. Let go and press again to remove it.',
  cutBone: 'A clip plane cuts the bone here. Turn it off or move it to drill at this place.',
  cutTissue: 'A clip plane cuts the tissue here. Turn it off or move it to remove tissue at this place.',
  unready: 'The surface is still loading. The tool starts when it is there.',
  absent: 'The surface could not be loaded, so nothing can be removed from it.',
};
let said: keyof typeof LIMIT_HINTS | null = null;
function say(about: keyof typeof LIMIT_HINTS | null): void {
  if (about === said) return;
  said = about;
  setView({ hint: about ? LIMIT_HINTS[about] : view().tool === 'resect' ? ASPIRATOR_HINT : DRILL_HINT });
}

/** The structures whose shown surface is not in memory, and how far that is. It is fetched: a stroke before would be seen, but leave nothing behind. */
function notReady(targets: string[]): Map<string, 'loading' | 'failed'> {
  const { meshes } = session();
  return new Map(currentStage().objects.flatMap(({ mesh_id, version_id, transform }) => {
    if (!targets.includes(mesh_id) || meshes.exact(version_id)) return [];
    const surface = referenceSurface({ versionId: version_id, transform, resumed: false });
    return typeof surface === 'string' ? [[mesh_id, surface] as const] : [];
  }));
}

/**
 * The structures as they were when drilling began on them in this step: the depth limit is a
 * depth below those surfaces. The surface a step shows will not do, since the pit that the drill
 * has made is part of it as soon as the hand rests.
 */
function surfacesBeforeDrilling(targets: string[]): { known: { meshId: string; surface: MeshData }[]; loading: boolean; failed: string[] } {
  const stage = currentStage();
  const known: { meshId: string; surface: MeshData }[] = [];
  const failed: string[] = [];
  let loading = false;
  for (const meshId of targets) {
    const reference = drillReference(stage, meshId);
    if (!reference) continue;
    const surface = referenceSurface(reference);
    if (typeof surface !== 'string') known.push({ meshId, surface });
    else if (surface === 'failed') failed.push(meshId);
    else loading = true;
  }
  return { known, loading, failed };
}
/** Whether a stroke of this step has gone through a line on a bone. */
function drilledAlong(meshId: string, from: Vec3, to: Vec3): boolean {
  const strokes = currentStage().operations.flatMap(({ type, params, changes }) => (type === 'carve' && changes.some((c) => c.mesh_id === meshId) ? unpackTools((params as unknown as CarveParams).strokes) : []));
  return strokes.some((t) => 'a' in t && segmentDistance(Float64Array.of(...from, ...to), 0, 3, Float32Array.of(...t.a, ...t.b), 0, 3, new Float64Array(6)) < (t.kind === 'frustum' ? t.radiusA : t.radius) ** 2);
}

type Before = ReturnType<typeof surfacesBeforeDrilling>['known'];
/** Pixels between the places that are looked at on the way of the pointer, and how many there are at most */
const WAY_PX = 4;
const WAY_PLACES = 64;
/** The shown surface can be a little off the exact one */
const WALL_SLACK_MM = 0.5;
/** Where a line comes out of what a clip plane hides, by distance from its start. Along the plane it stays on the side where it starts. */
function shownFrom({ normal, constant }: HalfSpace, origin: Vec3, direction: Vec3): number {
  const height = dot(normal, origin) + constant;
  const climb = dot(normal, direction);
  return height >= 0 ? 0 : climb > 0 ? -height / climb : Infinity;
}
/** Whether a wall lies behind a gap, seen from the one that this press works on. The way of the pointer is followed, since a surface may slope away. */
function isApart(p: ScenePointer, range: Range, wallAt: (x: number, y: number) => Range | null): boolean {
  if (held!.wall) {
    const { x, y } = held!.wall;
    let end = held!.wall.range[1];
    const places = Math.min(WAY_PLACES, Math.ceil(Math.hypot(p.x - x, p.y - y) / WAY_PX));
    for (let i = 1; i < places; i++) {
      const next = wallAt(x + ((p.x - x) * i) / places, y + ((p.y - y) * i) / places);
      if (next && next[0] <= end + BRIDGE_MM) end = next[1];
    }
    if (range[0] > end + BRIDGE_MM) return true;
  }
  held!.wall = { range, x: p.x, y: p.y };
  return false;
}
/** The structures as they are before a press, each with the clip planes that hide a part of it */
function structuresNow(pane: ScenePane, targets: string[]): Found[] {
  const items = pane.items();
  return currentStage().objects.flatMap(({ mesh_id, version_id, transform }) => {
    const surface = targets.includes(mesh_id) ? referenceSurface({ versionId: version_id, transform, resumed: false }) : 'failed';
    return typeof surface === 'string' ? [] : [{ surface, holes: notStoredOn(mesh_id), clips: items.find((item) => item.id === mesh_id)?.clips ?? [] }];
  });
}
/**
 * Where a clip plane cuts through one of the structures, by distance from the viewer, or null. What is seen there is the
 * inside of the structure: it has no surface that the tool could begin on, or that a depth could be measured from.
 */
function cutFaceAt({ pane, x, y }: ScenePointer, targets: string[]): number | null {
  const { origin, direction } = pane.projection().rayAt(x, y);
  const faces = pane.items().filter(({ id }) => targets.includes(id)).flatMap(({ id, clips }) => {
    const from = Math.max(0, ...clips.map((clip) => shownFrom(clip, origin, direction)));
    // Where the line comes out of one plane, another one can hide it still.
    if (!from || from === Infinity || clips.some(({ normal, constant }) => dot(normal, along(origin, direction, from + 1e-3)) + constant < 0)) return [];
    const left = structuresNow(pane, [id]).flatMap(({ surface, holes }) => beside(solidIntervals(surface, origin, direction), holes, origin, direction));
    return left.some(([near, far]) => near < from && far > from) ? [from] : [];
  });
  return faces.length ? Math.min(...faces) : null;
}
/** Whether what the aspirator touches, at a distance from the viewer, lies behind a gap. Only a gap that this press has found is one: the tool hollows out what it is held on, and thin edges hang over the pit. */
function behindGapFound(p: ScenePointer, at: number, found: Found[]): boolean {
  const wallAt = (x: number, y: number, beyond = 0): Range | null => {
    const { origin, direction } = p.pane.projection().rayAt(x, y);
    const isShown = ({ normal, constant }: Found['clips'][number], ends: Range): boolean => ends.some((t) => dot(normal, along(origin, direction, t)) + constant > 0);
    return firstWall(found.flatMap(({ surface, holes, clips }) => beside(solidIntervals(surface, origin, direction), holes, origin, direction).filter((ends) => ends[1] > beyond && clips.every((clip) => isShown(clip, ends)))));
  };
  return isApart(p, [at, wallAt(p.x, p.y, at)?.[1] ?? at], wallAt);
}
/**
 * Whether what the drill touches, at a distance from the viewer, lies behind a gap: behind the
 * bone that was on the line of sight before drilling, or behind the bone that this press works on.
 * A drill that is through stops. Without this it would go on in whatever comes next on the line,
 * such as the far side of the skull.
 */
function behindGap(p: ScenePointer, at: number, before: Before): 'through' | 'apart' | null {
  const items = p.pane.items();
  const shown = before.flatMap(({ meshId, surface }) => {
    const item = items.find(({ id }) => id === meshId);
    return item ? [{ surface, clips: item.clips }] : [];
  });
  const wallAt = (x: number, y: number): Range | null => {
    const { origin, direction } = p.pane.projection().rayAt(x, y);
    return firstWall(shown.flatMap(({ surface, clips }) => {
      // What a clip plane hides in front is not there for the drill.
      const from = Math.max(0, ...clips.map((clip) => shownFrom(clip, origin, direction)));
      return solidIntervals(surface, origin, direction).filter(([, to]) => to > from);
    }));
  };
  const range = wallAt(p.x, p.y);
  if (!range) return null;
  if (at > range[1] + WALL_SLACK_MM) return 'through';
  return isApart(p, range, wallAt) ? 'apart' : null;
}

/** One bite at the current position of the pointer. */
function bite(tool: Handpiece): void {
  if (!held) return;
  const { p } = held;
  const radius = tool.radius();
  const targets = unlocked(tool.meant());
  const unready = notReady(targets);
  if ([...unready.values()].includes('loading')) return void say('unready');
  let center: Vec3;
  let axis: Vec3;
  /** What the bite cuts. In 3D the drill leaves a bone alone whose surface from before drilling is not there: how deep it gets in it could not be told. */
  let cut = targets;
  let before: Before = [];
  /** How far the bite goes along the tool below what it touches */
  let feed = 0;
  // On a slice the tool is put where the pointer is. Nothing there tells from which side the bone is approached, so there is no depth to limit.
  const limit = p.on === 'slice' ? 0 : tool.depth();
  if (p.on === 'slice') {
    if (unready.size === targets.length) return void say('absent');
    center = p.world;
    axis = scale(p.pane.plane()!.normal, -1);
    if (held.last && dist(center, held.last) < 0.05) return;
  } else {
    const touch = contact(p.pane, p.x, p.y, targets);
    const face = cutFaceAt(p, targets);
    if (face !== null && !(touch && touch.at < face - 0.01)) {
      held.last = null;
      return void say(tool.cutFace);
    }
    if (!touch) return void (held.last = null);
    if (unready.has(touch.meshId)) return void say('absent');
    if (tool.throughStops) {
      const { known, loading, failed } = surfacesBeforeDrilling(targets);
      if (loading) return void say('loading');
      before = known;
      cut = known.map(({ meshId }) => meshId);
      // Nor can it tell whether what it touches lies behind the wall of such a bone that it has drilled through.
      const { origin } = p.pane.projection().rayAt(p.x, p.y);
      if (!cut.includes(touch.meshId) || failed.some((meshId) => p.pane.items().some(({ id }) => id === meshId) && drilledAlong(meshId, origin, touch.point))) return void say('failed');
      const gap = behindGap(p, touch.at, before);
      if (gap) {
        held.last = null;
        return void say(gap);
      }
    } else if (behindGapFound(p, touch.at, (held.found ??= structuresNow(p.pane, targets)))) {
      held.last = null;
      return void say('behind');
    }
    center = along(touch.point, touch.normal, radius - Math.min(radius * 0.5, 1.4));
    axis = p.pane.projection().rayAt(p.x, p.y).direction;
    feed = reachBelow(tool.shape(center, null, axis), axis, touch.point, touch.normal);
  }
  let made: Bite | null = { center, from: held.last && dist(held.last, center) < radius * 3 ? held.last : null };
  if (limit > 0) {
    made = limitedBite((at, from) => tool.shape(at, from, axis), made, axis, feed, limit, before.map(({ surface }) => surface), cornersOf(radius));
    if (!made) {
      held.last = null;
      return void say('sight');
    }
    // On a slope the burr can be at the limit beside the place that it is held on. Drawn back as far, it would make the same bite over and over.
    if (held.last && dist(made.center, held.last) < 0.05) return void say('sight');
  }
  say(p.on === 'slice' && tool.depth() > 0 ? 'slice' : null);
  carve(cut, tool.shape(made.center, made.from, axis), tool.label(targets[0]), removalStep(targets[0]));
  held.last = made.center;
}

const HANDPIECES: Handpiece[] = [
  {
    id: 'drill',
    meant: () => meantBy(options().drill.targets, 'bone'),
    radius: () => options().drill.diameterMm / 2,
    label: (meshId) => named(meshId, 'Drill', 'bone', options().drill.step || 'Drill'),
    depth: () => options().drill.depthMm,
    throughStops: true,
    cutFace: 'cutBone',
    shape(center, last, axis) {
      const { burr, diameterMm } = options().drill;
      const radius = diameterMm / 2;
      if (burr === 'round') return { kind: 'capsule', a: last ?? center, b: center, radius };
      const back = along(center, axis, -diameterMm * 2.4);
      return burr === 'matchhead' ? { kind: 'matchhead', a: back, b: center, radius } : { kind: 'frustum', a: back, b: along(center, axis, radius), radiusA: radius, radiusB: radius };
    },
    missing: 'No bone to drill in this step',
  },
  {
    id: 'resect',
    meant: () => meantBy(options().resect.targets, 'tumor'),
    radius: () => options().resect.diameterMm / 2,
    label: (meshId) => named(meshId, 'Aspirate', 'tumor', 'Aspirate tumor'),
    depth: () => 0,
    throughStops: false,
    cutFace: 'cutTissue',
    shape: (center, last) => ({ kind: 'capsule', a: last ?? center, b: center, radius: options().resect.diameterMm / 2 }),
    missing: 'No tumor in this step',
  },
];

for (const piece of HANDPIECES) {
  const { id } = piece;
  const targets = () => unlocked(piece.meant());
  const works = () => id === 'drill' || options().resect.method === 'aspirate';
  registerTool({
    id,
    works: 'both',
    targets: () => (targets().length ? targets() : null),
    cursor: (p) => (works() && (p.on === 'slice' || p.hit) ? 'none' : 'grab'),
    activate() {
      said = null;
      setView({ hint: id === 'drill' ? DRILL_HINT : ASPIRATOR_HINT });
      hasNone(piece);
      aimAt(() => ({ targets: targets(), above: layersAbove(id === 'drill' ? 'bone' : 'tumor') }));
    },
    deactivate() {
      if (held) clearInterval(held.timer);
      held = null;
      hovered = null;
      said = null;
      aimAt(null);
      void finish();
    },
    down(p) {
      if (!works() || useCase.getState().readOnly) return false;
      if (p.on === '3d' && !p.hit) {
        say(cutFaceAt(p, targets()) === null ? null : piece.cutFace);
        return false;
      }
      if (hasNone(piece)) return;
      held = { p, last: null, wall: null, found: null, timer: setInterval(() => bite(piece), 110) };
      bite(piece);
    },
    move(p) {
      hovered = p;
      if (held) {
        held.p = p;
        bite(piece);
      }
      redrawOverlays();
    },
    up() {
      if (held) clearInterval(held.timer);
      held = null;
      rest();
    },
    hover(p) {
      hovered = p;
      redrawOverlays();
    },
    leave() {
      hovered = null;
      redrawOverlays();
    },
    wheel(_p, delta) {
      const factor = delta > 0 ? 0.9 : 1.11;
      if (id === 'drill') setOptions('drill', { diameterMm: Math.min(16, Math.max(0.5, options().drill.diameterMm * factor)) });
      else setOptions('resect', { diameterMm: Math.min(40, Math.max(1, options().resect.diameterMm * factor)) });
      redrawOverlays();
      return true;
    },
    key(event) {
      if (event.key === 'Escape' && isCarving()) return drop(), true;
      return false;
    },
    drawSlice(ctx, pane) {
      const plane = pane.plane();
      if (!plane || !works()) return;
      if (hovered?.on === 'slice' && hovered.pane === pane) ring(ctx, hovered.x, hovered.y, piece.radius() / plane.mmPerPixel);
    },
    drawScene(ctx, pane) {
      if (!works() || hovered?.on !== '3d' || hovered.pane !== pane || !hovered.hit) return;
      ring(ctx, hovered.x, hovered.y, piece.radius() / pane.projection().mmPerPixel(hovered.hit.point));
    },
  } satisfies Tool);
}
function ring(ctx: CanvasRenderingContext2D, x: number, y: number, radius: number): void {
  ctx.beginPath();
  ctx.arc(x, y, Math.max(2, radius), 0, Math.PI * 2);
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(5,9,16,.6)';
  ctx.stroke();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = held ? '#ff9a7a' : '#ffffff';
  ctx.stroke();
  drawDot(ctx, x, y, '#ffffff', 1.2);
}

// ---------------------------------------------------------------- corridor

registerTool({
  id: 'corridor',
  works: '3d',
  cursor: () => 'grab',
  activate() {
    setView({ hint: corridorPath() ? 'The corridor follows the selected trajectory. Set its size on the right, then apply it.' : 'Place a trajectory first; the corridor follows it.' });
    showCorridor();
  },
  deactivate: clearAccess,
  down: () => false,
  key: (event) => (event.key === 'Enter' ? (void applyCorridor(), true) : false),
});
useView.subscribe((s, b) => s.tool === 'corridor' && s.selectedTrajectory !== b.selectedTrajectory && showCorridor());

// ------------------------------------------------------------------- spine

let drag: { gizmo: GizmoDrag; start: number[] } | null = null;
const frameOf = (): GizmoFrame | null => {
  const { box } = useSpineBox.getState();
  return box && { pivot: box.center, axes: box.axes, names: [['R', 'L'], ['P', 'A'], ['S', 'I']], scalable: true };
};
registerTool({
  id: 'laminectomy',
  works: 'both',
  targets: () => unlocked(objectsOf(['bone'])),
  cursor: (p) => (p.on === '3d' && p.hit ? 'crosshair' : 'grab'),
  activate() {
    setView({ hint: 'Click a lamina or spinous process to place the opening, then adjust it with the handles. Enter removes the bone.' });
    const bones = objectsOf(['bone']);
    if (bones.length && !unlocked(bones).length) sayLocked(...bones);
    aimAt(() => ({ targets: unlocked(objectsOf(['bone'])), above: layersAbove('bone') }));
  },
  deactivate() {
    drag = null;
    aimAt(null);
    clearAccess();
  },
  down(p) {
    if (useCase.getState().readOnly) return false;
    const frame = frameOf();
    const camera = viewOf(p);
    const handle = frame && camera ? handleAt(frame, camera, p, p.touch) : null;
    if (!frame || !camera || !handle) return false;
    drag = { gizmo: new GizmoDrag(frame, camera, handle, p), start: boxMatrix(useSpineBox.getState().box!) };
  },
  click(p: ScenePointer | ToolPointer) {
    const at = p.on === 'slice' ? p.world : p.hit?.point;
    if (at) placeBox(at);
  },
  move(p) {
    if (!drag) return;
    const m = multiply(drag.gizmo.update(p, p.ctrl).matrix, drag.start);
    const size = [0, 4, 8].map((i) => Math.hypot(m[i], m[i + 1], m[i + 2])) as [number, number, number];
    const axes = [0, 4, 8].map((i, k) => [m[i] / size[k], m[i + 1] / size[k], m[i + 2] / size[k]]) as [Vec3, Vec3, Vec3];
    setBox({ center: [m[12], m[13], m[14]], axes, size: size.map((v) => Math.min(120, Math.max(3, v))) as [number, number, number] });
  },
  up() { drag = null; },
  key(event) {
    if (event.key === 'Enter' && useSpineBox.getState().box) return void applyBox(), true;
    if (event.key === 'Escape' && useSpineBox.getState().box) return clearAccess(), redrawOverlays(), true;
    return false;
  },
  drawScene(ctx, pane) {
    const frame = frameOf();
    if (frame) drawGizmo(ctx, frame, pane.projection(), drag?.gizmo.handle ?? null);
  },
  drawSlice(ctx, pane) {
    const frame = frameOf();
    const camera = sliceView(pane);
    const { box } = useSpineBox.getState();
    if (!frame || !camera || !box) return;
    outline(ctx, pane, box);
    drawGizmo(ctx, frame, camera, drag?.gizmo.handle ?? null);
  },
});

/** Section of the box with the slice, so that its size can be judged on the image. */
function outline(ctx: CanvasRenderingContext2D, pane: Parameters<NonNullable<Tool['drawSlice']>>[1], box: { center: Vec3; axes: [Vec3, Vec3, Vec3]; size: [number, number, number] }): void {
  const plane = pane.plane()!;
  const corner = (i: number): Vec3 => transformPoint(frameMatrix(...box.axes, box.center), [((i & 1) - 0.5) * box.size[0], (((i >> 1) & 1) - 0.5) * box.size[1], (((i >> 2) & 1) - 0.5) * box.size[2]]);
  const points: { x: number; y: number }[] = [];
  for (const [a, b] of [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]]) {
    const [p, q] = [pane.toPane(corner(a), plane), pane.toPane(corner(b), plane)];
    if (p.depth > 0 === q.depth > 0) continue;
    const t = p.depth / (p.depth - q.depth);
    points.push({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
  }
  if (points.length < 3) return;
  const [cx, cy] = [points.reduce((s, p) => s + p.x, 0) / points.length, points.reduce((s, p) => s + p.y, 0) / points.length];
  points.sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  ctx.beginPath();
  points.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  ctx.closePath();
  ctx.fillStyle = 'rgba(242,193,78,.16)';
  ctx.fill();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = '#f2c14e';
  ctx.stroke();
}
