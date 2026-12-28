import { describe, expect, it } from 'vitest';
import type { IngestResult } from './api/types';
import { needsAttention, sortRejected } from './import-report';

const PICTURE = 'Pictures are not medical images: they carry no position or scale.';
const UNREADABLE = 'The file is not in a format NeurOptra reads.';
const disc = [
  { file: '2,439 .jpg files', reason: PICTURE },
  { file: '276 other files', reason: 'Not medical images: a viewer program and what belongs to it.' },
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
