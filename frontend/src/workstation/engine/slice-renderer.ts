/**
 * Draws one reformatted slice: any plane through any number of volumes and mask sets, each
 * sampled through its own world matrix. Nothing is resampled beforehand, so fused, registered
 * and oblique images stay as sharp as their source.
 */
import * as THREE from 'three';
import type { Vec3 } from '@/lib/api/types';
import { screenQuad, type Gpu } from './gpu';
import { lutRow, lutTexture, type LutKey } from './luts';
import type { MaskVolume } from './mask-volume';
import type { VolumeTexture } from './volume';

export interface SlicePlane {
  /** World point at the middle of the pane */
  center: Vec3;
  /** Unit vectors: screen right, screen up, and towards the viewer */
  right: Vec3;
  up: Vec3;
  normal: Vec3;
  /** Millimetres per device pixel */
  mmPerPixel: number;
}
export type SlabMode = 'none' | 'mip' | 'minip' | 'mean';
export interface VolumeLayer {
  volume: VolumeTexture;
  /** Display range in voxel units */
  lower: number;
  upper: number;
  lut: LutKey;
  opacity: number;
  /** Voxels below this value are transparent (fusion) */
  threshold: number | null;
  smooth: boolean;
  slab: { mode: SlabMode; thicknessMm: number };
}
export interface MaskLayer {
  masks: MaskVolume;
  /** By slot: color and whether it is drawn */
  styles: { slot: number; color: string; emphasized: boolean }[];
  fill: number;
  outline: number;
}

