"""The report as a PDF: A4, typeset in IBM Plex Sans like the application.

Colors carry one meaning throughout: what is simulated is always set in the same brown, and
always says so in words as well.
"""

from __future__ import annotations

import io
import unicodedata
from collections.abc import Collection, Iterable, Sequence
from contextvars import ContextVar
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape

from reportlab.lib.colors import HexColor, white
from reportlab.lib.enums import TA_RIGHT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.utils import ImageReader
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen.canvas import Canvas
from reportlab.platypus import (
    BaseDocTemplate,
    CondPageBreak,
    Flowable,
    Frame,
    KeepTogether,
    PageTemplate,
    Paragraph,
    Spacer,
    Table,
    TableStyle,
)

from neuroptra import __version__
from neuroptra.reports.content import NOT_KNOWN, Report, Resection, StepReport, Structure, Trajectory
from neuroptra.reports.limitations import OF_TRAJECTORIES
from neuroptra.reports.pictures import Picture
from neuroptra.services.plan_content import Operation, Value, Vec3
from neuroptra.services.wording import NOTICE, amount, day, plural, position

INK, DIM, LINE = HexColor("#101b2d"), HexColor("#46566e"), HexColor("#d3dbe6")
ACCENT, OK, WARN, DANGER = HexColor("#0a6f89"), HexColor("#1b7349"), HexColor("#855600"), HexColor("#b83a32")
SIMULATED = HexColor("#a0451a")
PAPER, TINT, WARN_TINT = HexColor("#f4f6f9"), HexColor("#e9f3f6"), HexColor("#fbf4e4")
SIMULATED_TINT = HexColor("#fbf0ea")

WIDTH, HEIGHT = A4
SIDE, TOP, BOTTOM = 48.0, 62.0, 60.0
FIRST_TOP = 84.0
INNER = WIDTH - 2 * SIDE

REGULAR, BOLD, ITALIC = "Plex", "Plex-SemiBold", "Plex-Italic"

# The font has Latin, Greek and Cyrillic letters. Anything else must not vanish without a trace.
UNKNOWN = "\N{REPLACEMENT CHARACTER}"
_unknown: ContextVar[set[str]] = ContextVar("unknown")


@lru_cache(maxsize=1)
def _fonts() -> None:
    folder = Path(__file__).parent / "fonts"
    files = {REGULAR: "Regular", BOLD: "SemiBold", ITALIC: "Italic"}
    for name, file in files.items():
        pdfmetrics.registerFont(TTFont(name, folder / f"IBMPlexSans-{file}.ttf"))
    pdfmetrics.registerFontFamily(REGULAR, normal=REGULAR, bold=BOLD, italic=ITALIC, boldItalic=BOLD)


def _style(name: str, size: float, leading: float, **values: Any) -> ParagraphStyle:
    values = {"fontName": REGULAR, "textColor": INK} | values
    return ParagraphStyle(name, fontSize=size, leading=leading, **values)


BODY = _style("body", 9.5, 14, spaceAfter=6)
NOTHING = _style("nothing", 9.5, 14, textColor=DIM)
SMALL = _style("small", 8, 11, textColor=DIM)
CAPTION = _style("caption", 8, 11, textColor=DIM, spaceBefore=4, spaceAfter=2)
CELL = _style("cell", 8.4, 11.4)
CELL_DIM = _style("cell-dim", 7.8, 10.6, textColor=DIM)
CELL_RIGHT = _style("cell-right", 8.4, 11.4, alignment=TA_RIGHT)
HEAD = _style("head", 7.4, 10, fontName=BOLD, textColor=DIM)
HEAD_RIGHT = _style("head-right", 7.4, 10, fontName=BOLD, textColor=DIM, alignment=TA_RIGHT)
LABEL = _style("label", 7.8, 11.4, textColor=DIM)
VALUE = _style("value", 8.4, 11.4, fontName=BOLD, alignment=TA_RIGHT)
TITLE = _style("title", 23, 28, fontName=BOLD, spaceAfter=3)
SUBTITLE = _style("subtitle", 11.5, 16, textColor=DIM, spaceAfter=12)
H2 = _style("h2", 15, 20, fontName=BOLD, spaceBefore=22, spaceAfter=7, keepWithNext=1)
H3 = _style("h3", 10.5, 15, fontName=BOLD, spaceBefore=12, spaceAfter=4, keepWithNext=1)
BANNER = _style("banner", 8.6, 12.2)
POINT = _style("point", 8.6, 12.2, leftIndent=10, bulletIndent=0, spaceAfter=2)
FACT_LABEL = _style("fact-label", 7.4, 10, textColor=DIM)
FACT_VALUE = _style("fact-value", 9.6, 13, fontName=BOLD)
FIGURE = _style("figure", 19, 23, fontName=BOLD, textColor=SIMULATED)


