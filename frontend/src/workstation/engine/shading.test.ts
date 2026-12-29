import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { Series, Vec3 } from '@/lib/api/types';
import { IDENTITY, transformPoint } from '@/lib/vec';
import type { Gpu } from './gpu';
import { prepareMesh } from './mesh-prep';
import { GpuMesh, SceneRenderer, solidMaterial, type SceneFrame, type SceneItem, type VolumeRendering } from './scene-renderer';
import { BRIGHTNESS, capFragment, DEFAULT_LIGHT, LIGHT, lightOf, lightUniform, planeFragment, setLight, surfaceFragment, veilFragment, volumeFragment } from './shading';
import { sphereMesh } from './shapes';
import { gridOf, Volume, VolumeTexture } from './volume';

describe('the light of the 3D scene', () => {
  it('is the usual light until something else is chosen, also for a shader that was never told', () => {
    // A uniform that is not set is zero in GLSL.
    expect(lightUniform(DEFAULT_LIGHT)).toEqual([0, 0]);
    expect(LIGHT.value).toEqual([0, 0]);
  });

  it('turns brightness and direction into the uniform of the shaders', () => {
    expect(lightUniform({ brightness: 1.5, from: 'above' })).toEqual([0.5, 1]);
    expect(lightUniform({ brightness: 0.5, from: 'camera' })).toEqual([-0.5, 0]);
  });

  it('reads a remembered setting and falls back to the usual light where it makes no sense', () => {
    expect(lightOf({ brightness: 1.2, from: 'above' })).toEqual({ brightness: 1.2, from: 'above' });
    for (const broken of [null, undefined, 'bright', 7, {}, { brightness: 'much', from: 'below' }, { brightness: Number.NaN }]) expect(lightOf(broken)).toEqual(DEFAULT_LIGHT);
    // Never black and never burnt out
    expect(lightOf({ brightness: 0 }).brightness).toBe(BRIGHTNESS.min);
    expect(lightOf({ brightness: 40, from: 'above' })).toEqual({ brightness: BRIGHTNESS.max, from: 'above' });
  });

  it('is part of every lit shader, and of nothing that shows the images', () => {
    for (const shader of [surfaceFragment, capFragment]) {
      expect(shader).toContain('uniform vec2 uLight;');
      expect(shader).toContain('uLight.y > 0.5 ? normalize(viewMatrix[2].xyz) : vec3(-0.3578, 0.5367, 0.7641)');
      expect(shader).toContain('* (1.0 + uLight.x);');
    }
    expect(volumeFragment).not.toContain('uLight');
  });

  it('reaches every lit material through one shared uniform', () => {
    const marker = solidMaterial('#ff0000');
    const glass = solidMaterial('#00ff00', { opacity: 0.4 });
    const cap = (new SceneRenderer({} as Gpu) as unknown as { cap: THREE.Mesh }).cap.material as THREE.ShaderMaterial;
    for (const material of [marker, glass, cap]) expect(material.uniforms.uLight).toBe(LIGHT);
    try {
      setLight({ brightness: 1.3, from: 'above' });
      for (const material of [marker, glass, cap]) {
        expect(material.uniforms.uLight.value[0]).toBeCloseTo(0.3, 9);
        expect(material.uniforms.uLight.value[1]).toBe(1);
      }
    } finally {
      setLight(DEFAULT_LIGHT);
    }
    expect(marker.uniforms.uLight.value).toEqual([0, 0]);
  });
});

