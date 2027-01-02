import { createElement, type ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { revealSection, toast, Tooltip } from '@/components/ui';
import type { Case, FlapPose, Mesh, MeshVersion, Segmentation, Series } from '@/lib/api/types';
import { mergeMeshes } from '@/lib/geometry/parts';
import { box, flipped, icosphere, withoutFaces } from '@/lib/geometry/testing/shapes';
import { weldExact } from '@/lib/geometry/weld';
import { IDENTITY } from '@/lib/vec';
import { foldFlap, type FlapFold } from '@/lib/surgery/flap';
import { session } from '../session';
import { findMesh, useCase } from '../state/case';
import { setSelection } from '../state/edit';
import { addStep, openBench, place, shownIn, structure } from '../state/edit.fixtures';
import { beforeFolding, measureObject, resetMeasures } from '../state/measures';
import { checkSurface } from '../state/mesh-tools';
import { CHANGED_FLAP, commitCorrection } from '../state/operations';
import { noteOf } from '../state/places';
import { changeStage, currentStage, planData, undo, usePlan } from '../state/plan';
import { setView, view } from '../state/view';
import { MeshProperties } from './mesh-properties';
import { markupOf, wordsOf } from './panel.fixtures';

vi.mock('../session', async (original) => {
  const bench = { current: null as unknown };
  return { ...(await original<typeof import('../session')>()), bench, hasSession: () => bench.current !== null, session: () => bench.current };
});

// Nothing is loaded while a panel is looked at here.
vi.mock('../hooks', async () => {
  const { session } = await import('../session');
  return { useMeshes: () => session().meshes };
});

// The elements are kept as they are made, to press them and to read their tooltips.
type Made = ReactElement<Record<string, unknown>>;
const stand = vi.hoisted(() => ({ made: [] as unknown[], onMade: null as ((element: { props: Record<string, unknown> }) => void) | null }));
vi.mock('react/jsx-dev-runtime', async (original) => {
  const real = await original<{ jsxDEV: (...given: unknown[]) => unknown }>();
  return { ...real, jsxDEV: (...given: unknown[]) => {
    const element = real.jsxDEV(...given);
    stand.made.push(element);
    stand.onMade?.(element as Made);
    return element;
  } };
});

// Every picture of a panel starts anew here. While `kept` is set, its states go on from one picture to the next, told apart by their order.
const states = vi.hoisted(() => ({ kept: null as unknown[] | null, asked: 0 }));
vi.mock('react', async (original) => {
  const real = await original<typeof import('react')>();
  return { ...real, useState: (first: unknown) => {
    const { kept } = states;
    if (!kept) return real.useState(first);
    const i = states.asked++;
    if (!(i in kept)) kept[i] = typeof first === 'function' ? first() : first;
    return [kept[i], (next: unknown) => void (kept[i] = typeof next === 'function' ? next(kept[i]) : next)];
  } };
});

it('shows what a check found for the size in which the step shows the structure', async () => {
  const version = { id: 'tumor-v1', kind: 'original', number: 1, triangle_count: 1280, area_cm2: 12.5, volume_ml: 4.1 } as MeshVersion;
  await openBench({ tumor: icosphere(10, 8) }, [structure('tumor', { original_version: version, current_version: version })]);
  setView({ mode: 'edit' });
  const { id } = currentStage();
  const said = (): string => wordsOf(markupOf(createElement(MeshProperties, { mesh: findMesh('tumor')!, object: shownIn(id, 'tumor')! })));
  const edge = (): number => Number(/mean edge ([\d.]+) mm/.exec(said())?.[1]);
  expect(said()).toContain('Check surface');
  expect(edge()).toBeNaN();
  await checkSurface(shownIn(id, 'tumor')!);
  expect(said()).toContain('Good Closed, manifold, no defects');
  const original = edge();

  place(id, 'tumor', { transform: [1.5, 0, 0, 0, 0, 1.5, 0, 0, 0, 0, 1.5, 0, 0, 0, 0, 1] });
  expect(edge()).toBeNaN();
  await checkSurface(shownIn(id, 'tumor')!);
  expect(edge()).toBeCloseTo(1.5 * original, 1);
});

const VERSION = { id: 'tumor-v1', number: 1, kind: 'original', label: 'Reconstruction', sha256: 'a', triangle_count: 1280, area_cm2: 12.5, volume_ml: 4.1, quality: {}, deviation: null, created_by: null, created_at: '2026-01-05T08:00:00Z' } as unknown as MeshVersion;
const LUND = { id: 'lund', full_name: 'Dr. Lund' };
const AT = '2026-01-05T09:00:00Z';
const MASK = { id: 'mask', mesh_id: 'tumor', mesh_outdated: false, version: 1, review_status: 'approved', reviewed_by: LUND, reviewed_at: AT } as unknown as Segmentation;
const REVIEWED = { segmentation_id: 'mask', review_status: 'approved' as const, changed_since_review: false, reviewed_by: null, reviewed_at: null };
/** A version that a person made of the tumor, as the server has it. It is the current one. */
const corrected = (more: Partial<MeshVersion> = {}): Partial<Mesh> => {
  const version = { ...VERSION, id: 'tumor-v2', number: 2, kind: 'edited' as const, label: 'Smooth', deviation: { max_mm: 0.6, mean_mm: 0.1, tolerance_mm: 1 }, ...more };
  return { current_version: version, left_behind_ids: [], reconstruction_ids: [VERSION.id, version.id] };
};

/** A tumor that is selected, in a case of this person or one that is shared with them */
async function open(more: Partial<Mesh> = {}, permission: Case['permission'] = 'owner'): Promise<void> {
  await openBench({ tumor: icosphere(10, 8) }, [structure('tumor', { case_id: 'case', original_version: VERSION, current_version: VERSION, source_method: 'automated', owner_only: false, source_edited_fraction: null, ...REVIEWED, ...more })]);
  await session().meshes.put('tumor-v2', icosphere(10.5, 8));
  useCase.setState({ case: { id: 'case', permission } as Case, readOnly: permission === 'view', segmentations: [MASK] });
  setView({ mode: 'edit' });
}
/** What the panel says now */
function read(): string {
  stand.made.length = 0;
  return wordsOf(markupOf(createElement(MeshProperties, { mesh: findMesh('tumor')!, object: shownIn(currentStage().id, 'tumor')! })));
}
const wordsIn = (node: unknown): string => (Array.isArray(node) ? node.map(wordsIn).join('') : typeof node === 'object' && node ? wordsIn((node as Made).props.children) : typeof node === 'string' ? node : '');
const buttons = (text: string): Made[] => (read(), stand.made as Made[]).filter(({ type, props }) => type === 'button' && wordsIn(props.children) === text);
const isOff = (text: string): boolean[] => buttons(text).map(({ props }) => props.disabled === true);
function press(text: string): void {
  const [button] = buttons(text);
  if (!button || button.props.disabled) throw new Error(`“${text}” cannot be pressed now.`);
  (button.props.onClick as () => void)();
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
/** What the server answers to the next requests, and what it was asked */
function answer(...answers: [number, unknown][]): [string, string, unknown][] {
  const sent: [string, string, unknown][] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, { method = 'GET', body }: RequestInit = {}) => {
    sent.push([method, String(url).replace(/^.*\/api/, ''), body ? JSON.parse(String(body)) : null]);
    const [status, json] = answers.shift()!;
    return new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });
  }));
  return sent;
}

