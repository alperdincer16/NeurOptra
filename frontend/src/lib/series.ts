/** How a series is called and where it comes from. */
import type { Series } from './api/types';
import { formatCount, plural } from './format';
import { sequenceLabel } from './labels';

/** What the importer found out about images that are not of a common sequence. */
const contentLabel: Record<string, string> = { activation: 'Activation map', label_map: 'Label map', map: 'Calculated map', average: 'Calculated average', phase: 'Phase image' };

/** What a series shows, in a word or two. */
export const seriesKind = ({ sequence, metadata }: Pick<Series, 'sequence' | 'metadata'>): string =>
  (sequence === 'OTHER' ? contentLabel[String(metadata.role)] : undefined) ?? sequenceLabel[sequence];

/** Short name of a series in the workstation, never an empty one: its sequence, the words of the file, or its number. */
export function seriesName({ sequence, metadata, description }: Pick<Series, 'sequence' | 'metadata' | 'description'>): string {
  if (sequence !== 'OTHER') return sequence;
  const { role, series_number: number } = metadata;
  return description || contentLabel[String(role)] || (typeof number === 'number' ? `Series ${number}` : 'Unnamed series');
}

/** Name of a series in running text. A description such as "CT head" already says what it is. */
export function describeSeries(series: Pick<Series, 'sequence' | 'metadata' | 'description'>): string {
  const kind = seriesKind(series);
  const { description } = series;
  const saysSo = description.toLowerCase().startsWith(kind.toLowerCase()) && !/^[\p{L}\p{N}]/u.test(description.slice(kind.length));
  return saysSo ? description : [kind, description].filter(Boolean).join(', ');
}

/** "Reformat of Post Sag T1 3D". Null for what a scanner acquired, and if the original is not known. */
export function seriesOrigin(series: Series, all: Series[]): string | null {
  const original = all.find((entry) => entry.id === series.derived_from);
  const named = series.metadata.derived_from;
  const from = original ? describeSeries(original) : typeof named === 'string' ? named : null;
  if (!from) return null;
  if (series.source_format === 'derived') return `Deformed copy of ${from}`;
  const { role } = series.metadata;
  return `${role === 'reformat' ? 'Reformat of' : role === 'projection' ? 'Projection of' : 'Calculated from'} ${from}`;
}

/**
 * Whether the series lies elsewhere in the case than it was scanned: after its own registration, or because
 * another series became the reference. Its volume keeps the coordinates of the scan, so the server sends it
 * as a ZIP together with its position in the case (services/exports.py).
 */
export const isMoved = ({ to_world }: Pick<Series, 'to_world'>): boolean =>
  to_world.some((row, i) => row.some((value, j) => Math.abs(value - Number(i === j)) > 1e-6));

/** How many volumes a series holds and what distinguishes them. Null for a single one. */
export function describeFrames({ frames, sequence, metadata }: Pick<Series, 'frames' | 'sequence' | 'metadata'>): string | null {
  if (frames < 2) return null;
  // Their files give a time as well, but it is not what tells the volumes apart.
  if (Array.isArray(metadata.b_values) || sequence === 'DWI' || sequence === 'DTI') return `${formatCount(frames)} diffusion volumes`;
  return typeof metadata.frame_spacing_s === 'number' ? `${formatCount(frames)} time points` : plural(frames, 'volume');
}

/** "0 to 2,143 × 10⁻⁶ mm²/s", with decimals only where the values are small. */
export function describeRange({ intensity: { min, max }, unit }: Pick<Series, 'intensity' | 'unit'>): string {
  const digits = max - min < 10 ? 2 : max - min < 100 ? 1 : 0;
  const show = (value: number) => value.toLocaleString('en-GB', { maximumFractionDigits: digits });
  return `${show(min)} to ${show(max)}${unit && (unit.startsWith('10') ? ` × ${unit}` : ` ${unit}`)}`;
}
