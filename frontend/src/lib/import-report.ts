/** What became of uploaded files, sorted by whether somebody has to do something about it. */
import type { IngestResult, Job } from './api/types';

type Rejected = IngestResult['rejected'][number];

/**
 * A disc from a hospital also holds a picture of every image, a viewer program, documents, and scans that only served
 * to plan the others. It is no fault that they are left out. The server sums them up in these words. Anything it says
 * in other words counts as missed, so if its texts change, the report only becomes more careful.
 */
const NOT_NEEDED = /^(?:Pictures are not medical|Not medical images|Localizer images|The files are not in a format)/;
const DOCUMENT = /\.(?:pdf|docx?|rtf|csv|tsv|html?|xml|txt)(?: and [\d,]+ more)?$/i;

export function sortRejected(entries: Rejected[]): { missed: Rejected[]; notNeeded: Rejected[] } {
  const missed: Rejected[] = [];
  const notNeeded: Rejected[] = [];
  for (const entry of entries) {
    const expected = NOT_NEEDED.test(entry.reason) || (DOCUMENT.test(entry.file) && /not in a format/.test(entry.reason));
    (expected ? notNeeded : missed).push(entry);
  }
  return { missed, notNeeded };
}

/** Whether somebody should read the report before they work with what was imported. */
export const needsAttention = ({ rejected, warnings }: IngestResult): boolean =>
  sortRejected(rejected).missed.length > 0 || warnings.some((warning) => warning.severity !== 'info');

/** The result of an import, also of one that failed as a whole. */
export function importResult(job: Job | null | undefined): IngestResult | null {
  if (!job?.result) return null;
  return { series_ids: [], segmentation_ids: [], mesh_ids: [], tractogram_ids: [], rejected: [], warnings: [], ...(job.result as Partial<IngestResult>) };
}
