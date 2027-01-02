import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mesh, Segmentation, Series, StageObject, StructureInfo } from '@/lib/api/types';
import { IDENTITY } from '@/lib/vec';
import { resetCase, useCase } from '../state/case';
import { resetPlan, usePlan } from '../state/plan';
import { resetView } from '../state/view';
import { AnatomyPanel, groupsFor } from './anatomy';
import { markupOf, wordsOf } from './panel.fixtures';

vi.mock('../hooks', async (original) => ({ ...(await original<typeof import('../hooks')>()), useMeshes: () => ({ error: () => null, peek: () => null }), useImages: () => ({ state: () => null, peek: () => null }) }));

const mesh = (id: string, name: string, more: Partial<Mesh> = {}): Mesh => ({ id, name, group: 'Brain', structure: id, origin: 'imaging', source_method: 'automated', review_status: 'approved', segmentation_id: `${id}-mask`, original_version: { id: `${id}-v1` }, current_version: { id: `${id}-v1` }, left_behind_ids: [], reconstruction_ids: [`${id}-v1`], ...more }) as unknown as Mesh;
const info = (key: string, group: string, region: StructureInfo['region'] = 'cranial') => ({ key, group, region, label: key }) as StructureInfo;
function show(meshes: Mesh[]): string {
  useCase.setState({ meshes, readOnly: false });
  const { document } = usePlan.getState();
  const [stage] = document.data.stages;
  const objects = meshes.map((m) => ({ mesh_id: m.id, version_id: `${m.id}-v1`, visible: true, locked: false, opacity: 1, color: '#ffffff', transform: IDENTITY }) as StageObject);
  usePlan.setState({ document: { ...document, data: { ...document.data, stages: [{ ...stage, objects }] } } });
  return wordsOf(markupOf(createElement(AnatomyPanel)));
}

beforeEach(() => {
  resetCase();
  resetPlan();
  resetView();
});

describe('the list of structures', () => {
  it('says how many were not reviewed or were rejected', () => {
    const list = [mesh('tumor', 'Tumor', { review_status: 'unreviewed' }), mesh('dura', 'Dura', { review_status: 'unreviewed' }), mesh('brain', 'Brain', { review_status: 'rejected' }), mesh('skull', 'Skull')];
    expect(show(list)).toContain('2 structures not reviewed, 1 structure rejected');
    expect(show(list)).toContain('Review');
    expect(show(list.slice(3))).not.toContain('reviewed');
    // What a simulation made has nothing to compare with the images.
    expect(show([mesh('flap', 'Bone flap', { origin: 'simulation', review_status: null })])).not.toContain('reviewed');
  });

  it('marks what is only estimated', () => {
    expect(show([mesh('dura', 'Dura', { source_method: 'estimated' })])).toMatch(/Dura.* est\./);
    expect(show([mesh('dura', 'Dura')])).not.toContain('est.');
  });
});

describe('the list of fiber tracts', () => {
  it('marks a tract that was left behind when its series was moved', () => {
    const tract = { id: 'cst', name: 'CST', color: '#ffffff', streamline_count: 5 };
    const marked = (outdated: boolean) => {
      useCase.setState({ tractograms: [{ ...tract, outdated }] as never });
      return markupOf(createElement(AnatomyPanel)).includes('aria-label="Out of date"');
    };
    expect([marked(false), marked(true)]).toEqual([false, true]);
  });
  it('marks a tract whose series is not aligned, like a surface of that series', () => {
    const marked = (unaligned: boolean) => {
      useCase.setState({ tractograms: [{ id: 'cst', name: 'CST', color: '#ffffff', streamline_count: 5, outdated: false, unaligned }] as never });
      return markupOf(createElement(AnatomyPanel)).includes('aria-label="Not aligned"');
    };
    expect([marked(false), marked(true)]).toEqual([false, true]);
  });
});