def known(value: str) -> str:
    """The text with a visible mark in place of every character that the font does not have."""
    glyphs = pdfmetrics.getFont(REGULAR).face.charToGlyph
    result = []
    for char in unicodedata.normalize("NFC", value):
        if ord(char) in glyphs or char.isspace():
            result.append(char)
        elif unicodedata.category(char) not in ("Cf", "Mn"):  # invisible, or part of the one before
            result.append(UNKNOWN)
            _unknown.get().add(char)
    return "".join(result)


def text(value: str) -> str:
    """Plain text as markup, with its line breaks."""
    return "<br/>".join(escape(line) for line in known(value).splitlines())


def tinted(value: str, color: HexColor) -> str:
    return f'<font color="{color.hexval().replace("0x", "#")}">{value}</font>'


def dim(value: str) -> str:
    return f'<font size="7.8">{tinted(value, DIM)}</font>'


def moment(value: datetime) -> str:
    return f"{day(value)}, {value:%H:%M} UTC"


# ------------------------------------------------------------------------------- flowables


class _Section(Paragraph):
    """A heading that also appears in the outline of the document."""

    def __init__(self, title: str, style: ParagraphStyle = H2, level: int = 0) -> None:
        super().__init__(text(title), style)
        self.outline = (title, level)


class _Panel(Table):
    """A box that may stand for a heading. Continued on the next page, it keeps its place in the outline."""

    def split(self, width: float, height: float) -> list[Any]:
        parts = super().split(width, height)
        if parts and (outline := getattr(self, "outline", None)) is not None:
            parts[0].outline = outline
        return parts


class _Badges(Flowable):
    """Small labels in a row."""

    def __init__(self, labels: Sequence[tuple[str, HexColor, HexColor]]) -> None:
        super().__init__()
        self.labels = labels
        self.spaceAfter = 7

    def wrap(self, width: float, height: float) -> tuple[float, float]:
        return width, 15

    def draw(self) -> None:
        x = 0.0
        for label, color, background in self.labels:
            width = pdfmetrics.stringWidth(label, BOLD, 7.8) + 14
            self.canv.setFillColor(background)
            self.canv.roundRect(x, 0, width, 15, 3, stroke=0, fill=1)
            self.canv.setFillColor(color)
            self.canv.setFont(BOLD, 7.8)
            self.canv.drawString(x + 7, 4.7, label)
            x += width + 6


class _StepTitle(Flowable):
    """The number of a step in a disk, its name and kind."""

    def __init__(self, entry: StepReport) -> None:
        super().__init__()
        step = entry.step
        self.number = str(step.number)
        kind = "" if step.kind.lower() == step.name.lower() else step.kind
        style = _style("step", 12.5, 16, fontName=BOLD)
        self.name = Paragraph(text(step.name), style)
        self.kind = Paragraph(text(kind), SMALL) if kind else None
        self.outline = (f"{step.number}  {step.name}", 1)
        self.keepWithNext = 1
        self.spaceBefore = 16
        self.spaceAfter = 6

    def wrap(self, width: float, height: float) -> tuple[float, float]:
        self._name = self.name.wrap(width - 30, height)[1]
        self._kind = self.kind.wrap(width - 30, height)[1] if self.kind else 0.0
        return width, max(22.0, self._name + self._kind)

    def draw(self) -> None:
        height = self.wrap(INNER, HEIGHT)[1]
        single = self._kind == 0 and self._name < 20
        self.canv.setFillColor(ACCENT)
        self.canv.circle(10, height - 11, 10, stroke=0, fill=1)
        self.canv.setFillColor(white)
        self.canv.setFont(BOLD, 10 if len(self.number) < 3 else 7.5)
        self.canv.drawCentredString(10, height - 14.5, self.number)
        top = height - self._name - (3 if single else 0)
        self.name.drawOn(self.canv, 30, top)
        if self.kind:
            self.kind.drawOn(self.canv, 30, top - self._kind)


class _PictureBox(Flowable):
    """A picture as wide as its place, or narrower when it would be higher than ``limit``."""

    def __init__(self, picture: Picture, limit: float, *, draft: bool) -> None:
        super().__init__()
        self.picture, self.limit, self.draft = picture, limit, draft

    def wrap(self, width: float, height: float) -> tuple[float, float]:
        scale = min(width / self.picture.width, self.limit / self.picture.height)
        self.width, self.height = width, self.picture.height * scale
        self._shown = self.picture.width * scale
        return self.width, self.height

    def draw(self) -> None:
        if self.draft:
            return
        canvas = self.canv
        canvas.saveState()
        frame = canvas.beginPath()
        frame.roundRect(0, 0, self._shown, self.height, 4)
        canvas.clipPath(frame, stroke=0, fill=0)
        canvas.drawImage(ImageReader(io.BytesIO(self.picture.data)), 0, 0, self._shown, self.height)
        canvas.restoreState()
        canvas.setStrokeColor(LINE)
        canvas.setLineWidth(0.6)
        canvas.roundRect(0, 0, self._shown, self.height, 4, stroke=1, fill=0)


