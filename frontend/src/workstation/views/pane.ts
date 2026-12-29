/**
 * Common part of slice and 3D panes: an image canvas filled by the shared renderer, an overlay
 * canvas for lines and text, and pointer handling. Lives outside React; panes redraw on demand.
 */
import { session } from '../session';

export interface PanePointer {
  x: number;
  y: number;
  button: number;
  buttons: number;
  shift: boolean;
  alt: boolean;
  ctrl: boolean;
  clicks: number;
  touch: boolean;
}

export abstract class Pane {
  readonly element: HTMLDivElement;
  protected readonly image: HTMLCanvasElement;
  protected readonly overlay: HTMLCanvasElement;
  protected readonly imageContext: CanvasRenderingContext2D;
  protected readonly overlayContext: CanvasRenderingContext2D;
  /** Size in CSS pixels */
  width = 0;
  height = 0;
  private imageStale = true;
  private overlayStale = true;
  private readonly observer: ResizeObserver;
  private readonly controller = new AbortController();
  private readonly touches = new Map<number, { x: number; y: number }>();
  protected captured: PanePointer | null = null;

  constructor(host: HTMLElement) {
    this.element = document.createElement('div');
    this.element.style.cssText = 'position:absolute;inset:0;overflow:hidden;touch-action:none';
    const canvas = () => {
      const c = document.createElement('canvas');
      c.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
      this.element.append(c);
      return c;
    };
    this.image = canvas();
    this.overlay = canvas();
    this.imageContext = this.image.getContext('2d', { alpha: false })!;
    this.overlayContext = this.overlay.getContext('2d')!;
    host.append(this.element);
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(this.element);
    this.listen();
    this.resize();
  }

  get pixelRatio(): number {
    return Math.min(window.devicePixelRatio || 1, 2);
  }

  private resize(): void {
    this.width = this.element.clientWidth;
    this.height = this.element.clientHeight;
    this.invalidate();
  }

  /** Everything must be drawn again. */
  invalidate(): void {
    this.imageStale = true;
    this.overlayStale = true;
    session().frames.request(this.draw);
  }
  /** Only lines and text changed. */
  invalidateOverlay(): void {
    this.overlayStale = true;
    session().frames.request(this.draw);
  }

  private readonly draw = (): void => {
    if (this.width < 2 || this.height < 2) return;
    const ratio = this.pixelRatio;
    const w = Math.round(this.width * ratio);
    const h = Math.round(this.height * ratio);
    if (this.image.width !== w || this.image.height !== h) {
      this.image.width = this.overlay.width = w;
      this.image.height = this.overlay.height = h;
      this.imageStale = this.overlayStale = true;
    }
    if (this.imageStale) {
      this.imageStale = false;
      this.drawImage(this.imageContext, w, h);
    }
    if (this.overlayStale) {
      this.overlayStale = false;
      const ctx = this.overlayContext;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      this.drawOverlay(ctx);
    }
  };

  /** Device pixels. `target` is the canvas on the page or that of a picture. */
  protected abstract drawImage(target: CanvasRenderingContext2D, width: number, height: number): void;
  /** CSS pixels */
  protected abstract drawOverlay(ctx: CanvasRenderingContext2D): void;
  protected abstract onDown(p: PanePointer): void;
  protected abstract onMove(p: PanePointer, dx: number, dy: number): void;
  protected abstract onUp(p: PanePointer): void;
  protected abstract onHover(p: PanePointer): void;
  protected abstract onLeave(): void;
  protected abstract onWheel(p: PanePointer, delta: number): void;
  /** Two fingers: movement of their middle and change of their distance */
  protected abstract onPinch(dx: number, dy: number, scale: number, turn: number): void;
  protected onDoubleClick(_p: PanePointer): void {}

  /** The picture as shown, drawn once more with `ratio` pixels for one of the page. What is on the page stays as it is. */
  picture(ratio: number): HTMLCanvasElement {
    const out = document.createElement('canvas');
    out.width = Math.round(this.width * ratio);
    out.height = Math.round(this.height * ratio);
    const ctx = out.getContext('2d')!;
    this.drawImage(ctx, out.width, out.height);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.drawOverlay(ctx);
    return out;
  }

  /** The picture as shown, for thumbnails and quick screenshots. */
  snapshot(): HTMLCanvasElement {
    const out = document.createElement('canvas');
    out.width = this.image.width;
    out.height = this.image.height;
    const ctx = out.getContext('2d')!;
    ctx.drawImage(this.image, 0, 0);
    ctx.drawImage(this.overlay, 0, 0);
    return out;
  }

