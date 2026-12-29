/**
 * Draws the 3D scene of one pane.
 *
 * Opaque surfaces come first. Every translucent structure is then drawn by itself into a layer
 * (its nearest surface only, hidden by opaque ones). A structure therefore looks like a clean
 * glass shell, and nothing inside another translucent structure ever disappears: a tumor stays
 * visible through brain, dura and skull at the same time. The layers are collected from the
 * inner to the outer structures, and each goes above or below the collected ones pixel by
 * pixel: the skull lies in front of the brain, but behind it where a cut opens both.
 *
 * Volume rendering is drawn once, over the opaque surfaces. What of it lies in front of a
 * translucent structure is laid over the layer of that structure before it is collected.
 */
import * as THREE from 'three';
import type { Vec3 } from '@/lib/api/types';
import type { MeshData } from '@/lib/geometry/mesh';
import { along, dot, perpendicular, scale } from '@/lib/vec';
import type { Sphere, ViewProjection } from './camera';
import { asShown, screenQuad, type Gpu } from './gpu';
import { bufferGeometryOf, bvhOf, withSides, type PreparedMesh } from './mesh-prep';
import {
  capFragment, collectFragment, compositeFragment, compositeVertex, flatFragment, flatVertex, LIGHT, MATERIALS, planeFragment, planeVertex, stencilFragment, surfaceFragment, surfaceVertex, veilFragment, volumeFragment,
  type MaterialKey,
} from './shading';
import type { VolumeTexture } from './volume';

export interface HalfSpace { normal: Vec3; constant: number }
export interface Capsule { a: Vec3; b: Vec3; radius: number }

/** GPU buffers of one immutable mesh, shared by all panes that show it. */
export class GpuMesh {
  readonly geometry: THREE.BufferGeometry;
  /** Same vertices, fewer triangles; drawn while the camera moves */
  lod: THREE.BufferGeometry | null = null;
  readonly sphere: Sphere;
  constructor(readonly data: MeshData, readonly prepared: PreparedMesh) {
    const { edges } = prepared;
    this.geometry = bufferGeometryOf(edges ? { positions: this.withEdges(data.positions, 3), indices: edges.indices } : data);
    this.geometry.setAttribute('aShade', new THREE.BufferAttribute(edges ? joined(prepared.shading, edges.shading) : prepared.shading, 4, true));
    this.sphere = boundingSphere(data.positions);
    this.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(...this.sphere.center), this.sphere.radius);
  }
  /** Values of the vertices, followed by those of the ones that sharp edges add. */
  withEdges(values: Float32Array, size: number): Float32Array {
    const { edges } = this.prepared;
    if (!edges) return values;
    const more = new Float32Array(edges.source.length * size);
    edges.source.forEach((v, i) => more.set(values.subarray(v * size, (v + 1) * size), i * size));
    return joined(values, more);
  }
  setLod(indices: Uint32Array): void {
    this.lod?.dispose();
    this.lod = new THREE.BufferGeometry();
    for (const [name, attribute] of Object.entries(this.geometry.attributes)) this.lod.setAttribute(name, attribute);
    this.lod.setIndex(new THREE.BufferAttribute(withSides(this.data, indices, this.prepared), 1));
    this.lod.boundingSphere = this.geometry.boundingSphere;
  }
  get bytes(): number {
    return this.data.positions.byteLength * 1.7 + this.data.indices.byteLength * 2 + (this.prepared.edges ? this.data.positions.byteLength * 1.7 + this.data.indices.byteLength : 0);
  }
  dispose(): void {
    this.geometry.dispose();
    this.lod?.dispose();
  }
}

function joined<T extends Float32Array | Int16Array>(a: T, b: T): T {
  const out = new (a.constructor as new (length: number) => T)(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

export function boundingSphere(positions: ArrayLike<number>): Sphere {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let c = 0; c < 3; c++) {
      min[c] = Math.min(min[c], positions[i + c]);
      max[c] = Math.max(max[c], positions[i + c]);
    }
  }
  if (min[0] > max[0]) return { center: [0, 0, 0], radius: 1 };
  const center: Vec3 = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  let r = 0;
  for (let i = 0; i < positions.length; i += 3) r = Math.max(r, Math.hypot(positions[i] - center[0], positions[i + 1] - center[1], positions[i + 2] - center[2]));
  return { center, radius: Math.max(r, 0.1) };
}

export interface CutImage { volume: VolumeTexture; lower: number; upper: number }

export interface SceneItem {
  id: string;
  /** Set when a structure is drawn in several pieces */
  part?: string;
  mesh: GpuMesh;
  /** Column-major */
  matrix: number[];
  color: string;
  opacity: number;
  material: MaterialKey;
  wireframe: boolean;
  clips: HalfSpace[];
  highlight?: 'hover' | 'selected' | null;
  /** Grayed out while another structure is being edited */
  muted?: boolean;
  /** Signed distance per vertex and the range of the color scale in mm: [full color, tolerance] */
  heat?: { values: Float32Array; range: [number, number] } | null;
  /** Tool volumes already removed on screen while the worker computes the real cut */
  carve?: Capsule[];
  /** Draws only what lies outside or inside a box: a block that is being carved replaces that part of the structure */
  box?: { min: Vec3; max: Vec3; show: 'outside' | 'inside' };
  /** Vertices being sculpted; replaces the mesh's own buffers */
  live?: LiveSurface | null;
}

