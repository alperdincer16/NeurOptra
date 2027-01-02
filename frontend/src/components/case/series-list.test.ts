import { createElement, isValidElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { MenuItem } from '@/components/ui';
import type { Matrix4Rows, Series } from '@/lib/api/types';
import { caseOf, entriesOf, textOf } from '../page.fixtures';
import { needsRegistration, SeriesList } from './series-list';
import { toRegister } from './imaging-tab';

const menus = vi.hoisted((): MenuItem[][] => []);
vi.mock('@/components/ui', async (original) => ({ ...(await original<object>()), Menu: ({ items }: { items: MenuItem[] }) => void menus.push(items) }));

const atScan: Matrix4Rows = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
const moved: Matrix4Rows = [[1, 0, 0, 4.5], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
const series = (to_world: Matrix4Rows): Series => ({
  id: 'ct', case_id: 'c1', modality: 'CT', sequence: 'CT', sequence_source: 'header', description: 'Head', source_format: 'dicom', dims: [512, 512, 180], frames: 1, spacing: [0.5, 0.5, 1], affine: atScan, to_world, dtype: 'int16', unit: 'HU',
  intensity: { min: -1024, max: 3000, p01: -1000, p50: 0, p99: 1500 }, window: { center: 40, width: 80 }, acquisition_plane: 'axial', num_files: 180, size_bytes: 1000, stored_bytes: 600, warnings: [], deidentified: true, metadata: {}, derived_from: null,
  registration_id: null, created_at: '2026-01-05T08:00:00Z',
});
function menuOf(entry: Series, contains_phi = false) {
  menus.length = 0;
  textOf(createElement(SeriesList, { item: caseOf({ contains_phi }), mayEdit: true, isOwner: true, series: [entry], onRegister: vi.fn() }));
  return entriesOf(menus[0]);
}

describe('a series that is not aligned with the reference', () => {
  const said = (severity: 'info' | 'warning', message: string): Series['warnings'] => [{ code: 'unregistered', severity, message }];
  const apart: Series = { ...series(atScan), id: 'apart', warnings: said('warning', 'Register it before you compare positions.') };
  const copy: Series = { ...series(atScan), id: 'copy', derived_from: 'ct', source_format: 'derived', warnings: said('info', 'The registration that deformed these images has not been accepted yet.') };
  const shown = (list: Series[]) => textOf(createElement(SeriesList, { item: caseOf({ reference_series_id: 'ct' }), mayEdit: true, isOwner: true, series: list, onRegister: vi.fn() }));

  it('is the one to register, unless a registration has made it', () => {
    expect([series(atScan), apart, copy].map(needsRegistration)).toEqual([false, true, false]);
    expect(toRegister([series(atScan), copy, apart], 'ct').id).toBe('apart');
    // Without one that is known to lie elsewhere it is any other than the reference, but still no copy.
    expect(toRegister([series(atScan), copy, { ...series(atScan), id: 'other' }], 'ct').id).toBe('other');
    expect(toRegister([series(atScan), copy], 'ct').id).toBe('ct');
  });

  it('says of a deformed copy that its registration waits for somebody to accept it', () => {
    expect(shown([series(atScan), copy])).toContain('Deformed by a registration that nobody has accepted.');
    expect(shown([series(atScan), copy])).not.toContain('Check whether it is aligned');
    expect(shown([series(atScan), apart])).toContain('Not aligned with the reference series.');
  });
});

describe('the size of a series', () => {
  it('is what it takes of the storage, as the case and the settings count it', () => {
    const entry: Series = { ...series(atScan), size_bytes: 31 * 1024 ** 2, stored_bytes: 15 * 1024 ** 2 };
    const text = textOf(createElement(SeriesList, { item: caseOf(), mayEdit: true, isOwner: true, series: [entry], onRegister: vi.fn() }));
    expect(text).toContain('180 files, 15 MB stored');
    expect(text).not.toContain('31 MB');
  });
});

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

  it('reminds of identifying data before the first download', () => {
    const labels = () => menus[0].flatMap((item) => ('label' in item ? [textOf(item.label)] : []));
    menuOf(series(atScan), true);
    expect(labels().slice(labels().indexOf('Download'))[1]).toMatch(/^This case contains identifying data/);
    // Who goes from entry to entry hears it as well.
    const reminder = menus[0].flatMap((item) => (item.kind === 'label' && isValidElement<{ id?: string }>(item.label) ? [item.label.props.id] : []));
    expect(reminder).toEqual([expect.any(String)]);
    const referring = (list: MenuItem[]) => list.flatMap((item) => ('onSelect' in item && item.describedBy === reminder[0] ? [textOf(item.label)] : []));
    expect(referring(menus[0])).toEqual(['NIfTI volume', 'NRRD volume', 'Original files (ZIP)']);
    menuOf(series(atScan));
    expect(labels().join()).not.toContain('identifying data');
    expect(referring(menus[0])).toEqual([]);
  });

  it('promises one file otherwise', () => {
    const menu = menuOf(series(atScan));
    for (const label of ['NIfTI volume', 'NRRD volume']) {
      expect(menu[label]).toBeDefined();
      expect(menu[label]?.description).toBeUndefined();
    }
  });
});
