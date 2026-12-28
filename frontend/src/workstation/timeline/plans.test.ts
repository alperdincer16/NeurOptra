import { createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Case, Mesh, Operation, Plan } from '@/lib/api/types';
import { markupOf, wordsOf } from '../panels/panel.fixtures';
import { useCase } from '../state/case';
import { resetMeasures, useMeasures, type Size } from '../state/measures';
import { openPlan, usePlan } from '../state/plan';
import { initialPlanData, insertStage, updateStage } from '../state/plan-data';
import { Plans } from './plans';

/** The tumor of the case, with the surface it has now. The plan was made with `tumor-v1`. */
const tumor = (version: string): Mesh =>
  ({ id: 'tumor', name: 'Tumor', structure: 'tumor', plan_id: null, origin: 'imaging', color: '#ffffff', opacity: 1, parent_mesh_id: null, original_version: { id: 'tumor-v1' }, current_version: { id: version } }) as unknown as Mesh;
const size = (volumeMm3: number): Size => ({ areaMm2: 0, volumeMm3 });

/** The cells of the open plan by the heading of their column. The second step leaves 1.5 of 19.8 mL. */
function row(current: string, ...operations: Partial<Operation>[]): Record<string, { text: string; marked: boolean; inexact: boolean }> {
  let data = initialPlanData([tumor('tumor-v1')]);
  data = insertStage(data, data.stages[0].id, 'Resection', 'resection');
  data = updateStage(data, data.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => ({ ...o, version_id: 'rest' })), operations: operations.map((o, i) => ({ id: `${i}`, changes: [], metrics: [], params: {}, ...o }) as unknown as Operation) }));
  const plan = { id: 'plan', case_id: 'case', name: 'Left approach', revision: 1, stage_count: 2, data, created_by: { id: 'ada', full_name: 'Dr. Ada' }, updated_at: new Date().toISOString() } as unknown as Plan;
  useCase.setState({ status: 'ready', case: { id: 'case' } as Case, readOnly: false, meshes: [tumor(current)], plans: [{ ...plan, data: null }] });
  openPlan(plan, [tumor(current)]);
  useMeasures.setState({ sizes: { 'tumor-v1': size(19_800), rest: size(1500) } });
  const markup = markupOf(createElement(Plans));
  const parts = (tag: string) => [...markup.matchAll(new RegExp(`<${tag}[ >].*?</${tag}>`, 'gs'))].map((m) => m[0]);
  const cells = parts('td');
  return Object.fromEntries(parts('th').map((heading, i) => [wordsOf(heading), { text: wordsOf(cells[i]), marked: cells[i].includes('aria-label="Refers to an earlier tumor surface"'), inexact: cells[i].includes('aria-label="Not exact"') }]));
}

const RETRACTION: Partial<Operation> = { type: 'corridor', params: { method: 'retraction', targets: ['brain'] }, changes: [{ mesh_id: 'brain', before_version_id: 'brain-v1', after_version_id: 'brain-v2' }], metrics: [{ key: 'retraction', label: '', value: 9, unit: 'mm', basis: 'simulated' }] };

describe('the plans of a case in one table', () => {
  afterEach(() => {
    resetMeasures();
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

  it('marks the tissue removed when the slit of a retraction is missing from it', () => {
    const corticectomy: Partial<Operation> = { type: 'corridor', metrics: [{ key: 'removed:brain', label: '', value: 5, unit: 'mL', basis: 'simulated' }] };
    expect(row('tumor-v2', corticectomy, RETRACTION)).toMatchObject({ 'Tissue removed': { text: '5.00 mL', inexact: true, marked: false }, 'Extent of resection': { inexact: false, marked: true } });
    expect(row('tumor-v1', corticectomy)).toMatchObject({ 'Tissue removed': { text: '5.00 mL', inexact: false, marked: false } });
  });
});