beforeEach(() => {
  resetMeasures();
  setSelection(null, null);
  stand.onMade = null;
  revealSection('ws-combine');
  for (const kind of ['info', 'success', 'warn', 'error'] as const) vi.spyOn(toast, kind).mockImplementation(() => undefined);
});
afterEach(() => vi.unstubAllGlobals());

describe('where a surface comes from', () => {
  const share = (text: string) => /Built from a segmentation that was edited by hand \(([^)]*)\)/.exec(text)?.[1];

  it('includes how much of the segmentation was changed by hand, whoever drew the rest', async () => {
    await open({ source_edited_fraction: 0.55, source_method: 'edited' });
    expect(share(read())).toBe('55% of the voxels');
    for (const source_method of ['estimated', 'automated', 'imported'] as const) {
      await open({ source_edited_fraction: 0.004, source_method });
      expect(share(read())).toBe('less than 1% of the voxels');
    }
    await open();
    expect(share(read())).toBeUndefined();
  });
  it('stays true in a step that changed the surface, and is not said of another reconstruction than the one the case has', async () => {
    await open({ source_edited_fraction: 0.55 });
    place(currentStage().id, 'tumor', { version_id: 'step' });
    changeStage('Operation', (stage) => ({ ...stage, operations: [{ id: 'op', type: 'resect', label: '', at: '', params: {}, metrics: [], changes: [{ mesh_id: 'tumor', before_version_id: 'tumor-v1', after_version_id: 'step' }] }] }));
    expect(read()).toContain('Simulated');
    expect(share(read())).toBe('55% of the voxels');
    await open({ source_edited_fraction: 0.55 });
    useCase.setState((s) => ({ meshes: s.meshes.map((mesh) => ({ ...mesh, ...corrected() })) }));
    expect(share(read())).toBeUndefined();
  });
  it('is another place than that of the surface which the case has by now, once the series was moved in between', async () => {
    await open();
    const again = (left_behind_ids: string[]) => useCase.setState((s) => ({ meshes: s.meshes.map((mesh) => ({ ...mesh, ...corrected(), left_behind: false, left_behind_ids })) }));
    again([]);
    expect(read()).not.toContain('Not in the right place');
    again(['tumor-v1']);
    expect(read()).toContain('Not in the right place Its series was moved after it was made or imported, so it lies where the series lay before. The case has another surface by now, which was made where the series lies.');
    expect(buttons('Use the current surface')).toHaveLength(1);
  });
  it('is the right place as long as the surface of the step lies there, also when the case has gone back to one that does not', async () => {
    await open({ ...corrected(), current_version: VERSION, outdated: true, left_behind: true, left_behind_ids: ['tumor-v1'] });
    expect(read()).toMatch(/Not in the right place .* Create the surface again in Segment\. Open mask/);
    place(currentStage().id, 'tumor', { version_id: 'tumor-v2' });
    expect(read()).not.toMatch(/Not in the right place|Out of date|Open mask/);
    expect(buttons('Use the current surface')).toHaveLength(0);
  });
  it('has a badge that is about the segmentation, and does not call the surface edited', async () => {
    await open({ source_method: 'edited' });
    expect(read()).toContain('Original Mask edited Approved');
  });
});

