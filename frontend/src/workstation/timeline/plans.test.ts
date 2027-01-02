import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MenuItem } from '@/components/ui';
import { useToasts } from '@/components/ui/feedback';
import { api } from '@/lib/api/client';
import type { Case, Mesh, MeshVersion, Operation, Plan } from '@/lib/api/types';
import { measureMesh } from '@/lib/geometry/measure';
import { mergeMeshes } from '@/lib/geometry/parts';
import { box } from '@/lib/geometry/testing/shapes';
import { markupOf, wordsOf } from '../panels/panel.fixtures';
import { useCase } from '../state/case';
import { resetMeasures, useMeasures, type Size } from '../state/measures';
import { changeData, openPlan, usePlan } from '../state/plan';
import { initialPlanData, insertStage, updateStage } from '../state/plan-data';
import { FIGURES } from '../state/plans';
import { JOINED_NOTICE, resetTissue, useTissue } from '../state/tissue';
import { Plans, Row } from './plans';

/** Rendering to text runs no effects. They are kept, to run them as a browser does. */
const effects = vi.hoisted(() => [] as (() => unknown)[]);
vi.mock('react', async (original) => ({ ...(await original<typeof import('react')>()), useEffect: (run: () => unknown) => void effects.push(run) }));
/** The menus of the rows: a page that is only text has nothing to click on. */
const menus = vi.hoisted(() => [] as MenuItem[][]);
vi.mock('@/components/ui', async (original) => ({
  ...(await original<typeof import('@/components/ui')>()),
  Menu: ({ items }: { items: MenuItem[] }) => {
    menus.push(items);
    return null;
  },
}));
vi.mock('../state/workspace', async (original) => ({
  ...(await original<typeof import('../state/workspace')>()),
  switchPlan: async () => {
    throw new Error('The server cannot be reached. Check the connection.');
  },
}));

/** The tumor of the case, with the surface it has now. The plan was made with `tumor-v1`. */
const tumor = (version: string): Mesh =>
  ({ id: 'tumor', name: 'Tumor', structure: 'tumor', plan_id: null, origin: 'imaging', color: '#ffffff', opacity: 1, parent_mesh_id: null, original_version: { id: 'tumor-v1' }, current_version: { id: version }, left_behind_ids: [], reconstruction_ids: ['tumor-v1', version] }) as unknown as Mesh;
const size = (volumeMm3: number): Size => ({ areaMm2: 0, volumeMm3 });

interface Cell { text: string; marked: boolean; inexact: boolean; sign: string | null }
const cellOf = (markup: string): Cell => {
  const sign = /<svg[^>]* aria-label="([^"]*)"/.exec(markup)?.[1] ?? null;
  return { text: wordsOf(markup), marked: sign === 'Refers to an earlier tumor surface', inexact: sign === 'Not exact', sign };
};
/** The cells of the plan that is open now by the heading of their column */
function cells(): Record<string, Cell> {
  const markup = markupOf(createElement(Plans));
  const parts = (tag: string) => [...markup.matchAll(new RegExp(`<${tag}[ >].*?</${tag}>`, 'gs'))].map((m) => m[0]);
  const found = parts('td');
  return Object.fromEntries(parts('th').map((heading, i) => [wordsOf(heading), cellOf(found[i])]));
}
/** The same for a plan whose second step leaves 1.5 of 19.8 mL */
function row(current: string, ...operations: Partial<Operation>[]): Record<string, Cell> {
  let data = initialPlanData([tumor('tumor-v1')]);
  data = insertStage(data, data.stages[0].id, 'Resection', 'resection');
  data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => ({ ...o, version_id: 'rest' })), operations: operations.map((o, i) => ({ id: `${i}`, changes: [], metrics: [], params: {}, ...o }) as unknown as Operation) }));
  const plan = { id: 'plan', case_id: 'case', name: 'Left approach', revision: 1, stage_count: 2, data, created_by: { id: 'ada', full_name: 'Dr. Ada' }, updated_at: new Date().toISOString() } as unknown as Plan;
  useCase.setState({ status: 'ready', case: { id: 'case' } as Case, readOnly: false, meshes: [tumor(current)], plans: [{ ...plan, data: null }] });
  openPlan(plan, [tumor(current)]);
  useMeasures.setState({ sizes: { 'tumor-v1': size(19_800), rest: size(1500) } });
  useTissue.setState({ known: { rest: { scale: 1, tumors: ['tumor'], other: false } } });
  return cells();
}

const RETRACTION: Partial<Operation> = { type: 'corridor', params: { method: 'retraction', targets: ['brain'] }, changes: [{ mesh_id: 'brain', before_version_id: 'brain-v1', after_version_id: 'brain-v2' }], metrics: [{ key: 'retraction', label: '', value: 9, unit: 'mm', basis: 'simulated' }] };

