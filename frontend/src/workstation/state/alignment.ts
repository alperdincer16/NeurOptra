/**
 * Whether a structure stands where it belongs. Every surface is drawn at the place its images have in the case. When
 * these images are not aligned with the reference series, that place says nothing about the other structures: a tumor
 * from an MR and a skull from a CT may stand side by side and still be centimeters off.
 */
import type { Mesh, Segmentation, Series, Tractogram, Warning } from '@/lib/api/types';

/** The server's words about a series that is not known to be aligned with the reference series, if there are any. */
export const alignmentWarning = (series: Pick<Series, 'warnings'>): Warning | null => series.warnings.find(({ code }) => code === 'unregistered') ?? null;

/** A structure from the images or from a file, as far as its place is concerned */
type Source = Pick<Mesh, 'id' | 'name' | 'segmentation_id' | 'outdated'> & Partial<Pick<Mesh, 'left_behind' | 'original_version' | 'current_version'>>;
/**
 * What a surface keeps of its series itself: of the one it was built from, whose segmentation can have been deleted, or of the one that was chosen when it was imported,
 * which `unnamed` says was none. A piece that a step has made keeps what it was cut from. `deleted` is how that series lay when it was deleted.
 */
const keptOf = ({ original_version: first, current_version: current }: Source): { series_id?: string; deleted?: { aligned: boolean }; unnamed?: boolean } | undefined =>
  (first?.quality?.placed_with ?? current?.quality?.built_from ?? first?.quality?.built_from ?? first?.quality?.cut_from) as ReturnType<typeof keptOf>;
/** Whether nobody has said to which series an imported surface belongs, where that matters */
export const isUnnamed = (source: Source): boolean => !!keptOf(source)?.unnamed;
/**
 * Whether a piece that a step has made says itself where it was cut. The structure behind it can have been built again at another place since, and the
 * piece did not go there. Where that structure had been built in several places before, it says only once its series has left all of them.
 */
export const placesItself = ({ original_version: first, left_behind }: Partial<Source>): boolean => {
  const cut = first?.quality?.cut_from as { to_world?: unknown; places?: unknown; unnamed?: boolean } | undefined;
  return !!(cut?.to_world || (cut?.places && left_behind) || cut?.unnamed);
};
/** The series that a surface belongs to, which can have been deleted since */
export const seriesBehind = (source: Source, segmentations: Pick<Segmentation, 'id' | 'series_id'>[]): string | undefined =>
  segmentations.find(({ id }) => id === source.segmentation_id)?.series_id ?? keptOf(source)?.series_id;

/** The titles of a note on something that surely lies elsewhere, and on something of which nothing confirms that it is in the right place */
export const ELSEWHERE = 'Not in the right place';
export const UNCONFIRMED = 'May not be in the right place';
/** Said of a surface or a tract that no segmentation stands behind, once its series was moved */
export const LEFT_BEHIND = 'Its series was moved after it was made or imported, so it lies where the series lay before.';

/** Said with it of a surface that a plan goes on showing after the structure was built again */
export const ANOTHER = ' The case has another surface by now, which was made where the series lies.';

/** Said of a tract whose series is not aligned, or was not when it was deleted */
const TRACT_UNALIGNED = 'It was imported for images that are not aligned with the reference series, so nothing confirms where it lies.';
/** Said of a surface or a tract that somebody imported without choosing its series */
const UNNAMED = 'No series was named for it when it was imported, so nothing confirms where it lies. Import it again and choose its series.';
/** Why nothing confirms the place of a tract that is not aligned */
export const whyUnaligned = ({ series_id }: Partial<Pick<Tractogram, 'series_id'>>): string => (series_id === null ? UNNAMED : TRACT_UNALIGNED);

