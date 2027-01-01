/** Tools that change surfaces directly: selecting, sculpting, cutting, erasing and transforming. */
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { toast } from '@/components/ui';
import type { Matrix4Elements, StageObject, Vec3 } from '@/lib/api/types';
import { GeometryError, type SculptStroke, type Selection, type SelectionMode, type ToolSolid } from '@/lib/geometry/contract';
import { boundsOf, transformMesh, type MeshData } from '@/lib/geometry/mesh';
import { beginSculpt } from '@/lib/geometry/sculpt';
import { selection as select } from '@/lib/geometry/selection';
import { adoptTopology, topologyOf } from '@/lib/geometry/topology';
import type { Sight } from '@/lib/surgery/sight';
import { add, cross, dist, dot, frameMatrix, IDENTITY, invertAffine, isIdentity, multiply, normalize, perpendicular, scale, sub, transformDirection, transformPoint } from '@/lib/vec';
import { live, setGhost, setLive } from '../engine/live';
import { bvhOf } from '../engine/mesh-prep';
import { boundingSphere, isClipped, LiveSurface, solidMaterial } from '../engine/scene-renderer';
import { shadedGeometry } from '../engine/shapes';
import { session } from '../session';
import { findMesh } from '../state/case';
import { applyCut, cancelCut, previewCut, useCut } from '../state/cut';
import { commitEdit, correctable, currentSelection, editable, elementsObject, inWorld, refreshSelection, sayLocked, selectedVertices, setSelection } from '../state/edit';
import { finalId } from '../state/ids';
import { busy, placeInStep, useBusy, whileStored } from '../state/operations';
import { currentStage, setByHand, stageObjectOf } from '../state/plan';
import { startedOn, type EditStart } from '../state/target';
import { options, setOptions } from '../state/tool-options';
import { setView, view } from '../state/view';
import { drawPlate, strokeLine } from '../views/pane';
import { redrawOverlays, redrawScenes } from '../views/panes';
import type { ScenePane } from '../views/scene-pane';
import { ANATOMICAL, drawGizmo, GizmoDrag, handleAt, objectAxes, sliceView, viewOf, type GizmoFrame, type GizmoView, type Handle } from './gizmo';
import { RegionPreview, transformRegion } from './region';
import { registerTool, type ScenePointer, type ToolPointer } from './types';

/** Tools act on the selected structure; without one, the first click selects what was hit. */
const onlySelected = (): string[] | null => (view().selectedMesh ? [view().selectedMesh!] : null);
type Target = NonNullable<ReturnType<typeof editable>>;
function claim(p: ScenePointer, allowed: () => Target | null = editable): Target | null {
  if (!view().selectedMesh && p.hit) setView({ selectedMesh: p.hit.id });
  return p.hit ? allowed() : null;
}
const localPoint = (object: StageObject, world: Vec3): Vec3 => transformPoint(invertAffine(object.transform), world);

/*
 * Brushes, soft edges and depths are millimeters in the world. A structure that was moved, turned
 * or scaled by hand is therefore worked on where the step shows it, not in its own coordinates.
 */
const shownSurfaces = new WeakMap<MeshData, { transform: Matrix4Elements; mesh: MeshData }>();
/** The surface with its vertices where the step shows them. Vertices, edges and triangles keep their numbers. */
function shownSurface(data: MeshData, transform: Matrix4Elements): MeshData {
  if (isIdentity(transform)) return data;
  const known = shownSurfaces.get(data);
  if (known && known.transform.every((v, i) => v === transform[i])) return known.mesh;
  const mesh: MeshData = { positions: transformMesh(data, transform).positions, indices: data.indices };
  adoptTopology(topologyOf(data), mesh);
  shownSurfaces.set(data, { transform, mesh });
  return mesh;
}
/** A surface where the step shows it, with its shading, for a tool that changes it while the user drags. */
export function worldCopy(data: MeshData, shading: Int16Array, transform: Matrix4Elements): { data: MeshData; shading: Int16Array } {
  if (isIdentity(transform)) return { data, shading: shading.slice() };
  const world = inWorld(data, transform);
  // A matrix that mirrors turns the triangles around; otherwise the connections are the same.
  if (dot(cross([transform[0], transform[1], transform[2]], [transform[4], transform[5], transform[6]]), [transform[8], transform[9], transform[10]]) > 0) adoptTopology(topologyOf(data), world);
  // Normals turn with the transpose of the inverse.
  const m = invertAffine(transform);
  const turned = shading.slice();
  for (let v = 0; v < turned.length; v += 4) {
    const [x, y, z] = [turned[v], turned[v + 1], turned[v + 2]];
    const normal = normalize([m[0] * x + m[1] * y + m[2] * z, m[4] * x + m[5] * y + m[6] * z, m[8] * x + m[9] * y + m[10] * z]);
    for (let c = 0; c < 3; c++) turned[v + c] = normal[c] * 32767;
  }
  return { data: world, shading: turned };
}

/** Circle on the surface under the pointer, facing along the normal. */
function drawBrush(ctx: CanvasRenderingContext2D, pane: ScenePane, hit: { point: Vec3; normal: Vec3 }, radius: number, color: string): void {
  const projection = pane.projection();
  const u = perpendicular(hit.normal);
  const v = cross(hit.normal, u);
  const points = Array.from({ length: 40 }, (_, i) => {
    const a = (i / 40) * Math.PI * 2;
    return projection.project(add(hit.point, add(scale(u, Math.cos(a) * radius), scale(v, Math.sin(a) * radius))));
  });
  strokeLine(ctx, points, color, { closed: true, width: 1.5 });
}
let hovered: ScenePointer | null = null;
const hoverIn3d = (p: ToolPointer) => { hovered = p.on === '3d' ? p : null; redrawOverlays(); };
const leave = () => { hovered = null; redrawOverlays(); };

