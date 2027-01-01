import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { IngestResult, Job } from '@/lib/api/types';
import type { UploadView } from '@/lib/uploads';
import { textOf } from '../page.fixtures';
import { ImportFailure, ImportReport, UploadCard } from './upload-card';

const UNREADABLE = 'The file is not in a format NeurOptra reads.';
const PICTURE = 'Pictures are not medical images: they carry no position or scale.';
const LEFT_OUT = 'Not medical images or surface models: text files, documents, the index of a disc and the like.';
const resultOf = (rejected: IngestResult['rejected']): IngestResult => ({ series_ids: ['s1'], segmentation_ids: [], mesh_ids: [], tractogram_ids: [], rejected, warnings: [] });

function view(names: string[], more: Partial<UploadView>): UploadView {
  const files = names.map((name) => ({ name, size: 10, sent: 10 }));
  return { key: 1, id: 'u1', caseId: 'c1', state: 'done', files, totalBytes: 10, sentBytes: 10, filesDone: files.length, speed: null, retryAt: null, error: null, recovery: null, job: null, result: null, mustDeidentify: false, ...more };
}
const card = (shown: UploadView, mayCancel = true) => createElement(UploadCard, { view: shown, mayCancel, onInterrupted: vi.fn() });

/** The lines below a heading, as a browser gives their text. */
function linesOf(node: ReactNode, title: string): string[] {
  const [, list = ''] = new RegExp(`${title}</h4><ul[^>]*>(.*?)</ul>`).exec(renderToStaticMarkup(node)) ?? [];
  return [...list.matchAll(/<li[^>]*>(.*?)<\/li>/g)].map(([, line]) => line.replace(/<[^>]*>/g, ''));
}

describe('the report of a de-identified upload', () => {
  const rejected = [
    { file: '1 file of type .nii', reason: UNREADABLE, count: 1, positions: [1] },
    { file: '1 file of type .jpg', reason: PICTURE, count: 1, positions: [2] },
    { file: '3 other files', reason: LEFT_OUT, count: 3, archives: [3] },
  ];

  it('names the files on the page that sent them', () => {
    const page = card(view(['T1.nii.gz', 'damaged.nii', 'photo.jpg', 'disc.zip'], { result: resultOf(rejected) }));
    expect(linesOf(page, 'Not imported')).toEqual([`damaged.nii${UNREADABLE}`]);
    expect(linesOf(page, 'Left out, not needed for planning')).toEqual([`photo.jpg${PICTURE}`, `3 other files inside disc.zip${LEFT_OUT}`]);
  });

  it('shows after a reload what the server has kept', () => {
    const page = createElement(ImportReport, { result: resultOf(rejected) });
    expect(linesOf(page, 'Not imported')).toEqual([`1 file of type .nii${UNREADABLE}`]);
    expect(linesOf(page, 'Left out, not needed for planning')).toEqual([`1 file of type .jpg${PICTURE}`, `3 other files${LEFT_OUT}`]);
  });

  it('tells files of the same name apart by their folders', () => {
    const lonely = [{ file: '1 file of type .hdr', reason: 'This header needs the .img file.', count: 1, positions: [4] }];
    const page = card(view(['pair/first/T1.hdr', 'pair/first/T1.img', 'pair/second/T1.hdr', 'pair/second/T1.img', 'pair/third/T1.hdr'], { result: resultOf(lonely) }));
    expect(linesOf(page, 'Not imported')).toEqual(['third/T1.hdrThis header needs the .img file.']);
  });
});

describe('an import that brought nothing', () => {
  const failed = (rejected: IngestResult['rejected']) => ({ id: 'j1', case_id: 'c1', kind: 'ingest', status: 'failed', result: { ...resultOf(rejected), series_ids: [] }, error: 'None of the files could be imported.' }) as unknown as Job;
  const two = [
    { file: '1 file of type .nii', reason: UNREADABLE, count: 1, positions: [0] },
    { file: '1 file of type .hdr', reason: 'This header needs the .img file.', count: 1, positions: [1] },
  ];

  it('names the files as well', () => {
    const page = card(view(['a.nii', 'b.hdr'], { state: 'failed', error: 'None of the files could be imported. The list below says why.', job: failed(two) }));
    expect(linesOf(page, 'Not imported')).toEqual([`a.nii${UNREADABLE}`, 'b.hdrThis header needs the .img file.']);
    expect(textOf(page)).not.toContain('NeurOptra reads DICOM');
  });

  it('offers to cancel an import only to those who may change the case', () => {
    const running = view(['a.nii'], { state: 'processing', job: { ...failed([]), status: 'running', error: null } });
    expect(textOf(card(running))).toContain('Cancel');
    // The case was archived while the files were on their way.
    expect(textOf(card(running, false))).not.toContain('Cancel');
  });

  it('says what can be read if there was no image among the files', () => {
    const only = (rejected: IngestResult['rejected']) => textOf(createElement(ImportFailure, { title: 'Failed', error: null, job: failed(rejected), onDismiss: vi.fn() }));
    expect(only([])).toContain('NeurOptra reads DICOM');
    expect(only([{ file: '2 other files', reason: LEFT_OUT }])).toContain('NeurOptra reads DICOM');
    expect(only(two.slice(0, 1))).not.toContain('NeurOptra reads DICOM');
  });
});
