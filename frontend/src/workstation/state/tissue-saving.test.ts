/** What is sent to the server of the tumors that a surface has tissue of, and that a stored surface is never changed for it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Matrix4Elements, TissueRecord } from '@/lib/api/types';
import { useCase } from './case';
import { commit, commitCorrection, placeInStep, replaceReconstruction } from './operations';
import { currentStage, undo } from './plan';
import { closeWindow, networkDown, note, open, planId, shownVersion, startWorking, status } from './saving.fixtures';
import { loadPlan, showPlan } from './show-plan';
import { server, shape, they } from './stand-in.fixtures';
import { save, saveAsBranch } from './sync';
import { recordOf, resetTissue } from './tissue';

vi.mock('@/lib/api/client', async (original) => (await import('./stand-in.fixtures')).withStandIn(await original<typeof import('@/lib/api/client')>()));
vi.mock('../session', async (original) => (await import('./stand-in.fixtures')).withStandInSession(await original<typeof import('../session')>()));
vi.mock('@/components/ui', async (original) => (await import('./stand-in.fixtures')).withStandInUser(await original<typeof import('@/components/ui')>()));

const TWICE: Matrix4Elements = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1];
const PART = { name: 'Tumor (part)', structure: 'tumor', group: 'Tumor', color: '#ffffff', opacity: 1, parentMeshId: 'tumor', label: 'Part' };
/** What the server has of the surfaces with these names, in the order in which they were stored */
const stored = (...names: string[]): (TissueRecord | undefined)[] => [...server.versions.values()].filter((v) => names.includes(v.shape)).map((v) => v.tissue);
const record = (tumors: string[], scale: number | null = 1, other = false): TissueRecord => ({ scale, tumors, other });
/** The part of the divided tumor that lies on this side of the cut */
const on = (side: number): string[] => ['tumor', expect.stringMatching(new RegExp(`^[0-9a-f]{32}\\.${side}$`)) as string];
const named = (name: string) => currentStage().objects.find((o) => useCase.getState().meshes.find((m) => m.id === o.mesh_id)!.name === name)!;

async function openTumors(): Promise<void> {
  const [tumor, second, edema] = [server.anatomy('tumor', 'Tumor'), server.anatomy('second', 'Second'), server.anatomy('edema', 'Edema')];
  server.meshes.get('second')!.structure = 'tumor';
  await open(tumor, { ...second, structure: 'tumor' }, edema);
}
const divide = () => commit('separate', { label: 'Separate', changes: [{ meshId: 'tumor', mesh: shape('rest') }], created: [{ ...PART, mesh: shape('part'), partOf: 'tumor' }, { ...PART, name: 'Cavity', structure: 'cavity', mesh: shape('cavity') }, { ...PART, name: 'Tumor (copy)', mesh: shape('copy') }] });

beforeEach(startWorking);
afterEach(closeWindow);