class _Pairs(Flowable):
    """Labels on the left, their values in line on the right."""

    def __init__(self, items: Sequence[tuple[str, str, HexColor]]) -> None:
        super().__init__()
        self.items = items
        self._cells = [
            (Paragraph(text(label), LABEL), Paragraph(tinted(text(value), color), VALUE))
            for label, value, color in items
        ]

    def wrap(self, width: float, height: float) -> tuple[float, float]:
        self.width = width
        self._heights = []
        for (_, content, _), (label, value) in zip(self.items, self._cells, strict=True):
            # The value gets what it needs, but leaves a third to the label
            needed = min(pdfmetrics.stringWidth(content, BOLD, VALUE.fontSize) + 1, width * 0.66)
            left = label.wrap(width - needed - 6, height)[1]
            self._heights.append((max(left, value.wrap(needed, height)[1]), needed))
        self.height = sum(size for size, _ in self._heights)
        return width, self.height

    def split(self, width: float, height: float) -> list[Flowable]:
        self.wrap(width, height)
        used, count = 0.0, 0
        for size, _ in self._heights:
            if used + size > height:
                break
            used, count = used + size, count + 1
        if count in (0, len(self.items)):
            return []
        return [_Pairs(self.items[:count]), _Pairs(self.items[count:])]

    def draw(self) -> None:
        y = self.height
        for (label, value), (size, needed) in zip(self._cells, self._heights, strict=True):
            label.drawOn(self.canv, 0, y - label.height)
            value.drawOn(self.canv, self.width - needed, y - value.height)
            y -= size


class _Dot(Flowable):
    """The color of a structure in the application."""

    def __init__(self, color: str) -> None:
        super().__init__()
        self.color = HexColor(color[:7])

    def wrap(self, width: float, height: float) -> tuple[float, float]:
        return width, 11.4

    def draw(self) -> None:
        self.canv.setFillColor(self.color)
        self.canv.setStrokeColor(LINE)
        self.canv.setLineWidth(0.5)
        self.canv.circle(3.6, 5.4, 3.6, stroke=1, fill=1)


class _Rows(Table):
    """A small table stays in one piece. A larger one breaks between two rows, and within a row
    only when that is higher than a page."""

    SMALL = 200.0

    def split(self, width: float, height: float) -> list[Flowable]:
        if self.wrap(width, height)[1] <= self.SMALL:
            return []
        heading = sum(self._rowHeights[: self.repeatRows])
        self.splitInRow = int(heading + max(self._rowHeights) > HEIGHT - TOP - BOTTOM)
        parts: list[Flowable] = super().split(width, height)
        return parts

    def beginning(self, width: float) -> float:
        """How much of it has to fit below a heading."""
        whole = self.wrap(width, HEIGHT)[1]
        return float(whole if whole <= self.SMALL else sum(self._rowHeights[: self.repeatRows + 2]))


def _table(
    rows: list[list[Any]],
    widths: Sequence[float],
    *extra: Any,
    head: HexColor = DIM,
    below: Collection[int] = (),
) -> Table:
    """Rows separated by hairlines, with a heading that is repeated on every page.

    The rows in ``below`` belong to the one above them, and are as wide as the table.
    """
    lines = (row for row in range(1, len(rows)) if row + 1 not in below)
    style = [
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("VALIGN", (0, 0), (-1, 0), "BOTTOM"),
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("RIGHTPADDING", (0, 0), (-1, -1), 9),
        ("RIGHTPADDING", (-1, 0), (-1, -1), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 5),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
        ("LINEBELOW", (0, 0), (-1, 0), 0.9, head),
        *(("LINEBELOW", (0, row), (-1, row), 0.4, LINE) for row in lines),
        *(("SPAN", (0, row), (-1, row)) for row in below),
        *(("NOSPLIT", (0, row - 1), (-1, row)) for row in below if row - 1 not in below),
        *(("TOPPADDING", (0, row), (-1, row), 0) for row in below),
        *extra,
    ]
    return _Rows(rows, widths, repeatRows=1, style=TableStyle(style), hAlign="LEFT")


def _heads(*labels: str, right: Iterable[int] = (), color: HexColor = DIM) -> list[Any]:
    right = set(right)
    return [
        Paragraph(tinted(escape(label), color), HEAD_RIGHT if index in right else HEAD)
        for index, label in enumerate(labels)
    ]


def _panel(content: list[Any], color: HexColor, background: HexColor) -> Table:
    """A tinted box with a colored edge."""
    style = [
        ("BACKGROUND", (0, 0), (-1, -1), background),
        ("LINEBEFORE", (0, 0), (0, -1), 2.5, color),
        ("LEFTPADDING", (0, 0), (-1, -1), 12),
        ("RIGHTPADDING", (0, 0), (-1, -1), 12),
        ("TOPPADDING", (0, 0), (-1, 0), 8),
        ("TOPPADDING", (0, 1), (-1, -1), 1),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 1),
        ("BOTTOMPADDING", (0, -1), (-1, -1), 8),
    ]
    return _Panel([[item] for item in content], [INNER], style=TableStyle(style), splitInRow=1)


# --------------------------------------------------------------------------------- document


