/**
 * What a picture shows has to be there before it is made. A picture without one of its structures
 * looks as complete as any other, so none is made until all of them have arrived.
 */
import type { PlanStage, Segmentation, Series, StageObject, Tractogram } from '@/lib/api/types';
import { seriesName } from '@/lib/series';
import { session } from '../session';
import { PATIENCE_MS, preloadSurfaces } from '../timeline/player';
import { findMesh, findSeries, useCase } from './case';
import { isDrawnWith } from './plan';
import { tractLines, tractView } from './tracts';
import { frameOf, view } from './view';

export interface Parts {
  surfaces: StageObject[];
  tracts?: Tractogram[];
  images?: Series[];
  masks?: Segmentation[];
}

/** The fiber tracts of the 3D view. Like the other structures, they are not seen while one is shown alone. */
export const tractsInView = (alone = !!view().isolated): Tractogram[] => (alone ? [] : useCase.getState().tractograms.filter((tract) => tractView(tract.id).visible));
/** The image of the case in the 3D view: as slices, as a volume, or on the faces of a cut. */
export function imagesInScene(stages: PlanStage[]): Series[] {
  const { planesIn3d, volume, imageOnCuts, seriesId } = view();
  const cut = imageOnCuts && stages.some((stage) => stage.clips.some((clip) => clip.enabled));
  const series = findSeries(seriesId);
  return series && (volume.enabled || cut || Object.values(planesIn3d).some(Boolean)) ? [series] : [];
}
/** The masks that are shown on slices and have not arrived in their present version. */
export function masksOnTheirWay(): Segmentation[] {
  const { masks, hiddenMasks } = view();
  const store = session().masks;
  if (!masks.visible) return [];
  return useCase.getState().segmentations.filter((mask) => mask.voxel_count > 0 && !hiddenMasks[mask.id] && isDrawnWith(mask.id) && (store.arriving(mask.id) || (!store.isLoaded(mask) && store.error(mask.id) !== null)));
}

/** 'Skull', 'Skull and Tumor', 'Skull, Tumor, Ventricles and 2 more' */
export function listed(names: string[]): string {
  const [first, last] = names.length > 4 ? [names.slice(0, 3), `${names.length - 3} more`] : [names.slice(0, -1), names.at(-1)];
  return first.length ? `${first.join(', ')} and ${last}` : `${last}`;
}

interface Missing { name: string; /** Null: still on its way */ reason: string | null }
export async function complete({ surfaces, tracts = [], images = [], masks = [] }: Parts, signal?: AbortSignal): Promise<void> {
  const [left, late] = await Promise.all([
    preloadSurfaces(surfaces, signal),
    arrived([
      ...tracts.map((tract) => ({ name: tract.name, arrives: tractLines(tract) })),
      ...images.map((series) => ({ name: `the image “${seriesName(series)}”`, arrives: session().images.load(series, frameOf(series)) })),
      ...masks.flatMap((mask) => {
        const series = findSeries(mask.series_id);
        return series ? [{ name: `the mask “${mask.name}”`, arrives: session().masks.load(mask, series) }] : [];
      }),
    ], signal),
  ]);
  signal?.throwIfAborted();
  const missing: Missing[] = [...left.map(({ object, reason }) => ({ name: findMesh(object.mesh_id)?.name ?? 'A structure', reason })), ...late];
  if (!missing.length) return;
  const names = [...new Set(missing.map(({ name }) => name))];
  const [one, many] = late.length ? ['It is', 'They are'] : ['Its surface is', 'Their surfaces are'];
  const reason = missing.find((part) => part.reason)?.reason ?? `${names.length > 1 ? many : one} still loading. Try again in a moment.`;
  const words = `${listed(names)} would be missing.`;
  throw new Error(`${words[0].toUpperCase()}${words.slice(1)} ${reason}`);
}

/** What does not arrive, or not in time: as long as something moves, there is time. */
async function arrived(parts: { name: string; arrives: Promise<unknown> }[], signal?: AbortSignal): Promise<Missing[]> {
  if (!parts.length) return [];
  let last = performance.now();
  const moved = () => void (last = performance.now());
  const pending = new Set(parts);
  const failed: Missing[] = [];
  const all = Promise.all(parts.map(async (part) => {
    try {
      await part.arrives;
    } catch (error) {
      failed.push({ name: part.name, reason: error instanceof Error ? error.message : 'It could not be loaded.' });
    }
    pending.delete(part);
    moved();
  }));
  // Images are large: their progress counts, too.
  const stop = session().images.subscribe(moved);
  while (pending.size && !signal?.aborted && performance.now() - last < PATIENCE_MS) await Promise.race([all, new Promise((resolve) => setTimeout(resolve, 100))]);
  stop();
  return [...failed, ...[...pending].map(({ name }) => ({ name, reason: null }))];
}
