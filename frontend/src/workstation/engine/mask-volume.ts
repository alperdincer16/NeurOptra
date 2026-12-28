/**
 * All masks of one image series, one bit per mask and voxel.
 *
 * Up to 32 masks may overlap (tumor and edema, skull and craniotomy). The CPU copy has the
 * same layout as the texture, so an edit uploads only the voxels it touched.
 */
import * as THREE from 'three';
import type { Vec3 } from '@/lib/api/types';
import type { Gpu } from './gpu';
import { resetUnpack, textureFromWorld, textureHandle, type Grid } from './volume';

/** Voxel box, `max` exclusive. */
export interface Box { min: Vec3; max: Vec3 }

export const boxSize = (box: Box): Vec3 => [box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]];
export const boxVoxels = (box: Box): number => boxSize(box).reduce((n, s) => n * Math.max(0, s), 1);
export function clampBox(box: Box, dims: Vec3): Box {
  return {
    min: box.min.map((v) => Math.max(0, Math.floor(v))) as Vec3,
    max: box.max.map((v, axis) => Math.min(dims[axis], Math.ceil(v))) as Vec3,
  };
}
export function unionBox(a: Box | null, b: Box): Box {
  if (!a) return b;
  return { min: a.min.map((v, i) => Math.min(v, b.min[i])) as Vec3, max: a.max.map((v, i) => Math.max(v, b.max[i])) as Vec3 };
}
export const fullBox = (dims: Vec3): Box => ({ min: [0, 0, 0], max: [...dims] });

export class MaskVolume {
  readonly slots: (string | null)[] = [];
  bits: Uint8Array;
  texture: THREE.Data3DTexture;
  readonly fromWorld: THREE.Matrix4;
  private channels: 1 | 2 | 4 = 1;
  private readonly counts = new Map<string, number>();
  private readonly voxels: number;

  constructor(private readonly gpu: Gpu, public grid: Grid) {
    this.voxels = grid.dims[0] * grid.dims[1] * grid.dims[2];
    this.bits = new Uint8Array(this.voxels);
    this.fromWorld = new THREE.Matrix4().fromArray(textureFromWorld(grid));
    this.texture = this.allocate();
    this.upload();
  }

  /** The series got another place in the world, e.g. by a registration. The voxels stay as they are. */
  place(grid: Grid): void {
    this.grid = grid;
    this.fromWorld.fromArray(textureFromWorld(grid));
  }

  has(id: string): boolean {
    return this.slots.includes(id);
  }
  slotOf(id: string): number {
    const slot = this.slots.indexOf(id);
    if (slot < 0) throw new Error('This mask is not loaded.');
    return slot;
  }
  count(id: string): number {
    return this.counts.get(id) ?? 0;
  }
  get bytes(): number {
    return this.bits.length * 2;
  }
  get channelCount(): number {
    return this.channels;
  }

  add(id: string): void {
    if (this.has(id)) return;
    let slot = this.slots.indexOf(null);
    if (slot < 0) {
      if (this.slots.length >= 32) throw new Error('At most 32 masks of one image can be shown at the same time. Hide one first.');
      slot = this.slots.length;
    }
    this.slots[slot] = id;
    this.counts.set(id, 0);
    if (slot >= 8 && this.channels < 2) this.widen(2);
    if (slot >= 16 && this.channels < 4) this.widen(4);
  }

  remove(id: string): void {
    if (!this.has(id)) return;
    const { offset, bit } = this.plane(id);
    const keep = ~bit & 0xff;
    for (let i = offset; i < this.bits.length; i += this.channels) this.bits[i] &= keep;
    this.slots[this.slotOf(id)] = null;
    this.counts.delete(id);
    this.upload();
  }

  /** Mask bytes (0 or 1) of a box, i fastest. */
  read(id: string, box: Box = fullBox(this.grid.dims)): Uint8Array {
    const { offset, shift } = this.plane(id);
    const [sx, sy, sz] = boxSize(box);
    const [nx, ny] = this.grid.dims;
    const out = new Uint8Array(sx * sy * sz);
    let o = 0;
    for (let k = box.min[2]; k < box.max[2]; k++) {
      for (let j = box.min[1]; j < box.max[1]; j++) {
        let i = (box.min[0] + nx * (j + ny * k)) * this.channels + offset;
        for (let n = 0; n < sx; n++, i += this.channels) out[o++] = (this.bits[i] >> shift) & 1;
      }
    }
    return out;
  }

  /** Replaces a box of one mask and uploads it. */
  write(id: string, mask: Uint8Array, box: Box = fullBox(this.grid.dims)): void {
    const { offset, bit, shift } = this.plane(id);
    const keep = ~bit & 0xff;
    const [sx] = boxSize(box);
    const [nx, ny] = this.grid.dims;
    let o = 0;
    let change = 0;
    for (let k = box.min[2]; k < box.max[2]; k++) {
      for (let j = box.min[1]; j < box.max[1]; j++) {
        let i = (box.min[0] + nx * (j + ny * k)) * this.channels + offset;
        for (let n = 0; n < sx; n++, i += this.channels) {
          const value = mask[o++] ? 1 : 0;
          change += value - ((this.bits[i] >> shift) & 1);
          this.bits[i] = (this.bits[i] & keep) | (value << shift);
        }
      }
    }
    this.counts.set(id, this.count(id) + change);
    this.upload(box);
  }