/** A mark on a structure in the list */
export interface PlaceNote { label: string; title: string; description: string }
/** Says that nothing confirms the place of a structure from the images or from a file, because its series is not aligned or was not when it was deleted. */
export function unalignedNote(source: Source, segmentations: Pick<Segmentation, 'id' | 'series_id'>[], series: Pick<Series, 'id' | 'warnings'>[]): PlaceNote | null {
  const drawnOn = seriesBehind(source, segmentations);
  const images = drawnOn && series.find(({ id }) => id === drawnOn);
  const apart = images ? alignmentWarning(images) : null;
  const { placed_with: placed, cut_from: cut } = source.original_version?.quality ?? {};
  const belongs = `The structure ${placed || cut ? 'belongs to' : 'was drawn on'} a series that`;
  if (apart) {
    // Nothing contradicts the place of some images, and nothing confirms it either.
    const open = apart.severity === 'info';
    return { label: 'Not aligned', title: open ? UNCONFIRMED : ELSEWHERE, description: `${belongs} ${open ? 'may not be aligned with the reference series' : 'is not aligned'}. ${apart.message}` };
  }
  if (isUnnamed(source)) return { label: 'Not aligned', title: UNCONFIRMED, description: UNNAMED };
  if (images || keptOf(source)?.deleted?.aligned !== false) return null;
  return { label: 'Not aligned', title: UNCONFIRMED, description: `${belongs} was deleted, and nothing tells how that was aligned with the reference series. So nothing confirms where it lies.` };
}
/** What there is to say about the place of a fiber tract, which the server has compared with that of its series. */
export function tractNote({ unaligned, outdated, series_id }: Pick<Tractogram, 'unaligned' | 'outdated'> & Partial<Pick<Tractogram, 'series_id'>>): PlaceNote | null {
  const said = [outdated && `${LEFT_BEHIND} Import it again.`, unaligned && whyUnaligned({ series_id })].filter(Boolean).join(' ');
  return said ? { label: unaligned ? 'Not aligned' : 'Out of date', title: outdated ? ELSEWHERE : UNCONFIRMED, description: said } : null;
}
/** A structure that is shown. Of a piece, what it says itself counts first. */
type Shown = Pick<Mesh, 'id'> & Partial<Source>;
/**
 * What there is to say about the place of a structure: that the series it was drawn on is not aligned, or that the
 * surface was made before its series was moved or its mask was changed. `source` is the structure from the images that
 * it goes back to, with the place of the surface that is shown (`sourceOf` in places.ts). Null when there is nothing to
 * say, and for what has no images behind it.
 */
export const placeNote = (mesh: Shown, source: Source | undefined, segmentations: Pick<Segmentation, 'id' | 'series_id'>[], series: Pick<Series, 'id' | 'warnings'>[]): PlaceNote | null =>
  noteOn(mesh, source, (one) => unalignedNote(one, segmentations, series));
/** Only that the surface was made before its series was moved or its mask was changed, whether or not the series is aligned */
export const outdatedNote = (mesh: Shown, source: Source | undefined): PlaceNote | null => noteOn(mesh, source, () => null);
function noteOn(mesh: Shown, source: Source | undefined, apart: (source: Source) => PlaceNote | null): PlaceNote | null {
  if (!source) return null;
  if (source.id !== mesh.id && placesItself(mesh)) {
    const said = noteOn(mesh, mesh as Source, apart);
    // Of the structure behind it, a piece has the mask that was changed since, but not the place.
    if (said || source.left_behind) return said;
  }
  const first = apart(source);
  if (first || !source.outdated) return first;
  const own = source.id === mesh.id;
  if (!source.segmentation_id || source.left_behind) {
    const replaced = source.left_behind && mesh.left_behind === false;
    const more = !own ? ` This comes from “${source.name}”.` : replaced ? ANOTHER : source.segmentation_id ? ' Create the surface again in Segment.' : '';
    return { label: 'Out of date', title: ELSEWHERE, description: `${LEFT_BEHIND}${more}` };
  }
  const made = own ? 'this surface was made. Create the surface again in Segment.' : `the surface of “${source.name}” was made, from which this comes.`;
  return { label: 'Out of date', title: 'Out of date', description: `The mask was changed, or its series was moved, after ${made}` };
}
