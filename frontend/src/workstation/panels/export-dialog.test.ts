import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Case, Mesh, Segmentation, Series, StageObject } from '@/lib/api/types';
import { IDENTITY } from '@/lib/vec';
import { resetCase, useCase } from '../state/case';
import { exportable } from '../state/exports';
import { currentStage, resetPlan, usePlan } from '../state/plan';
import { createStage } from '../state/plan-data';
import { resetView, setView } from '../state/view';
import { ExportDialog, modelNote } from './export-dialog';
import { markupOf, wordsOf } from './panel.fixtures';

// The page puts the dialog into the document and shows one tab at a time. Here all of them are read together.
vi.mock('@/components/ui', async (original) => {
  const inside = ({ children }: { children?: ReactNode }) => children;
  return { ...(await original<object>()), Dialog: inside, Tabs: inside, TabPanel: inside };
});

const markup = (): string => markupOf(createElement(ExportDialog, { onClose: () => undefined }));
const FACE = 'The skin surface is shown: a person can be recognizable by it.';
/** How often the dialog says that a face can be seen: once each for the picture and the video */
const faces = (): number => wordsOf(markup()).split(FACE).length - 1;

/** A structure from the T2, which was registered to the T1 */
const mesh = (id: string, structure: string, more: Partial<Mesh> = {}): Mesh =>
  ({ id, name: id, structure, origin: 'imaging', segmentation_id: 'mask', parent_mesh_id: null, outdated: false, current_version: { id: `${id}-1` }, original_version: { id: `${id}-1` }, ...more }) as unknown as Mesh;
const series = (id: string, ...warnings: string[]): Series => ({ id, warnings: warnings.map((code) => ({ code, severity: 'info', message: '' })) }) as unknown as Series;
const mask = (id: string, series_id: string): Segmentation => ({ id, name: 'Tumor', series_id, color: '#ffffff', volume_ml: 3 }) as Segmentation;
const show = (id: string, visible = true): StageObject => ({ mesh_id: id, version_id: `${id}-1`, visible, opacity: 1, color: '#ffffff', wireframe: false, locked: false, transform: IDENTITY, flap: null });
/** A plan in which each step shows the skin or not. The first one is active. */
function open(...skin: boolean[]): void {
  const stages = skin.map((visible, i) => createStage(`Step ${i + 1}`, 'custom', null, [show('skin', visible), show('tumor')]));
  usePlan.setState((s) => ({ document: { ...s.document, data: { ...s.document.data, stages, active_stage_id: stages[0].id } } }));
}

beforeEach(() => {
  resetCase();
  resetPlan();
  resetView();
  useCase.setState({
    case: { id: 'case', reference_series_id: 't1' } as Case, meshes: [mesh('skin', 'scalp'), mesh('tumor', 'tumor')],
    segmentations: [mask('mask', 't2')], series: [series('t1'), series('t2')],
  });
  open(false);
});

