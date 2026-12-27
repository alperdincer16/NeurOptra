/**
 * The one WebGL context of the workstation.
 *
 * Slices, volume rendering, cut surfaces and meshes all read the same volumes. Textures cannot
 * be shared between contexts, so every pane is drawn by this renderer and then copied into the
 * pane's own 2D canvas. That also keeps the number of contexts at one, whatever the layout.
 */
import * as THREE from 'three';

/** The shaders write display values themselves, so a clear color must not be converted to linear light. */
export const asShown = (color: THREE.ColorRepresentation): THREE.Color => new THREE.Color(color).convertLinearToSRGB();

export class Gpu {
  readonly renderer: THREE.WebGLRenderer;
  readonly gl: WebGL2RenderingContext;
  /** Drawn by the CPU (no graphics driver): quality is lowered to stay responsive */
  readonly software: boolean;
  private readonly canvas: HTMLCanvasElement;
  private readonly lostListeners = new Set<(lost: boolean) => void>();

  constructor() {
    this.canvas = document.createElement('canvas');
    this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, alpha: false, powerPreference: 'high-performance', stencil: true });
    this.gl = this.renderer.getContext() as WebGL2RenderingContext;
    // Shaders write display values directly; nothing may convert them a second time.
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
    this.renderer.autoClear = false;
    this.renderer.setPixelRatio(1);
    this.renderer.setClearColor(0x000000, 1);
    const info = this.gl.getExtension('WEBGL_debug_renderer_info');
    const name = String(this.gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : this.gl.RENDERER));
    this.software = /swiftshader|llvmpipe|software|basic render/i.test(name);
    this.canvas.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      this.lostListeners.forEach((listener) => listener(true));
    });
    this.canvas.addEventListener('webglcontextrestored', () => this.lostListeners.forEach((listener) => listener(false)));
  }

  onContextChange(listener: (lost: boolean) => void): () => void {
    this.lostListeners.add(listener);
    return () => this.lostListeners.delete(listener);
  }

  /** Prepares the lower-left part of the shared canvas for a pane of this size in device pixels. */
  begin(width: number, height: number, clear: THREE.ColorRepresentation = 0x000000): void {
    const size = this.renderer.getSize(scratch);
    if (size.x < width || size.y < height) {
      // Grow only: resizing the drawing buffer for every pane would reallocate it each frame.
      this.renderer.setSize(Math.max(size.x, width), Math.max(size.y, height), false);
    }
    this.renderer.setRenderTarget(null);
    this.renderer.setViewport(0, 0, width, height);
    this.renderer.setScissor(0, 0, width, height);
    this.renderer.setScissorTest(true);
    this.renderer.setClearColor(asShown(clear), 1);
    this.renderer.clear();
  }

  /** Copies what was drawn since begin() to the pane. Must run in the same task as the drawing. */
  present(target: CanvasRenderingContext2D, width: number, height: number, targetWidth = width, targetHeight = height): void {
    target.globalCompositeOperation = 'copy';
    target.imageSmoothingEnabled = width !== targetWidth;
    target.drawImage(this.canvas, 0, this.canvas.height - height, width, height, 0, 0, targetWidth, targetHeight);
    target.globalCompositeOperation = 'source-over';
  }

  /** Gives the memory of a large picture back; the next pane sizes the buffer as it needs. */
  trim(): void {
    this.renderer.setSize(16, 16, false);
  }

  dispose(): void {
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}
const scratch = new THREE.Vector2();

/** Unit quad covering the viewport; shaders place it in clip space themselves. */
export function screenQuad(): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
  geometry.setIndex([0, 1, 2, 0, 2, 3]);
  return geometry;
}

/** Calls draw functions at most once per animation frame, however often they are requested. */
export class FrameScheduler {
  private readonly queue = new Set<() => void>();
  private handle = 0;
  private stopped = false;

  request(draw: () => void): void {
    if (this.stopped) return;
    this.queue.add(draw);
    if (!this.handle) this.handle = requestAnimationFrame(this.run);
  }
  cancel(draw: () => void): void {
    this.queue.delete(draw);
  }
  private readonly run = () => {
    this.handle = 0;
    const jobs = [...this.queue];
    this.queue.clear();
    for (const job of jobs) job();
  };
  dispose(): void {
    this.stopped = true;
    cancelAnimationFrame(this.handle);
    this.queue.clear();
  }
}
