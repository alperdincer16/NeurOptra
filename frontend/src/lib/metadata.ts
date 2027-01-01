/** Acquisition details of a series in words. Keys without an entry here stay readable. */
import { formatCount, plural } from './format';
import { humanize } from './labels';

const units: Record<string, string> = { mm: 'mm', ms: 'ms', s: 's', kv: 'kV', t: 'T', deg: '°' };

const names: Record<string, string> = {
  b_values: 'b-values (s/mm²)',
  b_vectors_ras: 'Diffusion directions',
  derived_by: 'Made with',
  derived_from: 'Calculated from',
  examination: 'Examination day',
  frame_spacing_s: 'Time between volumes',
  kernel: 'Reconstruction kernel',
  model: 'Scanner model',
  orientation_source: 'Orientation',
  role: 'Content',
};

const words: Record<string, Record<string, string>> = {
  orientation_source: { none: 'Not stated in the file', header: 'From the file header', sform: 'From the file header (sform)', qform: 'From the file header (qform)' },
  role: {
    activation: 'Activation map',
    label_map: 'Label map',
    reformat: 'Reformat of another series',
    projection: 'Projection through thick slabs',
    map: 'Calculated map',
    average: 'Mean of several images',
    phase: 'Phase image',
  },
};

/** "0 (6), 1,000 (64)" instead of seventy numbers. Null is a volume of which the file does not say it. */
function tally(values: unknown[]): string {
  const counts = new Map<string, number>();
  for (const value of values) {
    const text = value === null ? 'not stated' : String(value);
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  return [...counts].map(([value, count]) => (count > 1 ? `${value} (${count})` : value)).join(', ');
}

function describe(key: string, value: unknown): string {
  if (key === 'series_number') return String(value); // a name, not an amount
  if (key === 'b_values' && Array.isArray(value)) return tally(value);
  if (key === 'b_vectors_ras' && Array.isArray(value)) return plural(value.length, 'direction');
  if (Array.isArray(value)) return value.map(String).join(', ');
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'object' && value !== null) return Object.values(value).filter((part) => typeof part !== 'object').join(' ');
  return typeof value === 'number' ? (Number.isInteger(value) ? formatCount(value) : String(value)) : (words[key]?.[String(value)] ?? String(value));
}

export interface Detail { key: string; label: string; text: string }

export function describeMetadata(metadata: Record<string, unknown>): Detail[] {
  return Object.entries(metadata)
    .filter(([, value]) => value !== null && value !== '' && !(Array.isArray(value) && !value.length))
    .map(([key, value]) => {
      const [, stem, unit] = /^(.+)_(mm|ms|s|kv|t|deg)$/.exec(key) ?? [null, key, ''];
      const text = describe(key, value);
      return { key, label: names[key] ?? humanize(stem), text: unit ? `${text}${unit === 'deg' ? '' : ' '}${units[unit]}` : text };
    });
}
