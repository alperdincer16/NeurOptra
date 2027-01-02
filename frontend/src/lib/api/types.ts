/** TypeScript mirror of docs/API.md. Change both together, and backend/neuroptra/schemas. */

export type Vec3 = [number, number, number];
/** 4×4, row-major nested rows (affines and registration matrices). */
export type Matrix4Rows = [number[], number[], number[], number[]];
/** 16 numbers, column-major like THREE.Matrix4.elements (object transforms). */
export type Matrix4Elements = number[];

export interface Page<T> { items: T[]; total: number }
export type Severity = 'info' | 'warning' | 'error';
export interface Warning { code: string; severity: Severity; message: string }
export interface PersonRef { id: string; full_name: string }

// ---------------------------------------------------------------- account

export type Role = 'admin' | 'surgeon' | 'resident' | 'researcher' | 'viewer';
export interface User {
  id: string;
  email: string;
  full_name: string;
  title: string | null;
  specialty: string | null;
  /** Where the person says they work. It gives no access; `institution` does. */
  affiliation: string | null;
  role: Role;
  institution: { id: string; name: string } | null;
  email_verified: boolean;
  mfa_enabled: boolean;
  created_at: string;
}
export type AuthStatus = 'anonymous' | 'mfa_required' | 'mfa_enrollment_required' | 'authenticated';
export interface AuthState {
  status: AuthStatus;
  user: User | null;
  csrf_token: string | null;
  idle_timeout_seconds: number;
  expires_at: string | null;
  /** Whether anybody can create an account on this server. Every answer of the server has it. */
  registration?: 'open' | 'invitation';
}
export interface SessionInfo {
  id: string;
  created_at: string;
  last_seen: string;
  ip: string | null;
  user_agent: string | null;
  current: boolean;
}
export interface StorageUsage {
  used_bytes: number;
  quota_bytes: number;
  by_case: { case_id: string; name: string; bytes: number }[];
}

// ------------------------------------------------------------ institution

export interface InstitutionSettings {
  idle_timeout_minutes: number;
  require_mfa: boolean;
  allow_external_sharing: boolean;
  max_share_days: number | null;
  archived_retention_days: number | null;
  force_deidentification: boolean;
}
export interface Institution {
  id: string;
  name: string;
  created_at: string;
  member_count: number;
  case_count: number;
  storage_bytes: number;
  settings: InstitutionSettings;
}
export type Member = User & { disabled: boolean; last_login_at: string | null; case_count: number };
export interface Invitation { id: string; email: string; role: Role; expires_at: string; created_at: string }
export interface AuditEntry {
  id: string;
  created_at: string;
  user: (PersonRef & { email: string }) | null;
  action: string;
  resource_type: string;
  resource_id: string | null;
  case_id: string | null;
  ip: string | null;
  detail: Record<string, unknown>;
  /** The names of those whom the details mention, by identifier */
  people: Record<string, string>;
}
export interface OutboxEmail { id: string; to: string; subject: string; body: string; link: string | null; created_at: string }

// ------------------------------------------------------------------ cases

export type Region =
  | 'cranial' | 'skull_base' | 'posterior_fossa' | 'functional' | 'vascular'
  | 'spine_cervical' | 'spine_thoracic' | 'spine_lumbar' | 'other';
export type Permission = 'owner' | 'edit' | 'view';
export interface Case {
  id: string;
  case_identifier: string;
  name: string;
  contains_phi: boolean;
  pathology: string | null;
  region: Region | null;
  procedure: string | null;
  notes: string | null;
  tags: string[];
  status: 'active' | 'archived';
  processing_status: 'empty' | 'processing' | 'ready' | 'error';
  modalities: string[];
  reference_series_id: string | null;
  is_sample: boolean;
  owner: PersonRef;
  permission: Permission;
  has_thumbnail: boolean;
  counts: { series: number; segmentations: number; meshes: number; plans: number; comments: number };
  storage_bytes: number;
  created_at: string;
  updated_at: string;
  last_opened_at: string | null;
}
export interface CaseInput {
  case_identifier: string;
  name: string;
  contains_phi?: boolean;
  pathology?: string | null;
  region?: Region | null;
  procedure?: string | null;
  notes?: string | null;
  tags?: string[];
}
export interface CaseQuery {
  q?: string;
  status?: 'active' | 'archived' | 'all';
  region?: string;
  pathology?: string;
  procedure?: string;
  modality?: string;
  shared?: 'all' | 'mine' | 'shared';
  sort?: 'updated' | 'created' | 'name' | 'opened';
  limit?: number;
  offset?: number;
}
export interface Facet { value: string; count: number }
export interface CaseFacets { regions: Facet[]; pathologies: Facet[]; procedures: Facet[]; modalities: Facet[] }