describe('the review of a surface', () => {
  const WITH_MASK = 'The surface is reviewed with the segmentation it was built from.';

  it('is that of its segmentation as long as it is the one built from it', async () => {
    await open();
    expect(read()).toContain(`Review Approved Reviewed by Dr. Lund, 5 Jan 2026 ${WITH_MASK} Open mask`);
    expect([isOff('Approve this surface'), isOff('Withdraw approval')]).toEqual([[], []]);
    press('Open mask');
    expect(view()).toMatchObject({ mode: 'segment', selectedSegmentation: 'mask' });
    await open({}, 'view');
    expect(read()).toContain(`Review Approved Reviewed by Dr. Lund, 5 Jan 2026 ${WITH_MASK}`);
    expect(read()).not.toContain('Open mask');
  });

  it('is asked for again after a correction, and given for the version that is shown', async () => {
    await open({ ...corrected(), review_status: 'unreviewed', changed_since_review: true });
    expect(read()).toMatch(/Edited Automated Unreviewed .* Review Changed since it was approved Approve this surface/);
    const mesh = findMesh('tumor')!;
    const sent = answer([200, { ...mesh, review_status: 'approved', changed_since_review: false, reviewed_by: LUND, reviewed_at: AT, updated_at: AT }]);
    press('Approve this surface');
    await settle();
    expect(sent).toEqual([['PATCH', '/meshes/tumor', { review_status: 'approved', reviewed_version_id: 'tumor-v2' }]]);
    expect(read()).toMatch(/Edited Automated Approved .* Review Approved Reviewed by Dr. Lund, 5 Jan 2026 Withdraw approval/);
    expect(read()).not.toContain(WITH_MASK);

    const again = answer([200, { ...mesh, updated_at: '2026-01-05T10:00:00Z' }]);
    press('Withdraw approval');
    await settle();
    expect(again).toEqual([['PATCH', '/meshes/tumor', { review_status: 'unreviewed', reviewed_version_id: 'tumor-v2' }]]);
    expect(read()).toContain('Review Changed since it was approved Approve this surface');
  });

  it('cannot be given for what is not the current surface of the case, and says why', async () => {
    // A step has changed it.
    await open({ ...corrected(), review_status: 'unreviewed', changed_since_review: true });
    place(currentStage().id, 'tumor', { transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1] });
    expect(isOff('Approve this surface')).toEqual([true]);
    expect(read()).toContain('Review of the surface in the case Changed since it was approved Approve this surface This step shows the structure changed or moved, not as it was reconstructed.');
    expect(read()).not.toContain('Unreviewed');
    // The plan began with an earlier one.
    await open();
    useCase.setState((s) => ({ meshes: s.meshes.map((mesh) => ({ ...mesh, ...corrected(), review_status: 'unreviewed', changed_since_review: true })) }));
    expect(isOff('Approve this surface')).toEqual([true]);
    expect(read()).toContain('This step shows another surface than the case has now.');
    // Nobody who only views the case is offered a review.
    useCase.setState({ readOnly: true });
    expect(isOff('Approve this surface')).toEqual([]);
    expect(read()).not.toContain('This step shows another surface than the case has now.');
  });

  it('waits for a correction that is on its way to the server', async () => {
    await open();
    await commitCorrection('tumor', icosphere(11, 8), 'Smooth');
    expect(read()).toContain('Review Changed since it was approved Approve this surface The last change of this surface is not stored yet.');
    expect(read()).toMatch(/Edited Automated Unreviewed/);
    expect(isOff('Approve this surface')).toEqual([true]);
    undo();
    expect(read()).toContain(`Review Approved Reviewed by Dr. Lund, 5 Jan 2026 ${WITH_MASK}`);
  });

  it('is not given when somebody else has changed the surface meanwhile', async () => {
    await open({ ...corrected(), review_status: 'unreviewed', changed_since_review: true });
    const theirs = { ...findMesh('tumor')!, ...corrected({ id: 'tumor-v3', number: 3 }), updated_at: AT };
    answer([409, { detail: 'This model was changed in the meantime.', code: 'version_conflict', current_version_id: 'tumor-v3' }], [200, theirs]);
    press('Approve this surface');
    await settle();
    expect(findMesh('tumor')).toMatchObject({ current_version: { id: 'tumor-v3' }, review_status: 'unreviewed' });
    expect(toast.error).toHaveBeenCalledWith('The review was not saved', expect.stringContaining('Somebody has changed “Tumor” in the meantime.'));
  });
});

