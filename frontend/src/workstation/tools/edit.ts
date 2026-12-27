/** Tools that change surfaces directly: selecting, sculpting, cutting, erasing and transforming. */
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { toast } from '@/components/ui';
import type { Matrix4Elements, StageObject, Vec3 } from '@/lib/api/types';
import { GeometryError, type SculptStroke, type Selection, type SelectionMode, type ToolSolid } from '@/lib/geometry/contract';
import { boundsOf, transformMesh, type MeshData } from '@/lib/geometry/mesh';
import { beginSculpt } from '@/lib/geometry/sculpt';
import { selection as select } from '@/lib/geometry/selection';
import { topologyOf } from '@/lib/geometry/topology';
import type { Sight } from '@/lib/surgery/sight';
import { add, cross, dist, dot, frameMatrix, invertAffine, multiply, normalize, perpendicular, scale, sub, transformDirection, transformPoint } from '@/lib/vec';
import { setGhost, setLive } from '../engine/live';
import { bvhOf } from '../engine/mesh-prep';
import { boundingSphere, LiveSurface, solidMaterial } from '../engine/scene-renderer';
import { shadedGeometry } from '../engine/shapes';
import { session } from '../session';
import { findMesh } from '../state/case';
import { applyCut, cancelCut, previewCut, useCut } from '../state/cut';
import { commitEdit, currentSelection, editable, elementsObject, selectedVertices, setSelection } from '../state/edit';
import { busy } from '../state/operations';
import { changeObject } from '../state/plan';
import { options, setOptions } from '../state/tool-options';
import { setView, view } from '../state/view';
import { drawPlate, strokeLine } from '../views/pane';
import { redrawOverlays, redrawScenes } from '../views/panes';
import type { ScenePane } from '../views/scene-pane';
import { ANATOMICAL, drawGizmo, GizmoDrag, handleAt, objectAxes, sliceView, viewOf, type GizmoFrame, type GizmoView, type Handle } from './gizmo';
import { registerTool, type ScenePointer, type ToolPointer } from './types';

