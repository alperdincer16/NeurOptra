"""Documents for people: a plan as a PDF or as slides (docs/API.md section 11)."""

from __future__ import annotations

from typing import Literal

from neuroptra.deps import ItemContext
from neuroptra.models import Plan
from neuroptra.reports import content, pdf, pictures, slides
from neuroptra.schemas.plans import ReportRequest
from neuroptra.services.exports import Download
from neuroptra.services.values import file_name


def create(ctx: ItemContext[Plan], wanted: ReportRequest, kind: Literal["pdf", "pptx"]) -> Download:
    chapters = content.chapters(wanted.sections)
    report = content.gather(ctx, chapters, pictures.read(wanted.images), wanted.notes or "")
    ctx.db.commit()  # drawing takes a while and must not keep others from writing
    renderer = pdf if kind == "pdf" else slides
    name = file_name(ctx.case.case_identifier, ctx.item.name, extension=kind)
    return Download(name, renderer.render(report))