// ------------------------------------------------------------------- select

let picking: { object: StageObject; data: MeshData; base: Selection | null; collected: Selection | null; how: 'replace' | 'add' | 'subtract' } | null = null;
let region: { pane: ScenePane; points: { x: number; y: number }[]; kind: 'lasso' | 'box' | 'polygon'; how: 'replace' | 'add' | 'subtract' } | null = null;
const modifier = (p: { shift: boolean; alt: boolean }) => (p.alt ? 'subtract' : p.shift ? 'add' : 'replace') as 'replace' | 'add' | 'subtract';

function pickBrush(p: ScenePointer): void {
  if (!picking || !p.hit || p.hit.id !== finalId(picking.object.mesh_id)) return;
  const { mode, radiusMm } = options().select;
  const topology = topologyOf(shownSurface(picking.data, picking.object.transform));
  const found = select.withinSphere(topology, p.hit.face, p.hit.point, radiusMm, mode as SelectionMode);
  picking.collected = picking.collected ? select.combine(picking.collected, found, 'add') : found;
  setSelection(picking.object, picking.base && picking.how !== 'replace' ? select.combine(picking.base, picking.collected, picking.how) : picking.collected);
}
function pickRegion(): void {
  const target = editable();
  const done = region;
  region = null;
  redrawOverlays();
  if (!target || !done || done.points.length < 2) return;
  const { mode, visibleOnly } = options().select;
  const projection = done.pane.projection();
  const { width, height } = done.pane;
  const corners = done.kind === 'box' ? boxCorners(done.points[0], done.points[done.points.length - 1]) : done.points;
  if (corners.length < 3) return;
  const polygon = corners.map((q): [number, number] => [(q.x / width) * 2 - 1, 1 - (q.y / height) * 2]);
  const { object, data } = target;
  const eye = localPoint(object, projection.state.position);
  const prepared = session().meshes.peek(object.version_id)?.gpu.prepared;
  const bvh = bvhOf(data, prepared);
  const ray = new THREE.Ray();
  const toward = transformDirection(invertAffine(object.transform), projection.axes.forward);
  const clips = done.pane.clipsFor(object.mesh_id);
  // Hidden elements lie behind another part of the same surface as seen from the camera, or are taken away by a clip plane.
  const accept = (_element: number, point: Vec3): boolean => {
    if (isClipped(clips, transformPoint(object.transform, point))) return false;
    const back = projection.state.orthographic ? scale(normalize(toward), -1) : normalize(sub(eye, point));
    ray.origin.set(...add(point, scale(back, 0.05)));
    ray.direction.set(...back);
    const wall = bvh.raycastFirst(ray, THREE.DoubleSide, 0, projection.state.orthographic ? Infinity : dist(eye, point));
    // A wall that is taken away hides nothing. But where the line leaves a closed structure there, it has passed the face that the plane cuts.
    return !wall || (isClipped(clips, transformPoint(object.transform, wall.point.toArray() as Vec3)) && (!prepared?.closed || dot(wall.face!.normal.toArray() as Vec3, back) < 0));
  };
  const found = select.withinScreenPolygon(topologyOf(data), polygon, multiply(projection.viewProjection, object.transform), mode as SelectionMode, visibleOnly ? { visibleOnly, eye, accept } : {});
  const base = currentSelection()?.selection;
  setSelection(object, base && done.how !== 'replace' && base.mode === mode ? select.combine(base, found, done.how) : found);
}
const boxCorners = (a: { x: number; y: number }, b: { x: number; y: number }) => [a, { x: b.x, y: a.y }, b, { x: a.x, y: b.y }];

