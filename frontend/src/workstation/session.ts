/**
 * Resources of one open workstation: the graphics context, the workers, and the images, masks
 * and surfaces that are loaded. Created when the page opens and released when it closes, so
 * that nothing of a patient stays in memory afterwards.
 */
import { api, gunzip, gzip } from '@/lib/api/client';
import type { MeshVersion, Segmentation, Series } from '@/lib/api/types';
import { createGeometryClient, type GeometryClient } from '@/lib/geometry/client';
import type { MeshData } from '@/lib/geometry/mesh';
import { watchCalls } from './calculations';
import { FrameScheduler, Gpu } from './engine/gpu';
import { MaskVolume } from './engine/mask-volume';
import type { PreparedMesh } from './engine/mesh-prep';
import { GpuMesh } from './engine/scene-renderer';
import { SliceRenderer } from './engine/slice-renderer';
import { gridOf, Volume, voxelArray, VolumeTexture } from './engine/volume';
import { maskEdits } from './masks/edits';
import { noteWindow } from './state/view';

type Listener = () => void;
class Emitter {
  private readonly listeners = new Set<Listener>();
  /** Raised with every change; lets React subscribe through useSyncExternalStore */
  revision = 0;
  readonly subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  emit(): void {
    this.revision += 1;
    this.listeners.forEach((listener) => listener());
  }
}

/** Runs at most `limit` tasks at once; lower priority numbers first. */
class Queue {
  private active = 0;
  private readonly waiting: { priority: number; run: () => void }[] = [];
  constructor(private readonly limit: number) {}
  async run<R>(priority: number, task: () => Promise<R>): Promise<R> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => {
        const at = this.waiting.findIndex((w) => w.priority > priority);
        this.waiting.splice(at < 0 ? this.waiting.length : at, 0, { priority, run: resolve });
      });
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      this.waiting.shift()?.run();
    }
  }
}

// ------------------------------------------------------------------ images

export interface LoadedImage { volume: Volume; texture: VolumeTexture; usedAt: number }
export type LoadState = { status: 'loading'; progress: number } | { status: 'error'; message: string } | { status: 'ready' };

const IMAGE_BUDGET = 1.6e9; // bytes of graphics memory

export class ImageStore extends Emitter {
  private readonly loaded = new Map<string, LoadedImage>();
  private readonly states = new Map<string, LoadState>();
  private readonly pending = new Map<string, Promise<LoadedImage>>();
  /** Images on their way whose series got another place in the meantime */
  private readonly moved = new Map<string, Series>();
  constructor(private readonly gpu: Gpu, private readonly signal: AbortSignal) {
    super();
  }

  static key = (seriesId: string, frame = 0) => `${seriesId}:${frame}`;
  peek(seriesId: string | null, frame = 0): LoadedImage | null {
    const image = seriesId ? (this.loaded.get(ImageStore.key(seriesId, frame)) ?? null) : null;
    if (image) image.usedAt = performance.now();
    return image;
  }
  state(seriesId: string, frame = 0): LoadState | null {
    return this.states.get(ImageStore.key(seriesId, frame)) ?? null;
  }

  load(series: Series, frame = 0): Promise<LoadedImage> {
    const key = ImageStore.key(series.id, frame);
    const existing = this.loaded.get(key);
    if (existing) return Promise.resolve(existing);
    let promise = this.pending.get(key);
    if (!promise) {
      promise = this.fetch(series, frame, key).finally(() => {
        this.pending.delete(key);
        this.moved.delete(key);
      });
      this.pending.set(key, promise);
      promise.catch(() => undefined); // reported through state()
    }
    return promise;
  }

  private async fetch(series: Series, frame: number, key: string): Promise<LoadedImage> {
    const set = (state: LoadState) => {
      this.states.set(key, state);
      this.emit();
    };
    set({ status: 'loading', progress: 0 });
    let shown = 0;
    try {
      const bytes = series.dims[0] * series.dims[1] * series.dims[2] * { int16: 2, uint8: 1, float32: 4 }[series.dtype];
      const buffer = await api.series.volume(series.id, frame, {
        signal: this.signal,
        bytes,
        onProgress: (progress) => {
          if (progress - shown < 0.04) return;
          shown = progress;
          set({ status: 'loading', progress });
        },
      });
      const volume = new Volume(this.moved.get(key) ?? series, frame, voxelArray(buffer, series.dtype));
      this.makeRoom(bytes);
      const image = { volume, texture: new VolumeTexture(this.gpu, volume), usedAt: performance.now() };
      this.loaded.set(key, image);
      noteWindow(series, frame, volume.data);
      set({ status: 'ready' });
      return image;
    } catch (error) {
      if (!this.signal.aborted) set({ status: 'error', message: error instanceof Error ? error.message : 'The image could not be loaded.' });
      throw error;
    }
  }

