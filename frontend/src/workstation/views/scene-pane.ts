import type * as THREE from 'three';
import type { CameraState, ClipPlane, PlanStage, StageObject, Vec3 } from '@/lib/api/types';
import { add, along, dist, dot, frameMatrix, IDENTITY, norm, scale, sub, transformPoint } from '@/lib/vec';
import { frameOutline, frameSphere, orbit, pan, STANDARD_VIEWS, ViewProjection, withAngle, zoom, type Sphere, type StandardView } from '../engine/camera';
import { live } from '../engine/live';
import { raycast, SceneRenderer, type HalfSpace, type PickHit, type SceneItem, type SlicePlaneItem, type VolumeRendering } from '../engine/scene-renderer';
import { resolveTransfer, transferTexture, veilAlong } from '../engine/transfer';
import { gridCorners, gridOf } from '../engine/volume';
import { session } from '../session';
import { findMesh, findSeries } from '../state/case';
import { currentStage } from '../state/plan';
import { frameOf, PLANE_COLORS, setView, SLICE_KINDS, sliceAxes, view, windowOf } from '../state/view';
import { toolById, type ScenePointer, type Tool } from '../tools/types';
import { decorations, drawSceneMarks } from './marks';
import { drawText, Pane, SANS, type PanePointer } from './pane';
import { redrawScenes, scenePanes } from './panes';

export const SCENE_BACKGROUND = '#0b1220';
type Gesture = 'tool' | 'orbit' | 'pan' | 'widget' | null;

/** What to show instead of the active step: another one beside it, or a picture that is never on screen. */
export interface SceneSource {
  label: string;
  stage: PlanStage;
  /** A view of its own instead of the shared one */
  camera?: CameraState | null;
  /** Shown exactly like this, e.g. halfway from one step to the next */
  objects?: StageObject[];
  /** Whether fiber tracts are shown. Without a word, they are unless a structure is isolated */
  tracts?: boolean;
}

/** The old shape of a structure that fades out between two steps has an id of its own (`blendStages` in timeline/player.ts). It is still that structure. */
const structureOf = (id: string): string => id.replace(/:before$/, '');

const WIDGET = { size: 34, margin: 46 };

/** Simplified surfaces have triangles of a few millimeters. */
const COARSE_MM = 0.4;

/** The 3D view of one step. All 3D panes share the camera, so comparisons stay aligned. */
export class ScenePane extends Pane {
  private readonly renderer = new SceneRenderer(session().gpu);
  private gesture: Gesture = null;
  private moving = false;
  private settle: ReturnType<typeof setTimeout> | undefined;
  private lastFrame = 0;
  private slow = 0;
  private transfer: { key: string; value: ReturnType<typeof transferTexture> } | null = null;
  private pressed: PanePointer | null = null;
  source: SceneSource | null = null;
  /** Whether the names of structures are drawn, if the view shows them */
  names = true;

  constructor(host: HTMLElement) {
    super(host);
    scenePanes.add(this);
    this.invalidate();
  }

  /** Nothing in the pane is being moved */
  get resting(): boolean {
    return !this.moving && !this.playing && (!!this.source || !live.objects.size);
  }

  setSource(source: SceneSource | null): void {
    this.source = source;
    this.invalidate();
  }

  // ----------------------------------------------------------------- scene

  private get playing() {
    return this.source ? null : live.playback;
  }
  /** The step that is drawn: while the timeline plays not the active one, but the one it passes */
  get stage(): PlanStage {
    return this.source?.stage ?? this.playing?.stage ?? currentStage();
  }
  objects(): StageObject[] {
    if (this.source?.objects) return this.source.objects.filter((object) => object.visible);
    const { isolated } = view();
    const objects = this.playing?.objects ?? this.stage.objects;
    return objects.filter((object) => object.visible && (!isolated || isolated.includes(structureOf(object.mesh_id))));
  }

  clipsFor(meshId: string, clips: ClipPlane[] = this.stage.clips): HalfSpace[] {
    return clips.filter((clip) => clip.enabled && (!clip.scope || clip.scope.includes(structureOf(meshId))));
  }

