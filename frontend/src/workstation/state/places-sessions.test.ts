/**
 * Where the surfaces lie over a whole session: the series is moved, structures are built again, steps cut, copy and are
 * updated, plans are saved, opened and stored as others. After every action, what is said about places is compared with where
 * the surfaces really lie. The name of a surface tells that: "tumor@30" was built while its series lay at 30, and whatever is
 * made of it begins with the same name. The page saves by itself a moment after every change; here it does so in half of the sessions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api/client';
import type { Mesh } from '@/lib/api/types';
import { findMesh, refreshImagery, useCase } from './case';
import { placeInDoubt, placeOfDistance } from './distances';
import { exportable } from './exports';
import { duplicateObject, removeObject, setLocked, takeCurrentSurface } from './objects';
import { baseVersion, commitCorrection, defineOperation, runOperation, updateFollowing } from './operations';
import { noteOf } from './places';
import { changeData, changePlan, currentStage, planData, redo, undo, uploaded, usePlan } from './plan';
import { duplicateStage, insertStage, removeStage } from './plan-data';
import { closeWindow, networkDown, note, open, otherPlan, startWorking } from './saving.fixtures';
import { loadPlan, showPlan } from './show-plan';
import { memory, nameIn, said, server, shape, they } from './stand-in.fixtures';
import { resetToReconstruction, restoreVersion } from './mesh-tools';
import { chooseCorrection, save, saveAsBranch } from './sync';

vi.mock('@/lib/api/client', async (original) => (await import('./stand-in.fixtures')).withStandIn(await original<typeof import('@/lib/api/client')>()));
vi.mock('../session', async (original) => (await import('./stand-in.fixtures')).withStandInSession(await original<typeof import('../session')>()));
vi.mock('@/components/ui', async (original) => (await import('./stand-in.fixtures')).withStandInUser(await original<typeof import('@/components/ui')>()));

/** A step that takes something away, and keeps it as an object of its own if that is asked for */
const cut = defineOperation<{ meshId: string; piece: boolean }>({
  type: 'test-cut', step: 'resection', replayable: true,
  async run(context, { meshId, piece }) {
    const mesh = nameIn(await context.mesh(meshId));
    const created = { name: 'Piece', structure: 'cavity', group: 'Simulation', color: '#ffffff', opacity: 1, parentMeshId: meshId, label: 'Cut', mesh: shape(`${mesh} piece`) };
    return { label: 'Cut', changes: [{ meshId, mesh: shape(`${mesh} cut`) }], created: piece ? [created] : [] };
  },
});
/** And one by hand, which an update of the steps leaves as it is */
const sculpt = defineOperation<{ meshId: string }>({
  type: 'test-sculpt', replayable: false,
  run: async (context, { meshId }) => ({ label: 'Sculpt', changes: [{ meshId, mesh: shape(`${nameIn(await context.mesh(meshId))} sculpted`) }] }),
});

/** The two plans of the case */
const plans = { first: '', second: '' };
let count = 0;
const openStored = async (id: string): Promise<void> => showPlan(await loadPlan(id), { name: 'Plan' });
const reconstructions = () => findMesh('tumor')!.reconstruction_ids;
const isPiece = (mesh?: Mesh): boolean => mesh?.origin === 'simulation';
const objects = (pieces = false) => currentStage().objects.filter((o) => !o.locked && o.mesh_id !== 'arteries' && (!pieces || isPiece(findMesh(o.mesh_id))));
const one = <T>(from: readonly T[], which: number): T | undefined => from[which % from.length];
/** What the page reads once a job has ended, or an image was moved */
const after = async (change: () => void): Promise<void> => {
  change();
  await refreshImagery();
};
/** Stores the plan. Where another person has corrected the same structure, the two corrections are chosen in turn. */
async function store(): Promise<void> {
  await save();
  while (usePlan.getState().conflict?.kind === 'correction') await chooseCorrection(++count % 2 === 0);
}
/** The work goes on as another plan, because somebody else has changed this one or deleted it. */
async function keepAsOther(deleted: boolean): Promise<void> {
  await store();
  const { id } = usePlan.getState().meta;
  if (deleted) they.removePlan(id!);
  usePlan.setState({ status: 'conflict', conflict: { kind: deleted ? 'deleted' : 'changed' } as never });
  await saveAsBranch(`Plan ${++count}`);
  await store();
  const { status, meta } = usePlan.getState();
  if (status !== 'saved') throw new Error(`The plan is ${status}`);
  if (id === plans.second) plans.second = deleted ? meta.id! : plans.second;
  else plans.first = meta.id!;
}

