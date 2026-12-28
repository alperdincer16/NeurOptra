import type * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type { Gpu } from './gpu';
import { SceneRenderer, solidMaterial } from './scene-renderer';
import { BRIGHTNESS, capFragment, DEFAULT_LIGHT, LIGHT, lightOf, lightUniform, setLight, surfaceFragment, volumeFragment } from './shading';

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
