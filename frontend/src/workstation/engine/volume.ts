/**
 * One image volume: exact voxel values on the CPU, a filterable texture on the GPU.
 * Numbers shown to the user always come from the CPU copy; the texture is for display.
 */
import * as THREE from 'three';
import type { Series, Vec3, VoxelType } from '@/lib/api/types';
import { along, dot, fromRows, invertAffine, multiply, transformDirection, transformPoint } from '@/lib/vec';
import type { Gpu } from './gpu';

export type VoxelArray = Int16Array | Uint8Array | Float32Array;

export function voxelArray(buffer: ArrayBuffer, dtype: VoxelType): VoxelArray {
  return dtype === 'int16' ? new Int16Array(buffer) : dtype === 'uint8' ? new Uint8Array(buffer) : new Float32Array(buffer);
}

/** Placement of a voxel grid in the case world. */
export interface Grid {
  dims: Vec3;
  spacing: Vec3;
  /** Column-major */
  worldFromVoxel: number[];
  voxelFromWorld: number[];
}

export function gridOf(series: Pick<Series, 'dims' | 'spacing' | 'affine' | 'to_world'>): Grid {
  const worldFromVoxel = multiply(fromRows(series.to_world), fromRows(series.affine));
  return { dims: series.dims, spacing: series.spacing, worldFromVoxel, voxelFromWorld: invertAffine(worldFromVoxel) };
}

/** Where a view starts: the center of the middle voxel, so that every pane shows an acquired slice. */
export function gridCenter(grid: Grid): Vec3 {
  return transformPoint(grid.worldFromVoxel, grid.dims.map((n) => Math.floor((n - 1) / 2)) as Vec3);
}
/** The middle of the image. It lies between two voxels where their number is even. */
export function gridMiddle(grid: Grid): Vec3 {
  return transformPoint(grid.worldFromVoxel, [(grid.dims[0] - 1) / 2, (grid.dims[1] - 1) / 2, (grid.dims[2] - 1) / 2]);
}

/** The eight outer corners of the grid (voxel faces, not centers) in world space. */
export function gridCorners(grid: Grid): Vec3[] {
  const [x, y, z] = grid.dims;
  return [0, 1, 2, 3, 4, 5, 6, 7].map((i) =>
    transformPoint(grid.worldFromVoxel, [i & 1 ? x - 0.5 : -0.5, i & 2 ? y - 0.5 : -0.5, i & 4 ? z - 0.5 : -0.5]),
  );
}

/**
 * World → texture coordinates, where the center of a texel lies at (index + 0.5) / size.
 * A texture that holds every n-th voxel only (`every`) has voxel i · n in its texel i.
 */
export function textureFromWorld(grid: Grid, every = 1): number[] {
  const [x, y, z] = grid.dims.map((n) => Math.ceil(n / every));
  return multiply([1 / (every * x), 0, 0, 0, 0, 1 / (every * y), 0, 0, 0, 0, 1 / (every * z), 0, 0.5 / x, 0.5 / y, 0.5 / z, 1], grid.voxelFromWorld);
}

/** Planes count as parallel to the layers of voxels up to this sine of the angle between them: 0.03 mm across a head. */
const PARALLEL = 1e-4;
/** A point this close to a layer of voxel centers, in slices, is on it. */
const ON_LAYER = 1e-3;

/**
 * The voxel axis whose layers are parallel to the planes at right angles to `direction` (a unit vector), or -1 where
 * such planes cut through the layers: tilted panes, series turned by a registration, oblique acquisitions.
 */
export function parallelAxis(grid: Grid, direction: Vec3): number {
  const m = grid.worldFromVoxel;
  // Sine of the angle between the planes and each voxel axis. Parallel planes contain two of the three.
  const sines = [0, 4, 8].map((c) => Math.abs(m[c] * direction[0] + m[c + 1] * direction[1] + m[c + 2] * direction[2]) / Math.hypot(m[c], m[c + 1], m[c + 2]));
  const axis = sines.indexOf(Math.max(...sines));
  return sines.every((sine, other) => other === axis || sine <= PARALLEL) ? axis : -1;
}

