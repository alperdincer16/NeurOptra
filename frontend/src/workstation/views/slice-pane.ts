import type { Series, Vec3 } from '@/lib/api/types';
import { formatMeasure } from '@/lib/format';
import { seriesName } from '@/lib/series';
import { along, directionLetters, dot, scale, sub } from '@/lib/vec';
import { contourPath, planeContour } from '../engine/contour';
import { live } from '../engine/live';
import type { MaskLayer, SlicePlane, VolumeLayer } from '../engine/slice-renderer';
import { betweenSlices, gridCorners, gridMiddle, gridOf, stepSlices, type Grid } from '../engine/volume';
import { session } from '../session';
import { findSeries, useCase } from '../state/case';
import { currentStage, isDrawnWith } from '../state/plan';
import { describeFrame } from '../state/frames';
import { frameOf, isOblique, PLANE_COLORS, setView, setWindow, SLICE_KINDS, sliceAxes, tiltSlices, useView, view, windowOf, type SliceKind, type ViewState } from '../state/view';
import { toolById, type SlicePointer } from '../tools/types';
import { drawSliceMarks } from './marks';
import { drawText, MONO, Pane, QUIET, SANS, strokeLine, type PanePointer } from './pane';
import { slicePanes } from './panes';
import { requestSurface } from './scene-pane';

type Gesture = 'tool' | 'cursor' | 'pan' | 'window' | 'tilt' | null;

/**
 * The series in the second pane of the comparison layout: the chosen one. Until one is chosen, and when the chosen
 * one is no longer there, it is the first series that is not the main image. A case with one series has none.
 */
export function compareSeries(state: Pick<ViewState, 'seriesId' | 'compareSeriesId'> = view(), all: Series[] = useCase.getState().series): Series | undefined {
  return all.find((series) => series.id === state.compareSeriesId) ?? all.find((series) => series.id !== state.seriesId);
}

/** Whether a series is the one that the second pane shows. */
export function inSecondPane(series: Pick<Series, 'id'>, state: Pick<ViewState, 'layout' | 'seriesId' | 'compareSeriesId'> = view()): boolean {
  return state.layout === 'images' && compareSeries(state)?.id === series.id;
}

/** The way along which the slices of a pane count up: towards superior, anterior or right, from whichever side it is seen. */
export const countingDirection = (normal: Vec3): Vec3 => scale(normal, normal[0] + normal[1] + normal[2] >= 0 ? 1 : -1);

/** Movement of the wheel that makes one slice where it arrives in small parts, as from a touchpad. */
const WHEEL_STEP = 40;
/**
 * Slices to move for one wheel event, and what is kept for the next one. A notch of a mouse wheel arrives as one
 * event of 90 to 120 pixels, depending on the browser and the system, and is always one slice. Smaller movements add
 * up until they make a slice.
 */
export function wheelSteps(rest: number, delta: number): { steps: number; rest: number } {
  if (Math.abs(delta) >= WHEEL_STEP) return { steps: Math.sign(delta), rest: 0 };
  const sum = rest + delta;
  const steps = Math.abs(sum) >= WHEEL_STEP ? Math.sign(sum) : 0;
  return { steps, rest: sum - steps * WHEEL_STEP };
}

/** One reformatted slice through the crosshair, with everything that is drawn over it. */
export class SlicePane extends Pane {
  private gesture: Gesture = null;
  private readonly contourCache = new Map<string, Path2D>();
  private pointer: PanePointer | null = null;

  constructor(host: HTMLElement, readonly kind: SliceKind, readonly compare = false) {
    super(host);
    slicePanes.add(this);
    this.invalidate();
  }
  private readonly stopFollowing = useView.subscribe((state, before) => {
    if (state.cursor !== before.cursor && !this.gesture) this.follow(before.cursor, state.cursor);
  });