  private listen(): void {
    const options = { signal: this.controller.signal };
    const el = this.element;
    const read = (event: PointerEvent | WheelEvent | MouseEvent): PanePointer => {
      const box = el.getBoundingClientRect();
      return {
        x: event.clientX - box.left, y: event.clientY - box.top, button: event.button, buttons: event.buttons, shift: event.shiftKey, alt: event.altKey,
        ctrl: event.ctrlKey || event.metaKey, clicks: 1, touch: 'pointerType' in event && event.pointerType === 'touch',
      };
    };
    let last = { time: -Infinity, x: 0, y: 0, button: 0, clicks: 0 };
    el.addEventListener('contextmenu', (event) => event.preventDefault(), options);
    el.addEventListener('pointerdown', (event) => {
      const p = read(event);
      if (event.pointerType === 'touch') {
        this.touches.set(event.pointerId, p);
        if (this.touches.size === 2 && this.captured) {
          this.onUp(this.captured);
          this.captured = null;
        }
        if (this.touches.size > 1) return;
      }
      if (this.captured) return;
      // Browsers count clicks for mouse events only, not for pointer events.
      const again = event.timeStamp - last.time < 400 && event.button === last.button && Math.hypot(p.x - last.x, p.y - last.y) < 6;
      p.clicks = again ? last.clicks + 1 : 1;
      last = { time: event.timeStamp, x: p.x, y: p.y, button: event.button, clicks: p.clicks };
      el.setPointerCapture(event.pointerId);
      (document.activeElement as HTMLElement | null)?.blur?.();
      this.captured = p;
      this.onDown(p);
    }, options);
    el.addEventListener('pointermove', (event) => {
      const p = read(event);
      if (event.pointerType === 'touch' && this.touches.size === 2 && this.touches.has(event.pointerId)) {
        const [a, b] = [...this.touches.values()];
        this.touches.set(event.pointerId, p);
        const [c, d] = [...this.touches.values()];
        const angle = (s: { x: number; y: number }, t: { x: number; y: number }) => Math.atan2(t.y - s.y, t.x - s.x);
        const turn = Math.atan2(Math.sin(angle(c, d) - angle(a, b)), Math.cos(angle(c, d) - angle(a, b)));
        this.onPinch((c.x + d.x - a.x - b.x) / 2, (c.y + d.y - a.y - b.y) / 2, Math.hypot(d.x - c.x, d.y - c.y) / Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)), turn);
        return;
      }
      if (this.captured) {
        const moved = { ...p, button: this.captured.button };
        this.onMove(moved, p.x - this.captured.x, p.y - this.captured.y);
        this.captured = moved;
      } else if (event.pointerType !== 'touch') this.onHover(p);
    }, options);
    const release = (event: PointerEvent) => {
      this.touches.delete(event.pointerId);
      if (!this.captured) return;
      const p = { ...read(event), button: this.captured.button };
      this.captured = null;
      this.onUp(p);
    };
    el.addEventListener('pointerup', release, options);
    el.addEventListener('pointercancel', release, options);
    el.addEventListener('pointerleave', () => !this.captured && this.onLeave(), options);
    el.addEventListener('dblclick', (event) => this.onDoubleClick(read(event)), options);
    el.addEventListener('wheel', (event) => {
      event.preventDefault();
      this.onWheel(read(event), event.deltaMode === 1 ? event.deltaY * 30 : event.deltaMode === 2 ? event.deltaY * 300 : event.deltaY);
    }, { ...options, passive: false });
  }

  dispose(): void {
    this.controller.abort();
    this.observer.disconnect();
    session().frames.cancel(this.draw);
    this.element.remove();
  }
}

// ---------------------------------------------------------------- lettering

export const SANS = "'IBM Plex Sans Variable', 'IBM Plex Sans', system-ui, sans-serif";
export const MONO = "'IBM Plex Mono', ui-monospace, monospace";

/** Pictures for print have a light background; plain lettering is dark on them. */
const onPaper = new WeakSet<HTMLCanvasElement>();
export function setPaper(canvas: HTMLCanvasElement, background: string): void {
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(background.slice(i, i + 2), 16));
  if (0.3 * r + 0.59 * g + 0.11 * b > 140) onPaper.add(canvas);
  else onPaper.delete(canvas);
}
const PLAIN = /^#(ffffff|e6ecf5|cfd9e8)$/;
/** For lettering of second rank, still bright enough to be read on tissue */
export const QUIET = '#cfd9e8';