  items(): SceneItem[] {
    const state = view();
    const { meshes } = session();
    const items: SceneItem[] = [];
    const aim = this.source || this.playing ? null : live.aim?.();
    for (const object of this.objects()) {
      const preview = this.source || this.playing ? undefined : live.objects.get(object.mesh_id);
      let mesh = preview?.mesh ?? this.playing?.meshes.get(object.mesh_id);
      if (!mesh) {
        const surface = meshes.peek(object.version_id);
        if (!surface || surface.preview) requestSurface(object);
        if (!surface) continue;
        mesh = surface.gpu;
      }
      const selected = !this.source && !this.playing && object.mesh_id === state.selectedMesh;
      const raised = aim?.targets.includes(object.mesh_id);
      // Nothing left to aim at, nothing to look through
      const faded = !!aim?.targets.length && aim.above.includes(object.mesh_id);
      const item: SceneItem = {
        id: object.mesh_id,
        mesh,
        matrix: preview?.matrix ?? object.transform,
        color: object.color,
        opacity: preview?.opacity ?? (faded ? Math.min(0.2, object.opacity) : raised ? 1 : object.opacity),
        material: object.material ?? 'tissue',
        wireframe: object.wireframe,
        clips: this.clipsFor(object.mesh_id),
        highlight: selected && state.mode !== 'review' ? 'selected' : !this.playing && object.mesh_id === state.hoveredMesh ? 'hover' : null,
        heat: live.heat && !preview?.mesh && live.heat.versionId === object.version_id && !this.source ? live.heat : null,
        carve: preview?.carve,
        live: preview?.surface,
      };
      const block = preview?.block;
      if (!block) items.push(item);
      else {
        // The block is in world coordinates already.
        items.push({ ...item, box: { min: block.min, max: block.max, show: 'outside' } });
        items.push({ ...item, part: 'block', mesh: block.mesh, matrix: IDENTITY, heat: null, box: { min: block.min, max: block.max, show: 'inside' } });
      }
    }
    return items;
  }

  /** Holds the visible surfaces; the depth range adds what else is drawn. */
  sphere(items: SceneItem[] = this.items()): Sphere {
    const spheres = items.map((item) => {
      const { center, radius } = item.live?.sphere ?? item.mesh.sphere;
      const m = item.matrix;
      return { center: transformPoint(m, center), radius: radius * Math.max(Math.hypot(m[0], m[1], m[2]), Math.hypot(m[4], m[5], m[6]), Math.hypot(m[8], m[9], m[10])) };
    });
    if (!spheres.length) {
      const series = findSeries(view().seriesId);
      if (!series) return { center: [0, 0, 0], radius: 120 };
      const corners = gridCorners(gridOf(series));
      const center = scale(corners.reduce((sum, p) => add(sum, p)), 1 / 8);
      return { center, radius: dist(center, corners[0]) };
    }
    let { center, radius } = spheres[0];
    for (const s of spheres.slice(1)) {
      const d = dist(center, s.center);
      if (d + s.radius <= radius) continue;
      if (d + radius <= s.radius) ({ center, radius } = s);
      else {
        const r = (d + radius + s.radius) / 2;
        center = along(center, scale(sub(s.center, center), 1 / d), r - radius);
        radius = r;
      }
    }
    return { center, radius };
  }

  camera(): CameraState {
    return this.chosenCamera ?? this.framed('anterior');
  }
  /** Null until somebody turned the model or chose a view */
  private get chosenCamera(): CameraState | null {
    return this.source?.camera ?? this.playing?.camera ?? view().camera;
  }
  private framed(name: StandardView): CameraState {
    const { from, up } = STANDARD_VIEWS[name];
    return this.fitted(this.items(), from, up);
  }
  /** Surfaces from a direction, as large as the pane allows, with the paths if everything is meant. Without surfaces, the space that the image takes. */
  private fitted(items: SceneItem[], from: Vec3, up: Vec3, projection: { fov?: number; orthographic?: boolean } = {}, all = true): CameraState {
    const options = { ...projection, aspect: this.width / Math.max(1, this.height) };
    const points = items.flatMap(outline);
    if (points.length && all) for (const path of this.stage.trajectories) if (path.visible) points.push(...path.points);
    return points.length ? frameOutline(points, from, up, options) : frameSphere(this.sphere(items), from, up, options);
  }

