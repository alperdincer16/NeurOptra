/** Window presets: fixed Hounsfield ranges for CT, shares of the intensity range for everything else. */
import type { Series } from '@/lib/api/types';
import type { ImageWindow } from './view';

export interface WindowPreset { key: string; label: string; description?: string; window: ImageWindow }
const CT: [string, string, string, number, number][] = [
  ['brain', 'Brain', 'Gray and white matter', 40, 80], ['stroke', 'Stroke', 'Narrow, for early ischemia', 35, 40], ['subdural', 'Subdural', 'Blood next to bone', 75, 215],
  ['soft', 'Soft tissue', 'Scalp, muscle, orbits, spine', 50, 400], ['vessels', 'Vessels', 'CT angiography', 250, 700], ['bone', 'Bone', 'Skull and vertebrae', 600, 2800], ['skull-base', 'Skull base', 'Petrous bone', 700, 4000],
];
const between = (low: number, high: number): ImageWindow => ({ center: (low + high) / 2, width: Math.max(high - low, 1e-6) });

export function windowPresets(series: Series): WindowPreset[] {
  const { min, max, p50, p99 } = series.intensity;
  const own: WindowPreset = { key: 'default', label: 'As stored', description: 'From the image file, or chosen automatically', window: series.window };
  if (series.unit === 'HU') return [own, ...CT.map(([key, label, description, center, width]) => ({ key, label, description, window: { center, width } }))];
  return [own, { key: 'full', label: 'Full range', window: between(min, max) }, { key: 'soft', label: 'Low contrast', window: between(min, max * 0.75 + p99 * 0.25) }, { key: 'hard', label: 'High contrast', window: between(p50 * 0.8, p99) }];
}
