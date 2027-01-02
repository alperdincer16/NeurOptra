import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/components/ui';
import type { Mesh } from '@/lib/api/types';
import { icosphere, translated, tube } from '@/lib/geometry/testing/shapes';
import { openBench, resetBench, serveSurface, showAs } from './analysis.fixtures';
import { findMesh, useCase } from './case';
import { distanceSetup, distanceText, distanceTone, keptAs, measureDistances, placeInDoubt, placeOfDistance, useDistances } from './distances';
import { exportable } from './exports';
import { currentSurfaceFor, duplicateObject, takeCurrentSurface } from './objects';
import { commit } from './operations';
import { changePlan, currentStage, localVersions, planData, uploaded } from './plan';
import { insertStage } from './plan-data';
import { sourceOf } from './places';
import { followMeshes } from './workspace';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

type Id = 'tumor' | 'arteries';
/** A tumor and a vessel 3 mm beside it, as they are built while their series lies this far to the side */
const SHAPES = { tumor: (x: number) => translated(icosphere(10, 4), [x, 0, 0]), arteries: (x: number) => translated(tube(1, 40, 24, 8, true), [14 + x, 0, -20]) };
/** What the server knows: where the series lies, and where it lay when each surface was built */
const server = { lies: 0, builtAt: new Map<string, number>() };

/** The case is read again. Both structures belong to the same series. */
function refresh(change: (mesh: Mesh) => Partial<Mesh> = () => ({}), follow = true): void {
  const before = useCase.getState().meshes;
  const meshes = before.map((mesh) => {
    if (mesh.origin === 'simulation') return mesh;
    const next = { ...mesh, ...change(mesh) };
    const left_behind_ids = [...server.builtAt].filter(([id, at]) => id.startsWith(mesh.id) && at !== server.lies).map(([id]) => id);
    const left_behind = left_behind_ids.includes(next.current_version.id);
    return { ...next, left_behind_ids, left_behind, outdated: left_behind };
  });
  useCase.setState({ meshes });
  if (follow) followMeshes(meshes, before);
}
/** The series gets another place. */
const moveTo = (x: number): void => {
  server.lies = x;
  refresh();
};
/** Structures are built again where the series lies now. `follow: false`: while the plan is closed. */
function build(version: number, ids: Id[] = ['tumor', 'arteries'], follow = true): void {
  for (const id of ids) {
    serveSurface(`${id}-v${version}`, SHAPES[id](server.lies));
    server.builtAt.set(`${id}-v${version}`, server.lies);
  }
  refresh((mesh) => (ids.includes(mesh.id as Id) ? { reconstruction_ids: [...mesh.reconstruction_ids, `${mesh.id}-v${version}`], current_version: { ...mesh.current_version, id: `${mesh.id}-v${version}`, number: version } } : {}), follow);
}