class _Document(BaseDocTemplate):
    def __init__(self, output: io.BytesIO, report: Report, pages: int | None) -> None:
        super().__init__(
            output,
            pagesize=A4,
            title=f"{report.title} – {report.case_identifier}",
            author=report.created_by,
            subject="Surgical plan. Research and education only.",
            creator=f"NeurOptra {__version__}",
            lang="en-US",
            pageCompression=1,
        )
        self._report, self._pages, self._marks = report, pages, 0
        padding = {"leftPadding": 0, "rightPadding": 0, "topPadding": 0, "bottomPadding": 0}
        first = Frame(SIDE, BOTTOM, INNER, HEIGHT - FIRST_TOP - BOTTOM, **padding)
        later = Frame(SIDE, BOTTOM, INNER, HEIGHT - TOP - BOTTOM, **padding)
        self.addPageTemplates(
            [
                PageTemplate("first", [first], onPage=self._first, autoNextPageTemplate="later"),
                PageTemplate("later", [later], onPage=self._later),
            ]
        )

    def handle_keepWithNext(self, flowables: list[Any]) -> None:
        """A heading needs the beginning of what follows below it, but not all of it."""
        count = next((i for i, item in enumerate(flowables) if not item.getKeepWithNext()), len(flowables))
        if not count:
            return
        needed = 0.0
        for heading in flowables[:count]:
            heading.keepWithNext = 0
            needed += heading.wrap(INNER, HEIGHT)[1] + heading.getSpaceBefore() + heading.getSpaceAfter()
        for item in flowables[count:]:
            if isinstance(item, _Rows):
                needed += item.beginning(INNER)
            elif isinstance(item, Paragraph):
                needed += min(item.wrap(INNER, HEIGHT)[1], 3 * item.style.leading)
            else:
                needed += item.wrapOn(self.canv, INNER, HEIGHT)[1]  # a group measures its parts on the canvas
            if not isinstance(item, Spacer):
                break
        flowables.insert(0, CondPageBreak(min(needed, HEIGHT / 2)))

    def afterFlowable(self, flowable: Flowable) -> None:
        if (outline := getattr(flowable, "outline", None)) is not None:
            title, level = outline
            self._marks += 1
            key = f"section-{self._marks}"
            self.canv.bookmarkPage(key)
            self.canv.addOutlineEntry(title, key, level, closed=level == 0)

    def _first(self, canvas: Canvas, _: Any) -> None:
        canvas.saveState()
        _logo(canvas, SIDE, HEIGHT - 58, 24)
        canvas.setFillColor(INK)
        canvas.setFont(BOLD, 13)
        canvas.drawString(SIDE + 31, HEIGHT - 50.5, "NeurOptra")
        canvas.setFont(REGULAR, 8.5)
        canvas.setFillColor(DIM)
        right = WIDTH - SIDE
        canvas.drawRightString(right, HEIGHT - 45, "Surgical plan")
        canvas.drawRightString(right, HEIGHT - 56, day(self._report.created_at))
        canvas.setStrokeColor(LINE)
        canvas.setLineWidth(0.6)
        canvas.line(SIDE, HEIGHT - 68, right, HEIGHT - 68)
        self._foot(canvas)
        canvas.restoreState()

    def _later(self, canvas: Canvas, _: Any) -> None:
        canvas.saveState()
        right, y = WIDTH - SIDE, HEIGHT - 38
        label = "Contains patient data" if self._report.contains_phi else "NeurOptra"
        canvas.setFont(BOLD, 7.8)
        canvas.setFillColor(DANGER if self._report.contains_phi else DIM)
        canvas.drawRightString(right, y, label)
        room = INNER - pdfmetrics.stringWidth(label, BOLD, 7.8) - 20
        canvas.setFont(REGULAR, 7.8)
        canvas.setFillColor(DIM)
        line = known(f"{self._report.case_identifier}  ·  {self._report.title}")
        canvas.drawString(SIDE, y, _fitted(line, room))
        canvas.setStrokeColor(LINE)
        canvas.setLineWidth(0.6)
        canvas.line(SIDE, HEIGHT - 45, right, HEIGHT - 45)
        self._foot(canvas)
        canvas.restoreState()

    def _foot(self, canvas: Canvas) -> None:
        canvas.setStrokeColor(LINE)
        canvas.setLineWidth(0.6)
        canvas.line(SIDE, 44, WIDTH - SIDE, 44)
        canvas.setFont(REGULAR, 7)
        canvas.setFillColor(DIM)
        canvas.drawString(SIDE, 32, NOTICE)
        page = f"{self.page} of {self._pages}" if self._pages else str(self.page)
        canvas.setFont(BOLD, 7.4)
        canvas.drawRightString(WIDTH - SIDE, 32, page)