/** Editable copy of a surface's vertices during a sculpting stroke. */
export class LiveSurface {
  readonly geometry: THREE.BufferGeometry;
  private readonly position: THREE.BufferAttribute;
  private readonly shading: THREE.BufferAttribute;
  /** Extent of the shape as it is now, for the depth range of the view */
  sphere: Sphere;
  constructor(indices: Uint32Array, positions: Float32Array, shading: Int16Array, sphere: Sphere) {
    this.sphere = sphere;
    this.geometry = new THREE.BufferGeometry();
    this.position = new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage);
    this.shading = new THREE.BufferAttribute(shading, 4, true).setUsage(THREE.DynamicDrawUsage);
    this.geometry.setAttribute('position', this.position);
    this.geometry.setAttribute('aShade', this.shading);
    this.geometry.setIndex(new THREE.BufferAttribute(indices, 1));
    // Never culled by its bounds: they change with every movement.
    this.geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), Infinity);
  }
  changed(): void {
    this.position.needsUpdate = true;
    this.shading.needsUpdate = true;
  }
  dispose(): void {
    this.geometry.dispose();
  }
}

export interface SlicePlaneItem { matrix: number[]; halfWidth: number; halfHeight: number; image: CutImage; border: string }
export interface VolumeRendering { image: VolumeTexture; transfer: THREE.DataTexture; lower: number; upper: number; mip: boolean; density: number; clips: HalfSpace[] }

export interface SceneFrame {
  view: ViewProjection;
  background: string;
  items: SceneItem[];
  /** Lines, tubes, markers: any three.js objects using the materials of this module */
  solids: THREE.Object3D[];
  glass: THREE.Object3D[];
  planes: SlicePlaneItem[];
  volume: VolumeRendering | null;
  /** Image painted on cut surfaces */
  cutImage: CutImage | null;
  /** The camera is moving: use simplified surfaces */
  moving: boolean;
}

const ACCENT = new THREE.Color(0x5cc6dc).convertLinearToSRGB();
const displayColor = (color: string) => new THREE.Color(color).convertLinearToSRGB();
const premultiplied = { blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor } as const;

const clipUniforms = () => ({
  uClip: { value: Array.from({ length: 8 }, () => new THREE.Vector4()) }, uClipCount: { value: 0 },
  uCarveA: { value: Array.from({ length: 8 }, () => new THREE.Vector4()) }, uCarveB: { value: Array.from({ length: 8 }, () => new THREE.Vector4()) }, uCarveCount: { value: 0 },
  uBoxMin: { value: new THREE.Vector3() }, uBoxMax: { value: new THREE.Vector3() }, uBoxMode: { value: 0 },
});
function setClips(uniforms: Record<string, THREE.IUniform>, clips: HalfSpace[]): void {
  const used = clips.slice(0, 8);
  used.forEach((clip, i) => uniforms.uClip.value[i].set(...clip.normal, clip.constant));
  uniforms.uClipCount.value = used.length;
}

/** Clip planes for an object made with the materials below. */
export function clipObject(object: THREE.Object3D, clips: HalfSpace[]): void {
  setClips(((object as THREE.Mesh).material as THREE.ShaderMaterial).uniforms, clips);
}

/** Unlit color for lines, points and selection overlays. */
export function flatMaterial(color: string, options: { opacity?: number; vertexColors?: boolean; onTop?: boolean; size?: number; offset?: number } = {}): THREE.ShaderMaterial {
  const translucent = (options.opacity ?? 1) < 1;
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: flatVertex,
    fragmentShader: flatFragment,
    defines: options.vertexColors ? { VERTEX_COLOR: 1 } : {},
    uniforms: { ...clipUniforms(), uColor: { value: displayColor(color) }, uOpacity: { value: options.opacity ?? 1 }, uSize: { value: options.size ?? 6 } },
    ...(translucent ? premultiplied : {}),
    transparent: translucent,
    depthWrite: !translucent,
    depthTest: !options.onTop,
    side: THREE.DoubleSide,
    polygonOffset: options.offset !== undefined,
    polygonOffsetFactor: options.offset ?? 0,
    polygonOffsetUnits: options.offset ?? 0,
  });
}

/** Lit surface for instruments, implants and markers. */
export function solidMaterial(color: string, options: { opacity?: number; material?: MaterialKey } = {}): THREE.ShaderMaterial {
  const material = surfaceMaterial(false, false);
  const opacity = options.opacity ?? 1;
  material.uniforms.uColor.value = displayColor(color);
  material.uniforms.uMaterial.value.fromArray(MATERIALS[options.material ?? 'glossy'].values);
  material.uniforms.uOpacity.value = opacity;
  material.uniforms.uShell.value = opacity < 1;
  if (opacity < 1) {
    Object.assign(material, premultiplied, { transparent: true, depthWrite: false, side: THREE.FrontSide });
  }
  return material;
}