registerTool({
  id: 'select',
  works: '3d',
  targets: () => (options().select.mode === 'object' ? null : onlySelected()),
  cursor: () => 'crosshair',
  activate: () => setView({ hint: 'Shift adds to the selection, Alt removes from it.' }),
  deactivate() { picking = null; region = null; },
  down(p) {
    if (p.on !== '3d') return false;
    const { mode, method } = options().select;
    if (mode === 'object') return void setView({ selectedMesh: p.hit?.id ?? null, ...(p.hit ? { cursor: p.hit.point } : {}) });
    if (method === 'brush' || method === 'connected') {
      const target = claim(p);
      if (!target) return p.hit ? undefined : false; // empty space turns the model
      const base = currentSelection()?.selection ?? null;
      if (method === 'connected') {
        const topology = topologyOf(target.data);
        const part = select.connected(topology, select.convert(topology, { mode: 'face', elements: new Uint32Array([p.hit!.face]) }, mode));
        return setSelection(target.object, base && base.mode === mode && modifier(p) !== 'replace' ? select.combine(base, part, modifier(p)) : part);
      }
      picking = { ...target, base: base?.mode === mode ? base : null, collected: null, how: modifier(p) };
      return pickBrush(p);
    }
    if (!editable()) return;
    if (method === 'polygon') {
      if (region?.pane === p.pane && region.kind === 'polygon') {
        const [first] = region.points;
        if (p.clicks > 1 || (region.points.length > 2 && Math.hypot(first.x - p.x, first.y - p.y) < 8)) return pickRegion();
        region.points.push({ x: p.x, y: p.y });
      } else region = { pane: p.pane, kind: 'polygon', points: [{ x: p.x, y: p.y }], how: modifier(p) };
    } else region = { pane: p.pane, kind: method, points: [{ x: p.x, y: p.y }], how: modifier(p) };
    redrawOverlays();
  },
  move(p) {
    if (p.on !== '3d') return;
    hovered = p;
    if (picking) return pickBrush(p);
    if (region && region.kind !== 'polygon') {
      if (region.kind === 'box') region.points = [region.points[0], { x: p.x, y: p.y }];
      else region.points.push({ x: p.x, y: p.y });
      redrawOverlays();
    }
  },
  up() {
    picking = null;
    if (region && region.kind !== 'polygon') pickRegion();
  },
  hover: hoverIn3d,
  leave,
  wheel(_p, delta) {
    if (options().select.method !== 'brush') return false;
    setOptions('select', { radiusMm: Math.min(60, Math.max(0.5, options().select.radiusMm * (delta > 0 ? 0.9 : 1.11))) });
    redrawOverlays();
    return true;
  },
  key(event) {
    if (event.key === 'Enter' && region?.kind === 'polygon') return pickRegion(), true;
    if (event.key === 'Escape' && region) return (region = null), redrawOverlays(), true;
    if (event.key === 'Escape' && currentSelection()) return setSelection(null, null), true;
    return false;
  },
  drawScene(ctx, pane) {
    if (region?.pane === pane) strokeLine(ctx, region.kind === 'box' && region.points[1] ? boxCorners(region.points[0], region.points[1]) : region.points, '#f0b44c', { closed: region.points.length > 2 || region.kind === 'box', dash: [5, 4] });
    const { mode, method, radiusMm } = options().select;
    if (mode !== 'object' && method === 'brush' && hovered?.pane === pane && hovered.hit) drawBrush(ctx, pane, hovered.hit, radiusMm, '#f0b44c');
  },
});

// ------------------------------------------------------------------- sculpt

/** A stroke works on the surface in the world, see `worldCopy`. */
interface Sculpting {
  meshId: string;
  /** The step the stroke was begun in */
  stageId: string;
  /** What that step showed when the stroke began; null when it continues a stroke that is still being stored */
  start: EditStart | null;
  stroke: SculptStroke;
  surface: LiveSurface;
  shading: Int16Array;
  bvh: MeshBVH;
  last: { x: number; y: number };
  grabbed: Vec3 | null;
  face: number;
  touched: boolean;
}
let sculpting: Sculpting | null = null;
interface FinishedStroke { meshId: string; stageId: string; data: MeshData; shading: Int16Array; bvh: MeshBVH }
/** Last finished stroke, so that the next one can start before its version is stored. */
let chain: FinishedStroke | null = null;
/** Strokes are stored one after the other. Each leaves what the step shows after it, or null when it was not kept. */
let queue: Promise<EditStart | null> = Promise.resolve(null);
let queued = 0;
const LABELS = { draw: 'Push and pull', inflate: 'Inflate', flatten: 'Flatten', smooth: 'Smooth', grab: 'Grab', pinch: 'Pinch' } as const;
const ray = new THREE.Ray();

/** Copy of the ray-casting tree that may follow the moving surface. */
function movingTree(data: MeshData, positions: Float32Array, versionId: string): MeshBVH {
  const prepared = session().meshes.peek(versionId)!.gpu.prepared;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setIndex(new THREE.BufferAttribute(data.indices, 1));
  const { roots, indirectBuffer } = prepared.bvh;
  return MeshBVH.deserialize({ version: 1, roots: roots.map((r) => r.slice(0)), indirectBuffer, index: null } as unknown as Parameters<typeof MeshBVH.deserialize>[0], geometry, { setIndex: false });
}
/** Where the pointer meets a surface in world coordinates. What a clip plane takes away cannot be touched, nor what lies behind the face that it cuts. */
function surfaceAt(bvh: MeshBVH, pane: ScenePane, meshId: string, x: number, y: number): { point: Vec3; normal: Vec3; face: number } | null {
  const { origin, direction } = pane.projection().rayAt(x, y);
  ray.origin.set(...origin);
  ray.direction.set(...normalize(direction));
  const clips = pane.clipsFor(meshId);
  const hit = clips.length
    ? bvh.raycast(ray, THREE.DoubleSide).filter((wall) => !isClipped(clips, wall.point.toArray() as Vec3)).sort((a, b) => a.distance - b.distance)[0]
    : bvh.raycastFirst(ray, THREE.FrontSide);
  if (!hit || dot(hit.face!.normal.toArray() as Vec3, direction) > 0) return null;
  return { point: hit.point.toArray() as Vec3, normal: hit.face!.normal.toArray() as Vec3, face: hit.faceIndex! };
}
/** The last stroke of a structure in a step, for as long as it is being stored. Saving may have given both their final ids since. */
const strokeBefore = (meshId: string | null, stageId: string): FinishedStroke | null =>
  queued > 0 && chain && finalId(chain.meshId) === meshId && finalId(chain.stageId) === stageId ? chain : null;
/**
 * The stroke whose surface is on the screen in place of the stored one: the one being drawn, or
 * the last one for as long as it is being stored.
 */