  /**
   * An enlarged picture follows the crosshair when that leaves it, for example after a click on the model. Whoever has
   * moved the picture away from the crosshair keeps it there while going on slice by slice.
   */
  private follow(from: Vec3, to: Vec3): void {
    const plane = this.plane();
    if (!plane || view().slices[this.kind].mmPerPixel === null) return; // the whole image is in view
    const edge = Math.min(20, this.width / 4, this.height / 4);
    const inView = (point: Vec3) => {
      const { x, y } = this.toPane(point, plane);
      return x >= edge && y >= edge && x <= this.width - edge && y <= this.height - edge;
    };
    // How deep the slice lies says nothing about where it is shown.
    const way = sub(to, from);
    if (inView(to) || (!inView(from) && Math.hypot(dot(way, plane.right), dot(way, plane.up)) < 10)) return;
    useView.setState((s) => ({ slices: { ...s.slices, [this.kind]: { ...s.slices[this.kind], center: to } } }));
  }

  get series(): Series | undefined {
    const state = view();
    return this.compare ? compareSeries(state) : findSeries(state.seriesId);
  }

  // --------------------------------------------------------------- geometry

  /** Plane in CSS pixels. Null while no image is chosen. */
  plane(): SlicePlane | null {
    const series = this.series ?? findSeries(view().seriesId);
    if (!series || !this.width) return null;
    const state = view();
    const axes = sliceAxes(this.kind, state);
    const stored = state.slices[this.kind];
    const grid = gridOf(series);
    const middle = stored.center ?? gridMiddle(grid);
    return {
      ...axes,
      center: along(middle, axes.normal, dot(sub(state.cursor, middle), axes.normal)),
      mmPerPixel: stored.mmPerPixel ?? this.fit(grid, axes.right, axes.up, middle),
    };
  }

  private fit(grid: Grid, right: Vec3, up: Vec3, middle: Vec3): number {
    let w = 1;
    let h = 1;
    for (const corner of gridCorners(grid)) {
      const d = sub(corner, middle);
      w = Math.max(w, Math.abs(dot(d, right)) * 2);
      h = Math.max(h, Math.abs(dot(d, up)) * 2);
    }
    return Math.max(w / this.width, h / this.height) * 1.02;
  }

  toWorld(x: number, y: number, plane = this.plane()): Vec3 {
    if (!plane) return view().cursor;
    return along(along(plane.center, plane.right, (x - this.width / 2) * plane.mmPerPixel), plane.up, (this.height / 2 - y) * plane.mmPerPixel);
  }
  /** Pane pixels and signed distance from the plane in mm (positive towards the viewer). */
  toPane(p: Vec3, plane = this.plane()): { x: number; y: number; depth: number } {
    if (!plane) return { x: 0, y: 0, depth: Infinity };
    const d = sub(p, plane.center);
    return { x: this.width / 2 + dot(d, plane.right) / plane.mmPerPixel, y: this.height / 2 - dot(d, plane.up) / plane.mmPerPixel, depth: dot(d, plane.normal) };
  }

  /**
   * Moves the crosshair from slice to slice of the series in this pane. Where the pane is parallel to the slices of
   * the series, every step ends on an acquired slice; see `stepSlices`. Without a series, a step is one millimeter.
   */
  scroll(slices: number): void {
    const direction = countingDirection(sliceAxes(this.kind).normal);
    const { series } = this;
    setView({ cursor: series ? stepSlices(gridOf(series), view().cursor, direction, slices) : along(view().cursor, direction, slices) });
  }

  // --------------------------------------------------------------- drawing