function surfaceMaterial(cut: boolean, heat: boolean): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: surfaceVertex,
    fragmentShader: surfaceFragment,
    defines: { ...(cut ? { CUT: 1 } : {}), ...(heat ? { HEAT: 1 } : {}) },
    side: THREE.DoubleSide,
    uniforms: {
      ...clipUniforms(),
      uColor: { value: new THREE.Color() }, uAccent: { value: ACCENT }, uMaterial: { value: new THREE.Vector4() }, uHighlight: { value: 0 }, uOpacity: { value: 1 },
      uDesaturate: { value: 0 }, uShell: { value: false }, uBehind: { value: false }, uOpaqueDepth: { value: null }, uViewport: { value: new THREE.Vector2(1, 1) },
      uPerspective: { value: true }, uHeatRange: { value: new THREE.Vector2(1, 0) }, uLight: LIGHT,
    },
  });
}

interface Node { object: THREE.Mesh; heat: Float32Array | null; heatGeometry: THREE.BufferGeometry | null; materials: Map<string, THREE.ShaderMaterial>; wire: THREE.Mesh | null }

export class SceneRenderer {
  private readonly nodes = new Map<string, Node>();
  private readonly root = new THREE.Group();
  private main: THREE.WebGLRenderTarget | null = null;
  private layer: THREE.WebGLRenderTarget | null = null;
  private shells: THREE.WebGLRenderTarget | null = null;
  private cloud: THREE.WebGLRenderTarget | null = null;
  private veiled: THREE.WebGLRenderTarget | null = null;
  private readonly over: THREE.ShaderMaterial;
  private readonly under: THREE.ShaderMaterial;
  private readonly quad: THREE.Mesh;
  private readonly composite: THREE.ShaderMaterial;
  private readonly volumeMaterial: THREE.ShaderMaterial;
  private readonly veil: THREE.ShaderMaterial;
  private readonly planeGeometry = screenQuad();
  private readonly planeMeshes: THREE.Mesh[] = [];
  private readonly counter: THREE.Mesh;
  private readonly countIn: THREE.ShaderMaterial;
  private readonly countOut: THREE.ShaderMaterial;
  private readonly cap: THREE.Mesh;
  private readonly still = new THREE.Camera();

