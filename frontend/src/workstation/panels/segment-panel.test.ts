import { createElement, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { confirm, toast } from '@/components/ui';
import type { Case, Job, Mesh, Segmentation, Series, Vec3 } from '@/lib/api/types';
import { setVolumeUnit } from '@/lib/format';
import { box, filled as fill, MaskServer, network, same } from '../masks/server.fixtures';
import { OWNER_ONLY, putSegmentation, resetCase, useCase } from '../state/case';
import { beginStroke, endStroke, paint, resetMaskEdits, saveMasks, useMaskEdit } from '../state/masks';
import { fakeSession, makeSegmentation, makeSeries } from '../state/masks.fixtures';
import { changeStage, openPlan, resetPlan, usePlan } from '../state/plan';
import { DEFAULTS, options, setOptions, valueRange } from '../state/tool-options';
import { resetView, setView, useView } from '../state/view';
import { markupOf, wordsOf } from './panel.fixtures';
import { sayFound, SegmentPanel, VersionList } from './segment-panel';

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
  setOptions('grow', DEFAULTS.grow);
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

describe('the values of an image', () => {
  const ct = { ...makeSeries(DIMS, [1, 1, 2], { id: 'ct' }), description: 'CT head', unit: 'HU', intensity: { min: -1024, max: 3071, p01: -1000, p50: 20, p99: 1200 } } as Series;
  const values = (from: string, to: string) => [from, to].map((label) => by('ariaLabel', label)!.props);

  it.each([[0, 0.0031, 5], [0, 1, 3], [7, 7, 2], [0, 10.4, 2], [-5, 15, 2], [0, 120, 1], [-100, 100, 1], [0, 201, 0], [0, 4095, 0]])('are shown as exactly as they differ: %d to %d', async (min, max, decimals) => {
    await open({ tumor: filled(FIRST) });
    useCase.setState({ series: [{ ...series, intensity: { min, max, p01: min, p50: (min + max) / 2, p99: max } }] });
    setView({ tool: 'brush' });
    setOptions('brush', { limit: true });
    for (const field of [...values('From', 'To'), ...values('Lowest value', 'Highest value')]) expect(field.decimals).toBe(decimals);
  });

  it('of a CT start the threshold at bone and contrast agent, those of other images where they did', async () => {
    await open({ tumor: filled(FIRST) }, [ct]);
    expect(values('From', 'To')).toMatchObject([{ value: 500 }, { value: 1000 }]);
    putSegmentation(makeSegmentation('bone', ct));
    setView({ seriesId: ct.id, selectedSegmentation: 'bone' });
    expect(values('From', 'To')).toMatchObject([{ value: 150 }, { value: 3071 }]);
  });

  it('of a CT have a tolerance for region growing in HU, kept apart from the one in percent', async () => {
    await open({ tumor: filled(FIRST) }, [ct]);
    putSegmentation(makeSegmentation('bone', ct));
    setView({ tool: 'grow' });
    const tolerance = () => {
      const { value, step, format, onChange } = by('label', 'Tolerance')!.props as { value: number; step: number; format: (v: number) => string; onChange: (v: number) => void };
      return { said: format(value), step, onChange };
    };
    expect(tolerance().said).toBe('± 12%');
    tolerance().onChange(0.2);
    setView({ seriesId: ct.id, selectedSegmentation: 'bone' });
    expect(tolerance()).toMatchObject({ said: '± 50 HU', step: 5 });
    tolerance().onChange(35);
    expect(tolerance().said).toBe('± 35 HU');
    setView({ selectedSegmentation: 'tumor' });
    expect(tolerance().said).toBe('± 20%');
    expect(options().grow).toMatchObject({ tolerance: 0.2, toleranceHu: 35 });
  });
});

describe('the end of an automatic segmentation', () => {
  const ended = (segmentation_ids: string[], skipped: { structure: string; reason: string }[]): void => sayFound({ status: 'done', result: { segmentation_ids, mesh_ids: [], skipped } } as unknown as Job);
  beforeEach(() => useCase.setState({ structures: [{ key: 'tumor', label: 'Tumor' }, { key: 'edema', label: 'Edema' }, { key: 'skull', label: 'Skull' }] as never }));

  it('is a success when everything was found', () => {
    ended(['a', 'b'], []);
    expect(vi.mocked(toast.success).mock.calls).toEqual([['Automatic segmentation is ready', { description: 'Compare every structure with the images before you use it.' }]]);
    expect(toast.warn).not.toHaveBeenCalled();
  });

  it('is a warning that names what was left out and why, and each reason once', () => {
    ended(['a'], [{ structure: 'tumor', reason: 'Nothing enhances.' }, { structure: 'skull', reason: 'The head is cut off.' }, { structure: 'edema', reason: 'Nothing enhances.' }]);
    expect(toast.success).not.toHaveBeenCalled();
    expect(vi.mocked(toast.warn).mock.calls).toEqual([['1 structure segmented', {
      description: '3 structures were left out. Tumor, Edema: Nothing enhances. Skull: The head is cut off. Compare every structure with the images before you use it.', durationMs: 0,
    }]]);
  });

  it('is no success when nothing was found', () => {
    ended([], [{ structure: 'tumor', reason: 'The model gave no result. It ran out of memory.' }]);
    ended([], []);
    expect(toast.success).not.toHaveBeenCalled();
    expect(vi.mocked(toast.warn).mock.calls).toEqual([
      ['Nothing could be segmented', { description: 'Tumor: The model gave no result. It ran out of memory.', durationMs: 0 }],
      ['Nothing could be segmented', { description: 'The server gave no reason.', durationMs: 0 }],
    ]);
  });
});

describe('combining with another mask', () => {
  const apart = [{ code: 'unregistered', severity: 'warning', message: 'Not aligned.' }] as Series['warnings'];
  /** A tumor on the first series, and a mask on each of the others */
  async function openWith(...others: { id: string; sequence: string; warnings: Series['warnings'] }[]): Promise<void> {
    await open({ tumor: filled(FIRST), second: filled(FIRST) });
    const made = others.map((other) => ({ ...makeSeries([20, 20, 10], [1, 1, 2], { id: other.id }), ...other }) as Series);
    useCase.setState((c) => ({ series: [...c.series, ...made], segmentations: [...c.segmentations, ...made.map((s) => makeSegmentation(`mask on ${s.id}`, s, { voxel_count: 1 }))] }));
  }
  const offered = () => [(by('ariaLabel', 'Other mask')?.props.options as { label: string }[] | undefined)?.map(({ label }) => label), /Masks on [^.]*\./.exec(read())?.[0] ?? null];

  it('offers the masks of all series that are aligned, and says which ones it leaves out', async () => {
    await openWith({ id: 'b', sequence: 'FLAIR', warnings: [] }, { id: 'c', sequence: 'T2', warnings: apart });
    read();
    expect(offered()).toEqual([['second', 'mask on b (FLAIR)'], 'Masks on T2 are not offered, because T2 is not aligned with the reference series.']);
  });

  it('keeps to the series of the mask while that one is not aligned', async () => {
    await openWith({ id: 'b', sequence: 'FLAIR', warnings: [] }, { id: 'c', sequence: 'CT', warnings: [] });
    useCase.setState((c) => ({ series: c.series.map((s) => (s.sequence === 'T1' ? { ...s, warnings: apart } : s)) }));
    read();
    expect(offered()).toEqual([['second'], 'Masks on FLAIR and CT are not offered, because T1 is not aligned with the reference series.']);
  });
});

it('keeps or removes the part at the crosshair', async () => {
  await open({ tumor: filled(FIRST, box([18, 14, 6], [20, 16, 8])) });
  vi.spyOn(session.geometry, 'editMask');
  setView({ cursor: [19, 15, 7] });
  read();
  for (const [label, remove] of [['Keep the part at the crosshair', false], ['Remove the part at the crosshair', true]] as const) {
    click(by('aria-label', label)!);
    await vi.waitFor(() => expect(session.geometry.editMask).toHaveBeenLastCalledWith(expect.anything(), DIMS, expect.anything(), expect.objectContaining({ kind: 'component-at', remove })));
  }
});

describe('building a surface', () => {
  it('again is called what it does to the surface that is there', async () => {
    await open({ tumor: filled(FIRST) });
    const offered = () => {
      const text = read();
      return [/(The surface [^.]*|No surface [^.]*|The mask was [^.]*)\./.exec(text)![1], ['Build surface', 'Update surface', 'Build again', 'Build again without corrections'].filter((label) => buttons(label).length)];
    };
    const is = (change: Partial<Segmentation>, current: object = { id: 'v1', quality: {} }): void => useCase.setState((c) => ({
      segmentations: c.segmentations.map((s) => ({ ...s, ...change })),
      meshes: [{ id: 'm', segmentation_id: 'tumor', plan_id: null, origin: 'imaging', original_version: { id: 'v1' }, current_version: current }] as never,
    }));
    expect(offered()).toEqual(['No surface has been made from this mask', ['Build surface']]);
    is({ mesh_id: 'm' });
    // With another smoothing it gives another surface.
    expect(offered()).toEqual(['The surface matches this mask', ['Build again']]);
    is({}, { id: 'v2', quality: { mean_deviation_mm: 0.4 } });
    expect(offered()).toEqual(['The surface was made from this mask and corrected by hand since', ['Build again without corrections']]);
    is({}, { id: 'v3', quality: { built_from: { segmentation_version: 1 } } });
    expect(offered()).toEqual(['The surface matches this mask', ['Build again']]);
    // A correction that the plan has made and the case has not heard of yet
    usePlan.setState((p) => ({ document: { ...p.document, corrected: { m: 'local-1' } } }));
    expect(offered()[1]).toEqual(['Build again without corrections']);
    // The one that was built was chosen again in the list of versions: first the case has not heard of it, then it has it.
    usePlan.setState((p) => ({ document: { ...p.document, corrected: { m: 'v1' } } }));
    for (const id of ['v2', 'v1']) {
      is({}, { id, quality: {} });
      expect(offered()).toEqual(['The surface matches this mask', ['Build again']]);
    }
    resetPlan();
    is({ mesh_outdated: true }, { id: 'v2', quality: {} });
    expect(offered()).toEqual(['The mask was changed, or its series was moved, after the surface was made', ['Update surface']]);
  });

  it('says how the settings differ, and once for all of them how far the surface may lie from the voxels', async () => {
    await open({ tumor: filled(FIRST) });
    const options = by('label', 'Smoothing')!.props.options as { label: string; description: string }[];
    expect(options.map(({ label, description }) => `${label}: ${description}`)).toEqual(['None: Voxel steps stay visible', 'Light: Steps rounded off', 'Standard: Smoothest']);
    // 0.6 of the longest edge of voxels of 1 x 1 x 2 mm
    expect(read()).toContain('At every setting the surface stays within 1.2 mm of the voxels.');
    expect(read()).not.toMatch(/a voxel|one voxel/);
  });

  it('again is left to the owner who keeps the surface, and waits for a step that has it locked', async () => {
    const mesh = { id: 'skull', name: 'Skull', structure: 'skull', group: '', origin: 'segmentation', color: '#ffffff', opacity: 1, current_version: { id: 'skull-v1', quality: { built_from: { segmentation_version: 1 } } }, left_behind_ids: [], reconstruction_ids: ['skull-v1'] } as unknown as Mesh;
    await open({ skull: filled(FIRST) });
    putSegmentation({ ...row('skull')!, mesh_id: mesh.id });
    const shows = (change: Partial<Mesh>, permission: Case['permission'], locked = false): void => {
      useCase.setState({ meshes: [{ ...mesh, ...change }], case: { id: 'case', region: 'cranial', permission } as Case });
      openPlan(null, useCase.getState().meshes);
      changeStage('Lock', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, locked })) }));
    };
    const off = (): unknown => buttons('Build again')[0].props.disabled;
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
