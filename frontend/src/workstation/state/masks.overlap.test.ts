/**
 * Strokes, whole-mask operations, restored versions, saving, refreshed lists, discarding and keeping
 * edits overlap in time. The real workspace, mask store and editing state run here against a server
 * that answers when the test says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import { ApiError } from '@/lib/api/client';
import type { Segmentation, Series, Vec3 } from '@/lib/api/types';
import { connect } from '@/lib/geometry/rpc';
import type { Box } from '../engine/mask-volume';
import { box, count, filled as fill, MaskServer, network, same } from '../masks/server.fixtures';
import type { MaskStore } from '../session';
import { putSegmentation, refreshImagery, useCase } from './case';
import { maskHistory, useMaskHistory } from './history';
import {
  beginStroke, describeSegmentation, discardMaskEdits, dropSegmentation, editsNotStored, endStroke, hasUnsavedMasks, keepMaskAsNew, liveVolumeMl, maskReady, paint, restoreMaskVersion, runMaskOperation, saveMasks, useMaskEdit,
} from './masks';
import { fakeSession, makeSegmentation, makeSeries } from './masks.fixtures';
import { useBusy } from './operations';
import { setView, view } from './view';
import { openWorkspace } from './workspace';

const stand = vi.hoisted(() => ({ session: null as unknown, loaded: null as null | { case: unknown; series: unknown }, server: null as null | { routes: Record<string, (...args: never[]) => unknown> }, meshes: null as null | Promise<void>, surface: null as null | (() => unknown) }));
vi.mock('@/components/ui', async (original) => ({ ...(await original<typeof import('@/components/ui')>()), toast: { info: vi.fn(), success: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
vi.mock('@/lib/api/client', async (original) => {
  const groups: Record<string, Record<string, unknown>> = {
    cases: { workspace: async () => ({}), saveWorkspace: async () => undefined, get: async () => stand.loaded!.case },
    series: { list: async () => stand.loaded!.series, registrations: async () => [] },
    meshes: { list: async () => (await stand.meshes, []), get: async () => stand.surface?.() ?? Promise.reject(new Error('This test has no surface.')) },
    tractograms: { list: async () => [] },
  };
  const group = (name: string) => new Proxy({}, {
    get: (_target, call) => (name === 'segmentations' ? stand.server!.routes[String(call)] : groups[name]?.[String(call)]) ?? (() => Promise.reject(new Error(`This test has no answer for ${name}.${String(call)}.`))),
  });
  return { ...(await original<typeof import('@/lib/api/client')>()), api: new Proxy({}, { get: (_target, name) => group(String(name)) }) };
});
vi.mock('../session', async (original) => ({
  ...(await original<typeof import('../session')>()),
  openSession: () => stand.session,
  closeSession: () => void (stand.session = null),
  session: () => stand.session,
  hasSession: () => stand.session !== null,
}));
vi.mock('./case', async (original) => {
  const real = await original<typeof import('./case')>();
  return { ...real, loadCase: () => Promise.resolve(real.useCase.setState(stand.loaded as never)) };
});
// A page that listens to nothing; timers are those of the test.
const page = { addEventListener: () => undefined, removeEventListener: () => undefined };
vi.stubGlobal('document', { ...page, visibilityState: 'visible' });
vi.stubGlobal('requestAnimationFrame', (draw: () => void) => setTimeout(draw, 16));
vi.stubGlobal('window', Object.assign(Object.create(globalThis) as object, page, { history: { state: null }, location: { href: 'https://neuroptra.test/cases/case/workstation' } }));

const DIMS: Vec3 = [24, 20, 12];
const filled = (...boxes: Box[]): Uint8Array => fill(DIMS, ...boxes);
/** What the mask holds at first, the edits of the user, and what another person stores */
const FIRST = box([3, 3, 2], [10, 10, 6]);
const A = box([2, 2, 3], [8, 8, 5]);
const B = box([12, 4, 6], [18, 10, 8]);
const C = box([20, 14, 9], [23, 18, 11]);
const THEIRS = box([4, 4, 3], [16, 12, 5]);

let server: MaskServer;
let series: Series;
let session: ReturnType<typeof fakeSession>;
let masks: MaskStore;
let close: () => Promise<void>;
const row = (id: string): Segmentation | undefined => useCase.getState().segmentations.find((s) => s.id === id);
const shown = (id: string): Uint8Array => masks.volumes.get(series.id)!.read(id);
const edits = () => useMaskEdit.getState();
/** Lets everything finish that waits for no timer. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};
const later = async (seconds: number): Promise<void> => {
  await vi.advanceTimersByTimeAsync(seconds * 1000);
  await settle();
};
const said = (kind: 'info' | 'success' | 'error' | 'warn'): string[] =>
  vi.mocked(toast[kind]).mock.calls.map(([title, more]) => [title, more instanceof Error ? more.message : (more as { description?: string } | undefined)?.description].filter(Boolean).join(' | '));

/** Opens a workstation with segmentations; the first one is selected. */
async function open(masksAtFirst: Record<string, Uint8Array>): Promise<void> {
  series = makeSeries(DIMS, [1, 1, 2]);
  server = new MaskServer(series);
  const quiet = { subscribe: () => () => undefined };
  session = Object.assign(fakeSession(), { meshes: { ...quiet, release: () => undefined }, graphics: quiet });
  Object.assign(session.images, quiet, { forget: () => undefined, place: () => undefined });
  ({ masks } = session);
  stand.session = session;
  stand.server = server as never;
  stand.meshes = null;
  stand.surface = null;
  const segmentations = Object.entries(masksAtFirst).map(([id, mask]) => server.add(makeSegmentation(id, series), mask));
  stand.loaded = { status: 'ready', readOnly: false, case: { id: 'case', region: 'cranial', reference_series_id: series.id }, series: [series], segmentations } as never;
  close = await openWorkspace('case', null, 'editor', new AbortController().signal);
  // Otherwise nothing below is connected, and this says why.
  expect(useCase.getState()).toMatchObject({ status: 'ready', error: null });
  setView({ selectedSegmentation: segmentations[0]?.id ?? null, hiddenMasks: {} });
  await settle();
}
function draw(id: string, where: Box, label = 'Brush'): void {
  expect(beginStroke(id)).toBe(true);
  paint(where, true, () => true);
  endStroke(label);
}
/** Holds back one answer of the server until the returned function is called. */
function hold(call: Parameters<MaskServer['way']>[0]): () => void {
  let release = (): void => undefined;
  const waiting = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  server.way = (name, back) => {
    if (name !== call || !back || held) return undefined;
    held = true;
    return waiting;
  };
  return release;
}
/** From now on some requests fail, before they arrive or on the way back. */
const failing = (calls: string[], back = false): void => {
  server.way = (name, answer) => {
    if (calls.includes(name) && answer === back) throw network();
  };
};
const works = (): void => {
  server.way = () => undefined;
};