describe('what the export dialog says about the files', () => {
  it('names the coordinates of models by the series they refer to, not by the images they were drawn on', () => {
    expect(wordsOf(markup())).toContain('True to size, in millimeters, in the coordinates of the reference series.');
    expect(modelNote('glb', true)).toBe('True to size, in meters as the format requires, in the coordinates of the reference series.');
    // A case without images has no reference series.
    useCase.setState({ case: { id: 'case', reference_series_id: null } as Case });
    expect(wordsOf(markup())).toContain('True to size, in millimeters, in the coordinates that the models came with.');
  });

  it('claims the reference series only for models that are known to lie in its coordinates, as the manifest in the file does', () => {
    // backend/neuroptra/services/provenance.py says the same of the same models, each in its own entry.
    useCase.setState((s) => ({ segmentations: [...s.segmentations, mask('edema', 'flair')], series: [...s.series, series('flair', 'contrast_unknown', 'unregistered')] }));
    const remarks: [Partial<Mesh>, string][] = [
      [{ segmentation_id: 'edema' }, 'tumor is not aligned with the reference series.'],
      [{ outdated: true }, 'tumor was built before the segmentation or the place of the series changed.'],
      [{ segmentation_id: 'deleted' }, 'Nothing says whether tumor fits the images.'],
      [{ origin: 'imported', segmentation_id: null }, 'Nothing says whether tumor fits the images.'],
    ];
    for (const [tumor, remark] of remarks) {
      useCase.setState({ meshes: [mesh('skin', 'scalp'), mesh('tumor', 'tumor', tumor)] });
      // The tumor alone, and together with the skin, whose place is known
      open(false);
      expect(wordsOf(markup())).toContain(`True to size, in millimeters. ${remark}`);
      open(true);
      expect(wordsOf(markup())).toContain(`True to size, in millimeters, in the coordinates of the reference series. ${remark} The export includes the skin surface: a person can be recognizable by it.`);
    }
  });

  it('follows a part to the structure it was made from, and names several models in one sentence', () => {
    useCase.setState((s) => ({
      segmentations: [...s.segmentations, mask('edema', 'flair')], series: [...s.series, series('flair', 'unregistered')],
      meshes: [
        mesh('skin', 'scalp'), mesh('tumor', 'tumor', { segmentation_id: 'edema' }), mesh('plate', 'implant', { origin: 'imported', segmentation_id: null }),
        mesh('rest', 'tumor', { origin: 'simulation', segmentation_id: null, parent_mesh_id: 'part' }), mesh('part', 'tumor', { origin: 'simulation', segmentation_id: null, parent_mesh_id: 'tumor' }),
        mesh('flap', 'scalp', { origin: 'simulation', segmentation_id: null, parent_mesh_id: 'skin' }), mesh('screw', 'implant', { origin: 'simulation', segmentation_id: null }),
      ],
    }));
    const note = (...ids: string[]) => {
      usePlan.setState((s) => ({ document: { ...s.document, data: { ...s.document.data, stages: s.document.data.stages.map((stage) => ({ ...stage, objects: ids.map((id) => show(id)) })) } } }));
      return modelNote('glb', true, exportable('step', currentStage()));
    };
    const size = 'True to size, in meters as the format requires';
    expect(note('skin', 'flap')).toBe(`${size}, in the coordinates of the reference series.`);
    expect(note('tumor', 'part', 'rest', 'plate')).toBe(`${size}. tumor, part and rest are not aligned with the reference series. Nothing says whether plate fits the images.`);
    expect(note('plate', 'flap', 'screw')).toBe(`${size}, in the coordinates of the reference series. Nothing says whether plate and screw fit the images.`);
    // Without images, there is no reference series that anything could be compared with.
    expect(modelNote('stl', false, exportable('step', currentStage()))).toBe('True to size, in millimeters, in the coordinates that the models came with.');
  });

  it('says what a mask of a registered series comes with', () => {
    expect(wordsOf(markup())).toContain('Voxel for voxel on the grid of the images they were drawn on. Masks of a registered series come as a ZIP with manifest.json, which holds the transform to the coordinates of the models.');
  });

  it('says where the notes of a report are, and only what every report contains', () => {
    // backend/neuroptra/reports/pdf.py, _story: after the opening and the list "Before you rely on this plan"
    expect(markup()).toContain('placeholder="Shown at the beginning of the report"');
    const words = wordsOf(markup());
    expect(words).toContain('Always names what nobody has reviewed, estimates, and the known limitations.');
    expect(words).not.toContain('Lists how every structure was made');
  });

  it('says which line a picture carries', () => {
    expect(wordsOf(markup())).toContain('A line at the bottom says what the picture shows: a reconstruction, imported models or a simulated plan.');
  });
});

describe('the note about a recognizable face', () => {
  it('is there when a step of the video shows the skin, also when the active one does not', () => {
    open(false, false);
    expect(faces()).toBe(0);
    open(false, true);
    expect(faces()).toBe(1);
    open(true, false);
    expect(faces()).toBe(2);
  });

  it('goes by what is shown alone in the picture and in the video of the turning model, but not in the video of the plan', () => {
    open(true);
    expect(faces()).toBe(2);
    setView({ isolated: ['tumor'] });
    expect(faces()).toBe(0);
    open(true, true);
    expect(faces()).toBe(1);
  });
});