const ACTIONS: Record<string, (which: number) => unknown> = {
  'move to': (x) => after(() => void (server.state.lies = x)),
  build: () => after(() => ['tumor', 'arteries'].forEach(server.build)),
  'build the tumor': () => after(() => server.build('tumor')),
  'lose the mask': () => after(() => void (server.state.images.masks = server.state.images.masks.filter(({ id }) => id !== 'tumor-mask'), delete server.meshes.get('tumor')!.segmentation_id)),
  'another person restores': (which) => after(() => void they.restore('tumor', one(reconstructions(), which)!)),
  'another person corrects': () => after(() => void they.correct('tumor', `${server.current('tumor')} theirs ${++count}`)),
  'take the tumor': () => takeCurrentSurface('tumor'),
  'take the arteries': () => takeCurrentSurface('arteries'),
  cut: () => objects().some((o) => o.mesh_id === 'tumor') && runOperation(cut, { meshId: 'tumor', piece: false }, 'Cut'),
  'cut a piece': (which) => objects().length && runOperation(cut, { meshId: one(objects(), which)!.mesh_id, piece: true }, 'Cut'),
  copy: (which) => objects().length && duplicateObject(one(objects(), which)!.mesh_id),
  sculpt: (which) => objects().length && runOperation(sculpt, { meshId: one(objects(), which)!.mesh_id }, 'Sculpt'),
  'sculpt a piece': (which) => objects(true).length && runOperation(sculpt, { meshId: one(objects(true), which)!.mesh_id }, 'Sculpt'),
  correct: () => {
    const base = baseVersion('tumor');
    const object = currentStage().objects.find((o) => o.mesh_id === 'tumor');
    return base && object && !object.locked && object.version_id === base && commitCorrection('tumor', shape(`${nameOfVersion(base)} mine ${++count}`), 'Correction');
  },
  restore: (which) => restoreVersion({ id: one(reconstructions(), which)!, kind: 'edited', number: 1 }, 'tumor'),
  reset: () => resetToReconstruction('tumor'),
  lock: () => setLocked('tumor', true),
  unlock: () => setLocked('tumor', false),
  'add a step': () => changePlan('Add step', (document) => ({ ...document, data: insertStage(document.data, document.data.active_stage_id!, 'Step', 'custom') })),
  'copy the step': () => changeData('Duplicate step', (data) => duplicateStage(data, data.active_stage_id!)),
  'delete the step': () => changeData('Delete step', (data) => removeStage(data, data.active_stage_id!)),
  'go to step': (which) => changeData('Go to step', (data) => ({ ...data, active_stage_id: one(data.stages, which)!.id }), { undoable: false }),
  update: () => updateFollowing(planData().stages[0].id),
  undo, redo,
  'show a version of a piece': (which) => {
    const piece = one(objects(true), which)?.mesh_id;
    const version = one([...server.versions.values()].filter(({ mesh_id }) => mesh_id === piece), which);
    return version && restoreVersion({ id: version.id, kind: 'simulated', number: version.number }, piece!);
  },
  'remove a piece': (which) => objects(true).length && removeObject(one(objects(true), which)!.mesh_id),
  save: store,
  /** The connection breaks when the server has done what the first request of saving asks for. */
  'lose an answer': async () => {
    server.state.after = (request) => {
      if (!/^(POST|PUT)/.test(request)) return;
      server.state.after = null;
      return networkDown();
    };
    await save();
    server.state.after = null;
  },
  /** From here on, pieces are stored without the surface that they were made from, as long as the server is not updated. */
  'use an older server': () => void (server.state.older = true),
  'update the server': async () => { await store(); server.state.older = false; await openStored(usePlan.getState().meta.id!); },
  open: async () => { await store(); await openStored(usePlan.getState().meta.id!); },
  'open the other plan': async () => {
    await store();
    await openStored(usePlan.getState().meta.id === plans.second ? plans.first : plans.second);
  },
  'keep as another plan': () => keepAsOther(false),
  'keep what another person deletes': () => keepAsOther(true),
};
async function run(action: string): Promise<void> {
  const [, name, which] = /^(.*?)(?: (\d+))?$/.exec(action)!;
  await ACTIONS[name](Number(which ?? 0));
}

