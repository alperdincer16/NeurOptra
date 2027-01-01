"""Building blocks for slides: 16:9, with text and tables that can be edited.

PowerPoint only decides about line breaks when it shows a slide. How much fits on one is
therefore estimated beforehand with the metrics of Helvetica, which are those of Arial.
"""

from __future__ import annotations

import io
import math
import re
import unicodedata
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from functools import lru_cache
from typing import Any

from lxml import etree
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_SHAPE
from pptx.enum.text import MSO_ANCHOR, PP_ALIGN
from pptx.opc.constants import RELATIONSHIP_TYPE
from pptx.oxml.ns import qn
from pptx.util import Pt
from reportlab.pdfbase.pdfmetrics import stringWidth

from neuroptra import __version__
from neuroptra.reports.content import Report
from neuroptra.reports.pictures import Picture
from neuroptra.services.wording import NOTICE

INK, DIM, LINE = "101b2d", "46566e", "d3dbe6"
ACCENT, OK, WARN, DANGER, SIMULATED = "0a6f89", "1b7349", "855600", "b83a32", "a0451a"
WARN_TINT, SIMULATED_TINT = "fbf4e4", "fbf0ea"
LIGHT, PALE, BRIGHT = "ffffff", "b9c6d8", "5cc3da"  # on the dark first slide
FONT = "Arial"

WIDTH, HEIGHT = 960.0, 540.0
SIDE, TOP, BOTTOM = 48.0, 96.0, 488.0
INNER = WIDTH - 2 * SIDE

_WORDS = re.compile(r"(\s*)(\S+)")

APART = 14.0  # between two columns of a table
NO_STYLE = "{2D5ABB26-0587-4C30-8999-92F81FD0307C}"  # a table without fills and lines of its own


@dataclass(frozen=True, slots=True)
class Run:
    text: str
    color: str = INK
    bold: bool = False
    scale: float = 1.0  # against the size of the paragraph


Runs = Sequence[Run]


@dataclass(frozen=True, slots=True)
class Cell:
    lines: Sequence[Runs]
    right: bool = False
    wide: bool = False  # the only one of its row


@lru_cache(maxsize=4096)
def _advance(char: str, bold: bool) -> float:
    """The width of a character in units of the type size."""
    try:
        char.encode("cp1252")
    except UnicodeEncodeError:
        return 1.0 if unicodedata.east_asian_width(char) in "WF" else 0.65
    return float(stringWidth(char, "Helvetica-Bold" if bold else "Helvetica", 1))


def lines_of(content: str, size: float, width: float, bold: bool = False) -> int:
    """How many lines a text takes. A word that is longer than a line starts on a new one."""
    room = max(width / size, 1.0)
    count = 0
    for paragraph in content.split("\n"):
        count += 1
        used = 0.0
        for blank, word in _WORDS.findall(paragraph):
            before = len(blank) * _advance(" ", bold) if used else 0.0
            length = sum(_advance(char, bold) for char in word)
            if used + before + length <= room:
                used += before + length
                continue
            if used:
                count += 1
            if length > room:
                used = 0.0
                for char in word:
                    if used + (step := _advance(char, bold)) > room:
                        count, used = count + 1, 0.0
                    used += step
            else:
                used = length
    return count


def height_of(paragraphs: Iterable[Runs], size: float, width: float) -> float:
    total = 0.0
    for runs in paragraphs:
        largest = max((run.scale for run in runs), default=1.0) * size
        content = "".join(run.text for run in runs)
        total += lines_of(content, largest, width, any(run.bold for run in runs)) * largest * 1.2
    return total


def panel_height(paragraphs: Sequence[Runs], width: float, size: float, gap: float = 3) -> float:
    """How high the tinted box of ``Slide.panel`` gets around these paragraphs."""
    return height_of(paragraphs, size, width - 30) + gap * (len(paragraphs) - 1) + 24