def _logo(canvas: Canvas, x: float, y: float, size: float) -> None:
    """The mark of the application, drawn on a grid of 32 units with its origin at the top."""
    canvas.saveState()
    canvas.translate(x, y + size)
    canvas.scale(size / 32, -size / 32)
    canvas.setLineCap(1)
    canvas.setLineWidth(2.4)
    canvas.setStrokeColor(INK)
    # An open circle around (15.4, 18): it starts at (21.6, 5.6) and ends at (27.7, 12)
    canvas.arc(3.92, 4.28, 28.72, 29.08, startAng=-65, extent=-297)
    canvas.setStrokeColor(ACCENT)
    canvas.line(28.5, 3.5, 17.6, 14.4)
    canvas.setFillColor(ACCENT)
    canvas.circle(15.4, 16.6, 3.1, stroke=0, fill=1)
    canvas.restoreState()


def _fitted(value: str, room: float) -> str:
    if pdfmetrics.stringWidth(value, REGULAR, 7.8) <= room:
        return value
    while value and pdfmetrics.stringWidth(value + "…", REGULAR, 7.8) > room:
        value = value[:-1]
    return value.rstrip() + "…"


# --------------------------------------------------------------------------------- chapters


def _opening(report: Report, incomplete: bool) -> list[Any]:
    badges = []
    if report.preferred:
        badges.append(("Preferred plan", white, ACCENT))
    if report.contains_phi:
        badges.append(("Contains patient data", white, DANGER))
    if report.is_sample:
        badges.append(("Sample case, synthetic images", DIM, PAPER))
    who = f"Revision {report.revision}, saved {moment(report.saved_at)}"
    if report.author:
        who = f"Plan by {report.author}  ·  {who}"
    story: list[Any] = [_Badges(badges)] if badges else []
    story += [
        Paragraph(text(report.title), TITLE),
        Paragraph(text(f"{report.case_name}  ·  {report.case_identifier}"), SUBTITLE),
    ]
    if report.facts:
        story += [_facts(report.facts), Spacer(0, 10)]
    story += [
        _panel([Paragraph(f"<b>{escape(NOTICE)}</b>", BANNER)], WARN, WARN_TINT),
        Spacer(0, 7),
        Paragraph(text(f"{who}  ·  Report by {report.created_by}, {moment(report.created_at)}"), SMALL),
    ]
    if incomplete:
        words = (
            f"{UNKNOWN} stands for a character that this document cannot show. The application and the "
            "presentation show all of them."
        )
        story += [Spacer(0, 4), Paragraph(words, SMALL)]
    return story


def _facts(facts: Sequence[tuple[str, str]]) -> Table:
    """Labels with their values below, in columns."""
    count = min(len(facts), 4) if len(facts) != 5 else 3
    rows: list[list[Any]] = []
    for start in range(0, len(facts), count):
        chunk = facts[start : start + count]
        cells = [[Paragraph(escape(a), FACT_LABEL), Paragraph(text(b), FACT_VALUE)] for a, b in chunk]
        rows.append(cells + [""] * (count - len(cells)))
    style = [
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("RIGHTPADDING", (0, 0), (-1, -1), 12),
        ("TOPPADDING", (0, 0), (-1, -1), 0),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 8),
    ]
    return Table(rows, [INNER / count] * count, style=TableStyle(style), splitInRow=1)


def _checks(report: Report) -> list[Any]:
    """What is not settled about the plan. Like the limitations, it is part of every report."""
    if not report.checks:
        return []
    title = "Before you rely on this plan"
    points = [Paragraph(text(item), POINT, bulletText="–") for item in report.checks]
    panel = _panel([Paragraph(f"<b>{tinted(title, WARN)}</b>", BODY), *points], WARN, WARN_TINT)
    panel.outline = (title, 0)  # type: ignore[attr-defined]  # a chapter of its own in the outline
    return [Spacer(0, 14), panel, Spacer(0, 6)]


def _summary(report: Report, draft: bool) -> list[Any]:
    story: list[Any] = [_Section("Summary"), *_paragraphs(report.description)]
    if report.resections:
        story += [_Section("Extent of resection", H3, 1), _extent(report.resections)]
    if report.steps:
        rows: list[list[Any]] = [_heads("", "Step", "What is simulated")]
        for entry in report.steps:
            step = entry.step
            name = f"<b>{text(step.name)}</b>"
            if step.doubt:
                name += f"  {tinted('Out of date', WARN)}"
            labels = ", ".join([*(operation.label for operation in step.operations), *entry.placed]) or "–"
            number = Paragraph(tinted(str(step.number), DIM), CELL)
            rows.append([number, Paragraph(name, CELL), Paragraph(text(labels), CELL)])
        story += [_Section("Steps at a glance", H3, 1), _table(rows, (22, 210, INNER - 232))]
    return [*story, Spacer(0, 8), *_pictures(report.pictures, draft, _Section("Overview", H3, 1))]


