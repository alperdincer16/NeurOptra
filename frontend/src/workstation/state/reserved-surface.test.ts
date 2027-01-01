/** The owner of a case keeps a surface to themselves while somebody else works on it. Nothing of that work may be lost over it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '@/lib/api/client';
import type { Mesh } from '@/lib/api/types';
import { findMesh, OWNER_ONLY } from './case';
import { strayCorrections } from './corrections';
import { correctable } from './edit';
import { restoreVersion } from './mesh-tools';
import { baseVersion, commitCorrection } from './operations';
import { changeStage, currentStage, redo, undo, usePlan } from './plan';
import { closeWindow, craniotomy, note, open, shownVersion, startWorking, status, storedData } from './saving.fixtures';
import { said, server, shape, they } from './stand-in.fixtures';
import { chooseCorrection, hasUnsaved, leavePlan } from './sync';
import { setView } from './view';

vi.mock('@/lib/api/client', async (original) => (await import('./stand-in.fixtures')).withStandIn(await original<typeof import('@/lib/api/client')>()));
vi.mock('../session', async (original) => (await import('./stand-in.fixtures')).withStandInSession(await original<typeof import('../session')>()));
vi.mock('@/components/ui', async (original) => (await import('./stand-in.fixtures')).withStandInUser(await original<typeof import('@/components/ui')>()));

const routes = api.meshes as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
const real = { ...routes };
/** The surfaces that only the owner may change, and the requests that were refused for it */
let reserved: string[] = [];
let refused: string[] = [];
beforeEach(() => {
  startWorking();
  [reserved, refused] = [[], []];
  const marked = (mesh: unknown): Mesh => ({ ...(mesh as Mesh), owner_only: reserved.includes((mesh as Mesh).id) });
  const unless = (what: string, name: string) => async (id: unknown, ...more: unknown[]) => {
    if (!reserved.includes(id as string) || (more[0] as { kind?: string }).kind === 'simulated') return real[name](id, ...more);
    refused.push(`${what} ${String(id)}`);
    throw new ApiError(403, 'owner_only', OWNER_ONLY);
  };
  Object.assign(routes, {
    addVersion: unless('correct', 'addVersion'),
    restore: unless('restore', 'restore'),
    get: async (...args: unknown[]) => marked(await real.get(...args)),
    list: async (...args: unknown[]) => ((await real.list(...args)) as unknown[]).map(marked),
  });
});
afterEach(() => {
  Object.assign(routes, real);
  closeWindow();
});

const autosave = () => vi.advanceTimersByTimeAsync(10_000);
/** The shape that the stored plan shows of the skull */
const storedShape = (): string | undefined => server.versions.get(storedData().stages[0].objects.find((o) => o.mesh_id === 'skull')!.version_id)?.shape;
const first = { id: 'skull-v1', kind: 'original' as const, number: 1 };

describe('a correction that is in the case already', () => {
  const KEPT = 'warn: The case keeps your correction of “Skull” (Only the owner of the case may change this surface. You had undone the correction after it was stored. The plan shows the surface as it was before.)';

  it('stays there when it is undone, and the plan is stored with the surface that it shows', async () => {
    await open(server.anatomy('skull', 'Skull'));
    await commitCorrection('skull', shape('smoothed'), 'Smooth');
    await autosave();
    reserved = ['skull'];
    undo();
    note('Work after that');
    await autosave();
    expect(usePlan.getState()).toMatchObject({ status: 'saved', saveError: null });
    expect([hasUnsaved(), storedData().stages[0].notes, storedShape(), server.current('skull')]).toEqual([false, 'Work after that', 'skull', 'smoothed']);
    expect(said).toEqual([KEPT]);
    // It is asked once. The plan shows an earlier version, as after it is opened again, and the tools that would correct the surface are off.
    note('Still more');
    await autosave();
    expect([refused, said, strayCorrections().names, storedData().stages[0].notes]).toEqual([['restore skull'], [KEPT], [], 'Still more']);
    const corrected = server.meshes.get('skull')!.current;
    expect([shownVersion('skull'), baseVersion('skull'), findMesh('skull')!.owner_only]).toEqual(['skull-v1', corrected, true]);
    expect(await leavePlan()).toBe(true);
  });

  it('comes back with redo, and can be undone again', async () => {
    await open(server.anatomy('skull', 'Skull'));
    await commitCorrection('skull', shape('smoothed'), 'Smooth');
    await autosave();
    reserved = ['skull'];
    undo();
    await autosave();
    redo();
    await autosave();
    expect([status(), storedShape(), baseVersion('skull')]).toEqual(['saved', 'smoothed', shownVersion('skull')]);
    undo();
    await autosave();
    expect([status(), storedShape(), refused]).toEqual(['saved', 'skull', ['restore skull']]);
  });

  it('stays there when it is the later one of two', async () => {
    await open(server.anatomy('skull', 'Skull'));
    await commitCorrection('skull', shape('smoothed'), 'Smooth');
    await autosave();
    note('Between them');
    await commitCorrection('skull', shape('cleaned'), 'Clean');
    await autosave();
    reserved = ['skull'];
    undo();
    await autosave();
    expect([status(), storedShape(), server.current('skull'), said]).toEqual(['saved', 'smoothed', 'cleaned', [KEPT]]);
    // Nothing is asked again for the states before, either.
    undo();
    await autosave();
    undo();
    await autosave();
    expect([status(), storedShape(), server.current('skull'), refused, said]).toEqual(['saved', 'skull', 'cleaned', ['restore skull'], [KEPT]]);
  });

  it('has gone when the owner has changed the surface as well, which the plan follows', async () => {
    await open(server.anatomy('skull', 'Skull'));
    await commitCorrection('skull', shape('smoothed'), 'Smooth');
    await autosave();
    they.correct('skull', 'theirs');
    reserved = ['skull'];
    undo();
    await autosave();
    expect([status(), storedShape(), server.current('skull'), baseVersion('skull'), refused]).toEqual(['saved', 'theirs', 'theirs', shownVersion('skull'), ['restore skull']]);
    expect(said.filter((text) => text.includes('The case keeps'))).toEqual([]);
  });

  it('is taken back where the owner has not kept the surface', async () => {
    await open(server.anatomy('skull', 'Skull'), server.anatomy('brain', 'Brain'));
    await commitCorrection('skull', shape('smoothed'), 'Smooth');
    await commitCorrection('brain', shape('filled'), 'Fill holes');
    await autosave();
    reserved = ['skull'];
    undo();
    undo();
    await autosave();
    expect([status(), server.current('skull'), server.current('brain'), refused, said]).toEqual(['saved', 'smoothed', 'brain', ['restore skull'], [KEPT]]);
  });
});