describe('the marks of a structure', () => {
  const apart = { code: 'unregistered', severity: 'warning', message: 'Another frame of reference.' };
  const at = (list: Mesh[], ...warnings: object[]) => {
    useCase.setState({ series: [{ id: 'ct', sequence: 'CT', description: '', metadata: {}, frames: 1, warnings }] as unknown as Series[], segmentations: list.filter((m) => m.segmentation_id).map((m) => ({ id: m.segmentation_id, series_id: 'ct' })) as unknown as Segmentation[] });
    show(list);
    return markupOf(createElement(AnatomyPanel));
  };
  const flap = mesh('flap', 'Bone flap', { origin: 'simulation', source_method: null, review_status: null, segmentation_id: null, parent_mesh_id: 'skull' });

  it('say when it does not stand in its place, or shows an earlier state of its mask', () => {
    const list = [mesh('skull', 'Skull')];
    expect(at(list)).not.toMatch(/Not aligned|Out of date/);
    expect(at(list, apart)).toContain('aria-label="Not aligned"');
    expect(at([mesh('skull', 'Skull', { outdated: true })])).toContain('aria-label="Out of date"');
  });
  it('say it of an earlier surface that the plan still shows, and of a piece of one, although the case has another one in the right place', () => {
    const again = (left_behind_ids: string[]) => mesh('skull', 'Skull', { left_behind: false, left_behind_ids, current_version: { id: 'skull-v2' } as Mesh['current_version'] });
    expect(at([again([]), flap])).not.toContain('Out of date');
    expect(at([again([]), flap]).split('aria-label="The case has another surface"')).toHaveLength(2); // the mask was corrected, for example
    expect(at([mesh('skull', 'Skull'), flap])).not.toContain('The case has another surface');
    expect(at([again(['skull-v1']), flap]).split('aria-label="Out of date"')).toHaveLength(3);
  });
  it('are those of the structure it was cut from, for a piece that a step has made', () => {
    expect(at([mesh('skull', 'Skull', { outdated: true, source_method: 'estimated' }), flap]).split('aria-label="Out of date"')).toHaveLength(3);
    expect(wordsOf(at([mesh('skull', 'Skull', { source_method: 'estimated' }), flap])).split(' est.')).toHaveLength(3);
  });
  it('stay with a piece when the structure that it was cut from is gone', () => {
    const piece = (cut_from: object, more: Partial<Mesh> = {}) => [{ ...flap, original_version: { id: 'flap-v1', quality: { cut_from } } as unknown as Mesh['original_version'], ...more }];
    expect(at(piece({ series_id: 'ct', method: 'manual' }))).not.toMatch(/Not aligned|Out of date|est\./);
    expect(at(piece({ series_id: 'ct' }), apart)).toContain('aria-label="Not aligned"');
    expect(at(piece({ series_id: 'gone', deleted: { aligned: false } }))).toContain('aria-label="Not aligned"');
    expect(at(piece({ series_id: 'gone' }, { outdated: true, left_behind: true }))).toContain('aria-label="Out of date"');
    expect(wordsOf(at(piece({ method: 'estimated' })))).toContain(' est.');
  });
  it('stay with a piece when the structure that it was cut from was built again at another place', () => {
    const quality = { cut_from: { series_id: 'ct', to_world: IDENTITY } };
    const piece = { ...flap, outdated: true, left_behind: true, original_version: { id: 'flap-v1', quality } as unknown as Mesh['original_version'] };
    expect(at([mesh('skull', 'Skull'), piece]).split('aria-label="Out of date"')).toHaveLength(2);
  });
  it('stand after the buttons that appear with the pointer, so that these push nothing away', () => {
    const row = at([mesh('skull', 'Skull', { outdated: true })]);
    const order = ['Lock Skull', 'Actions for Skull', 'Out of date', 'Opacity of Skull'].map((label) => row.indexOf(`aria-label="${label}"`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(order[0]).toBeGreaterThan(-1);
  });
  it('leave no series without a name', () => {
    useCase.setState({ series: [{ id: 'x', sequence: 'OTHER', description: '', metadata: { series_number: 4 }, frames: 1, warnings: [] }] as unknown as Series[] });
    expect(show([])).toContain('Series 4');
  });
});

describe('the groups that a structure can be moved to', () => {
  const structures = [info('brain', 'Brain'), info('disc', 'Discs', 'spinal'), info('skin', 'Soft tissue', 'any')];

  it('are those of the region, those that somebody made, and the rest', () => {
    const made = [mesh('tumor', 'Tumor', { group: 'To be resected' }), mesh('flap', 'Flap', { group: 'Simulated', origin: 'simulation' })];
    expect(groupsFor(structures, made, 'cranial')).toEqual(['Brain', 'Soft tissue', 'To be resected', 'Other']);
    expect(groupsFor(structures, [], 'spine_cervical')).toEqual(['Discs', 'Soft tissue', 'Other']);
    expect(groupsFor(structures, [], null)).toEqual(['Brain', 'Soft tissue', 'Other']);
  });
});