const shownStroke = (): { bvh: MeshBVH; meshId: string } | null => sculpting ?? strokeBefore(view().selectedMesh, currentStage().id);
/** Where the pointer meets the structure as the screen shows it. The pane asks the stored surface, which a stroke has left behind. */
function brushAt(p: ScenePointer): { point: Vec3; normal: Vec3 } | null {
  const shown = shownStroke();
  return shown ? surfaceAt(shown.bvh, p.pane, finalId(shown.meshId), p.x, p.y) : p.hit;
}
function applyDab(s: Sculpting, center: Vec3, seedTriangle: number, delta?: Vec3): void {
  const changed = s.stroke.dab({ center, seedTriangle, delta });
  const { normals } = s.stroke;
  for (const v of changed) for (let c = 0; c < 3; c++) s.shading[v * 4 + c] = normals[v * 3 + c] * 32767;
  if (changed.length) s.touched = true;
}

registerTool({
  id: 'sculpt',
  works: '3d',
  targets: onlySelected,
  cursor: (p) => (p.on === '3d' && brushAt(p) ? 'none' : 'grab'),
  activate: () => setView({ hint: 'Drag over the surface. Ctrl reverses the tool, Shift smooths, Alt+wheel changes the size. Drag beside the structure to turn the view.' }),
  deactivate() { sculpting = null; chain = null; },
  down(p) {
    if (p.on !== '3d' || !brushAt(p)) return false;
    const target = shownStroke() ? correctable() : claim(p, correctable);
    if (!target) return;
    const { object } = target;
    const { selectedOnly, ...brush } = options().sculpt;
    // A stroke that begins while the one before it is being stored goes on from that one's surface, which is in
    // the world. The position of the structure has been put into its surface by the time this stroke is stored.
    const chained = strokeBefore(object.mesh_id, target.start.stageId);
    const { data, shading } = chained
      ? { data: chained.data, shading: chained.shading.slice() }
      : worldCopy(target.data, session().meshes.peek(object.version_id)!.gpu.prepared.shading, object.transform);
    const topology = topologyOf(data);
    const vertices = selectedOnly ? selectedVertices() : undefined;
    let mask: Uint8Array | undefined;
    if (vertices) {
      mask = new Uint8Array(data.positions.length / 3);
      for (const v of vertices) mask[v] = 1;
    }
    const tool = p.shift && brush.tool !== 'smooth' ? 'smooth' : brush.tool;
    const stroke = beginSculpt(topology, { ...brush, tool, invert: brush.invert !== p.ctrl }, mask);
    let bvh: MeshBVH;
    if (chained) {
      bvh = chained.bvh;
      bvh.geometry.setAttribute('position', new THREE.BufferAttribute(stroke.positions, 3));
    } else {
      bvh = movingTree(data, stroke.positions, object.version_id);
      // The tree was built for the surface where it was made.
      if (data !== target.data) bvh.refit();
    }
    const surface = new LiveSurface(data.indices, stroke.positions, shading, boundingSphere(stroke.positions));
    sculpting = { meshId: object.mesh_id, stageId: target.start.stageId, start: chained ? null : target.start, stroke, surface, shading, bvh, last: { x: p.x, y: p.y }, grabbed: null, face: 0, touched: false };
    const hit = surfaceAt(bvh, p.pane, object.mesh_id, p.x, p.y);
    if (!hit) return void (sculpting = null);
    sculpting.face = hit.face;
    sculpting.grabbed = tool === 'grab' ? hit.point : null;
    if (tool !== 'grab') applyDab(sculpting, hit.point, hit.face);
    else applyDab(sculpting, hit.point, hit.face, [0, 0, 0]);
    surface.changed();
    setLive(object.mesh_id, { surface, matrix: IDENTITY });
  },
  move(p) {
    if (p.on !== '3d') return;
    hovered = p;
    const s = sculpting;
    if (!s) return;
    if (s.grabbed) {
      // The caught region follows the pointer in the plane that faces the viewer.
      const projection = p.pane.projection();
      const a = projection.onPlaneThrough(s.grabbed, s.last.x, s.last.y);
      const b = projection.onPlaneThrough(s.grabbed, p.x, p.y);
      if (a && b) {
        const delta = sub(b, a);
        applyDab(s, s.grabbed, s.face, delta);
        s.grabbed = add(s.grabbed, delta);
      }
    } else {
      const { radiusMm } = options().sculpt;
      const meshId = finalId(s.meshId);
      const from = surfaceAt(s.bvh, p.pane, meshId, p.x, p.y);
      const mm = from ? p.pane.projection().mmPerPixel(from.point) : 0.5;
      const steps = Math.min(24, Math.max(1, Math.ceil((Math.hypot(p.x - s.last.x, p.y - s.last.y) * mm) / (radiusMm * 0.25))));
      for (let i = 1; i <= steps; i++) {
        const hit = surfaceAt(s.bvh, p.pane, meshId, s.last.x + ((p.x - s.last.x) * i) / steps, s.last.y + ((p.y - s.last.y) * i) / steps);
        if (hit) applyDab(s, hit.point, hit.face);
      }
    }
    s.last = { x: p.x, y: p.y };
    s.bvh.refit();
    s.surface.changed();
    // Set anew each time: a result that is written to the step meanwhile clears what tools show.
    setLive(finalId(s.meshId), { surface: s.surface, matrix: IDENTITY });
  },
  up() {
    const s = sculpting;
    sculpting = null;
    if (!s) return;
    if (!s.touched) return setLive(finalId(s.meshId), null);
    const mesh = s.stroke.finish();
    chain = { meshId: s.meshId, stageId: s.stageId, data: mesh, shading: s.shading, bvh: s.bvh };
    queued += 1;
    const label = `${LABELS[options().sculpt.tool]} ${findMesh(s.meshId)?.name ?? ''}`.trim();
    queue = queue.then(async (before) => {
      try {
        // A stroke that went on from the one before it belongs to what that one left in the step.
        const start = s.start ?? before;
        if (!start) throw new Error('It went on from a stroke that was not kept.');
        const after = await commitEdit(s.meshId, mesh, label, { type: 'sculpt', keepSelection: true, start, placed: IDENTITY });
        // A stroke in the first step can have opened another one. Those that went on from it meanwhile belong there.
        for (const later of [chain, sculpting]) if (later && finalId(later.meshId) === finalId(s.meshId) && finalId(later.stageId) === finalId(s.stageId)) later.stageId = after.stageId;
        return after;
      } catch (error) {
        toast.error('The stroke was not kept', error);
        return null;
      } finally {
        queued -= 1;
        // A stroke that began meanwhile shows its own surface. Otherwise the plan is shown again, also when
        // the stroke was not kept or was stored in a step that is no longer the one on the screen.
        const id = finalId(s.meshId);
        if (sculpting && finalId(sculpting.meshId) === id) setLive(id, { surface: sculpting.surface, matrix: IDENTITY });
        else if (live.objects.get(id)?.surface === s.surface) setLive(id, null);
        else if (queued) redrawScenes();
        s.surface.dispose();
      }
    });
    whileStored(queue);
  },
  hover: hoverIn3d,
  leave,
  wheel(_p, delta) {
    setOptions('sculpt', { radiusMm: Math.min(60, Math.max(0.5, options().sculpt.radiusMm * (delta > 0 ? 0.9 : 1.11))) });
    redrawOverlays();
    return true;
  },
  key(event) {
    if (event.key !== 'Escape' || !sculpting) return false;
    setLive(finalId(sculpting.meshId), null);
    sculpting = null;
    return true;
  },
  drawScene(ctx, pane) {
    const at = hovered?.pane === pane ? brushAt(hovered) : null;
    if (at) drawBrush(ctx, pane, at, options().sculpt.radiusMm, '#ffffff');
  },
});

