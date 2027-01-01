import { createElement, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { confirm, toast } from '@/components/ui';
import type { Case, Mesh, Segmentation, Series, Vec3 } from '@/lib/api/types';
import { setVolumeUnit } from '@/lib/format';
import { box, filled as fill, MaskServer, network, same } from '../masks/server.fixtures';
import { OWNER_ONLY, putSegmentation, resetCase, useCase } from '../state/case';
import { beginStroke, endStroke, paint, resetMaskEdits, saveMasks, useMaskEdit } from '../state/masks';
import { fakeSession, makeSegmentation, makeSeries } from '../state/masks.fixtures';
import { changeStage, openPlan, resetPlan } from '../state/plan';
import { DEFAULTS, setOptions, valueRange } from '../state/tool-options';
import { resetView, setView, useView } from '../state/view';
import { markupOf, wordsOf } from './panel.fixtures';
import { SegmentPanel, VersionList } from './segment-panel';

type Made = ReactElement<Record<string, unknown>>;
const stand = vi.hoisted(() => ({ session: null as unknown, routes: {} as object, made: [] as unknown[] }));
// Rendering to text leaves out what happens when something is pressed. The elements are kept as they are made, to press them.
vi.mock('react/jsx-dev-runtime', async (original) => {
  const real = await original<{ jsxDEV: (...given: unknown[]) => unknown }>();
  return { ...real, jsxDEV: (...given: unknown[]) => {
    const element = real.jsxDEV(...given);
    stand.made.push(element);
    return element;
  } };
});
vi.mock('@/components/ui', async (original) => ({ ...(await original<object>()), confirm: vi.fn(async () => true), toast: { info: vi.fn(), success: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
vi.mock('@/lib/api/client', async (original) => ({ ...(await original<object>()), api: { segmentations: new Proxy({}, { get: (_, name) => (stand.routes as Record<string, unknown>)[String(name)] }) } }));
vi.mock('../hooks', async (original) => ({ ...(await original<object>()), useMasks: () => (stand.session as { masks: unknown }).masks }));
vi.mock('../session', async (original) => ({ ...(await original<object>()), session: () => stand.session, hasSession: () => stand.session !== null }));
vi.stubGlobal('window', globalThis);

const DIMS: Vec3 = [24, 20, 12];
const filled = (...boxes: Parameters<typeof fill>[1][]): Uint8Array => fill(DIMS, ...boxes);
const FIRST = box([3, 3, 2], [10, 10, 6]);
const A = box([12, 2, 3], [18, 8, 5]);
const THEIRS = box([4, 4, 3], [16, 12, 5]);

let session: ReturnType<typeof fakeSession>;
let server: MaskServer;
let series: Series;
const row = (id: string): Segmentation | undefined => useCase.getState().segmentations.find((s) => s.id === id);
const shown = (id: string): Uint8Array => session.masks.volumes.get(series.id)!.read(id);
const settle = async (): Promise<void> => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};

/** A workstation in the mode "Segment" with these masks loaded. The first one is chosen, and its image is in view. */
async function open(masks: Record<string, Uint8Array>, others: Series[] = []): Promise<void> {
  series = makeSeries(DIMS, [1, 1, 2]);
  server = new MaskServer(series);
  session = fakeSession();
  Object.assign(session.images, { subscribe: () => () => undefined });
  Object.assign(stand, { session, routes: server.routes });
  const segmentations = Object.entries(masks).map(([id, mask]) => server.add(makeSegmentation(id, series), mask));
  useCase.setState({ status: 'ready', case: { id: 'case', region: 'cranial' } as never, series: [series, ...others], segmentations, readOnly: false });
  setView({ mode: 'segment', seriesId: series.id, selectedSegmentation: segmentations[0].id });
  for (const s of segmentations) await session.masks.load(s, series);
}
function draw(id: string): void {
  expect(beginStroke(id)).toBe(true);
  paint(A, true, () => true);
  endStroke('Brush');
}

/** Renders the panel as it is now. Returns what a person reads. */
function read(): string {
  stand.made.length = 0;
  return wordsOf(markupOf(createElement(SegmentPanel)));
}
const made = (): Made[] => (read(), stand.made as Made[]);
const wordsIn = (node: unknown): string => (Array.isArray(node) ? node.map(wordsIn).join('') : typeof node === 'object' && node ? wordsIn((node as Made).props.children) : typeof node === 'string' || typeof node === 'number' ? String(node) : '');
/** The elements that have a property, by its value */
const by = (name: string, value: unknown): Made | undefined => made().find(({ props }) => props[name] === value);
const buttons = (text: string): Made[] => made().filter(({ type, props }) => type === 'button' && wordsIn(props.children) === text);
/** The button with the name of a segmentation in its row. The heading of the details has the same words and folds them. */
const nameButton = (name: string): Made | undefined => buttons(name).find(({ props }) => 'aria-pressed' in props);
/** A click of the mouse, which goes on to everything the element lies in until something stops it. */
function click(target: Made): void {
  if (target.props.disabled) throw new Error('This cannot be pressed now.');
  let stopped = false;
  const event = { detail: 1, stopPropagation: () => void (stopped = true), preventDefault: () => undefined };
  for (let at: Made | undefined = target; at && !stopped; at = (stand.made as Made[]).find(({ props }) => [props.children].flat(9).includes(at))) (at.props.onClick as ((e: unknown) => void) | undefined)?.(event);
}
/** Somebody else stored a version after the user had begun to edit, or deleted the segmentation. */
async function refused(how: 'changed' | 'deleted'): Promise<void> {
  await open({ tumor: filled(FIRST) });
  draw('tumor');
  if (how === 'changed') server.store('tumor', filled(THEIRS));
  else server.drop('tumor');
  await saveMasks();
  expect(useMaskEdit.getState().conflicts).toEqual({ tumor: how === 'changed' ? 2 : 'deleted' });
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  resetMaskEdits();
  resetCase();
  resetPlan();
  resetView();
  setVolumeUnit('mL');
  setOptions('brush', DEFAULTS.brush);
  stand.session = null;
});

describe('the rows of the segmentations', () => {
  it('have the name as a button that says which one is chosen', async () => {
    await open({ tumor: filled(FIRST), edema: filled(A) });
    expect([nameButton('tumor')?.props['aria-pressed'], nameButton('edema')?.props['aria-pressed']]).toEqual([true, false]);
    setView({ selectedSegmentation: 'edema' });
    expect([nameButton('tumor')?.props['aria-pressed'], nameButton('edema')?.props['aria-pressed']]).toEqual([false, true]);
    expect(nameButton('edema')!.props.type).toBe('button');
  });

  it('are chosen by one click on the name, and by one anywhere else in the row', async () => {
    await open({ tumor: filled(FIRST), edema: filled(A) });
    const chosen: (string | null)[] = [];
    const stop = useView.subscribe((s) => chosen.push(s.selectedSegmentation));
    click(nameButton('edema')!);
    expect(chosen).toEqual(['edema']);
    const volume = made().find(({ type, props }) => type === 'span' && wordsIn(props.children) === '0.39 mL')!;
    click(volume);
    expect(chosen).toEqual(['edema', 'tumor']);
    // What the buttons in the row do is not a choice.
    click(by('aria-label', 'Hide edema')!);
    expect(chosen.at(-1)).toBe('tumor');
    stop();
  });

  it('lose a segmentation that is deleted here, also when it was deleted elsewhere before', async () => {
    await open({ tumor: filled(FIRST), edema: filled(A) });
    const remove = (name: string) => (made().find(({ props }) => Array.isArray(props.items) && wordsIn((props.trigger as Made).props['aria-label']) === `Actions for ${name}`)!.props.items as { label?: string; onSelect: () => void }[]).find(({ label }) => label === 'Delete')!.onSelect();
    server.way = () => {
      throw network();
    };
    remove('tumor');
    await settle();
    expect(row('tumor')).toBeDefined();
    expect(toast.error).toHaveBeenCalledOnce();
    server.way = () => undefined;
    server.drop('tumor');
    remove('tumor');
    await settle();
    expect(row('tumor')).toBeUndefined();
    expect(useView.getState().selectedSegmentation).toBeNull();
    remove('edema');
    await settle();
    expect(server.rows.size).toBe(0);
    expect(useCase.getState().segmentations).toEqual([]);
    expect(toast.error).toHaveBeenCalledOnce();
  });
});

describe('volumes', () => {
  it('are written in the unit that was chosen, everywhere in the panel', async () => {
    await open({ tumor: filled(FIRST) });
    // 196 voxels of 2 mm³
    expect(read().match(/0\.39 mL/g)).toHaveLength(2);
    setVolumeUnit('cm³');
    expect(read().match(/0\.39 cm³/g)).toHaveLength(2);
    expect(read()).not.toContain('mL');
    server.store('tumor', filled(FIRST, A), 'Brush');
    const versions = wordsOf(markupOf(createElement(VersionList, { versions: await server.routes.versions('tumor') as never, current: 2 })));
    expect(versions).toMatch(/2 Brush .* 0\.54 cm³ 1 Created .* 0\.39 cm³/);
  });
});

describe('edits that the server refused', () => {
  it('are kept, and the panel says why and offers both ways out', async () => {
    await refused('changed');
    expect(read()).toContain('A newer version of this segmentation was stored in the meantime, by someone else or in another window. Your edits are kept here until you decide.');
    expect(by('title', 'Edits not stored')!.props.description).toBe('A newer version was stored elsewhere. Select this segmentation to keep your edits as a new one or to discard them.');
    click(buttons('Keep as new segmentation')[0]);
    await settle();
    expect(useCase.getState().segmentations.map((s) => s.name)).toEqual(['tumor', 'tumor (copy)']);
    expect(read()).not.toContain('Your edits are not stored');
  });

  it('are not said to be about a newer version when the segmentation was deleted', async () => {
    await refused('deleted');
    expect(read()).toContain('This segmentation was deleted in the meantime, or it is no longer shared with you. Your edits are kept here until you decide.');
    expect(read()).not.toContain('newer version');
    expect(by('title', 'Edits not stored')!.props.description).toContain('It was deleted elsewhere or is no longer shared with you.');
    click(buttons('Discard edits')[0]);
    await settle();
    expect(vi.mocked(confirm).mock.calls[0][0]).toMatchObject({ body: 'The segmentation was deleted elsewhere or is no longer shared with you. It leaves the list, with your edits.' });
    expect(useCase.getState().segmentations).toEqual([]);
  });

  it('can still be discarded after they were kept, when the other version could not be loaded', async () => {
    await refused('changed');
    server.way = (call) => {
      if (call === 'mask') throw network();
    };
    click(buttons('Keep as new segmentation')[0]);
    await settle();
    expect(vi.mocked(toast.success).mock.calls).toEqual([['Your version is stored as “tumor (copy)”', { description: '“tumor” still shows your edits, because the stored version could not be loaded. Discard them there to see it.' }]]);
    server.way = () => undefined;
    setView({ selectedSegmentation: 'tumor' });
    click(buttons('Discard edits')[0]);
    await settle();
    expect(same(shown('tumor'), filled(THEIRS))).toBe(true);
    expect(read()).not.toContain('Your edits are not stored');
  });

  it('are not kept and discarded at the same time', async () => {
    await refused('changed');
    let release = (): void => undefined;
    const waiting = new Promise<void>((resolve) => (release = resolve));
    server.way = () => waiting;
    click(buttons('Discard edits')[0]);
    await settle();
    expect([buttons('Keep as new segmentation')[0].props.disabled, buttons('Discard edits')[0].props.disabled]).toEqual([true, true]);
    release();
    await settle();
    expect(buttons('Discard edits')).toEqual([]);
    expect(same(shown('tumor'), filled(THEIRS))).toBe(true);
  });
});

describe('restoring a version', () => {
  it('is not called a failure when it worked and only the list of versions could not be read again', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor');
    await saveMasks();
    server.way = (call) => {
      if (call === 'versions') throw network();
    };
    (made().find(({ type }) => type === VersionList)!.props.onRestore as (version: number) => void)(1);
    await settle();
    expect(same(shown('tumor'), filled(FIRST))).toBe(true);
    expect(vi.mocked(toast.error).mock.calls).toEqual([['The versions could not be loaded', network()]]);
  });

  it('takes no stroke until its voxels are here, so that nobody ends in a conflict with himself', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor');
    await saveMasks();
    let release = (): void => undefined;
    const waiting = new Promise<void>((resolve) => (release = resolve));
    server.way = (call) => (call === 'mask' ? waiting : undefined);
    const restore = made().find(({ type }) => type === VersionList)!.props.onRestore as (version: number) => void;
    restore(1);
    await settle();
    expect(beginStroke('tumor')).toBe(false);
    expect(vi.mocked(toast.info).mock.calls).toEqual([['The mask is still loading.']]);
    // Neither a second one, which would be based on the version before.
    restore(2);
    await settle();
    expect(vi.mocked(toast.error).mock.calls).toEqual([['The version was not restored', new Error('Another version of it is still loading. Try again in a moment.')]]);
    release();
    await settle();
    expect(same(shown('tumor'), filled(FIRST))).toBe(true);
    draw('tumor');
    await saveMasks();
    expect(server.rows.get('tumor')!.version).toBe(4);
    expect(useMaskEdit.getState()).toMatchObject({ conflicts: {}, error: null });
  });
});

describe('a review', () => {
  it('says which version and which structure it is about', async () => {
    await open({ tumor: filled(FIRST) });
    const sent = vi.fn(server.routes.update);
    stand.routes = { ...server.routes, update: sent };
    click(buttons('Approve')[0]);
    await settle();
    expect(sent.mock.calls).toEqual([['tumor', { review_status: 'approved', reviewed_version: 1, reviewed_structure: 'tumor' }]]);
    expect(row('tumor')!.review_status).toBe('approved');
  });

  it('does not bring back a segmentation that left the list meanwhile', async () => {
    await open({ tumor: filled(FIRST) });
    let release = (): void => undefined;
    const waiting = new Promise<void>((resolve) => (release = resolve));
    server.way = (call, back) => (call === 'update' && back ? waiting : undefined);
    click(buttons('Reject')[0]);
    await settle();
    useCase.setState({ segmentations: [] });
    release();
    await settle();
    expect(useCase.getState().segmentations).toEqual([]);
  });
});

describe('“Only values in a range”', () => {
  const ct = { ...makeSeries(DIMS, [1, 1, 2], { id: 'ct' }), description: 'CT head', unit: 'HU', intensity: { min: -1024, max: 3071, p01: -1000, p50: 20, p99: 1200 } } as Series;
  const fields = () => ['Lowest value', 'Highest value'].map((label) => by('ariaLabel', label)!.props);

  it('takes the values of the image the mask belongs to, and says so when another one is in view', async () => {
    await open({ tumor: filled(FIRST) }, [ct]);
    setView({ tool: 'brush' });
    setOptions('brush', { limit: true });
    expect(fields()).toMatchObject([{ value: 500, min: 0, max: 1000 }, { value: 1000, min: 500, max: 1000 }]);
    expect(read()).not.toContain('the image this mask belongs to');
    // The CT is in view, the mask is still that of the T1.
    setView({ seriesId: ct.id });
    expect(fields()).toMatchObject([{ value: 500, min: 0, max: 1000 }, { value: 1000, min: 500, max: 1000 }]);
    expect(read()).toContain('Values of “T1”, the image this mask belongs to, not of the one in view.');
    expect(read()).not.toContain('HU');
  });

  it('keeps the range of each image', async () => {
    await open({ tumor: filled(FIRST) }, [ct]);
    putSegmentation(makeSegmentation('bone', ct));
    setView({ tool: 'brush' });
    setOptions('brush', { limit: true });
    (fields()[0].onChange as (value: number) => void)(650);
    (fields()[1].onChange as (value: number) => void)(750);
    expect(valueRange(series)).toEqual({ low: 650, high: 750 });
    setView({ seriesId: ct.id, selectedSegmentation: 'bone' });
    expect(fields()).toMatchObject([{ value: 20 }, { value: 1200 }]);
    expect(read()).toContain('HU');
    (fields()[0].onChange as (value: number) => void)(300);
    expect([valueRange(series), valueRange(ct)]).toEqual([{ low: 650, high: 750 }, { low: 300, high: 1200 }]);
  });
});

describe('building a surface', () => {
  it('says how the settings differ, and once for all of them how far the surface may lie from the voxels', async () => {
    await open({ tumor: filled(FIRST) });
    const options = by('label', 'Smoothing')!.props.options as { label: string; description: string }[];
    expect(options.map(({ label, description }) => `${label}: ${description}`)).toEqual(['None: Voxel steps stay visible', 'Light: Steps rounded off', 'Standard: Smoothest']);
    // 0.6 of the longest edge of voxels of 1 x 1 x 2 mm
    expect(read()).toContain('At every setting the surface stays within 1.2 mm of the voxels.');
    expect(read()).not.toMatch(/a voxel|one voxel/);
  });

  it('again is left to the owner who keeps the surface, and waits for a step that has it locked', async () => {
    const mesh = { id: 'skull', name: 'Skull', structure: 'skull', group: '', origin: 'segmentation', color: '#ffffff', opacity: 1, current_version: { id: 'skull-v1' }, reconstruction_ids: ['skull-v1'] } as unknown as Mesh;
    await open({ skull: filled(FIRST) });
    putSegmentation({ ...row('skull')!, mesh_id: mesh.id });
    const shows = (change: Partial<Mesh>, permission: Case['permission'], locked = false): void => {
      useCase.setState({ meshes: [{ ...mesh, ...change }], case: { id: 'case', region: 'cranial', permission } as Case });
      openPlan(null, useCase.getState().meshes);
      changeStage('Lock', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, locked })) }));
    };
    const off = (): unknown => buttons('Update surface')[0].props.disabled;
    shows({ owner_only: true }, 'edit');
    expect(read()).toContain(OWNER_ONLY);
    expect(off()).toBe(true);
    shows({ owner_only: true }, 'owner', true);
    expect(read()).toContain('This structure is locked in this step. Unlock it to change it.');
    expect(off()).toBe(true);
    shows({ owner_only: true }, 'owner');
    expect(read()).not.toMatch(/Only the owner|is locked/);
    expect(off()).toBe(false);
  });
});