  protected drawImage(target: CanvasRenderingContext2D, width: number, height: number): void {
    const { gpu, slices, images, masks } = session();
    gpu.begin(width, height, 0x000000);
    const plane = this.plane();
    const state = view();
    if (plane) {
      const volumes: VolumeLayer[] = [];
      const add = (series: Series | undefined, layer: Partial<VolumeLayer>) => {
        const image = series && images.peek(series.id, frameOf(series));
        if (!series || !image) {
          // What failed is asked for again when somebody wants it, not with every picture.
          if (series && images.state(series.id, frameOf(series))?.status !== 'error') void images.load(series, frameOf(series)).catch(() => undefined);
          return;
        }
        const w = windowOf(series);
        volumes.push({
          volume: image.texture, lower: w.center - w.width / 2, upper: w.center + w.width / 2, lut: state.luts[series.id] ?? 'gray', opacity: 1, threshold: null,
          smooth: state.smooth, slab: state.slab, ...layer,
        });
      };
      add(this.series, {});
      const { fusion } = state;
      if (fusion.seriesId && fusion.seriesId !== this.series?.id && !this.compare) add(findSeries(fusion.seriesId), { opacity: fusion.opacity, lut: fusion.lut, threshold: fusion.threshold });

      const layers: MaskLayer[] = [];
      if (state.masks.visible) {
        for (const [, volume] of masks.volumes) {
          const styles = useCase.getState().segmentations
            .filter((s) => volume.has(s.id) && !state.hiddenMasks[s.id] && isDrawnWith(s.id))
            .map((s) => ({ slot: volume.slotOf(s.id), color: s.color, emphasized: s.id === state.selectedSegmentation }))
            // The selected mask is drawn last, on top of the others.
            .sort((a, b) => Number(a.emphasized) - Number(b.emphasized));
          if (styles.length) layers.push({ masks: volume, styles, fill: state.masks.fill, outline: state.masks.outline });
        }
      }
      const ratio = width / this.width;
      slices.draw({ ...plane, mmPerPixel: plane.mmPerPixel / ratio }, width, height, volumes, layers, ratio);
    }
    gpu.present(target, width, height);
  }

  protected drawOverlay(ctx: CanvasRenderingContext2D): void {
    const plane = this.plane();
    if (!plane) return;
    const state = view();
    this.drawContours(ctx, plane);
    drawSliceMarks(ctx, this, plane);
    if (state.crosshair) this.drawCrosshair(ctx, plane);
    toolById(state.tool)?.drawSlice?.(ctx, this);
    if (state.overlayText) this.drawLabels(ctx, plane);
  }

  private drawContours(ctx: CanvasRenderingContext2D, plane: SlicePlane): void {
    const { contours, selectedMesh } = view();
    if (contours === 'off') return;
    const offset = dot(plane.center, plane.normal);
    const used = new Set<string>();
    ctx.save();
    const s = 1 / plane.mmPerPixel;
    // Path coordinates are world millimetres along right/up.
    ctx.transform(s, 0, 0, -s, this.width / 2 - dot(plane.center, plane.right) * s, this.height / 2 + dot(plane.center, plane.up) * s);
    for (const object of currentStage().objects) {
      if (contours === 'selected' ? object.mesh_id !== selectedMesh : !object.visible) continue;
      const surface = session().meshes.peek(object.version_id);
      // A layout without a 3D pane has nobody else to ask for the surfaces.
      if (!surface || surface.preview) requestSurface(object);
      if (!surface) continue;
      const key = `${object.version_id}|${surface.preview}|${object.transform.join()}|${plane.normal.join()}|${plane.right.join()}|${offset.toFixed(3)}`;
      used.add(key);
      let path = this.contourCache.get(key);
      if (!path) {
        path = contourPath(planeContour(surface.gpu, object.transform, plane.normal, offset, plane.right, plane.up));
        this.contourCache.set(key, path);
      }
      ctx.lineWidth = 3 / s;
      ctx.strokeStyle = 'rgba(5, 9, 16, 0.6)';
      ctx.stroke(path);
      ctx.lineWidth = (object.mesh_id === selectedMesh ? 1.8 : 1.3) / s;
      ctx.strokeStyle = object.color;
      ctx.stroke(path);
    }
    ctx.restore();
    if (this.contourCache.size > 120) for (const key of this.contourCache.keys()) if (!used.has(key)) this.contourCache.delete(key);
  }