// -------------------------------------------------------------------- erase

let erasing: (Target & { faces: Selection | null }) | null = null;
function eraseAt(p: ScenePointer): void {
  if (!erasing || !p.hit || p.hit.id !== finalId(erasing.object.mesh_id)) return;
  const found = select.withinSphere(topologyOf(shownSurface(erasing.data, erasing.object.transform)), p.hit.face, p.hit.point, options().erase.radiusMm, 'face');
  erasing.faces = erasing.faces ? select.combine(erasing.faces, found, 'add') : found;
  setGhost('solids', 'erase', elementsObject(erasing.data, erasing.object.transform, erasing.faces, '#e05252'));
}
registerTool({
  id: 'erase',
  works: '3d',
  targets: onlySelected,
  cursor: (p) => (p.on === '3d' && p.hit ? 'crosshair' : 'grab'),
  activate: () => setView({ hint: 'Paint over the triangles to delete. The surface stays open there; “Fill holes” in the panel closes it.' }),
  deactivate() { erasing = null; setGhost('solids', 'erase', null); },
  down(p) {
    if (p.on !== '3d' || !p.hit) return false;
    // While the stroke before this one is being stored, the step does not show yet what it left.
    const running = useBusy.getState().label;
    if (running) return void toast.info('Please wait', { description: `“${running}” is still running.` });
    const target = claim(p, correctable);
    if (!target) return;
    erasing = { ...target, faces: null };
    eraseAt(p);
  },
  move(p) {
    if (p.on !== '3d') return;
    hovered = p;
    eraseAt(p);
    redrawOverlays();
  },
  up() {
    const done = erasing;
    erasing = null;
    if (!done?.faces) return;
    whileStored(busy('Erasing', async () => {
      const mesh = await session().geometry.deleteFaces(done.data, done.faces!.elements);
      await commitEdit(done.object.mesh_id, mesh, `Erase surface of ${findMesh(done.object.mesh_id)?.name}`, { type: 'erase', start: done.start });
    }).finally(() => setGhost('solids', 'erase', null)));
  },
  hover: hoverIn3d,
  leave,
  wheel(_p, delta) {
    setOptions('erase', { radiusMm: Math.min(40, Math.max(0.5, options().erase.radiusMm * (delta > 0 ? 0.9 : 1.11))) });
    redrawOverlays();
    return true;
  },
  drawScene(ctx, pane) {
    if (hovered?.pane === pane && hovered.hit) drawBrush(ctx, pane, hovered.hit, options().erase.radiusMm, '#e05252');
  },
});

// ---------------------------------------------------------------------- cut

let line: { on: ToolPointer; points: { x: number; y: number }[] } | null = null;
let shapeDrag: GizmoDrag | null = null;
let shapeStart: Matrix4Elements | null = null;

/** Taking a part away can be a correction. Keeping both parts never is: then the step has two structures. */
const divisible = (quiet = false): Target | null => (options().cut.result === 'remove' ? correctable(quiet) : editable(quiet));
/** A cut needs a closed solid; the message says how to get one. */
async function divide(run: (data: MeshData) => Promise<{ a: MeshData; b: MeshData }>): Promise<void> {
  const target = divisible();
  if (!target) return;
  const { object, start } = target;
  await busy('Preparing the cut', async () => {
    // Strokes that were held back have been written by now, possibly onto this structure.
    startedOn(object.mesh_id, start);
    try {
      await previewCut(object.mesh_id, await run(target.data), start);
    } catch (error) {
      if (error instanceof GeometryError && error.code === 'empty_result') toast.info('The cut does not divide the structure.');
      else throw error;
    }
  });
}
/**
 * Depths along the line of sight, from where the rays of a view start, between which a box lies.
 * A shape drawn on the screen reaches through the whole structure when its prism spans them, so
 * a little is added on both ends. `corners` are in the world.
 */
