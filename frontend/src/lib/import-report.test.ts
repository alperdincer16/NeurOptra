import { describe, expect, it } from 'vitest';
import type { IngestResult } from './api/types';
import { describeFiles, needsAttention, shortNames, sortRejected } from './import-report';

const PICTURE = 'Pictures are not medical images: they carry no position or scale.';
const UNREADABLE = 'The file is not in a format NeurOptra reads.';
const disc = [
  { file: '2,439 .jpg files', reason: PICTURE },
  { file: '276 other files', reason: 'Not medical images: a viewer program and what belongs to it.' },
  { file: '1 other file', reason: 'Not medical images or surface models: text files, documents, the index of a disc and the like.' },
  { file: 'IM0000 and 2 more', reason: 'Localizer images only serve to plan a scan and were not imported.' },
  { file: 'Report.pdf and 40 more', reason: UNREADABLE },
];
const report = (rejected: IngestResult['rejected'], warnings: IngestResult['warnings'] = []): IngestResult =>
  ({ series_ids: ['a'], segmentation_ids: [], mesh_ids: [], tractogram_ids: [], rejected, warnings });

describe('the report of an import', () => {
  it('is no cause for concern if only the other files of a disc were left out', () => {
    expect(sortRejected(disc).missed).toEqual([]);
    expect(needsAttention(report(disc))).toBe(false);
    expect(needsAttention(report([], [{ code: 'duplicate_files', severity: 'info', message: '' }]))).toBe(false);
  });

  it('needs attention if an image may be missing or something is wrong with one', () => {
    for (const missed of [
      { file: 'IM0259', reason: 'The file is incomplete: it ends before the last pixel.' },
      { file: 'IM0001 and 3 more', reason: 'Fewer than 4 parallel slices do not form a volume.' },
      { file: 'brain.mgz', reason: UNREADABLE },
      { file: 'scan.pdf', reason: 'A reason nobody has thought of yet.' },
    ]) {
      expect(sortRejected([...disc, missed]).missed).toEqual([missed]);
      expect(needsAttention(report([...disc, missed]))).toBe(true);
    }
    expect(needsAttention(report([], [{ code: 'several_patients', severity: 'error', message: '' }]))).toBe(true);
  });
});

describe('the files a line of the report stands for', () => {
  const paths = ['disc/T1.nii', 'disc/a/scan.nii', 'disc/b/scan.nii', 'disc/first.zip', 'disc/c.nii', 'disc/d.nii', 'disc/e.nii', 'disc/second.zip', 'disc/third.zip', 'disc/fourth.zip'];
  const names = shortNames(paths);
  const line = (places: { count: number; positions?: number[]; archives?: number[]; partial?: boolean }, known = names) =>
    describeFiles({ file: '9 files of type .nii', reason: UNREADABLE, ...places }, known).map((part) => (typeof part === 'string' ? part : part.file)).join('');

  it('names them with the folders that tell them apart', () => {
    expect(line({ count: 1, positions: [4] })).toBe('c.nii');
    expect(line({ count: 2, positions: [1, 2] })).toBe('a/scan.nii, b/scan.nii');
    expect(line({ count: 4, positions: [1, 2, 4, 5] })).toBe('a/scan.nii, b/scan.nii, c.nii, d.nii');
  });

  it('names the first few of many, and counts the others', () => {
    expect(line({ count: 5, positions: [1, 2, 4, 5, 6] })).toBe('a/scan.nii, b/scan.nii, c.nii and 2 more');
    expect(line({ count: 2440, positions: [1, 2, 4, 5, 6] })).toBe('a/scan.nii, b/scan.nii, c.nii and 2,437 more');
    expect(line({ count: 43, positions: [4] })).toBe('c.nii and 42 more'); // the place of the others is not known
  });

  it('says which archives hold the files that were not uploaded by themselves', () => {
    expect(line({ count: 9, archives: [3] })).toBe('9 files of type .nii inside first.zip');
    expect(line({ count: 9, archives: [3, 7] })).toBe('9 files of type .nii inside first.zip, second.zip');
    expect(line({ count: 9, archives: [3, 7, 8, 9] })).toBe('9 files of type .nii inside first.zip, second.zip, third.zip and others');
    expect(line({ count: 3, positions: [1], archives: [3] })).toBe('a/scan.nii and 2 more inside first.zip');
    expect(line({ count: 9, positions: [1, 2, 4, 5, 6], archives: [3] })).toBe('a/scan.nii, b/scan.nii, c.nii and 6 more, partly inside first.zip');
  });

  it('does not claim that an archive holds all files if the place of some is not known', () => {
    expect(line({ count: 9, archives: [3, 7], partial: true })).toBe('9 files of type .nii, at least partly inside first.zip, second.zip');
    expect(line({ count: 3, positions: [1], archives: [3], partial: true })).toBe('a/scan.nii and 2 more, at least partly inside first.zip');
  });

  it('shows what the server says if this page does not know the files', () => {
    const stored = [{ file: '9 files of type .nii' }];
    const entry = { file: '9 files of type .nii', reason: UNREADABLE };
    expect(describeFiles({ ...entry, count: 9, positions: [1] })).toEqual(stored); // after a reload
    expect(describeFiles({ ...entry, count: 9, positions: [1, 40] }, names)).toEqual(stored);
    expect(describeFiles({ ...entry, count: 9, archives: [40] }, names)).toEqual(stored);
    expect(describeFiles(entry, names)).toEqual(stored); // it does not know the places
  });

  it('is sorted by the words of the server, not by a name', () => {
    const picture = { file: '1 file of type .jpg', reason: PICTURE, count: 1, positions: [4] };
    const report = { file: '1 file of type .pdf', reason: UNREADABLE, count: 1, positions: [0] };
    const damaged = { file: '1 file of type .nii', reason: UNREADABLE, count: 1, positions: [1] };
    expect(sortRejected([picture, report, damaged])).toEqual({ missed: [damaged], notNeeded: [picture, report] });
  });
});

describe('the names of uploaded files', () => {
  it('leave out the folders that all of them share', () => {
    expect(shortNames(['pair/first/T1.hdr', 'pair/first/T1.img', 'pair/third/T1.hdr'])).toEqual(['first/T1.hdr', 'first/T1.img', 'third/T1.hdr']);
    expect(shortNames(['disc/T1/a.nii', 'disc/T2/a.nii', 'b.nii'])).toEqual(['disc/T1/a.nii', 'disc/T2/a.nii', 'b.nii']);
    expect(shortNames(['disc/T1/a.nii', 'disc/T10/a.nii'])).toEqual(['T1/a.nii', 'T10/a.nii']);
    expect(shortNames(['disc/scans/a.nii'])).toEqual(['a.nii']);
    expect(shortNames([])).toEqual([]);
  });
});
