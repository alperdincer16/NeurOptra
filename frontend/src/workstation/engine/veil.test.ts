import * as THREE from 'three';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Series } from '@/lib/api/types';
import { IDENTITY, type Vec3 } from '@/lib/vec';
import { frameSphere, STANDARD_VIEWS, ViewProjection } from './camera';
import type { Gpu } from './gpu';
import { prepareMesh } from './mesh-prep';
import { GpuMesh, SceneRenderer, type SceneFrame, type SceneItem, type VolumeRendering } from './scene-renderer';
import { veilFragment, volumeFragment } from './shading';
import { sphereMesh } from './shapes';
import { Volume, VolumeTexture } from './volume';

type Target = THREE.WebGLRenderTarget | null;
/** The private parts these tests look at */
interface Inside { main: Target; layer: Target; shells: Target; cloud: Target; veiled: Target; composite: THREE.ShaderMaterial; under: THREE.ShaderMaterial; over: THREE.ShaderMaterial; volumeMaterial: THREE.ShaderMaterial; veil: THREE.ShaderMaterial }
interface Pass { into: Target; material: THREE.ShaderMaterial | null; reads: Record<string, unknown> }

/** A graphics card that draws nothing and notes what it was asked to draw. */
function cardFor(software: boolean): { gpu: Gpu; passes: Pass[]; alive: Set<THREE.EventDispatcher> } {
  const passes: Pass[] = [];
  const known = new Set<Target>();
  const alive = new Set<THREE.EventDispatcher>();
  let into: Target = null;
  const renderer = {
    initTexture() {}, properties: { get: () => ({ __webglTexture: {} }) }, state: { bindTexture() {}, unbindTexture() {} },
    setClearColor() {}, clear() {}, setViewport() {}, setScissor() {},
    setRenderTarget(target: Target) {
      into = target;
      if (!target || known.has(target)) return;
      known.add(target);
      for (const part of [target, target.depthTexture]) {
        if (!part) continue;
        alive.add(part);
        (part as THREE.EventDispatcher<{ dispose: object }>).addEventListener('dispose', () => alive.delete(part));
      }
    },
    render(object: THREE.Object3D) {
      // The surfaces are one group; everything else is a mesh with a material of its own.
      const material = ((object as THREE.Mesh).material as THREE.ShaderMaterial | undefined) ?? null;
      passes.push({ into, material, reads: Object.fromEntries(Object.entries(material?.uniforms ?? {}).map(([name, uniform]) => [name, uniform.value])) });
    },
  };
  const gl = new Proxy({ getParameter: () => 256, getError: () => 0, NO_ERROR: 0, OUT_OF_MEMORY: 1 } as Record<string | symbol, unknown>, { get: (own, key) => (key in own ? own[key] : () => undefined) });
  return { gpu: { gl, renderer, software } as unknown as Gpu, passes, alive };
}

/** 23 x 22 x 145 mm, in slices of 5 mm */
const series = { id: 'CT', dims: [23, 22, 29], spacing: [1, 1, 5], frames: 1, dtype: 'uint8', intensity: { min: 0, max: 255, p01: 0, p50: 9, p99: 200 },
  affine: [[1, 0, 0, -11], [0, 1, 0, -11], [0, 0, 5, -70], [0, 0, 0, 1]], to_world: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] } as unknown as Series;
const scene = { center: [0, 0, 0] as Vec3, radius: 80 };

const ball = (id: string, radius: number, opacity: number): SceneItem => {
  const data = sphereMesh([0, 0, 0], radius);
  return { id, mesh: new GpuMesh(data, prepareMesh(data)), matrix: IDENTITY, color: '#ff8080', opacity, material: 'tissue', wireframe: false, clips: [] };
};
const lookingAlong = (from: Vec3, up: Vec3, width = 100, height = 80) => new ViewProjection(frameSphere(scene, from, up), width, height, scene);