def row_heights(rows: Sequence[Sequence[Cell]], widths: Sequence[float], size: float) -> list[float]:
    def needed(cell: Cell, width: float) -> float:
        return height_of(cell.lines, size, (sum(widths) if cell.wide else width) - APART)

    return [max(map(needed, row, widths)) + 9 for row in rows]


def shortened(
    content: str, size: float, width: float, height: float, gap: float = 0, bold: bool = False
) -> str:
    """As much of a text as fits, ending with a whole word. ``gap`` is added after paragraphs."""

    def fits(part: str) -> bool:
        return lines_of(part, size, width, bold) * size * 1.2 + part.count("\n") * gap <= height + 0.1

    content = "\n".join(line.strip() for line in content.split("\n") if line.strip())
    if fits(content):
        return content
    low, high = 0, len(content)
    while low < high:
        middle = (low + high + 1) // 2
        low, high = (middle, high) if fits(content[:middle] + " …") else (low, middle - 1)
    kept = content[:low]
    blank = kept.rfind(" ")
    if not content[low : low + 1].isspace() and low - blank < 20:
        kept = kept[: max(blank, 0)]
    return kept.rstrip(" \n,;:.") + " …"


# ----------------------------------------------------------------------------------- deck


class Deck:
    def __init__(self, report: Report) -> None:
        self.report = report
        self.file = Presentation()
        self._widen()
        self._theme()
        self._layout = next(item for item in self.file.slide_layouts if item.name == "Title Only")
        about = self.file.core_properties
        about.title = f"{report.title} – {report.case_identifier}"[:255]
        about.author = report.created_by[:255]
        about.subject = "Surgical plan. Research and education only."
        about.comments = NOTICE
        about.language = "en-US"
        about.created = about.modified = report.created_at.replace(tzinfo=None)
        about.last_modified_by = f"NeurOptra {__version__}"

    def _widen(self) -> None:
        """The template of the library has the old 4:3 format; this includes its layouts."""
        stretch = WIDTH / 720
        self.file.slide_width, self.file.slide_height = Pt(WIDTH), Pt(HEIGHT)
        for part in (self.file.slide_master, *self.file.slide_layouts):
            for shape in part.shapes:
                left, width = shape.left, shape.width
                if left is not None and width is not None:
                    shape.left, shape.width = int(left * stretch), int(width * stretch)

    def _theme(self) -> None:
        """Our colors and font in the menus of the program, for people who go on working."""
        part = self.file.slide_master.part.part_related_by(RELATIONSHIP_TYPE.THEME)
        theme = etree.fromstring(part.blob)
        space = {"a": "http://schemas.openxmlformats.org/drawingml/2006/main"}
        for latin in theme.iterfind(".//a:fontScheme/*/a:latin", space):
            latin.set("typeface", FONT)
        colors = {"dk2": INK, "lt2": "f4f6f9", "accent1": ACCENT, "accent2": SIMULATED, "accent3": OK}
        colors |= {"accent4": WARN, "accent5": DANGER, "accent6": DIM}
        for name, value in colors.items():
            for entry in theme.iterfind(f".//a:clrScheme/a:{name}/a:srgbClr", space):
                entry.set("val", value.upper())
        part._blob = etree.tostring(theme, xml_declaration=True, encoding="UTF-8", standalone=True)

    # ---------------------------------------------------------------------------- slides

    def slide(self, title: str, above: str = "", *, dark: bool = False) -> Slide:
        slide = Slide(self.file.slides.add_slide(self._layout), dark)
        if dark:
            slide.background(INK)
        else:
            slide.title(title, SIDE, 40, INNER, 36, 24)
            if above:
                above = shortened(above, 11, INNER - 170, 14)
                slide.write([[Run(above, DIM)]], SIDE, 24, INNER - 170, 16, 11)
            if self.report.contains_phi:
                mark = [[Run("Contains patient data", DANGER, bold=True)]]
                slide.write(mark, WIDTH - SIDE - 150, 24, 150, 16, 10, right=True)
            slide.line(SIDE, 82, INNER, LINE)
        self._foot(slide, dark)
        return slide

    def _foot(self, slide: Slide, dark: bool) -> None:
        color = PALE if dark else DIM
        slide.write([[Run(NOTICE, color)]], SIDE, 508, INNER - 60, 14, 9)
        slide.number(WIDTH - SIDE - 60, 508, color)

    def tables(
        self,
        title: str,
        above: str,
        heads: Sequence[str],
        rows: Sequence[Sequence[Cell]],
        widths: Sequence[float],
        *,
        right: Sequence[int] = (),
        color: str = DIM,
        note: Sequence[Runs] = (),
    ) -> None:
        """A table in the largest type that fits on one slide, or else on several slides."""
        above_table = height_of(note, 11, INNER) + 8 if note else 0
        room = BOTTOM - TOP - 26 - above_table
        for size in (14.0, 13.0, 12.0):
            heights = row_heights(rows, widths, size)
            if sum(heights) <= room:
                break
        groups: list[list[Sequence[Cell]]] = [[]]
        used = before = 0.0
        for row, height in zip(rows, heights, strict=True):
            if used + height > room and (page := groups[-1]):
                # A wide row says more about the one above it, which comes with it
                together = row[0].wide and not page[-1][0].wide and len(page) > 1
                groups.append([page.pop()] if together else [])
                used = before if together else 0.0
            groups[-1].append(row)
            used, before = used + height, height
        for index, group in enumerate(groups):
            count = f" ({index + 1} of {len(groups)})" if len(groups) > 1 else ""
            slide = self.slide(f"{title}{count}", above)
            if note:
                slide.write(note, SIDE, TOP, INNER, above_table - 6, 11)
            slide.table(heads, group, SIDE, TOP + above_table, widths, size, right=right, color=color)


