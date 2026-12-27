/**
 * One image volume: exact voxel values on the CPU, a filterable texture on the GPU.
 * Numbers shown to the user always come from the CPU copy; the texture is for display.
 */
import * as THREE from 'three';
import type { Series, Vec3, VoxelType } from '@/lib/api/types';
import { fromRows, invertAffine, multiply, transformPoint } from '@/lib/vec';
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

export function gridCenter(grid: Grid): Vec3 {
  return transformPoint(grid.worldFromVoxel, [(grid.dims[0] - 1) / 2, (grid.dims[1] - 1) / 2, (grid.dims[2] - 1) / 2]);
}

/** The eight outer corners of the grid (voxel faces, not centers) in world space. */
export function gridCorners(grid: Grid): Vec3[] {
  const [x, y, z] = grid.dims;
  return [0, 1, 2, 3, 4, 5, 6, 7].map((i) =>
    transformPoint(grid.worldFromVoxel, [i & 1 ? x - 0.5 : -0.5, i & 2 ? y - 0.5 : -0.5, i & 4 ? z - 0.5 : -0.5]),
  );
}

/** World → texture coordinates, where a voxel center lies at (index + 0.5) / size. */
export function textureFromWorld(grid: Grid): number[] {
  const [x, y, z] = grid.dims;
  return multiply([1 / x, 0, 0, 0, 0, 1 / y, 0, 0, 0, 0, 1 / z, 0, 0.5 / x, 0.5 / y, 0.5 / z, 1], grid.voxelFromWorld);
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
  private readonly dims: Vec3;

  constructor(private readonly gpu: Gpu, readonly volume: Volume) {
    const { data, series, grid } = volume;
    const bytes = data instanceof Uint8Array;
    const range = Math.max(Math.abs(series.intensity.min), Math.abs(series.intensity.max));
    // Half floats end at 65504 and lose precision below 1e-4 (ADC maps are ~1e-3).
    const rescale = data instanceof Float32Array && (range > 60_000 || (range > 0 && range < 0.1));
    this.offset = 0;
    this.scale = bytes ? 1 / 255 : rescale ? 1000 / range : 1;
    this.fromWorld = new THREE.Matrix4().fromArray(textureFromWorld(grid));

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