  private makeRoom(incoming: number): void {
    let total = incoming + [...this.loaded.values()].reduce((sum, image) => sum + image.texture.bytes, 0);
    for (const [key, image] of [...this.loaded].sort((a, b) => a[1].usedAt - b[1].usedAt)) {
      if (total <= IMAGE_BUDGET || performance.now() - image.usedAt < 3000) break;
      total -= image.texture.bytes;
      image.texture.dispose();
      this.loaded.delete(key);
      this.states.delete(key);
    }
  }

  /** The series got another place in the world. What is loaded is loaded again; what is on its way arrives at the new place. */
  place(series: Series): void {
    for (const key of this.pending.keys()) if (key.startsWith(`${series.id}:`)) this.moved.set(key, series);
    this.forget(series.id);
  }
  /** The series was deleted, or placed anew. */
  forget(seriesId: string): void {
    for (const [key, image] of this.loaded) {
      if (!key.startsWith(`${seriesId}:`)) continue;
      image.texture.dispose();
      this.loaded.delete(key);
      this.states.delete(key);
    }
    this.emit();
  }
  restore(): void {
    this.loaded.forEach((image) => image.texture.upload());
  }
  dispose(): void {
    this.loaded.forEach((image) => image.texture.dispose());
    this.loaded.clear();
  }
}

// ------------------------------------------------------------------- masks

/**
 * The voxels of the loaded masks, the stored version that each of them is, and the versions on their
 * way here. What was edited and what becomes of it is kept in state/masks.ts.
 */
export class MaskStore extends Emitter {
  /** By series: masks share the voxel grid of their image */
  readonly volumes = new Map<string, MaskVolume>();
  /** The stored version the loaded voxels are; where they hold edits, the one these were made on. Always one the server knows. */
  private readonly versions = new Map<string, number>();
  /** The newest version of each mask that is on its way */
  private readonly pending = new Map<string, { version: number; promise: Promise<void> }>();
  private readonly failed = new Map<string, string>();
  /** Series that got another place since the case was opened. A mask that was on its way then still names the earlier one. */
  private readonly placed = new Map<string, Series>();
  constructor(private readonly gpu: Gpu, private readonly signal: AbortSignal) {
    super();
  }

  volumeFor(series: Series): MaskVolume {
    let volume = this.volumes.get(series.id);
    if (!volume) {
      volume = new MaskVolume(this.gpu, gridOf(this.placed.get(series.id) ?? series));
      this.volumes.set(series.id, volume);
    }
    return volume;
  }
  isLoaded(segmentation: Segmentation): boolean {
    return this.versions.has(segmentation.id);
  }
  loadedVersion(id: string): number | null {
    return this.versions.get(id) ?? null;
  }
  error(id: string): string | null {
    return this.failed.get(id) ?? null;
  }
  /** A stored version is on its way that will be put in place of the voxels here, or is the first to come. */
  arriving(id: string): boolean {
    const next = this.pending.get(id);
    return !!next && this.wants(id, next.version);
  }

  /**
   * Whether a stored version may take the place of what is here. Versions only grow, so a list that
   * names an earlier one than is loaded was read before the last save. Loaded voxels with edits that
   * are not stored stay: the save that follows is refused, and the user decides.
   */
  private wants(id: string, version: number): boolean {
    const loaded = this.versions.get(id);
    return loaded === undefined || (loaded < version && !maskEdits.holds(id));
  }
  /** A volume holds 32 masks. When all places are taken, a hidden mask without edits gives up its place; it loads again when it is shown. */
  private makeRoom(volume: MaskVolume, id: string): void {
    if (volume.has(id) || volume.slots.length < 32 || volume.slots.includes(null)) return;
    const spare = maskEdits.spare(volume.slots.filter((slot): slot is string => slot !== null));
    if (spare) this.remove(spare);
  }