const nameOfVersion = (id: string): string => (memory.has(id) ? nameIn(memory.get(id)) : server.versions.get(id)!.shape);
const placeOf = (version: string): number => Number(/@(\d+)/.exec(nameOfVersion(version))?.[1] ?? 0);
/** What is said about places and is not true, in all steps of the plan */
function wrong(): string[] {
  const { lies } = server.state;
  return planData().stages.flatMap((stage, i) => {
    const files = new Map(exportable('step', stage).map((item) => [item.id, item.place]));
    const arteries = stage.objects.find((o) => o.mesh_id === 'arteries');
    return stage.objects.flatMap((o) => {
      const mesh = findMesh(o.mesh_id)!;
      const isRight = placeOf(o.version_id) === lies;
      const side = (id: string, versionId: string) => ({ meshId: id, id, versionId, name: id });
      const row = arteries && { from: side(o.mesh_id, o.version_id), to: side('arteries', arteries.version_id) };
      const areBothRight = isRight && placeOf(arteries?.version_id ?? o.version_id) === lies;
      const doubted = row && placeOfDistance(row as never) !== null;
      const inFile = files.get(o.mesh_id);
      return [
        (noteOf(mesh, o.version_id)?.title === 'Not in the right place') === isRight && 'mark',
        // Two that were built at one place are at the right distance from each other, wherever that is, but the file says more.
        row && (areBothRight ? doubted : !doubted && placeOf(o.version_id) !== placeOf(arteries.version_id)) && 'distance',
        stage.id === currentStage().id && (placeInDoubt(o.mesh_id) === null) !== isRight && 'margin',
        (isRight ? inFile === 'changed' : inFile === 'known' || inFile === 'earlier') && 'file',
      ].filter((what) => what).map((what) => `${what as string} of ${mesh.name} in step ${i + 1} (${nameOfVersion(o.version_id)}, the series lies at ${lies})`);
    });
  });
}
/** Opens a case, does all of that and returns the first thing that is wrong then, with what has led to it. `savesItself`: after every change */
async function outcome(actions: readonly string[], savesItself = false): Promise<string | null> {
  closeWindow();
  startWorking();
  uploaded.clear();
  count = 0;
  server.state.older = false;
  const series = { id: 'mr', warnings: [] };
  server.state.images = { series: [series], masks: ['tumor', 'arteries'].map((id) => ({ id: `${id}-mask`, series_id: 'mr' })) };
  const anatomy = ['tumor', 'arteries'].map((id) => {
    server.anatomy(id, id);
    server.meshes.get(id)!.segmentation_id = `${id}-mask`;
    return server.mesh(id);
  });
  Object.assign(plans, { first: await open(...anatomy), second: await otherPlan() });
  useCase.setState({ series: await api.series.list('case'), segmentations: await api.segmentations.list('case') });
  note('Opened');
  await save();
  for (const [i, action] of actions.entries()) {
    said.length = 0;
    await run(action);
    if (savesItself) await store();
    const found = [...said.filter((what) => what.startsWith('error')), ...wrong()];
    if (found.length) return `${actions.slice(0, i + 1).join(', ')}: ${found.join('; ')}`;
  }
  return null;
}

beforeEach(startWorking);
afterEach(closeWindow);

