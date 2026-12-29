/** Series with several volumes, such as diffusion weightings or points in time: which one is shown first, what it is called, how bright it is. */
import type { Series } from '@/lib/api/types';
import { formatCount } from '@/lib/format';

type Several = Pick<Series, 'frames' | 'sequence' | 'metadata'>;

/** Diffusion weighting of every volume in s/mm², null for a volume of which the file does not say it. Null if the series is no diffusion series. */
function weightings({ frames, metadata }: Several): (number | null)[] | null {
  const weights = metadata.b_values;
  return Array.isArray(weights) && weights.length === frames ? weights.map((b: unknown) => (typeof b === 'number' && Number.isFinite(b) ? b : null)) : null;
}

/**
 * The volume that a series opens with. For diffusion-weighted images it is the one with the strongest weighting, which
 * shows restricted diffusion; the unweighted first one is little more than a T2 image. Others open with their first.
 */
export function firstFrame(series: Several): number {
  const weights = series.sequence === 'DWI' ? weightings(series)?.map((b) => b ?? -1) : null;
  return weights ? weights.indexOf(Math.max(...weights)) : 0;
}

/** What tells a volume from the others of its series: "b = 1,000 s/mm²" or "4.0 s". Null if the file says neither. */
export function frameLabel(series: Several, frame: number): string | null {
  const weights = weightings(series);
  if (weights) return weights[frame] === null ? 'b not stated' : `b = ${formatCount(Math.round(weights[frame]))} s/mm²`;
  if (series.sequence === 'DWI' || series.sequence === 'DTI') return null; // the volumes are weightings, not points in time
  const spacing = series.metadata.frame_spacing_s;
  return typeof spacing === 'number' && spacing > 0 ? `${(frame * spacing).toFixed(spacing < 1 ? 2 : 1)} s` : null;
}
/** "2 of 3, b = 1,000 s/mm²" */
export const describeFrame = (series: Several, frame: number): string => [`${frame + 1} of ${series.frames}`, frameLabel(series, frame)].filter(Boolean).join(', ');

const SAMPLE = 200_000;
/** A sample of the values of a volume in their order, and the value below which a share of them lies */
function ordered(values: ArrayLike<number>): Float64Array {
  const step = Math.max(1, Math.floor(values.length / SAMPLE));
  const found: number[] = [];
  for (let i = 0; i < values.length; i += step) if (Number.isFinite(values[i])) found.push(values[i]);
  return Float64Array.from(found).sort();
}
const share = (sorted: Float64Array, part: number) => sorted[Math.min(sorted.length - 1, Math.floor(part * sorted.length))];

const windows = new WeakMap<object, { center: number; width: number } | null>();
/** Window from the darkest to the brightest hundredth of a single volume, for a person who asks for it. Null for an empty volume. */
export function windowOfValues(values: ArrayLike<number>): { center: number; width: number } | null {
  const known = windows.get(values);
  if (known !== undefined) return known;
  const sorted = ordered(values);
  const [low, high] = [share(sorted, 0.01), share(sorted, 0.99)];
  const found = high > low ? { center: (low + high) / 2, width: high - low } : null;
  windows.set(values, found);
  return found;
}

/**
 * Window for a volume whose diffusion weighting differs from that of the first one. The window of a series fits its first
 * volume, where tissue is several times as bright; with it, the weighted ones are almost black. Here ordinary tissue lies
 * a third of the way up, however large a lesion is, so that restricted diffusion stands out. Null for every other volume:
 * those of a series in time have to stay comparable.
 */
export function windowOfFrame(series: Several, frame: number, values: ArrayLike<number>): { center: number; width: number } | null {
  if (series.frames < 2) return null;
  const weights = weightings(series);
  if (!weights || weights[frame] === weights[0]) return null;
  const sorted = ordered(values);
  const [dark, bright] = [share(sorted, 0.01), share(sorted, 0.99)];
  const tissue = sorted.subarray(sorted.findIndex((value) => value > dark + 0.05 * (bright - dark)));
  const width = 3 * (share(tissue, 0.5) - dark);
  return width > 0 ? { center: dark + width / 2, width } : null;
}
