"""Cases, uploads, jobs and collaboration."""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import AfterValidator, Field, StringConstraints, model_validator

from neuroptra.schemas.accounts import Email
from neuroptra.schemas.common import (
    CleanText,
    Id,
    Line,
    LongText,
    Model,
    Name,
    Permission,
    PersonRef,
    PersonWithEmail,
    Region,
    Sequence,
    ShortLine,
    StageId,
    Vec3,
)

CaseIdentifier = Annotated[Line, StringConstraints(min_length=1, max_length=100, strip_whitespace=True)]
Tag = Annotated[Line, StringConstraints(min_length=1, max_length=50, strip_whitespace=True)]
Tags = Annotated[list[Tag], Field(max_length=50)]


class CaseCounts(Model):
    series: int = 0
    segmentations: int = 0
    meshes: int = 0
    plans: int = 0
    comments: int = 0


class CaseOut(Model):
    id: str
    case_identifier: str
    name: str
    contains_phi: bool
    pathology: str | None
    region: Region | None
    procedure: str | None
    notes: str | None
    tags: list[str]
    status: Literal["active", "archived"]
    processing_status: Literal["empty", "processing", "ready", "error"]
    modalities: list[str]
    reference_series_id: str | None
    is_sample: bool
    owner: PersonRef
    permission: Permission
    has_thumbnail: bool
    counts: CaseCounts
    storage_bytes: int
    created_at: datetime
    updated_at: datetime
    last_opened_at: datetime | None


class CaseIn(Model):
    case_identifier: CaseIdentifier
    name: Name
    contains_phi: bool = False
    pathology: ShortLine | None = None
    region: Region | None = None
    procedure: ShortLine | None = None
    notes: LongText | None = None
    tags: Tags = Field(default_factory=list)


class CasePatch(Model):
    case_identifier: CaseIdentifier | None = None
    name: Name | None = None
    contains_phi: bool | None = None
    pathology: ShortLine | None = None
    region: Region | None = None
    procedure: ShortLine | None = None
    notes: LongText | None = None
    tags: Tags | None = None
    status: Literal["active", "archived"] | None = None
    reference_series_id: Id | None = None


class CaseDuplicateIn(Model):
    name: Name | None = None
    case_identifier: CaseIdentifier | None = None
    include_plans: bool = False


class Facet(Model):
    value: str
    count: int


class CaseFacets(Model):
    regions: list[Facet]
    pathologies: list[Facet]
    procedures: list[Facet]
    modalities: list[Facet]


class SampleIn(Model):
    sample: Literal["cranial", "spine"]


# ------------------------------------------------------------------------------------- jobs


class JobOut(Model):
    id: str
    case_id: str
    kind: Literal["ingest", "segment", "mesh", "register", "sample", "export"]
    status: Literal["queued", "running", "done", "failed", "cancelled"]
    progress: float
    stage: str
    result: dict[str, Any] | None
    error: str | None
    created_at: datetime
    updated_at: datetime


class SampleOut(Model):
    case: CaseOut
    job: JobOut


# ---------------------------------------------------------------------------------- uploads


class UploadOptions(Model):
    deidentify: bool = True
    kind: Literal["auto", "mask", "activation"] = "auto"
    sequence: Sequence | None = None
    reference_series_id: Id | None = None
    mesh_space: Literal["auto", "RAS", "LPS"] = "auto"
    mesh_unit: Literal["mm", "cm", "m"] = "mm"


class UploadFileIn(Model):
    # Cleaned by storage/names.py instead of being refused: people cannot rename scanner exports
    name: Annotated[str, StringConstraints(min_length=1, max_length=4096)]
    size: Annotated[int, Field(ge=0, le=2**53)]


class UploadIn(Model):
    files: Annotated[list[UploadFileIn], Field(min_length=1)]
    options: UploadOptions = UploadOptions()


class UploadFileOut(Model):
    id: str
    name: str
    size: int
    chunks: int
    received: list[int]


class UploadOut(Model):
    id: str
    case_id: str
    status: Literal["receiving", "processing", "done", "failed", "aborted"]
    chunk_size: int
    files: list[UploadFileOut]
    options: dict[str, Any]  # UploadOptions without the ones that were not given
    expires_at: datetime


class OpenUploadOut(Model):
    """An upload somebody can continue or give up. The files are listed by the upload itself."""

    id: str
    status: Literal["receiving", "failed"]
    created_by: PersonRef | None
    created_at: datetime
    expires_at: datetime
    file_count: int
    total_bytes: int
    received_bytes: int


# ---------------------------------------------------------------------------- collaboration


class ShareIn(Model):
    email: Email
    permission: Literal["view", "edit"]
    expires_at: datetime | None = None


class SharePatch(Model):
    permission: Literal["view", "edit"] | None = None
    expires_at: datetime | None = None


class ShareOut(Model):
    id: str
    user: PersonWithEmail
    permission: Literal["view", "edit"]
    expires_at: datetime | None
    # The institution of the owner does not allow access from outside, so this person has none
    blocked: bool
    created_at: datetime


class ShareGiven(ShareOut):
    # Whether the person got an email about it
    notified: bool


class CommentAnchor(Model):
    plan_id: Id | None = None
    stage_id: StageId | None = None
    point: Vec3 | None = None


# The blanks have to go before the length is checked, or a comment could consist of them
CommentBody = Annotated[
    CleanText, AfterValidator(str.strip), StringConstraints(min_length=1, max_length=10_000)
]


class CommentIn(Model):
    body: CommentBody
    anchor: CommentAnchor | None = None


class CommentPatch(Model):
    body: CommentBody | None = None
    resolved: bool | None = None


class CommentOut(Model):
    id: str
    user: PersonRef
    body: str
    anchor: dict[str, Any] | None
    resolved: bool
    created_at: datetime


# ---------------------------------------------------------------------------------- exports


class ExportItem(Model):
    mesh_version_id: Id
    name: Name | None = None
    color: Annotated[str, StringConstraints(pattern=r"^#[0-9a-fA-F]{6}$")] | None = None
    opacity: Annotated[float, Field(ge=0, le=1)] = 1
    transform: (
        Annotated[list[Annotated[float, Field(allow_inf_nan=False)]], Field(min_length=16, max_length=16)]
        | None
    ) = None


class ModelExportIn(Model):
    items: Annotated[list[ExportItem], Field(min_length=1, max_length=500)]
    format: Literal["stl", "obj", "ply", "glb"]
    space: Literal["RAS", "LPS"] = "RAS"
    combined: bool = False


class SegmentationExportIn(Model):
    segmentation_ids: Annotated[list[Id], Field(min_length=1, max_length=200)]
    format: Literal["nifti", "nrrd", "dicom-seg"]
    combined: bool = False

    @model_validator(mode="after")
    def _without_repetition(self) -> SegmentationExportIn:
        self.segmentation_ids = list(dict.fromkeys(self.segmentation_ids))
        return self


class ExportLogIn(Model):
    kind: Literal["screenshot", "video"]
    detail: dict[str, Any] | None = None