  projection(width = this.width, height = this.height, items = this.items()): ViewProjection {
    return new ViewProjection(this.camera(), width, height, depthSphere(this.sphere(items), this.beyond()));
  }

  /** Trajectories, fiber tracts and what the active tool shows: three.js objects in world coordinates. */
  private extras(): { solids: THREE.Object3D[]; glass: THREE.Object3D[] } {
    const ghosts = this.source || this.playing ? null : live;
    const { solids, glass } = decorations(this.stage, this.chosenCamera, this.source?.tracts ?? !view().isolated);
    return {
      solids: [...solids, ...(ghosts?.solids.values() ?? []), ...(ghosts?.selection ? [ghosts.selection] : [])],
      glass: [...glass, ...(ghosts?.glass.values() ?? [])],
    };
  }

  /** Extent of what is drawn besides the surfaces: the image in 3D and the extras. */
  private beyond(): Sphere[] {
    const state = view();
    const spheres: Sphere[] = [];
    const series = findSeries(state.seriesId);
    // Volume rendering and the slice planes fill the image, however little of the anatomy is shown.
    if (series && (state.volume.enabled || SLICE_KINDS.some((kind) => state.planesIn3d[kind]))) {
      for (const corner of gridCorners(gridOf(series))) spheres.push({ center: corner, radius: 0 });
    }
    const { solids, glass } = this.extras();
    for (const object of [...solids, ...glass]) {
      object.updateWorldMatrix(true, true);
      object.traverse((part) => {
        const geometry = (part as THREE.Mesh).geometry as THREE.BufferGeometry | undefined;
        if (!geometry?.getAttribute('position')?.count) return;
        if (!geometry.boundingSphere) geometry.computeBoundingSphere();
        const sphere = geometry.boundingSphere!.clone().applyMatrix4(part.matrixWorld);
        spheres.push({ center: sphere.center.toArray(), radius: sphere.radius });
      });
    }
    return spheres;
  }

  /** Always in full quality, also while the view still moves. */
  override picture(ratio: number): HTMLCanvasElement {
    const { moving } = this;
    this.moving = false;
    try {
      return super.picture(ratio);
    } finally {
      this.moving = moving;
    }
  }

  protected drawImage(target: CanvasRenderingContext2D, width: number, height: number): void {
    const { gpu } = session();
    const now = performance.now();
    if (this.moving) {
      // Lower the resolution while turning when the graphics card cannot keep up.
      const interval = now - this.lastFrame;
      if (interval < 1000) this.slow = Math.min(1, Math.max(0, this.slow + (interval > 45 ? 0.25 : interval < 24 ? -0.05 : 0)));
    }
    this.lastFrame = now;
    const quality = this.moving ? (gpu.software ? 0.5 : 1 - 0.45 * this.slow) : 1;
    const w = Math.max(2, Math.round(width * quality));
    const h = Math.max(2, Math.round(height * quality));
    this.render(w, h);
    gpu.present(target, w, h, width, height);
  }

  /** Draws into the shared canvas. */
  render(width: number, height: number, options: { background?: string; coarse?: boolean } = {}): void {
    const background = options.background ?? SCENE_BACKGROUND;
    session().gpu.begin(width, height, background);
    const items = this.items();
    const { solids, glass } = this.extras();
    const projection = this.projection(width, height, items);
    // Up close, the missing triangles would show even in a small picture.
    const coarse = !!options.coarse && projection.mmPerPixel(projection.state.target) > COARSE_MM;
    this.renderer.draw({
      view: projection,
      background,
      items,
      solids,
      glass,
      planes: this.slicePlanes(),
      volume: this.volume(),
      cutImage: this.cutImage(),
      moving: this.moving || coarse,
    }, width, height);
  }