  constructor(private readonly gpu: Gpu) {
    this.root.matrixAutoUpdate = false;
    this.composite = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: compositeVertex, fragmentShader: compositeFragment, uniforms: { uLayer: { value: null } },
      ...premultiplied, transparent: true, depthTest: false, depthWrite: false,
    });
    const collecting = (options: Partial<THREE.ShaderMaterial>) => new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: compositeVertex, fragmentShader: collectFragment, uniforms: { uLayer: { value: null }, uDepth: { value: null } },
      ...premultiplied, transparent: true, depthTest: true, ...options,
    });
    this.over = collecting({ depthFunc: THREE.LessDepth, depthWrite: true });
    this.under = collecting({ depthFunc: THREE.GreaterEqualDepth, depthWrite: false, blendSrc: THREE.OneMinusDstAlphaFactor, blendDst: THREE.OneFactor });
    const volume = {
      ...clipUniforms(), ...imageUniforms(), uTransfer: { value: null }, uWorldFromClip: { value: new THREE.Matrix4() }, uRange: { value: new THREE.Vector2() },
      uStepMm: { value: 1 }, uDensity: { value: 1 }, uJitter: { value: 1 }, uMode: { value: 0 }, uEvery: { value: 1 },
    };
    this.volumeMaterial = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: compositeVertex, fragmentShader: volumeFragment, depthTest: false, depthWrite: false,
      uniforms: { ...volume, uOpaqueDepth: { value: null }, uTexel: { value: new THREE.Vector3() } },
    });
    this.veil = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: compositeVertex, fragmentShader: veilFragment, depthTest: false, depthWrite: false,
      uniforms: { ...volume, uLayer: { value: null }, uDepth: { value: null }, uCloud: { value: null }, uMarks: { value: [] } },
    });
    this.quad = new THREE.Mesh(screenQuad(), this.composite);
    this.quad.frustumCulled = false;

    const counting = (side: THREE.Side, zPass: THREE.StencilOp) => new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: flatVertex, fragmentShader: stencilFragment, side, uniforms: { ...clipUniforms(), uSize: { value: 1 } },
      colorWrite: false, depthWrite: false, depthTest: false, stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, stencilZPass: zPass,
    });
    this.countIn = counting(THREE.BackSide, THREE.IncrementWrapStencilOp);
    this.countOut = counting(THREE.FrontSide, THREE.DecrementWrapStencilOp);
    this.counter = new THREE.Mesh();
    this.counter.matrixAutoUpdate = false;
    this.cap = new THREE.Mesh(this.planeGeometry, new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: flatVertex, fragmentShader: capFragment, side: THREE.DoubleSide, ...premultiplied, transparent: true,
      depthFunc: THREE.LessEqualDepth, stencilWrite: true, stencilFunc: THREE.NotEqualStencilFunc, stencilRef: 0,
      uniforms: {
        ...clipUniforms(), uSize: { value: 1 }, uColor: { value: new THREE.Color() }, uAccent: { value: ACCENT }, uFacing: { value: new THREE.Vector3() }, uOpacity: { value: 1 }, uDesaturate: { value: 0 },
        uHighlight: { value: 0 }, ...imageUniforms(), uImageWindow: { value: new THREE.Vector2() }, uViewport: { value: new THREE.Vector2() },
        uImageOn: { value: false }, uBehind: { value: false }, uTie: { value: 0 }, uOpaqueDepth: { value: null }, uLight: LIGHT,
      },
    }));
    this.cap.matrixAutoUpdate = false;
    this.cap.frustumCulled = false;
  }

  /**
   * Fills the cut of a closed structure. Counting the surface crossings behind a plane leaves a non-zero stencil exactly
   * where the line of sight is inside the structure at that plane. Each plane counts for itself: a wall that another one
   * takes away closes the structure all the same. `cutFace` finds the same places for the pointer.
   */
  private drawCaps(item: SceneItem, frame: SceneFrame, width: number, height: number, tie = 0): void {
    const { renderer } = this.gpu;
    const { view } = frame;
    const facing = item.clips.filter((clip) =>
      view.state.orthographic ? dot(clip.normal, view.axes.forward) > 1e-6 : dot(clip.normal, view.state.position) + clip.constant < 0);
    if (!facing.length) return;
    this.counter.geometry = frame.moving && item.mesh.lod ? item.mesh.lod : item.mesh.geometry;
    this.counter.matrix.fromArray(item.matrix);
    this.counter.matrixWorldNeedsUpdate = true;
    const u = (this.cap.material as THREE.ShaderMaterial).uniforms;
    const shell = item.opacity < 0.995;
    u.uColor.value.set(item.color).convertLinearToSRGB();
    u.uOpacity.value = item.opacity;
    u.uDesaturate.value = item.muted ? 0.75 : 0;
    u.uHighlight.value = item.highlight ? 1 : 0;
    u.uImageOn.value = frame.cutImage !== null;
    if (frame.cutImage) setImage(u, frame.cutImage);
    u.uBehind.value = shell;
    u.uTie.value = tie;
    u.uOpaqueDepth.value = shell ? (this.targets(width, height)[0].depthTexture ?? null) : null;
    u.uViewport.value.set(width, height);
    const center = new THREE.Vector3(...item.mesh.sphere.center).applyMatrix4(this.counter.matrix);
    const radius = item.mesh.sphere.radius * this.counter.matrix.getMaxScaleOnAxis() * 1.01;
    for (const clip of facing) {
      for (const material of [this.countIn, this.countOut]) {
        setClips(material.uniforms, [clip]);
        this.counter.material = material;
        renderer.render(this.counter, view.three);
      }
      const n = new THREE.Vector3(...clip.normal);
      const at = center.clone().addScaledVector(n, -(n.dot(center) + clip.constant));
      const side = new THREE.Vector3(...perpendicular(clip.normal)).multiplyScalar(radius);
      this.cap.matrix.makeBasis(side, new THREE.Vector3().crossVectors(n, side), n).setPosition(at);
      this.cap.matrixWorldNeedsUpdate = true;
      u.uFacing.value.copy(n).negate().transformDirection(view.three.matrixWorldInverse);
      setClips(u, item.clips.filter((other) => other !== clip));
      renderer.render(this.cap, view.three);
      renderer.clear(false, false, true);
    }
  }

  /** Between Gpu.begin() and Gpu.present(). */
  draw(frame: SceneFrame, width: number, height: number): void {
    const { renderer } = this.gpu;
    const camera = frame.view.three;
    const shells: { node: Node; item: SceneItem; depth: number }[] = [];
    const seen = new Set<string>();
    for (const item of frame.items) {
      if (item.opacity <= 0.004) continue;
      seen.add(nodeKey(item));
      const node = this.sync(item, frame, width, height);
      const shell = item.opacity < 0.995;
      node.object.visible = !shell;
      if (node.wire) node.wire.visible = !shell;
      if (shell) shells.push({ node, item, depth: this.frontDepth(item, frame.view) });
    }
    for (const [id, node] of this.nodes) if (!seen.has(id)) this.drop(id, node);
    this.syncPlanes(frame);
    for (const object of frame.solids) this.root.add(object);

    const layered = shells.length > 0 || frame.volume !== null;
    // Larger structures first: at equal depth the smaller one inside is painted over them.
    const cut = frame.items.filter((item) => item.opacity > 0.004 && item.clips.length > 0 && isCapped(item)).sort((a, b) => b.mesh.sphere.radius - a.mesh.sphere.radius);
    if (!layered) {
      renderer.render(this.root, camera);
      for (const item of cut) this.drawCaps(item, frame, width, height);
    } else {
      const [main, layer, collected] = this.targets(width, height);
      renderer.setRenderTarget(main);
      renderer.setClearColor(asShown(frame.background), 1);
      renderer.clear();
      renderer.render(this.root, camera);
      for (const item of cut) if (item.opacity >= 0.995) this.drawCaps(item, frame, width, height);

      renderer.setClearColor(0x000000, 0);
      let cloud: THREE.WebGLRenderTarget | null = null;
      if (frame.volume) {
        cloud = this.cloudTarget(width, height);
        this.drawVolume(frame.volume, frame, width, height, cloud, main);
        this.blend(cloud, main);
      }
      if (shells.length) {
        shells.sort((a, b) => b.depth - a.depth);
        const widestOpaque = Math.max(0, ...cut.map((item) => (item.opacity >= 0.995 ? item.mesh.sphere.radius : 0)));
        renderer.setRenderTarget(collected);
        renderer.clear();
        for (const { node, item } of shells) {
          node.object.visible = true;
          if (node.wire) node.wire.visible = true;
          renderer.setRenderTarget(layer);
          renderer.clear();
          renderer.render(node.object, camera);
          if (cut.includes(item)) this.drawCaps(item, frame, width, height, item.mesh.sphere.radius < widestOpaque ? 1e-6 : -1e-6);
          node.object.visible = false;
          const shown = cloud ? this.behind(cloud, layer) : layer.texture;
          renderer.setRenderTarget(collected);
          for (const material of [this.under, this.over]) {
            material.uniforms.uLayer.value = shown;
            material.uniforms.uDepth.value = layer.depthTexture;
            this.quad.material = material;
            renderer.render(this.quad, this.still);
          }
        }
        this.blend(collected, main);
      }
      renderer.setRenderTarget(main);
      this.drawGlass(frame.glass, camera);
      // Show the result in the shared canvas.
      renderer.setRenderTarget(null);
      renderer.setViewport(0, 0, width, height);
      renderer.setScissor(0, 0, width, height);
      this.composite.uniforms.uLayer.value = main.texture;
      this.quad.material = this.composite;
      renderer.render(this.quad, this.still);
    }
    if (!layered) this.drawGlass(frame.glass, camera);
    for (const object of frame.solids) this.root.remove(object);
  }

  /** Tool previews and fibers: over everything translucent, and faintly through what is solid. */
  private drawGlass(objects: THREE.Object3D[], camera: THREE.Camera): void {
    for (const object of objects) {
      const materials: THREE.ShaderMaterial[] = [];
      object.traverse((child) => (child as THREE.Mesh).material && materials.push((child as THREE.Mesh).material as THREE.ShaderMaterial));
      const pass = (depth: THREE.DepthModes, factor: number) => {
        for (const material of materials) {
          material.depthFunc = depth;
          material.uniforms.uOpacity.value *= factor;
        }
        this.gpu.renderer.render(object, camera);
        for (const material of materials) material.uniforms.uOpacity.value /= factor;
      };
      pass(THREE.GreaterDepth, 0.3);
      pass(THREE.LessEqualDepth, 1);
    }
  }

  private blend(layer: THREE.WebGLRenderTarget, main: THREE.WebGLRenderTarget): void {
    this.composite.uniforms.uLayer.value = layer.texture;
    this.quad.material = this.composite;
    this.gpu.renderer.setRenderTarget(main);
    this.gpu.renderer.render(this.quad, this.still);
  }

  /** A translucent structure as it is seen through the volume in front of it. */
  private behind(cloud: THREE.WebGLRenderTarget, layer: THREE.WebGLRenderTarget): THREE.Texture {
    const [picture, ...marks] = cloud.textures;
    const u = this.veil.uniforms;
    u.uLayer.value = layer.texture;
    u.uDepth.value = layer.depthTexture;
    u.uCloud.value = picture;
    u.uMarks.value = marks;
    this.quad.material = this.veil;
    this.gpu.renderer.setRenderTarget(this.veiled);
    this.gpu.renderer.render(this.quad, this.still);
    return this.veiled!.texture;
  }

  /** Smallest distance along the view direction: which shell is in front of which. */
  private frontDepth(item: SceneItem, view: ViewProjection): number {
    const s = item.mesh.prepared.support;
    const m = item.matrix;
    const f = view.axes.forward;
    let depth = Infinity;
    for (let i = 0; i < s.length; i += 3) {
      const x = m[0] * s[i] + m[4] * s[i + 1] + m[8] * s[i + 2] + m[12];
      const y = m[1] * s[i] + m[5] * s[i + 1] + m[9] * s[i + 2] + m[13];
      const z = m[2] * s[i] + m[6] * s[i + 1] + m[10] * s[i + 2] + m[14];
      depth = Math.min(depth, x * f[0] + y * f[1] + z * f[2]);
    }
    return depth - dot(view.state.position, f);
  }

  private sync(item: SceneItem, frame: SceneFrame, width: number, height: number): Node {
    let node = this.nodes.get(nodeKey(item));
    if (!node) {
      const object = new THREE.Mesh();
      object.matrixAutoUpdate = false;
      node = { object, heat: null, heatGeometry: null, materials: new Map(), wire: null };
      this.nodes.set(nodeKey(item), node);
      this.root.add(object);
    }
    const heat = item.heat && !item.live ? item.heat : null;
    if (heat?.values !== node.heat) {
      node.heatGeometry?.dispose();
      node.heatGeometry = null;
      node.heat = heat?.values ?? null;
      if (heat) {
        node.heatGeometry = new THREE.BufferGeometry();
        for (const [name, attribute] of Object.entries(item.mesh.geometry.attributes)) node.heatGeometry.setAttribute(name, attribute);
        node.heatGeometry.setAttribute('aHeat', new THREE.BufferAttribute(item.mesh.withEdges(heat.values, 1), 1));
        node.heatGeometry.setIndex(item.mesh.geometry.getIndex());
        node.heatGeometry.boundingSphere = item.mesh.geometry.boundingSphere;
      }
    }
    const cut = item.clips.length > 0 || !!item.carve?.length || !!item.box;
    const key = `${cut ? 'c' : ''}${heat ? 'h' : ''}`;
    let material = node.materials.get(key);
    if (!material) node.materials.set(key, (material = surfaceMaterial(cut, heat !== null)));
    const u = material.uniforms;
    u.uColor.value.set(item.color).convertLinearToSRGB();
    u.uMaterial.value.fromArray(MATERIALS[item.material].values);
    u.uHighlight.value = item.highlight === 'selected' ? 0.9 : item.highlight === 'hover' ? 0.45 : 0;
    u.uDesaturate.value = item.muted ? 0.75 : 0;
    u.uOpacity.value = item.opacity;
    u.uShell.value = item.opacity < 0.995;
    u.uBehind.value = u.uShell.value;
    u.uOpaqueDepth.value = u.uShell.value ? (this.targets(width, height)[0].depthTexture ?? null) : null;
    u.uViewport.value.set(width, height);
    u.uPerspective.value = !frame.view.state.orthographic;
    if (heat) u.uHeatRange.value.set(...heat.range);
    if (cut) {
      setClips(u, item.clips);
      const carve = (item.carve ?? []).slice(-8);
      carve.forEach((c, i) => {
        u.uCarveA.value[i].set(...c.a, c.radius);
        u.uCarveB.value[i].set(...c.b, 0);
      });
      u.uCarveCount.value = carve.length;
      u.uBoxMode.value = item.box ? (item.box.show === 'outside' ? 1 : 2) : 0;
      if (item.box) {
        // The walls of the block lie exactly on the box and are not tissue surfaces. The rest reaches
        // a hair into the box, which closes the seam between the two pieces.
        const inset = item.box.show === 'inside' ? 0.004 : 0.06;
        u.uBoxMin.value.set(...item.box.min).addScalar(inset);
        u.uBoxMax.value.set(...item.box.max).addScalar(-inset);
      }
    }
    // Closed structures get a filled cut surface, so their inside is never seen.
    const side = item.clips.length > 0 && isCapped(item) ? THREE.FrontSide : THREE.DoubleSide;
    if (material.side !== side) {
      material.side = side;
      material.needsUpdate = true;
    }
    node.object.material = material;
    node.object.geometry = item.live?.geometry ?? node.heatGeometry ?? (frame.moving && item.mesh.lod ? item.mesh.lod : item.mesh.geometry);
    node.object.matrix.fromArray(item.matrix);
    node.object.matrixWorldNeedsUpdate = true;

    if (item.wireframe) {
      if (!node.wire) {
        const wire = flatMaterial('#0b1220', { opacity: 0.55, offset: -1 });
        wire.wireframe = true;
        node.wire = new THREE.Mesh(node.object.geometry, wire);
        node.wire.matrixAutoUpdate = false;
        node.wire.renderOrder = 1;
        node.object.add(node.wire);
      }
      node.wire.geometry = node.object.geometry;
      setClips((node.wire.material as THREE.ShaderMaterial).uniforms, item.clips);
    } else if (node.wire) {
      node.object.remove(node.wire);
      (node.wire.material as THREE.Material).dispose();
      node.wire = null;
    }
    return node;
  }

  private drop(id: string, node: Node): void {
    this.root.remove(node.object);
    node.heatGeometry?.dispose();
    node.materials.forEach((material) => material.dispose());
    if (node.wire) (node.wire.material as THREE.Material).dispose();
    this.nodes.delete(id);
  }

  private syncPlanes({ planes }: SceneFrame): void {
    while (this.planeMeshes.length < planes.length) {
      const mesh = new THREE.Mesh(this.planeGeometry, new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3, vertexShader: planeVertex, fragmentShader: planeFragment, side: THREE.DoubleSide,
        uniforms: { uExtent: { value: new THREE.Vector2() }, ...imageUniforms(), uImageWindow: { value: new THREE.Vector2() }, uBorder: { value: new THREE.Color() } },
      }));
      mesh.matrixAutoUpdate = false;
      mesh.frustumCulled = false;
      this.planeMeshes.push(mesh);
      this.root.add(mesh);
    }
    this.planeMeshes.forEach((mesh, i) => {
      mesh.visible = i < planes.length;
      if (!mesh.visible) return;
      const plane = planes[i];
      const u = (mesh.material as THREE.ShaderMaterial).uniforms;
      u.uExtent.value.set(plane.halfWidth, plane.halfHeight);
      u.uBorder.value.set(plane.border).convertLinearToSRGB();
      setImage(u, plane.image);
      mesh.matrix.fromArray(plane.matrix);
      mesh.matrixWorldNeedsUpdate = true;
    });
  }

  private drawVolume(rendering: VolumeRendering, frame: SceneFrame, width: number, height: number, layer: THREE.WebGLRenderTarget, main: THREE.WebGLRenderTarget): void {
    const u = this.volumeMaterial.uniforms;
    const { image } = rendering;
    const [nx, ny, nz] = image.volume.grid.dims;
    placeImage(u, image);
    u.uTransfer.value = rendering.transfer;
    u.uOpaqueDepth.value = main.depthTexture;
    u.uWorldFromClip.value.fromArray(frame.view.viewProjection).invert();
    u.uTexel.value.set(1 / nx, 1 / ny, 1 / nz);
    const low = image.encode(rendering.lower);
    u.uRange.value.set(low, 1 / Math.max(1e-6, image.encode(rendering.upper) - low));
    const finest = Math.min(...image.volume.grid.spacing);
    u.uStepMm.value = Math.max(finest * (frame.moving ? 1.6 : 0.6), 0.25) * (this.gpu.software ? 2 : 1);
    u.uDensity.value = rendering.density;
    u.uMode.value = rendering.mip ? 1 : 0;
    // Eight marks divide the way through the middle of the image evenly.
    const rate = new THREE.Vector3(...frame.view.axes.forward).applyMatrix3(new THREE.Matrix3().setFromMatrix4(image.fromWorld));
    const through = Math.min(...(['x', 'y', 'z'] as const).map((axis) => (image.high[axis] - image.low[axis]) / Math.abs(rate[axis])));
    u.uEvery.value = Math.ceil(through / u.uStepMm.value / 9);
    setClips(u, rendering.clips);
    this.quad.material = this.volumeMaterial;
    this.gpu.renderer.setRenderTarget(layer);
    this.gpu.renderer.clear();
    this.gpu.renderer.render(this.quad, this.still);
  }

  private targets(width: number, height: number): [THREE.WebGLRenderTarget, THREE.WebGLRenderTarget, THREE.WebGLRenderTarget] {
    if (!this.main || !this.layer || !this.shells || this.main.width !== width || this.main.height !== height) {
      this.disposeTargets();
      const samples = this.gpu.software ? 0 : 4;
      const options = { type: THREE.UnsignedByteType, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter } as const;
      const withDepth = () => {
        const depthTexture = new THREE.DepthTexture(width, height, THREE.UnsignedInt248Type);
        depthTexture.format = THREE.DepthStencilFormat;
        return new THREE.WebGLRenderTarget(width, height, { ...options, samples, stencilBuffer: true, depthTexture });
      };
      this.main = withDepth();
      this.layer = withDepth();
      this.shells = new THREE.WebGLRenderTarget(width, height, { ...options, depthBuffer: true });
    }
    return [this.main, this.layer, this.shells];
  }

  /** Where the volume is drawn: its picture, and two more that hold what it takes away up to eight marks along each line of sight. */
  private cloudTarget(width: number, height: number): THREE.WebGLRenderTarget {
    if (!this.cloud) {
      const options = { type: THREE.UnsignedByteType, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false } as const;
      this.cloud = new THREE.WebGLRenderTarget(width, height, { ...options, count: 3 });
      this.veiled = new THREE.WebGLRenderTarget(width, height, options);
    }
    return this.cloud;
  }

  private disposeTargets(): void {
    for (const target of [this.main, this.layer, this.shells, this.cloud, this.veiled]) {
      target?.depthTexture?.dispose();
      target?.dispose();
    }
    this.cloud = null;
    this.veiled = null;
  }

  dispose(): void {
    for (const [id, node] of this.nodes) this.drop(id, node);
    this.disposeTargets();
    for (const material of [this.composite, this.over, this.under]) material.dispose();
    this.volumeMaterial.dispose();
    this.veil.dispose();
    this.quad.geometry.dispose();
    this.planeGeometry.dispose();
    this.planeMeshes.forEach((mesh) => (mesh.material as THREE.Material).dispose());
    this.countIn.dispose();
    this.countOut.dispose();
    (this.cap.material as THREE.Material).dispose();
  }
}

