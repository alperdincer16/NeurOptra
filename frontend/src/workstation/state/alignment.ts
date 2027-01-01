/**
 * Whether a structure stands where it belongs. Every surface is drawn at the place its images have in the case. When
 * these images are not aligned with the reference series, that place says nothing about the other structures: a tumor
 * from an MR and a skull from a CT may stand side by side and still be centimeters off.
 */
import type { Mesh, Segmentation, Series, Warning } from '@/lib/api/types';

/** The server's words about a series that is not known to be aligned with the reference series, if there are any. */
export const alignmentWarning = (series: Pick<Series, 'warnings'>): Warning | null => series.warnings.find(({ code }) => code === 'unregistered') ?? null;

/** A structure from the images or from a file, as far as its place is concerned */
type Source = Pick<Mesh, 'id' | 'name' | 'segmentation_id' | 'outdated'> & Partial<Pick<Mesh, 'original_version' | 'current_version'>>;
/** The series that a surface names itself: the one it was built from, whose segmentation can have been deleted, or the one that was chosen when it was imported. */
const seriesNamed = ({ original_version: first, current_version: current }: Source): string | undefined =>
  ((first?.quality?.placed_with ?? current?.quality?.built_from) as { series_id?: string } | undefined)?.series_id;

/** Said of a surface or a tract that no segmentation stands behind, once its series was moved */
export const LEFT_BEHIND = 'Its series was moved after it was made or imported, so it lies where the series lay before.';

/** A mark on a structure in the list */
export interface PlaceNote { label: string; title: string; description: string }
/**
 * What there is to say about the place of a structure: that the series it was drawn on is not aligned, or that the
 * surface was made before its series was moved or its mask was changed. `source` is the structure from the images that
 * it goes back to. Null when there is nothing to say, and for what has no images behind it.
 */
export function placeNote(mesh: Pick<Mesh, 'id'>, source: Source | undefined, segmentations: Pick<Segmentation, 'id' | 'series_id'>[], series: Pick<Series, 'id' | 'warnings'>[]): PlaceNote | null {
  if (!source) return null;
  const masked = segmentations.find(({ id }) => id === source.segmentation_id);
  const drawnOn = masked?.series_id ?? seriesNamed(source);
  const images = drawnOn && series.find(({ id }) => id === drawnOn);
  const apart = images ? alignmentWarning(images) : null;
  if (apart) return { label: 'Not aligned', title: apart.severity === 'info' ? 'May not be in the right place' : 'Not in the right place', description: `The structure ${source.original_version?.quality?.placed_with ? 'belongs to' : 'was drawn on'} a series that is not aligned. ${apart.message}` };
  if (!source.outdated) return null;
  if (!source.segmentation_id) return { label: 'Out of date', title: 'Not in the right place', description: `${LEFT_BEHIND}${source.id === mesh.id ? '' : ` This comes from “${source.name}”.`}` };
  const made = source.id === mesh.id ? 'this surface was made. Create the surface again in Segment.' : `the surface of “${source.name}” was made, from which this comes.`;
  return { label: 'Out of date', title: 'Out of date', description: `The mask was changed, or its series was moved, after ${made}` };
}