  private currentImage() {
    const series = findSeries(view().seriesId);
    if (!series) return null;
    const frame = frameOf(series);
    const loaded = session().images.peek(series.id, frame);
    if (!loaded) {
      // What failed is asked for again when somebody wants it, not with every picture.
      if (session().images.state(series.id, frame)?.status !== 'error') void session().images.load(series, frame).catch(() => undefined);
      return null;
    }
    const w = windowOf(series);
    return { series, volume: loaded.texture, lower: w.center - w.width / 2, upper: w.center + w.width / 2 };
  }
  private cutImage() {
    return view().imageOnCuts && this.stage.clips.some((clip) => clip.enabled) ? this.currentImage() : null;
  }

  private slicePlanes(): SlicePlaneItem[] {
    const state = view();
    const shown = SLICE_KINDS.filter((kind) => state.planesIn3d[kind]);
    const image = shown.length ? this.currentImage() : null;
    if (!image) return [];
    const corners = gridCorners(gridOf(image.series));
    return shown.map((kind) => {
      const { right, up, normal } = sliceAxes(kind);
      const extent = (axis: Vec3) => {
        const values = corners.map((corner) => dot(corner, axis));
        return [Math.min(...values), Math.max(...values)];
      };
      const [r0, r1] = extent(right);
      const [u0, u1] = extent(up);
      const center = add(add(scale(right, (r0 + r1) / 2), scale(up, (u0 + u1) / 2)), scale(normal, dot(state.cursor, normal)));
      return { matrix: frameMatrix(right, up, normal, center), halfWidth: (r1 - r0) / 2, halfHeight: (u1 - u0) / 2, image, border: PLANE_COLORS[kind] };
    });
  }

  /** The images as they are drawn in the scene */
  volume(): VolumeRendering | null {
    const { volume } = view();
    const image = volume.enabled ? this.currentImage() : null;
    if (!image) return null;
    const preset = resolveTransfer(volume.transfer, image.series);
    const key = `${preset}|${image.series.id}|${preset === 'mip' ? `${image.lower}:${image.upper}` : ''}`;
    if (this.transfer?.key !== key) {
      this.transfer?.value.texture.dispose();
      this.transfer = { key, value: transferTexture(preset, image.series) };
    }
    const { texture, lower, upper, mip } = this.transfer.value;
    return { image: image.volume, transfer: texture, lower: mip ? image.lower : lower, upper: mip ? image.upper : upper, mip, density: volume.density * 1.6, clips: this.stage.clips.filter((clip) => clip.enabled && !clip.scope) };
  }

  protected drawOverlay(ctx: CanvasRenderingContext2D): void {
    if (this.playing) return;
    const projection = this.projection();
    drawSceneMarks(ctx, this, projection);
    if (!this.source) toolById(view().tool)?.drawScene?.(ctx, this);
    this.drawWidget(ctx, projection);
    if (this.source?.label) drawText(ctx, this.source.label, 12, 20, { font: `600 12px ${SANS}` });
    else if (!this.source && scenePanes.size > 1) drawText(ctx, this.stage.name, 12, 20, { font: `600 12px ${SANS}` });
  }

  // ---------------------------------------------------------------- widget