it('a newer correction of a surface that the owner has kept since is a question, and nothing is said about an undo', async () => {
  await open(server.anatomy('skull', 'Skull'));
  await commitCorrection('skull', shape('smoothed'), 'Smooth');
  await autosave();
  reserved = ['skull'];
  await commitCorrection('skull', shape('smoother'), 'Smooth');
  await autosave();
  expect(usePlan.getState()).toMatchObject({ status: 'conflict', conflict: { kind: 'correction', meshId: 'skull' } });
  expect([server.current('skull'), said]).toEqual(['smoothed', []]);
  // Kept in this plan only, it is stored like any other, and the case keeps the one before.
  await chooseCorrection('here');
  await autosave();
  expect([status(), storedShape(), server.current('skull'), said]).toEqual(['saved', 'smoother', 'smoothed', []]);
});

it('a correction that is done again after its undo was stored is shown by the plan only', async () => {
  await open(server.anatomy('skull', 'Skull'));
  await commitCorrection('skull', shape('smoothed'), 'Smooth');
  await autosave();
  undo();
  await autosave();
  expect(server.current('skull')).toBe('skull');
  reserved = ['skull'];
  redo();
  note('Plan');
  await autosave();
  expect([status(), storedShape(), server.current('skull'), storedData().stages[0].notes]).toEqual(['saved', 'smoothed', 'skull', 'Plan']);
  expect(said).toEqual(['warn: The case keeps the earlier surface of “Skull” (Only the owner of the case may change this surface. The plan goes on showing your correction.)']);
});

describe('a correction that the case has refused', () => {
  const refuse = async (): Promise<void> => {
    await open(server.anatomy('skull', 'Skull'));
    await commitCorrection('skull', shape('smoothed'), 'Smooth');
    reserved = ['skull'];
  };

  it('can be given up for the version that the case has, also with surgery after it', async () => {
    await refuse();
    await craniotomy();
    note('Plan');
    await autosave();
    expect([status(), findMesh('skull')!.owner_only, server.current('skull')]).toEqual(['conflict', true, 'skull']);
    await restoreVersion(first, 'skull');
    await autosave();
    expect([status(), baseVersion('skull'), storedData().stages[0].notes, server.current('skull')]).toEqual(['saved', 'skull-v1', 'Plan', 'skull']);
  });

  it('cannot be given up in a step that has the structure locked', async () => {
    await refuse();
    await autosave();
    changeStage('Lock', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, locked: true })) }));
    const before = shownVersion('skull');
    await restoreVersion(first, 'skull');
    expect([shownVersion('skull'), said.at(-1)]).toEqual([before, 'info: “Skull” is locked (Unlock it in the list on the left to change it.)']);
  });

  it('cannot be replaced by another correction', async () => {
    await refuse();
    await autosave();
    setView({ selectedMesh: 'skull' });
    expect(correctable()).toBeNull();
    expect(said.at(-1)).toBe(`info: “Skull” cannot be corrected (${OWNER_ONLY})`);
    expect(currentStage().objects[0].version_id).toMatch(/^local-/);
  });
});