// ---------------------------------------------------------------- uploads

export type Sequence =
  | 'T1' | 'T1C' | 'T2' | 'FLAIR' | 'DWI' | 'ADC' | 'SWI' | 'CT' | 'CTA' | 'MRA' | 'MRV'
  | 'DTI' | 'FMRI' | 'PD' | 'OTHER';
export interface UploadOptions {
  deidentify?: boolean;
  kind?: 'auto' | 'mask' | 'activation';
  sequence?: Sequence;
  reference_series_id?: string;
  mesh_space?: 'auto' | 'RAS' | 'LPS';
  mesh_unit?: 'mm' | 'cm' | 'm';
}
export interface Upload {
  id: string;
  case_id: string;
  status: 'receiving' | 'processing' | 'done' | 'failed' | 'aborted';
  chunk_size: number;
  files: { id: string; name: string; size: number; chunks: number; received: number[] }[];
  options: UploadOptions;
  expires_at: string;
}
export interface IngestResult {
  series_ids: string[];
  segmentation_ids: string[];
  mesh_ids: string[];
  tractogram_ids: string[];
  /** `positions` and `archives` (all or a `partial` list) lead to the uploaded files, where `file` must not name them. */
  rejected: { file: string; reason: string; count?: number; positions?: number[]; archives?: number[]; partial?: boolean }[];
  warnings: Warning[];
}

// ----------------------------------------------------------------- series

export type VoxelType = 'int16' | 'uint8' | 'float32';
export interface Series {
  id: string;
  case_id: string;
  modality: 'MR' | 'CT' | 'OTHER';
  sequence: Sequence;
  sequence_source: 'header' | 'inferred' | 'user';
  description: string;
  source_format: 'dicom' | 'nifti' | 'nrrd' | 'derived';
  dims: Vec3;
  frames: number;
  spacing: Vec3;
  affine: Matrix4Rows;
  to_world: Matrix4Rows;
  dtype: VoxelType;
  unit: string;
  intensity: { min: number; max: number; p01: number; p50: number; p99: number };
  window: { center: number; width: number };
  acquisition_plane: 'axial' | 'coronal' | 'sagittal' | 'oblique' | 'isotropic';
  num_files: number;
  size_bytes: number;
  /** What it takes of the storage, with its original files. `size_bytes` counts its voxels as they are in memory. */
  stored_bytes: number;
  warnings: Warning[];
  deidentified: boolean;
  metadata: Record<string, unknown>;
  derived_from: string | null;
  registration_id: string | null;
  created_at: string;
}
export interface Registration {
  id: string;
  case_id: string;
  moving_series_id: string;
  fixed_series_id: string;
  mode: 'rigid' | 'affine' | 'deformable';
  matrix: Matrix4Rows;
  metric: { name: string; before: number; after: number };
  inverse_consistency_mm: number | null;
  overlap_fraction: number;
  quality: 'good' | 'review' | 'failed';
  checks: { name: string; passed: boolean; detail: string }[];
  status: 'unreviewed' | 'accepted' | 'rejected';
  resampled_series_id: string | null;
  created_at: string;
}