  private widgetPoints(projection: ViewProjection): { view: StandardView; letter: string; x: number; y: number; depth: number }[] {
    const { right, up, forward } = projection.axes;
    const cx = WIDGET.margin;
    const cy = this.height - WIDGET.margin;
    const letters: [StandardView, string][] = [['right', 'R'], ['left', 'L'], ['anterior', 'A'], ['posterior', 'P'], ['superior', 'S'], ['inferior', 'I']];
    return letters.map(([name, letter]) => {
      const d = STANDARD_VIEWS[name].from;
      return { view: name, letter, x: cx + dot(d, right) * WIDGET.size, y: cy - dot(d, up) * WIDGET.size, depth: dot(d, forward) };
    });
  }
  private drawWidget(ctx: CanvasRenderingContext2D, projection: ViewProjection): void {
    if (this.width < 200) return;
    const cx = WIDGET.margin;
    const cy = this.height - WIDGET.margin;
    const color: Record<string, string> = { R: PLANE_COLORS.sagittal, L: PLANE_COLORS.sagittal, A: PLANE_COLORS.coronal, P: PLANE_COLORS.coronal, S: PLANE_COLORS.axial, I: PLANE_COLORS.axial };
    for (const p of this.widgetPoints(projection).sort((a, b) => b.depth - a.depth)) {
      ctx.globalAlpha = p.depth > 0.35 ? 0.35 : 1;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(p.x, p.y);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = color[p.letter];
      ctx.stroke();
      drawText(ctx, p.letter, p.x, p.y, { font: `600 12px ${SANS}`, color: '#ffffff', align: 'center', baseline: 'middle' });
    }
    ctx.globalAlpha = 1;
  }
  private widgetAt(p: PanePointer): StandardView | null {
    if (Math.hypot(p.x - WIDGET.margin, p.y - (this.height - WIDGET.margin)) > WIDGET.size + 14) return null;
    const near = this.widgetPoints(this.projection()).filter((w) => w.depth < 0.35).map((w) => ({ w, d: Math.hypot(w.x - p.x, w.y - p.y) })).sort((a, b) => a.d - b.d)[0];
    return near && near.d < 13 ? near.w.view : null;
  }

  // --------------------------------------------------------------- picking

  /** The structure that is seen at a pane position. With `targets`, the nearest surface of these: a tool finds none on the face that a clip plane cuts. */
  pick(x: number, y: number, targets: string[] | null = null): PickHit | null {
    const ray = this.projection().rayAt(x, y);
    // Glass-like structures are looked through unless they are the target.
    const items = this.items().filter((item) => (targets ? targets.includes(item.id) : item.opacity > 0.25));
    const hit = raycast(items, ray.origin, ray.direction)[0] ?? null;
    if (!hit || targets) return hit && hit.face < 0 ? null : hit;
    const volume = this.volume();
    return volume && veilAlong(volume, ray.origin, ray.direction, hit.distance).passing < 0.25 ? null : hit;
  }
  /** Where the images drawn in the scene get dense at a pane position: what is seen there if no structure is. */
  inVolume(x: number, y: number): Vec3 | null {
    const volume = this.volume();
    if (!volume) return null;
    const ray = this.projection().rayAt(x, y);
    const { half } = veilAlong(volume, ray.origin, ray.direction);
    return half === null ? null : along(ray.origin, ray.direction, half);
  }
  pickAll(x: number, y: number, targets: string[] | null = null): PickHit[] {
    const ray = this.projection().rayAt(x, y);
    return raycast(this.items().filter((item) => !targets || targets.includes(item.id)), ray.origin, ray.direction);
  }

  private hovered: ScenePointer | null = null;
  /**
   * The tool that works here. Tools measure and change the active step. So none works where another step is seen: in the
   * pane for comparison, and while the steps play. The model can still be turned and moved there.
   */
  private tool(): Tool | null {
    const tool = toolById(view().tool);
    return tool && tool.works !== 'slice' && !this.source && !this.playing ? tool : null;
  }
  /** The tool that the button was pressed with. It is told when the button is let go, whatever is shown by then. */
  private using: Tool | null = null;
  private pointerFor(p: PanePointer): ScenePointer {
    return { ...p, on: '3d', pane: this, hit: this.pick(p.x, p.y, this.tool()?.targets?.() ?? null) };
  }

  // ------------------------------------------------------------ navigation

  /** Marks the camera as moving; full quality returns shortly after the last change. */
  move(camera: CameraState): void {
    const angle = live.playback?.angle;
    scenePanes.forEach((pane) => pane.startMoving());
    setView({ camera: angle === undefined ? camera : withAngle(camera, angle) });
  }
  private startMoving(): void {
    this.moving = true;
    clearTimeout(this.settle);
    this.settle = setTimeout(() => {
      this.moving = false;
      this.invalidate();
    }, 160);
  }

