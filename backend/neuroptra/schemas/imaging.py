"""Series, registrations, segmentations, meshes and tractograms."""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import Field, StringConstraints

from neuroptra.schemas.common import (
    Color,
    Counter,
    Id,
    Line,
    Matrix4Rows,
    Method,
    Model,
    Name,
    PersonRef,
    ReviewStatus,
    Sequence,
    Slug,
    Smoothing,
    Unit,
    Warning_,
)

AlgorithmKind = Literal["classical", "atlas", "ai_model"]
Finite = Annotated[float, Field(allow_inf_nan=False)]


# ----------------------------------------------------------------------------------- series


class Intensity(Model):
    min: float
    max: float
    p01: float
    p50: float
    p99: float


class Window(Model):
    center: Finite
    width: Annotated[float, Field(gt=0, allow_inf_nan=False)]


class SeriesOut(Model):
    id: str
    case_id: str
    modality: Literal["MR", "CT", "OTHER"]
    sequence: Sequence
    sequence_source: Literal["header", "inferred", "user"]
    description: str
    source_format: Literal["dicom", "nifti", "nrrd", "derived"]
    dims: tuple[int, int, int]
    frames: int
    spacing: tuple[float, float, float]
    affine: Matrix4Rows
    to_world: Matrix4Rows
    dtype: Literal["int16", "uint8", "float32"]
    unit: str
    intensity: Intensity
    window: Window
    acquisition_plane: Literal["axial", "coronal", "sagittal", "oblique", "isotropic"]
    num_files: int
    size_bytes: int
    stored_bytes: int  # what it takes of the storage, with the original files
    warnings: list[Warning_]
    deidentified: bool
    metadata: dict[str, Any]
    derived_from: str | None
    registration_id: str | None
    created_at: datetime


class SeriesPatch(Model):
    sequence: Sequence | None = None
    description: Annotated[Line, StringConstraints(max_length=500)] | None = None
    window: Window | None = None


class RegisterSeriesIn(Model):
    fixed_series_id: Id
    mode: Literal["rigid", "affine", "deformable"]


class Metric(Model):
    name: str
    before: float
    after: float


class Check(Model):
    name: str
    passed: bool
    detail: str


class RegistrationOut(Model):
    id: str
    case_id: str
    moving_series_id: str
    fixed_series_id: str
    mode: Literal["rigid", "affine", "deformable"]
    matrix: Matrix4Rows
    metric: Metric
    inverse_consistency_mm: float | None
    overlap_fraction: float
    quality: Literal["good", "review", "failed"]
    checks: list[Check]
    status: Literal["unreviewed", "accepted", "rejected"]
    resampled_series_id: str | None
    created_at: datetime


class RegistrationPatch(Model):
    status: Literal["accepted", "rejected"]


# ---------------------------------------------------------------------------- segmentations


class CapabilityOut(Model):
    structure: str
    label: str
    group: str
    supported: bool
    kind: Literal["classical", "atlas", "ai_model", "manual"]
    yields: Literal["automated", "estimated"] | None
    reason: str
    requires: list[str]


class Algorithm(Model):
    name: str
    version: str
    kind: AlgorithmKind
    params: dict[str, Any] = Field(default_factory=dict)


class Confidence(Model):
    score: float
    basis: str


class MaskQuality(Model):
    components: int
    largest_component_fraction: float
    holes: int
    touches_border: bool
    notes: list[str]


class SegmentationOut(Model):
    id: str
    case_id: str
    series_id: str
    name: str
    structure: str
    color: str
    method: Method
    review_status: ReviewStatus
    version: int
    voxel_count: int
    volume_ml: float
    algorithm: Algorithm | None
    confidence: Confidence | None
    limitations: list[str]
    quality: MaskQuality | None
    edited_fraction: float | None
    reviewed_by: PersonRef | None
    reviewed_at: datetime | None
    mesh_id: str | None
    mesh_outdated: bool
    created_at: datetime
    updated_at: datetime


class AutoSegmentIn(Model):
    series_id: Id
    structures: Annotated[list[Slug], Field(min_length=1, max_length=100)]
    build_meshes: bool = True


class SegmentationIn(Model):
    series_id: Id
    name: Name
    structure: Slug
    color: Color | None = None
    origin_id: Id | None = None  # the segmentation whose edits it takes, which can be deleted by now


class SegmentationPatch(Model):
    name: Name | None = None
    structure: Slug | None = None
    color: Color | None = None
    review_status: ReviewStatus | None = None
    # What the reviewer looked at
    reviewed_version: Counter | None = None
    reviewed_structure: Slug | None = None


