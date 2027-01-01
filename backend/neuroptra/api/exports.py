"""Files to take along (docs/API.md section 12). Every one of them is written to the audit trail."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Response

from neuroptra.api.responses import download
from neuroptra.deps import CaseView, PlanView
from neuroptra.schemas.cases import ExportLogIn, ModelExportIn, SegmentationExportIn
from neuroptra.services import exports

router = APIRouter(tags=["Exports"])

# What the browser says about a picture it made. Free text could contain a patient's name.
_WORDS = {
    "format": ("png", "jpeg", "webp", "webm", "mp4"),
    "view": ("3d", "axial", "coronal", "sagittal"),
    # What it shows: the 3D view or all panes for a picture, one turn or the whole plan for a video
    "content": ("3d", "panes", "turn", "plan"),
}
_NUMBERS = ("width", "height", "seconds", "frames", "count", "steps", "step", "compared_step")
_IDS = ("plan_id", "stage_id", "compared_plan_id", "compared_stage_id")


@router.post("/cases/{case_id}/exports/models", response_class=Response)
def export_models(body: ModelExportIn, ctx: CaseView) -> Response:
    return download(exports.models(ctx, body))


@router.post("/cases/{case_id}/exports/segmentations", response_class=Response)
def export_segmentations(body: SegmentationExportIn, ctx: CaseView) -> Response:
    return download(exports.segmentations(ctx, body))


@router.get("/plans/{plan_id}/measurements.csv", response_class=Response)
def export_measurements(ctx: PlanView) -> Response:
    file = exports.measurements_csv(ctx.db, ctx.case, ctx.item)
    response = download(file)
    ctx.audit_reading("export.measurements", "plan", ctx.item.id, {"revision": ctx.item.revision})
    return response


def _known(detail: dict[str, Any] | None) -> dict[str, Any]:
    kept: dict[str, Any] = {}
    for name, value in (detail or {}).items():
        if name in _NUMBERS and isinstance(value, (int, float)) and 0 <= value < 1e6:
            kept[name] = round(value, 1)
        elif value in _WORDS.get(name, ()):
            kept[name] = value
        elif name in _IDS and isinstance(value, str) and value.isalnum():
            kept[name] = value[:64]
    return kept


@router.post("/cases/{case_id}/exports/log", status_code=204)
def log_export(body: ExportLogIn, ctx: CaseView) -> None:
    """Records a picture or video that was made in the browser."""
    ctx.audit(f"export.{body.kind}", "case", ctx.case.id, _known(body.detail))