def _extent(resections: Sequence[Resection]) -> Table:
    rows = []
    for item in resections:
        words = f"<b>{text(item.name)}</b><br/>{text(item.volumes)}"
        rows.append([Paragraph(escape(item.extent), FIGURE), Paragraph(words, CELL)])
    note = "Of the segmented volume, in this simulation. Not a prediction of the surgical result."
    rows.append(["", Paragraph(tinted(note, SIMULATED), SMALL)])
    style = [
        ("BACKGROUND", (0, 0), (-1, -1), SIMULATED_TINT),
        ("LINEBEFORE", (0, 0), (0, -1), 2.5, SIMULATED),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
        ("LEFTPADDING", (0, 0), (0, -1), 12),
        ("TOPPADDING", (0, 0), (-1, -1), 5),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
        ("TOPPADDING", (0, -1), (-1, -1), 0),
        ("BOTTOMPADDING", (0, -1), (-1, -1), 8),
    ]
    return Table(rows, [84, INNER - 84], style=TableStyle(style))


def _paragraphs(value: str, style: ParagraphStyle = BODY) -> list[Any]:
    return [Paragraph(text(part.strip()), style) for part in value.split("\n\n") if part.strip()]


def _captioned(picture: Picture, limit: float, draft: bool) -> list[Any]:
    box: list[Any] = [_PictureBox(picture, limit, draft=draft)]
    return [*box, Paragraph(text(picture.words), CAPTION)] if picture.words else box


def _large(picture: Picture, draft: bool) -> list[Any]:
    return [Spacer(0, 6), *_captioned(picture, 320, draft), Spacer(0, 6)]


def _small(pictures: Sequence[Picture], draft: bool) -> list[Any]:
    """Two in a row."""
    items = [_captioned(picture, 180, draft) for picture in pictures]
    width = (INNER - 12) / 2
    style = [
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("RIGHTPADDING", (0, 0), (-1, -1), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 4),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 4),
    ]
    pairs = [[*items[start : start + 2], ""][:2] for start in range(0, len(items), 2)]
    rows: list[Any] = [Table([[a, "", b]], [width, 12, width], style=TableStyle(style)) for a, b in pairs]
    return [*rows, Spacer(0, 6)] if rows else []


def _pictures(pictures: Sequence[Picture], draft: bool, title: _Section) -> list[Any]:
    """Those that belong to no step: the first one large, the others in two columns."""
    if not pictures:
        return []
    return [KeepTogether([title, *_large(pictures[0], draft)]), *_small(pictures[1:], draft)]


def _steps(report: Report, draft: bool) -> list[Any]:
    heading: list[Any] = [_Section("Surgical steps")]
    if not report.steps:
        return [*heading, Paragraph("This plan has no steps yet.", BODY)]
    story: list[Any] = []
    for entry in report.steps:
        step = entry.step
        opening, heading = [*heading, _StepTitle(entry)], []
        if step.doubt:
            opening.append(Paragraph(f"<b>{tinted('Out of date.', WARN)}</b> {step.doubt}", BODY))
        if entry.pictures:
            story.append(KeepTogether([*opening, *_large(entry.pictures[0], draft)]))
            story += _small(entry.pictures[1:], draft)
        else:
            story += opening
        story += _paragraphs(step.notes)
        marked = tinted("Marked in the model:", DIM)
        story += [Paragraph(f"{marked} {text(note)}", BODY) for note in step.annotations]
        if step.operations:
            story += [_operations(step.operations, report), Spacer(0, 6)]
        if entry.placed:
            placed = tinted(f"{text(', '.join(entry.placed))}, simulated.", SIMULATED)
            story.append(Paragraph(f"By hand: {placed}", BODY))
        story += [_change(item) for item in entry.resections]
        if not (step.operations or step.notes or step.annotations or entry.pictures or entry.placed):
            words = "The reconstruction before any surgical step."
            story.append(Paragraph(words if step.number == 1 else "No operations in this step.", NOTHING))
    return story


def _change(item: Resection) -> Paragraph:
    share = f"<b>{tinted(escape(item.outcome), SIMULATED)}</b>"
    return Paragraph(f"{text(item.name)} after this step: {share} ({text(item.volumes)})", BODY)


def _operations(operations: Sequence[Operation], report: Report) -> Table:
    names = report.mesh_names
    rows: list[list[Any]] = [
        [*_heads("Operation", "Settings"), *_heads("Result, simulated", color=SIMULATED)],
    ]
    for operation in operations:
        lines = [f"<b>{text(operation.label)}</b>"]
        for word, ids in (
            ("Changes", operation.changed),
            ("Creates", operation.created),
            ("Takes out", operation.removed),
        ):
            if listed := list(dict.fromkeys(names[mesh_id] for mesh_id in ids if names.get(mesh_id))):
                shown = ", ".join(listed[:6]) + (f" and {len(listed) - 6} more" if len(listed) > 6 else "")
                lines.append(dim(f"{word} {text(shown)}"))
        settings = [(label, value, INK) for label, value in operation.parameters]
        cells = [_Pairs(settings), _Pairs([_result(value) for value in operation.results])]
        rows.append([Paragraph("<br/>".join(lines), CELL), *(cell if cell.items else "" for cell in cells)])
    widths = (155, 166, INNER - 321)
    return _table(rows, widths, ("RIGHTPADDING", (1, 0), (1, -1), 18))


def _result(value: Value) -> tuple[str, str, HexColor]:
    if value.simulated:
        return value.label, value.formatted, SIMULATED
    return f"{value.label} (original anatomy)", value.formatted, INK