class SegmentationVersionOut(Model):
    version: int
    method: Method
    voxel_count: int
    volume_ml: float
    note: str | None
    created_at: datetime
    created_by: PersonRef | None


class RevertIn(Model):
    version: Counter


class MeshOptions(Model):
    smoothing: Smoothing = "standard"
    max_deviation_mm: Annotated[float, Field(gt=0, le=10)] | None = None


# ----------------------------------------------------------------------------------- meshes


class DeviationOut(Model):
    max_mm: float
    mean_mm: float
    tolerance_mm: float


class MeshVersionOut(Model):
    id: str
    mesh_id: str
    number: int
    kind: Literal["original", "edited", "simulated"]
    label: str
    plan_id: str | None
    parent_version_id: str | None
    sha256: str
    vertex_count: int
    triangle_count: int
    volume_ml: float | None
    area_cm2: float
    watertight: bool
    manifold: bool
    bounds: list[list[float]]
    quality: dict[str, Any]
    deviation: DeviationOut | None
    created_at: datetime
    created_by: PersonRef | None


class MeshOut(Model):
    id: str
    case_id: str
    plan_id: str | None
    parent_mesh_id: str | None
    segmentation_id: str | None
    name: str
    structure: str
    group: str
    color: str
    opacity: float
    origin: Literal["imaging", "imported", "simulation"]
    source_method: Method | None
    source_edited_fraction: float | None
    review_status: ReviewStatus | None
    changed_since_review: bool
    reviewed_by: PersonRef | None
    reviewed_at: datetime | None
    owner_only: bool
    original_version: MeshVersionOut
    current_version: MeshVersionOut
    reconstruction_ids: list[str]
    version_count: int
    outdated: bool
    left_behind: bool  # outdated because its series was placed anew, so it lies where that lay before
    left_behind_ids: list[str]  # the same for every version, simulated ones included
    created_at: datetime
    updated_at: datetime


Group = Annotated[Line, StringConstraints(max_length=64, strip_whitespace=True)]
Label = Annotated[Line, StringConstraints(max_length=200, strip_whitespace=True)]


# A part of a structure that was divided: its mesh, and then the sides of the cuts that it lies on
Piece = Annotated[list[Id], Field(min_length=1, max_length=64)]


class TissueRecord(Model):
    """What a surface that a plan makes can have of the reconstructed tumors."""

    scale: Annotated[Finite, Field(gt=0)] | None
    tumors: Annotated[list[Id], Field(max_length=64)]
    other: bool
    pieces: Annotated[list[Piece], Field(max_length=64)] = Field(default_factory=list)


class MeshMeta(Model):
    name: Name
    structure: Slug
    group: Group | None = None
    color: Color
    opacity: Unit = 1.0
    origin: Literal["simulation", "imported"]
    plan_id: Id | None = None
    parent_mesh_id: Id | None = None
    made_from_version_id: Id | None = None  # what a piece was cut or copied from
    label: Label = ""
    tissue: TissueRecord | None = None


class MeshPatch(Model):
    name: Name | None = None
    structure: Slug | None = None
    group: Group | None = None
    color: Color | None = None
    opacity: Unit | None = None
    owner_only: bool | None = None
    review_status: Literal["approved", "unreviewed"] | None = None
    reviewed_version_id: Id | None = None  # what the reviewer looked at


class MeshVersionMeta(Model):
    kind: Literal["edited", "simulated"]
    label: Label = ""
    plan_id: Id | None = None
    parent_version_id: Id
    base_version_id: Id | None = None  # the current version, as far as the client knows
    made_from_version_id: Id | None = None  # what a piece was cut from, if that is done again
    tissue: TissueRecord | None = None


class RestoreMeshIn(Model):
    version_id: Id
    base_version_id: Id | None = None


class VoxelizeIn(Model):
    series_id: Id
    version_id: Id | None = None
    name: Name


# ------------------------------------------------------------------------------ tractograms


class Lengths(Model):
    min: float
    mean: float
    max: float


class TractogramOut(Model):
    id: str
    case_id: str
    name: str
    source_format: Literal["trk", "tck"]
    color: str
    streamline_count: int
    point_count: int
    length_mm: Lengths
    series_id: str | None  # the series that was named for it, which can have been deleted since
    unaligned: bool  # the place of that series is not known
    outdated: bool  # that series was placed anew since it was imported
    created_at: datetime


class TractogramPatch(Model):
    name: Name | None = None
    color: Color | None = None
