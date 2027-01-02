/** Somebody who may only look at a case: the files they get, and a plan that is stored by somebody else meanwhile. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '@/lib/api/client';
import type { Measurement, StageObject } from '@/lib/api/types';
import { refreshImagery, useCase } from './case';
import { exportMeasurements, exportModels, exportReport } from './exports';
import { changeObject, changePlan, changeStage, currentStage, planData, undo, usePlan } from './plan';
import { closeWindow, networkDown, open, shownVersion, startWorking, status, storedData } from './saving.fixtures';
import { loadPlan, showPlan } from './show-plan';
import { asked, said, server, they } from './stand-in.fixtures';
import { ensureStored } from './sync';
import { useUi } from './ui';

vi.mock('@/lib/api/client', async (original) => ({ ...(await import('./stand-in.fixtures')).withStandIn(await original<typeof import('@/lib/api/client')>()), saveFile: vi.fn() }));
vi.mock('../session', async (original) => (await import('./stand-in.fixtures')).withStandInSession(await original<typeof import('../session')>()));
vi.mock('@/components/ui', async (original) => (await import('./stand-in.fixtures')).withStandInUser(await original<typeof import('@/components/ui')>()));
vi.mock('../views/still', () => ({ drawStill: () => undefined, releaseStills: () => undefined, stillCanvas: () => undefined }));

type Models = Parameters<typeof api.exports.models>[1];
/** What the server was asked for */
let files: { models: Models[]; tables: string[]; reports: number };
let id: string;

beforeEach(async () => {
  startWorking();
  files = { models: [], tables: [], reports: 0 };
  const file = { blob: new Blob(['file']), filename: 'file' };
  Object.assign(api, { exports: { models: async (_case: string, body: Models) => (files.models.push(body), file) } });
  Object.assign(api.plans, { measurementsCsv: async (plan: string) => (files.tables.push(plan), file), report: async () => ((files.reports += 1), file) });
  id = await open(server.anatomy('skull', 'Skull'), server.anatomy('tumor', 'Tumor'));
  server.state.permission = 'view';
  useCase.setState((s) => ({ readOnly: true, case: { ...s.case!, permission: 'view' } }));
  showPlan(await loadPlan(id));
});
afterEach(closeWindow);

const show = (mesh: string, change: Partial<StageObject>) => changeObject('Change', mesh, change);
const measure = (label: string) => changeStage('Measure', (stage) => ({ ...stage, measurements: [...stage.measurements, { id: label, type: 'distance', label, value: 12, unit: 'mm', points: [], mesh_version_ids: [] } as unknown as Measurement] }));
/** The owner has built the tumor again, and the list of this window is read again. */
async function buildsTumor(): Promise<string> {
  const version = they.correct('tumor', 'built again');
  await refreshImagery();
  return version;
}
const report = () => exportReport({ format: 'pdf', stageIds: [], slices: false, sections: [], notes: '' }, () => undefined);

describe('the models of a step', () => {
  const models = async (...meshIds: string[]) => {
    await exportModels({ source: 'step', meshIds, format: 'glb', space: 'RAS', combined: true });
    return files.models.at(-1)!.items;
  };

  it('are the surfaces on the screen, also those that the case got after the plan was stored', async () => {
    const version = await buildsTumor();
    server.anatomy('brain', 'Brain');
    await refreshImagery();
    expect([shownVersion('tumor'), storedData(id).stages[0].objects.map((o) => o.version_id)]).toEqual([version, ['skull-v1', 'tumor-v1']]);
    expect((await models('tumor', 'brain')).map((item) => item.mesh_version_id)).toEqual([version, 'brain-v1']);
  });

  it('look as they do on the screen', async () => {
    show('skull', { opacity: 0.3, color: '#123456' });
    expect(await models('skull')).toEqual([{ mesh_version_id: 'skull-v1', name: 'Skull', color: '#123456', opacity: 0.3 }]);
  });
});