beforeEach(() => {
  vi.useFakeTimers();
  for (const kind of ['info', 'success', 'error', 'warn'] as const) vi.mocked(toast[kind]).mockClear();
});
afterEach(async () => {
  works();
  await close();
  await settle();
  // Whatever a test did: no upload is based on a version that no server knows.
  expect(server.uploads.filter(({ base }) => !(base >= 1))).toEqual([]);
  vi.useRealTimers();
});

describe('after “Discard edits”', () => {
  it('a mask that is still empty on the server is empty again, and later strokes are stored', async () => {
    await open({ tumor: filled() });
    draw('tumor', A);
    failing(['saveMask']);
    await saveMasks();
    works();
    await discardMaskEdits('tumor');
    expect(count(shown('tumor'))).toBe(0);
    expect(liveVolumeMl(row('tumor')!)).toBe(0);
    expect(edits()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
    draw('tumor', B);
    await later(10);
    expect(same(server.current('tumor'), filled(B))).toBe(true);
    expect(edits()).toMatchObject({ unsaved: {}, error: null });
  });

  it('nothing is drawn on the voxels that are about to go, and strokes on the new ones are stored', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    server.store('tumor', filled(THEIRS));
    await saveMasks();
    expect(edits().conflicts).toEqual({ tumor: 2 });
    const release = hold('mask');
    const discarded = discardMaskEdits('tumor');
    await settle();
    // The edits stay on screen until the stored version is here. It would take a stroke with it.
    expect(same(shown('tumor'), filled(FIRST, A))).toBe(true);
    expect(beginStroke('tumor')).toBe(false);
    expect(said('info')).toEqual(['The mask is still loading.']);
    // Neither are they sent meanwhile.
    await later(120);
    expect(server.uploads).toHaveLength(1);
    release();
    await discarded;
    expect(same(shown('tumor'), filled(THEIRS))).toBe(true);
    draw('tumor', C);
    await later(10);
    expect(same(server.current('tumor'), filled(THEIRS, C))).toBe(true);
    expect(edits()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
  });

  it('nothing has changed when the stored version cannot be loaded, and the choice is still there', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    server.store('tumor', filled(THEIRS));
    await saveMasks();
    failing(['mask']);
    await expect(discardMaskEdits('tumor')).rejects.toThrow(/cannot be reached/);
    expect(same(shown('tumor'), filled(FIRST, A))).toBe(true);
    expect(masks.loadedVersion('tumor')).toBe(1);
    expect(edits()).toMatchObject({ unsaved: { tumor: true }, conflicts: { tumor: 2 }, replacing: {} });
    works();
    draw('tumor', C);
    await keepMaskAsNew('tumor');
    const copy = view().selectedSegmentation!;
    expect(same(server.current(copy), filled(FIRST, A, C))).toBe(true);
    expect(same(shown('tumor'), filled(THEIRS))).toBe(true);
  });

  it('says that the edits were stored when saving them got through in the meantime', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    failing(['saveMask']);
    await saveMasks();
    works();
    // The question is open for a while, and storing is tried again by itself.
    await later(5);
    expect(server.rows.get('tumor')!.version).toBe(2);
    await discardMaskEdits('tumor');
    expect(said('info')).toEqual(['Your edits to “tumor” were stored in the meantime | Restore an earlier version to go back.']);
    expect(same(shown('tumor'), filled(FIRST, A))).toBe(true);
    // The same when they are on their way at that moment,
    draw('tumor', B);
    const release = hold('saveMask');
    void saveMasks();
    await settle();
    const discarded = discardMaskEdits('tumor');
    await settle();
    release();
    await discarded;
    expect(said('info')).toHaveLength(2);
    expect(same(server.current('tumor'), filled(FIRST, A, B))).toBe(true);
    // or when only the answer was lost.
    draw('tumor', C);
    failing(['saveMask'], true);
    await saveMasks();
    works();
    await discardMaskEdits('tumor');
    expect(said('info').at(-1)).toBe('Your edits to “tumor” had been stored already | Restore an earlier version to go back.');
    expect(same(shown('tumor'), filled(FIRST, A, B, C))).toBe(true);
    expect(masks.loadedVersion('tumor')).toBe(4);
    expect(edits()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
  });
});

describe('“Discard edits” after a part of them was stored', () => {
  it.each([
    ['is on its way', false],
    ['gets through while the question is open', true],
  ])('says so when an upload of the earlier ones %s', async (_when, asked) => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    failing(['saveMask']);
    await saveMasks();
    const release = hold('saveMask');
    // It is tried again by itself, and the user goes on drawing.
    await later(5);
    draw('tumor', B);
    expect(edits()).toMatchObject({ unsaved: { tumor: true }, failure: 'The server cannot be reached. Check the connection.' });
    const seen = masks.loadedVersion('tumor')!;
    if (asked) {
      release();
      await settle();
      expect([seen, masks.loadedVersion('tumor')]).toEqual([1, 2]);
    }
    const discarded = asked ? discardMaskEdits('tumor', seen) : discardMaskEdits('tumor');
    await settle();
    release();
    await discarded;
    expect(same(shown('tumor'), filled(FIRST, A))).toBe(true);
    expect(said('info')).toEqual(['Some of your edits to “tumor” had been stored already | The later ones were discarded. Restore an earlier version to go back.']);
    expect(edits()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
  });

  it('says so when the answer to storing the earlier ones was lost', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    failing(['saveMask'], true);
    await saveMasks();
    draw('tumor', B);
    failing(['saveMask']);
    await saveMasks();
    works();
    await discardMaskEdits('tumor');
    expect(same(shown('tumor'), filled(FIRST, A))).toBe(true);
    expect(said('info')).toEqual(['Some of your edits to “tumor” had been stored already | The later ones were discarded. Restore an earlier version to go back.']);
  });
});