const nodeKey = (item: SceneItem): string => (item.part ? `${item.id}/${item.part}` : item.id);
/** Whether clip planes hide a point */
export const isClipped = (clips: HalfSpace[], p: Vec3): boolean => clips.some((clip) => dot(clip.normal, p) + clip.constant < 0);

type Shape = Pick<SceneItem, 'id' | 'mesh' | 'matrix' | 'clips' | 'box' | 'live' | 'carve'>;
const isCapped = (item: Shape): boolean => item.mesh.prepared.closed && !item.live && !item.carve?.length && !item.box;

/** The uniforms of `imageChunk` in shading.ts */
const imageUniforms = (): Record<string, THREE.IUniform> => ({
  uImage: { value: null }, uImageFromWorld: { value: new THREE.Matrix4() }, uImageLow: { value: new THREE.Vector3() }, uImageHigh: { value: new THREE.Vector3(1, 1, 1) },
});
function placeImage(u: Record<string, THREE.IUniform>, volume: VolumeTexture): void {
  u.uImage.value = volume.texture;
  u.uImageFromWorld.value.copy(volume.fromWorld);
  u.uImageLow.value.copy(volume.low);
  u.uImageHigh.value.copy(volume.high);
}
function setImage(u: Record<string, THREE.IUniform>, { volume, lower, upper }: CutImage): void {
  const low = volume.encode(lower);
  placeImage(u, volume);
  u.uImageWindow.value.set(low, 1 / Math.max(1e-6, volume.encode(upper) - low));
}