describe('translucent structures in a volume rendering', () => {
  let card: ReturnType<typeof cardFor>;
  let renderer: SceneRenderer;
  let inside: Inside;
  let volume: VolumeRendering;
  const items = [ball('tumor', 10, 1), ball('skull', 40, 0.3), ball('brain', 30, 0.5)];
  const draw = (more: Partial<SceneFrame> = {}, width = 100, height = 80) => {
    card.passes.length = 0;
    const view = lookingAlong(STANDARD_VIEWS.anterior.from, STANDARD_VIEWS.anterior.up, width, height);
    renderer.draw({ view, background: '#000000', items, solids: [], glass: [], planes: [], volume, cutImage: null, moving: false, ...more }, width, height);
    return card.passes;
  };
  beforeEach(() => {
    card = cardFor(true);
    renderer = new SceneRenderer(card.gpu);
    inside = renderer as unknown as Inside;
    const image = new VolumeTexture(card.gpu, new Volume(series, 0, new Uint8Array(23 * 22 * 29)));
    volume = { image, transfer: new THREE.DataTexture(), lower: 0, upper: 255, mip: false, density: 1, clips: [] };
  });

  it('are drawn once each, behind what the volume in front of them lets through', () => {
    const passes = draw();
    const { main, layer, shells, cloud, veiled, composite, under, over, volumeMaterial, veil } = inside;
    // The volume goes over the opaque surfaces; then each structure, from the inner to the outer, joins the others through the veil.
    const structure = [[layer, expect.anything()], [veiled, veil], [shells, under], [shells, over]];
    expect(passes.map(({ into, material }) => [into, material])).toEqual([[main, null], [cloud, volumeMaterial], [main, composite], ...structure, ...structure, [main, composite], [null, composite]]);
    expect(passes[2].reads.uLayer).toBe(cloud!.texture);
    expect(passes[3].reads.uOpacity).toBe(0.5);
    expect(passes[7].reads.uOpacity).toBe(0.3);
    expect(passes[11].reads.uLayer).toBe(shells!.texture);

    expect(cloud!.textures).toHaveLength(3);
    for (const [seen, ...joined] of [passes.slice(4, 7), passes.slice(8, 11)]) {
      expect(seen.reads).toMatchObject({ uLayer: layer!.texture, uDepth: layer!.depthTexture, uCloud: cloud!.textures[0], uMarks: [cloud!.textures[1], cloud!.textures[2]] });
      for (const pass of joined) expect(pass.reads).toEqual({ uLayer: veiled!.texture, uDepth: layer!.depthTexture });
    }
  });

  it('are collected as they are when there is no volume', () => {
    const passes = draw({ volume: null });
    const { layer, cloud, veiled, under, over, veil, volumeMaterial } = inside;
    expect([cloud, veiled]).toEqual([null, null]);
    expect(passes.some(({ material }) => material === veil || material === volumeMaterial)).toBe(false);
    const joined = passes.filter(({ material }) => material === under || material === over);
    expect(joined).toHaveLength(4);
    for (const pass of joined) expect(pass.reads.uLayer).toBe(layer!.texture);
  });

  it('meet the same samples as the volume: both shaders are told the same', () => {
    const declared = (shader: string) => [...shader.matchAll(/^uniform \w+ ([^;]+);/gm)].flatMap(([, names]) => names.split(',').map((name) => name.trim().replace(/\[.*/, '')));
    const { volumeMaterial, veil } = inside;
    const [ofVolume, ofVeil] = [declared(volumeFragment), declared(veilFragment)];
    for (const name of ofVolume) expect(volumeMaterial.uniforms, name).toHaveProperty(name);
    for (const name of ofVeil) expect(veil.uniforms, name).toHaveProperty(name);
    const shared = ofVolume.filter((name) => ofVeil.includes(name));
    expect(shared).toEqual(expect.arrayContaining(['uImage', 'uImageFromWorld', 'uTransfer', 'uWorldFromClip', 'uRange', 'uStepMm', 'uDensity', 'uJitter', 'uMode', 'uEvery', 'uClip', 'uClipCount']));
    for (const name of shared) expect(veil.uniforms[name], name).toBe(volumeMaterial.uniforms[name]);

    draw({ volume: { ...volume, mip: true, density: 0.3, clips: [{ normal: [0, 0, 1], constant: 7 }] } });
    expect([veil.uniforms.uMode.value, veil.uniforms.uDensity.value, veil.uniforms.uClipCount.value, veil.uniforms.uClip.value[0].toArray()]).toEqual([1, 0.3, 1, [0, 0, 1, 7]]);
  });

  it('find marks all along the way through the volume, whatever the direction', () => {
    const up: Vec3 = [0, 0, 1];
    for (const software of [true, false]) {
      const other = cardFor(software);
      const drawn = new SceneRenderer(other.gpu);
      const uniforms = (drawn as unknown as Inside).volumeMaterial.uniforms;
      for (const moving of [false, true]) for (const [from, back, millimeters] of [[[1, 0, 0], up, 23], [[0, -1, 0], up, 22], [[0, 0, 1], [0, 1, 0], 145], [[1, 1, 0], up, 22 * Math.SQRT2], [[0, 3, 4], up, 22 / 0.6]] as [Vec3, Vec3, number][]) {
        drawn.draw({ view: lookingAlong(from, back), background: '#000000', items: [], solids: [], glass: [], planes: [], volume, cutImage: null, moving }, 100, 80);
        const nine = 9 * uniforms.uStepMm.value;
        expect(Number.isInteger(uniforms.uEvery.value)).toBe(true);
        // Eight marks and the stretch after the last one: enough for the whole way, and not a sample more than needed
        expect(uniforms.uEvery.value * nine).toBeGreaterThanOrEqual(millimeters - 1e-6);
        expect((uniforms.uEvery.value - 1) * nine).toBeLessThan(millimeters);
      }
    }
  });

  it('need nothing a graphics card may lack, and leave nothing behind on it', () => {
    draw();
    const first = [...card.alive];
    // Every WebGL 2 card takes four pictures at a time, and 8 bits per value.
    expect(inside.cloud!.textures.length).toBeLessThanOrEqual(4);
    for (const texture of [...inside.cloud!.textures, inside.veiled!.texture]) expect([texture.type, texture.format]).toEqual([THREE.UnsignedByteType, THREE.RGBAFormat]);

    // On and off again: the same targets
    draw({ volume: null });
    draw();
    expect([...card.alive]).toEqual(first);
    // Another size, as for a picture or a video: new ones in place of the old ones
    draw({}, 300, 200);
    expect(card.alive.size).toBe(first.length);
    expect(first.some((part) => card.alive.has(part))).toBe(false);
    for (const target of [inside.main, inside.layer, inside.shells, inside.cloud, inside.veiled]) expect([target!.width, target!.height]).toEqual([300, 200]);
    renderer.dispose();
    expect(card.alive.size).toBe(0);
  });
});
