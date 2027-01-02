/** What a structure key means to the tools: which layer it is and how it looks by default. */
import type { Mesh, StageObject } from '@/lib/api/types';
import { IDENTITY } from '@/lib/vec';
import type { MaterialKey } from '../engine/shading';

export type Tissue = 'skin' | 'muscle' | 'bone' | 'dura' | 'brain' | 'tumor' | 'edema' | 'vessel' | 'nerve' | 'canal' | 'fluid' | 'function' | 'instrument' | 'other';

const RULES: [RegExp, Tissue][] = [
  [/^(bone_flap|bone_piece|burr)/, 'bone'],
  [/^(cavity|corridor)/, 'fluid'],
  [/^(scalp|skin|subcutaneous)/, 'skin'],
  [/muscle/, 'muscle'],
  [/^(skull|vertebra|sacrum|pedicles|laminae|spinous|transverse_processes)/, 'bone'],
  [/^dura/, 'dura'],
  [/tumor/, 'tumor'],
  [/^edema/, 'edema'],
  [/^(brain$|hemisphere|cerebellum|brainstem|.*_lobe_)/, 'brain'],
  [/^(arteries|veins|venous|spinal_vessels)/, 'vessel'],
  [/^(cranial_nerves|white_matter|nerve_roots|spinal_cord)/, 'nerve'],
  [/^spinal_canal/, 'canal'],
  [/^(ventricles|discs)/, 'fluid'],
  [/^functional_area/, 'function'],
  [/^(implant|screw|electrode)/, 'instrument'],
];
export const tissueOf = (structure: string): Tissue => RULES.find(([rule]) => rule.test(structure))?.[1] ?? 'other';

/** Taken out of the patient, or empty space: nothing to keep a distance from. */
export const isLoose = (structure: string): boolean => /^(bone_flap|bone_piece|cavity)$/.test(structure);

export function materialOf(structure: string): MaterialKey {
  const tissue = tissueOf(structure);
  return tissue === 'bone' ? 'bone' : tissue === 'vessel' || tissue === 'fluid' || tissue === 'instrument' ? 'glossy' : 'tissue';
}

/** Opacity of the layers around a target when they should be looked through. */
export const SEE_THROUGH: Partial<Record<Tissue, number>> = { skin: 0.15, muscle: 0.5, bone: 0.3, dura: 0.12, brain: 0.4, edema: 0.25 };

/** Parts that repeat a structure shown as a whole start hidden, so nothing is drawn twice. */
function startsHidden(mesh: Mesh, all: Mesh[]): boolean {
  const has = (test: RegExp) => all.some((other) => other.id !== mesh.id && test.test(other.structure));
  if (/^hemisphere_|_lobe_/.test(mesh.structure)) return has(/^brain$/);
  if (mesh.structure === 'subcutaneous_tissue') return has(/^scalp$/);
  if (/^(vertebral_bodies|pedicles|laminae|spinous_processes|transverse_processes)$/.test(mesh.structure)) return has(/^vertebra/);
  if (mesh.structure === 'vertebrae') return has(/^vertebra_/);
  return false;
}

export function stageObject(mesh: Mesh, all: Mesh[] = [mesh]): StageObject {
  return {
    mesh_id: mesh.id,
    version_id: mesh.current_version.id,
    visible: !startsHidden(mesh, all),
    opacity: mesh.opacity,
    color: mesh.color,
    wireframe: false,
    locked: false,
    transform: IDENTITY,
    flap: null,
    material: materialOf(mesh.structure),
  };
}
