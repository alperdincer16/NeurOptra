import { describe, expect, it } from 'vitest';
import type { Segmentation } from '@/lib/api/types';
import { refreshRows } from './rows';

const row = (id: string, version = 1, more: Partial<Segmentation> = {}): Segmentation => ({ id, version, name: id, mesh_id: null, mesh_outdated: false, ...more }) as Segmentation;
const never = () => false;
const listed = (rows: Segmentation[]) => rows.map((s) => [s.id, s.version]);

describe('the segmentations when the case is read again', () => {
  it('are those of the server when nothing happened here meanwhile', () => {
    const before = [row('tumor'), row('edema', 3), row('gone')];
    const list = [row('tumor', 2, { name: 'Glioma', mesh_id: 'm1' }), row('edema', 3), row('new')];
    expect(refreshRows(list, before, before, never)).toEqual(list);
  });

  it('do not go back behind a version that was stored while the list was on its way', () => {
    const before = [row('tumor', 1)];
    const now = [row('tumor', 2, { name: 'Glioma' })];
    expect(refreshRows([row('tumor', 1, { mesh_id: 'm1' })], before, now, never)).toEqual(now);
    // One that is newer still was stored elsewhere.
    expect(listed(refreshRows([row('tumor', 3)], before, now, never))).toEqual([['tumor', 3]]);
  });

  it('keep a name or a review given meanwhile, and learn about the surface that a job made', () => {
    const before = [row('tumor', 1)];
    const now = [row('tumor', 1, { name: 'Glioma', review_status: 'approved' })];
    expect(refreshRows([row('tumor', 1, { mesh_id: 'm1', mesh_outdated: true })], before, now, never)).toEqual([row('tumor', 1, { name: 'Glioma', review_status: 'approved', mesh_id: 'm1', mesh_outdated: true })]);
  });

  it('do not bring back one that was deleted here, nor lose one that was made here', () => {
    expect(listed(refreshRows([row('tumor'), row('edema')], [row('tumor'), row('edema')], [row('tumor'), row('copy')], never))).toEqual([['tumor', 1], ['copy', 1]]);
  });

  it('lose one that was deleted elsewhere, unless the user has to decide about its edits', () => {
    const rows = [row('tumor'), row('edema')];
    expect(listed(refreshRows([row('edema')], rows, rows, never))).toEqual([['edema', 1]]);
    expect(listed(refreshRows([row('edema')], rows, rows, ({ id }) => id === 'tumor'))).toEqual([['edema', 1], ['tumor', 1]]);
  });
});