describe('what stands beside the size', () => {
  const RESIZED = 'An affine registration changed the size of this series.';
  const FAR = 'Up to 12.3 mm from the original, more than 1 mm. Compare it with the images.';
  const far = { max_mm: 12.3, mean_mm: 2, tolerance_mm: 1 };

  it('is how far an edited surface is from the original, and what the server says about it', async () => {
    await open(corrected({ deviation: far, quality: { notes: [RESIZED, RESIZED] } }));
    expect(read()).toContain(`${FAR} ${RESIZED}`);
    expect(read().split(RESIZED)).toHaveLength(2);
    await open(corrected({ deviation: null }));
    expect(read()).toContain('Distance to the original: not measured');
    await open(corrected());
    expect(read()).not.toMatch(/from the original, more than|Distance to the original:/);
    await open({ current_version: { ...VERSION, deviation: { max_mm: 1.4, mean_mm: 0.2, tolerance_mm: 1 } } });
    expect(read()).not.toMatch(/from the original, more than|Distance to the original:/);
  });
  it('is nothing about the distance while a correction is on its way to the server', async () => {
    await open(corrected({ deviation: far }));
    await commitCorrection('tumor', icosphere(11, 8), 'Smooth');
    expect(read()).not.toMatch(/from the original, more than|Distance to the original:/);
  });
  it('is no change of the area where one of the two surfaces has walls inside, or both, and why', async () => {
    const why = (which: string): string => `Where parts overlap or touch, ${which} has walls inside, and its area includes them. So no change of the area is shown.`;
    const change = (): string => /Surface 12\.5 cm² 8\.00 cm²( −4\.5)?/.exec(read())?.[1] ?? '';
    const smaller = { area_cm2: 8, volume_ml: 4 };
    const [walls, none] = [{ quality: { overlap_mm3: 300 } }, { quality: { overlap_mm3: 0 } }];
    await open({ ...corrected({ ...smaller, ...none }), original_version: { ...VERSION, ...walls } });
    expect(read()).toContain(why('the original'));
    expect(change()).toBe('');
    expect(read()).toContain('Volume 4.10 mL 4.00 mL −0.10');
    await open({ ...corrected({ ...smaller, ...walls }), original_version: { ...VERSION, ...none } });
    expect(read()).toContain(why('this surface'));
    // The walls of the two need not be the same.
    await open({ ...corrected({ ...smaller, ...walls }), original_version: { ...VERSION, ...walls } });
    expect(read()).toContain('Where parts overlap or touch, both surfaces have walls inside, and their areas include them. So no change of the area is shown.');
    expect(change()).toBe('');
    await open({ ...corrected({ ...smaller, ...none }), original_version: { ...VERSION, ...none } });
    expect(read()).not.toContain('no change of the area');
    expect(change()).toBe(' −4.5');
  });
  it('is no change of the volume that is smaller than the error of an estimate', async () => {
    const walls = { quality: { overlap_mm3: 300 } };
    const change = (): string => /Volume 506\.9 mL [\d.]+ mL( [+−][\d.]+)?/.exec(read())![1] ?? 'none';
    const since = async (volume_ml: number, before = walls) => {
      await open({ ...corrected({ area_cm2: 8, volume_ml }), original_version: { ...VERSION, volume_ml: 506.9, ...before } });
      return [change(), read().includes('The volume is an estimate, and its change is smaller than the error of it.')];
    };
    expect(await since(506.91)).toEqual(['none', true]);
    expect(await since(505.9)).toEqual([' −1.00', false]);
    // Without walls inside both are exact.
    expect(await since(506.91, { quality: {} } as never)).toEqual([' +0.01', false]);
  });
  it('is the volume that was measured here where the server gives none, and no change before both are known', async () => {
    const [inner, outer] = [icosphere(6, 8), icosphere(10, 8)];
    const rim = weldExact(mergeMeshes([outer, flipped(inner), inner]));
    const unknown = { volume_ml: null, quality: {} };
    await open({ ...corrected({ area_cm2: 8, ...unknown }), original_version: { ...VERSION, ...unknown } });
    await session().meshes.put('tumor-v1', rim);
    await session().meshes.put('tumor-v2', outer);
    expect(read()).toMatch(/Volume – … Surface 12\.5 cm² 8\.00 cm² (?!−)/);
    expect(read()).not.toContain('measured here');
    await measureObject({ version_id: 'tumor-v2', transform: IDENTITY });
    expect(read()).toMatch(/Volume – 4\.15 mL Surface 12\.5 cm² 8\.00 cm² (?!−)/);
    await measureObject({ version_id: 'tumor-v1', transform: IDENTITY });
    // A cut takes out the walls between the parts.
    expect(read()).toMatch(/Volume 4\.15 mL 4\.15 mL Surface 12\.5 cm² 8\.00 cm² (?!−)/);
    expect(read()).toContain('Parts of this surface share edges. Its volume was measured here.');
    expect(read()).toContain('So no change of the area is shown.');
    // Only where edges are open
    resetMeasures();
    await open({ ...corrected({ area_cm2: 8, ...unknown }) });
    await session().meshes.put('tumor-v2', withoutFaces(outer, (t) => t === 0));
    await measureObject({ version_id: 'tumor-v2', transform: IDENTITY });
    expect(read()).toContain('Volume 4.10 mL open surface Surface 12.5 cm² 8.00 cm² −4.5');
  });
});

