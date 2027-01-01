/** How the interface names the values of the API. One place, so that a thing has one name everywhere. */
import type { Job, Mesh, Region, Registration, Role, Segmentation, SegmentationMethod, Sequence, Series } from './api/types';

const pairs = <V extends string>(map: Record<V, string>) => (Object.entries(map) as [V, string][]).map(([value, label]) => ({ value, label }));

export const regionLabel: Record<Region, string> = {
  cranial: 'Cranial',
  skull_base: 'Skull base',
  posterior_fossa: 'Posterior fossa',
  functional: 'Functional',
  vascular: 'Vascular',
  spine_cervical: 'Cervical spine',
  spine_thoracic: 'Thoracic spine',
  spine_lumbar: 'Lumbar spine',
  other: 'Other',
};
export const regionOptions = pairs(regionLabel);

export const sequenceLabel: Record<Sequence, string> = {
  T1: 'T1',
  T1C: 'T1 with contrast',
  T2: 'T2',
  FLAIR: 'FLAIR',
  DWI: 'DWI',
  ADC: 'ADC map',
  SWI: 'SWI',
  CT: 'CT',
  CTA: 'CT angiography',
  MRA: 'MR angiography',
  MRV: 'MR venography',
  DTI: 'Diffusion tensor',
  FMRI: 'Functional MRI',
  PD: 'Proton density',
  OTHER: 'Other or unknown',
};
export const sequenceOptions = pairs(sequenceLabel);

export const modalityLabel: Record<Series['modality'], string> = { MR: 'MRI', CT: 'CT', OTHER: 'Other' };
export const nameModality = (value: string): string => modalityLabel[value as Series['modality']] ?? value;

export const planeLabel: Record<Series['acquisition_plane'], string> = {
  axial: 'axial',
  coronal: 'coronal',
  sagittal: 'sagittal',
  oblique: 'oblique',
  isotropic: 'isotropic 3D',
};
export const sourceFormatLabel: Record<Series['source_format'], string> = { dicom: 'DICOM', nifti: 'NIfTI', nrrd: 'NRRD', derived: 'computed' };

export const roleInfo: Record<Role, { label: string; description: string }> = {
  admin: { label: 'Administrator', description: 'Manages members, policy and the audit log. The role alone gives no access to cases of others.' },
  surgeon: { label: 'Surgeon', description: 'Creates, edits and shares cases.' },
  resident: { label: 'Resident', description: 'Creates, edits and shares cases. The same rights as a surgeon.' },
  researcher: { label: 'Researcher', description: 'Creates, edits and shares cases. The same rights as a surgeon.' },
  viewer: { label: 'Viewer', description: 'Opens cases that were shared. Cannot change anything.' },
};
export const roleOptions = (Object.keys(roleInfo) as Role[]).map((value) => ({ value, ...roleInfo[value] }));

export const jobLabel: Record<Job['kind'], string> = {
  ingest: 'Importing files',
  segment: 'Segmenting',
  mesh: 'Building models',
  register: 'Registering series',
  sample: 'Preparing the sample case',
  export: 'Preparing the export',
};

/** What to say about a model that was built again and took the place of one that a person had corrected. */
export const replacedCorrection = ({ result }: Pick<Job, 'result'>): string | undefined =>
  typeof result?.replaced_correction === 'number' ? `It replaced version ${result.replaced_correction}, which was corrected by hand. That version is still in the list of versions.` : undefined;

export const registrationModes: { value: Registration['mode']; label: string; description: string }[] = [
  { value: 'rigid', label: 'Rigid', description: 'Rotation and translation. The right choice for two scans of the same patient.' },
  { value: 'affine', label: 'Affine', description: 'Adds scaling and shear, e.g. for uncorrected gradient distortion.' },
  { value: 'deformable', label: 'Deformable', description: 'Warps the image locally and stores a resampled copy. Compare the result with the original with care.' },
];

export const algorithmKindLabel: Record<NonNullable<Segmentation['algorithm']>['kind'], string> = {
  classical: 'Image processing',
  atlas: 'Atlas',
  ai_model: 'Trained model',
};

export const originLabel: Record<Mesh['origin'], string> = { imaging: 'From imaging', imported: 'Imported', simulation: 'Simulated' };
/** What a model from imaging was built from. */
export const sourceLabel: Record<SegmentationMethod, string> = {
  automated: 'From a segmentation found by an algorithm in the images',
  estimated: 'Estimated from an atlas or a geometric rule, not directly seen in the images',
  manual: 'From a segmentation drawn by a person',
  edited: 'From a segmentation that a person changed',
  imported: 'From an imported segmentation',
};

/** What the server says as well when it refuses a change of such a surface */
export const OWNER_ONLY = 'Only the owner of the case may change this surface.';
export const OWNER_DELETES = 'Only the owner of the case can delete a surface that was built from its images.';

/** "left_putamen" → "Left putamen", for structures missing from the catalogue. */
export const humanize = (key: string): string => {
  const text = key.replace(/[_.]+/g, ' ').trim();
  return text ? text[0].toUpperCase() + text.slice(1) : key;
};

export const initials = (name: string): string => {
  const words = name.replace(/^(dr|prof|pd)\.?\s+/i, '').split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] ?? '') + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase() || '?';
};