  private drawCrosshair(ctx: CanvasRenderingContext2D, plane: SlicePlane): void {
    const c = this.toPane(view().cursor, plane);
    const gap = 9;
    for (const other of SLICE_KINDS) {
      if (other === this.kind) continue;
      const line = this.crossLine(other, plane);
      if (!line) continue;
      const reach = this.width + this.height;
      const color = PLANE_COLORS[other];
      for (const side of [1, -1]) {
        strokeLine(ctx, [{ x: c.x + line.x * gap * side, y: c.y + line.y * gap * side }, { x: c.x + line.x * reach * side, y: c.y + line.y * reach * side }], color, { width: 1 });
        const handle = this.handleAt(c, line, side);
        if (view().tool === 'navigate') {
          ctx.beginPath();
          ctx.arc(handle.x, handle.y, 4.5, 0, Math.PI * 2);
          ctx.fillStyle = this.nearHandle(this.pointer) ? color : 'rgba(10, 16, 27, 0.9)';
          ctx.fill();
          ctx.lineWidth = 1.5;
          ctx.strokeStyle = color;
          ctx.stroke();
        }
      }
    }
  }
  /** Screen direction of another plane's intersection line. */
  private crossLine(other: SliceKind, plane: SlicePlane): { x: number; y: number } | null {
    const n = sliceAxes(other).normal;
    const x = dot(n, plane.up);
    const y = dot(n, plane.right);
    const length = Math.hypot(x, y);
    return length > 1e-6 ? { x: x / length, y: y / length } : null;
  }
  private handleAt(c: { x: number; y: number }, line: { x: number; y: number }, side: number): { x: number; y: number } {
    const r = Math.min(this.width, this.height) * 0.36;
    return { x: c.x + line.x * r * side, y: c.y + line.y * r * side };
  }
  private nearHandle(p: PanePointer | null): boolean {
    const plane = this.plane();
    if (!p || !plane || !view().crosshair || view().tool !== 'navigate') return false;
    const c = this.toPane(view().cursor, plane);
    return SLICE_KINDS.some((other) => {
      const line = other === this.kind ? null : this.crossLine(other, plane);
      return !!line && [1, -1].some((side) => {
        const h = this.handleAt(c, line, side);
        return Math.hypot(p.x - h.x, p.y - h.y) < (p.touch ? 20 : 10);
      });
    });
  }

  private drawLabels(ctx: CanvasRenderingContext2D, plane: SlicePlane): void {
    const state = view();
    const { series } = this;
    const letters = { font: `600 12px ${SANS}`, color: '#ffffff' };
    const w = this.width;
    const h = this.height;
    const opposite = (v: Vec3): Vec3 => [-v[0], -v[1], -v[2]];
    drawText(ctx, directionLetters(plane.right), w - 10, h / 2, { ...letters, align: 'right', baseline: 'middle' });
    drawText(ctx, directionLetters(opposite(plane.right)), 10, h / 2, { ...letters, baseline: 'middle' });
    drawText(ctx, directionLetters(plane.up), w / 2, 18, { ...letters, align: 'center' });
    drawText(ctx, directionLetters(opposite(plane.up)), w / 2, h - 10, { ...letters, align: 'center' });
    if (!series) {
      if (this.compare) drawText(ctx, 'No second series to compare', w / 2, h / 2 - 14, { font: `12px ${SANS}`, align: 'center', color: QUIET });
      return;
    }

    const title = { axial: 'Axial', coronal: 'Coronal', sagittal: 'Sagittal' }[this.kind] + (isOblique(state.axes) ? ' oblique' : '');
    drawText(ctx, title, 10, 18, { font: `600 12px ${SANS}`, color: PLANE_COLORS[this.kind] });
    const frame = frameOf(series);
    const image = session().images.peek(series.id, frame);
    const load = session().images.state(series.id, frame);
    let line = 34;
    const note = (text: string, color = QUIET) => {
      drawText(ctx, text, 10, line, { color });
      line += 16;
    };
    if (w > 220) note(seriesName(series).slice(0, 26));
    if (series.frames > 1) note(`Volume ${describeFrame(series, frame)}`);
    const overlay = this.compare ? undefined : findSeries(state.fusion.seriesId);
    if (overlay && overlay.id !== series.id && w > 220) note(`Overlay ${seriesName(overlay).slice(0, 26)}${overlay.frames > 1 ? `, volume ${describeFrame(overlay, frameOf(overlay))}` : ''}`);
    if (image && image.texture.reduction > 1 && w > 260) note(`shown at 1/${image.texture.reduction} resolution`, '#e5ab4f');
    // The picture is then a mix of the two. A slab is one of many slices, and its thickness is written on the other side.
    if (image && state.smooth && state.slab.mode === 'none' && betweenSlices(gridOf(series), state.cursor, plane.normal)) note('between two slices');
    if (!image) {
      const text = load?.status === 'error' ? load.message : `Loading image ${load?.status === 'loading' ? `${Math.round(load.progress * 100)}%` : ''}`;
      drawText(ctx, text, w / 2, h / 2 - 14, { font: `12px ${SANS}`, align: 'center', color: load?.status === 'error' ? '#f0847c' : QUIET });
      return;
    }
    const wl = windowOf(series);
    const digits = wl.width < 10 ? 2 : 0;
    const value = image.volume.valueAt(state.cursor);
    const unit = series.unit === 'HU' ? ' HU' : '';
    drawText(ctx, `W ${wl.width.toFixed(digits)}  L ${wl.center.toFixed(digits)}`, 10, h - 26, { color: QUIET });
    drawText(ctx, value === null ? 'outside the image' : `${unit ? '' : 'Value '}${value.toFixed(Number.isInteger(value) ? 0 : 3)}${unit}`, 10, h - 10);
    const letter = ({ axial: ['S', 'I'], coronal: ['A', 'P'], sagittal: ['R', 'L'] } as const)[this.kind];
    const position = state.cursor[{ axial: 2, coronal: 1, sagittal: 0 }[this.kind]];
    if (!isOblique(state.axes)) drawText(ctx, `${letter[position >= 0 ? 0 : 1]} ${Math.abs(position).toFixed(1)} mm`, w - 10, 18, { align: 'right' });
    if (state.slab.mode !== 'none') {
      drawText(ctx, `${{ mip: 'MIP', minip: 'MinIP', mean: 'Mean' }[state.slab.mode]} ${state.slab.thicknessMm} mm`, w - 10, 34, { align: 'right', color: '#e5ab4f' });
    }
    this.drawScale(ctx, plane);
  }

