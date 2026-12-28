import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { MenuItem } from '@/components/ui';
import type { Matrix4Rows, Series } from '@/lib/api/types';
import { caseOf, entriesOf, textOf } from '../page.fixtures';
import { SeriesList } from './series-list';

const menus = vi.hoisted((): MenuItem[][] => []);
vi.mock('@/components/ui', async (original) => ({ ...(await original<object>()), Menu: ({ items }: { items: MenuItem[] }) => void menus.push(items) }));

const atScan: Matrix4Rows = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
const moved: Matrix4Rows = [[1, 0, 0, 4.5], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
const series = (to_world: Matrix4Rows): Series => ({
  id: 'ct', case_id: 'c1', modality: 'CT', sequence: 'CT', sequence_source: 'header', description: 'Head', source_format: 'dicom', dims: [512, 512, 180], frames: 1, spacing: [0.5, 0.5, 1], affine: atScan, to_world, dtype: 'int16', unit: 'HU',
  intensity: { min: -1024, max: 3000, p01: -1000, p50: 0, p99: 1500 }, window: { center: 40, width: 80 }, acquisition_plane: 'axial', num_files: 180, size_bytes: 1000, warnings: [], deidentified: true, metadata: {}, derived_from: null,
  registration_id: null, created_at: '2026-01-05T08:00:00Z',
});
function menuOf(entry: Series) {
  menus.length = 0;
  textOf(createElement(SeriesList, { item: caseOf(), mayEdit: true, isOwner: true, series: [entry], onRegister: vi.fn() }));
  return entriesOf(menus[0]);
}

describe('downloading the volume of a series', () => {
  it('says that it comes as a ZIP with its position when that is not the one of the scan, whether or not somebody has registered it', () => {
    // The reference series can have been changed to one that was registered: then this one moved as well, without a registration.
    const unregistered: Series = { ...series(moved), warnings: [{ code: 'unregistered', severity: 'warning', message: 'This series has not been registered to the reference series.' }] };
    for (const entry of [{ ...series(moved), registration_id: 'r1' }, unregistered]) {
      const menu = menuOf(entry);
      for (const label of ['NIfTI volume (ZIP)', 'NRRD volume (ZIP)']) expect(menu[label]?.description).toBe('As scanned, with its position in the case in a second file');
      expect(menu['NIfTI volume']).toBeUndefined();
    }
  });

  it('promises one file otherwise', () => {
    const menu = menuOf(series(atScan));
    for (const label of ['NIfTI volume', 'NRRD volume']) {
      expect(menu[label]).toBeDefined();
      expect(menu[label]?.description).toBeUndefined();
    }
  });
});