  /** The voxels of a stored version. */
  private async fetch({ id, version, voxel_count }: Segmentation, { dims }: Series): Promise<Uint8Array> {
    return voxel_count ? api.segmentations.mask(id, version, this.signal) : new Uint8Array(dims[0] * dims[1] * dims[2]);
  }
  /** Puts the voxels of a stored version in place of those that are here, in one step. */
  private put({ id, version }: Segmentation, series: Series, mask: Uint8Array): void {
    const volume = this.volumeFor(series);
    this.makeRoom(volume, id);
    volume.add(id);
    volume.write(id, mask);
    this.versions.set(id, version);
    this.failed.delete(id);
    maskEdits.replaced(id);
  }

  /** Loads the current version. It replaces an earlier one that is loaded, unless that one holds edits that are not stored. */
  load(segmentation: Segmentation, series: Series): Promise<void> {
    const { id, version } = segmentation;
    if (!this.wants(id, version)) return Promise.resolve();
    const known = this.pending.get(id);
    if (known && known.version >= version) return known.promise;
    const next = { version, promise: Promise.resolve() };
    this.pending.set(id, next);
    next.promise = (async () => {
      try {
        const mask = await this.fetch(segmentation, series);
        // While this was on its way the mask can have been removed, edited, or stored or asked for in a newer version.
        if (this.pending.get(id) === next && this.wants(id, version)) this.put(segmentation, series, mask);
      } catch (error) {
        if (!this.signal.aborted && this.pending.get(id) === next) this.failed.set(id, error instanceof Error ? error.message : 'The mask could not be loaded.');
        throw error;
      } finally {
        if (this.pending.get(id) === next) this.pending.delete(id);
        this.emit();
      }
    })();
    next.promise.catch(() => undefined);
    return next.promise;
  }
  /**
   * Puts a stored version in place of the voxels here although they hold edits: the user gives them
   * up. Nothing changes before its voxels have arrived, and nothing at all when they do not. False
   * when the mask is no longer here by then.
   */
  async replace(segmentation: Segmentation, series: Series): Promise<boolean> {
    const mask = await this.fetch(segmentation, series);
    if (this.signal.aborted || !this.versions.has(segmentation.id)) return false;
    this.put(segmentation, series, mask);
    this.emit();
    return true;
  }

  /** The loaded voxels are now what the server calls this version. */
  markSaved(id: string, version: number): void {
    if (this.versions.has(id)) this.versions.set(id, version);
  }
  /** Lets go of a mask, and of a version of it that is on its way. */
  remove(id: string): void {
    this.volumes.forEach((volume) => volume.remove(id));
    this.versions.delete(id);
    this.pending.delete(id);
    this.failed.delete(id);
    maskEdits.replaced(id);
    this.emit();
  }
  /** The series got another place in the world, e.g. by a registration. Its masks move with it; strokes that are not stored yet stay. */
  place(series: Series): void {
    this.placed.set(series.id, series);
    const volume = this.volumes.get(series.id);
    if (!volume) return;
    volume.place(gridOf(series));
    this.emit();
  }
  /** The series is gone, and its masks with it. */
  forget(seriesId: string): void {
    const volume = this.volumes.get(seriesId);
    if (!volume) return;
    for (const id of volume.slots) {
      if (!id) continue;
      this.versions.delete(id);
      this.pending.delete(id);
      maskEdits.replaced(id);
    }
    volume.dispose();
    this.volumes.delete(seriesId);
    this.emit();
  }
  restore(): void {
    this.volumes.forEach((volume) => volume.upload());
  }
  dispose(): void {
    this.volumes.forEach((volume) => volume.dispose());
    this.volumes.clear();
    this.pending.clear();
  }
}

// ---------------------------------------------------------------- surfaces

interface Surface { data: MeshData; gpu: GpuMesh; preview: boolean; usedAt: number; parking?: boolean }
const LOD_TRIANGLES = 40_000;
const SURFACE_BUDGET = 0.9e9;
/** Made in this browser and not stored yet */
export const isLocal = (versionId: string): boolean => versionId.startsWith('local-');

export class MeshStore extends Emitter {
  private readonly surfaces = new Map<string, Surface>();
  private readonly full = new Map<string, Promise<MeshData>>();
  /** Local versions that nothing has shown for a while, compressed without loss: they exist nowhere else */
  private readonly parked = new Map<string, { bytes: Uint8Array<ArrayBuffer>; usedAt: number }>();
  private readonly errors = new Map<string, string>();
  /** Former ids of stored versions; work that began before still asks for them */
  private readonly renamed = new Map<string, string>();
  private readonly queue = new Queue(3);
  constructor(private readonly background: GeometryClient, private readonly signal: AbortSignal, private readonly budget = SURFACE_BUDGET) {
    super();
  }