describe('what is said about the places of surfaces is true', () => {
  it.each([
    ['for a piece that is cut again from a new surface', 'cut a piece, move to 30, build, take the tumor, update, open'],
    ['for one that is cut again from an earlier surface', 'move to 30, build, take the tumor, cut a piece, move to 0, save, move to 30, restore 0, update, open'],
    ['for a piece that was changed by hand, which an update leaves alone', 'add a step, cut a piece, sculpt a piece, move to 30, build, take the tumor, update, open'],
    ['for a copy, whatever its structure is later', 'copy, move to 30, build, take the tumor, open, move to 0, take the tumor'],
    ['for a copy of a copy, before and after all of them are stored', 'copy, copy 2, move to 30, save, build, take the tumor, open'],
    ['for the objects of a plan that is open while the series is moved', 'cut a piece, save, open, move to 30, move to 0, build, move to 30'],
    ['for the objects of a plan that is kept as another one', 'cut a piece, move to 30, build, take the tumor, keep as another plan, open, open the other plan'],
    ['for a copy of a copy in a plan that is opened and kept as another one', 'copy, copy 1, move to 30, open, keep as another plan'],
    ['for what remains of a plan that somebody has deleted', 'move to 30, build, sculpt, open, keep what another person deletes, move to 0, move to 30'],
    ['for the pieces of a plan that somebody has deleted', 'cut a piece, open, move to 30, build, keep what another person deletes, open, update'],
    ['for a copy of a piece that was cut again', 'cut a piece, move to 30, build, take the tumor, update, copy 1, open, move to 0'],
    ['for a piece that was cut from one that was cut again', 'cut a piece, move to 30, build, take the tumor, update, cut a piece 1, open, move to 0'],
    ['for a piece that was cut again and changed, when somebody deletes the plan', 'cut a piece, move to 60, build, take the tumor, update, sculpt a piece 0, keep what another person deletes, move to 0'],
    ['for what a later step shows of it then, when the step is gone that has made it', 'cut a piece, move to 60, build, take the tumor, update, sculpt a piece 0, add a step, go to step 1, delete the step, keep what another person deletes, move to 0'],
    ['for one that was cut again before the plan was opened, when somebody deletes it', 'cut a piece, move to 60, build, take the tumor, update, open, keep what another person deletes, move to 0'],
    ['for its first shape, which a step shows again then', 'cut a piece, move to 60, build, take the tumor, update, show a version of a piece 0, copy the step, show a version of a piece 1, open, keep what another person deletes, move to 0'],
    ['for a piece of a piece that was never stored', 'cut, cut a piece 0, cut a piece 1, remove a piece 0, add a step, go to step 1, delete the step, save, move to 30'],
    ['for a piece of a piece that is in no step any more, when somebody deletes the plan', 'cut a piece 0, cut a piece 1, save, remove a piece 0, add a step, go to step 1, delete the step, open, keep what another person deletes, move to 30'],
    ['for a piece of which only the changed shape was stored', 'move to 30, build, cut a piece 0, sculpt a piece 0, add a step, go to step 1, delete the step, save, move to 0, build'],
    ['for one that was cut again, and of which only the changed shape was stored since', 'cut a piece, save, move to 30, build, take the tumor, update, sculpt a piece 0, add a step, go to step 1, delete the step, open, move to 0'],
    ['for the same one in the window in which that was stored', 'cut a piece, save, move to 30, build, take the tumor, update, sculpt a piece 0, add a step, go to step 1, delete the step, save, move to 0'],
    ['for a copy of a copy of a piece from before the plan was opened', 'cut a piece, open, move to 60, copy 1, copy 2'],
    ['for a correction that the server has stored without an answer', 'correct, lose an answer, save, move to 30, move to 0'],
    ['for one of which that is not known yet when there is a new surface', 'move to 60, correct, lose an answer, build, save, move to 0'],
    ['for a piece that does not tell where it was cut, from a surface that a later step keeps', 'use an older server, cut, move to 30, build, cut a piece, open, update the server'],
    ['for one that does not, in a plan that is kept as another one', 'use an older server, cut a piece, update the server, move to 60, build, keep as another plan'],
  ])('%s', async (_what, session) => {
    expect(await outcome(session.split(', '))).toBeNull();
    expect(await outcome(session.split(', '), true), 'saved after every change').toBeNull();
  });

  it('in hundreds of sessions in which all of this happens in any order', async () => {
    let seed = 1;
    /** mulberry32 */
    const random = (below: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) % below;
    };
    const names = Object.keys(ACTIONS).filter((name) => !name.endsWith(' server'));
    for (let n = 0; n < 400; n++) {
      const session = Array.from({ length: 10 }, () => {
        const name = names[random(names.length)];
        return name === 'move to' ? `${name} ${30 * random(3)}` : `${name} ${random(4)}`;
      });
      expect(await outcome(session, n % 2 === 1), `session ${n + 1}`).toBeNull();
    }
  }, 60_000);
});
