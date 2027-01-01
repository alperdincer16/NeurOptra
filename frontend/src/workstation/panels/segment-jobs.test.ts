/** What is said when a job that was started in the panel has ended. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '@/lib/api/client';
import type { Job, Segmentation } from '@/lib/api/types';
import { loadCase, useCase } from '../state/case';
import { closeWindow, networkDown, openWindow } from '../state/saving.fixtures';
import { said, server } from '../state/stand-in.fixtures';
import { buildSurface, followAuto } from './segment-panel';

vi.mock('@/lib/api/client', async (original) => (await import('../state/stand-in.fixtures')).withStandIn(await original<typeof import('@/lib/api/client')>()));
vi.mock('../session', async (original) => (await import('../state/stand-in.fixtures')).withStandInSession(await original<typeof import('../session')>()));
vi.mock('@/components/ui', async (original) => (await import('../state/stand-in.fixtures')).withStandInUser(await original<typeof import('@/components/ui')>()));

const TUMOR = { id: 'tumor', case_id: 'case', name: 'Tumor' } as unknown as Segmentation;
const job = (change: Partial<Job> = {}): Job => ({ id: 'job', case_id: 'case', kind: 'mesh', status: 'running', progress: 0.2, stage: 'Building', result: null, error: null, ...change }) as Job;
/** Nothing is answered any more, or nothing but this request. */
const disconnect = (except?: string): void => void (server.state.before = (request) => (request === except ? undefined : networkDown()));

beforeEach(async () => {
  openWindow();
  server.anatomy('skull', 'Skull');
  await loadCase('case', 'surgeon');
  server.jobs.set('job', job());
  Object.assign(api.segmentations, { buildMesh: async () => job() });
});
afterEach(closeWindow);

async function build(happens: () => void | Promise<void>): Promise<void> {
  const done = buildSurface(TUMOR, 'light');
  await vi.advanceTimersByTimeAsync(1500);
  expect(said).toEqual([]);
  await happens();
  await vi.advanceTimersByTimeAsync(5000);
  await done;
}
const end = (change: Partial<Job>) => void server.jobs.set('job', job(change));

it.each<[string, Partial<Job>, string]>([
  ['done', { status: 'done', result: {} }, 'success: Surface of “Tumor” is ready'],
  ['canceled', { status: 'cancelled' }, 'info: Building the surface of “Tumor” was canceled (Nothing was changed.)'],
  ['failed', { status: 'failed', error: 'The segmentation is empty.' }, 'error: The surface was not built (The segmentation is empty.)'],
])('says so when the job is %s', async (_how, change, words) => {
  await build(() => end(change));
  expect(said).toEqual([words]);
});

it('says nothing about a surface while nobody can tell, and what became of it as soon as the server answers', async () => {
  const done = buildSurface(TUMOR, 'light');
  await vi.advanceTimersByTimeAsync(1500);
  disconnect();
  end({ status: 'done', result: {} });
  await vi.advanceTimersByTimeAsync(300_000);
  expect([said, useCase.getState().jobs.length]).toEqual([[], 1]);
  server.state.before = null;
  await vi.advanceTimersByTimeAsync(20_000);
  await done;
  expect([said, useCase.getState().jobs]).toEqual([['success: Surface of “Tumor” is ready'], []]);
});

it('does not call a surface that was built a failure because the lists could not be read', async () => {
  await build(() => {
    end({ status: 'done', result: {} });
    disconnect('GET /jobs/job');
    setTimeout(() => void (server.state.before = null), 2000);
  });
  expect(said).toEqual(['warn: The latest results are not shown yet (The server cannot be reached. Check the connection. They are loaded as soon as the server answers.)', 'success: Surface of “Tumor” is ready']);
});

it('does not claim to know how a job ended that the server has forgotten', async () => {
  await build(() => server.jobs.clear());
  expect(said).toEqual(['error: It is not known whether the surface was built (This job does not exist, or you do not have access to it.)']);
});

it('says nothing in another case', async () => {
  await build(async () => {
    server.state.caseId = 'other';
    await loadCase('other', 'surgeon');
    end({ status: 'done', result: {} });
  });
  expect(said).toEqual([]);
});

it.each<[string, () => unknown, string[]]>([
  ['done', () => end({ kind: 'segment', status: 'done', result: { segmentation_ids: ['s1'] } }), ['success: Automatic segmentation is ready (Compare every structure with the images before you use it.)']],
  ['canceled', () => end({ kind: 'segment', status: 'cancelled' }), ['info: The segmentation was canceled (Nothing was added to the case.)']],
  ['failed', () => end({ kind: 'segment', status: 'failed', error: 'The images end below the skull base.' }), ['error: Automatic segmentation failed (The images end below the skull base.)']],
  ['not known to the server any more', () => server.jobs.clear(), ['error: It is not known how the automatic segmentation ended (This job does not exist, or you do not have access to it.)']],
])('says so when an automatic segmentation is %s', async (_how, happens, words) => {
  const followed = followAuto(job({ kind: 'segment' }));
  await vi.advanceTimersByTimeAsync(1500);
  happens();
  await vi.advanceTimersByTimeAsync(5000);
  await followed;
  expect(said).toEqual(words);
});