/** Text that stays readable on bright and dark parts of an image. */
export function drawText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, options: { color?: string; font?: string; align?: CanvasTextAlign; baseline?: CanvasTextBaseline } = {}): void {
  ctx.font = options.font ?? `11px ${MONO}`;
  ctx.textAlign = options.align ?? 'left';
  ctx.textBaseline = options.baseline ?? 'alphabetic';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 4;
  const color = options.color ?? '#e6ecf5';
  const paper = onPaper.has(ctx.canvas);
  ctx.strokeStyle = paper ? 'rgba(255, 255, 255, 0.92)' : 'rgba(5, 9, 16, 0.92)';
  ctx.strokeText(text, x, y);
  ctx.fillStyle = paper && PLAIN.test(color) ? '#1b2536' : color;
  ctx.fillText(text, x, y);
}

/** Label with a plate, used for measurements and annotations. */
export function drawPlate(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, color: string, strong = false): void {
  ctx.font = `${strong ? 600 : 500} 11px ${SANS}`;
  const w = ctx.measureText(text).width + 10;
  ctx.fillStyle = 'rgba(10, 16, 27, 0.86)';
  ctx.strokeStyle = color;
  ctx.lineWidth = strong ? 1.5 : 1;
  ctx.beginPath();
  ctx.roundRect(x - w / 2, y - 9, w, 18, 3);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#e6ecf5';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, x, y + 0.5);
}

export interface Label {
  text: string;
  color: string;
  strong?: boolean;
  /** Wanted middle of the label */
  x: number;
  y: number;
  /** What it belongs to. A line leads there when the label had to move, or always with `lead` */
  at: { x: number; y: number };
  lead?: boolean;
}
const ROW = 21;
/** Draws labels so that none covers another or leaves the picture. */
export function drawLabels(ctx: CanvasRenderingContext2D, labels: Label[], width: number, height: number): void {
  const within = (v: number, margin: number, size: number) => Math.max(margin, Math.min(size - margin, v));
  const placed: { label: Label; x: number; y: number; w: number }[] = [];
  // The selected ones get their place first.
  for (const label of [...labels].sort((a, b) => Number(b.strong ?? false) - Number(a.strong ?? false) || a.y - b.y)) {
    ctx.font = `${label.strong ? 600 : 500} 11px ${SANS}`;
    const w = ctx.measureText(label.text).width + 10;
    const x = within(label.x, Math.min(w / 2 + 2, width / 2), width);
    const wanted = within(label.y, 11, height);
    let y = wanted;
    for (let i = 0; i <= 2 * placed.length + 2; i++) {
      const next = wanted + Math.ceil(i / 2) * ROW * (i % 2 ? -1 : 1);
      if (next < 11 || next > height - 11 || placed.some((p) => Math.abs(p.x - x) < (p.w + w) / 2 + 3 && Math.abs(p.y - next) < ROW)) continue;
      y = next;
      break;
    }
    placed.push({ label, x, y, w });
  }
  for (const { label, x, y } of placed) if (label.lead || Math.hypot(x - label.x, y - label.y) > 6) strokeLine(ctx, [label.at, { x, y }], label.color, { width: 1.2 });
  for (const { label, x, y } of placed.reverse()) drawPlate(ctx, label.text, x, y, label.color, label.strong);
}

export function drawDot(ctx: CanvasRenderingContext2D, x: number, y: number, color: string, radius = 4, filled = true): void {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(5, 9, 16, 0.8)';
  ctx.stroke();
  if (filled) {
    ctx.fillStyle = color;
    ctx.fill();
  } else {
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = color;
    ctx.stroke();
  }
}

export function strokeLine(ctx: CanvasRenderingContext2D, points: { x: number; y: number }[], color: string, options: { width?: number; dash?: number[]; closed?: boolean } = {}): void {
  if (points.length < 2) return;
  const trace = () => {
    ctx.beginPath();
    points.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    if (options.closed) ctx.closePath();
  };
  const width = options.width ?? 1.5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  trace();
  ctx.setLineDash([]);
  ctx.lineWidth = width + 2;
  ctx.strokeStyle = onPaper.has(ctx.canvas) ? 'rgba(255, 255, 255, 0.7)' : 'rgba(5, 9, 16, 0.55)';
  ctx.stroke();
  ctx.setLineDash(options.dash ?? []);
  ctx.lineWidth = width;
  ctx.strokeStyle = color;
  ctx.stroke();
  ctx.setLineDash([]);
}