  protected onDown(p: PanePointer): void {
    if (view().activePane !== '3d') setView({ activePane: '3d' });
    this.pressed = p;
    const tool = this.tool();
    const widget = p.button === 0 ? this.widgetAt(p) : null;
    if (widget) {
      this.gesture = 'widget';
      this.lookFrom(widget);
    } else if (p.button === 1 || (p.button === 0 && p.shift && !tool) || (p.button === 2 && (!tool || p.shift))) this.gesture = 'pan';
    else if (p.button === 0 && tool?.down && tool.down(this.pointerFor(p)) !== false) {
      this.gesture = 'tool';
      this.using = tool;
    } else this.gesture = 'orbit';
    this.updateCursor(p);
  }
  protected onMove(p: PanePointer, dx: number, dy: number): void {
    if (this.pressed && Math.hypot(p.x - this.pressed.x, p.y - this.pressed.y) > (p.touch ? 10 : 4)) this.pressed = null;
    if (this.gesture === 'tool') return this.tool()?.move?.(this.pointerFor(p), dx, dy);
    const camera = this.camera();
    if (this.gesture === 'orbit') {
      const speed = Math.PI / Math.max(280, Math.min(this.width, this.height));
      this.move(p.alt ? orbit(camera, 0, 0, dx * speed) : orbit(camera, dx * speed, dy * speed));
    } else if (this.gesture === 'pan') this.panBy(dx, dy);
  }
  panBy(dx: number, dy: number): void {
    this.move(pan(this.camera(), dx / this.height, -dy / this.height));
  }
  protected onUp(p: PanePointer): void {
    if (this.gesture === 'tool') this.using?.up?.(this.pointerFor(p));
    else if (this.gesture === 'orbit' && this.pressed && p.button === 0) this.tool()?.click?.(this.pointerFor(p));
    this.pressed = null;
    this.gesture = null;
    this.using = null;
    this.updateCursor(p);
  }
  protected onHover(p: PanePointer): void {
    this.hovered = this.tool() ? this.pointerFor(p) : null;
    if (this.hovered) this.tool()?.hover?.(this.hovered);
    this.updateCursor(p);
  }
  protected onLeave(): void {
    this.tool()?.leave?.();
    if (view().hoveredMesh) setView({ hoveredMesh: null });
  }
  protected onDoubleClick(p: PanePointer): void {
    const tool = this.tool();
    if (tool?.doubleClick) return tool.doubleClick(this.pointerFor(p));
    const hit = this.pick(p.x, p.y);
    if (!hit) return;
    // Turn around the point that was double-clicked from now on.
    const camera = this.camera();
    const shift = sub(hit.point, camera.target);
    const { forward } = this.projection().axes;
    const lateral = along(shift, forward, -dot(shift, forward));
    this.move({ ...camera, target: hit.point, position: add(camera.position, lateral) });
  }
  protected onWheel(p: PanePointer, delta: number): void {
    if ((p.alt || p.shift) && this.tool()?.wheel?.(this.pointerFor(p), delta)) return;
    const camera = this.camera();
    const anchor = this.pick(p.x, p.y)?.point ?? this.projection().onPlaneThrough(camera.target, p.x, p.y) ?? camera.target;
    this.move(zoom(camera, Math.exp(-delta * 0.0016), anchor));
  }
  protected onPinch(dx: number, dy: number, scaleBy: number, turn: number): void {
    this.move(orbit(zoom(pan(this.camera(), dx / this.height, -dy / this.height), scaleBy), 0, 0, turn));
  }