describe('a plan that began with an earlier surface', () => {
  const NOTICE = 'The first step of this plan shows another surface of this structure than the case has now.';

  it('says so and offers the current one', async () => {
    await open();
    expect(read()).not.toContain(NOTICE);
    useCase.setState((s) => ({ meshes: s.meshes.map((mesh) => ({ ...mesh, ...corrected() })) }));
    expect(read()).toContain(`${NOTICE} Use the current surface`);
    // Whoever can only look at the case gets the notice alone.
    useCase.setState({ readOnly: true });
    expect(read()).toContain(NOTICE);
    expect(read()).not.toContain('Use the current surface');
    useCase.setState({ readOnly: false });
    press('Use the current surface');
    await settle();
    expect(shownIn(planData().stages[0].id, 'tumor')!.version_id).toBe('tumor-v2');
    expect(read()).not.toContain(NOTICE);
  });
});

describe('a surface that only the owner may change', () => {
  const SWITCH = 'Only the owner may change this surface';
  const REFUSED = 'Only the owner of the case may change this surface.';
  const CHANGING = ['Repair', 'Fill holes', 'Rebuild', 'Smooth', 'Simplify', 'Remesh', 'Same shape', 'Smoother', 'Thicken', 'Flip normals'];
  const flip = (on: boolean) => ((read(), stand.made as Made[]).find(({ props }) => props.label === SWITCH)!.props.onChange as (on: boolean) => void)(on);

  it('is set by the owner, and shown as the server has stored it', async () => {
    await open();
    expect(read()).toContain(`${SWITCH} Others can still use it in their plans`);
    const mesh = findMesh('tumor')!;
    const sent = answer([200, { ...mesh, owner_only: true, updated_at: AT }]);
    flip(true);
    expect(findMesh('tumor')!.owner_only).toBe(false);
    await settle();
    expect(sent).toEqual([['PATCH', '/meshes/tumor', { owner_only: true }]]);
    expect(findMesh('tumor')!.owner_only).toBe(true);
    // The owner goes on working as before.
    expect(read()).not.toContain(REFUSED);
    expect(CHANGING.flatMap(isOff)).toEqual(CHANGING.map(() => false));

    answer([403, { detail: 'Only the owner of the case can do this.', code: 'owner_only' }]);
    flip(false);
    await settle();
    expect(findMesh('tumor')!.owner_only).toBe(true);
    expect(toast.error).toHaveBeenCalledWith('The change was not saved', expect.objectContaining({ message: 'Only the owner of the case can do this.' }));
  });

  it('is a sentence for the others, and the buttons that would change it are off with the reason', async () => {
    await open({}, 'edit');
    expect(read()).not.toContain('nly the owner');
    expect(CHANGING.flatMap(isOff)).toEqual(CHANGING.map(() => false));
    await open({ owner_only: true, ...corrected() }, 'edit');
    setSelection(shownIn(currentStage().id, 'tumor')!, { mode: 'face', elements: Uint32Array.of(0, 1, 2) });
    const said = read();
    expect(said).not.toContain(SWITCH);
    expect(said).toContain(`${REFUSED} You can still use it in your plans, and simulated steps can change it there.`);
    // In the sentence, and beside the buttons of the region, of the repair, of the combinations and of the versions
    expect(said.split(REFUSED)).toHaveLength(6);
    expect(CHANGING.flatMap(isOff)).toEqual(CHANGING.map(() => true));
    expect([isOff('Extrude'), isOff('Delete triangles'), isOff('Use')]).toEqual([[true], [true], [true]]);
    expect([isOff('Check surface'), isOff('Make separate structure'), isOff('Split into loose parts'), isOff('Create mask from surface')]).toEqual([[false], [false], [false], [false]]);
  });

  it('can be united and merged with another one by everybody: that belongs to the step, and the surface stays as it is', async () => {
    const others = { ...VERSION, id: 'second-v1' };
    await openBench({ tumor: icosphere(10, 8), second: icosphere(5, 4, [12, 0, 0]) }, [
      structure('tumor', { original_version: VERSION, current_version: VERSION, owner_only: true }), structure('second', { original_version: others, current_version: others }),
    ]);
    useCase.setState({ case: { id: 'case', permission: 'edit' } as Case, readOnly: false });
    setView({ mode: 'edit' });
    // What is chosen while the panel is drawn counts, also without a browser.
    stand.onMade = ({ props }) => void (props.ariaLabel === 'Second structure' && props.value !== 'second' && (props.onChange as (id: string) => void)('second'));
    expect(['Unite', 'Subtract', 'Intersect', 'Merge'].map((text) => isOff(text).at(-1))).toEqual([false, true, true, false]);
    ((stand.made as Made[]).filter(({ props }) => props.size === 'sm' && props.children === 'Unite').at(-1)!.props.onClick as () => void)();
    await vi.waitFor(() => expect(planData().stages.map((stage) => stage.operations.map((operation) => operation.label))).toEqual([[], ['Unite Second with Tumor']]), { timeout: 20_000 });
    expect(shownIn(planData().stages[0].id, 'tumor')!.version_id).toBe('tumor-v1');
    expect(usePlan.getState().document.corrected).toEqual({});
  });

  it('can be given back the version that the case has, unless the structure is locked', async () => {
    // A correction of somebody who may not make it any more: it is only in the plan, and the case still has version 1.
    await open({ owner_only: true }, 'edit');
    await session().meshes.put('local-smooth', icosphere(10.5, 8));
    usePlan.setState(({ document: { data } }) => ({ document: { corrected: { tumor: 'local-smooth' }, data: { ...data, stages: data.stages.map((stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, version_id: 'local-smooth' })) })) } } }));
    expect([isOff('Repair'), isOff('Use')]).toEqual([[true], [false]]);
    const lock = (locked: boolean) => changeStage('Lock', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, locked })) }));
    lock(true);
    expect(isOff('Use')).toEqual([true]);
    lock(false);
    press('Use');
    await settle();
    expect([shownIn(currentStage().id, 'tumor')!.version_id, usePlan.getState().document.corrected]).toEqual(['tumor-v1', { tumor: 'tumor-v1' }]);
  });

  it('can be changed by everybody in a step that has changed it already: only the plan has that', async () => {
    await open({ owner_only: true }, 'edit');
    addStep('Resection');
    place(currentStage().id, 'tumor', { transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 0, 0, 1] });
    expect(CHANGING.flatMap(isOff)).toEqual(CHANGING.map(() => false));
  });

  it('has the same reason in place of the tools when it is locked', async () => {
    await open();
    changeStage('Lock', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, locked: true })) }));
    expect(read()).toContain('This structure is locked in this step. Unlock it to change it.');
    expect(isOff('Repair')).toEqual([]);
    setView({ mode: 'review' });
    expect(read()).not.toContain('This structure is locked');
  });

  it('has it also beside what would put another shape into the step, in every mode', async () => {
    await open();
    await session().meshes.put('tumor-cut', icosphere(8, 8));
    const { id } = addStep('Resection');
    place(id, 'tumor', { version_id: 'tumor-cut' });
    const flap: FlapPose = { rest_version_id: 'tumor-cut', hinge: [[-5, 0, 0], [5, 0, 0]], normal: [0, 0, 1], direction: [0, 1, 0], angle_deg: 30, bend_radius_mm: 5 };
    const lock = (locked: boolean) => changeStage('Lock', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, locked, flap })) }));
    const sliders = () => (read(), stand.made as Made[]).filter(({ props }) => ['Turned back by', 'Bend radius at the base'].includes(String(props.label)) && props.onCommit).map(({ props }) => props.disabled);
    for (const mode of ['edit', 'review'] as const) {
      setView({ mode });
      for (const locked of [true, false]) {
        lock(locked);
        expect([isOff('Back to the patient’s anatomy'), isOff('Use here')]).toEqual([[locked], [locked]]);
        expect(sliders()).toEqual([locked, locked]);
        expect(read().includes('This structure is locked in this step. Unlock it to change it.')).toBe(locked);
      }
    }
  });
});