  private known(versionId: string): string {
    return this.renamed.get(versionId) ?? versionId;
  }
  /** What can be drawn now: possibly a preview, possibly nothing yet. */
  peek(versionId: string): Surface | null {
    const surface = this.surfaces.get(this.known(versionId)) ?? null;
    if (surface) surface.usedAt = performance.now();
    return surface;
  }
  error(versionId: string): string | null {
    return this.errors.get(this.known(versionId)) ?? null;
  }
  /** Exact geometry if it is in memory. Never a preview. */
  exact(versionId: string): MeshData | null {
    const surface = this.surfaces.get(this.known(versionId));
    return surface && !surface.preview ? surface.data : null;
  }

  /** Exact geometry for editing and measuring. */
  data(versionId: string): Promise<MeshData> {
    const exact = this.exact(versionId);
    if (exact) return Promise.resolve(exact);
    const id = this.known(versionId);
    // Stored in the meantime, and dropped from memory after that
    if (id !== versionId && !this.full.has(id)) return this.load({ id, triangle_count: 0 }, 0);
    return this.full.get(id) ?? this.unpark(id) ?? Promise.reject(new Error('This surface is no longer in memory. Reload the page.'));
  }

  /** Loads a version stored on the server, first as a preview when it is large. */
  load(version: Pick<MeshVersion, 'id' | 'triangle_count'>, priority = 1): Promise<MeshData> {
    if (isLocal(version.id)) return this.data(version.id);
    const exact = this.exact(version.id);
    if (exact) return Promise.resolve(exact);
    let promise = this.full.get(version.id);
    if (!promise) {
      // A new attempt: the lists show that it is being loaded, not the old error.
      if (this.errors.delete(version.id)) this.emit();
      promise = (async () => {
        try {
          if (version.triangle_count > 60_000 && !this.surfaces.has(version.id)) {
            const preview = await this.queue.run(priority - 10, () => this.fetch(version.id, 1));
            if (!this.exact(version.id)) await this.accept(version.id, preview, true);
          }
          const data = await this.queue.run(priority, () => this.fetch(version.id, 0));
          await this.accept(version.id, data, false);
          return data;
        } catch (error) {
          if (!this.signal.aborted) {
            this.errors.set(version.id, error instanceof Error ? error.message : 'The surface could not be loaded.');
            this.emit();
          }
          this.full.delete(version.id);
          throw error;
        }
      })();
      this.full.set(version.id, promise);
      promise.catch(() => undefined);
    }
    return promise;
  }

  private async fetch(versionId: string, lod: 0 | 1): Promise<MeshData> {
    return this.background.decode(await api.meshes.geometry(versionId, lod, this.signal));
  }

  /** Adds geometry made in the browser under a local version id. Resolves once it can be drawn. */
  async put(versionId: string, data: MeshData): Promise<void> {
    this.full.set(versionId, Promise.resolve(data));
    await this.accept(versionId, data, false);
  }

  private async accept(versionId: string, data: MeshData, preview: boolean): Promise<void> {
    const prepared: PreparedMesh = await this.background.prepareMesh(data);
    if (this.signal.aborted) return;
    this.makeRoom();
    const id = this.known(versionId);
    this.surfaces.get(id)?.gpu.dispose();
    const gpu = new GpuMesh(data, prepared);
    this.surfaces.set(id, { data, gpu, preview, usedAt: performance.now() });
    this.emit();
    if (data.indices.length / 3 > LOD_TRIANGLES * 2) {
      const indices = await this.background.lodIndices(data, LOD_TRIANGLES);
      if (this.surfaces.get(this.known(id))?.gpu === gpu) gpu.setLod(indices);
    }
  }

  /** A local version was stored on the server and is now known by another id. */
  rename(from: string, to: string): void {
    const surface = this.surfaces.get(from);
    const full = this.full.get(from);
    this.renamed.set(from, to);
    if (surface) this.surfaces.set(to, surface);
    if (full) this.full.set(to, full);
    this.surfaces.delete(from);
    this.full.delete(from);
    this.parked.delete(from);
  }