export function depthRange(origin: Vec3, forward: Vec3, corners: Vec3[]): { near: number; far: number } {
  const depths = corners.map((corner) => dot(sub(corner, origin), forward));
  const front = Math.min(...depths);
  const back = Math.max(...depths);
  const margin = Math.max(1, (back - front) * 0.05);
  // Nothing can be cut behind the eye.
  const near = Math.max(1, front - margin);
  return { near, far: Math.max(back + margin, near + 1) };
}
function cutByLine(): void {
  const done = line;
  line = null;
  redrawOverlays();
  const target = editable(true);
  if (!done || !target) return;
  const [first] = done.points;
  const last = done.points[done.points.length - 1];
  const camera = viewOf(done.on);
  // A line needs a length, or it was a click. An outline may end where it began.
  if (!camera || (options().cut.method === 'plane' ? Math.hypot(last.x - first.x, last.y - first.y) < 12 : done.points.length < 3)) return;
  const toLocal = invertAffine(target.object.transform);
  const a = camera.rayAt(first.x, first.y);
  const b = camera.rayAt(last.x, last.y);
  if (options().cut.method === 'plane') {
    // The plane through the drawn line and the line of sight.
    const p0 = transformPoint(toLocal, add(a.origin, scale(a.direction, 100)));
    const p1 = transformPoint(toLocal, add(b.origin, scale(b.direction, 100)));
    const p2 = transformPoint(toLocal, add(a.origin, scale(a.direction, 200)));
    const normal = normalize(cross(sub(p1, p0), sub(p2, p0)));
    void divide(async (data) => {
      const { front, back } = await session().geometry.splitByPlane(data, { normal, constant: -dot(normal, p0) });
      return { a: front, b: back };
    });
    return;
  }
  const { min, max } = boundsOf(target.data);
  const corners = Array.from({ length: 8 }, (_, i): Vec3 => transformPoint(target.object.transform, [i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]]));
  const { near, far } = depthRange(a.origin, camera.axes.forward, corners);
  const sight = sightOf(camera, toLocal);
  const outline = done.points.map((q): [number, number] => [q.x, q.y]);
  void divide(async (data) => {
    const cutter = await session().geometry.sightPrism(outline, sight, near, far);
    const { inside, outside } = await session().geometry.splitBySolid(data, cutter);
    return { a: outside, b: inside };
  });
}
/** Rays of a view as a linear function of the pixel, in the coordinates of an object. */
export function sightOf(camera: GizmoView, toLocal: Matrix4Elements): Sight {
  const { forward } = camera.axes;
  const at = (x: number, y: number) => {
    const { origin, direction } = camera.rayAt(x, y);
    // Scaled to advance one millimetre in depth, which makes the direction linear in x and y.
    return { origin: transformPoint(toLocal, origin), direction: transformDirection(toLocal, scale(direction, 1 / dot(direction, forward))) };
  };
  const [o, x, y] = [at(0, 0), at(100, 0), at(0, 100)];
  const slope = (key: 'origin' | 'direction'): [Vec3, Vec3, Vec3] => [o[key], scale(sub(x[key], o[key]), 0.01), scale(sub(y[key], o[key]), 0.01)];
  return { origin: slope('origin'), direction: slope('direction') };
}
const shapeSolid = (matrix: Matrix4Elements): ToolSolid | null => {
  const { method } = options().cut;
  if (method === 'box') return { kind: 'box', matrix };
  if (method === 'sphere') return { kind: 'ellipsoid', matrix: multiply(matrix, [0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 0.5, 0, 0, 0, 0, 1]) };
  return null;
};
export async function shapeMesh(matrix: Matrix4Elements): Promise<MeshData> {
  const { geometry } = session();
  const solid = shapeSolid(matrix);
  if (solid) return geometry.toolMesh(solid);
  // A unit cylinder, scaled like the box.
  return transformMesh(await geometry.toolMesh({ kind: 'frustum', a: [0, 0, -0.5], b: [0, 0, 0.5], radiusA: 0.5, radiusB: 0.5 }), matrix);
}
export async function showShape(): Promise<void> {
  const { shape } = useCut.getState();
  if (!shape) return setGhost('glass', 'cutter', null);
  const mesh = await shapeMesh([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const object = new THREE.Mesh(shadedGeometry(mesh), solidMaterial('#f0b44c', { opacity: 0.4, material: 'matte' }));
  object.matrixAutoUpdate = false;
  object.matrix.fromArray(useCut.getState().shape?.matrix ?? shape.matrix);
  object.frustumCulled = false;
  setGhost('glass', 'cutter', object);
}
export function moveShape(matrix: Matrix4Elements): void {
  const { shape } = useCut.getState();
  if (!shape) return;
  useCut.setState({ shape: { ...shape, matrix } });
  void showShape();
}
/** Divides the structure along the placed shape. */
export function cutByShape(): void {
  const { shape } = useCut.getState();
  const target = editable(true);
  if (!shape || !target) return;
  void divide(async (data) => {
    const cutter = transformMesh(await shapeMesh(shape.matrix), invertAffine(target.object.transform));
    const { inside, outside } = await session().geometry.splitBySolid(data, cutter);
    return { a: outside, b: inside };
  });
}
const shapeFrame = (matrix: Matrix4Elements): GizmoFrame => ({ pivot: [matrix[12], matrix[13], matrix[14]], ...objectAxes(matrix), scalable: true });

registerTool({
  id: 'cut',
  works: 'both',
  targets: onlySelected,
  cursor: () => 'crosshair',
  activate: () => setView({ hint: { plane: 'Draw a line across the structure, on a slice or in 3D.', freehand: 'Draw around the part to cut out.', box: 'Click where the shape goes, then adjust it with its handles.', sphere: 'Click where the shape goes, then adjust it with its handles.', cylinder: 'Click where the shape goes, then adjust it with its handles.' }[options().cut.method] }),
  deactivate() { line = null; shapeDrag = null; cancelCut(); },
  down(p) {
    const target = p.on === '3d' && !view().selectedMesh ? claim(p, divisible) : divisible();
    if (!target) return;
    const { method, sizeMm } = options().cut;
    if (method === 'plane' || method === 'freehand') {
      cancelCut();
      line = { on: p, points: [{ x: p.x, y: p.y }] };
      return;
    }
    const { shape } = useCut.getState();
    const camera = viewOf(p);
    if (shape && camera) {
      const frame = shapeFrame(shape.matrix);
      const handle = handleAt(frame, camera, p, p.touch);
      if (!handle) return false;
      shapeDrag = new GizmoDrag(frame, camera, handle, p);
      shapeStart = shape.matrix;
      return;
    }
    // The face that a clip plane cuts is as good a place as the surface.
    const hit = p.on === '3d' ? (p.pane.pickAll(p.x, p.y, [target.object.mesh_id])[0] ?? null) : null;
    const at = p.on === 'slice' ? p.world : hit?.point;
    if (!at) return false;
    const normal = hit?.normal ?? ([0, 0, 1] as Vec3);
    const x = perpendicular(normal, [0, 0, 1]);
    const matrix = multiply(frameMatrix(x, cross(normal, x), normal, at), [sizeMm[0], 0, 0, 0, 0, sizeMm[1], 0, 0, 0, 0, sizeMm[2], 0, 0, 0, 0, 1]);
    useCut.setState({ shape: { meshId: target.object.mesh_id, matrix }, pending: null });
    void showShape();
  },
  move(p) {
    if (shapeDrag && shapeStart) {
      moveShape(multiply(shapeDrag.update(p, p.ctrl).matrix, shapeStart));
      return;
    }
    if (!line) return;
    if (options().cut.method === 'plane') line.points = [line.points[0], { x: p.x, y: p.y }];
    else line.points.push({ x: p.x, y: p.y });
    redrawOverlays();
  },
  up() {
    if (shapeDrag) shapeDrag = null;
    else if (line) cutByLine();
  },
  key(event) {
    if (event.key === 'Enter' && useCut.getState().pending) return void applyCut(), true;
    if (event.key === 'Enter' && useCut.getState().shape) return cutByShape(), true;
    if (event.key === 'Escape' && (useCut.getState().pending || useCut.getState().shape)) return cancelCut(), true;
    return false;
  },
  drawSlice(ctx, pane) {
    const { shape } = useCut.getState();
    const camera = sliceView(pane);
    if (shape && camera) drawGizmo(ctx, shapeFrame(shape.matrix), camera, shapeDrag?.handle ?? null);
    if (line?.on.pane === pane) strokeLine(ctx, line.points, '#f0b44c', { dash: [6, 4], width: 2, closed: options().cut.method === 'freehand' });
  },
  drawScene(ctx, pane) {
    const { shape } = useCut.getState();
    if (shape) drawGizmo(ctx, shapeFrame(shape.matrix), pane.projection(), shapeDrag?.handle ?? null);
    if (line?.on.pane === pane) strokeLine(ctx, line.points, '#f0b44c', { dash: [6, 4], width: 2, closed: options().cut.method === 'freehand' });
  },
});

// ---------------------------------------------------------------- transform

/** What was grabbed, as the step showed it then; the region is previewed and moved in the world. */
let moving: { drag: GizmoDrag; target: Target; vertices: Uint32Array | undefined; text: string; matrix: Matrix4Elements; region: RegionPreview | null } | null = null;
let over: Handle | null = null;
/** Drops an unfinished movement. */
function stopMoving(): void {
  if (!moving) return;
  // Saving may have given the structure its final id since it was grabbed.
  setLive(finalId(moving.target.object.mesh_id), null);
  moving.region?.dispose();
  if (moving.region) refreshSelection();
  moving = null;
}

export function transformFrame(): GizmoFrame | null {
  const target = editable(true);
  if (!target) return null;
  const { pivot, space, target: what } = options().transform;
  const { object, data } = target;
  const vertices = what === 'selection' ? selectedVertices() : undefined;
  let center: Vec3 = session().meshes.peek(object.version_id)?.gpu.sphere.center ?? [0, 0, 0];
  if (vertices?.length) {
    let sum: Vec3 = [0, 0, 0];
    for (const v of vertices) sum = [sum[0] + data.positions[v * 3], sum[1] + data.positions[v * 3 + 1], sum[2] + data.positions[v * 3 + 2]];
    center = scale(sum, 1 / vertices.length);
  }
  center = transformPoint(object.transform, center);
  if (moving) center = transformPoint(moving.matrix, center);
  return { pivot: pivot === 'cursor' ? view().cursor : center, ...(space === 'anatomical' ? ANATOMICAL : objectAxes(object.transform)), scalable: true };
}
const MOVING_REGION = 'Moving the region';
/** Whether a region that was moved is still being stored. What is started on the surface from before it would end up in a step of its own. */
function stillStoring(): boolean {
  const storing = useBusy.getState().label === MOVING_REGION;
  if (storing) toast.info('Please wait', { description: `“${MOVING_REGION}” is still running.` });
  return storing;
}
/**
 * Applies a change in world coordinates to a structure or to some of its vertices, in the step and
 * on the surface the change was started on.
 */
async function applyTransform(matrix: Matrix4Elements, label: string, { object, data, start }: Target, vertices: Uint32Array | undefined): Promise<void> {
  if (isIdentity(matrix)) return; // nothing was moved
  const name = findMesh(object.mesh_id)?.name ?? 'structure';
  if (vertices?.length) {
    const moved = busy(MOVING_REGION, () => commitEdit(object.mesh_id, transformRegion(inWorld(data, object.transform), vertices, matrix, options().transform.falloffMm), `${label} region of ${name}`, { type: 'transform-region', keepSelection: true, simulated: true, start, placed: IDENTITY }));
    whileStored(moved);
    await moved;
    return;
  }
  try {
    const { stage, object: now } = startedOn(object.mesh_id, start);
    placeInStep(`${label} ${name}`, { mesh_id: now.mesh_id, transform: multiply(matrix, now.transform) }, stage.id);
  } catch (error) {
    toast.error(`${label} did not work`, error);
  }
}
/** Applies a change in world coordinates to the object or its selected region. */
export async function transformBy(matrix: Matrix4Elements, label: string): Promise<void> {
  if (stillStoring()) return;
  const target = editable();
  if (target) await applyTransform(matrix, label, target, options().transform.target === 'selection' ? selectedVertices() : undefined);
}
export function resetTransform(meshId: string): void {
  const object = stageObjectOf(meshId);
  if (object?.locked) sayLocked(object);
  else setByHand('Reset position', { mesh_id: meshId, transform: IDENTITY });
}

registerTool({
  id: 'transform',
  works: 'both',
  targets: onlySelected,
  cursor: () => (over ? 'move' : 'grab'),
  activate() {
    // Whoever has just selected a region means that region.
    setOptions('transform', { target: currentSelection() ? 'selection' : 'object' });
    setView({ hint: 'Drag an arrow, ring or box. Ctrl snaps to 1 mm and 5°. Moving anatomy is a simulation and marked as such.' });
  },
  deactivate() { stopMoving(); over = null; },
  down(p) {
    const camera = viewOf(p);
    const frame = transformFrame();
    const handle = frame && camera ? handleAt(frame, camera, p, p.touch) : null;
    if (!handle || !frame || !camera) return false;
    if (stillStoring()) return;
    const target = editable();
    if (!target) return;
    const { object, data } = target;
    const vertices = options().transform.target === 'selection' ? selectedVertices() : undefined;
    const shading = session().meshes.peek(object.version_id)?.gpu.prepared.shading;
    let region: RegionPreview | null = null;
    if (vertices?.length && shading) {
      const shown = worldCopy(data, shading, object.transform);
      region = new RegionPreview(shown.data, vertices, options().transform.falloffMm, shown.shading, IDENTITY, currentSelection()?.selection ?? null);
    }
    moving = { drag: new GizmoDrag(frame, camera, handle, p), target, vertices, text: '', matrix: [...IDENTITY], region };
  },
  click(p) {
    if (p.on === '3d' && p.hit) setView({ cursor: p.hit.point });
    else if (p.on === '3d') {
      const other = p.pane.pick(p.x, p.y);
      if (other) setView({ selectedMesh: other.id });
    }
  },
  move(p) {
    if (!moving) return;
    const { matrix, text } = moving.drag.update(p, p.ctrl);
    moving.matrix = matrix;
    moving.text = text;
    const { object } = moving.target;
    const id = finalId(object.mesh_id);
    if (moving.region) {
      moving.region.update(matrix);
      setLive(id, { surface: moving.region.surface, matrix: IDENTITY });
    } else setLive(id, { matrix: multiply(matrix, object.transform) });
    redrawOverlays();
  },
  up() {
    const done = moving;
    if (!done?.text) return stopMoving();
    moving = null;
    const { kind } = done.drag.handle;
    void applyTransform(done.matrix, kind === 'turn' ? 'Rotate' : kind === 'scale' || kind === 'size' ? 'Scale' : 'Move', done.target, done.vertices).finally(() => {
      setLive(finalId(done.target.object.mesh_id), null);
      done.region?.dispose();
    });
  },
  hover(p) {
    const camera = viewOf(p);
    const frame = transformFrame();
    over = frame && camera ? handleAt(frame, camera, p) : null;
    redrawOverlays();
  },
  key(event) {
    if (event.key !== 'Escape' || !moving) return false;
    stopMoving();
    return true;
  },
  drawSlice(ctx, pane) {
    const frame = transformFrame();
    const camera = sliceView(pane);
    if (frame && camera) drawGizmo(ctx, frame, camera, moving?.drag.handle ?? over);
  },
  drawScene(ctx, pane) {
    const frame = transformFrame();
    if (!frame) return;
    const projection = pane.projection();
    drawGizmo(ctx, frame, projection, moving?.drag.handle ?? over);
    if (moving?.text) {
      const c = projection.project(frame.pivot);
      drawPlate(ctx, moving.text, c.x, c.y + 96, '#ffffff', true);
    }
  },
});