describe('the words beside the tools', () => {
  it('are explained in one sentence each, with what a tool does and when it is needed', async () => {
    await open();
    const tips = (read(), stand.made as Made[]).filter(({ type }) => type === Tooltip).map(({ props }) => [props.title, props.description, wordsIn(props.children)] as [string, string, string]);
    const about = (title: string) => tips.find(([other]) => other === title);
    for (const [title, words] of [['Check surface', 'Check surface'], ['Fill holes', 'Open edges'], ['Remesh', 'Even triangles of'], ['Subdivide', 'Subdivide'], ['Thicken', 'Sheet to solid'], ['Flip normals', 'Inside out'], ['Split into loose parts', 'Split into loose parts'], ['Create mask from surface', 'Create mask from surface']]) {
      expect(about(title)?.[2], title).toBe(words);
      expect(about(title)![1], title).toMatch(/^[A-Z][^.]{60,}\.$/);
    }
    expect(about('Subdivide')![1]).toMatch(/Same shape.*Smoother/);
    expect(about('Make watertight')![1]).toMatch(/An open sheet inside the structure is left out, and the distance it reports is an upper limit\.$/);
  });
  it('do not say that every tool tells how far the surface moved', async () => {
    await open();
    expect(read()).toContain('Tools that are meant to keep the shape say how far the surface moved. They warn above 1 mm, and when the volume changes by more than 5%. Where an edited surface is more than 1 mm from the original, that stands under its size.');
  });
});