// ------------------------------------------------------------------ picking

export interface PickHit {
  id: string;
  /** World point and outward unit normal of the triangle */
  point: Vec3;
  normal: Vec3;
  /** Its number; -1 on the face that a clip plane cuts, which has no triangles */
  face: number;
  distance: number;
  /** The ray met the inside of the surface */
  back: boolean;
}

const threeRay = new THREE.Ray();
const inverse = new THREE.Matrix4();
const point = new THREE.Vector3();
const direction = new THREE.Vector3();

/** Where a ray enters a closed structure through the face that a clip plane leaves of it. `walls` are all crossings of its surface, hidden ones as well. */
function cutFace(item: Shape, origin: Vec3, dir: Vec3, walls: PickHit[]): PickHit | null {
  let plane: HalfSpace | null = null;
  let at = 0;
  for (const clip of item.clips) {
    const height = dot(clip.normal, origin) + clip.constant;
    if (height >= 0) continue;
    // The planes leave a convex space: the ray enters it through the last one that it meets, or never.
    const t = -height / dot(clip.normal, dir);
    if (!(t > 0) || !Number.isFinite(t)) return null;
    if (t > at) [plane, at] = [clip, t];
  }
  if (!plane) return null;
  const p = along(origin, dir, at);
  if (isClipped(item.clips.filter((clip) => clip !== plane), p)) return null;
  const distance = Math.hypot(p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]);
  // Inside, more walls lead out than in. At an edge or a corner the ray meets several triangles, which are one wall all the same.
  let [depth, last] = [0, -Infinity];
  const met = new Set<boolean>();
  for (const wall of walls.filter((w) => w.distance >= distance).sort((a, b) => a.distance - b.distance)) {
    if (wall.distance - last > 1e-4) met.clear();
    last = wall.distance;
    if (!met.has(wall.back)) depth += wall.back ? 1 : -1;
    met.add(wall.back);
  }
  if (depth === 0) return null;
  return { id: item.id, point: p, normal: scale(plane.normal, -1), face: -1, distance, back: false };
}

