/** What became of uploaded files, sorted by whether somebody has to do something about it. */
import type { IngestResult, Job } from './api/types';
import { formatCount } from './format';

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

/** What a line of the report shows for its files: their names, and the words between them. */
export type Part = string | { file: string };

const NAMED = 3;
const listed = (files: string[]): Part[] => files.flatMap((file, index) => (index ? [', ', { file }] : [{ file }]));

/**
 * The files a line of the report stands for. The server keeps no names of files that were to be de-identified, only
 * their places in the upload. `names` are those of the uploaded files, which only the page that sent them knows.
 */
export function describeFiles({ file, count = 1, positions = [], archives = [], partial }: Rejected, names: string[] = []): Part[] {
  const places = [...positions, ...archives];
  if (!places.length || !places.every((place) => place in names)) return [{ file }];
  const own = positions.map((place) => names[place]);
  const shown = own.length > NAMED + 1 ? own.slice(0, NAMED) : own;
  const others = count - shown.length;
  const more = shown.length && others > 0 ? ` and ${formatCount(others)} more` : '';
  const subject: Part[] = shown.length ? [...listed(shown), more] : [{ file }];
  if (!archives.length) return subject;
  const around = listed(archives.slice(0, NAMED).map((place) => names[place]));
  const inside = partial ? ', at least partly inside ' : shown.length < own.length ? ', partly inside ' : ' inside ';
  return [...subject, inside, ...around, archives.length > NAMED ? ' and others' : ''];
}

/** Paths without the folders that all of them share. */
export function shortNames(paths: string[]): string[] {
  let shared = paths.length ? paths[0].split('/').slice(0, -1) : [];
  for (const path of paths) {
    const folders = path.split('/').slice(0, -1);
    const other = shared.findIndex((folder, index) => folder !== folders[index]);
    if (other >= 0) shared = shared.slice(0, other);
  }
  const length = shared.reduce((sum, folder) => sum + folder.length + 1, 0);
  return paths.map((path) => path.slice(length));
}

/** Whether somebody should read the report before they work with what was imported. */
export const needsAttention = ({ rejected, warnings }: IngestResult): boolean =>
  sortRejected(rejected).missed.length > 0 || warnings.some((warning) => warning.severity !== 'info');

/** The result of an import, also of one that failed as a whole. */
export function importResult(job: Job | null | undefined): IngestResult | null {
  if (!job?.result) return null;
  return { series_ids: [], segmentation_ids: [], mesh_ids: [], tractogram_ids: [], rejected: [], warnings: [], ...(job.result as Partial<IngestResult>) };
}