/** Tools act on the selected structure; without one, the first click selects what was hit. */
const onlySelected = (): string[] | null => (view().selectedMesh ? [view().selectedMesh!] : null);
function claim(p: ScenePointer): { object: StageObject; data: MeshData } | null {
  if (!view().selectedMesh && p.hit) setView({ selectedMesh: p.hit.id });
  return p.hit ? editable() : null;
}
const localPoint = (object: StageObject, world: Vec3): Vec3 => transformPoint(invertAffine(object.transform), world);
/** Millimetres in the world per unit in the object, for scaled objects. */
const scaleOf = (m: Matrix4Elements): number => Math.cbrt(Math.abs(dot(cross([m[0], m[1], m[2]], [m[4], m[5], m[6]]), [m[8], m[9], m[10]]))) || 1;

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
  if (!picking || !p.hit || p.hit.id !== picking.object.mesh_id) return;
  const { mode, radiusMm } = options().select;
  const topology = topologyOf(picking.data);
  const found = select.withinSphere(topology, p.hit.face, localPoint(picking.object, p.hit.point), radiusMm / scaleOf(picking.object.transform), mode as SelectionMode);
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
  const bvh = bvhOf(data, session().meshes.peek(object.version_id)?.gpu.prepared);
  const ray = new THREE.Ray();
  const toward = transformDirection(invertAffine(object.transform), projection.axes.forward);
  // Hidden elements lie behind another part of the same surface as seen from the camera.
  const accept = (_element: number, point: Vec3): boolean => {
    const back = projection.state.orthographic ? scale(normalize(toward), -1) : normalize(sub(eye, point));
    ray.origin.set(...add(point, scale(back, 0.05)));
    ray.direction.set(...back);
    return !bvh.raycastFirst(ray, THREE.DoubleSide, 0, projection.state.orthographic ? Infinity : dist(eye, point));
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
        if (p.clicks > 1) return pickRegion();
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

interface Sculpting {
  meshId: string;
  object: StageObject;
  data: MeshData;
  stroke: SculptStroke;
  surface: LiveSurface;
  shading: Int16Array;
  bvh: MeshBVH;
  toLocal: Matrix4Elements;
  scale: number;
  last: { x: number; y: number };
  grabbed: Vec3 | null;
  face: number;
  touched: boolean;
}
let sculpting: Sculpting | null = null;
/** Last finished stroke, so that the next one can start before its version is stored. */
let chain: { meshId: string; data: MeshData; shading: Int16Array; bvh: MeshBVH } | null = null;
let queue: Promise<void> = Promise.resolve();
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
function surfaceAt(s: Sculpting, pane: ScenePane, x: number, y: number): { point: Vec3; face: number } | null {
  const { origin, direction } = pane.projection().rayAt(x, y);
  ray.origin.set(...transformPoint(s.toLocal, origin));
  ray.direction.set(...normalize(transformDirection(s.toLocal, direction)));
  const hit = s.bvh.raycastFirst(ray, THREE.FrontSide);
  return hit ? { point: hit.point.toArray() as Vec3, face: hit.faceIndex! } : null;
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
  cursor: (p) => (p.on === '3d' && p.hit ? 'none' : 'grab'),
  activate: () => setView({ hint: 'Drag over the surface. Ctrl reverses the tool, Shift smooths, Alt+wheel changes the size. Drag beside the structure to turn the view.' }),
  deactivate() { sculpting = null; chain = null; },
  down(p) {
    if (p.on !== '3d' || !p.hit) return false;
    const target = claim(p);
    if (!target) return;
    const { object } = target;
    const { selectedOnly, ...brush } = options().sculpt;
    const chained = queued > 0 && chain?.meshId === object.mesh_id ? chain : null;
    const data = chained?.data ?? target.data;
    const topology = topologyOf(data);
    const vertices = selectedOnly ? selectedVertices() : undefined;
    let mask: Uint8Array | undefined;
    if (vertices) {
      mask = new Uint8Array(data.positions.length / 3);
      for (const v of vertices) mask[v] = 1;
    }
    const size = scaleOf(object.transform);
    const tool = p.shift && brush.tool !== 'smooth' ? 'smooth' : brush.tool;
    const stroke = beginSculpt(topology, { ...brush, tool, radiusMm: brush.radiusMm / size, maxDepthMm: brush.maxDepthMm / size, invert: brush.invert !== p.ctrl }, mask);
    const shading = (chained?.shading ?? session().meshes.peek(object.version_id)!.gpu.prepared.shading).slice();
    let bvh: MeshBVH;
    if (chained) {
      bvh = chained.bvh;
      bvh.geometry.setAttribute('position', new THREE.BufferAttribute(stroke.positions, 3));
    } else bvh = movingTree(data, stroke.positions, object.version_id);
    const surface = new LiveSurface(data.indices, stroke.positions, shading, boundingSphere(stroke.positions));
    sculpting = { meshId: object.mesh_id, object, data, stroke, surface, shading, bvh, toLocal: invertAffine(object.transform), scale: size, last: { x: p.x, y: p.y }, grabbed: null, face: 0, touched: false };
    const hit = surfaceAt(sculpting, p.pane, p.x, p.y);
    if (!hit) return void (sculpting = null);
    sculpting.face = hit.face;
    sculpting.grabbed = tool === 'grab' ? hit.point : null;
    if (tool !== 'grab') applyDab(sculpting, hit.point, hit.face);
    else applyDab(sculpting, hit.point, hit.face, [0, 0, 0]);
    surface.changed();
    setLive(object.mesh_id, { surface });
  },
  move(p) {
    if (p.on !== '3d') return;
    hovered = p;
    const s = sculpting;
    if (!s) return;
    if (s.grabbed) {
      // The caught region follows the pointer in the plane that faces the viewer.
      const projection = p.pane.projection();
      const world = transformPoint(s.object.transform, s.grabbed);
      const a = projection.onPlaneThrough(world, s.last.x, s.last.y);
      const b = projection.onPlaneThrough(world, p.x, p.y);
      if (a && b) {
        const delta = transformDirection(s.toLocal, sub(b, a));
        applyDab(s, s.grabbed, s.face, delta);
        s.grabbed = add(s.grabbed, delta);
      }
    } else {
      const { radiusMm } = options().sculpt;
      const from = surfaceAt(s, p.pane, p.x, p.y);
      const mm = from ? p.pane.projection().mmPerPixel(transformPoint(s.object.transform, from.point)) : 0.5;
      const steps = Math.min(24, Math.max(1, Math.ceil((Math.hypot(p.x - s.last.x, p.y - s.last.y) * mm) / (radiusMm * 0.25))));
      for (let i = 1; i <= steps; i++) {
        const hit = surfaceAt(s, p.pane, s.last.x + ((p.x - s.last.x) * i) / steps, s.last.y + ((p.y - s.last.y) * i) / steps);
        if (hit) applyDab(s, hit.point, hit.face);
      }
    }
    s.last = { x: p.x, y: p.y };
    s.bvh.refit();
    s.surface.changed();
    redrawScenes();
  },
  up() {
    const s = sculpting;
    sculpting = null;
    if (!s) return;
    if (!s.touched) return setLive(s.meshId, null);
    const mesh = s.stroke.finish();
    chain = { meshId: s.meshId, data: mesh, shading: s.shading, bvh: s.bvh };
    queued += 1;
    const label = `${LABELS[options().sculpt.tool]} ${findMesh(s.meshId)?.name ?? ''}`.trim();
    queue = queue.then(async () => {
      try {
        await commitEdit(s.meshId, mesh, label, 'sculpt', true);
      } catch (error) {
        toast.error('The stroke was not kept', error);
      } finally {
        queued -= 1;
        // A stroke that began meanwhile shows its own surface.
        if (sculpting?.meshId === s.meshId) setLive(s.meshId, { surface: sculpting.surface });
        else if (queued) redrawScenes();
        s.surface.dispose();
      }
    });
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
    setLive(sculpting.meshId, null);
    sculpting = null;
    return true;
  },
  drawScene(ctx, pane) {
    if (hovered?.pane === pane && hovered.hit) drawBrush(ctx, pane, hovered.hit, options().sculpt.radiusMm, '#ffffff');
  },
});