describe('what is said of a file that is made from the stored plan', () => {
  it('is nothing when a structure was hidden, and shown again', async () => {
    show('skull', { visible: false });
    show('skull', { visible: true });
    expect([status(), await report()]).toEqual(['dirty', null]);
    show('skull', { visible: false });
    undo();
    expect([status(), await report()]).toEqual(['dirty', null]);
  });

  it('is nothing when a structure was taken off the critical ones, and put back', async () => {
    const critical = (...ids: string[]) => changePlan('Critical', (d) => ({ ...d, data: { ...d.data, critical_mesh_ids: ids } }));
    server.plans.get(id)!.data.critical_mesh_ids = ['skull', 'tumor'];
    showPlan(await loadPlan(id));
    critical('tumor');
    expect(await report()).not.toBeNull();
    critical('tumor', 'skull');
    expect([status(), await report()]).toEqual(['dirty', null]);
  });

  it('is for the table that a part of a tumor was hidden, which changes what is left of it', async () => {
    server.anatomy('part', 'Tumor, part');
    Object.assign(server.meshes.get('part')!, { origin: 'simulation', structure: 'tumor' });
    await refreshImagery();
    changeStage('Divide', (stage) => ({ ...stage, objects: [...stage.objects.filter((o) => o.mesh_id !== 'part'), { ...stage.objects[0], mesh_id: 'part', version_id: 'part-v1', visible: true }] }));
    server.plans.get(id)!.data = structuredClone(planData());
    showPlan(await loadPlan(id));
    show('skull', { visible: false });
    expect(await exportMeasurements()).toBeNull();
    show('part', { visible: false });
    expect(await exportMeasurements()).toMatchObject({ description: 'What you changed here is not stored, and so it is not in the table.' });
  });

  it('is that it does not have what this person has changed', async () => {
    const remark = (file: string) => ({ title: `The ${file} shows the plan as it is stored`, description: `What you changed here is not stored, and so it is not in the ${file}.` });
    show('skull', { visible: false });
    expect(await report()).toEqual(remark('report'));
    // A table has no pictures: what is hidden on the screen is no difference.
    expect(await exportMeasurements()).toBeNull();
    measure('Mine');
    expect(await exportMeasurements()).toEqual(remark('table'));
    expect([files.tables, storedData(id).stages[0].measurements]).toEqual([[id, id], []]);
  });

  it('is that it has the earlier surface of a structure, and not that this person has changed anything', async () => {
    await buildsTumor();
    const remark = (file: string) => ({ title: `The ${file} shows the plan as it is stored`, description: `The case got another surface of “Tumor” since. The ${file} has the earlier one.` });
    expect([await report(), await exportMeasurements()]).toEqual([remark('report'), remark('table')]);
  });
});

describe('a plan that somebody else has stored meanwhile', () => {
  const NEWER = 'A newer version of this plan was stored elsewhere. Look at it first, then try again.';
  const OPEN = 'info: A newer version of this plan is open (It was stored elsewhere in the meantime. Everything is shown as it was stored.)';
  const now = () => ({ revision: usePlan.getState().meta.revision, conflict: usePlan.getState().conflict, dialog: useUi.getState().dialog });

  it('is opened without a question when this person has only looked around: nothing of it could be kept', async () => {
    show('skull', { visible: false });
    they.save(id);
    await expect(ensureStored()).rejects.toThrow(NEWER);
    expect([said, asked.requests, now(), status()]).toEqual([[OPEN], [], { revision: 2, conflict: null, dialog: null }, 'saved']);
    expect(currentStage().objects.every((object) => object.visible)).toBe(true);
    // The next time there is a report.
    expect([await report(), files.reports]).toEqual([null, 1]);
  });

  it('is opened after a question when this person has measured something, which cannot be stored', async () => {
    measure('Mine');
    they.save(id);
    asked.answer = false;
    await expect(ensureStored()).rejects.toThrow(NEWER);
    const question = {
      title: 'A newer version of this plan was stored elsewhere', confirmLabel: 'Open the newer version',
      body: 'You can only view this case, so what you measured or noted here cannot be stored. It is lost when the newer version opens.',
    };
    expect([asked.requests, said, now(), planData().stages[0].measurements.map(({ label }) => label)]).toEqual([[question], [], { revision: 1, conflict: null, dialog: null }, ['Mine']]);
    asked.answer = true;
    await expect(ensureStored()).rejects.toThrow(NEWER);
    expect([asked.requests.length, said, now(), planData().stages[0].measurements]).toEqual([2, [OPEN], { revision: 2, conflict: null, dialog: null }, []]);
  });

  it('is the one that is open when only its mark has changed, and nobody is asked', async () => {
    measure('Mine');
    they.prefer(id);
    expect(await ensureStored()).toBe(id);
    expect([asked.requests, said, now(), usePlan.getState().meta.preferred, planData().stages[0].measurements.length]).toEqual([[], [], { revision: 2, conflict: null, dialog: null }, true, 1]);
  });

  it('leaves everything as it is when it cannot be read', async () => {
    show('skull', { visible: false });
    they.save(id);
    server.state.before = (request) => (request === `GET /plans/${id}` ? networkDown() : undefined);
    await expect(ensureStored()).rejects.toThrow('The server cannot be reached.');
    expect([now(), currentStage().objects.map((object) => object.visible)]).toEqual([{ revision: 1, conflict: null, dialog: null }, [false, true]]);
  });
});