/** Millimeters from one slice to the next along `direction`: the distance of the layers where the planes are parallel to them, one voxel elsewhere. */
export function sliceDistance(grid: Grid, direction: Vec3): number {
  const rate = transformDirection(grid.voxelFromWorld, direction);
  const axis = parallelAxis(grid, direction);
  return 1 / (axis < 0 ? Math.max(...rate.map(Math.abs)) : Math.abs(rate[axis]));
}

/**
 * A point moved by a number of slices along the unit vector `direction`; negative numbers go back.
 * Where the planes at right angles to the direction are parallel to the layers of voxels, the point arrives on a layer
 * of voxel centers: an acquired slice. From between two layers the first step ends on the next one in that direction,
 * so that none is passed, and 0 slices lead to the nearest one. Elsewhere there is no acquired slice to arrive on:
 * the steps are free and one voxel long.
 */
export function stepSlices(grid: Grid, point: Vec3, direction: Vec3, slices: number): Vec3 {
  const axis = parallelAxis(grid, direction);
  const distance = sliceDistance(grid, direction);
  if (axis < 0) return along(point, direction, slices * distance);
  // Number of the layer, counted along the direction.
  const index = transformPoint(grid.voxelFromWorld, point)[axis] * Math.sign(transformDirection(grid.voxelFromWorld, direction)[axis]);
  const nearest = Math.round(index);
  const from = !slices || Math.abs(index - nearest) < ON_LAYER ? nearest : slices > 0 ? Math.floor(index) : Math.ceil(index);
  return along(point, direction, (from + slices - index) * distance);
}

/**
 * The slices along the unit vector `direction` as positions in mm, for a slider: `min` is the center of the first one,
 * and `max` lies on that of the last one, or so little above it that rounding cannot put the last one out of reach.
 */
export function sliceRange(grid: Grid, direction: Vec3): { min: number; max: number; step: number } {
  const step = sliceDistance(grid, direction);
  const faces = gridCorners(grid).map((corner) => dot(corner, direction));
  return { min: Math.min(...faces) + step / 2, max: Math.max(...faces) - step / 2 + step * 1e-6, step };
}
/** A point moved along `direction` to a position of such a slider. The browser rounds the position it reports; the slice it stands for is exact. */
export const toSlice = (grid: Grid, point: Vec3, direction: Vec3, position: number): Vec3 =>
  stepSlices(grid, along(point, direction, position - dot(point, direction)), direction, 0);

/**
 * Where a key takes a point on such a slider: an arrow key to the next slice, as the wheel does, Home and End to the
 * outermost ones; null for other keys. The browser would count from the nearest slice and pass over the next one where
 * the point lies between two, and it would do nothing where the point lies outside of the image.
 */
export function slideByKey(grid: Grid, point: Vec3, direction: Vec3, key: string): Vec3 | null {
  const { min, max } = sliceRange(grid, direction);
  if (key === 'Home') return toSlice(grid, point, direction, min);
  if (key === 'End') return toSlice(grid, point, direction, max);
  const way = ['ArrowUp', 'ArrowRight'].includes(key) ? 1 : ['ArrowDown', 'ArrowLeft'].includes(key) ? -1 : 0;
  if (!way) return null;
  const next = stepSlices(grid, point, direction, way);
  const position = dot(next, direction);
  return position < min ? toSlice(grid, point, direction, min) : position > max ? toSlice(grid, point, direction, max) : next;
}

/** Whether a plane at right angles to `direction` through a point lies between two acquired slices, where smoothing mixes the two. */
export function betweenSlices(grid: Grid, point: Vec3, direction: Vec3): boolean {
  const axis = parallelAxis(grid, direction);
  if (axis < 0) return false;
  const index = transformPoint(grid.voxelFromWorld, point)[axis];
  return index > 0 && index < grid.dims[axis] - 1 && Math.abs(index - Math.round(index)) > ON_LAYER;
}

