import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { confirm, toast } from '@/components/ui';
import { api, ApiError } from '@/lib/api/client';
import type { Segmentation, Series, Vec3 } from '@/lib/api/types';
import { voxelVolumeMl } from '@/lib/masks/measure';
import { along, transformPoint } from '@/lib/vec';
import type { Box } from '../engine/mask-volume';
import { gridOf } from '../engine/volume';
import '../tools/segment';
import { toolById } from '../tools/types';
import { putSegmentation, useCase } from './case';
import { maskHistory, useMaskHistory } from './history';
import {
  alignSlices, beginStroke, cancelStroke, combineMasks, discardMaskEdits, dropMaskEdits, editsNotStored, endStroke, hasUnsavedMasks, interpolateMask, keepMaskAsNew, liveVolumeMl, paint, partAtCrosshair, resetMaskEdits, runMaskOperation, saveMasks, useMaskEdit,
} from './masks';
import { fakeSession, makeSegmentation, makeSeries, middleOf, slicePointer } from './masks.fixtures';
import { resetView, setView, sliceAxes, view } from './view';
import { leaveWorkspace } from './workspace';

const fake = vi.hoisted(() => ({ session: null as unknown }));
vi.mock('@/components/ui', () => ({ toast: { info: vi.fn(), success: vi.fn(), error: vi.fn(), warn: vi.fn() }, confirm: vi.fn() }));
vi.mock('../session', async (original) => ({ ...(await original<typeof import('../session')>()), session: () => fake.session, hasSession: () => fake.session !== null }));
vi.mock('@/lib/api/client', async (original) => {
  const actual = await original<typeof import('@/lib/api/client')>();
  const routes = { saveMask: vi.fn(), mask: vi.fn(), get: vi.fn(), duplicate: vi.fn(), remove: vi.fn(), revert: vi.fn() };
  return { ...actual, api: { ...actual.api, segmentations: { ...actual.api.segmentations, ...routes } } };
});
// Timers are those of the test, and the page listens to nothing.
vi.stubGlobal('window', Object.assign(Object.create(globalThis) as object, { addEventListener: () => undefined, removeEventListener: () => undefined }));

const DIMS: Vec3 = [24, 20, 12];
const VOXELS = DIMS[0] * DIMS[1] * DIMS[2];
const count = (mask: Uint8Array): number => mask.reduce((n, v) => n + v, 0);
const box = (min: Vec3, max: Vec3): Box => ({ min, max });
/** A mask with the voxels of a box set. */
function filled(...boxes: Box[]): Uint8Array {
  const mask = new Uint8Array(VOXELS);
  for (const { min, max } of boxes) for (let k = min[2]; k < max[2]; k++) for (let j = min[1]; j < max[1]; j++) for (let i = min[0]; i < max[0]; i++) mask[i + DIMS[0] * (j + DIMS[1] * k)] = 1;
  return mask;
}

/** The server's side: every version of every mask, refusing uploads that are not based on the newest one, as the real server does. */
class Server {
  readonly rows = new Map<string, Segmentation>();
  readonly history = new Map<string, Uint8Array[]>();
  constructor(private readonly series: Series) {}
  add(row: Segmentation, mask: Uint8Array = new Uint8Array(VOXELS)): Segmentation {
    this.history.set(row.id, [mask]);
    return this.put({ ...row, version: 1 }, mask);
  }
  private put(row: Segmentation, mask: Uint8Array): Segmentation {
    const stored = { ...row, voxel_count: count(mask), volume_ml: count(mask) * voxelVolumeMl(this.series.affine, this.series.to_world) };
    this.rows.set(row.id, stored);
    return stored;
  }
  current(id: string): Uint8Array {
    return this.history.get(id)!.at(-1)!;
  }
  /** The row of a segmentation, or the answer for one that does not exist. */
  row(id: string): Segmentation {
    const row = this.rows.get(id);
    if (!row) throw new ApiError(404, 'not_found', 'This segmentation does not exist.');
    return row;
  }
  /** A new version, as another person or another window stores it, or this one. */
  store(id: string, mask: Uint8Array): Segmentation {
    const row = this.rows.get(id)!;
    this.history.get(id)!.push(mask.slice());
    return this.put({ ...row, version: row.version + 1, review_status: 'unreviewed' }, mask);
  }
  save(id: string, mask: Uint8Array, base: number): Segmentation {
    const row = this.row(id);
    if (row.version !== base) throw new ApiError(409, 'version_conflict', 'Somebody else changed this segmentation in the meantime.', [], { detail: '', code: 'version_conflict', current_version: row.version });
    return mask.every((v, i) => v === this.current(id)[i]) ? row : this.store(id, mask);
  }
  duplicate(id: string): Segmentation {
    const row = this.row(id);
    return this.add({ ...row, id: `${id}-copy${this.rows.size}`, name: `${row.name} (copy)`, review_status: 'unreviewed' }, this.current(id).slice());
  }
}

let session: ReturnType<typeof fakeSession>;
let series: Series;
let server: Server;
let stopFollowing = () => undefined as void;
const routes = vi.mocked(api.segmentations);
const row = (id: string): Segmentation => useCase.getState().segmentations.find((s) => s.id === id)!;
const volume = () => session.masks.volumes.get(series.id)!;
const shown = (id: string): Uint8Array => volume().read(id);
/** Lets promises that are already on their way finish. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/** Opens a workstation on a generated series with empty segmentations; the first one is selected. Masks follow the list of the case, as the workspace makes them. */
async function open(ids: string[], made: Series = makeSeries(DIMS, [1, 1, 2])): Promise<void> {
  series = made;
  server = new Server(series);
  session = fakeSession();
  fake.session = session;
  const rows = ids.map((id) => server.add(makeSegmentation(id, series)));
  useCase.setState({ case: { id: 'case' } as never, series: [series], segmentations: rows, readOnly: false });
  setView({ seriesId: series.id, selectedSegmentation: ids[0] });
  const load = () => {
    for (const s of useCase.getState().segmentations) if (!view().hiddenMasks[s.id] && (s.voxel_count > 0 || s.id === view().selectedSegmentation || session.masks.isLoaded(s))) void session.masks.load(s, series).catch(() => undefined);
  };
  stopFollowing = useCase.subscribe((state, before) => state.segmentations !== before.segmentations && load());
  await Promise.all(rows.map((s) => session.masks.load(s, series)));
}
/** One stroke that sets the voxels of a box. */
function draw(id: string, where: Box, label = 'Brush'): void {
  expect(beginStroke(id)).toBe(true);
  paint(where, true, () => true);
  endStroke(label);
}

