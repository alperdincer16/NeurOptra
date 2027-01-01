import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast, type MenuItem } from '@/components/ui';
import type { Job, Mesh, Segmentation } from '@/lib/api/types';
import { replacedCorrection } from '@/lib/labels';
import { loadResource, peekResource } from '@/lib/resource';
import { caseOf, entriesOf, modelOf, signIn, textOf } from '../page.fixtures';
import { Details, SegmentationTab } from './segmentation-tab';

const menus = vi.hoisted((): MenuItem[][] => []);
const buttons = vi.hoisted((): Record<string, () => void> => ({}));
vi.mock('@/lib/resource', async (original) => (await import('../page.fixtures')).storeOnly(await original()));
vi.mock('@/components/ui', async (original) => ({
  ...(await original<object>()),
  Button: ({ onClick, ...rest }: { onClick: () => void; 'aria-label'?: string }) => { if (rest['aria-label']) buttons[rest['aria-label']] = onClick; return null; },
  Menu: ({ items }: { items: MenuItem[] }) => void menus.push(items),
  toast: { success: vi.fn(), error: vi.fn() },
}));

const mask = (more: Partial<Segmentation> = {}): Segmentation => ({
  id: 's1', case_id: 'c1', series_id: 'ct', name: 'Tumor', structure: 'tumor', color: '#ff0000', method: 'automated', review_status: 'unreviewed', version: 2, voxel_count: 1000, volume_ml: 1, algorithm: null, confidence: null, limitations: [],
  quality: null, edited_fraction: null, reviewed_by: null, reviewed_at: null, mesh_id: null, mesh_outdated: false, created_at: '2026-01-05T08:00:00Z', updated_at: '2026-01-05T08:00:00Z', ...more,
});
/** The page with a mask, and what the server does with a review of it. */
async function open(shown: Segmentation, server: { status?: number; stored: Segmentation }, { models = [] as Mesh[], isOwner = true } = {}) {
  const key = '/cases/c1/segmentations';
  for (const other of ['series', 'jobs', 'jobs?active=true']) await loadResource({ key: `/cases/c1/${other}`, load: async () => [] });
  await loadResource({ key: '/cases/c1/meshes', load: async () => models });
  await loadResource({ key, load: async () => [shown] });
  const sent: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_: string, init: RequestInit = {}) => {
    if (init.method !== 'PATCH') return Response.json([server.stored]);
    sent.push(JSON.parse(String(init.body)));
    return Response.json(server.status ? { detail: 'This segmentation was changed in the meantime.', code: 'version_conflict', current_version: server.stored.version } : server.stored, { status: server.status ?? 200 });
  }));
  menus.length = 0;
  textOf(createElement(SegmentationTab, { item: caseOf(), mayEdit: true, isOwner }));
  return { sent, menu: entriesOf(menus[0]), list: () => peekResource<Segmentation[]>(key) };
}

beforeEach(() => {
  signIn({ role: 'surgeon' });
  vi.clearAllMocks();
});
afterEach(() => vi.unstubAllGlobals());

describe('building the model of a segmentation again', () => {
  it('is for the owner alone when they keep the model', async () => {
    const shown = mask({ mesh_id: 'tumor' });
    const entry = async (owner_only: boolean, isOwner: boolean) => (await open(shown, { stored: shown }, { models: [modelOf('Tumor', { owner_only })], isOwner })).menu['Rebuild 3D model'];
    expect(await entry(true, false)).toMatchObject({ disabled: true, description: 'Only the owner of the case may change this surface.' });
    for (const [owner_only, isOwner] of [[true, true], [false, false]]) expect(await entry(owner_only, isOwner)).toMatchObject({ disabled: false, description: undefined });
  });
});

it('does not call a part of a mask all of it, or a small change none', () => {
  const quality = { components: 53, largest_component_fraction: 0.99996, holes: 0, touches_border: false, notes: [] };
  const text = textOf(createElement(Details, { segmentation: mask({ quality, edited_fraction: 0.0003 }), series: undefined, mayEdit: true }));
  expect(text).toMatch(/Separate parts ?53, the largest holds > 99%/);
  expect(text).toMatch(/Changed by hand ?< 1%/);
});

describe('reviewing a segmentation on the page of the case', () => {
  it('says what the reviewer had on the screen, with every review', async () => {
    for (const [button, review_status] of [['Approve Tumor', 'approved'], ['Reject Tumor', 'rejected']] as const) {
      const { sent, list } = await open(mask(), { stored: mask({ review_status }) });
      buttons[button]();
      await vi.waitFor(() => expect(list()?.[0].review_status).toBe(review_status));
      expect(sent).toEqual([{ review_status, reviewed_version: 2, reviewed_structure: 'tumor' }]);
    }
    const { sent, menu, list } = await open(mask({ review_status: 'approved' }), { stored: mask() });
    menu['Withdraw the review']!.onSelect();
    await vi.waitFor(() => expect(list()?.[0].review_status).toBe('unreviewed'));
    expect(sent).toEqual([{ review_status: 'unreviewed', reviewed_version: 2, reviewed_structure: 'tumor' }]);
  });

  it('shows the present state after the server refused, so that the next look is at that', async () => {
    const { sent, list } = await open(mask(), { status: 409, stored: mask({ version: 3, structure: 'edema' }) });
    buttons['Approve Tumor']();
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith('The review was not saved', expect.objectContaining({ message: 'This segmentation was changed in the meantime.' })));
    await vi.waitFor(() => expect(list()).toEqual([mask({ version: 3, structure: 'edema' })]));
    expect(sent).toHaveLength(1); // nothing is approved behind the back of the reviewer
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('a model that was built again', () => {
  const said = (result: Job['result']) => replacedCorrection({ result });
  it('is announced with what it took the place of, if a person had corrected that', () => {
    expect(said({ mesh_id: 'm', mesh_version_id: 'v4', replaced_correction: 3 })).toBe('It replaced version 3, which was corrected by hand. That version is still in the list of versions.');
    for (const result of [{ mesh_id: 'm', mesh_version_id: 'v4', replaced_correction: null }, { mesh_id: 'm' }, null]) expect(said(result)).toBeUndefined();
  });
});