export class Volume {
  readonly grid: Grid;
  readonly key: string;
  constructor(readonly series: Series, readonly frame: number, readonly data: VoxelArray) {
    const expected = series.dims[0] * series.dims[1] * series.dims[2];
    if (data.length !== expected) throw new Error(`The image data is incomplete: ${data.length} of ${expected} voxels arrived.`);
    this.grid = gridOf(series);
    this.key = `${series.id}:${frame}`;
  }

  /** Value of the voxel containing a world point; null outside the image. */
  valueAt(world: Vec3): number | null {
    const v = transformPoint(this.grid.voxelFromWorld, world);
    const i = Math.round(v[0]);
    const j = Math.round(v[1]);
    const k = Math.round(v[2]);
    const [nx, ny, nz] = this.grid.dims;
    if (i < 0 || j < 0 || k < 0 || i >= nx || j >= ny || k >= nz) return null;
    return this.data[i + nx * (j + ny * k)];
  }
}

const SLAB_VOXELS = 4_000_000;
let halfTable: Uint16Array | null = null;
/** int16 → half float for every possible value; built once. */
function int16ToHalf(): Uint16Array {
  if (!halfTable) {
    halfTable = new Uint16Array(65536);
    for (let v = -32768; v < 32768; v++) halfTable[v & 0xffff] = THREE.DataUtils.toHalfFloat(v);
  }
  return halfTable;
}

/** Display texture of a volume. Texture value = (voxel value − offset) · scale. */
export class VolumeTexture {
  readonly texture: THREE.Data3DTexture;
  readonly offset: number;
  readonly scale: number;
  readonly fromWorld: THREE.Matrix4;
  /** Every n-th voxel is on the GPU; 1 unless graphics memory ran out */
  readonly reduction: number;
  /** The image in texture coordinates, from the outer face of its first voxel to that of its last: 0 and 1 unless reduced */
  readonly low: THREE.Vector3;
  readonly high: THREE.Vector3;
  private readonly dims: Vec3;

  constructor(private readonly gpu: Gpu, readonly volume: Volume) {
    const { data, series, grid } = volume;
    const bytes = data instanceof Uint8Array;
    const range = Math.max(Math.abs(series.intensity.min), Math.abs(series.intensity.max));
    // Half floats end at 65504 and lose precision below 1e-4 (ADC maps are ~1e-3).
    const rescale = data instanceof Float32Array && (range > 60_000 || (range > 0 && range < 0.1));
    this.offset = 0;
    this.scale = bytes ? 1 / 255 : rescale ? 1000 / range : 1;

    const limit = gpu.gl.getParameter(gpu.gl.MAX_3D_TEXTURE_SIZE) as number;
    let reduction = 1;
    while (Math.max(...grid.dims) / reduction > limit) reduction += 1;
    let texture = this.allocate(bytes, reduction);
    while (gpu.gl.getError() === gpu.gl.OUT_OF_MEMORY && reduction < 8) {
      texture.dispose();
      reduction += 1;
      texture = this.allocate(bytes, reduction);
    }
    this.reduction = reduction;
    this.texture = texture;
    this.dims = this.sizeFor(reduction);
    // A reduced texture is sampled where its voxels lie, not stretched over the image.
    this.fromWorld = new THREE.Matrix4().fromArray(textureFromWorld(grid, reduction));
    const face = (voxel: (n: number) => number) => new THREE.Vector3().fromArray(grid.dims.map((n, axis) => (voxel(n) / reduction + 0.5) / this.dims[axis]));
    this.low = face(() => -0.5);
    this.high = face((n) => n - 0.5);
    this.upload();
  }

  private sizeFor(reduction: number): Vec3 {
    return this.volume.grid.dims.map((n) => Math.ceil(n / reduction)) as Vec3;
  }