beforeEach(() => {
  vi.useFakeTimers();
  for (const kind of ['info', 'success', 'error', 'warn'] as const) vi.mocked(toast[kind]).mockClear();
  resetMaskEdits();
  resetView();
  routes.saveMask.mockReset().mockImplementation(async (id, mask, base) => server.save(id, mask, base));
  routes.mask.mockReset().mockImplementation(async (id, version) => server.history.get(id)![(version ?? server.row(id).version) - 1].slice());
  routes.get.mockReset().mockImplementation(async (id) => server.row(id));
  routes.duplicate.mockReset().mockImplementation(async (id) => server.duplicate(id));
  routes.remove.mockReset().mockImplementation(async (id) => void (server.rows.delete(id), server.history.delete(id)));
  routes.revert.mockReset().mockImplementation(async (id, version) => server.store(id, server.history.get(id)![version - 1]));
});
afterEach(() => {
  stopFollowing();
  useMaskEdit.setState({ unsaved: {}, conflicts: {} });
});

const A = box([2, 2, 3], [8, 8, 5]);
const B = box([12, 4, 6], [18, 10, 8]);
/** What another person stores meanwhile. It overlaps A. */
const THEIRS = box([4, 4, 3], [16, 12, 5]);

describe('leaving the workstation with edits of a mask', () => {
  /** Nobody answers a question here. It can only close by itself. */
  beforeEach(() => void vi.mocked(confirm).mockReset().mockImplementation((_question, over) => new Promise((resolve) => over!.addEventListener('abort', () => resolve(false)))));

  it('stores what was drawn while the server was busy as well, and asks nothing', async () => {
    await open(['tumor']);
    draw('tumor', A);
    const answer = Promise.withResolvers<void>();
    routes.saveMask.mockImplementationOnce(async (id, mask, base) => {
      const stored = server.save(id, mask, base);
      await answer.promise;
      return stored;
    });
    const leaving = leaveWorkspace();
    await settle();
    draw('tumor', B);
    answer.resolve();
    expect(await leaving).toBe(true);
    expect(Array.from(server.current('tumor'))).toEqual(Array.from(filled(A, B)));
    expect([confirm, toast.warn].map((said) => vi.mocked(said).mock.calls.length)).toEqual([0, 0]);
  });

  it('asks when they could not be stored, and needs no answer once they are', async () => {
    await open(['tumor']);
    draw('tumor', A);
    routes.saveMask.mockRejectedValueOnce(new ApiError(0, 'network_error', 'The server cannot be reached.'));
    const leaving = leaveWorkspace();
    await settle();
    expect(vi.mocked(confirm).mock.calls.map(([{ title, body }]) => [title, body])).toEqual([['Edits of “tumor” are not saved', 'The server cannot be reached. If you go on, they are lost.']]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await leaving).toBe(true);
    expect(Array.from(server.current('tumor'))).toEqual(Array.from(filled(A)));
  });
});