  private forget(versionId: string): void {
    this.surfaces.get(versionId)?.gpu.dispose();
    this.surfaces.delete(versionId);
    this.full.delete(versionId);
  }

  /** Releases what was used longest ago. The server keeps stored versions; local ones are packed. */
  private makeRoom(): void {
    let total = [...this.surfaces.values()].reduce((sum, s) => sum + s.gpu.bytes, 0);
    for (const [id, surface] of [...this.surfaces].sort((a, b) => a[1].usedAt - b[1].usedAt)) {
      if (total <= this.budget || performance.now() - surface.usedAt < 10_000) break;
      total -= surface.gpu.bytes;
      if (isLocal(id)) void this.park(id, surface);
      else this.forget(id);
    }
  }
  private async park(versionId: string, surface: Surface): Promise<void> {
    if (surface.parking) return;
    surface.parking = true;
    const { usedAt } = surface;
    try {
      const bytes = await gzip(await this.background.encode(surface.data));
      // Shown again, stored or released in the meantime: nothing to do any more.
      if (this.signal.aborted || this.surfaces.get(versionId) !== surface || surface.usedAt !== usedAt) return;
      this.parked.set(versionId, { bytes, usedAt });
      this.forget(versionId);
    } catch {
      // It simply stays as it is.
    } finally {
      surface.parking = false;
    }
  }
  private unpark(versionId: string): Promise<MeshData> | null {
    const bytes = this.parked.get(versionId)?.bytes;
    if (!bytes) return null;
    const promise = (async () => {
      const data = await this.background.decode(await gunzip(bytes));
      await this.accept(versionId, data, false);
      this.parked.delete(versionId);
      return data;
    })();
    this.full.set(versionId, promise);
    promise.catch(() => this.full.delete(versionId));
    return promise;
  }

  /**
   * Lets go of local versions that nothing refers to any more and that were not used for a while,
   * packed or not: what a computation has just made is not referred to yet.
   */
  release(unused: (versionId: string) => boolean, idleMs: number): void {
    const now = performance.now();
    for (const [id, surface] of this.surfaces) if (isLocal(id) && now - surface.usedAt > idleMs && unused(id)) this.forget(id);
    for (const [id, { usedAt }] of this.parked) if (now - usedAt > idleMs && unused(id)) this.parked.delete(id);
  }
  dispose(): void {
    this.surfaces.forEach((surface) => surface.gpu.dispose());
    this.surfaces.clear();
    this.full.clear();
    this.parked.clear();
  }
}

// ----------------------------------------------------------------- session

export class Session {
  readonly gpu = new Gpu();
  readonly frames = new FrameScheduler();
  readonly slices = new SliceRenderer(this.gpu);
  private readonly controller = new AbortController();
  /** Answers tools while the user waits, who can stop it while it calculates */
  readonly geometry = watchCalls(createGeometryClient());
  /** Decoding, analysis and simplification, so that they never delay a tool */
  readonly background = createGeometryClient();
  readonly images = new ImageStore(this.gpu, this.controller.signal);
  readonly masks = new MaskStore(this.gpu, this.controller.signal);
  readonly meshes = new MeshStore(this.background, this.controller.signal);
  /** Set while the graphics driver has dropped the context */
  readonly graphics = new Emitter();
  graphicsLost = false;

  constructor() {
    this.gpu.onContextChange((lost) => {
      this.graphicsLost = lost;
      if (!lost) {
        this.images.restore();
        this.masks.restore();
      }
      this.graphics.emit();
    });
  }
  get signal(): AbortSignal {
    return this.controller.signal;
  }
  dispose(): void {
    if (this.signal.aborted) return;
    this.controller.abort();
    this.frames.dispose();
    this.images.dispose();
    this.masks.dispose();
    this.meshes.dispose();
    this.slices.dispose();
    this.geometry.dispose();
    this.background.dispose();
    this.gpu.dispose();
  }
}

let current: Session | null = null;
export function openSession(): Session {
  current?.dispose();
  current = new Session();
  return current;
}
export function closeSession(session: Session): void {
  session.dispose();
  if (current === session) current = null;
}
/** The open session. Only call this from code that runs while the workstation is mounted. */
export function session(): Session {
  if (!current) throw new Error('The workstation is closed.');
  return current;
}
export const hasSession = (): boolean => current !== null;
