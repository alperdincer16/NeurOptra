/** A surface that was deleted here stays away, whichever answer about it arrives after that. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '@/lib/api/client';
import type { Segmentation } from '@/lib/api/types';
import { findMesh, useCase } from './case';
import { putAnswer } from './masks';
import { deleteFromCase, regroupMesh, renameMesh } from './objects';
import { closeWindow, networkDown, open, shown, startWorking, storedData } from './saving.fixtures';
import { asked, said, server, they } from './stand-in.fixtures';
import { reviewSurface } from './surface-review';

vi.mock('@/lib/api/client', async (original) => (await import('./stand-in.fixtures')).withStandIn(await original<typeof import('@/lib/api/client')>()));
vi.mock('../session', async (original) => (await import('./stand-in.fixtures')).withStandInSession(await original<typeof import('../session')>()));
vi.mock('@/components/ui', async (original) => (await import('./stand-in.fixtures')).withStandInUser(await original<typeof import('@/components/ui')>()));

const MASK = { id: 'mask', case_id: 'case', name: 'Tumor', structure: 'tumor', series_id: 's', version: 1, mesh_id: 'tumor', mesh_outdated: false, review_status: 'unreviewed', voxel_count: 5 } as unknown as Segmentation;
const tumor = () => findMesh('tumor')!;
const listed = () => useCase.getState().meshes.map((mesh) => mesh.id);

beforeEach(async () => {
  startWorking();
  Object.assign(api.meshes, { remove: async (id: string) => they.removeMesh(id) });
  asked.answer = true;
  await open(server.anatomy('skull', 'Skull'), server.anatomy('tumor', 'Tumor'));
  // Only the owner of a case deletes what it has.
  useCase.setState((s) => ({ segmentations: [MASK], case: { ...s.case!, permission: 'owner' } }));
});
afterEach(closeWindow);

it.each<[string, string, 'before' | 'after', () => unknown, Error?]>([
  ['the record that is read after its mask was stored', 'GET /meshes/tumor', 'after', () => putAnswer({ ...MASK, version: 2, mesh_outdated: true })],
  ['the answer to a new name', 'PATCH /meshes/tumor', 'after', () => renameMesh(tumor(), 'Mass')],
  ['the refusal of a new name', 'PATCH /meshes/tumor', 'before', () => renameMesh(tumor(), 'Mass'), new ApiError(404, 'not_found', 'This mesh does not exist.')],
  ['the answer to a new group', 'PATCH /meshes/tumor', 'after', () => regroupMesh(tumor(), 'Lesions')],
  ['the answer to a review', 'PATCH /meshes/tumor', 'after', () => reviewSurface(tumor(), 'tumor-v1', 'approved')],
])('does not come back with %s', async (_, request, when, ask, outcome) => {
  const held = server.hold(request, when);
  const asking = ask();
  await held.arrived;
  await deleteFromCase(tumor());
  expect(listed()).toEqual(['skull']);
  held.release(outcome);
  await asking;
  await vi.advanceTimersByTimeAsync(15_000);
  expect([listed(), shown(), storedData().stages[0].objects.map((o) => o.mesh_id)]).toEqual([['skull'], ['Skull'], ['skull']]);
});

it('does not come back with what is read after a lost answer', async () => {
  const held = server.hold('PATCH /meshes/tumor', 'after');
  const asking = renameMesh(tumor(), 'Mass');
  await held.arrived;
  const reading = server.hold('GET /meshes/tumor', 'after');
  held.release(networkDown());
  await reading.arrived;
  await deleteFromCase(tumor());
  reading.release();
  await asking;
  expect(listed()).toEqual(['skull']);
});

describe('the deletion of a surface whose answer is lost', () => {
  /** The request arrives, or not, and the next answers are as good as the connection. */
  const loses = (arrives: boolean, asks: () => Promise<unknown> = async () => undefined) => Object.assign(api.meshes, { remove: async (id: string) => {
    if (arrives) they.removeMesh(id);
    await asks();
    throw networkDown();
  } });

  it('is taken as done when the case does not have the surface any more', async () => {
    loses(true);
    await deleteFromCase(tumor());
    expect([listed(), shown(), said]).toEqual([['skull'], ['Skull'], []]);
  });

  it('is said to have failed when the case still has it', async () => {
    loses(false);
    await deleteFromCase(tumor());
    expect([listed(), said]).toEqual([['skull', 'tumor'], ['error: The surface was not deleted (The server cannot be reached. Check the connection.)']]);
  });

  it('is not known while nobody can be asked', async () => {
    loses(true, async () => void (server.state.before = () => networkDown()));
    await deleteFromCase(tumor());
    expect([listed(), said]).toEqual([['skull', 'tumor'], ['warn: The server did not answer (It is not known whether the surface was deleted. Look at the list when the connection is back.)']]);
    // Then the list tells it, without another word.
    server.state.before = null;
    await vi.advanceTimersByTimeAsync(20_000);
    expect([listed(), shown(), said.length]).toEqual([['skull'], ['Skull'], 1]);
  });
});

describe('the deletion of a surface that is not found', () => {
  const refuses = () => Object.assign(api.meshes, { remove: async () => { throw new ApiError(404, 'not_found', 'This mesh does not exist.'); } });

  it('is done: somebody else was faster', async () => {
    they.removeMesh('tumor');
    refuses();
    await deleteFromCase(tumor());
    expect([listed(), shown(), said]).toEqual([['skull'], ['Skull'], []]);
  });

  it('has failed when the whole case is out of reach', async () => {
    refuses();
    server.state.before = () => new ApiError(404, 'not_found', 'This case does not exist.');
    await deleteFromCase(tumor());
    expect([listed(), said]).toEqual([['skull', 'tumor'], ['error: The surface was not deleted (This mesh does not exist.)']]);
  });
});

it('is no reason to leave out a surface that was built elsewhere and is heard of for the first time', async () => {
  server.anatomy('built', 'Tumor');
  putAnswer({ ...MASK, version: 2, mesh_id: 'built' });
  await vi.advanceTimersByTimeAsync(100);
  expect(listed()).toEqual(['skull', 'tumor', 'built']);
});