  /** Sets or clears the voxels of a box for which `test` holds. Returns whether anything changed. */
  paint(id: string, box: Box, value: boolean, test: (i: number, j: number, k: number, index: number) => boolean): boolean {
    const { offset, bit } = this.plane(id);
    const [nx, ny] = this.grid.dims;
    let change = 0;
    for (let k = box.min[2]; k < box.max[2]; k++) {
      for (let j = box.min[1]; j < box.max[1]; j++) {
        let index = box.min[0] + nx * (j + ny * k);
        for (let i = box.min[0]; i < box.max[0]; i++, index++) {
          const at = index * this.channels + offset;
          if (((this.bits[at] & bit) !== 0) === value || !test(i, j, k, index)) continue;
          if (value) this.bits[at] |= bit;
          else this.bits[at] &= ~bit;
          change += value ? 1 : -1;
        }
      }
    }
    if (!change) return false;
    this.counts.set(id, this.count(id) + change);
    this.upload(box);
    return true;
  }

  isSet(id: string, index: number): boolean {
    const { offset, bit } = this.plane(id);
    return (this.bits[index * this.channels + offset] & bit) !== 0;
  }

  /** Smallest box containing the mask; null when it is empty. */
  boundsOf(id: string): Box | null {
    if (!this.count(id)) return null;
    const { offset, bit } = this.plane(id);
    const [nx, ny, nz] = this.grid.dims;
    const min: Vec3 = [nx, ny, nz];
    const max: Vec3 = [-1, -1, -1];
    let at = offset;
    for (let k = 0; k < nz; k++) {
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++, at += this.channels) {
          if (!(this.bits[at] & bit)) continue;
          if (i < min[0]) min[0] = i;
          if (i > max[0]) max[0] = i;
          if (j < min[1]) min[1] = j;
          if (j > max[1]) max[1] = j;
          if (k < min[2]) min[2] = k;
          max[2] = k;
        }
      }
    }
    return { min, max: [max[0] + 1, max[1] + 1, max[2] + 1] };
  }

  private plane(id: string): { offset: number; shift: number; bit: number } {
    const slot = this.slotOf(id);
    return { offset: slot >> 3, shift: slot & 7, bit: 1 << (slot & 7) };
  }

  private widen(channels: 2 | 4): void {
    const wide = new Uint8Array(this.voxels * channels);
    for (let v = 0; v < this.voxels; v++) for (let c = 0; c < this.channels; c++) wide[v * channels + c] = this.bits[v * this.channels + c];
    this.bits = wide;
    this.channels = channels;
    this.texture.dispose();
    this.texture = this.allocate();
    this.upload();
  }

  private allocate(): THREE.Data3DTexture {
    const texture = new THREE.Data3DTexture(null, ...this.grid.dims);
    texture.format = this.channels === 1 ? THREE.RedIntegerFormat : this.channels === 2 ? THREE.RGIntegerFormat : THREE.RGBAIntegerFormat;
    texture.internalFormat = this.channels === 1 ? 'R8UI' : this.channels === 2 ? 'RG8UI' : 'RGBA8UI';
    texture.type = THREE.UnsignedByteType;
    texture.minFilter = texture.magFilter = THREE.NearestFilter;
    texture.unpackAlignment = 1;
    texture.source.dataReady = false;
    texture.needsUpdate = true;
    this.gpu.renderer.initTexture(texture);
    return texture;
  }

  upload(box: Box = fullBox(this.grid.dims)): void {
    const [sx, sy, sz] = boxSize(box);
    if (sx <= 0 || sy <= 0 || sz <= 0) return;
    const { gl, renderer } = this.gpu;
    renderer.initTexture(this.texture);
    renderer.state.bindTexture(gl.TEXTURE_3D, textureHandle(renderer, this.texture));
    resetUnpack(gl);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, this.grid.dims[0]);
    gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, this.grid.dims[1]);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, box.min[0]);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, box.min[1]);
    gl.pixelStorei(gl.UNPACK_SKIP_IMAGES, box.min[2]);
    const format = this.channels === 1 ? gl.RED_INTEGER : this.channels === 2 ? gl.RG_INTEGER : gl.RGBA_INTEGER;
    gl.texSubImage3D(gl.TEXTURE_3D, 0, ...box.min, sx, sy, sz, format, gl.UNSIGNED_BYTE, this.bits);
    resetUnpack(gl);
    renderer.state.unbindTexture();
  }

  dispose(): void {
    this.texture.dispose();
  }
}
