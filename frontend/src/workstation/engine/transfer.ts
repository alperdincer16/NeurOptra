/** Transfer functions for volume rendering, in voxel units (HU for CT, relative for MR). */
import * as THREE from 'three';
import type { Series } from '@/lib/api/types';

export type TransferKey = 'auto' | 'ct-bone' | 'ct-vessels' | 'ct-soft' | 'mr-tissue' | 'mr-vessels' | 'mip';
type Stop = [value: number, color: string, alpha: number];
interface Preset { label: string; description: string; mip?: boolean; stops: (series: Series) => Stop[] }

export const TRANSFERS: Record<Exclude<TransferKey, 'auto'>, Preset> = {
  'ct-bone': {
    label: 'CT bone', description: 'Skull and vertebrae from CT',
    stops: () => [[150, '#a5654a', 0], [260, '#c08a62', 0.04], [450, '#e8d7b4', 0.35], [900, '#fbf4e2', 0.75], [2000, '#ffffff', 0.95]],
  },
  'ct-vessels': {
    label: 'CT angiography', description: 'Contrast-filled vessels with faint bone',
    stops: () => [[130, '#8c1d1d', 0], [190, '#c93030', 0.12], [320, '#ef5b45', 0.55], [520, '#f4c7a0', 0.4], [900, '#fbf4e2', 0.35], [2000, '#ffffff', 0.5]],
  },
  'ct-soft': {
    label: 'CT soft tissue', description: 'Skin surface and muscle from CT',
    stops: () => [[-250, '#b07a5c', 0], [-120, '#c99474', 0.05], [20, '#dba98a', 0.22], [80, '#d9826a', 0.35], [300, '#f4e8cf', 0.7], [1500, '#ffffff', 0.9]],
  },
  'mr-tissue': {
    label: 'MR tissue', description: 'Head surface and brain, relative to this image’s intensities',
    stops: ({ intensity: { p50, p99 } }) => {
      const at = (t: number) => p50 + (p99 - p50) * t;
      return [[at(0.08), '#6b5548', 0], [at(0.25), '#b08a74', 0.05], [at(0.55), '#dfc4b2', 0.16], [at(0.85), '#f6ebe0', 0.4], [at(1.4), '#ffffff', 0.7]];
    },
  },
  'mr-vessels': {
    label: 'MR vessels', description: 'Brightest signal only: MRA, MRV and contrast-enhanced T1',
    stops: ({ intensity: { p50, p99, max } }) => [[p50 + (p99 - p50) * 0.8, '#a12626', 0], [p99, '#dd4a3c', 0.25], [p99 + (max - p99) * 0.3, '#ffb08a', 0.7], [max, '#ffffff', 0.95]],
  },
  mip: {
    label: 'Maximum intensity', description: 'Brightest value along each line of sight', mip: true,
    stops: ({ window: { center, width } }) => [[center - width / 2, '#000000', 0], [center + width / 2, '#ffffff', 1]],
  },
};

export function resolveTransfer(key: TransferKey, series: Series): Exclude<TransferKey, 'auto'> {
  if (key !== 'auto') return key;
  if (series.sequence === 'CTA') return 'ct-vessels';
  if (series.modality === 'CT') return 'ct-bone';
  return series.sequence === 'MRA' || series.sequence === 'MRV' ? 'mr-vessels' : 'mr-tissue';
}

export function transferTexture(key: Exclude<TransferKey, 'auto'>, series: Series): { texture: THREE.DataTexture; lower: number; upper: number; mip: boolean } {
  const stops = TRANSFERS[key].stops(series);
  const lower = stops[0][0];
  const upper = Math.max(stops.at(-1)![0], lower + 1e-3);
  const data = new Uint8Array(256 * 4);
  for (let x = 0; x < 256; x++) {
    const value = lower + ((upper - lower) * x) / 255;
    let s = 0;
    while (s < stops.length - 2 && value > stops[s + 1][0]) s++;
    const [v0, c0, a0] = stops[s];
    const [v1, c1, a1] = stops[s + 1];
    const t = Math.min(1, Math.max(0, (value - v0) / Math.max(1e-9, v1 - v0)));
    for (let c = 0; c < 3; c++) {
      const at = (hex: string) => Number.parseInt(hex.slice(1 + c * 2, 3 + c * 2), 16);
      data[x * 4 + c] = at(c0) + (at(c1) - at(c0)) * t;
    }
    data[x * 4 + 3] = (a0 + (a1 - a0) * t) * 255;
  }
  const texture = new THREE.DataTexture(data, 256, 1, THREE.RGBAFormat);
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return { texture, lower, upper, mip: TRANSFERS[key].mip ?? false };
}