  private drawScale(ctx: CanvasRenderingContext2D, plane: SlicePlane): void {
    const target = Math.min(120, this.width * 0.25) * plane.mmPerPixel;
    const length = [1, 2, 5, 10, 20, 50, 100, 200].filter((v) => v <= target).at(-1);
    if (!length || this.width < 240) return;
    const px = length / plane.mmPerPixel;
    const x = this.width - 10;
    const y = this.height - 12;
    strokeLine(ctx, [{ x: x - px, y: y - 4 }, { x: x - px, y }, { x, y }, { x, y: y - 4 }], '#e6ecf5', { width: 1.2 });
    drawText(ctx, formatMeasure(length, 'mm').replace('.0', ''), x - px / 2, y - 6, { align: 'center', font: `10px ${MONO}` });
  }

  // ------------------------------------------------------------- interaction

  private pointerFor(p: PanePointer): SlicePointer {
    return { ...p, on: 'slice', pane: this, world: this.toWorld(p.x, p.y) };
  }
  private tool() {
    // While the plan is played, the step on the screen changes by itself.
    const tool = live.playback ? undefined : toolById(view().tool);
    return tool && tool.works !== '3d' ? tool : null;
  }

  protected onDown(p: PanePointer): void {
    if (view().activePane !== this.kind) setView({ activePane: this.kind });
    this.pointer = p;
    if (p.button === 1 || (p.button === 0 && p.shift && !this.tool())) this.gesture = 'pan';
    else if (p.button === 2) this.gesture = 'window';
    else if (this.nearHandle(p)) this.gesture = 'tilt';
    else if (this.tool()?.down && this.tool()!.down!(this.pointerFor(p)) !== false) this.gesture = 'tool';
    else {
      this.gesture = 'cursor';
      setView({ cursor: this.toWorld(p.x, p.y) });
    }
    this.updateCursor(p);
  }