// -------------------------------------------------------------------- erase

let erasing: { object: StageObject; data: MeshData; faces: Selection | null } | null = null;
function eraseAt(p: ScenePointer): void {
  if (!erasing || !p.hit || p.hit.id !== erasing.object.mesh_id) return;
  const found = select.withinSphere(topologyOf(erasing.data), p.hit.face, localPoint(erasing.object, p.hit.point), options().erase.radiusMm / scaleOf(erasing.object.transform), 'face');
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
    const target = claim(p);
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
    void busy('Erasing', async () => {
      try {
        const mesh = await session().geometry.deleteFaces(done.data, done.faces!.elements);
        await commitEdit(done.object.mesh_id, mesh, `Erase surface of ${findMesh(done.object.mesh_id)?.name}`, 'erase');
      } finally {
        setGhost('solids', 'erase', null);
      }
    });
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

/** A cut needs a closed solid; the message says how to get one. */
async function divide(run: (data: MeshData) => Promise<{ a: MeshData; b: MeshData }>): Promise<void> {
  const target = editable();
  if (!target) return;
  await busy('Preparing the cut', async () => {
    try {
      await previewCut(target.object.mesh_id, await run(target.data));
    } catch (error) {
      if (error instanceof GeometryError && error.code === 'empty_result') toast.info('The cut does not divide the structure.');
      else throw error;
    }
  });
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
  if (!camera || Math.hypot(last.x - first.x, last.y - first.y) < 12) return;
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
  const reach = dist(min, max);
  const center = transformPoint(target.object.transform, scale(add(min, max), 0.5));
  const sight = sightOf(camera, toLocal);
  const near = Math.max(1, dist(a.origin, center) - reach);
  const outline = done.points.map((q): [number, number] => [q.x, q.y]);
  void divide(async (data) => {
    const cutter = await session().geometry.sightPrism(outline, sight, near, near + reach * 2);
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
    const target = p.on === '3d' && !view().selectedMesh ? claim(p) : editable();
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
    const at = p.on === 'slice' ? p.world : p.hit?.point;
    if (!at) return false;
    const normal = p.on === '3d' && p.hit ? p.hit.normal : ([0, 0, 1] as Vec3);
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

let moving: { drag: GizmoDrag; object: StageObject; text: string; matrix: Matrix4Elements; vertices: Uint32Array | null; data: MeshData } | null = null;
let over: Handle | null = null;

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
/** Moves selected vertices; others within the falloff distance follow with decreasing weight. */
export function transformRegion(data: MeshData, vertices: Uint32Array, matrix: Matrix4Elements, falloffMm: number): MeshData {
  const positions = data.positions.slice();
  const weight = new Float32Array(positions.length / 3);
  for (const v of vertices) weight[v] = 1;
  if (falloffMm > 0) {
    // Shortest way along the edges, from the selection outwards.
    const { vertexNeighborOffsets: offsets, vertexNeighbors: neighbors } = topologyOf(data);
    const reached = new Float32Array(weight.length).fill(Infinity);
    for (const v of vertices) reached[v] = 0;
    let front = [...vertices];
    while (front.length) {
      const next: number[] = [];
      for (const v of front) {
        for (let i = offsets[v]; i < offsets[v + 1]; i++) {
          const n = neighbors[i];
          const d = reached[v] + Math.hypot(positions[v * 3] - positions[n * 3], positions[v * 3 + 1] - positions[n * 3 + 1], positions[v * 3 + 2] - positions[n * 3 + 2]);
          if (d < reached[n] - 1e-6 && d < falloffMm) {
            reached[n] = d;
            next.push(n);
          }
        }
      }
      front = [...new Set(next)];
    }
    for (let v = 0; v < weight.length; v++) {
      if (reached[v] < falloffMm) {
        const t = 1 - reached[v] / falloffMm;
        weight[v] = t * t * (3 - 2 * t);
      }
    }
  }
  for (let v = 0; v < weight.length; v++) {
    if (!weight[v]) continue;
    const p: Vec3 = [positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]];
    const q = transformPoint(matrix, p);
    for (let c = 0; c < 3; c++) positions[v * 3 + c] = p[c] + (q[c] - p[c]) * weight[v];
  }
  return { positions, indices: data.indices };
}
/** Applies a change in world coordinates to the object or its selected region. */
export async function transformBy(matrix: Matrix4Elements, label: string): Promise<void> {
  const target = editable();
  if (!target) return;
  const { object, data } = target;
  const name = findMesh(object.mesh_id)?.name ?? 'structure';
  const vertices = options().transform.target === 'selection' ? selectedVertices() : undefined;
  if (vertices?.length) {
    const local = multiply(invertAffine(object.transform), multiply(matrix, object.transform));
    await busy('Moving the region', () => commitEdit(object.mesh_id, transformRegion(data, vertices, local, options().transform.falloffMm / scaleOf(object.transform)), `${label} region of ${name}`, 'transform-region', true));
  } else changeObject(`${label} ${name}`, object.mesh_id, { transform: multiply(matrix, object.transform) });
}
export const resetTransform = (meshId: string): void => changeObject('Reset position', meshId, { transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] });

registerTool({
  id: 'transform',
  works: 'both',
  targets: onlySelected,
  cursor: () => (over ? 'move' : 'grab'),
  activate: () => setView({ hint: 'Drag an arrow, ring or box. Ctrl snaps to 1 mm and 5°. Moving anatomy is a simulation and marked as such.' }),
  deactivate() { moving = null; over = null; },
  down(p) {
    const camera = viewOf(p);
    const frame = transformFrame();
    const handle = frame && camera ? handleAt(frame, camera, p, p.touch) : null;
    if (!handle || !frame || !camera) return false;
    const target = editable();
    if (!target) return;
    const vertices = options().transform.target === 'selection' ? (selectedVertices() ?? null) : null;
    moving = { drag: new GizmoDrag(frame, camera, handle, p), object: target.object, data: target.data, text: '', matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], vertices };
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
    if (!moving.vertices) setLive(moving.object.mesh_id, { matrix: multiply(matrix, moving.object.transform) });
    redrawOverlays();
  },
  up() {
    const done = moving;
    moving = null;
    if (!done || !done.text) return;
    const { kind } = done.drag.handle;
    void transformBy(done.matrix, kind === 'turn' ? 'Rotate' : kind === 'scale' || kind === 'size' ? 'Scale' : 'Move').finally(() => setLive(done.object.mesh_id, null));
  },
  hover(p) {
    const camera = viewOf(p);
    const frame = transformFrame();
    over = frame && camera ? handleAt(frame, camera, p) : null;
    redrawOverlays();
  },
  key(event) {
    if (event.key !== 'Escape' || !moving) return false;
    setLive(moving.object.mesh_id, null);
    moving = null;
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
