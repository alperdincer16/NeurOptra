"""Plans, reports and system information."""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import Field, StringConstraints

from neuroptra.schemas.common import (
    MAX_INT,
    CleanText,
    Id,
    LongText,
    Model,
    Name,
    PersonRef,
    ShortLine,
    StageId,
)


class PlanOut(Model):
    id: str
    case_id: str
    name: str
    description: str | None
    approach: str | None
    parent_plan_id: str | None
    parent_stage_id: str | None
    revision: int
    stage_count: int
    is_preferred: bool
    # That of the case now, which the positions in the plan belong to. None if the case has no images, or if
    # they came in place of those that the plan was made with
    reference_series_id: str | None
    created_by: PersonRef
    created_at: datetime
    updated_at: datetime
    data: dict[str, Any] | None = None


class PlanWithTissue(PlanOut):
    # What the surfaces that the plan names say of the tumors, by the ids of their versions, see
    # ``TissueRecord``. None for one without a record, and for one that the case no longer has
    tissue: dict[str, dict[str, Any] | None]


class PlanIn(Model):
    name: Name
    description: LongText | None = None
    approach: ShortLine | None = None
    data: dict[str, Any]
    reference_series_id: Id | None = None  # the one that its positions are relative to


class PlanUpdate(Model):
    revision: Annotated[int, Field(ge=1, le=MAX_INT)]
    name: Name | None = None
    description: LongText | None = None
    approach: ShortLine | None = None
    is_preferred: bool | None = None
    data: dict[str, Any] | None = None
    reference_series_id: Id | None = None  # as for a new plan, for the positions in ``data``


class PlanBranchIn(Model):
    name: Name
    from_stage_id: StageId | None = None


class PlanDuplicateIn(Model):
    name: Name


class PlanRestoreIn(Model):
    revision: Annotated[int, Field(ge=1, le=MAX_INT)]


class PlanVersionOut(Model):
    revision: int
    created_at: datetime
    created_by: PersonRef | None
    stage_count: int


class ReportImage(Model):
    stage_id: StageId | None = None
    caption: Annotated[CleanText, StringConstraints(max_length=500)] = ""
    png: str  # base64, with or without a data URL prefix


class ReportRequest(Model):
    revision: Annotated[int, Field(ge=1, le=MAX_INT)] | None = None  # the one that the pictures show
    images: list[ReportImage] = Field(default_factory=list, max_length=40)
    sections: list[Annotated[str, StringConstraints(max_length=50)]] = Field(
        default_factory=list, max_length=30
    )
    notes: LongText | None = None


# ----------------------------------------------------------------------------------- system


class Health(Model):
    status: Literal["ok"]
    version: str


class Readiness(Model):
    database: str
    storage: str
    queue: str


class Feature(Model):
    available: bool
    reason: str


class ModelInfo(Model):
    id: str
    name: str
    version: str
    structures: list[str]
    required_sequences: list[str]
    available: bool
    reason: str
    license: str
    intended_use: str
    source: str | None = None


class SystemCapabilities(Model):
    version: str
    environment: Literal["development", "test", "production"]
    job_backend: str
    features: dict[str, Feature]
    models: list[ModelInfo]


class StructureOut(Model):
    key: str
    label: str
    group: str
    region: Literal["cranial", "spinal", "any"]
    color: str
    opacity: float
    critical: bool
