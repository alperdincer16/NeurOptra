import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { confirm, toast, type MenuItem } from '@/components/ui';
import type { Mesh, MeshVersion, SegmentationMethod } from '@/lib/api/types';
import { loadResource } from '@/lib/resource';
import { caseOf, entriesOf, modelOf, signIn, textOf } from '../page.fixtures';
import { Details, ModelsTab } from './models-tab';

const menus = vi.hoisted((): MenuItem[][] => []);
const buttons = vi.hoisted(() => new Map<unknown, () => void>());
vi.mock('@/lib/resource', async (original) => (await import('../page.fixtures')).storeOnly(await original()));
vi.mock('@/components/ui', async (original) => ({
  ...(await original<object>()),
  Menu: ({ items }: { items: MenuItem[] }) => void menus.push(items),
  Button: ({ children, onClick }: { children: ReactNode; onClick: () => void }) => { buttons.set(children, onClick); return createElement('button', null, children); },
  confirm: vi.fn(async () => true),
  toast: { success: vi.fn(), error: vi.fn() },
}));

/** The rows of the list by the names of the models, as they are read, and their menus. */
async function rowsOf(models: Mesh[]) {
  for (const key of ['tractograms', 'segmentations', 'series']) await loadResource({ key: `/cases/c1/${key}`, load: async () => [] });
  await loadResource({ key: '/cases/c1/meshes', load: async () => models });
  menus.length = 0;
  const text = textOf(createElement(ModelsTab, { item: caseOf(), mayEdit: true, isOwner: true }));
  return Object.fromEntries(text.split(/ Select (?=[A-Z])/).slice(1).map((row, index) => [models[index].name, { row, menu: entriesOf(menus[index]) }]));
}
/** What a row shows once it is opened. */
const detailsOf = (mesh: Mesh) => textOf(createElement(Details, { mesh, mayEdit: true }));

beforeEach(() => {
  signIn({ role: 'surgeon' });
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

describe('where the shape of a model comes from', () => {
  it('is said in its row', async () => {
    const rows = await rowsOf([modelOf('Skull', { source_method: 'estimated' }), modelOf('Tumor', { source_method: 'automated' }), modelOf('Plate', { origin: 'imported', source_method: null })]);
    expect(rows.Skull.row).toMatch(/Original Estimated Unreviewed/);
    expect(rows.Tumor.row).toMatch(/Original Automated Unreviewed/);
    expect(rows.Plate.row).toMatch(/Imported Unreviewed/);
  });

  it('tells a mask that a person changed from a surface that a person changed', async () => {
    const skull = modelOf('Skull', { source_method: 'edited' });
    const rows = await rowsOf([skull, modelOf('Tumor', { source_method: 'edited', current_version: { ...skull.current_version, kind: 'edited' } }), modelOf('Brain', { current_version: { ...skull.current_version, kind: 'edited' } })]);
    expect(rows.Skull.row).toMatch(/ Original Mask edited Unreviewed/);
    expect(rows.Tumor.row).toMatch(/ Edited Mask edited Unreviewed/);
    expect(rows.Brain.row).toMatch(/ Edited Automated Unreviewed/);
  });

  it('is said in its details', () => {
    const words: Record<SegmentationMethod, RegExp> = {
      estimated: /Estimated from an atlas or a geometric rule, not directly seen in the images\./,
      automated: /found by an algorithm in the images\./,
      manual: /drawn by a person\./,
      edited: /From a segmentation that a person changed\./, // found by an algorithm before, or imported
      imported: /imported segmentation\./,
    };
    for (const [method, expected] of Object.entries(words)) {
      const text = detailsOf(modelOf('Skull', { source_method: method as SegmentationMethod }));
      expect(text).toMatch(expected);
      expect(text).not.toMatch(/From imaging/);
    }
    expect(detailsOf(modelOf('Plate', { origin: 'imported', source_method: null }))).toMatch(/Imported\./);
  });

  it('is not claimed for each version: only the newest mask is known', async () => {
    const mesh = modelOf('Skull', { source_method: 'estimated', version_count: 2 });
    const versions: MeshVersion[] = [{ ...mesh.current_version, id: 'v2', number: 2, kind: 'edited', label: 'Smoothed' }, mesh.original_version];
    await loadResource({ key: '/meshes/skull/versions?2', load: async () => versions });
    const list = detailsOf(mesh).split('Versions')[1];
    expect(list).toMatch(/2 Edited Smoothed/);
    expect(list).not.toMatch(/Estimated/);
  });
});

describe('deleting a model', () => {
  const remove = async (mesh: Mesh) => {
    const spy = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', spy);
    (await rowsOf([mesh]))[mesh.name].menu['Delete model']!.onSelect();
    await vi.waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(spy).toHaveBeenCalledExactlyOnceWith(`/api/meshes/${mesh.id}`, expect.objectContaining({ method: 'DELETE' }));
    return textOf(vi.mocked(confirm).mock.calls[0][0].body);
  };

  it('says before what happens to the plans and to the files', async () => {
    const question = await remove(modelOf('Skull', { version_count: 3 }));
    expect(question).toMatch(/Skull is deleted for everyone, with its original and 2 later versions\./);
    expect(question).toMatch(/Plans that show it lose it/);
    expect(question).toMatch(/files are removed after a day at the earliest, once no plan and no earlier version of a plan refers to them\./);
    expect(question).toMatch(/The segmentation it was made from stays\./);
  });

  it('claims neither versions nor a segmentation that do not exist', async () => {
    const question = await remove(modelOf('Plate', { origin: 'imported', segmentation_id: null }));
    expect(question).toMatch(/Plate is deleted for everyone, with its original\./);
    expect(question).not.toMatch(/segmentation/);
  });
});

describe('restoring an earlier version', () => {
  it('does not replace what somebody else has made current since, and shows it instead', async () => {
    const skull = modelOf('Skull', { version_count: 2 });
    const mesh: Mesh = { ...skull, current_version: { ...skull.current_version, id: 'v2', number: 2, kind: 'edited', label: 'Smoothed' } };
    await loadResource({ key: '/meshes/skull/versions?2', load: async () => [mesh.current_version, mesh.original_version] });
    const spy = vi.fn(async (url: string, init: RequestInit) => (init.method === 'POST'
      ? Response.json({ code: 'version_conflict', detail: 'Somebody else changed this model in the meantime.' }, { status: 409 })
      : Response.json([])));
    vi.stubGlobal('fetch', spy);
    detailsOf(mesh);
    buttons.get('Restore')!();
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith('The version was not restored', expect.objectContaining({ code: 'version_conflict' })));
    expect(spy.mock.calls.map(([url, { method, body }]) => [method, url, body])).toEqual([
      ['POST', '/api/meshes/skull/restore', JSON.stringify({ version_id: 'skull-v1', base_version_id: 'v2' })],
      ['GET', '/api/cases/c1/meshes', undefined],
    ]);
  });
});