it('gives the size of a flap as it was before folding, which changes it', async () => {
  const flat = box([60, 40, 4], 10);
  const cut: MeshVersion = { ...VERSION, id: 'flap-v1', kind: 'simulated', label: 'Flap', sha256: '' };
  await openBench({ flap: flat }, [structure('flap', { origin: 'simulation', structure: 'scalp', original_version: cut, current_version: cut })]);
  const fold: FlapFold = { hinge: [[-30, -20, 2], [30, -20, 2]], normal: [0, 0, 1], direction: [0, 1, 0], angle_deg: 110, bend_radius_mm: 14 };
  await session().meshes.put('flap-folded', foldFlap(flat, fold));
  changeStage('Fold', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, version_id: 'flap-folded', flap: { ...fold, rest_version_id: 'flap-v1' } })) }));
  const object = shownIn(currentStage().id, 'flap')!;
  expect((await measureObject(object))!.volumeMm3).toBeGreaterThan(9700);
  await measureObject(beforeFolding(object)!);
  const said = (): string => wordsOf(markupOf(createElement(MeshProperties, { mesh: findMesh('flap')!, object: shownIn(currentStage().id, 'flap')! })));
  expect(said()).toMatch(/Volume before folding ?9\.60 mL ?Surface before folding ?56\.0 cm²/);
  expect(said()).toContain('The fold stretches its outer side and changes its volume.');
  const slidersOff = (): number => markupOf(createElement(MeshProperties, { mesh: findMesh('flap')!, object: shownIn(currentStage().id, 'flap')! })).match(/<span(?=[^>]* data-orientation="horizontal")(?=[^>]* aria-disabled="true")/g)?.length ?? 0;
  expect(said()).not.toContain(CHANGED_FLAP);
  expect(slidersOff()).toBe(0);

  // Of a flap that was cut again after it was folded, only the volume with the fold is known.
  await session().meshes.put('flap-cut', box([30, 40, 4], 4));
  changeStage('Cut', (stage) => ({
    ...stage, objects: stage.objects.map((o) => ({ ...o, version_id: 'flap-cut' })),
    operations: [{ id: 'cut', type: 'divide', label: 'Divide Flap', at: '', params: {}, metrics: [], changes: [{ mesh_id: 'flap', before_version_id: 'flap-folded', after_version_id: 'flap-cut' }] }],
  }));
  expect(beforeFolding(shownIn(currentStage().id, 'flap')!)).toBeNull();
  await measureObject(shownIn(currentStage().id, 'flap')!);
  expect(said()).toMatch(/Volume as folded ?4\.80 mL/);
  // Turned again it would be whole, so it is not.
  expect(said()).toContain(CHANGED_FLAP);
  expect(slidersOff()).toBe(2);
});