def _trajectories(report: Report) -> list[Any]:
    story: list[Any] = [_Section("Trajectories")]
    if not report.trajectories:
        return [*story, Paragraph("No trajectories were planned.", BODY)]
    labels = ("Trajectory", "Entry", "Target", "Length", "Angle to plane", "Corridor or implant")
    rows: list[list[Any]] = [_heads(*labels)]
    below: list[int] = []
    for item in report.trajectories:
        rows.append(_trajectory(item))
        for start in range(0, len(item.margins), 8):  # no row is higher than a page
            margins = (
                tinted(f"<b>{text(words)}</b>", DANGER) if conflict else text(words)
                for words, conflict in item.margins[start : start + 8]
            )
            below.append(len(rows))
            rows.append([Paragraph("<br/>".join(margins), CELL), *[""] * (len(labels) - 1)])
    legend = (
        "Positions in millimeters in the coordinates of the reference images: R/L right/left, A/P "
        "anterior/posterior, S/I superior/inferior. Angles are those of the straight line from entry to "
        f"target. {OF_TRAJECTORIES}"
    )
    story += [
        _table(rows, (134, 62, 62, 52, 82, INNER - 392), below=below),
        Spacer(0, 5),
        Paragraph(legend, SMALL),
    ]
    stereotactic: list[list[Any]] = [_heads("Trajectory", "Entry", "Target")]
    for item in report.trajectories:
        if item.entry_acpc and item.target_acpc:
            places = (
                position(place).replace("  ", "&nbsp;&nbsp; ")
                for place in (item.entry_acpc, item.target_acpc)
            )
            cells = (f"<b>{text(item.path.name)}</b>", *places)
            stereotactic.append([Paragraph(cell, CELL) for cell in cells])
    if len(stereotactic) > 1:
        words = "Millimeters from the middle of the line between the anterior and posterior commissure."
        story += [
            _Section("Relative to the midcommissural point", H3, 1),
            _table(stereotactic, (196, 150, INNER - 346)),
            Spacer(0, 5),
            Paragraph(words, SMALL),
        ]
    for item in report.trajectories:
        if item.path.notes:
            words = f"<b>{text(item.path.name)}.</b> {text(item.path.notes)}"
            story += [Spacer(0, 6), Paragraph(words, BODY)]
    return story


def _trajectory(item: Trajectory) -> list[Any]:
    path = item.path
    name = f"<b>{text(path.name)}</b>"
    if path.preferred:
        name += f"<br/>{tinted('<b>Preferred</b>', ACCENT)}"
    name += f"<br/>{dim(text(f'{path.purpose}, step {path.step_number}'))}"
    if bends := len(path.points) - 2:
        name += f"<br/>{dim('Bent at ' + plural(bends, 'point'))}"
    if item.remark:
        name += f"<br/>{tinted(item.remark, WARN)}"

    def place(point: Vec3) -> Paragraph:
        return Paragraph("<br/>".join(position(point).split("  ")), CELL)

    angles = ""
    if path.angles:
        planes = zip(("sagittal", "coronal", "axial"), path.angles, strict=True)
        angles = "<br/>".join(f"{amount(angle, '°')} {dim(plane)}" for plane, angle in planes)
    size = "<br/>".join(text(part) for part in (path.corridor, path.implant) if part)
    return [
        Paragraph(name, CELL),
        place(path.points[0]),
        place(path.points[-1]),
        Paragraph(f"<b>{amount(path.length_mm, 'mm')}</b>", CELL),
        Paragraph(angles or "–", CELL),
        Paragraph(size or "–", CELL),
    ]


def _measurements(report: Report) -> list[Any]:
    parts = (
        (
            "Original anatomy",
            "Measured in the images, or on reconstructions that no simulated step has changed.",
            report.original,
            ACCENT,
            TINT,
        ),
        (
            "Simulated",
            "Measured on the model after simulated steps. These values do not describe the patient.",
            report.simulated,
            SIMULATED,
            SIMULATED_TINT,
        ),
    )
    story: list[Any] = [_Section("Measurements")]
    for title, words, values, color, background in parts:
        heading = _Section(title, _style(title, 10.5, 14, fontName=BOLD, textColor=color), 1)
        panel = _panel([heading, Paragraph(words, SMALL)], color, background)
        panel.outline = heading.outline  # type: ignore[attr-defined]  # the table draws it, not the document
        panel.keepWithNext = 1
        panel.spaceBefore = 10
        story.append(panel)
        if values:
            story.append(_values(values, report, color))
        else:
            story += [Spacer(0, 6), Paragraph("No measurements.", BODY)]
    return story


def _values(values: Sequence[Value], report: Report, color: HexColor) -> Table:
    rows: list[list[Any]] = [_heads("Measurement", "Step", "Measured on", "Value", right=(3,), color=color)]
    for value in values:
        where = value.source
        if structures := report.structures_of(value):
            where += f": {structures}"
        number = f"<b>{value.formatted}</b>"
        rows.append(
            [
                Paragraph(text(value.label), CELL),
                Paragraph(text(f"{value.step_number}  {value.step}"), CELL),
                Paragraph(text(where), CELL),
                Paragraph(tinted(number, color) if value.simulated else number, CELL_RIGHT),
            ]
        )
    return _table(rows, (170, 120, INNER - 360, 70), head=color)