@dataclass(slots=True)
class Slide:
    inner: Any
    dark: bool = False
    shapes: Any = field(init=False)

    def __post_init__(self) -> None:
        self.shapes = self.inner.shapes

    def background(self, color: str) -> None:
        fill = self.inner.background.fill
        fill.solid()
        fill.fore_color.rgb = RGBColor.from_string(color.upper())

    def title(self, content: str, x: float, y: float, width: float, height: float, size: float) -> None:
        """The real title of the slide, which outlines and screen readers use."""
        shape = self.shapes.title
        shape.left, shape.top, shape.width, shape.height = Pt(x), Pt(y), Pt(width), Pt(height)
        while size > 15 and lines_of(content, size, width, bold=True) * size * 1.2 > height + 2:
            size -= 1
        content = shortened(content, size, width, height + 2, bold=True)
        frame = shape.text_frame
        self._frame(frame, MSO_ANCHOR.MIDDLE if not self.dark else MSO_ANCHOR.TOP)
        self._paragraph(frame.paragraphs[0], [Run(content, LIGHT if self.dark else INK, bold=True)], size)

    def _frame(self, frame: Any, anchor: Any = MSO_ANCHOR.TOP) -> None:
        frame.word_wrap = True
        frame.margin_left = frame.margin_right = frame.margin_top = frame.margin_bottom = 0
        frame.vertical_anchor = anchor

    def _paragraph(self, paragraph: Any, runs: Runs, size: float, *, right: bool = False) -> None:
        paragraph.alignment = PP_ALIGN.RIGHT if right else PP_ALIGN.LEFT
        for item in runs:
            run = paragraph.add_run()
            run.text = item.text
            run.font.name, run.font.size, run.font.bold = FONT, Pt(size * item.scale), item.bold
            run.font.color.rgb = RGBColor.from_string(item.color.upper())

    def write(
        self,
        paragraphs: Sequence[Runs],
        x: float,
        y: float,
        width: float,
        height: float,
        size: float,
        *,
        right: bool = False,
        gap: float = 0,
    ) -> None:
        frame = self.shapes.add_textbox(Pt(x), Pt(y), Pt(width), Pt(height)).text_frame
        self._frame(frame)
        for index, runs in enumerate(paragraphs):
            paragraph = frame.paragraphs[0] if index == 0 else frame.add_paragraph()
            self._paragraph(paragraph, runs, size, right=right)
            if gap and index:
                paragraph.space_before = Pt(gap)

    def number(self, x: float, y: float, color: str) -> None:
        """The number of the slide, which stays right when slides are moved."""
        self.write([[Run("", color)]], x, y, 60, 14, 9, right=True)
        run = self.shapes[-1].text_frame.paragraphs[0]._p.find(qn("a:r"))
        run.tag = qn("a:fld")
        run.set("id", "{B6F15528-21DE-4FAA-801E-634DDDAF4B2B}")
        run.set("type", "slidenum")
        run.find(qn("a:t")).text = str(self.inner.part.slide_id - 255)

    def shape(self, kind: Any, x: float, y: float, width: float, height: float, color: str) -> Any:
        """Flat: without the outline and the shadow of the theme."""
        shape = self.shapes.add_shape(kind, Pt(x), Pt(y), Pt(width), Pt(height))
        shape.fill.solid()
        shape.fill.fore_color.rgb = RGBColor.from_string(color.upper())
        shape.line.fill.background()
        self._plain(shape)
        return shape

    def _plain(self, shape: Any) -> None:
        if (style := shape._element.find(qn("p:style"))) is not None:
            shape._element.remove(style)

    def box(self, x: float, y: float, width: float, height: float, color: str) -> None:
        self.shape(MSO_SHAPE.RECTANGLE, x, y, width, height, color)

    def line(self, x: float, y: float, width: float, color: str) -> None:
        self.box(x, y, width, 0.75, color)

    def panel(
        self,
        paragraphs: Sequence[Runs],
        x: float,
        y: float,
        width: float,
        size: float,
        color: str,
        tint: str,
        *,
        gap: float = 3,
    ) -> None:
        """A tinted box with a colored edge."""
        height = panel_height(paragraphs, width, size, gap)
        self.box(x, y, width, height, tint)
        self.box(x, y, 3, height, color)
        self.write(paragraphs, x + 16, y + 12, width - 30, height - 24, size, gap=gap)

    def badge(self, label: str, x: float, y: float, color: str) -> float:
        width = 7.0 * len(label) * 0.78 + 18
        shape = self.shape(MSO_SHAPE.ROUNDED_RECTANGLE, x, y, width, 19, color)
        shape.adjustments[0] = 0.2
        self._frame(shape.text_frame, MSO_ANCHOR.MIDDLE)
        shape.text_frame.word_wrap = False
        self._paragraph(shape.text_frame.paragraphs[0], [Run(label, LIGHT, bold=True)], 10)
        shape.text_frame.paragraphs[0].alignment = PP_ALIGN.CENTER
        return x + width + 8

    def picture(
        self, picture: Picture, x: float, y: float, width: float, height: float, *, centered: bool = False
    ) -> None:
        """As large as possible, with its caption below."""
        caption = shortened(picture.words, 10.5, width, 26) if picture.words else ""
        below = 26.0 + 6 if caption else 0.0
        scale = min(width / picture.width, (height - below) / picture.height)
        across, down = picture.width * scale, picture.height * scale
        if centered:
            x += (width - across) / 2
            width = min(max(across, 320), width)
            caption = shortened(caption, 10.5, width, 26)
        place = (Pt(x), Pt(y), Pt(across), Pt(down))
        shape = self.shapes.add_picture(io.BytesIO(picture.data), *place)
        shape._element.nvPicPr.cNvPr.set("descr", picture.caption or "Picture from the workstation")
        if caption:
            self.write([[Run(caption, PALE if self.dark else DIM)]], x, y + down + 5, width, below, 10.5)

    def table(
        self,
        heads: Sequence[str],
        rows: Sequence[Sequence[Cell]],
        x: float,
        y: float,
        widths: Sequence[float],
        size: float,
        *,
        right: Sequence[int] = (),
        color: str = DIM,
    ) -> None:
        extra = 1 if heads else 0
        place = (Pt(x), Pt(y), Pt(sum(widths)), Pt(20 * (len(rows) + extra)))
        table = self.shapes.add_table(len(rows) + extra, len(widths), *place).table
        settings = table._tbl.tblPr
        settings.set("bandRow", "0")
        settings.find(qn("a:tableStyleId")).text = NO_STYLE
        for column, width in zip(table.columns, widths, strict=True):
            column.width = Pt(width)
        if heads:
            table.rows[0].height = Pt(20)
            for index, label in enumerate(heads):
                head = Cell([[Run(label, color, bold=True)]], index in right)
                self._cell(table.cell(0, index), head, 10.5, color, 1.25, last=index == len(heads) - 1)
        for number, row in enumerate(rows, extra):
            table.rows[number].height = Pt(18)
            if row[0].wide:
                table.cell(number, 0).merge(table.cell(number, len(widths) - 1))
                for index in range(1, len(widths)):
                    self._edge(table.cell(number, index), LINE, 0.5)
            for index, cell in enumerate(row):
                self._cell(table.cell(number, index), cell, size, LINE, 0.5, last=index == len(row) - 1)

    def _cell(
        self, target: Any, cell: Cell, size: float, color: str, thickness: float, *, last: bool
    ) -> None:
        target.margin_left, target.margin_right = 0, Pt(0 if last else APART)
        target.margin_top = target.margin_bottom = Pt(4)
        frame = target.text_frame
        frame.word_wrap = True
        for index, runs in enumerate(cell.lines or [[]]):
            paragraph = frame.paragraphs[0] if index == 0 else frame.add_paragraph()
            self._paragraph(paragraph, runs, size, right=cell.right)
        self._edge(target, color, thickness)

    def _edge(self, target: Any, color: str, thickness: float) -> None:
        # The schema wants the lines of a cell before anything else
        edge = etree.SubElement(target._tc.get_or_add_tcPr(), qn("a:lnB"), w=str(int(thickness * 12700)))
        target._tc.tcPr.insert(0, edge)
        etree.SubElement(etree.SubElement(edge, qn("a:solidFill")), qn("a:srgbClr"), val=color.upper())

    def notes(self, content: str) -> None:
        if content:
            self.inner.notes_slide.notes_text_frame.text = content

    def logo(self, x: float, y: float, size: float) -> None:
        """The mark of the application, on a grid of 32 units."""
        unit = size / 32
        angles = [math.radians(-65 + 297 * step / 60) for step in range(61)]
        # An open circle around (16.32, 16.68), counted clockwise from its end near the top
        arc = [(16.32 + 12.4 * math.cos(a), 16.68 - 12.4 * math.sin(a)) for a in angles]
        self._stroke([(x + a * unit, y + b * unit) for a, b in arc], 2.4 * unit, LIGHT)
        self._stroke(
            [(x + a * unit, y + b * unit) for a, b in ((28.5, 3.5), (17.6, 14.4))], 2.4 * unit, BRIGHT
        )
        self.shape(MSO_SHAPE.OVAL, x + 12.3 * unit, y + 13.5 * unit, 6.2 * unit, 6.2 * unit, BRIGHT)

    def _stroke(self, points: Sequence[tuple[float, float]], width: float, color: str) -> None:
        start, *others = ((Pt(a), Pt(b)) for a, b in points)
        builder = self.shapes.build_freeform(*start)
        builder.add_line_segments(others, close=False)
        shape = builder.convert_to_shape()
        shape.fill.background()
        shape.line.width = Pt(width)
        shape.line.color.rgb = RGBColor.from_string(color.upper())
        self._plain(shape)