const said: string[] = [];
beforeEach(async () => {
  resetBench();
  uploaded.clear();
  said.length = 0;
  for (const kind of ['info', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(((title: string) => void said.push(title)) as never);
  server.lies = 0;
  server.builtAt = new Map([['tumor-v1', 0], ['arteries-v1', 0]]);
  const images = (id: string): Partial<Mesh> => ({ origin: 'imaging', segmentation_id: `${id}-mask`, outdated: false, left_behind: false, current_version: { id: `${id}-v1`, number: 1, triangle_count: 300 } as Mesh['current_version'] });
  await openBench({ tumor: SHAPES.tumor(0), arteries: SHAPES.arteries(0) }, { meshes: { tumor: images('tumor'), arteries: images('arteries') } });
  useCase.setState({ series: [{ id: 'mr', warnings: [] }] as never, segmentations: [{ id: 'tumor-mask', series_id: 'mr' }, { id: 'arteries-mask', series_id: 'mr' }] as never });
});

/** How far the structures of the step are from each other, and what is said about that */
async function rows(): Promise<string[]> {
  measureDistances(distanceSetup(planData(), currentStage()), true);
  await vi.waitFor(() => { if (useDistances.getState().result?.status !== 'ready') throw new Error('still running'); });
  return useDistances.getState().result!.rows.map((row) => {
    const place = placeOfDistance(row);
    return [`${row.from.name} to ${row.to.name} ${distanceText(row)} mm`, distanceTone(row, place), place?.label].filter(Boolean).join(', ');
  });
}
const RIGHT = ['Tumor to Arteries 3.0 mm, warn'];
const shown = (): string[] => currentStage().objects.map((o) => o.version_id);

describe('a plan that shows an earlier surface than the case has', () => {
  it('says so as soon as the series was moved in between, until it gets the new surfaces', async () => {
    expect(await rows()).toEqual(RIGHT);
    // While the plan was closed
    server.lies = 30;
    build(2, ['tumor', 'arteries'], false);
    expect(shown()).toEqual(['tumor-v1', 'arteries-v1']);
    expect(await rows()).toEqual(['Tumor to Arteries 3.0 mm, warn, Out of date']);
    await takeCurrentSurface('arteries');
    expect(await rows()).toEqual(['Tumor to Arteries 33.0 mm, warn, Out of date']);
    const [row] = useDistances.getState().result!.rows;
    expect(placeOfDistance(row)!.description).toBe('Tumor: Its series was moved after it was made or imported, so it lies where the series lay before. The case has another surface by now, which was made where the series lies.');
    expect(keptAs(row)!.label).toBe('Distance from Tumor to Arteries (out of date)');
    await takeCurrentSurface('tumor');
    expect(await rows()).toEqual(RIGHT);
  });

  it('says nothing while the series has stayed in its place', async () => {
    build(2, ['tumor', 'arteries'], false);
    expect(shown()).toEqual(['tumor-v1', 'arteries-v1']);
    expect(currentSurfaceFor('tumor')).not.toBeNull();
    expect(await rows()).toEqual(RIGHT);
  });

  it('says so of one that was kept by a lock, once that is gone and the series was moved', async () => {
    build(2);
    showAs('tumor', { locked: true });
    build(3);
    showAs('tumor', { locked: false });
    expect([shown(), await rows()]).toEqual([['tumor-v2', 'arteries-v3'], RIGHT]);
    moveTo(30);
    build(4);
    expect([shown(), await rows()]).toEqual([['tumor-v2', 'arteries-v4'], ['Tumor to Arteries 33.0 mm, warn, Out of date']]);
  });

  it('goes on with the new surface where a lock has kept one in between', async () => {
    build(2);
    showAs('tumor', { locked: true });
    build(3);
    said.length = 0;
    moveTo(30);
    build(4);
    expect([shown(), await rows(), said]).toEqual([['tumor-v4', 'arteries-v4'], RIGHT, ['“Tumor” was changed elsewhere']]);
  });

  it('keeps what lies with its series when the case goes back to a surface that does not', async () => {
    moveTo(30);
    build(2);
    showAs('tumor', { locked: true });
    refresh((mesh) => (mesh.id === 'tumor' ? { current_version: { ...mesh.current_version, id: 'tumor-v1', number: 1 } } : {}));
    expect(findMesh('tumor')!.left_behind).toBe(true);
    expect([shown(), await rows()]).toEqual([['tumor-v2', 'arteries-v2'], RIGHT]);
  });
});

describe('what a step has made of an earlier surface', () => {
  const smaller = (x: number) => translated(icosphere(9, 4), [x, 0, 0]);
  const cut = (x: number, created = false) => commit('cut', {
    label: 'Cut', changes: [{ meshId: 'tumor', mesh: smaller(x), label: 'Cut' }],
    created: created ? [{ name: 'Tumor (part)', structure: 'tumor', group: 'Tumor', color: '#ffffff', opacity: 1, parentMeshId: 'tumor', label: 'Cut', mesh: smaller(x) }] : [],
  });
  const marks = async () => (await rows()).map((row) => row.replace(/ to Arteries [\d.]+ mm, \w+/, ''));
  const addStep = (name: string) => changePlan('Add step', (document) => ({ ...document, data: insertStage(document.data, currentStage().id, name, 'custom') }));

  it('lies where that surface does, also once it is stored', async () => {
    addStep('Later');
    await cut(0);
    moveTo(30);
    build(2, ['tumor', 'arteries'], false);
    await takeCurrentSurface('arteries');
    const version = currentStage().objects[0].version_id;
    expect([version.startsWith('local-'), await marks()]).toEqual([true, ['Tumor, Out of date']]);
    uploaded.set('tumor-s1', localVersions.get(version)!);
    localVersions.delete(version);
    await import('../session').then(({ session }) => session().meshes.put('tumor-s1', smaller(0)));
    showAs('tumor', { version_id: 'tumor-s1' });
    expect(await marks()).toEqual(['Tumor, Out of date']);
    // And when the case was read since: then the server says it
    uploaded.clear();
    refresh();
    expect(await marks()).toEqual(['Tumor']);
    server.builtAt.set('tumor-s1', 0);
    refresh();
    expect(await marks()).toEqual(['Tumor, Out of date']);
  });

  it('is told for a piece by the surface that it was cut from, not by the one that the plan began with', async () => {
    const first = currentStage().id;
    addStep('Before');
    await cut(0, true);
    expect(await marks()).toEqual(['Tumor', 'Tumor (part)']);
    moveTo(30);
    build(2, ['tumor', 'arteries'], false);
    await takeCurrentSurface('arteries');
    expect(await marks()).toEqual(['Tumor, Out of date', 'Tumor (part), Out of date']);
    expect(exportable('step', currentStage()).map(({ name, place }) => [name, place])).toEqual([['Tumor', 'changed'], ['Arteries', 'known'], ['Tumor (part)', 'changed']]);
    // A step that was given the new surface by hand, and then cut
    changePlan('Go to the first step', (document) => ({ ...document, data: { ...document.data, active_stage_id: first } }));
    addStep('After');
    showAs('tumor', { version_id: 'tumor-v2' });
    await cut(30, true);
    expect(await marks()).toEqual(['Tumor', 'Tumor (part)']);
    const part = currentStage().objects.find((o) => o.mesh_id.startsWith('local-'))!;
    expect(sourceOf(findMesh(part.mesh_id)!).left_behind).toBe(false);
  });

  it('is told for a copy by the surface that its step shows', async () => {
    addStep('Before');
    await duplicateObject('tumor');
    moveTo(30);
    build(2, ['tumor', 'arteries'], false);
    await takeCurrentSurface('arteries');
    const copy = currentStage().objects.find((o) => o.mesh_id.startsWith('local-'))!;
    expect(placeInDoubt(copy.mesh_id)?.label).toBe('Out of date');
  });
});