describe('a whole-mask operation', () => {
  /** Lets the operation of the test run until the returned function is called. It sets one more voxel. */
  function slowly(): () => void {
    let release = (): void => undefined;
    session.geometry.editMask = async (mask) => {
      await new Promise<void>((resolve) => (release = resolve));
      return Uint8Array.from(mask, (v, i) => (i === 0 ? 1 : v));
    };
    return () => release();
  }
  const smooth = () => runMaskOperation('Smooth', { kind: 'smooth', sigmaMm: 1 });

  it('does not wipe out a stroke that was drawn while it ran', async () => {
    await open({ tumor: filled(FIRST) });
    const finish = slowly();
    const running = smooth();
    await settle();
    draw('tumor', B);
    finish();
    await running;
    expect(same(shown('tumor'), filled(FIRST, B))).toBe(true);
    expect(said('warn')).toEqual(['Not applied: the mask was changed while the operation ran | Run “Smooth” again on the mask as it is now.']);
    expect(said('success')).toEqual([]);
    expect(useMaskHistory.getState().undo).toBe('Brush');
    await later(10);
    expect(same(server.current('tumor'), filled(FIRST, B))).toBe(true);
  });

  it('does not replace a version that was restored while it ran', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    await saveMasks();
    const finish = slowly();
    const running = smooth();
    await settle();
    await restoreMaskVersion('tumor', 1);
    finish();
    await running;
    expect(same(shown('tumor'), filled(FIRST))).toBe(true);
    expect(said('warn')).toHaveLength(1);
    await later(10);
    expect(same(server.current('tumor'), filled(FIRST))).toBe(true);
  });

  it('is applied when nothing happened meanwhile, also when an upload ended', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    const finish = slowly();
    const running = smooth();
    await saveMasks();
    finish();
    await running;
    expect(said('success')).toEqual(['Smooth: less than 0.01 mL added']);
    await later(10);
    expect(same(server.current('tumor'), filled(FIRST, A, box([0, 0, 0], [1, 1, 1])))).toBe(true);
  });

  it('ends quietly when the segmentation is gone or the workstation closed', async () => {
    await open({ tumor: filled(FIRST), edema: filled(B) });
    let finish = slowly();
    let running = smooth();
    await settle();
    server.drop('tumor');
    await refreshImagery();
    finish();
    await running;
    expect(said('info')).toEqual(['Not applied: “tumor” was deleted while the operation ran']);
    setView({ selectedSegmentation: 'edema' });
    await settle();
    finish = slowly();
    running = smooth();
    await settle();
    // It ends too late for the workstation, which does not wait for ever.
    const closed = close();
    await later(60);
    await closed;
    finish();
    await running;
    expect([said('warn'), said('error'), said('success')]).toEqual([[], [], []]);
  });

  it('can be stopped like every other calculation, and changes nothing then', async () => {
    await open({ tumor: filled(FIRST) });
    /** An engine that does not come to an end by itself */
    const engine = () => connect<typeof session.geometry>(() => ({ postMessage: () => undefined, terminate: () => undefined, addEventListener: () => undefined }));
    session.geometry = engine();
    let running = smooth();
    await settle();
    useBusy.getState().stop!();
    await running;
    expect(said('info')).toEqual(['Smooth was stopped | Nothing was changed.']);
    expect(same(shown('tumor'), filled(FIRST))).toBe(true);
    expect(edits().unsaved).toEqual({});
    // Closing the workstation stops it, too.
    running = smooth();
    await settle();
    const closed = close();
    await later(1);
    await closed;
    await running;
    expect(stand.session).toBeNull();
    expect(server.uploads).toEqual([]);
  });
});

describe('a list of the case that comes late', () => {
  it('does not bring back the version before the last save', async () => {
    await open({ tumor: filled(FIRST) });
    let surfaces = (): void => undefined;
    stand.meshes = new Promise<void>((resolve) => (surfaces = resolve));
    draw('tumor', A);
    // The segmentations are read before the mask is stored, the surfaces take longer.
    const refreshed = refreshImagery();
    await settle();
    await saveMasks();
    surfaces();
    await refreshed;
    await settle();
    expect(row('tumor')!.version).toBe(2);
    expect(same(shown('tumor'), filled(FIRST, A))).toBe(true);
    expect(useMaskHistory.getState().undo).toBe('Brush');
    draw('tumor', B);
    await later(10);
    expect(same(server.current('tumor'), filled(FIRST, A, B))).toBe(true);
    expect(edits()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
  });

  it('does not bring back a copy for edits that was removed meanwhile', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    server.store('tumor', filled(THEIRS));
    await saveMasks();
    let fail = (): void => undefined;
    const waiting = new Promise<void>((resolve) => (fail = resolve));
    server.way = async (name, back) => {
      if (name !== 'saveMask' || back) return;
      await waiting;
      throw network();
    };
    const kept = keepMaskAsNew('tumor');
    await settle();
    let surfaces = (): void => undefined;
    stand.meshes = new Promise<void>((resolve) => (surfaces = resolve));
    // The segmentations are read while the copy is there.
    const refreshed = refreshImagery();
    await settle();
    fail();
    await kept;
    expect([...server.rows.keys()]).toEqual(['tumor']);
    surfaces();
    await refreshed;
    expect(useCase.getState().segmentations.map((s) => s.id)).toEqual(['tumor']);
  });

  it('says nothing about a newer version while a save is on its way, and loads that one afterwards', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    const release = hold('saveMask');
    const saved = saveMasks();
    await settle();
    // The upload was stored, its answer is on the way, and another person stores the next version.
    server.store('tumor', filled(THEIRS));
    await refreshImagery();
    await settle();
    release();
    await saved;
    await settle();
    expect(row('tumor')!.version).toBe(3);
    expect(masks.loadedVersion('tumor')).toBe(3);
    expect(same(shown('tumor'), filled(THEIRS))).toBe(true);
    expect(server.history.get('tumor')!.some(({ mask }) => same(mask, filled(FIRST, A)))).toBe(true);
    expect(maskReady('tumor')).toBe(true);
  });
});

describe('a mask that somebody else has emptied', () => {
  it('is empty on the slices at once, also when it is not the one that is chosen', async () => {
    await open({ tumor: filled(FIRST), edema: filled(THEIRS) });
    expect(same(shown('edema'), filled(THEIRS))).toBe(true);
    server.store('edema', filled());
    await refreshImagery();
    await settle();
    expect([view().selectedSegmentation, row('edema')!.voxel_count, count(shown('edema')), masks.loadedVersion('edema')]).toEqual(['tumor', 0, 0, 2]);
    expect(same(shown('tumor'), filled(FIRST))).toBe(true);
  });

  it('does not appear when its earlier version arrives late', async () => {
    await open({ tumor: filled(FIRST) });
    const release = hold('mask');
    putSegmentation(server.add(makeSegmentation('edema', series), filled(THEIRS)));
    await settle();
    server.store('edema', filled());
    await refreshImagery();
    release();
    await settle();
    expect([count(shown('edema')), masks.loadedVersion('edema')]).toEqual([0, 2]);
  });

  it('takes no place on the image when it was never loaded', async () => {
    await open({ tumor: filled(FIRST), edema: filled() });
    expect([row('edema')!.voxel_count, masks.volumes.get(series.id)!.has('edema')]).toEqual([0, false]);
  });
});