  lookFrom(name: StandardView): void {
    this.frame(undefined, STANDARD_VIEWS[name]);
  }
  /** Whether any part of a structure lies inside the pane */
  shows(meshId: string): boolean {
    const items = this.items().filter((item) => item.id === meshId);
    const projection = this.projection(this.width, this.height, items);
    const seen = items.flatMap(outline).map((point) => projection.project(point)).filter((point) => point.visible);
    const [x, y] = [seen.map((p) => p.x), seen.map((p) => p.y)];
    return seen.length > 0 && Math.max(...x) > 0 && Math.min(...x) < this.width && Math.max(...y) > 0 && Math.min(...y) < this.height;
  }
  /** Shows everything, or one structure, from the current direction or another one. */
  frame(meshId?: string, look?: { from: Vec3; up: Vec3 }): void {
    const items = this.items();
    const chosen = meshId ? items.filter((item) => item.id === meshId) : items;
    const { position, target, up, fov, orthographic } = this.camera();
    this.move(this.fitted(chosen.length ? chosen : items, look?.from ?? sub(position, target), look?.up ?? up, { fov, orthographic }, !meshId || !chosen.length));
  }

  private updateCursor(p: PanePointer): void {
    const tool = this.tool();
    this.element.style.cursor =
      this.gesture === 'orbit' || this.gesture === 'pan' ? 'grabbing' : this.widgetAt(p) ? 'pointer' : tool ? (tool.cursor?.({ ...p, on: '3d', pane: this, hit: this.hovered?.x === p.x && this.hovered.y === p.y ? this.hovered.hit : null }) ?? 'crosshair') : 'grab';
  }

  override dispose(): void {
    clearTimeout(this.settle);
    scenePanes.delete(this);
    this.transfer?.value.texture.dispose();
    this.renderer.dispose();
    super.dispose();
  }
}

/** The outermost points of a surface where it is placed. The shape in hand of a tool changes too often for that; its sphere stands in. */
export function outline(item: Pick<SceneItem, 'live' | 'matrix'> & { mesh: { prepared: { support: Float32Array } } }): Vec3[] {
  if (item.live) {
    const { center, radius } = item.live.sphere;
    const directions = Array.from({ length: 27 }, (_, i): Vec3 => [(i % 3) - 1, (Math.floor(i / 3) % 3) - 1, Math.floor(i / 9) - 1]).filter((d) => norm(d) > 0);
    return directions.map((d) => transformPoint(item.matrix, along(center, d, radius / norm(d))));
  }
  const { support } = item.mesh.prepared;
  return Array.from({ length: support.length / 3 }, (_, i) => transformPoint(item.matrix, [support[i * 3], support[i * 3 + 1], support[i * 3 + 2]]));
}

/**
 * The sphere that the depth range of a view is made for: the surfaces with room around them for tools and marks, grown
 * until it holds everything else that is drawn. Its center stays with the surfaces.
 */
export function depthSphere(surfaces: Sphere, others: Sphere[]): Sphere {
  let radius = Math.max(surfaces.radius * 1.35, 60);
  for (const other of others) {
    const reach = dist(surfaces.center, other.center) + other.radius;
    // What has no known size, such as a surface while it is sculpted, is left to the room around the surfaces.
    if (Number.isFinite(reach)) radius = Math.max(radius, reach);
  }
  return { center: surfaces.center, radius };
}

/**
 * Loads what a step shows. Triangle counts are only known for current versions; others load as if large.
 * A version made in the browser has nothing to load: the store unpacks it when it was put aside to save memory.
 * This runs with every picture that is drawn, so a surface that could not be loaded is only asked for `again` by the user.
 */
export function requestSurface(object: Pick<StageObject, 'mesh_id' | 'version_id'>, again = false): void {
  const { meshes } = session();
  if (!again && meshes.error(object.version_id)) return;
  const mesh = findMesh(object.mesh_id);
  const version = [mesh?.current_version, mesh?.original_version].find((v) => v?.id === object.version_id);
  // A surface that the store still prepares is announced by the store; asking again at once would only repeat this.
  void meshes.load({ id: object.version_id, triangle_count: version?.triangle_count ?? 100_000 }).then(() => meshes.peek(object.version_id) && redrawScenes(), () => undefined);
}