describe('the plans of a case in one table', () => {
  afterEach(() => {
    resetMeasures();
    resetTissue();
    usePlan.setState(usePlan.getInitialState());
    useCase.setState(useCase.getInitialState());
  });

  it('prints the extent of resection as the panel of the step does', () => {
    expect(row('tumor-v1')).toMatchObject({ 'Extent of resection': { text: '92%', marked: false }, 'Residual tumor': { text: '1.50 mL', marked: false } });
  });

  it('marks what refers to an earlier surface of the tumor than the case has now', () => {
    const cells = row('tumor-v2', { type: 'craniotomy', metrics: [{ key: 'opening_area', label: '', value: 12, unit: 'cm²', basis: 'simulated' }] });
    expect(cells).toMatchObject({ 'Extent of resection': { text: '92%', marked: true }, 'Residual tumor': { text: '1.50 mL', marked: true } });
    expect(Object.values(cells).filter((cell) => cell.marked)).toHaveLength(2);
  });

  it('has nothing to say about the tissue that a retraction took', () => {
    expect(Object.keys(row('tumor-v1', RETRACTION))).not.toContain('Tissue removed');
  });

  it('keeps the columns for what is left of a tumor where that is not known, and says why', () => {
    const aspiration: Partial<Operation> = { type: 'resection', changes: [{ mesh_id: 'tumor', before_version_id: 'tumor-v1', after_version_id: 'rest' }] };
    row('tumor-v1', aspiration);
    // What the step shows is not tumor for sure, as when a surface of something else was merged into it
    useTissue.setState({ known: { 'tumor-v1': { scale: 1, tumors: ['tumor'], other: false }, rest: { scale: 1, tumors: [], other: true } } });
    const { 'Extent of resection': extent, 'Residual tumor': residual } = cells();
    expect([extent, residual]).toEqual([expect.objectContaining({ text: '–' }), expect.objectContaining({ text: '–' })]);
  });

  it('marks the tissue removed when the slit of a retraction is missing from it', () => {
    const corticectomy: Partial<Operation> = { type: 'corridor', metrics: [{ key: 'removed:brain', label: '', value: 5, unit: 'mL', basis: 'simulated' }] };
    expect(row('tumor-v2', corticectomy, RETRACTION)).toMatchObject({ 'Tissue removed': { text: '5.00 mL', inexact: true, marked: false }, 'Extent of resection': { inexact: false, marked: true } });
    expect(row('tumor-v1', corticectomy)).toMatchObject({ 'Tissue removed': { text: '5.00 mL', inexact: false, marked: false } });
  });

  it('marks the steps of the open plan that are out of date, and the figures that an update can change', () => {
    expect(row('tumor-v1')).toMatchObject({ Steps: { text: '2', sign: null }, 'Extent of resection': { text: '92%', sign: null } });
    changeData('Change the first step', (data) => updateStage(data, data.stages[0].id, (s) => ({ ...s, updated_at: '2999-01-01T00:00:00.000Z' })));
    expect(cells()).toMatchObject({ Steps: { text: '2', sign: 'Steps are out of date: choose Update in the timeline.' }, 'Extent of resection': { text: '92%', inexact: true } });
  });

  it('marks the steps of a plan that is not open', () => {
    row('tumor-v1');
    const plan = { ...useCase.getState().plans[0], id: 'other', stage_count: 4 } as Plan;
    const signs = (figures: Parameters<typeof Row>[0]['figures']) => {
      const markup = markupOf(createElement(Row, { plan, current: false, readOnly: false, columns: FIGURES.filter((f) => f.key === 'extent'), figures }));
      return [...markup.matchAll(/<td[ >].*?<\/td>/gs)].slice(1, 3).map((m) => cellOf(m[0])).map(({ text, sign }) => [text, sign]);
    };
    const outdated = 'Steps are out of date: open the plan and choose Update.';
    expect(signs({ extent: 52, residual: 9, outdated, inexact: { extent: [outdated] } })).toEqual([['4', outdated], ['52%', 'Not exact']]);
    expect(signs({ extent: 52, residual: 9 })).toEqual([['4', null], ['52%', null]]);
    expect(signs({ inexact: { extent: [JOINED_NOTICE] } })).toEqual([['4', null], ['–', 'Not known']]);
    const leftOut = '“Model” is a model of a simulated surface. It is not counted as a tumor.';
    expect(signs({ extent: 52, residual: 9, leftOut })).toEqual([['4', null], ['52%', 'Model not counted']]);
    expect(signs({ inexact: { extent: [JOINED_NOTICE] }, leftOut })).toEqual([['4', null], ['–', 'Not known']]);
    for (const nothing of [undefined, 'failed'] as const) expect(signs(nothing)[0]).toEqual(['4', null]);
  });

  it('marks volumes of the open plan that count space twice', () => {
    row('tumor-v1');
    useMeasures.setState({ sizes: { 'tumor-v1': { ...size(19_800), overlapMm3: 0 }, rest: { ...size(1500), overlapMm3: 200 } } });
    expect(cells()).toMatchObject({ 'Extent of resection': { text: '92%', inexact: true }, 'Residual tumor': { text: '1.50 mL', inexact: true } });
    useMeasures.setState({ sizes: { 'tumor-v1': { ...size(19_800), overlapMm3: 0 }, rest: { ...size(1500), overlapMm3: 0 } } });
    expect(cells()).toMatchObject({ 'Extent of resection': { text: '92%', sign: null }, 'Residual tumor': { text: '1.50 mL', sign: null } });
    // Parts overlap, and what they share counts once: both figures are right.
    const halfway = (mm: number): Size => measureMesh(mergeMeshes([box([mm, mm, mm]), box([mm, mm, mm], 1, [mm / 2, 0, 0])]));
    useMeasures.setState({ sizes: { 'tumor-v1': halfway(20), rest: halfway(10) } });
    expect(cells()).toMatchObject({ 'Extent of resection': { text: '88%', sign: null }, 'Residual tumor': { text: '1.50 mL', sign: null } });
  });

  it('leaves out volumes that were measured here alone, as for a plan that is not open', () => {
    row('tumor-v1');
    const now = (onlyHere: boolean) => {
      useMeasures.setState({ sizes: { 'tumor-v1': { ...size(19_800), overlapMm3: 0, onlyHere }, rest: { ...size(1500), overlapMm3: 0 } } });
      return Object.keys(cells());
    };
    expect(now(false)).toContain('Extent of resection');
    expect(now(true)).not.toContain('Extent of resection');
  });

  it('marks figures of a tumor that was resized by hand, which are exact all the same', () => {
    row('tumor-v1', { changes: [{ mesh_id: 'tumor', before_version_id: 'tumor-v1', after_version_id: 'rest' }] });
    changeData('Scale', (data) => updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => ({ ...o, transform: [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1] })) })));
    expect(cells()).toMatchObject({ 'Extent of resection': { text: '92%', sign: 'Tumor resized by hand' }, 'Residual tumor': { text: '1.50 mL', sign: 'Tumor resized by hand' } });
  });

  it('asks what the surfaces of the open plan are made of before it gives a figure of the tumor', async () => {
    const before = row('tumor-v1');
    resetTissue();
    expect(cells()).not.toHaveProperty('Extent of resection');
    vi.spyOn(api.plans, 'list').mockResolvedValue(useCase.getState().plans);
    const asked = vi.spyOn(api.meshes, 'versions').mockResolvedValue([{ id: 'rest', mesh_id: 'tumor', kind: 'simulated', quality: { tissue: { scale: 1, tumors: ['tumor'], other: false } } }] as unknown as MeshVersion[]);
    vi.stubGlobal('window', { addEventListener: () => undefined });
    effects.length = 0;
    markupOf(createElement(Plans));
    for (const run of effects) run();
    await vi.waitFor(() => expect(cells()).toEqual(before));
    expect(asked.mock.calls).toEqual([['tumor']]);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows what others have stored or deleted since: when it opens, and when the window comes to the front', async () => {
    row('tumor-v1');
    const [mine] = useCase.getState().plans;
    const other = { ...mine, id: 'other', name: 'Right approach', stage_count: 1 };
    useCase.setState({ plans: [mine, other] });
    const listed = vi.spyOn(api.plans, 'list').mockResolvedValueOnce([mine, { ...other, revision: 2, stage_count: 3 }]).mockResolvedValueOnce([mine]);
    vi.spyOn(api.plans, 'get').mockRejectedValue(new Error('Its figures do not matter here.'));
    const heard: Record<string, () => void> = {};
    vi.stubGlobal('window', { addEventListener: (name: string, run: () => void) => void (heard[name] = run) });
    effects.length = 0;
    markupOf(createElement(Plans));
    for (const run of effects) run();
    await vi.waitFor(() => expect(useCase.getState().plans.map((plan) => [plan.name, plan.stage_count])).toEqual([['Left approach', 2], ['Right approach', 3]]));
    heard.focus();
    await vi.waitFor(() => expect(useCase.getState().plans.map((plan) => plan.name)).toEqual(['Left approach']));
    expect(listed).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('says why another plan was not opened', async () => {
    row('tumor-v1');
    useCase.setState((s) => ({ plans: [...s.plans, { ...s.plans[0], id: 'other', name: 'Right approach' }] }));
    menus.length = 0;
    markupOf(createElement(Plans));
    const open = menus.flat().filter((item) => 'label' in item && item.label === 'Open') as { onSelect: () => void }[];
    expect(open).toHaveLength(1); // the plan that is open has none
    useToasts.setState({ items: [] });
    open[0].onSelect();
    await vi.waitFor(() => expect(useToasts.getState().items).toMatchObject([{ tone: 'danger', title: 'The plan was not opened', description: 'The server cannot be reached. Check the connection.' }]));
  });
});