describe('edits to a segmentation that was deleted elsewhere', () => {
  it('stay with the choice what to do with them, and can be kept as a new segmentation', async () => {
    await open({ tumor: filled(FIRST), edema: filled(B) });
    putSegmentation({ ...row('tumor')!, method: 'automated' });
    draw('tumor', A);
    server.drop('tumor');
    await refreshImagery();
    expect(useCase.getState().segmentations.map((s) => s.id)).toEqual(['edema', 'tumor']);
    expect(same(shown('tumor'), filled(FIRST, A))).toBe(true);
    await saveMasks();
    expect(edits()).toMatchObject({ unsaved: { tumor: true }, conflicts: { tumor: 'deleted' } });
    expect(edits().error).toMatch(/^“tumor” was deleted elsewhere or is no longer shared with you/);
    expect(editsNotStored('tumor')).toMatch(/deleted elsewhere/);
    expect(said('warn')).toEqual([]);
    await keepMaskAsNew('tumor');
    await settle();
    // The new one says what it was made from: the server counts it as drawn by hand.
    expect(useCase.getState().segmentations.map((s) => s.name)).toEqual(['edema', 'tumor (automated, edited)']);
    const kept = view().selectedSegmentation!;
    expect(same(server.current(kept), filled(FIRST, A))).toBe(true);
    expect(server.history.get(kept)!.at(-1)!.note).toBe('Edits to “tumor” (automated), which was deleted before they were stored');
    expect(edits()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
    expect(said('success')).toEqual(['Your version is stored as “tumor (automated, edited)” | “tumor” was deleted elsewhere and is no longer in the list.']);
  });

  it.each([
    ['tells the server what it was made from', null, 'automated', ['Only the enhancing part was found.']],
    ['is made all the same when the server refuses that', new ApiError(422, 'validation_error', 'This case has no such segmentation.'), 'manual', []],
    ['is made all the same when the server does not find that', new ApiError(404, 'not_found', 'This segmentation does not exist, or it is not shared with you.'), 'manual', []],
  ])('are kept in one that %s', async (_what, unknown, method, limitations) => {
    await open({ tumor: filled(FIRST), edema: filled(B) });
    server.rows.set('tumor', { ...server.rows.get('tumor')!, method: 'automated', limitations: ['Only the enhancing part was found.'] });
    putSegmentation(server.rows.get('tumor')!);
    draw('tumor', A);
    server.drop('tumor');
    server.unknownOrigin = unknown;
    await saveMasks();
    await keepMaskAsNew('tumor');
    await settle();
    const kept = view().selectedSegmentation!;
    expect(row(kept)).toMatchObject({ name: 'tumor (automated, edited)', method, limitations });
    expect(same(server.current(kept), filled(FIRST, A))).toBe(true);
    expect([...server.rows.keys()]).toEqual(['edema', kept]);
    expect(edits()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
  });

  it('go when the user discards them', async () => {
    await open({ tumor: filled(FIRST), edema: filled(B) });
    draw('tumor', A);
    server.drop('tumor');
    await saveMasks();
    await discardMaskEdits('tumor');
    expect(useCase.getState().segmentations.map((s) => s.id)).toEqual(['edema']);
    expect(said('info')).toEqual(['“tumor” was deleted elsewhere and is no longer in the list']);
    expect(said('warn')).toEqual([]);
    expect(hasUnsavedMasks()).toBe(false);
  });

  it('are named as gone when their image is deleted', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    server.drop('tumor');
    stand.loaded!.series = [];
    await refreshImagery();
    expect(useCase.getState().segmentations).toEqual([]);
    expect(said('warn')).toEqual(['“tumor” was deleted elsewhere | Your edits to it that were not stored yet are gone with it.']);
  });
});

describe('uploads without an answer', () => {
  it('are recognized as the user’s own, however many followed', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    // The first one is stored and its answer lost; the next one never arrives.
    failing(['saveMask'], true);
    await saveMasks();
    draw('tumor', B);
    failing(['saveMask']);
    await saveMasks();
    expect(server.rows.get('tumor')!.version).toBe(2);
    works();
    draw('tumor', C);
    await saveMasks();
    expect(edits()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
    expect(same(server.current('tumor'), filled(FIRST, A, B, C))).toBe(true);
    expect(masks.loadedVersion('tumor')).toBe(3);
  });
});

describe('“Keep as new segmentation”', () => {
  const conflict = async (): Promise<void> => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    server.store('tumor', filled(THEIRS));
    await saveMasks();
    expect(edits().conflicts).toEqual({ tumor: 2 });
  };
  const names = () => [...server.rows.values()].map((s) => s.name);

  it('names a copy that was left without the edits, and a second try goes on with it', async () => {
    await conflict();
    failing(['saveMask', 'remove']);
    await keepMaskAsNew('tumor');
    expect(names()).toEqual(['tumor', 'tumor (copy)']);
    expect(said('error')).toEqual(['Your edits were not stored as a new segmentation. They are still here | The server cannot be reached. Check the connection. “tumor (copy)” was made for them and is still in the case, without them.']);
    works();
    await keepMaskAsNew('tumor');
    expect(names()).toEqual(['tumor', 'tumor (copy)']);
    expect(same(server.current(view().selectedSegmentation!), filled(FIRST, A))).toBe(true);
    expect(same(shown('tumor'), filled(THEIRS))).toBe(true);
  });

  it('leaves no copy behind when the edits are discarded instead', async () => {
    await conflict();
    failing(['saveMask', 'remove']);
    await keepMaskAsNew('tumor');
    works();
    await discardMaskEdits('tumor');
    expect(names()).toEqual(['tumor']);
    expect(same(shown('tumor'), filled(THEIRS))).toBe(true);
  });

  it('leaves the edits and the choice in the original when its stored version cannot be loaded', async () => {
    await conflict();
    failing(['mask']);
    await keepMaskAsNew('tumor');
    expect(said('success')).toEqual(['Your version is stored as “tumor (copy)” | “tumor” still shows your edits, because the stored version could not be loaded. Discard them there to see it.']);
    expect(edits()).toMatchObject({ unsaved: { tumor: true }, conflicts: { tumor: 2 }, keeping: {}, replacing: {} });
    works();
    await discardMaskEdits('tumor');
    expect(same(shown('tumor'), filled(THEIRS))).toBe(true);
    draw('tumor', C);
    await later(10);
    expect(same(server.current('tumor'), filled(THEIRS, C))).toBe(true);
    // The copy with the edits stays.
    expect(names()).toEqual(['tumor', 'tumor (copy)']);
  });

  /** A copy without the edits stays behind after an attempt that failed, and the refreshed list shows it. Returns its id. */
  const leftCopy = async (): Promise<string> => {
    await conflict();
    failing(['saveMask', 'remove']);
    await keepMaskAsNew('tumor');
    works();
    await refreshImagery();
    await settle();
    for (const kind of ['info', 'success', 'error', 'warn'] as const) vi.mocked(toast[kind]).mockClear();
    return useCase.getState().segmentations.find((s) => s.name === 'tumor (copy)')!.id;
  };
  const listed = () => useCase.getState().segmentations.map((s) => s.name);

  it('takes a copy that is removed out of the list as well', async () => {
    await leftCopy();
    expect(listed()).toEqual(['tumor', 'tumor (copy)']);
    await discardMaskEdits('tumor');
    expect([names(), listed()]).toEqual([['tumor'], ['tumor']]);
    // The same when the list was refreshed between making the copy and the failure.
    draw('tumor', A);
    server.store('tumor', filled(FIRST));
    await saveMasks();
    let fail = (): void => undefined;
    const waiting = new Promise<void>((resolve) => (fail = resolve));
    server.way = async (name, back) => {
      if (name !== 'saveMask' || back) return;
      await waiting;
      throw network();
    };
    const kept = keepMaskAsNew('tumor');
    await settle();
    await refreshImagery();
    expect(listed()).toEqual(['tumor', 'tumor (copy)']);
    fail();
    await kept;
    expect([names(), listed()]).toEqual([['tumor'], ['tumor']]);
    expect(said('error')).toEqual(['Your edits were not stored as a new segmentation. They are still here | The server cannot be reached. Check the connection.']);
  });

  it.each<[string, (copy: string) => unknown, Uint8Array]>([
    ['drew in it', (copy) => (draw(copy, C), later(10)), filled(THEIRS, C)],
    ['drew in it a moment ago', (copy) => draw(copy, C), filled(THEIRS, C)],
    ['gave it another name', (copy) => describeSegmentation(copy, { name: 'Edema' }), filled(THEIRS)],
    ['approved it', (copy) => server.routes.update(copy, { review_status: 'approved' }), filled(THEIRS)],
    ['built a surface from it', (copy) => server.routes.update(copy, { mesh_id: 'surface' }), filled(THEIRS)],
  ])('leaves a copy alone when somebody %s', async (_what, work, holds) => {
    const copy = await leftCopy();
    setView({ selectedSegmentation: copy });
    await settle();
    await work(copy);
    setView({ selectedSegmentation: 'tumor' });
    // A further attempt that fails does not take it, and neither does giving up the edits.
    failing(['saveMask']);
    await keepMaskAsNew('tumor');
    works();
    expect([...server.rows.keys()]).toEqual(['tumor', copy]);
    expect(said('error')).toEqual(['Your edits were not stored as a new segmentation. They are still here | The server cannot be reached. Check the connection.']);
    await discardMaskEdits('tumor');
    await later(10);
    expect([...server.rows.keys()]).toEqual(['tumor', copy]);
    expect(useCase.getState().segmentations.map((s) => s.id)).toEqual(['tumor', copy]);
    expect(same(server.current(copy), holds)).toBe(true);
    expect(edits()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
  });

  it('leaves a copy alone in which somebody draws at the moment of its removal', async () => {
    const copy = await leftCopy();
    server.way = (call, back) => {
      if (call === 'remove' && !back) server.store(copy, filled(THEIRS, C));
    };
    await discardMaskEdits('tumor');
    expect(useCase.getState().segmentations.map((s) => s.id)).toEqual(['tumor', copy]);
    expect(same(server.current(copy), filled(THEIRS, C))).toBe(true);
    expect(same(shown('tumor'), filled(THEIRS))).toBe(true);
    expect(edits()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
    expect(said('error')).toEqual([]);
  });

  it('puts the edits into another copy when somebody worked in the one that was left, also on closing', async () => {
    const first = await leftCopy();
    setView({ selectedSegmentation: first });
    await settle();
    draw(first, C);
    await keepMaskAsNew('tumor');
    await later(10);
    const second = [...server.rows.keys()][2];
    expect(names()).toEqual(['tumor', 'tumor (copy)', 'tumor (copy)']);
    expect([same(server.current(first), filled(THEIRS, C)), same(server.current(second), filled(FIRST, A))]).toEqual([true, true]);
    expect(edits()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
    await close();
    const third = await leftCopy();
    setView({ selectedSegmentation: third });
    await settle();
    draw(third, C);
    await close();
    await settle();
    const fourth = [...server.rows.keys()][2];
    expect(names()).toEqual(['tumor', 'tumor (copy)', 'tumor (copy)']);
    expect([same(server.current(third), filled(THEIRS, C)), same(server.current(fourth), filled(FIRST, A))]).toEqual([true, true]);
  });

  it('has worked when only the answer to storing the edits was lost', async () => {
    await conflict();
    let lost = false;
    server.way = (name, back) => {
      if (lost || name !== 'saveMask' || !back) return;
      lost = true;
      throw network();
    };
    await keepMaskAsNew('tumor');
    expect(said('error')).toEqual([]);
    expect(said('success')).toEqual(['Your version is stored as “tumor (copy)” | “tumor” shows the version that was stored elsewhere.']);
    expect(names()).toEqual(['tumor', 'tumor (copy)']);
    expect(same(server.current(view().selectedSegmentation!), filled(FIRST, A))).toBe(true);
    expect(row(view().selectedSegmentation!)!.version).toBe(server.rows.get(view().selectedSegmentation!)!.version);
  });

  it('is not taken for done because the copy held the same edits some time ago', async () => {
    await conflict();
    // Drawn on while the edits are on their way: these stay, and so does the choice.
    const release = hold('saveMask');
    const kept = keepMaskAsNew('tumor');
    await settle();
    draw('tumor', C);
    release();
    await kept;
    const copy = view().selectedSegmentation!;
    server.store(copy, filled(THEIRS));
    await refreshImagery();
    expect(row(copy)!.version).toBe(4);
    vi.mocked(toast.success).mockClear();
    // The stroke is taken back, so the mask is what the copy was. Nobody knows what it is now.
    maskHistory.undo();
    server.way = () => {
      throw network();
    };
    await keepMaskAsNew('tumor');
    works();
    expect([said('success'), said('error')]).toEqual([[], ['Your edits were not stored as a new segmentation. They are still here | The server cannot be reached. Check the connection. An earlier state of them is stored in “tumor (copy)”.']]);
    expect(row(copy)!.version).toBe(4);
    await keepMaskAsNew('tumor');
    expect(names()).toEqual(['tumor', 'tumor (copy)', 'tumor (copy)']);
    expect(same(server.current(copy), filled(THEIRS))).toBe(true);
    expect(same(server.current([...server.rows.keys()][2]), filled(FIRST, A))).toBe(true);
  });

  it('does not say that a copy is without the edits when nobody knows, and leaves them in it when they are discarded in the original', async () => {
    await conflict();
    // The edits arrive in the copy. From then on the connection is gone.
    let gone = false;
    server.way = (name, back) => {
      gone ||= name === 'saveMask' && back;
      if (gone) throw network();
    };
    await keepMaskAsNew('tumor');
    expect(said('error')).toEqual(['Your edits were not stored as a new segmentation. They are still here | The server cannot be reached. Check the connection. “tumor (copy)” was made for them and is still in the case. The server did not say whether it holds them.']);
    works();
    await discardMaskEdits('tumor');
    expect([names(), listed()]).toEqual([['tumor', 'tumor (copy)'], ['tumor', 'tumor (copy)']]);
    expect(same(server.current([...server.rows.keys()][1]), filled(FIRST, A))).toBe(true);
    expect(same(shown('tumor'), filled(THEIRS))).toBe(true);
    expect(said('info')).toEqual(['Your edits to “tumor” are still in “tumor (copy)” | Storing them there had worked, although the answer did not arrive. Delete that segmentation if you do not need it.']);
  });

  it('does not name a copy whose removal worked although the answer was lost', async () => {
    await conflict();
    server.way = (name, back) => {
      if ((name === 'saveMask' && !back) || (name === 'remove' && back)) throw network();
    };
    await keepMaskAsNew('tumor');
    expect(names()).toEqual(['tumor']);
    expect(said('error')).toEqual(['Your edits were not stored as a new segmentation. They are still here | The server cannot be reached. Check the connection.']);
  });

  it('goes on with a copy in which the edits arrive late', async () => {
    await conflict();
    // The connection breaks while the server still works on the upload, which it stores after it was asked for the copy.
    let late: Uint8Array | null = null;
    vi.spyOn(server.routes, 'saveMask').mockImplementationOnce(async (_id, mask) => {
      late = mask;
      throw network();
    });
    failing(['remove']);
    await keepMaskAsNew('tumor');
    works();
    const copy = [...server.rows.keys()][1];
    server.store(copy, late!);
    draw('tumor', C);
    await keepMaskAsNew('tumor');
    expect(names()).toEqual(['tumor', 'tumor (copy)']);
    expect(same(server.current(copy), filled(FIRST, A, C))).toBe(true);
    expect(edits()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
  });

  it('names a copy that may be there because the answer to making it was lost', async () => {
    await conflict();
    failing(['duplicate'], true);
    await keepMaskAsNew('tumor');
    expect(names()).toEqual(['tumor', 'tumor (copy)']);
    expect(said('error')).toEqual(['Your edits were not stored as a new segmentation. They are still here | The server cannot be reached. Check the connection. A “tumor (copy)” without them may be in the case.']);
    works();
    await keepMaskAsNew('tumor');
    expect(said('success')).toEqual(['Your version is stored as “tumor (copy)” | “tumor” shows the version that was stored elsewhere. Another “tumor (copy)” from an earlier attempt may be in the case, without your edits.']);
    expect(same(server.current(view().selectedSegmentation!), filled(FIRST, A))).toBe(true);
  });

  it('stores the edits once when the workstation closes before it has ended', async () => {
    await conflict();
    const release = hold('duplicate');
    const kept = keepMaskAsNew('tumor');
    await settle();
    expect(hasUnsavedMasks()).toBe(true);
    const closed = close();
    await settle();
    release();
    await Promise.all([kept, closed]);
    await settle();
    expect(names()).toEqual(['tumor', 'tumor (copy)']);
    expect(same(server.current([...server.rows.keys()][1]), filled(FIRST, A))).toBe(true);
    expect([...said('info'), ...said('success'), ...said('error')]).toEqual(['Your edits to “tumor” are stored as “tumor (copy)” | The segmentation itself was changed elsewhere in the meantime and holds that version.']);
  });
});

describe('edits that are still on their way when the workstation has closed', () => {
  it('keep the browser from leaving the page until they are stored', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    const asked = new Set<unknown>();
    const add = vi.spyOn(window, 'addEventListener').mockImplementation((type: string, listener: unknown) => void (type === 'beforeunload' && asked.add(listener)));
    const remove = vi.spyOn(window, 'removeEventListener').mockImplementation((_type: string, listener: unknown) => void asked.delete(listener));
    let arrive = (): void => undefined;
    const waiting = new Promise<void>((resolve) => (arrive = resolve));
    let tried = 0;
    server.way = async (name, back) => {
      if (name !== 'saveMask' || back) return;
      if (!tried++) throw network();
      await waiting;
    };
    await close();
    await settle();
    expect([tried, asked.size]).toEqual([2, 1]);
    const event = { preventDefault: vi.fn() };
    for (const listener of asked) (listener as (e: typeof event) => void)(event);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    arrive();
    await settle();
    expect(asked.size).toBe(0);
    expect(same(server.current('tumor'), filled(FIRST, A))).toBe(true);
    for (const spy of [add, remove]) spy.mockRestore();
  });
});

describe('a version that is being restored', () => {
  it('takes no strokes and no undo until it is here, and then they are stored', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    await saveMasks();
    const release = hold('mask');
    const restored = restoreMaskVersion('tumor', 1);
    await settle();
    expect(row('tumor')!.version).toBe(3);
    expect(beginStroke('tumor')).toBe(false);
    maskHistory.undo();
    expect(same(shown('tumor'), filled(FIRST, A))).toBe(true);
    release();
    await restored;
    expect(same(shown('tumor'), filled(FIRST))).toBe(true);
    draw('tumor', C);
    await later(10);
    expect(same(server.current('tumor'), filled(FIRST, C))).toBe(true);
    expect(edits()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
  });

  it('can be loaded again when it did not come', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    await saveMasks();
    failing(['mask']);
    await restoreMaskVersion('tumor', 1);
    expect(said('error')).toEqual(['The restored version could not be loaded | The server cannot be reached. Check the connection.']);
    works();
    // A stroke would be based on the version before. It is refused, and the voxels are fetched.
    expect(beginStroke('tumor')).toBe(false);
    expect(said('warn')).toEqual(['This mask is not loaded | The server cannot be reached. Check the connection.']);
    await settle();
    expect(same(shown('tumor'), filled(FIRST))).toBe(true);
    draw('tumor', C);
    await later(10);
    expect(same(server.current('tumor'), filled(FIRST, C))).toBe(true);
  });

  it('is shown when only the answer was lost, so that nobody ends in a conflict with himself', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    await saveMasks();
    failing(['revert'], true);
    await restoreMaskVersion('tumor', 1);
    works();
    expect(row('tumor')!.version).toBe(3);
    expect(same(shown('tumor'), filled(FIRST))).toBe(true);
    draw('tumor', C);
    await later(10);
    expect(same(server.current('tumor'), filled(FIRST, C))).toBe(true);
    expect(edits()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
  });

  it('is not taken for restored when the request never arrived and somebody else stored a version', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    await saveMasks();
    server.store('tumor', filled(THEIRS));
    failing(['revert']);
    await expect(restoreMaskVersion('tumor', 1)).rejects.toThrow(/cannot be reached/);
    works();
    await settle();
    // Strokes go on from the version that is there now.
    expect(same(shown('tumor'), filled(THEIRS))).toBe(true);
    draw('tumor', C);
    await later(10);
    expect(same(server.current('tumor'), filled(THEIRS, C))).toBe(true);
    expect(edits()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
  });

  it('is refused while there are edits the server does not have', async () => {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    await expect(restoreMaskVersion('tumor', 1)).rejects.toThrow(/still on their way/);
    expect(server.rows.get('tumor')!.version).toBe(1);
  });
});

describe('whether the surface of a mask is out of date', () => {
  // Surfaces were built from two versions of the mask, and the first one was chosen again. The segmentation only knows about the one built last.
  const SURFACE = { id: 'surface', case_id: 'case', plan_id: null, segmentation_id: 'tumor', name: 'Tumor', structure: 'tumor', origin: 'imaging', color: '#ffffff', opacity: 1, review_status: 'unreviewed', original_version: { id: 'first' }, current_version: { id: 'first' }, left_behind_ids: [], reconstruction_ids: ['first', 'last'], updated_at: '2026-01-05T08:00:00Z' };
  const outdated = () => useCase.getState().meshes[0].outdated;
  async function built(lastIsOutdated: boolean, chosenIsOutdated: boolean): Promise<void> {
    await open({ tumor: filled(FIRST) });
    draw('tumor', A);
    await saveMasks();
    server.rows.set('tumor', { ...server.rows.get('tumor')!, mesh_id: 'surface', mesh_outdated: lastIsOutdated, review_status: 'approved' });
    useCase.setState({ segmentations: [...server.rows.values()], meshes: [{ ...SURFACE, outdated: chosenIsOutdated }] as never });
  }

  it('is not answered by what is true of the one that was built last', async () => {
    await built(false, true);
    stand.surface = () => ({ ...SURFACE, outdated: true });
    await restoreMaskVersion('tumor', 2);
    draw('tumor', B);
    await saveMasks();
    expect(outdated()).toBe(true);
    await settle();
    // The approval of the mask says nothing about it either.
    putSegmentation({ ...row('tumor')!, review_status: 'approved' });
    expect([outdated(), useCase.getState().meshes[0].review_status]).toEqual([true, 'unreviewed']);
  });

  it('is asked of the server when the mask has other voxels, and stays so while it does not answer', async () => {
    await built(true, true);
    await restoreMaskVersion('tumor', 1);
    await settle();
    expect(outdated()).toBe(true);
    stand.surface = () => ({ ...SURFACE, outdated: false, review_status: 'approved' });
    draw('tumor', A);
    await saveMasks();
    await restoreMaskVersion('tumor', 1);
    await settle();
    expect([outdated(), useCase.getState().meshes[0].review_status]).toEqual([false, 'approved']);
  });
});

describe('the name and the color of a segmentation', () => {
  it('can change while its mask is stored, and the answer does not bring back the version before', async () => {
    await open({ tumor: filled(FIRST) });
    const release = hold('update');
    const renamed = describeSegmentation('tumor', { name: 'Glioma' });
    await settle();
    expect(row('tumor')).toMatchObject({ name: 'Glioma', version: 1 });
    draw('tumor', A);
    await saveMasks();
    release();
    await renamed;
    expect(row('tumor')).toMatchObject({ name: 'Glioma', version: 2 });
    expect(same(shown('tumor'), filled(FIRST, A))).toBe(true);
  });

  it('go back when they could not be stored, and nothing else does', async () => {
    await open({ tumor: filled(FIRST) });
    failing(['update']);
    const renamed = describeSegmentation('tumor', { name: 'Glioma', color: '#123456' });
    draw('tumor', A);
    await saveMasks();
    await renamed;
    expect(row('tumor')).toMatchObject({ name: 'tumor', color: '#e0552d', version: 2 });
    expect(said('error')).toEqual(['The change was not saved | The server cannot be reached. Check the connection.']);
  });

  it('do not bring back a segmentation that was deleted meanwhile', async () => {
    await open({ tumor: filled(FIRST) });
    const release = hold('update');
    const renamed = describeSegmentation('tumor', { color: '#123456' });
    await settle();
    dropSegmentation('tumor');
    release();
    await renamed;
    expect(useCase.getState().segmentations).toEqual([]);
    expect(masks.volumes.get(series.id)?.has('tumor')).toBe(false);
  });
});

describe('an empty mask on an image that shows as many as it can', () => {
  const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`m${i}`, filled(box([i % 24, 0, 0], [(i % 24) + 1, 1, 1]))]));

  it('is loaded once another one is hidden', async () => {
    await open(many(32));
    putSegmentation(server.add(makeSegmentation('new', series)));
    setView({ selectedSegmentation: 'new' });
    await settle();
    expect(masks.error('new')).toMatch(/^At most 32 masks/);
    expect(beginStroke('new')).toBe(false);
    setView({ hiddenMasks: { m7: true } });
    await settle();
    expect(masks.error('new')).toBeNull();
    draw('new', A);
    await later(10);
    expect(same(server.current('new'), filled(A))).toBe(true);
  });

  it('is loaded again after it had given up its place', async () => {
    await open(many(31));
    putSegmentation(server.add(makeSegmentation('new', series)));
    setView({ selectedSegmentation: 'new' });
    await settle();
    expect(maskReady('new')).toBe(true);
    setView({ selectedSegmentation: 'm1', hiddenMasks: { new: true } });
    putSegmentation(server.add(makeSegmentation('other', series), filled(A)));
    await settle();
    expect(masks.loadedVersion('new')).toBeNull();
    setView({ hiddenMasks: { m5: true } });
    setView({ selectedSegmentation: 'new' });
    await settle();
    draw('new', B);
    await later(10);
    expect(same(server.current('new'), filled(B))).toBe(true);
  });
});

