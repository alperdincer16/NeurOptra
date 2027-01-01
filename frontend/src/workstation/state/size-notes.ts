/** What has to be known about the size of a surface. It stands below its figures. */
import type { MeshVersion } from '@/lib/api/types';
import { formatMm } from '@/lib/format';
import { isInexact, overlapNote, type Size } from './measures';

export interface SizeNote { text: string; warn?: boolean }
/** Only what applies. `version` is what the server says about the surface. There is none while it is not stored. */
export function sizeNotes(size: Size | null, version: MeshVersion | undefined): SizeNote[] {
  const notes: SizeNote[] = [];
  if (version?.kind === 'edited') {
    const { deviation } = version;
    if (!deviation) notes.push({ text: 'Distance to the original: not measured' });
    else if (deviation.max_mm > deviation.tolerance_mm) notes.push({ warn: true, text: `Up to ${formatMm(deviation.max_mm)} from the original, more than ${deviation.tolerance_mm} mm. Compare it with the images.` });
  }
  const overlap = size && overlapNote(size);
  if (overlap) notes.push({ ...(isInexact(size) && { warn: true }), text: overlap });
  const said = version?.quality?.notes;
  for (const text of new Set(Array.isArray(said) ? said.map(String) : [])) notes.push({ text });
  return notes;
}