describe('the record that is stored with a surface', () => {
  it('says what it was made of, and names tumors by the ids that the server knows', async () => {
    await openTumors();
    await divide();
    await save();
    expect(stored('rest', 'part')).toEqual([{ ...record(['tumor']), pieces: [on(0)] }, { ...record(['tumor']), pieces: [on(1)] }]);
    expect(new Set(stored('rest', 'part').map((tissue) => tissue!.pieces![0][1].split('.')[0])).size).toBe(1);
    expect(stored('cavity', 'copy')).toEqual([record([]), record([])]);
    // The part has its final ids by now.
    const part = named('Tumor (part)');
    expect(part.mesh_id.startsWith('local-')).toBe(false);
    await commit('merge', { label: 'Merge', changes: [{ meshId: part.mesh_id, mesh: shape('both'), joins: ['second'] }], removed: ['second'] });
    await commit('merge', { label: 'Merge', changes: [{ meshId: 'edema', mesh: shape('mixed'), joins: ['tumor'] }], removed: ['tumor'] });
    await save();
    expect(stored('both', 'mixed')).toEqual([{ ...record(['tumor', 'second']), pieces: [on(1), ['second']] }, { ...record(['tumor'], 1, true), pieces: [on(0)] }]);
    expect(status()).toBe('saved');
  });

  it('is the same when what was made from it is stored together with it, or after an interruption', async () => {
    await openTumors();
    await divide();
    const part = named('Tumor (part)').mesh_id;
    placeInStep('Scale', { mesh_id: part, transform: TWICE });
    await commit('carve', { label: 'Aspirate', changes: [{ meshId: part, mesh: shape('smaller') }] });
    let uploads = 0;
    server.state.before = (request) => (request.startsWith('POST /meshes') && ++uploads === 3 ? networkDown() : undefined);
    await save();
    expect(status()).toBe('failed');
    server.state.before = null;
    await save();
    expect(stored('rest', 'part', 'smaller')).toEqual([record(['tumor']), record(['tumor']), record(['tumor'], 8)].map((tissue, i) => ({ ...tissue, pieces: [on(Math.min(i, 1))] })));
  });

  it('makes a version of its own of a shape that is there with another one', async () => {
    await openTumors();
    await commit('carve', { label: 'Aspirate', changes: [{ meshId: 'tumor', mesh: shape('rest') }] });
    await save();
    const first = shownVersion('tumor');
    undo();
    placeInStep('Scale', { mesh_id: 'tumor', transform: TWICE });
    await commit('carve', { label: 'Aspirate', changes: [{ meshId: 'tumor', mesh: shape('rest') }] });
    await save();
    expect(stored('rest')).toEqual([record(['tumor']), record(['tumor'], 8)]);
    expect(shownVersion('tumor')).not.toBe(first);
    // Done once more in the same way, it is the one that is there.
    const second = shownVersion('tumor');
    undo();
    await commit('carve', { label: 'Aspirate', changes: [{ meshId: 'tumor', mesh: shape('rest') }] });
    await save();
    expect([shownVersion('tumor'), stored('rest')]).toEqual([second, [record(['tumor']), record(['tumor'], 8)]]);
  });

  it('is that of the structure for a correction which the case does not get', async () => {
    await openTumors();
    const corrected = (await commitCorrection('tumor', shape('corrected'), 'Correct'))!;
    await commit('carve', { label: 'Aspirate', changes: [{ meshId: 'tumor', mesh: shape('rest') }] });
    // The case keeps its surface. The operation still began with the correction.
    replaceReconstruction('tumor', 'tumor-v1', 'Restore', corrected);
    await save();
    expect([...server.versions.values()].filter((v) => v.shape === 'corrected').map((v) => [v.kind, v.tissue])).toEqual([['simulated', record(['tumor'])]]);
    expect(stored('rest')).toEqual([record(['tumor'])]);
  });

  it('goes along into the copies that another plan gets', async () => {
    await openTumors();
    await divide();
    await save();
    they.save(planId());
    note('Mine');
    await save();
    expect(status()).toBe('conflict');
    const before = named('Tumor (part)');
    await saveAsBranch('Plan 1 (mine)');
    const copy = named('Tumor (part)');
    expect(copy.mesh_id).not.toBe(before.mesh_id);
    expect(server.versions.get(copy.version_id)!.tissue).toEqual({ ...record(['tumor']), pieces: [on(1)] });
    expect(server.versions.get(copy.version_id)!.tissue).toEqual(server.versions.get(before.version_id)!.tissue);
    expect(server.versions.get(named('Tumor (copy)').version_id)!.tissue).toEqual(record([]));
  });

  it('goes along when the plan is deleted elsewhere before anything here has asked what is left of the tumor', async () => {
    await openTumors();
    await commit('carve', { label: 'Aspirate', changes: [{ meshId: 'tumor', mesh: shape('rest') }] });
    await save();
    resetTissue();
    showPlan(await loadPlan(planId()));
    await vi.advanceTimersByTimeAsync(0);
    they.removePlan(planId());
    note('Mine');
    await save();
    expect(status()).toBe('conflict');
    await saveAsBranch('Plan 1 (mine)');
    expect(server.versions.get(shownVersion('tumor')!)).toMatchObject({ shape: 'rest', tissue: record(['tumor']) });
  });

  it('comes along with a plan, so that nothing else is asked for when it is opened', async () => {
    await openTumors();
    for (const id of ['tumor', 'second', 'edema']) await commit('carve', { label: 'Aspirate', changes: [{ meshId: id, mesh: shape(`less of ${id}`) }] });
    await save();
    delete server.versions.get(shownVersion('edema')!)!.tissue; // as in an older plan
    resetTissue();
    server.state.requests = [];
    showPlan(await loadPlan(planId()));
    await vi.advanceTimersByTimeAsync(0);
    expect(server.state.requests).toEqual([`GET /plans/${planId()}`, 'GET /meshes']);
    const said = () => ['tumor', 'second', 'edema'].map((id) => recordOf(useCase.getState().meshes.find((m) => m.id === id)!, shownVersion(id)!));
    expect(said()).toEqual([record(['tumor']), record(['second']), null]);
    // What is known stays known when the server no longer has it.
    server.versions.delete(shownVersion('tumor')!);
    await loadPlan(planId());
    expect(said()[0]).toEqual(record(['tumor']));
  });

  it('is left out for what was made from a surface without one, and is read before it is needed', async () => {
    await openTumors();
    await commit('carve', { label: 'Aspirate', changes: [{ meshId: 'tumor', mesh: shape('rest') }] });
    await save();
    // Opened later, nothing is known here of what the plan has made.
    const version = shownVersion('tumor')!;
    const tumor = useCase.getState().meshes.find((m) => m.id === 'tumor')!;
    resetTissue();
    expect(recordOf(tumor, version)).toBeUndefined();
    await commit('carve', { label: 'Aspirate', changes: [{ meshId: 'tumor', mesh: shape('less') }] });
    await save();
    expect(stored('less')).toEqual([record(['tumor'])]);
    // An older plan has stored it without a record.
    delete server.versions.get(version)!.tissue;
    resetTissue();
    undo();
    await commit('carve', { label: 'Aspirate', changes: [{ meshId: 'tumor', mesh: shape('least') }] });
    await save();
    expect(stored('least')).toEqual([undefined]);
  });
});