/** The same sequence of numbers between 0 and 1 for the same seed */
function chances(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

describe('any order of drawing, saving, restoring, refreshing, discarding, keeping and closing', () => {
  /**
   * Plays a user and other people at random, with slow and failing requests. Every stroke sets a voxel
   * that nothing else sets, so it can be followed. In the end it is stored, or the user gave it up, or
   * the user was told that it could not be stored.
   */
  async function play(seed: number): Promise<void> {
    const random = chances(seed);
    const upTo = (n: number) => Math.floor(random() * n);
    const seconds = (n: number) => later(random() * n);
    let next = 0;
    /** Voxels the user drew, with the name of their segmentation, and those the user gave up again */
    const drawn = new Map<number, string>();
    const given = new Set<number>();
    const actions: Promise<unknown>[] = [];
    const start = (action: Promise<unknown>) => actions.push(action.catch(() => undefined));
    const loaded = () => useCase.getState().segmentations.filter((s) => masks.isLoaded(s)).map((s) => s.id);
    const content = () => new Map(loaded().map((id) => [id, shown(id)]));

    await open({ tumor: filled(), edema: filled() });
    session.geometry.editMask = async (mask) => {
      const voxel = next++;
      await new Promise((resolve) => setTimeout(resolve, random() * 4000));
      return Uint8Array.from(mask, (v, i) => (i === voxel ? 1 : v));
    };
    let down = false;
    const unreliable: MaskServer['way'] = async (call) => {
      await new Promise((resolve) => setTimeout(resolve, random() * 2000));
      // Storing and removing fail more often than the rest: copies for edits are left behind then, and are worked in like every other segmentation.
      if (down || random() < (call === 'saveMask' || call === 'remove' ? 0.3 : 0.08)) throw network();
    };
    server.way = unreliable;
    /** Masks for which the list went back to an earlier version */
    const back: string[] = [];
    const stop = useCase.subscribe((state, before) => {
      for (const old of before.segmentations) if (state.segmentations.some((s) => s.id === old.id && s.version < old.version)) back.push(old.id);
    });

    const stroke = async (end: boolean): Promise<void> => {
      const id = view().selectedSegmentation;
      if (!id || !beginStroke(id)) return;
      const voxel = next++;
      paint(box([voxel % 24, Math.floor(voxel / 24) % 20, Math.floor(voxel / 480)], [(voxel % 24) + 1, (Math.floor(voxel / 24) % 20) + 1, Math.floor(voxel / 480) + 1]), true, () => true);
      drawn.set(voxel, row(id)!.name);
      if (random() < 0.3) await seconds(3);
      if (end) endStroke('Brush');
    };
    const step = (which: 'undo' | 'redo'): void => {
      const before = content();
      maskHistory[which]();
      for (const [id, mask] of content()) {
        mask.forEach((v, i) => {
          if (v === before.get(id)![i] || !drawn.has(i)) return;
          if (v) given.delete(i);
          else given.add(i);
        });
      }
    };
    const operation = async (): Promise<void> => {
      const id = view().selectedSegmentation!;
      const first = next;
      await runMaskOperation('Smooth', { kind: 'smooth', sigmaMm: 1 });
      if (next > first && stand.session === session && loaded().includes(id) && shown(id)[first]) drawn.set(first, row(id)!.name);
    };
    const discard = async (id: string): Promise<void> => {
      const mask = shown(id);
      const open = [...drawn.keys()].filter((i) => mask[i] && !server.stored.has(i));
      await discardMaskEdits(id);
      open.forEach((i) => given.add(i));
    };

    for (let n = 0; n < 60; n++) {
      const list = useCase.getState().segmentations;
      const some = list[upTo(list.length)]?.id;
      const what = random();
      if (what < 0.4) await stroke(true);
      else if (what < 0.45) step('undo');
      else if (what < 0.48) step('redo');
      else if (what < 0.54) start(operation());
      else if (what < 0.6) start(refreshImagery());
      else if (what < 0.65) start(saveMasks());
      else if (what < 0.72 && some && server.rows.has(some)) {
        const voxel = next++;
        server.store(some, Uint8Array.from(server.current(some), (v, i) => (i === voxel ? 1 : v)));
      }
      else if (what < 0.725 && some) server.drop(some);
      else if (what < 0.77 && some) start(restoreMaskVersion(some, 1 + upTo(row(some)!.version)));
      else if (what < 0.82 && some && some in edits().unsaved) start(discard(some));
      else if (what < 0.88 && Object.keys(edits().conflicts).length) start(keepMaskAsNew(Object.keys(edits().conflicts)[0]));
      else if (what < 0.94 && some) setView({ selectedSegmentation: some });
      else if (what < 0.96 && some) setView({ hiddenMasks: { [some]: true } });
      else if (what < 0.97 && some) start(describeSegmentation(some, { color: `#00${1000 + n}` }));
      else if (what < 0.99) down = !down;
      await seconds(3);
    }

    const lost = () => [...drawn].filter(([i]) => !given.has(i) && !server.stored.has(i));
    if (random() < 0.4) {
      // Closed in the middle of something. The user learns about everything that did not get through.
      if (random() < 0.3) await stroke(false);
      const closed = close();
      stop();
      expect(back).toEqual([]);
      await later(120);
      await closed;
      await later(120);
      const told = [...said('error'), ...said('warn')].join();
      for (const [, name] of lost()) expect(told).toMatch(new RegExp(`Your last edits to “${name.replace(/[()]/g, '.')}” were not stored`));
      return;
    }
    server.way = () => undefined;
    down = false;
    await later(300);
    await Promise.all(actions);
    // What waits for a decision gets one, until nothing waits.
    for (let n = 0; n < 5; n++) {
      for (const id of Object.keys(edits().conflicts)) await (random() < 0.5 ? keepMaskAsNew(id) : discard(id));
      await later(100);
    }
    expect(edits()).toMatchObject({ unsaved: {}, conflicts: {}, keeping: {}, replacing: {}, saving: false, error: null, failure: null });
    expect(hasUnsavedMasks()).toBe(false);
    expect(back).toEqual([]);
    expect(lost()).toEqual([]);
    expect(useCase.getState().segmentations.filter((s) => server.removed.has(s.id))).toEqual([]);
    await refreshImagery();
    await settle();
    stop();
    expect(useCase.getState().segmentations.map((s) => [s.id, s.version]).sort()).toEqual([...server.rows.values()].map((s) => [s.id, s.version]).sort());
    // What is on the slices is what the server has.
    for (const id of loaded()) if (!view().hiddenMasks[id]) expect([id, same(shown(id), server.current(id)), masks.loadedVersion(id)]).toEqual([id, true, server.rows.get(id)!.version]);
  }

  it.each(Array.from({ length: 64 }, (_, seed) => seed + 1))('number %i', (seed) => play(seed));
});