  private allocate(bytes: boolean, reduction: number): THREE.Data3DTexture {
    const [x, y, z] = this.sizeFor(reduction);
    const texture = new THREE.Data3DTexture(null, x, y, z);
    texture.format = THREE.RedFormat;
    texture.type = bytes ? THREE.UnsignedByteType : THREE.HalfFloatType;
    texture.internalFormat = bytes ? 'R8' : 'R16F';
    texture.minFilter = texture.magFilter = THREE.LinearFilter;
    texture.wrapS = texture.wrapT = texture.wrapR = THREE.ClampToEdgeWrapping;
    texture.unpackAlignment = 1;
    texture.generateMipmaps = false;
    // three.js reserves the memory; the voxels are written in slabs below.
    texture.source.dataReady = false;
    texture.needsUpdate = true;
    while (this.gpu.gl.getError() !== this.gpu.gl.NO_ERROR) { /* forget errors from elsewhere */ }
    this.gpu.renderer.initTexture(texture);
    return texture;
  }

  /** Also used after a lost graphics context. */
  upload(): void {
    const { gl, renderer } = this.gpu;
    const { data, grid } = this.volume;
    const [nx, ny] = grid.dims;
    const [x, y, z] = this.dims;
    const step = this.reduction;
    const slabDepth = Math.max(1, Math.floor(SLAB_VOXELS / (x * y)));
    const half = data instanceof Uint8Array ? null : new Uint16Array(x * y * slabDepth);
    const reduced = data instanceof Uint8Array && step > 1 ? new Uint8Array(x * y * slabDepth) : null;
    const table = data instanceof Int16Array ? int16ToHalf() : null;
    renderer.initTexture(this.texture);
    renderer.state.bindTexture(gl.TEXTURE_3D, textureHandle(renderer, this.texture));
    resetUnpack(gl);
    for (let z0 = 0; z0 < z; z0 += slabDepth) {
      const depth = Math.min(slabDepth, z - z0);
      if (data instanceof Uint8Array && !reduced) {
        gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, z0, x, y, depth, gl.RED, gl.UNSIGNED_BYTE, data, x * y * z0);
        continue;
      }
      let out = 0;
      for (let k = z0; k < z0 + depth; k++) {
        for (let j = 0; j < y; j++) {
          let source = nx * (j * step + ny * k * step);
          if (table && half) for (let i = 0; i < x; i++, source += step) half[out++] = table[data[source] & 0xffff];
          else if (half) for (let i = 0; i < x; i++, source += step) half[out++] = THREE.DataUtils.toHalfFloat((data[source] - this.offset) * this.scale);
          else if (reduced) for (let i = 0; i < x; i++, source += step) reduced[out++] = data[source];
        }
      }
      if (half) gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, z0, x, y, depth, gl.RED, gl.HALF_FLOAT, half);
      else if (reduced) gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, z0, x, y, depth, gl.RED, gl.UNSIGNED_BYTE, reduced);
    }
    renderer.state.unbindTexture();
  }

  /** Voxel value → texture value */
  encode(value: number): number {
    return (value - this.offset) * this.scale;
  }
  get bytes(): number {
    return this.dims[0] * this.dims[1] * this.dims[2] * (this.volume.data instanceof Uint8Array ? 1 : 2);
  }
  dispose(): void {
    this.texture.dispose();
  }
}

export function textureHandle(renderer: THREE.WebGLRenderer, texture: THREE.Texture): WebGLTexture {
  const handle = (renderer.properties.get(texture) as { __webglTexture?: WebGLTexture }).__webglTexture;
  if (!handle) throw new Error('The graphics card could not reserve memory for the image.');
  return handle;
}

export function resetUnpack(gl: WebGL2RenderingContext): void {
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
  gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, 0);
  gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
  gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
  gl.pixelStorei(gl.UNPACK_SKIP_IMAGES, 0);
}