const vertexShader = /* glsl */ `
uniform vec3 uCenter, uRight, uUp;
uniform vec2 uHalf;
uniform mat4 uFromWorld;
out vec3 vTex;
void main() {
  vec3 world = uCenter + uRight * position.x * uHalf.x + uUp * position.y * uHalf.y;
  vTex = (uFromWorld * vec4(world, 1.0)).xyz;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

const volumeShader = /* glsl */ `
precision highp float;
precision highp sampler3D;
uniform sampler3D uVolume;
uniform sampler2D uLut;
uniform vec3 uDims, uStep, uLow, uHigh;
uniform vec2 uWindow;
uniform float uLutRow, uOpacity, uThreshold;
uniform int uMode, uSteps;
uniform bool uSmooth;
in vec3 vTex;
out vec4 outColor;
float value(vec3 t) {
  return uSmooth ? texture(uVolume, t).r : texelFetch(uVolume, ivec3(clamp(t, 0.0, 0.99999) * uDims), 0).r;
}
// The image ends at the outer faces of its voxels. A reduced texture ends elsewhere; beyond it, its last texel counts.
bool inside(vec3 t) { return all(greaterThanEqual(t, uLow)) && all(lessThanEqual(t, uHigh)); }
void main() {
  float v = 0.0;
  if (uMode == 0) {
    if (!inside(vTex)) discard;
    v = value(vTex);
  } else {
    int n = 0;
    float best = uMode == 2 ? 1e30 : -1e30, sum = 0.0;
    for (int i = 0; i < uSteps; i++) {
      vec3 t = vTex + uStep * (float(i) - 0.5 * float(uSteps - 1));
      if (!inside(t)) continue;
      float s = value(t);
      best = uMode == 2 ? min(best, s) : max(best, s);
      sum += s;
      n++;
    }
    if (n == 0) discard;
    v = uMode == 3 ? sum / float(n) : best;
  }
  if (v < uThreshold) discard;
  float t = clamp((v - uWindow.x) * uWindow.y, 0.0, 1.0);
  outColor = vec4(texture(uLut, vec2((t * 255.0 + 0.5) / 256.0, uLutRow)).rgb * uOpacity, uOpacity);
}`;

const maskShader = /* glsl */ `
precision highp float;
precision highp int;
precision highp usampler3D;
uniform usampler3D uMask;
uniform vec3 uDims;
uniform int uChannels, uCount;
uniform vec4 uStyle[32];   // rgb, 1 when emphasized
uniform int uSlot[32];
uniform vec3 uPx, uPy;     // texture step for one pixel to the right and up
uniform float uFill, uOutline, uLine;
in vec3 vTex;
out vec4 outColor;
uint bitsAt(vec3 t) {
  if (any(lessThan(t, vec3(0.0))) || any(greaterThanEqual(t, vec3(1.0)))) return 0u;
  uvec4 b = texelFetch(uMask, ivec3(t * uDims), 0);
  uint bits = b.r;
  if (uChannels > 1) bits |= b.g << 8;
  if (uChannels > 2) bits |= (b.b << 16) | (b.a << 24);
  return bits;
}
void main() {
  uint here = bitsAt(vTex);
  if (here == 0u) discard;
  uint all4 = bitsAt(vTex + uPx * uLine) & bitsAt(vTex - uPx * uLine) & bitsAt(vTex + uPy * uLine) & bitsAt(vTex - uPy * uLine);
  vec4 color = vec4(0.0);
  for (int i = 0; i < uCount; i++) {
    uint bit = 1u << uint(uSlot[i]);
    if ((here & bit) == 0u) continue;
    bool edge = (all4 & bit) == 0u;
    float alpha = edge ? max(uFill, uOutline) : uFill * (uStyle[i].a > 0.5 ? 1.0 : 0.8);
    color = vec4(uStyle[i].rgb * alpha + color.rgb * (1.0 - alpha), alpha + color.a * (1.0 - alpha));
  }
  if (color.a <= 0.0) discard;
  outColor = color;
}`;

const MODES: Record<SlabMode, number> = { none: 0, mip: 1, minip: 2, mean: 3 };
const blending = {
  blending: THREE.CustomBlending,
  blendSrc: THREE.OneFactor,
  blendDst: THREE.OneMinusSrcAlphaFactor,
  depthTest: false,
  depthWrite: false,
  transparent: true,
} as const;

export class SliceRenderer {
  private readonly lut = lutTexture();
  private readonly camera = new THREE.Camera();
  private readonly mesh: THREE.Mesh;
  private readonly plane = { uCenter: { value: new THREE.Vector3() }, uRight: { value: new THREE.Vector3() }, uUp: { value: new THREE.Vector3() }, uHalf: { value: new THREE.Vector2() } };
  private readonly volumeMaterial: THREE.ShaderMaterial;
  private readonly maskMaterial: THREE.ShaderMaterial;
  private readonly color = new THREE.Color();

  constructor(private readonly gpu: Gpu) {
    this.volumeMaterial = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader,
      fragmentShader: volumeShader,
      ...blending,
      uniforms: {
        ...this.plane,
        uFromWorld: { value: new THREE.Matrix4() }, uVolume: { value: null }, uLut: { value: this.lut }, uDims: { value: new THREE.Vector3() },
        uStep: { value: new THREE.Vector3() }, uLow: { value: new THREE.Vector3() }, uHigh: { value: new THREE.Vector3(1, 1, 1) }, uWindow: { value: new THREE.Vector2() }, uLutRow: { value: 0 }, uOpacity: { value: 1 },
        uThreshold: { value: 0 }, uMode: { value: 0 }, uSteps: { value: 1 }, uSmooth: { value: true },
      },
    });
    this.maskMaterial = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader,
      fragmentShader: maskShader,
      ...blending,
      uniforms: {
        ...this.plane,
        uFromWorld: { value: new THREE.Matrix4() }, uMask: { value: null }, uDims: { value: new THREE.Vector3() }, uChannels: { value: 1 }, uCount: { value: 0 },
        uStyle: { value: Array.from({ length: 32 }, () => new THREE.Vector4()) }, uSlot: { value: new Array<number>(32).fill(0) },
        uPx: { value: new THREE.Vector3() }, uPy: { value: new THREE.Vector3() }, uFill: { value: 0.35 }, uOutline: { value: 0.9 }, uLine: { value: 1 },
      },
    });
    this.mesh = new THREE.Mesh(screenQuad(), this.volumeMaterial);
    this.mesh.frustumCulled = false;
  }

  /** Between Gpu.begin() and Gpu.present(). Layers are drawn in order. */
  draw(plane: SlicePlane, width: number, height: number, volumes: VolumeLayer[], masks: MaskLayer[], pixelRatio = 1): void {
    this.plane.uCenter.value.fromArray(plane.center);
    this.plane.uRight.value.fromArray(plane.right);
    this.plane.uUp.value.fromArray(plane.up);
    this.plane.uHalf.value.set((width / 2) * plane.mmPerPixel, (height / 2) * plane.mmPerPixel);
    for (const layer of volumes) if (layer.opacity > 0) this.drawVolume(layer, plane);
    for (const layer of masks) if (layer.styles.length && (layer.fill > 0 || layer.outline > 0)) this.drawMasks(layer, plane, pixelRatio);
  }

  private drawVolume({ volume, lower, upper, lut, opacity, threshold, smooth, slab }: VolumeLayer, plane: SlicePlane): void {
    const u = this.volumeMaterial.uniforms;
    const low = volume.encode(lower);
    u.uVolume.value = volume.texture;
    u.uFromWorld.value.copy(volume.fromWorld);
    u.uDims.value.set(volume.texture.image.width, volume.texture.image.height, volume.texture.image.depth);
    u.uLow.value.copy(volume.low);
    u.uHigh.value.copy(volume.high);
    u.uWindow.value.set(low, 1 / Math.max(1e-6, volume.encode(upper) - low));
    u.uLutRow.value = lutRow(lut);
    u.uOpacity.value = opacity;
    u.uThreshold.value = threshold === null ? -1e30 : volume.encode(threshold);
    u.uSmooth.value = smooth;
    u.uMode.value = slab.thicknessMm > 0 ? MODES[slab.mode] : 0;
    if (u.uMode.value) {
      // Sample at least twice per voxel along the slab.
      const finest = Math.min(...volume.volume.grid.spacing);
      const steps = Math.min(256, Math.max(2, Math.ceil((slab.thicknessMm / finest) * 2)));
      u.uSteps.value = steps;
      directionInTexture(u.uStep.value, plane.normal, slab.thicknessMm / steps, volume.fromWorld);
    }
    this.render(this.volumeMaterial);
  }

  private drawMasks({ masks, styles, fill, outline }: MaskLayer, plane: SlicePlane, pixelRatio: number): void {
    const u = this.maskMaterial.uniforms;
    u.uMask.value = masks.texture;
    u.uFromWorld.value.copy(masks.fromWorld);
    u.uDims.value.fromArray(masks.grid.dims);
    u.uChannels.value = masks.channelCount;
    u.uCount.value = styles.length;
    styles.forEach(({ slot, color, emphasized }, i) => {
      this.color.set(color).convertLinearToSRGB(); // display value of the hex color
      u.uStyle.value[i].set(this.color.r, this.color.g, this.color.b, emphasized ? 1 : 0);
      u.uSlot.value[i] = slot;
    });
    directionInTexture(u.uPx.value, plane.right, plane.mmPerPixel, masks.fromWorld);
    directionInTexture(u.uPy.value, plane.up, plane.mmPerPixel, masks.fromWorld);
    u.uFill.value = fill;
    u.uOutline.value = outline;
    u.uLine.value = Math.max(1, Math.round(1.25 * pixelRatio));
    this.render(this.maskMaterial);
  }

  private render(material: THREE.ShaderMaterial): void {
    this.mesh.material = material;
    material.uniformsNeedUpdate = true;
    this.gpu.renderer.render(this.mesh, this.camera);
  }

  dispose(): void {
    this.lut.dispose();
    this.volumeMaterial.dispose();
    this.maskMaterial.dispose();
    this.mesh.geometry.dispose();
  }
}

function directionInTexture(out: THREE.Vector3, direction: Vec3, length: number, fromWorld: THREE.Matrix4): void {
  const e = fromWorld.elements;
  const [x, y, z] = direction;
  out.set(e[0] * x + e[4] * y + e[8] * z, e[1] * x + e[5] * y + e[9] * z, e[2] * x + e[6] * y + e[10] * z).multiplyScalar(length);
}
