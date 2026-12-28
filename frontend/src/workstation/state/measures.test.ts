import { beforeEach, describe, expect, it } from 'vitest';
import type { Mesh, PlanData } from '@/lib/api/types';
import { useCase } from './case';
import { resections, REPLACED_NOTICE, type Size } from './measures';
import { resetPlan, usePlan } from './plan';
import { initialPlanData, insertStage, updateStage } from './plan-data';

const mesh = (id: string, structure: string, versionId: string, more: Partial<Mesh> = {}): Mesh =>
  ({ id, name: id, structure, plan_id: null, origin: 'segmentation', color: '#ffffff', opacity: 1, parent_mesh_id: null, current_version: { id: versionId, sha256: '' }, original_version: { id: `${id}-v1`, sha256: '' }, ...more }) as unknown as Mesh;
const size = (ml: number): Size => ({ areaMm2: 0, volumeMm3: ml * 1000 });
/** Version 1 of the tumor has 20 mL. The plan resects it to 4 mL. Version 2, 30 mL, came later. */
const SIZES: Record<string, Size> = { 'tumor-v1': size(20), 'tumor-v2': size(30), 'tumor-resected': size(4) };

/** A plan made with version 1 of the tumor: the first step shows it, the second what is left after the resection. */
function plan(): PlanData {
  const data = initialPlanData([mesh('brain', 'brain', 'brain-v1'), mesh('tumor', 'tumor', 'tumor-v1')]);
  const next = insertStage(data, data.stages[0].id, 'Resection', 'resection');
  return updateStage(next, next.stages[1].id, (s) => ({ ...s, objects: s.objects.map((o) => (o.mesh_id === 'tumor' ? { ...o, version_id: 'tumor-resected' } : o)) }));
}
const rows = (data: PlanData, step: number) => resections(data, data.stages[step], SIZES).rows;

beforeEach(() => resetPlan());

describe('extent of resection in a step', () => {
  it('is measured against the tumor as the first step of the plan shows it', () => {
    useCase.setState({ meshes: [mesh('brain', 'brain', 'brain-v1'), mesh('tumor', 'tumor', 'tumor-v1')] });
    const data = plan();
    expect(rows(data, 1)).toEqual([{ meshId: 'tumor', name: 'tumor', color: '#ffffff', originalMm3: 20000, residualMm3: 4000, extent: 0.8, replaced: false }]);
    expect(rows(data, 0)[0]).toMatchObject({ originalMm3: 20000, residualMm3: 20000, extent: 0, replaced: false });
  });

  it('keeps to that surface when the case got another one since, and says so', () => {
    // Rebuilt after a correction of the segmentation, or corrected in another plan: version 2 is the current one.
    useCase.setState({ meshes: [mesh('brain', 'brain', 'brain-v1'), mesh('tumor', 'tumor', 'tumor-v2')] });
    const data = plan();
    expect(rows(data, 1)[0]).toMatchObject({ originalMm3: 20000, residualMm3: 4000, extent: 0.8, replaced: true });
    // Nothing is resected in the first step: 0%, and not a third.
    expect(rows(data, 0)[0]).toMatchObject({ originalMm3: 20000, residualMm3: 20000, extent: 0, replaced: true });
    expect(REPLACED_NOTICE).toMatch(/first step/);
  });

  it('takes a correction of the open plan as the surface the case has', () => {
    useCase.setState({ meshes: [mesh('brain', 'brain', 'brain-v1'), mesh('tumor', 'tumor', 'tumor-v2')] });
    usePlan.setState((s) => ({ document: { ...s.document, corrected: { tumor: 'tumor-v1' } } }));
    expect(rows(plan(), 1)[0]).toMatchObject({ originalMm3: 20000, extent: 0.8, replaced: false });
  });

  it('asks for the size of the first step\u2019s surface when it is not known', () => {
    useCase.setState({ meshes: [mesh('brain', 'brain', 'brain-v1'), mesh('tumor', 'tumor', 'tumor-v2')] });
    const data = plan();
    const { rows: unknown, needed } = resections(data, data.stages[1], { 'tumor-v2': size(30), 'tumor-resected': size(4) });
    expect(unknown[0]).toMatchObject({ originalMm3: null, residualMm3: 4000, extent: null });
    expect(needed.map((o) => o.version_id)).toEqual(['tumor-v1']);
  });
});
