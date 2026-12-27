/** Color maps for images, one row of 256 colors each in a small shared texture. */
import * as THREE from 'three';

export const LUTS = [
  { key: 'gray', label: 'Gray', stops: ['#000000', '#ffffff'] },
  { key: 'inverted', label: 'Inverted gray', stops: ['#ffffff', '#000000'] },
  { key: 'hot', label: 'Hot iron', stops: ['#000000', '#7a0a00', '#e25a00', '#ffc130', '#ffffff'] },
  { key: 'activation', label: 'Activation', stops: ['#b3120a', '#ff6a00', '#ffe94a'] },
  { key: 'ice', label: 'Ice', stops: ['#000000', '#063a68', '#1f8fc4', '#8fe0f2', '#ffffff'] },
  { key: 'green', label: 'Green', stops: ['#000000', '#0b5d3b', '#46c98b', '#e2ffe9'] },
  { key: 'magenta', label: 'Magenta', stops: ['#000000', '#6b1264', '#d64fc4', '#ffe3fa'] },
] as const;
export type LutKey = (typeof LUTS)[number]['key'];
export const lutRow = (key: LutKey): number => (LUTS.findIndex((lut) => lut.key === key) + 0.5) / LUTS.length;

const channel = (hex: string, i: number) => Number.parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);

export function lutTexture(): THREE.DataTexture {
  const data = new Uint8Array(256 * LUTS.length * 4);
  LUTS.forEach(({ stops }, row) => {
    for (let x = 0; x < 256; x++) {
      const t = (x / 255) * (stops.length - 1);
      const s = Math.min(stops.length - 2, Math.floor(t));
      for (let c = 0; c < 3; c++) data[(row * 256 + x) * 4 + c] = Math.round(channel(stops[s], c) + (channel(stops[s + 1], c) - channel(stops[s], c)) * (t - s));
      data[(row * 256 + x) * 4 + 3] = 255;
    }
  });
  const texture = new THREE.DataTexture(data, 256, LUTS.length, THREE.RGBAFormat);
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}
/** CSS gradient for color map pickers. */
export const lutGradient = (key: LutKey): string => `linear-gradient(90deg, ${LUTS.find((lut) => lut.key === key)!.stops.join(', ')})`;