def _structures(report: Report) -> list[Any]:
    story: list[Any] = [_Section("Structures")]
    groups = (
        ("From the images", [item for item in report.structures if not item.created]),
        ("Created by the simulation", [item for item in report.structures if item.created]),
    )
    for title, items in groups:
        if not items:
            continue
        created = items[0].created
        labels = ("", "Structure", "Source", "Review", "Volume as reconstructed", "In this plan")
        if created:
            # Only a model that was built from the mask of a simulated surface has a review
            review = "Review" if any(item.review for item in items) else ""
            source = "Source" if any(item.source for item in items) else ""
            labels = ("", "Structure", source, review, "Volume", "In this plan")
        rows = [_heads(*labels, right=(4,)), *map(_structure, items)]
        roomy = ("RIGHTPADDING", (4, 0), (4, -1), 18)
        story += [_Section(title, H3, 1), _table(rows, (13, 158, 86, 70, 80, INNER - 407), roomy)]
    if not report.structures:
        story.append(Paragraph("The case has no models yet.", BODY))
    return story


def _structure(item: Structure) -> list[Any]:
    name = f"<b>{text(item.name)}</b>"
    if item.anatomy.lower() != item.name.lower():
        name += f"<br/>{dim(text(item.anatomy))}"
    if item.critical:
        name += f"<br/>{tinted('Critical structure', DANGER)}"
    colors = {"Approved": OK, "Rejected": DANGER, "Unreviewed": WARN, NOT_KNOWN: WARN}
    review = tinted(f"<b>{item.review}</b>", colors.get(item.review, DIM)) if item.review else ""
    return [
        _Dot(item.color),
        Paragraph(name, CELL),
        Paragraph(text(item.source), CELL),
        Paragraph(review, CELL),
        Paragraph(text(item.volume), CELL_RIGHT),
        Paragraph(text(item.state), CELL),
    ]


def _imaging(report: Report) -> list[Any]:
    story: list[Any] = [_Section("Imaging")]
    if not report.series:
        return [*story, Paragraph("The case has no images.", BODY)]
    rows: list[list[Any]] = [_heads("Series", "Sequence", "Voxel size", "Matrix", "Position")]
    for item in report.series:
        name = f"<b>{text(item.name)}</b>"
        for remark in item.remarks[:3]:
            name += f"<br/>{dim(text(remark))}"
        if len(item.remarks) > 3:
            name += f"<br/>{dim(f'{len(item.remarks) - 3} more remarks in the application')}"
        place = text(item.position)
        if item.unplaced:
            place = f"<b>{tinted(place, WARN)}</b>"
        cells = (name, text(item.sequence), text(item.resolution), text(item.matrix), place)
        rows.append([Paragraph(cell, CELL) for cell in cells])
    return [*story, _table(rows, (146, 84, 102, 84, INNER - 416))]


def _limitations(report: Report) -> list[Any]:
    rows = [
        [Paragraph(f"<b>{escape(title)}</b>", CELL), Paragraph(text(words), CELL)]
        for title, words in report.limitations
    ]
    style = [
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("LEFTPADDING", (0, 0), (-1, -1), 0),
        ("RIGHTPADDING", (0, 0), (-1, -1), 0),
        ("TOPPADDING", (0, 0), (-1, -1), 5),
        ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
        ("LINEABOVE", (0, 1), (-1, -1), 0.4, LINE),
    ]
    return [_Section("Limitations"), Table(rows, [92, INNER - 92], style=TableStyle(style))]


def _story(report: Report, *, draft: bool, incomplete: bool) -> list[Any]:
    wanted = report.chapters
    story = [*_opening(report, incomplete), *_checks(report)]
    if report.notes and "notes" in wanted:
        story += [_Section("Notes"), *_paragraphs(report.notes)]
    if "summary" in wanted:
        story += _summary(report, draft)
    else:
        story += _pictures(report.pictures, draft, _Section("Overview"))
    if "stages" in wanted:
        story += _steps(report, draft)
    for name, chapter in (
        ("trajectories", _trajectories),
        ("measurements", _measurements),
        ("structures", _structures),
        ("imaging", _imaging),
        ("limitations", _limitations),
    ):
        if name in wanted:
            story += chapter(report)
    return story


def render(report: Report) -> bytes:
    _fonts()
    _unknown.set(missing := set())
    _story(report, draft=True, incomplete=False)
    incomplete = bool(missing)
    # The first run only counts the pages
    trial = _Document(io.BytesIO(), report, None)
    trial.build(_story(report, draft=True, incomplete=incomplete))
    output = io.BytesIO()
    _Document(output, report, trial.page).build(_story(report, draft=False, incomplete=incomplete))
    return output.getvalue()