describe('edits the server does not have', () => {
  it('are not replaced by a version that was stored elsewhere', async () => {
    await open(['tumor']);
    draw('tumor', A);
    // Another window stores a version, and its row arrives here, as with the answer to a rename or an approval.
    putSegmentation(server.store('tumor', filled(THEIRS)));
    await settle();
    expect(Array.from(shown('tumor'))).toEqual(Array.from(filled(A)));
    expect(session.masks.loadedVersion('tumor')).toBe(1);
    expect(hasUnsavedMasks()).toBe(true);
  });

  it('wait for the user when the server refuses them, and nothing replaces the other version', async () => {
    await open(['tumor']);
    draw('tumor', A);
    putSegmentation(server.store('tumor', filled(THEIRS)));
    await settle();
    await saveMasks();
    // The upload was based on the version these voxels came from, not on the one the list shows now.
    expect(routes.saveMask.mock.calls.map((call) => call[2])).toEqual([1]);
    expect(useMaskEdit.getState().conflicts).toEqual({ tumor: 2 });
    expect(useMaskEdit.getState().unsaved).toEqual({ tumor: true });
    expect(useMaskEdit.getState().error).toMatch(/“tumor” was changed elsewhere/);
    expect(editsNotStored('tumor')).toMatch(/newer version/);
    // A further stroke hides nothing, and the mask is not sent again behind the user's back.
    draw('tumor', B);
    expect(useMaskEdit.getState().conflicts).toEqual({ tumor: 2 });
    expect(useMaskEdit.getState().error).toMatch(/changed elsewhere/);
    await saveMasks();
    vi.advanceTimersByTime(120_000);
    await settle();
    expect(routes.saveMask).toHaveBeenCalledTimes(1);
    expect(server.rows.get('tumor')!.version).toBe(2);
    expect(Array.from(server.current('tumor'))).toEqual(Array.from(filled(THEIRS)));
    expect(Array.from(shown('tumor'))).toEqual(Array.from(filled(A, B)));
  });

  it('can be kept as a new segmentation, and the refused one goes back to what the server holds', async () => {
    await open(['tumor']);
    draw('tumor', A);
    putSegmentation(server.store('tumor', filled(THEIRS)));
    await saveMasks();
    draw('tumor', B);
    await keepMaskAsNew('tumor');
    await settle();
    const copy = [...server.rows.values()].find((s) => s.id !== 'tumor')!;
    expect(copy.name).toBe('tumor (copy)');
    // The copy holds what was on screen, as its newest version; the other person's version is untouched.
    expect(Array.from(server.current(copy.id))).toEqual(Array.from(filled(A, B)));
    expect(Array.from(server.current('tumor'))).toEqual(Array.from(filled(THEIRS)));
    expect(server.rows.get('tumor')!.version).toBe(2);
    // Here the copy is selected and shown, and the original shows the stored version, with nothing left to decide.
    expect(view().selectedSegmentation).toBe(copy.id);
    expect(Array.from(shown(copy.id))).toEqual(Array.from(filled(A, B)));
    expect(Array.from(shown('tumor'))).toEqual(Array.from(filled(THEIRS)));
    expect(useMaskEdit.getState()).toMatchObject({ unsaved: {}, conflicts: {}, keeping: {}, error: null });
    expect(vi.mocked(toast.success).mock.calls.at(-1)?.[0]).toBe('Your version is stored as “tumor (copy)”');
  });

  it('stay here when keeping them as a new segmentation does not work', async () => {
    await open(['tumor']);
    draw('tumor', A);
    putSegmentation(server.store('tumor', filled(THEIRS)));
    await saveMasks();
    routes.saveMask.mockRejectedValueOnce(new ApiError(413, 'quota_exceeded', 'The storage of this account is full.'));
    await keepMaskAsNew('tumor');
    await settle();
    // No half-made copy is left behind, and the edits and the choice are still there.
    expect([...server.rows.keys()]).toEqual(['tumor']);
    expect(Array.from(shown('tumor'))).toEqual(Array.from(filled(A)));
    expect(useMaskEdit.getState()).toMatchObject({ unsaved: { tumor: true }, conflicts: { tumor: 2 }, keeping: {} });
    expect(vi.mocked(toast.error).mock.calls.at(-1)?.[0]).toMatch(/not stored as a new segmentation/);
    expect(view().selectedSegmentation).toBe('tumor');
  });

  it('are dropped only when the user discards them', async () => {
    await open(['tumor']);
    draw('tumor', A);
    putSegmentation(server.store('tumor', filled(THEIRS)));
    await saveMasks();
    // Without the server nothing is dropped.
    routes.get.mockRejectedValueOnce(new ApiError(0, 'network_error', 'The server cannot be reached. Check the connection.'));
    await expect(discardMaskEdits('tumor')).rejects.toThrow(/cannot be reached/);
    expect(Array.from(shown('tumor'))).toEqual(Array.from(filled(A)));
    expect(useMaskEdit.getState().conflicts).toEqual({ tumor: 2 });
    await discardMaskEdits('tumor');
    expect(Array.from(shown('tumor'))).toEqual(Array.from(filled(THEIRS)));
    expect(useMaskEdit.getState()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
    expect(editsNotStored('tumor')).toBeNull();
  });

  it('can be discarded when the segmentation was deleted elsewhere, and are not said to be on their way', async () => {
    await open(['tumor', 'edema']);
    draw('tumor', A);
    routes.remove('tumor');
    await saveMasks();
    // Nothing is dropped by itself: the edits are here, and the reason is named.
    expect(Array.from(shown('tumor'))).toEqual(Array.from(filled(A)));
    expect(useMaskEdit.getState().unsaved).toEqual({ tumor: true });
    expect(useMaskEdit.getState().error).toMatch(/“tumor” was deleted elsewhere or is no longer shared with you, so your edits to it cannot be stored in it/);
    await discardMaskEdits('tumor');
    expect(useCase.getState().segmentations.map((s) => s.id)).toEqual(['edema']);
    expect(view().selectedSegmentation).toBeNull();
    expect(useMaskEdit.getState()).toMatchObject({ unsaved: {}, conflicts: {}, error: null });
    expect(vi.mocked(toast.info).mock.calls.at(-1)?.[0]).toBe('“tumor” was deleted elsewhere and is no longer in the list');
    expect(vi.mocked(toast.warn)).not.toHaveBeenCalled();
  });

  it('are named as gone when their segmentation leaves the list without having been deleted here', async () => {
    await open(['tumor', 'edema']);
    draw('tumor', A);
    draw('edema', B);
    // Deleted here, on purpose: nothing to say.
    dropMaskEdits('edema');
    useCase.setState((c) => ({ segmentations: c.segmentations.filter((s) => s.id !== 'edema') }));
    session.masks.remove('edema');
    expect(vi.mocked(toast.warn)).not.toHaveBeenCalled();
    // Deleted elsewhere: the refreshed list comes without it, and the workspace removes its mask.
    useCase.setState((c) => ({ segmentations: c.segmentations.filter((s) => s.id !== 'tumor') }));
    session.masks.remove('tumor');
    expect(vi.mocked(toast.warn).mock.calls).toEqual([['“tumor” was deleted elsewhere', { description: 'Your edits to it that were not stored yet are gone with it.' }]]);
    expect(useMaskEdit.getState()).toMatchObject({ unsaved: {}, error: null });
    expect(hasUnsavedMasks()).toBe(false);
  });

  it('are recognized as stored when only the answer to the upload was lost', async () => {
    await open(['tumor']);
    draw('tumor', A);
    // The upload arrives and is stored; the connection breaks before the answer.
    routes.saveMask.mockImplementationOnce(async (id, mask, base) => {
      server.save(id, mask, base);
      throw new ApiError(0, 'network_error', 'The server cannot be reached. Check the connection.');
    });
    await saveMasks();
    expect(useMaskEdit.getState().unsaved).toEqual({ tumor: true });
    expect(useMaskEdit.getState().error).toBe('The server cannot be reached. Check the connection.');
    expect(server.rows.get('tumor')!.version).toBe(2);
    // The user goes on painting; the next attempt finds its own upload on the server and continues from it.
    draw('tumor', B);
    await saveMasks();
    expect(server.rows.get('tumor')!.version).toBe(3);
    expect(Array.from(server.current('tumor'))).toEqual(Array.from(filled(A, B)));
    expect(useMaskEdit.getState()).toMatchObject({ unsaved: {}, conflicts: {}, error: null, failure: null });
    expect(session.masks.loadedVersion('tumor')).toBe(3);
    expect(row('tumor').version).toBe(3);
  });

  it('are a conflict when the newer version is not the lost upload', async () => {
    await open(['tumor']);
    draw('tumor', A);
    routes.saveMask.mockRejectedValueOnce(new ApiError(0, 'network_error', 'The server cannot be reached. Check the connection.'));
    await saveMasks();
    server.store('tumor', filled(THEIRS));
    await saveMasks();
    expect(useMaskEdit.getState()).toMatchObject({ unsaved: { tumor: true }, conflicts: { tumor: 2 } });
    expect(Array.from(server.current('tumor'))).toEqual(Array.from(filled(THEIRS)));
  });

  it('are stored before saveMasks resolves, also for a caller that comes while an upload runs', async () => {
    await open(['tumor']);
    draw('tumor', A);
    let answer = (): void => undefined;
    routes.saveMask.mockImplementationOnce(async (id, mask, base) => {
      await new Promise<void>((resolve) => (answer = resolve));
      return server.save(id, mask, base);
    });
    const first = saveMasks();
    draw('tumor', B);
    let done = false;
    const second = saveMasks().then(() => (done = true));
    await settle();
    expect(done).toBe(false);
    answer();
    await Promise.all([first, second]);
    // What was painted during the first upload is stored as well.
    expect(editsNotStored('tumor')).toBeNull();
    expect(Array.from(server.current('tumor'))).toEqual(Array.from(filled(A, B)));
    expect(server.rows.get('tumor')!.version).toBe(3);
  });

  it('are named with the reason while they cannot be stored', async () => {
    await open(['tumor', 'edema']);
    draw('tumor', A);
    draw('edema', B);
    // One upload is refused for its size, the other one goes through.
    routes.saveMask.mockImplementationOnce(async () => {
      throw new ApiError(413, 'quota_exceeded', 'The storage of this account is full.');
    });
    await saveMasks();
    // The mask after the refused one is stored all the same.
    expect(Array.from(server.current('edema'))).toEqual(Array.from(filled(B)));
    expect(useMaskEdit.getState().unsaved).toEqual({ tumor: true });
    expect(useMaskEdit.getState()).toMatchObject({ conflicts: {}, failure: 'The storage of this account is full.' });
    expect(editsNotStored('tumor')).toMatch(/storage of this account is full/);
    expect(editsNotStored('edema')).toBeNull();
  });

  it('become a new segmentation when the workspace closes before the user decided', async () => {
    await open(['tumor']);
    draw('tumor', A);
    putSegmentation(server.store('tumor', filled(THEIRS)));
    await saveMasks();
    resetMaskEdits();
    await settle();
    expect(server.rows.size).toBe(2);
    const copy = [...server.rows.values()].find((s) => s.id !== 'tumor')!;
    expect(Array.from(server.current(copy.id))).toEqual(Array.from(filled(A)));
    expect(Array.from(server.current('tumor'))).toEqual(Array.from(filled(THEIRS)));
    expect(vi.mocked(toast.info).mock.calls.at(-1)?.[0]).toBe('Your edits to “tumor” are stored as “tumor (copy)”');
  });

  it('are said to be lost when the workspace closes and the server cannot be reached', async () => {
    await open(['tumor']);
    draw('tumor', A);
    routes.saveMask.mockRejectedValue(new ApiError(0, 'network_error', 'The server cannot be reached. Check the connection.'));
    await saveMasks();
    resetMaskEdits();
    await settle();
    expect(vi.mocked(toast.error).mock.calls.at(-1)).toEqual(['Your last edits to “tumor” were not stored', expect.objectContaining({ message: 'The server cannot be reached. Check the connection.' })]);
  });
});

describe('the volume of a mask on screen', () => {
  it('goes back with a stroke that is cancelled', async () => {
    await open(['tumor']);
    draw('tumor', A);
    await saveMasks();
    const stored = row('tumor').volume_ml;
    expect(liveVolumeMl(row('tumor'))).toBeCloseTo(stored, 9);
    beginStroke('tumor');
    paint(B, true, () => true);
    expect(liveVolumeMl(row('tumor'))).toBeCloseTo(stored + 72 * 0.002, 9);
    cancelStroke();
    expect(liveVolumeMl(row('tumor'))).toBeCloseTo(stored, 9);
    expect(useMaskEdit.getState().counts.tumor).toBe(72);
  });

  it('is that of the version on screen after an earlier one is restored', async () => {
    await open(['tumor']);
    draw('tumor', A);
    await saveMasks();
    draw('tumor', B);
    await saveMasks();
    expect(liveVolumeMl(row('tumor'))).toBeCloseTo(144 * 0.002, 9);
    // Restore version 2, which held A only.
    putSegmentation(await api.segmentations.revert('tumor', 2));
    expect(liveVolumeMl(row('tumor'))).toBeCloseTo(72 * 0.002, 9);
    await settle();
    expect(Array.from(shown('tumor'))).toEqual(Array.from(filled(A)));
    expect(liveVolumeMl(row('tumor'))).toBeCloseTo(72 * 0.002, 9);
  });

  it('is that of the stored version after edits are discarded', async () => {
    await open(['tumor']);
    draw('tumor', A);
    await saveMasks();
    draw('tumor', B);
    expect(liveVolumeMl(row('tumor'))).toBeCloseTo(144 * 0.002, 9);
    await discardMaskEdits('tumor');
    expect(liveVolumeMl(row('tumor'))).toBeCloseTo(72 * 0.002, 9);
  });

  it('counts voxels as large as the server does on a sheared grid', async () => {
    // A tilted gantry: rows of 0.5 mm lean back by 20 degrees, slices 2 mm apart along the table.
    const tilt = (20 * Math.PI) / 180;
    await open(['tumor'], makeSeries(DIMS, [0.5, 0.5, 2], { directions: [[1, 0, 0], [0, Math.cos(tilt), -Math.sin(tilt)], [0, 0, 1]] }));
    const voxelMl = (0.5 * 0.5 * 2 * Math.cos(tilt)) / 1000;
    expect(voxelVolumeMl(series.affine)).toBeCloseTo(voxelMl, 12);
    draw('tumor', A);
    expect(liveVolumeMl(row('tumor'))).toBeCloseTo(72 * voxelMl, 12);
    await saveMasks();
    expect(liveVolumeMl(row('tumor'))).toBeCloseTo(row('tumor').volume_ml, 12);
  });

  it('is the one in the case where a registration changed the size of the image, loaded or not', async () => {
    // Accepted: an affine registration that makes the image larger by 4 % in every direction
    await open(['tumor'], { ...makeSeries(DIMS, [1, 1, 2]), to_world: [[1.04, 0, 0, 3], [0, 1.04, 0, -2], [0, 0, 1.04, 5], [0, 0, 0, 1]] } as Series);
    const inCase = 72 * 0.002 * 1.04 ** 3;
    draw('tumor', A);
    expect(liveVolumeMl(row('tumor'))).toBeCloseTo(inCase, 12);
    await saveMasks();
    expect(liveVolumeMl(row('tumor'))).toBeCloseTo(inCase, 12);
    // The figure of the server stands where the mask is not loaded. It is the same one.
    session.masks.remove('tumor');
    expect(session.masks.loadedVersion('tumor')).toBeNull();
    expect(liveVolumeMl(row('tumor'))).toBeCloseTo(inCase, 12);
    // What an operation says that it added or removed is measured alike: 0.16 mL, not the 0.14 mL of the scan.
    await session.masks.load(row('tumor'), series);
    session.geometry.editMask = async (mask) => new Uint8Array(mask.length);
    await runMaskOperation('Clear', { kind: 'erode', mm: 9 });
    expect(vi.mocked(toast.success).mock.calls.at(-1)![0]).toBe('Clear: 0.16 mL removed');
  });
});

describe('undo', () => {
  it('ends where the voxels were replaced by a version from the server', async () => {
    await open(['tumor']);
    draw('tumor', A);
    await saveMasks();
    expect(useMaskHistory.getState().undo).toBe('Brush');
    // Another person stores a version; nothing here is unsaved, so it is loaded.
    putSegmentation(server.store('tumor', filled(THEIRS)));
    await settle();
    expect(Array.from(shown('tumor'))).toEqual(Array.from(filled(THEIRS)));
    // The stroke was made on other voxels. Taking it back here would cut its box out of the new version.
    expect(useMaskHistory.getState()).toMatchObject({ undo: null, redo: null });
    maskHistory.undo();
    maskHistory.redo();
    expect(Array.from(shown('tumor'))).toEqual(Array.from(filled(THEIRS)));
    expect(hasUnsavedMasks()).toBe(false);
  });

  it('ends with a restored version, and goes on for the other masks', async () => {
    await open(['tumor', 'edema']);
    draw('edema', B, 'Edema stroke');
    draw('tumor', A);
    await saveMasks();
    draw('tumor', THEIRS, 'Second stroke');
    await saveMasks();
    maskHistory.undo();
    expect(useMaskHistory.getState()).toMatchObject({ undo: 'Brush', redo: 'Second stroke' });
    await saveMasks();
    putSegmentation(await api.segmentations.revert('tumor', 3));
    await settle();
    expect(Array.from(shown('tumor'))).toEqual(Array.from(filled(A, THEIRS)));
    expect(useMaskHistory.getState()).toMatchObject({ undo: 'Edema stroke', redo: null });
    maskHistory.undo();
    expect(Array.from(shown('tumor'))).toEqual(Array.from(filled(A, THEIRS)));
    expect(count(shown('edema'))).toBe(0);
  });
});

describe('more masks than one image can show', () => {
  const ids = Array.from({ length: 34 }, (_, i) => `m${i + 1}`);
  /** 34 masks with a voxel each; the first 32 are loaded. */
  async function openMany(): Promise<void> {
    await open([]);
    const rows = ids.map((id, i) => server.add(makeSegmentation(id, series), filled(box([i % 24, 0, 0], [(i % 24) + 1, 1, 1 + Math.floor(i / 24)]))));
    stopFollowing();
    useCase.setState({ segmentations: rows });
    setView({ selectedSegmentation: 'm1' });
    await Promise.all(rows.slice(0, 32).map((s) => session.masks.load(s, series)));
  }

  it('make room when one is hidden, as the message says', async () => {
    await openMany();
    await expect(session.masks.load(row('m33'), series)).rejects.toThrow('At most 32 masks of one image can be shown at the same time. Hide one first.');
    expect(session.masks.error('m33')).toMatch(/Hide one first/);
    setView({ hiddenMasks: { m7: true } });
    await session.masks.load(row('m33'), series);
    expect(session.masks.isLoaded(row('m33'))).toBe(true);
    expect(session.masks.error('m33')).toBeNull();
    expect(count(shown('m33'))).toBe(2);
    // The hidden one gave up its place and loads again when it is shown and another one is hidden.
    expect(session.masks.isLoaded(row('m7'))).toBe(false);
    expect(volume().has('m7')).toBe(false);
    setView({ hiddenMasks: { m8: true } });
    await session.masks.load(row('m7'), series);
    expect(count(shown('m7'))).toBe(1);
    expect(session.masks.isLoaded(row('m8'))).toBe(false);
  });

  it('never drop a hidden mask with edits that are not stored, nor the selected one', async () => {
    await openMany();
    draw('m2', A);
    setView({ hiddenMasks: { m1: true, m2: true } });
    // m1 is selected and m2 has edits: neither gives up its place.
    await expect(session.masks.load(row('m33'), series)).rejects.toThrow(/Hide one first/);
    expect(count(shown('m2'))).toBe(72 + 1);
    await saveMasks();
    await session.masks.load(row('m33'), series);
    expect(session.masks.isLoaded(row('m2'))).toBe(false);
    expect(Array.from(server.current('m2')).reduce((n, v) => n + v, 0)).toBe(73);
    // Its strokes cannot be taken back on voxels that are no longer here.
    expect(useMaskHistory.getState().undo).toBeNull();
  });
});

describe('operations on a whole mask', () => {
  it('say what was removed and what was added, and when parts are gone', async () => {
    await open(['tumor'], makeSeries(DIMS, [1, 1, 1]));
    // A block with a hole in it and, away from it, a plate of one voxel that smoothing by 1.5 mm cannot keep.
    const block = box([3, 3, 2], [13, 13, 10]);
    const hole = box([7, 7, 5], [9, 9, 7]);
    const plate = box([19, 4, 2], [20, 14, 10]);
    draw('tumor', block);
    draw('tumor', plate);
    const before = filled(block, plate).map((v, i) => v & ~filled(hole)[i]);
    volume().write('tumor', before);
    await runMaskOperation('Smooth', { kind: 'smooth', sigmaMm: 1.5 });
    const after = shown('tumor');
    const added = count(after.map((v, i) => v & ~before[i]));
    const removed = count(before.map((v, i) => v & ~after[i]));
    // The hole is closed and the plate is gone: both are said, not only their difference.
    expect(added).toBe(8);
    expect(count(after.map((v, i) => v & filled(plate)[i]))).toBe(0);
    expect(removed).toBeGreaterThan(80);
    const [title, options] = vi.mocked(toast.success).mock.calls.at(-1)!;
    expect(title).toBe(`Smooth: 0.01 mL added, ${(removed / 1000).toFixed(2)} mL removed`);
    expect(options?.description).toBe('1 separate part of the mask is gone completely. Undo brings it back.');
    maskHistory.undo();
    expect(Array.from(shown('tumor'))).toEqual(Array.from(before));
  });

  it('keep or remove the part that the crosshair is in, also in an image that lies at an angle', async () => {
    // Two balls, in an image that is turned by 30 degrees about the long axis of the body and lies off the middle.
    const [c, s] = [Math.cos(Math.PI / 6), Math.sin(Math.PI / 6)];
    await open(['tumor'], makeSeries(DIMS, [1, 1, 2], { directions: [[c, s, 0], [-s, c, 0], [0, 0, 1]], origin: [40, -20, 15] }));
    const ball = (center: Vec3, radius: number): Uint8Array => new Uint8Array(VOXELS).map((_, at) => {
      const voxel = [at % DIMS[0], Math.floor(at / DIMS[0]) % DIMS[1], Math.floor(at / DIMS[0] / DIMS[1])];
      return Math.hypot(voxel[0] - center[0], voxel[1] - center[1], 2 * (voxel[2] - center[2])) <= radius ? 1 : 0;
    });
    const [small, large] = [ball([5, 6, 6], 3), ball([16, 12, 6], 5)];
    const both = small.map((v, i) => v | large[i]);
    volume().write('tumor', both);
    const at = (voxel: Vec3) => setView({ cursor: transformPoint(gridOf(series).worldFromVoxel, voxel) });
    at([5.4, 7.6, 5.7]);
    await partAtCrosshair(false);
    expect(Array.from(shown('tumor'))).toEqual(Array.from(small));
    expect(vi.mocked(toast.success).mock.calls.at(-1)![0]).toBe(`Keep part: ${(count(large) * 0.002).toFixed(2)} mL removed`);
    maskHistory.undo();
    expect(Array.from(shown('tumor'))).toEqual(Array.from(both));
    await partAtCrosshair(true);
    expect(Array.from(shown('tumor'))).toEqual(Array.from(large));
    maskHistory.undo();

    // Beside both balls, and beside the image: on the row of voxels where it would be if the image went on.
    for (const voxel of [[10, 9, 6], [5 + DIMS[0], 5, 6], [-DIMS[0] + 5, 7, 6]] as Vec3[]) {
      vi.mocked(toast.info).mockClear();
      at(voxel);
      await partAtCrosshair(true);
      expect(vi.mocked(toast.info).mock.calls[0][0]).toBe('The crosshair is not inside this mask.');
      expect(Array.from(shown('tumor'))).toEqual(Array.from(both));
    }
    expect(useMaskHistory.getState().undo).toBeNull();
  });

  describe('with a mask of another series', () => {
    const RADIUS = 7;
    const CENTER: Vec3 = [52, -6, 27]; // in the case
    /** A ball at one place in the case, in the voxels of a series */
    const ballOn = (on: Series, center: Vec3, radius: number): Uint8Array => new Uint8Array(on.dims[0] * on.dims[1] * on.dims[2]).map((_, at) => {
      const world = transformPoint(gridOf(on).worldFromVoxel, [at % on.dims[0], Math.floor(at / on.dims[0]) % on.dims[1], Math.floor(at / on.dims[0] / on.dims[1])]);
      return Math.hypot(world[0] - center[0], world[1] - center[1], world[2] - center[2]) <= radius ? 1 : 0;
    });
    const [c, s] = [Math.cos(0.4), Math.sin(0.4)];
    // The images of the target lie straight. Those of the other one are finer, and turned about two axes.
    const target = () => makeSeries([30, 30, 24], [1, 1, 1.5], { id: 'T1C', origin: [37, -21, 9] });
    const other = () => ({ ...makeSeries([48, 44, 34], [0.7, 0.7, 0.9], { id: 'FLAIR', directions: [[c, s, 0], [-s * c, c * c, s], [s * s, -s * c, c]], origin: [43, -24, 7] }), sequence: 'FLAIR' }) as Series;
    /** Two series with a mask each: the one of the other series is in the list and not loaded. */
    async function openBoth(mine: Uint8Array, theirs: Uint8Array, [on, from]: [Series, Series] = [target(), other()]): Promise<void> {
      await open([], on);
      stopFollowing();
      const rows = [server.add(makeSegmentation('tumor', on), mine), server.add(makeSegmentation('edema', from), theirs)];
      useCase.setState({ series: [on, from], segmentations: rows });
      setView({ selectedSegmentation: 'tumor' });
      await session.masks.load(rows[0], on);
    }
    const volumeMl = (mask: Uint8Array, on: Series) => count(mask) * voxelVolumeMl(on.affine, on.to_world);

    it('bring it onto the voxels of this one, where it belongs in the case', async () => {
      const [on, from] = [target(), other()];
      const theirs = ballOn(from, CENTER, RADIUS);
      const exact = (4 / 3) * Math.PI * RADIUS ** 3 / 1000;
      expect(Math.abs(volumeMl(theirs, from) / exact - 1)).toBeLessThan(0.02);
      await openBoth(new Uint8Array(on.dims[0] * on.dims[1] * on.dims[2]), theirs);
      expect(session.masks.isLoaded(row('edema'))).toBe(false);
      await combineMasks('edema', 'union', 'Add');
      const added = shown('tumor');
      expect(Math.abs(volumeMl(added, on) / exact - 1)).toBeLessThan(0.02);
      // Not only as large: nearly the same voxels as a ball that is drawn here at that place.
      const here = ballOn(on, CENTER, RADIUS);
      expect(count(added.map((v, i) => v ^ here[i])) / count(here)).toBeLessThan(0.1);
      expect(vi.mocked(toast.success).mock.calls.at(-1)![0]).toBe(`Add “edema” (FLAIR): ${volumeMl(added, on).toFixed(2)} mL added`);
      expect(useMaskHistory.getState().undo).toBe('Add “edema” (FLAIR)');
      // The other mask is as it was.
      expect(Array.from(server.current('edema'))).toEqual(Array.from(theirs));
      maskHistory.undo();
      expect(count(shown('tumor'))).toBe(0);
    });

    it('give exactly what a mask of the same series gives when the voxels are the same', async () => {
      const on = makeSeries(DIMS, [1, 1, 2]);
      const [mine, theirs] = [filled(A, B), filled(THEIRS)];
      for (const kind of ['union', 'subtract', 'intersect'] as const) {
        const results = [];
        for (const from of [on, { ...on, id: 'again' }]) {
          await openBoth(mine, theirs, [on, from]);
          await combineMasks('edema', kind, 'Combine');
          results.push(Array.from(shown('tumor')));
        }
        expect(results[1]).toEqual(results[0]);
      }
    });

    it('change nothing when another mask is selected before it has arrived, or when it cannot be loaded', async () => {
      const mine = ballOn(target(), CENTER, 4);
      await openBoth(mine, ballOn(other(), CENTER, RADIUS));
      const arrives = Promise.withResolvers<Uint8Array>();
      routes.mask.mockReturnValueOnce(arrives.promise as never);
      const combining = combineMasks('edema', 'union', 'Add');
      setView({ selectedSegmentation: 'edema' });
      arrives.resolve(server.current('edema').slice());
      await combining;
      expect(vi.mocked(toast.info).mock.calls.at(-1)![0]).toBe('Not applied: another segmentation was selected while this one was loading');
      expect(Array.from(shown('tumor'))).toEqual(Array.from(mine));

      await openBoth(mine, ballOn(other(), CENTER, RADIUS));
      routes.mask.mockRejectedValue(new ApiError(0, 'network_error', 'The server cannot be reached.'));
      await combineMasks('edema', 'union', 'Add');
      expect(vi.mocked(toast.warn).mock.calls.at(-1)).toEqual(['This mask is not loaded', { description: 'The server cannot be reached.' }]);
      expect(Array.from(shown('tumor'))).toEqual(Array.from(mine));
    });
  });

  it('do not fill between outlines on slices that leave the layers of the image by a little', async () => {
    // 0.3 degrees: not seen on screen, and enough to put parts of an outline into the next layer.
    const angle = (0.3 * Math.PI) / 180;
    await open(['tumor'], makeSeries([24, 20, 12], [1, 1, 1], { directions: [[1, 0, 0], [0, Math.cos(angle), Math.sin(angle)], [0, -Math.sin(angle), Math.cos(angle)]] }));
    draw('tumor', box([4, 4, 3], [12, 12, 4]));
    draw('tumor', box([4, 4, 8], [12, 12, 9]));
    const drawn = shown('tumor');
    await interpolateMask('axial');
    expect(Array.from(shown('tumor'))).toEqual(Array.from(drawn));
    expect(vi.mocked(toast.warn).mock.calls.at(-1)?.[0]).toBe('Not filled: the slices on screen cut through the layers of this image');
    // Aligned, the same two outlines are filled.
    vi.mocked(toast.warn).mock.calls.at(-1)![1]!.action!.run();
    await interpolateMask('axial');
    expect(count(shown('tumor'))).toBe(6 * 64);
  });

  it('fill between outlines only where the slices on screen show whole layers of the image', async () => {
    // An image tilted by 6 degrees about the left-right axis, seen on slices that follow the room.
    const angle = (6 * Math.PI) / 180;
    const tilted: [Vec3, Vec3, Vec3] = [[1, 0, 0], [0, Math.cos(angle), Math.sin(angle)], [0, -Math.sin(angle), Math.cos(angle)]];
    await open(['tumor'], makeSeries([48, 48, 24], [1, 1, 1], { directions: tilted, origin: [-24, -22, -10] }));
    const grid = gridOf(series);
    const lookAt = (voxel: Vec3) => setView({ cursor: [0, 1, 2].map((row) => grid.worldFromVoxel[row] * voxel[0] + grid.worldFromVoxel[4 + row] * voxel[1] + grid.worldFromVoxel[8 + row] * voxel[2] + grid.worldFromVoxel[12 + row]) as Vec3 });
    /** A square of 20 mm outlined on the axial slice through a voxel. */
    const outline = (layer: number) => {
      lookAt([24, 24, layer]);
      const tool = toolById('polygon')!;
      for (const [right, up] of [[-10, -10], [10, -10], [10, 10], [-10, 10]]) tool.down!(slicePointer('axial', series, right + 0.3, up + 0.3));
      tool.key!({ key: 'Enter', ctrlKey: false } as KeyboardEvent);
    };
    const layers = () => Array.from({ length: 24 }, (_, k) => count(shown('tumor').subarray(k * 48 * 48, (k + 1) * 48 * 48)));
    outline(8);
    outline(14);
    const drawn = shown('tumor');
    // Each outline lies in three layers of the image: there is nothing to fill between them.
    expect(layers().filter(Boolean).length).toBeGreaterThan(4);
    await interpolateMask('axial');
    expect(Array.from(shown('tumor'))).toEqual(Array.from(drawn));
    const [title, options] = vi.mocked(toast.warn).mock.calls.at(-1)!;
    expect(title).toBe('Not filled: the slices on screen cut through the layers of this image');
    expect(options?.action?.label).toBe('Align slices');

    // With the slices aligned, an outline is one layer, and the layers between two are filled.
    options!.action!.run();
    expect(view().axes.map((axis) => axis.map((v) => +v.toFixed(12)))).toEqual(tilted.map((axis) => axis.map((v) => +v.toFixed(12))));
    volume().write('tumor', new Uint8Array(48 * 48 * 24));
    outline(8);
    outline(14);
    expect(layers().map((n) => (n ? 1 : 0)).join('')).toBe('000000001000001000000000');
    await interpolateMask('axial');
    const filledLayers = layers();
    for (let k = 8; k <= 14; k++) expect(Math.abs(filledLayers[k] - 400), `layer ${k}: ${filledLayers[k]} voxels`).toBeLessThanOrEqual(1);
    expect(filledLayers.filter(Boolean)).toHaveLength(7);
  });

  it.each([2, 5, 10, 15])('do not fill between outlines that were drawn on tilted slices, also after these were aligned or straightened: %d degrees', async (degrees) => {
    const dims: Vec3 = [44, 44, 32];
    const angle = (degrees * Math.PI) / 180;
    const [y, z]: [Vec3, Vec3] = [[0, Math.cos(angle), Math.sin(angle)], [0, -Math.sin(angle), Math.cos(angle)]];
    /** A round outline of 30 mm on the axial slice through the middle of the image, `mm` above it. */
    const outline = (mm: number) => {
      const middle = middleOf(series);
      setView({ cursor: along(middle, sliceAxes('axial').normal, mm) });
      const tool = toolById('contour')!;
      const place = (n: number) => slicePointer('axial', series, 15 * Math.cos((n * Math.PI) / 45), 15 * Math.sin((n * Math.PI) / 45));
      tool.down!(place(0));
      for (let n = 1; n < 90; n++) tool.move!(place(n), 0, 0);
      tool.up!(place(89));
      setView({ cursor: middle });
    };
    /** Whether 'Fill' does something, and what it says when it does not. */
    const fill = async (): Promise<string | null> => {
      vi.mocked(toast.warn).mockClear();
      const before = shown('tumor');
      await interpolateMask('axial');
      const said = vi.mocked(toast.warn).mock.calls.at(-1)?.[0] as string | undefined;
      expect(count(shown('tumor').map((v, i) => v ^ before[i])) === 0).toBe(!!said);
      return said ?? null;
    };
    const refusal = 'Not filled: the outlines beside a gap look as if they were drawn on tilted slices';

    // An image that lies oblique in the room, on the straight slices a case opens with.
    await open(['tumor'], makeSeries(dims, [1, 1, 1], { directions: [[1, 0, 0], y, z] }));
    outline(-6);
    outline(6);
    expect(await fill()).toBe('Not filled: the slices on screen cut through the layers of this image');
    alignSlices(series, 'axial');
    expect(await fill()).toBe(refusal);
    // Drawn again without erasing the first ones, and then as the message asks.
    outline(-6.5);
    outline(6.5);
    if (degrees > 2) expect(await fill()).toBe(refusal);
    volume().write('tumor', new Uint8Array(dims[0] * dims[1] * dims[2]));
    outline(-6.5);
    outline(6.5);
    expect(await fill()).toBeNull();

    // A straight image whose slices were tilted by hand and straightened again before 'Fill'.
    await open(['tumor'], makeSeries(dims, [1, 1, 1]));
    setView({ axes: [[1, 0, 0], y, z] });
    outline(-6);
    outline(6);
    setView({ axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] });
    expect(await fill()).toBe(refusal);
  });
});