/** Everything a ray crosses, nearest first: surfaces without what clip planes hide, and the faces that these planes cut. */
export function raycast(items: Shape[], origin: Vec3, dir: Vec3): PickHit[] {
  const hits: PickHit[] = [];
  const cuts: { hit: PickHit; radius: number }[] = [];
  for (const item of items) {
    const walls: PickHit[] = [];
    const world = new THREE.Matrix4().fromArray(item.matrix);
    inverse.copy(world).invert();
    threeRay.origin.set(...origin).applyMatrix4(inverse);
    threeRay.direction.set(...dir).transformDirection(inverse);
    const found = bvhOf(item.mesh.data, item.mesh.prepared).raycast(threeRay, THREE.DoubleSide) as unknown as { point: THREE.Vector3; face: { normal: THREE.Vector3 }; faceIndex: number }[];
    for (const hit of found) {
      point.copy(hit.point).applyMatrix4(world);
      const p = point.toArray() as Vec3;
      if (item.box && [0, 1, 2].every((c) => p[c] > item.box!.min[c] + 0.004 && p[c] < item.box!.max[c] - 0.004) === (item.box.show === 'outside')) continue;
      // Normals transform with the inverse transpose; for rigid and uniform scaling this is the rotation.
      direction.copy(hit.face.normal).applyMatrix3(normalMatrix(world)).normalize();
      const n = direction.toArray() as Vec3;
      walls.push({ id: item.id, point: p, normal: n, face: hit.faceIndex, distance: Math.hypot(p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]), back: dot(n, dir) > 0 });
    }
    const cut = item.clips.length && isCapped(item) ? cutFace(item, origin, dir, walls) : null;
    if (cut) cuts.push({ hit: cut, radius: item.mesh.sphere.radius });
    hits.push(...walls.filter((wall) => !isClipped(item.clips, wall.point)));
  }
  // Cut faces lie in one plane: that of the smaller structure, which is inside, is drawn over the other.
  return [...cuts.sort((a, b) => a.radius - b.radius).map(({ hit }) => hit), ...hits].sort((a, b) => a.distance - b.distance);
}
const normalMatrix = (() => {
  const m = new THREE.Matrix3();
  return (world: THREE.Matrix4) => m.getNormalMatrix(world);
})();