describe('the sliders of a flap', () => {
  const [ANGLE, BEND] = [0, 1];
  const stored = () => { const { angle_deg, bend_radius_mm } = shownIn(currentStage().id, 'flap')!.flap!; return [angle_deg, bend_radius_mm]; };
  interface Root { value: number[]; onValueChange: (values: number[]) => void; onValueCommit: (values: number[]) => void }
  const drawn = (): Root[] => {
    stand.made.length = states.asked = 0;
    markupOf(createElement(MeshProperties, { mesh: findMesh('flap')!, object: shownIn(currentStage().id, 'flap')! }));
    // Up to 180 degrees and up to 40 mm
    return [180, 40].map((max) => (stand.made as Made[]).find(({ props }) => props.onValueCommit && props.max === max)!.props as unknown as Root);
  };
  const values = (): number[] => drawn().map(({ value }) => value[0]);
  /** What Radix does when an arrow key is pressed on a slider */
  function pressKey(which: number, step: number): void {
    const { value, onValueChange, onValueCommit } = drawn()[which];
    onValueChange([value[0] + step]);
    onValueCommit([value[0] + step]);
  }
  beforeEach(async () => {
    const flat = box([60, 40, 4], 10);
    const cut: MeshVersion = { ...VERSION, id: 'flap-v1', kind: 'simulated', label: 'Flap', sha256: '' };
    await openBench({ flap: flat }, [structure('flap', { origin: 'simulation', structure: 'scalp', original_version: cut, current_version: cut })]);
    const fold: FlapFold = { hinge: [[-30, -20, 2], [30, -20, 2]], normal: [0, 0, 1], direction: [0, 1, 0], angle_deg: 30, bend_radius_mm: 14 };
    await session().meshes.put('flap-folded', foldFlap(flat, fold));
    changeStage('Fold', (stage) => ({ ...stage, objects: stage.objects.map((o) => ({ ...o, version_id: 'flap-folded', flap: { ...fold, rest_version_id: 'flap-v1' } })) }));
    states.kept = [];
  });
  afterEach(() => void (states.kept = null));

  it('keep the value of the key that was pressed, also of a single one, and show it while the flap is folded', async () => {
    expect(values()).toEqual([30, 14]);
    pressKey(ANGLE, 1);
    expect([values(), stored()]).toEqual([[31, 14], [30, 14]]);
    await settle();
    expect([values(), stored()]).toEqual([[31, 14], [31, 14]]);
    pressKey(BEND, 0.5);
    await settle();
    expect([values(), stored()]).toEqual([[31, 14.5], [31, 14.5]]);
    // A key that is held down: the last value is the one that stays.
    for (let i = 0; i < 4; i++) pressKey(ANGLE, 1);
    expect(values()).toEqual([35, 14.5]);
    await settle();
    expect([values(), stored()]).toEqual([[35, 14.5], [35, 14.5]]);
  });

  it('go back to what is stored when the flap could not be folded', async () => {
    vi.spyOn(session().meshes, 'load').mockRejectedValue(new Error('The surface is gone.'));
    pressKey(ANGLE, 1);
    expect(values()).toEqual([31, 14]);
    await settle();
    expect(toast.error).toHaveBeenCalledWith('The flap could not be folded', expect.any(Error));
    expect([values(), stored()]).toEqual([[30, 14], [30, 14]]);
  });
});

describe('a surface that is older than its mask', () => {
  it('says so also where its series is not aligned, and leads to the mask', async () => {
    await open({ outdated: true });
    const series = { id: 'mr', warnings: [{ code: 'unregistered', severity: 'warning', message: 'Register it first.' }] } as unknown as Series;
    useCase.setState({ series: [series], segmentations: [{ ...MASK, series_id: 'mr' }] });
    expect(noteOf(findMesh('tumor')!)?.label).toBe('Not aligned');
    expect(read()).toMatch(/Out of date .*after this surface was made\. Create the surface again in Segment\. Open mask/);
    await open({ outdated: true, left_behind: true, left_behind_ids: ['tumor-v1'], segmentation_id: null, original_version: { ...VERSION, quality: { placed_with: { series_id: 'mr' } } }, origin: 'imported' });
    expect(noteOf(findMesh('tumor')!)?.label).toBe('Not aligned');
    expect(read()).toMatch(/Not in the right place Its series was moved .* Import it again\./);
    useCase.setState({ series: [] });
  });
});

describe('a surface that its series has left behind', () => {
  it('does not offer a mask that is not there', async () => {
    await open({ outdated: true });
    expect(read()).toMatch(/Out of date .*after this surface was made\. Create the surface again in Segment\. Open mask/);
    const gone = { outdated: true, segmentation_id: null, review_status: null };
    await open({ ...gone, origin: 'imported' });
    expect(read()).toMatch(/Not in the right place Its series was moved after it was made or imported, so it lies where the series lay before\. Import it again\./);
    await open(gone);
    expect(read()).toMatch(/so it lies where the series lay before\. (?!Import)/);
    for (const origin of ['imported', 'imaging'] as const) {
      await open({ ...gone, origin });
      expect(read()).not.toMatch(/Open mask|Create the surface again/);
    }
  });
});