describe('the image in the 3D scene', () => {
  /** A graphics card that takes textures up to a size, and draws nothing. */
  const cardFor = (largest: number): Gpu => {
    const gl = new Proxy({ getParameter: () => largest, getError: () => 0, NO_ERROR: 0, OUT_OF_MEMORY: 1 } as Record<string | symbol, unknown>, { get: (known, key) => (key in known ? known[key] : () => undefined) });
    const renderer = { initTexture() {}, properties: { get: () => ({ __webglTexture: {} }) }, state: { bindTexture() {}, unbindTexture() {} }, setRenderTarget() {}, clear() {}, render() {} };
    return { gl, renderer, software: false } as unknown as Gpu;
  };
  /** 5 mm slices, and dimensions that no reduction divides evenly. The first slice begins at -72.5 mm. */
  const series = { id: 'CT', dims: [23, 22, 29], spacing: [1, 1, 5], frames: 1, dtype: 'uint8', intensity: { min: 0, max: 255, p01: 0, p50: 9, p99: 200 },
    affine: [[1, 0, 0, -11], [0, 1, 0, -11], [0, 0, 5, -70], [0, 0, 0, 1]], to_world: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] } as unknown as Series;

  type Uniforms = Record<string, THREE.IUniform>;
  interface Inside { cap: THREE.Mesh; planeMeshes: THREE.Mesh[]; volumeMaterial: THREE.ShaderMaterial; syncPlanes(frame: SceneFrame): void; drawVolume(rendering: VolumeRendering, frame: SceneFrame, width: number, height: number, layer: object, main: object): void; drawCaps(item: SceneItem, frame: SceneFrame, width: number, height: number): void }
  const uniformsOf = (mesh: THREE.Mesh): Uniforms => (mesh.material as THREE.ShaderMaterial).uniforms;

  /** The uniforms of everything that shows the image in 3D, after it was drawn once. */
  function drawnWith(volume: VolumeTexture, gpu: Gpu): [string, Uniforms][] {
    const scene = new SceneRenderer(gpu) as unknown as Inside;
    const image = { volume, lower: 0, upper: 255 };
    const data = sphereMesh([0, 0, 0], 30);
    const item = { id: 'brain', mesh: new GpuMesh(data, prepareMesh(data)), matrix: IDENTITY, clips: [{ normal: [0, 0, -1], constant: 0 }], color: '#ff0000', opacity: 1, wireframe: false } as unknown as SceneItem;
    const plane = { matrix: IDENTITY, halfWidth: 50, halfHeight: 50, border: '#ffffff', image };
    const view = { state: { orthographic: true, position: [0, 0, 500] }, axes: { forward: [0, 0, -1] }, viewProjection: IDENTITY, three: new THREE.Camera() };
    const frame = { view, moving: false, planes: [plane], cutImage: image } as unknown as SceneFrame;
    scene.syncPlanes(frame);
    scene.drawCaps(item, frame, 100, 100);
    scene.drawVolume({ image: volume, transfer: null, lower: 0, upper: 255, density: 1, mip: false, clips: [] } as unknown as VolumeRendering, frame, 100, 100, {}, {});
    return [['slice planes', uniformsOf(scene.planeMeshes[0])], ['cut surfaces', uniformsOf(scene.cap)], ['volume rendering', scene.volumeMaterial.uniforms]];
  }
  /** Where a vertical line through the image enters and leaves it, in mm: the box test of the shaders. */
  function span(u: Uniforms): [number, number] {
    const at = (z: number) => new THREE.Vector3(0, 0, z).applyMatrix4(u.uImageFromWorld.value as THREE.Matrix4).z;
    const height = (t: number) => (t - at(0)) / (at(1) - at(0));
    return [height((u.uImageLow.value as THREE.Vector3).z), height((u.uImageHigh.value as THREE.Vector3).z)];
  }

  it('ends at the outer faces of its voxels, also when the graphics card only takes a reduced texture', () => {
    const { dims } = series;
    for (const [largest, reduction] of [[64, 1], [15, 2], [10, 3], [4, 8]]) {
      const gpu = cardFor(largest);
      const volume = new VolumeTexture(gpu, new Volume(series, 0, new Uint8Array(dims[0] * dims[1] * dims[2])));
      expect(volume.reduction).toBe(reduction);
      const grid = gridOf(series);
      const corner = (voxel: Vec3) => new THREE.Vector3(...transformPoint(grid.worldFromVoxel, voxel));
      for (const [name, u] of drawnWith(volume, gpu)) {
        const [bottom, top] = span(u);
        expect(bottom, `${name} at 1/${reduction}`).toBeCloseTo(-72.5, 4);
        expect(top, `${name} at 1/${reduction}`).toBeCloseTo(72.5, 4);
        // The same in the two other directions
        const place = u.uImageFromWorld.value as THREE.Matrix4;
        expect(corner([-0.5, -0.5, -0.5]).applyMatrix4(place).distanceTo(u.uImageLow.value as THREE.Vector3), name).toBeLessThan(1e-6);
        expect(corner([dims[0] - 0.5, dims[1] - 0.5, dims[2] - 0.5]).applyMatrix4(place).distanceTo(u.uImageHigh.value as THREE.Vector3), name).toBeLessThan(1e-6);
      }
    }
  });

  it('is tested against that box by every shader that shows it', () => {
    for (const shader of [planeFragment, capFragment, volumeFragment, veilFragment]) {
      expect(shader.match(/uniform vec3 uImageLow, uImageHigh;/g)).toHaveLength(1);
      // Both ends are used where the picture is drawn, and the box 0 to 1 of the texture nowhere.
      const main = shader.slice(shader.indexOf('void main()'));
      expect(main).toContain('uImageLow');
      expect(main).toContain('uImageHigh');
      expect(main).not.toMatch(/\(t, vec3\([01]\.0\)\)|\(1\.0 - o\)/);
    }
  });
});