export interface Job {
  id: string;
  case_id: string;
  kind: 'ingest' | 'segment' | 'mesh' | 'register' | 'sample' | 'export';
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
  progress: number;
  stage: string;
  result: Record<string, unknown> | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------- segmentations

export type SegmentationMethod = 'automated' | 'estimated' | 'manual' | 'edited' | 'imported';
export type ReviewStatus = 'unreviewed' | 'approved' | 'rejected';
export interface MaskQuality {
  components: number;
  largest_component_fraction: number;
  holes: number;
  touches_border: boolean;
  notes: string[];
}
export interface Segmentation {
  id: string;
  case_id: string;
  series_id: string;
  name: string;
  structure: string;
  color: string;
  method: SegmentationMethod;
  review_status: ReviewStatus;
  version: number;
  voxel_count: number;
  volume_ml: number;
  algorithm: { name: string; version: string; kind: 'classical' | 'atlas' | 'ai_model'; params: Record<string, unknown> } | null;
  confidence: { score: number; basis: string } | null;
  limitations: string[];
  quality: MaskQuality | null;
  edited_fraction: number | null;
  reviewed_by: PersonRef | null;
  reviewed_at: string | null;
  mesh_id: string | null;
  mesh_outdated: boolean;
  created_at: string;
  updated_at: string;
}
export interface SegmentationVersion {
  version: number;
  method: SegmentationMethod;
  voxel_count: number;
  volume_ml: number;
  note: string | null;
  created_at: string;
  created_by: PersonRef | null;
}
export interface SegmentationCapability {
  structure: string;
  label: string;
  group: string;
  supported: boolean;
  kind: 'classical' | 'atlas' | 'ai_model' | 'manual';
  yields: 'automated' | 'estimated' | null;
  reason: string;
  requires: string[];
}
export interface StructureInfo {
  key: string;
  label: string;
  group: string;
  region: 'cranial' | 'spinal' | 'any';
  color: string;
  opacity: number;
  critical: boolean;
}

// ----------------------------------------------------------------- meshes

/** What a surface that a plan has made can have of the reconstructed tumors. Stored in `quality.tissue` of the version, and never changed. */
export interface TissueRecord {
  /** By how much its volume is larger than it was reconstructed. Null when parts that overlap or have different sizes were joined. */
  scale: number | null;
  /** The tumors: ids of meshes */
  tumors: string[];
  /** Something that is no tumor was joined with it. */
  other: boolean;
  /**
   * Once something was divided: the parts of structures that it has. Each is the id of a mesh, and then the sides of the cuts
   * that it lies on, as `<cut>.<side>`, or `<cut>.<side>/<sides>` when there are more than two. Surfaces with the same structure
   * have different tissue if one cut lies between them.
   */
  pieces?: string[][];
}
export interface MeshVersion {
  id: string;
  mesh_id: string;
  number: number;
  kind: 'original' | 'edited' | 'simulated';
  label: string;
  plan_id: string | null;
  parent_version_id: string | null;
  sha256: string;
  vertex_count: number;
  triangle_count: number;
  volume_ml: number | null;
  area_cm2: number;
  watertight: boolean;
  manifold: boolean;
  bounds: [Vec3, Vec3];
  quality: Record<string, unknown>;
  deviation: { max_mm: number; mean_mm: number; tolerance_mm: number } | null;
  created_at: string;
  created_by: PersonRef | null;
}
export interface Mesh {
  id: string;
  case_id: string;
  plan_id: string | null;
  parent_mesh_id: string | null;
  segmentation_id: string | null;
  name: string;
  structure: string;
  group: string;
  color: string;
  opacity: number;
  origin: 'imaging' | 'imported' | 'simulation';
  source_method: SegmentationMethod | null;
  /** Share of the mask behind the current version that a person has changed (0..1), null if none or if nothing tells. */
  source_edited_fraction: number | null;
  /** That of the segmentation, or that of the current version itself once a person has corrected it. */
  review_status: ReviewStatus | null;
  /** The surface was corrected by hand after its segmentation was reviewed: it needs a review of its own. */
  changed_since_review: boolean;
  /** Who approved a corrected surface. Null for a review of the segmentation, like `reviewed_at`. */
  reviewed_by: PersonRef | null;
  reviewed_at: string | null;
  /** Only the owner of the case may change this model. */
  owner_only: boolean;
  original_version: MeshVersion;
  current_version: MeshVersion;
  /** The versions of the kinds original and edited, oldest first. Every other one shows something simulated. */
  reconstruction_ids: string[];
  version_count: number;
  outdated: boolean;
  /** Out of date because its series was moved, so it lies where the series lay before */
  left_behind: boolean;
  /** The versions of every kind of which the same holds, oldest first. A plan can show an earlier one than the case has. Left out by a server from before it said so */
  left_behind_ids?: string[];
  created_at: string;
  updated_at: string;
}
export interface Tractogram {
  id: string;
  case_id: string;
  name: string;
  source_format: 'trk' | 'tck';
  color: string;
  streamline_count: number;
  point_count: number;
  length_mm: { min: number; mean: number; max: number };
  /** The series that was named for it, which can have been deleted since */
  series_id: string | null;
  /** That series is not aligned with the reference series, or was not when it was deleted. Or nobody named one, where that matters. */
  unaligned: boolean;
  /** That series was moved after the import, so the tract lies where the series lay before. */
  outdated: boolean;
  created_at: string;
}

// ------------------------------------------------------------------ plans

export interface CameraState {
  position: Vec3;
  target: Vec3;
  up: Vec3;
  /** Vertical field of view in degrees (perspective) */
  fov: number;
  orthographic: boolean;
  /** Visible height in mm at the target (orthographic) */
  orthoHeight: number;
}
export interface ClipPlane {
  id: string;
  name: string;
  /** Points p with normal·p + constant < 0 are hidden */
  normal: Vec3;
  constant: number;
  enabled: boolean;
  /** Mesh ids the plane acts on; null = everything */
  scope: string[] | null;
}
export interface Viewpoint { id: string; name: string; camera: CameraState }

export type MeasurementType = 'distance' | 'angle' | 'path' | 'surface_area' | 'volume' | 'clearance' | 'image_area' | 'derived';
export type MeasurementUnit = 'mm' | '°' | 'cm²' | 'mL' | '%' | 'HU';
export interface Measurement {
  id: string;
  type: MeasurementType;
  label: string;
  points: Vec3[];
  value: number;
  unit: MeasurementUnit;
  /** What the number describes. Never mix the two in one total. */
  basis: 'original' | 'simulated';
  source: 'image' | 'model';
  mesh_version_ids: string[];
  /** For a distance to a structure: where the step showed these surfaces then, in the same order. The number says nothing of one that was moved since. */
  mesh_transforms?: Matrix4Elements[];
  /** For an exposure: the same of the structures that were tested for being in the way. */
  in_the_way?: { mesh_version_ids: string[]; mesh_transforms: Matrix4Elements[] };
  /** For the margin of a path: the path, the structure or tract, and the shape the path had then. The number says nothing of a path that was changed since. */
  trajectory_id?: string;
  structure_id?: string;
  trajectory_shape?: Pick<Trajectory, 'points' | 'corridor' | 'implant'>;
  /** The name that margin was kept under. Where the label is another one a person gave it, and it stays when the margin is updated. */
  kept_label?: string;
  created_at: string;
}
export interface Annotation { id: string; text: string; point: Vec3; mesh_id: string | null; color: string; created_at: string }

export type Implant =
  | { kind: 'screw'; diameter_mm: number; length_mm: number; head_diameter_mm: number; head_length_mm: number }
  | { kind: 'electrode'; diameter_mm: number; contacts: number; contact_length_mm: number; contact_spacing_mm: number; tip_length_mm: number };
export interface Trajectory {
  id: string;
  name: string;
  purpose: 'surgical' | 'electrode' | 'screw';
  /** Entry first, target last. More than two points form a customised path. */
  points: Vec3[];
  color: string;
  visible: boolean;
  preferred: boolean;
  corridor: { shape: 'none' | 'cylinder' | 'cone'; entry_radius_mm: number; target_radius_mm: number };
  implant: Implant | null;
  notes: string;
  created_at: string;
}

/** Recipe of a reflected flap. The baked geometry is the StageObject's version. */
export interface FlapPose {
  rest_version_id: string;
  hinge: [Vec3, Vec3];
  /** Outward surface normal at the hinge */
  normal: Vec3;
  /** From the hinge towards the free edge */
  direction: Vec3;
  angle_deg: number;
  bend_radius_mm: number;
}
export interface StageObject {
  mesh_id: string;
  version_id: string;
  visible: boolean;
  opacity: number;
  color: string;
  wireframe: boolean;
  locked: boolean;
  /** Rigid or scaling transform on top of the geometry; column-major */
  transform: Matrix4Elements;
  flap: FlapPose | null;
  /** Surface appearance; chosen from the structure when missing */
  material?: 'tissue' | 'bone' | 'matte' | 'glossy';
}
/** What was set by hand for one object of a stage, besides its appearance */
export interface HandState {
  mesh_id: string;
  /** Put back to the reconstruction */
  reconstruction?: true;
  /** An earlier simulated version that was chosen */
  version_id?: string;
  /** What the stage had of it before one of these two. Plans of older versions do not tell. */
  before_version_id?: string;
  /** Position that was chosen */
  transform?: Matrix4Elements;
  /** How far a flap was turned */
  fold?: { angle_deg: number; bend_radius_mm: number };
}
/** Which of these were set by hand for an object of a stage, and the version it had before it was given another one */
export interface HandMark { mesh_id: string; reset?: true; version?: true; moved?: true; folded?: true; before_version_id?: string }
export interface OperationMetric { key: string; label: string; value: number; unit: MeasurementUnit; basis: 'original' | 'simulated' }
export interface Operation {
  id: string;
  type: string;
  label: string;
  at: string;
  params: Record<string, unknown>;
  changes: { mesh_id: string; before_version_id: string | null; after_version_id: string | null }[];
  metrics: OperationMetric[];
  /**
   * What had been set by hand in the stage when the operation ran. Computing the stage again
   * sets it again before the operation.
   */
  hand?: HandState[];
}
export type StageKind =
  | 'initial' | 'scalp_incision' | 'scalp_reflection' | 'muscle_dissection' | 'craniotomy' | 'skull_base_drilling'
  | 'dural_opening' | 'corridor' | 'tumor_exposure' | 'resection' | 'spinal_exposure' | 'bone_removal' | 'instrumentation'
  | 'trajectory' | 'final' | 'custom';
export interface PlanStage {
  id: string;
  name: string;
  kind: StageKind;
  notes: string;
  created_at: string;
  updated_at: string;
  /** The stage this one was built on, and that stage's updated_at at the time */
  based_on: { stage_id: string; updated_at: string } | null;
  objects: StageObject[];
  camera: CameraState | null;
  clips: ClipPlane[];
  measurements: Measurement[];
  annotations: Annotation[];
  trajectories: Trajectory[];
  operations: Operation[];
  /**
   * Objects that were placed, folded or put to another version by hand in this stage, since the last
   * operation that changed them. When the stage is computed again, this is kept.
   */
  adjusted?: HandMark[];
  /** Opened by a change of the first stage that is no surgery. Surgery that follows gets a stage of its own. */
  before_surgery?: true;
}
export interface PlanData {
  schema: 1;
  stages: PlanStage[];
  active_stage_id: string | null;
  viewpoints: Viewpoint[];
  /** Mesh ids treated as critical structures in clearance analysis */
  critical_mesh_ids: string[];
  /** Anterior and posterior commissure and a midline point, for stereotactic coordinates */
  acpc?: { ac: Vec3; pc: Vec3; midline: Vec3 } | null;
}
export interface Plan {
  id: string;
  case_id: string;
  name: string;
  description: string | null;
  approach: string | null;
  parent_plan_id: string | null;
  parent_stage_id: string | null;
  revision: number;
  stage_count: number;
  is_preferred: boolean;
  created_by: PersonRef;
  created_at: string;
  updated_at: string;
  data: PlanData | null;
  /**
   * Only when one plan is asked for: what the surfaces that it names say of the tumors, by the ids of their versions. Null for one
   * without a record, and for one that the case no longer has. Reconstructions need none and are left out.
   */
  tissue?: Record<string, TissueRecord | null>;
}
export interface PlanVersion { revision: number; created_at: string; created_by: PersonRef | null; stage_count: number }
export interface ReportRequest {
  /** The one that the pictures show. Refused (409 revision_conflict) when the plan was saved since. */
  revision?: number;
  images: { stage_id: string | null; caption: string; png: string }[];
  sections: string[];
  notes?: string;
}

// ---------------------------------------------------------- collaboration

export interface Share {
  id: string;
  user: PersonRef & { email: string };
  permission: 'view' | 'edit';
  expires_at: string | null;
  /** The owner's institution does not allow access from outside, so this person has none */
  blocked: boolean;
  created_at: string;
}
export interface Comment {
  id: string;
  user: PersonRef;
  body: string;
  anchor: { plan_id?: string; stage_id?: string; point?: Vec3 } | null;
  resolved: boolean;
  created_at: string;
}

// ----------------------------------------------------------------- system

export interface SystemCapabilities {
  version: string;
  environment: 'development' | 'test' | 'production';
  job_backend: string;
  features: Record<string, { available: boolean; reason: string }>;
  models: {
    id: string;
    name: string;
    version: string;
    structures: string[];
    required_sequences: string[];
    available: boolean;
    reason: string;
    license: string;
    intended_use: string;
  }[];
}
