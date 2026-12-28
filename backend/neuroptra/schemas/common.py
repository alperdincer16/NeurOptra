"""Building blocks shared by all schemas."""

from __future__ import annotations

import json
import re
from datetime import datetime
from typing import Annotated, Any, Generic, Literal, TypeVar

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints

from neuroptra.errors import invalid, too_large

T = TypeVar("T")

# Everything but line breaks and tabs. PostgreSQL cannot store NUL at all.
_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u2028\u2029]")
_WEB_ADDRESS = re.compile(r"://|\bwww\.", re.IGNORECASE)

MAX_INT = 2**31 - 1


def _no_control_characters(value: str) -> str:
    if _CONTROL.search(value):
        raise ValueError("Remove the invisible control characters from this text.")
    return value


def _single_line(value: str) -> str:
    return " ".join(value.split())


def _no_web_address(value: str) -> str:
    # Names appear in emails to other people; an address in one would turn them into spam
    if _WEB_ADDRESS.search(value):
        raise ValueError("A name must not contain a web address.")
    return value


CleanText = Annotated[str, AfterValidator(_no_control_characters)]
Line = Annotated[CleanText, AfterValidator(_single_line)]
Name = Annotated[Line, StringConstraints(min_length=1, max_length=200, strip_whitespace=True)]
ShortLine = Annotated[Line, StringConstraints(max_length=200, strip_whitespace=True)]
PersonName = Annotated[Name, AfterValidator(_no_web_address)]
LongText = Annotated[CleanText, StringConstraints(max_length=20_000)]
Color = Annotated[str, StringConstraints(pattern=r"^#[0-9a-fA-F]{6}$", to_lower=True)]
Slug = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_\-]{1,64}$")]
Id = Annotated[CleanText, StringConstraints(max_length=64)]
StageId = Annotated[CleanText, StringConstraints(max_length=100)]  # given by the workstation
Unit = Annotated[float, Field(ge=0, le=1)]
Counter = Annotated[int, Field(ge=0, le=MAX_INT)]
Finite = Annotated[float, Field(allow_inf_nan=False)]
Vec3 = tuple[Finite, Finite, Finite]
Matrix4Rows = list[list[float]]

Role = Literal["admin", "surgeon", "resident", "researcher", "viewer"]
Region = Literal[
    "cranial",
    "skull_base",
    "posterior_fossa",
    "functional",
    "vascular",
    "spine_cervical",
    "spine_thoracic",
    "spine_lumbar",
    "other",
]
Permission = Literal["owner", "edit", "view"]
Sequence = Literal[
    "T1", "T1C", "T2", "FLAIR", "DWI", "ADC", "SWI", "CT", "CTA", "MRA", "MRV", "DTI", "FMRI", "PD", "OTHER"
]
Method = Literal["automated", "estimated", "manual", "edited", "imported"]
ReviewStatus = Literal["unreviewed", "approved", "rejected"]
Severity = Literal["info", "warning", "error"]
Smoothing = Literal["none", "light", "standard"]


class Model(BaseModel):
    # Error messages of pydantic quote the value, which has no place in a log
    model_config = ConfigDict(from_attributes=True, hide_input_in_errors=True)


class Page(BaseModel, Generic[T]):
    items: list[T]
    total: int


class Message(Model):
    message: str


class PersonRef(Model):
    id: str
    full_name: str


class PersonWithEmail(PersonRef):
    email: str


class Warning_(Model):
    code: str
    severity: Severity
    message: str


class ApiErrorBody(Model):
    """Every error response."""

    detail: str
    code: str
    errors: list[dict[str, Any]] | None = None


def checked_json(value: Any, *, limit: int, what: str) -> Any:
    """Refuses free-form JSON that is too large or that the database could not store."""
    try:
        raw = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
    except ValueError as exc:  # also UnicodeEncodeError for lone surrogates
        raise invalid(f"The {what} contains values that are not valid JSON.") from exc
    if b"\\u0000" in raw:
        raise invalid(f"The {what} contains control characters.")
    if len(raw) > limit:
        raise too_large(f"The {what} must not be larger than {limit // 1024} KB.")
    return value


Timestamp = datetime
