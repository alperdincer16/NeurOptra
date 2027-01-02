import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { confirm, toast, type MenuItem } from '@/components/ui';
import type { Mesh, MeshVersion, SegmentationMethod } from '@/lib/api/types';
import { loadResource, peekResource } from '@/lib/resource';
import { caseOf, entriesOf, modelOf, signIn, textOf } from '../page.fixtures';
import { Details, ModelsTab, restoreVersion } from './models-tab';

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
async function rowsOf(models: Mesh[], { isOwner = true } = {}) {
  for (const key of ['tractograms', 'segmentations', 'series']) await loadResource({ key: `/cases/c1/${key}`, load: async () => [] });
  await loadResource({ key: '/cases/c1/meshes', load: async () => models });
  menus.length = 0;
  const text = textOf(createElement(ModelsTab, { item: caseOf({ permission: isOwner ? 'owner' : 'edit' }), mayEdit: true, isOwner }));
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

describe('how far a changed model is from the original', () => {
  const changed = (deviation: MeshVersion['deviation']): Mesh => {
    const mesh = modelOf('Skull', { version_count: 2 });
    return { ...mesh, current_version: { ...mesh.current_version, id: 'v2', number: 2, kind: 'edited', deviation } };
  };
  it('is said to have been compared only when it was', () => {
    expect(detailsOf(changed({ max_mm: 1.2, mean_mm: 0.1, tolerance_mm: 1 }))).toMatch(/The current version was compared with the original\./);
    const unknown = detailsOf(changed(null));
    expect(unknown).toMatch(/How far the current version is from the original was not measured\./);
    expect(unknown).not.toMatch(/was compared with the original/);
    expect(detailsOf(modelOf('Skull'))).not.toMatch(/current version/);
  });
});

it('a model is called open only where edges are open', async () => {
  const without = (name: string, quality: Record<string, unknown>): Mesh => {
    const mesh = modelOf(name);
    return { ...mesh, current_version: { ...mesh.current_version, volume_ml: null, quality } };
  };
  const rows = await rowsOf([without('Skull', { boundary_edges: 3, non_manifold_edges: 0 }), without('Tumor', { boundary_edges: 0, non_manifold_edges: 2 })]);
  expect(rows.Skull.row).toContain(' open surface, ');
  expect(rows.Tumor.row).toContain(' no volume, ');
});

describe('a model that its owner keeps', () => {
  const kept = modelOf('Skull', { owner_only: true });
  const plate = modelOf('Plate', { owner_only: true, origin: 'imported', source_method: null });

  it('is marked for everybody, and changed by the owner alone', async () => {
    const own = await rowsOf([kept]);
    for (const entry of ['Rename', 'Delete model']) expect(own.Skull.menu[entry]).toMatchObject({ disabled: false });
    const others = await rowsOf([kept, plate, modelOf('Tumor', { origin: 'imported', source_method: null })], { isOwner: false });
    for (const name of ['Skull', 'Plate']) for (const entry of ['Rename', 'Delete model']) expect(others[name].menu[entry]).toMatchObject({ disabled: true, description: 'Only the owner of the case may change this surface.' });
    for (const entry of ['Rename', 'Delete model']) expect(others.Tumor.menu[entry]).toMatchObject({ disabled: false, description: undefined });
    expect(others.Skull.menu.Export?.disabled).toBeFalsy();
    // The server lets nobody else delete what was built from the images.
    const built = (await rowsOf([modelOf('Brain')], { isOwner: false })).Brain.menu;
    expect(built['Delete model']).toMatchObject({ disabled: true, description: 'Only the owner of the case can delete a surface that was built from its images.' });
    expect(built.Rename).toMatchObject({ disabled: false });
    expect(detailsOf(kept)).toMatch(/Only the owner of the case may change this surface\. Others can still use it in their plans\./);
    expect(detailsOf(modelOf('Skull'))).not.toMatch(/Only the owner/);
  });
});

describe('what the details of a model say about the people behind it', () => {
  it('is how much was changed by hand, and whether the review still holds', () => {
    expect(detailsOf(modelOf('Dura', { source_method: 'estimated', source_edited_fraction: 0.124 }))).toMatch(/Of the voxels it was built from, 12% were changed by hand\./);
    expect(detailsOf(modelOf('Dura', { source_method: 'estimated', source_edited_fraction: 0.002 }))).toMatch(/less than 1% were changed by hand\./);
    expect(detailsOf(modelOf('Dura', { changed_since_review: true }))).toMatch(/corrected after its segmentation had been reviewed\./);
    expect(detailsOf(modelOf('Dura', { review_status: 'approved', reviewed_by: { id: 'u2', full_name: 'Petra Lang' }, reviewed_at: '2026-01-05T08:00:00Z' }))).toMatch(/Approved in this version by Petra Lang, /);
    expect(detailsOf(modelOf('Dura'))).not.toMatch(/by hand|reviewed|Approved/);
  });

  it('names both reasons for which a model is out of date', () => {
    expect(detailsOf(modelOf('Dura', { outdated: true, segmentation_id: 's1' }))).toMatch(/The segmentation was changed, or its series was moved, after this model was built\./);
  });

  it('does not ask to build a model again that has no segmentation', () => {
    const imported = detailsOf(modelOf('Dura', { outdated: true, origin: 'imported', segmentation_id: null }));
    expect(imported).toMatch(/Its series was moved after this model was imported, so it lies where the series lay before\. Import it again\./);
    const left = detailsOf(modelOf('Dura', { outdated: true, segmentation_id: null }));
    expect(left).toMatch(/Its series was moved after this model was built, so it lies where the series lay before\. Its segmentation was deleted\./);
    for (const text of [imported, left]) expect(text).not.toMatch(/Segmentation tab/);
  });
});

describe('the list of tractograms', () => {
  it('says which ones were left behind when their series was moved', async () => {
    await rowsOf([]);
    const tract = { id: 't1', name: 'CST', source_format: 'trk', color: '#ffffff', streamline_count: 5, length_mm: { min: 1, mean: 2, max: 3 }, outdated: false };
    const shown = async (outdated: boolean) => {
      await loadResource({ key: '/cases/c1/tractograms', load: async () => [{ ...tract, outdated }] });
      return textOf(createElement(ModelsTab, { item: caseOf({ permission: 'owner' }), mayEdit: true, isOwner: true }));
    };
    expect(await shown(true)).toMatch(/CST .*Its series was moved after the import, so it lies where the series lay before\. Import it again\./);
    expect(await shown(false)).not.toMatch(/was moved/);
  });

  it('marks what belongs to a series that is not aligned, tracts and models alike', async () => {
    const tract = { id: 't2', name: 'CST', source_format: 'trk', color: '#ffffff', streamline_count: 5, length_mm: { min: 1, mean: 2, max: 3 }, outdated: false };
    const shown = async (unaligned: boolean) => {
      await rowsOf([modelOf('Tumor', { segmentation_id: 's1' }), modelOf('Skull', { segmentation_id: 's2' })]);
      await loadResource({ key: '/cases/c1/segmentations', load: async () => [{ id: 's1', series_id: 'bold' }, { id: 's2', series_id: 'ct' }] }, true);
      const series = (id: string, ...warnings: object[]) => ({ id, description: id, sequence: 'CT', metadata: {}, warnings });
      await loadResource({ key: '/cases/c1/series', load: async () => [series('bold', ...(unaligned ? [{ code: 'unregistered', severity: 'info', message: 'The files do not say it.' }] : [])), series('ct')] }, true);
      await loadResource({ key: '/cases/c1/tractograms', load: async () => [{ ...tract, unaligned }] }, true);
      return textOf(createElement(ModelsTab, { item: caseOf({ permission: 'owner' }), mayEdit: true, isOwner: true }));
    };
    const text = await shown(true);
    const [, tumor, skull] = text.split('Tractograms')[0].split(/ Select (?=[A-Z])/);
    expect(tumor).toMatch(/^Tumor .*Not aligned/);
    expect(skull).toMatch(/^Skull /);
    expect(skull).not.toMatch(/Not aligned/);
    expect(text).toMatch(/CST .*Not aligned\. It was imported for images that are not aligned with the reference series, so nothing confirms where it lies\./);
    expect(await shown(false)).not.toMatch(/Not aligned/);
  });

  it('marks what was imported without a word about its series, where that matters', async () => {
    const quality = { placed_with: { unnamed: true } };
    const model = modelOf('Tumor', { origin: 'imported', segmentation_id: null });
    await rowsOf([{ ...model, original_version: { ...model.original_version, quality } }]);
    for (const list of ['segmentations', 'series']) await loadResource({ key: `/cases/c1/${list}`, load: async () => [] }, true);
    const tract = { id: 't3', name: 'CST', source_format: 'trk', color: '#ffffff', streamline_count: 5, length_mm: { min: 1, mean: 2, max: 3 }, outdated: false, unaligned: true, series_id: null };
    await loadResource({ key: '/cases/c1/tractograms', load: async () => [tract] }, true);
    const text = textOf(createElement(ModelsTab, { item: caseOf({ permission: 'owner' }), mayEdit: true, isOwner: true }));
    expect(text.split('Tractograms')[0]).toContain('Not aligned');
    expect(text).toContain('Not aligned. No series was named for it when it was imported, so nothing confirms where it lies.');
    expect(text).not.toContain('images that are not aligned');
  });
});

describe('restoring an earlier version', () => {
  const mesh = { ...modelOf('Skull', { version_count: 2 }), current_version: { ...modelOf('Skull').current_version, id: 'v2', number: 2 } };
  const answer = (status: number, body: unknown) => {
    const spy = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', spy);
    return spy;
  };
  beforeEach(() => loadResource({ key: '/cases/c1/meshes', load: async () => [mesh] }, true));

  it('names the version that it replaces', async () => {
    const spy = answer(200, { ...mesh, current_version: mesh.original_version });
    await restoreVersion(mesh, mesh.original_version);
    expect(JSON.parse(String(spy.mock.calls[0][1].body))).toEqual({ version_id: mesh.original_version.id, base_version_id: 'v2' });
    expect(peekResource<Mesh[]>('/cases/c1/meshes')![0].current_version.id).toBe(mesh.original_version.id);
    expect(toast.success).toHaveBeenCalledWith('Original restored', expect.anything());
  });

  it('does not replace what somebody else has made meanwhile, and shows what is current then', async () => {
    const theirs = { ...mesh, current_version: { ...mesh.current_version, id: 'v3', number: 3 }, version_count: 3 };
    vi.stubGlobal('fetch', vi.fn(async (_url: string, { method }: RequestInit) => (method === 'POST'
      ? Response.json({ detail: 'Somebody else changed this model in the meantime.', code: 'version_conflict', current_version_id: 'v3' }, { status: 409 })
      : Response.json([theirs]))));
    await restoreVersion(mesh, mesh.original_version);
    expect(toast.error).toHaveBeenCalledWith('The version was not restored', expect.objectContaining({ code: 'version_conflict' }));
    expect(toast.success).not.toHaveBeenCalled();
    expect(peekResource<Mesh[]>('/cases/c1/meshes')![0].current_version.id).toBe('v3');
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