  protected onMove(p: PanePointer, dx: number, dy: number): void {
    this.pointer = p;
    const plane = this.plane();
    if (!plane) return;
    if (this.gesture === 'tool') this.tool()?.move?.(this.pointerFor(p), dx, dy);
    else if (this.gesture === 'cursor') setView({ cursor: this.toWorld(p.x, p.y) });
    else if (this.gesture === 'pan') this.panBy(dx, dy);
    else if (this.gesture === 'window') this.adjustWindow(dx, dy);
    else if (this.gesture === 'tilt') {
      const c = this.toPane(view().cursor, plane);
      const angle = (x: number, y: number) => Math.atan2(c.y - y, x - c.x);
      const turn = angle(p.x, p.y) - angle(p.x - dx, p.y - dy);
      // Counter-clockwise on screen is a positive rotation about the direction towards the viewer.
      tiltSlices(plane.normal, Math.atan2(Math.sin(turn), Math.cos(turn)));
    }
  }

  protected onUp(p: PanePointer): void {
    if (this.gesture === 'tool') this.tool()?.up?.(this.pointerFor(p));
    this.gesture = null;
    this.updateCursor(p);
  }

  protected onHover(p: PanePointer): void {
    const before = this.nearHandle(this.pointer);
    this.pointer = p;
    this.tool()?.hover?.(this.pointerFor(p));
    if (before !== this.nearHandle(p)) this.invalidateOverlay();
    this.updateCursor(p);
  }
  protected onLeave(): void {
    this.pointer = null;
    this.tool()?.leave?.();
    this.invalidateOverlay();
  }
  protected onDoubleClick(p: PanePointer): void {
    this.tool()?.doubleClick?.(this.pointerFor(p));
  }

  protected onWheel(p: PanePointer, delta: number): void {
    if (p.ctrl) return this.zoomAt(p.x, p.y, Math.exp(-delta * 0.002));
    if ((p.alt || p.shift) && this.tool()?.wheel?.(this.pointerFor(p), delta)) return;
    const { steps, rest } = wheelSteps(this.wheelRest, delta);
    this.wheelRest = rest;
    if (steps) this.scroll(-steps);
  }
  private wheelRest = 0;

  protected onPinch(dx: number, dy: number, scale: number): void {
    this.panBy(dx, dy);
    this.zoomAt(this.width / 2, this.height / 2, scale);
  }

  private store(center: Vec3, mmPerPixel: number): void {
    useView.setState((s) => {
      const next = { ...s.slices, [this.kind]: { center, mmPerPixel } };
      // One scale for all panes, as readers expect when comparing planes.
      for (const kind of SLICE_KINDS) if (kind !== this.kind && next[kind].mmPerPixel !== null) next[kind] = { ...next[kind], mmPerPixel };
      return { slices: next };
    });
  }
  panBy(dx: number, dy: number): void {
    const plane = this.plane();
    if (plane) this.store(along(along(plane.center, plane.right, -dx * plane.mmPerPixel), plane.up, dy * plane.mmPerPixel), plane.mmPerPixel);
  }
  zoomAt(x: number, y: number, factor: number): void {
    const plane = this.plane();
    if (!plane) return;
    const mmPerPixel = Math.min(5, Math.max(0.02, plane.mmPerPixel / factor));
    const anchor = this.toWorld(x, y, plane);
    const center = along(along(anchor, plane.right, -(x - this.width / 2) * mmPerPixel), plane.up, -(this.height / 2 - y) * mmPerPixel);
    this.store(center, mmPerPixel);
  }

  private adjustWindow(dx: number, dy: number): void {
    const { series } = this;
    if (!series) return;
    const w = windowOf(series);
    const range = Math.max(series.intensity.p99 - series.intensity.p01, 1e-6);
    const speed = Math.max(w.width, range * 0.05) / 260;
    setWindow(series.id, { center: w.center - dy * speed, width: Math.max(range * 0.002, w.width + dx * speed) });
  }

  private updateCursor(p: PanePointer): void {
    const tool = this.tool();
    this.element.style.cursor =
      this.gesture === 'pan' ? 'grabbing' : this.gesture === 'window' ? 'ns-resize' : this.gesture === 'tilt' || this.nearHandle(p) ? 'alias' : (tool?.cursor?.(this.pointerFor(p)) ?? 'crosshair');
  }

  override dispose(): void {
    slicePanes.delete(this);
    this.stopFollowing();
    super.dispose();
  }
}
