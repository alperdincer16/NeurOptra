"""The report as slides. The same content as the PDF, cut into what a room can read at once."""

from __future__ import annotations

import io
from collections.abc import Sequence

from neuroptra.reports.content import NOT_KNOWN, Report, StepReport, Structure, Trajectory
from neuroptra.reports.deck import (
    ACCENT,
    BOTTOM,
    DANGER,
    DIM,
    HEIGHT,
    INK,
    INNER,
    LIGHT,
    OK,
    PALE,
    SIDE,
    SIMULATED,
    SIMULATED_TINT,
    TOP,
    WARN,
    WARN_TINT,
    Cell,
    Deck,
    Run,
    Runs,
    Slide,
    height_of,
    lines_of,
    panel_height,
    row_heights,
    shortened,
)
from neuroptra.reports.limitations import OF_TRAJECTORIES
from neuroptra.reports.pictures import Picture
from neuroptra.services.plan_content import Operation, Value, Vec3
from neuroptra.services.wording import amount, day, plural, position

ROOM = BOTTOM - TOP
COLUMN = (INNER - 34) / 2
SECOND = SIDE + COLUMN + 34
PICTURE = 560.0  # width of the picture of a step
ASIDE = INNER - PICTURE - 24


def _cell(*lines: str | Run | Runs, right: bool = False) -> Cell:
    def runs(line: str | Run | Runs) -> Runs:
        if isinstance(line, str):
            return [Run(line)]
        return [line] if isinstance(line, Run) else line

    return Cell([runs(line) for line in lines if line], right)


def _paragraphs(value: str) -> list[Runs]:
    return [[Run(" ".join(part.split()))] for part in value.split("\n") if part.strip()]


# --------------------------------------------------------------------------------- opening


def _opening(deck: Deck, report: Report) -> None:
    slide = deck.slide(report.title, dark=True)
    pictured = bool(report.pictures)
    width = 430.0 if pictured else 780.0
    slide.logo(SIDE, 40, 28)
    slide.write([[Run("NeurOptra", LIGHT, bold=True)]], SIDE + 37, 45, 200, 22, 16)
    x, y = SIDE, 128.0
    for label, color, wanted in (
        ("Preferred plan", ACCENT, report.preferred),
        ("Contains patient data", DANGER, report.contains_phi),
        ("Sample case, synthetic images", DIM, report.is_sample),
    ):
        if wanted:
            x = slide.badge(label, x, y, color)
    y += 32
    size = 34.0
    while size > 20 and lines_of(report.title, size, width, bold=True) > 3:
        size -= 2
    height = lines_of(report.title, size, width, bold=True) * size * 1.2
    slide.title(report.title, SIDE, y, width, height, size)
    y += height + 8
    subtitle: list[Runs] = [[Run(f"{report.case_name}  ·  {report.case_identifier}", PALE)]]
    slide.write(subtitle, SIDE, y, width, height_of(subtitle, 15, width), 15)
    y += height_of(subtitle, 15, width) + 16
    facts = [[Run(f"{label}:  ", PALE), Run(value, LIGHT)] for label, value in report.facts]
    while facts and y + height_of(facts, 12.5, width) + 5 * len(facts) > 460:
        facts.pop()
    slide.write(facts, SIDE, y, width, height_of(facts, 12.5, width), 12.5, gap=5)
    who = f"Plan by {report.author}, revision" if report.author else "Revision"
    line = f"{who} {report.revision}  ·  Presentation by {report.created_by}, {day(report.created_at)}"
    slide.write([[Run(line, PALE)]], SIDE, 474, INNER, 14, 10.5)
    if pictured:
        slide.picture(report.pictures[0], SIDE + width + 30, 96, INNER - width - 30, HEIGHT - 176)


def _gallery(deck: Deck, title: str, above: str, pictures: Sequence[Picture]) -> None:
    """One picture on a slide, or two side by side."""
    pairs = [pictures[start : start + 2] for start in range(0, len(pictures), 2)]
    for pair in pairs:
        slide = deck.slide(title, above)
        if len(pair) == 1:
            slide.picture(pair[0], SIDE, TOP, INNER, ROOM, centered=True)
        else:
            slide.picture(pair[0], SIDE, TOP, COLUMN, ROOM)
            slide.picture(pair[1], SECOND, TOP, COLUMN, ROOM)


def _checks(deck: Deck, report: Report) -> None:
    """What is not settled about the plan. Like the limitations, it is part of every presentation.

    A slide has no room below its edge: a list that is too long for one goes on on the next.
    """
    groups: list[list[Runs]] = []
    for item in report.checks:
        point: Runs = [Run(item)]
        if groups and panel_height([*groups[-1], point], INNER, 15, 9) <= ROOM:
            groups[-1].append(point)
        else:
            groups.append([point])
    for index, points in enumerate(groups):
        count = f" ({index + 1} of {len(groups)})" if len(groups) > 1 else ""
        slide = deck.slide(f"Before you rely on this plan{count}", report.title)
        slide.panel(points, SIDE, TOP, INNER, 15, WARN, WARN_TINT, gap=9)


# --------------------------------------------------------------------------------- summary


def _summary(deck: Deck, report: Report) -> None:
    beside = bool(report.description or report.resections)
    if beside or report.steps:
        slide = deck.slide("Summary", report.title)
        y = TOP
        if report.description:
            room = ROOM - (min(len(report.resections), 4) * 62 + 50 if report.resections else 0)
            words = _paragraphs(shortened(report.description, 13, COLUMN, max(room, 60), 6))
            slide.write(words, SIDE, y, COLUMN, height_of(words, 13, COLUMN), 13, gap=6)
            y += height_of(words, 13, COLUMN) + 6 * len(words) + 14
            slide.notes(report.description)
        if report.resections:
            panel: list[Runs] = [[Run("Extent of resection", SIMULATED, bold=True)]]
            # There is room for four. Those that the plan leaves as they were come last
            told = sorted(report.resections, key=lambda item: item.share == 0)
            shown = told if len(told) <= 4 else told[:3]
            for item in shown:
                panel.append(
                    [Run(f"{item.extent}  ", SIMULATED, bold=True, scale=1.8), Run(item.name, bold=True)]
                )
                panel.append([Run(item.volumes)])
            if rest := len(told) - len(shown):
                panel.append([Run(f"{rest} more tumors: the report as PDF lists them all.")])
            note = "Of the segmented volume, in this simulation. Not a prediction of the surgical result."
            panel.append([Run(note, SIMULATED, scale=0.8)])
            slide.panel(panel, SIDE, y, COLUMN, 13, SIMULATED, SIMULATED_TINT)
        if report.steps:
            _overview(slide, report, SECOND if beside else SIDE, COLUMN if beside else INNER)
    _gallery(deck, "Overview", report.title, report.pictures[1:])


def _overview(slide: Slide, report: Report, x: float, width: float) -> None:
    rows = []
    for entry in report.steps:
        step = entry.step
        name = [Run(step.name, bold=True)]
        if step.doubt:
            name.append(Run("  Out of date", WARN))
        operated = (operation.label for operation in step.operations)
        labels = ", ".join(dict.fromkeys([*operated, *entry.placed]))
        shown = shortened(labels, 12, width - 40, 30) if labels else ""
        rows.append(
            [_cell(Run(str(step.number), DIM)), _cell(name, Run(shown, DIM, scale=0.88) if shown else "")]
        )
    widths = (30, width - 30)
    size = next((size for size in (14, 13, 12) if sum(row_heights(rows, widths, size)) < ROOM), 11)
    kept = _fitting(rows, widths, size, ROOM - 20)
    slide.table((), rows[:kept], x, TOP - 4, widths, size)
    if kept < len(rows):
        more: list[Runs] = [[Run(f"and {plural(len(rows) - kept, 'more step')}", DIM)]]
        slide.write(more, x + 30, BOTTOM - 14, width - 30, 14, 11)


# ----------------------------------------------------------------------------------- steps


def _compact(operations: Sequence[Operation]) -> list[Sequence[Cell]]:
    """Operations as pairs of label and value, for a narrow column."""
    rows: list[Sequence[Cell]] = []
    for operation in operations:
        rows.append([Cell([[Run(operation.label, bold=True, scale=1.12)]], wide=True)])
        for label, content in operation.parameters:
            rows.append([_cell(Run(label, DIM)), _cell(Run(content), right=True)])
        for value in operation.results:
            # In words: a slide is copied into other presentations and printed without its colors
            label = f"{value.label} ({'simulated' if value.simulated else 'original anatomy'})"
            number = Run(value.formatted, SIMULATED if value.simulated else INK, bold=True)
            rows.append([_cell(Run(label, SIMULATED if value.simulated else DIM)), _cell(number, right=True)])
    return rows


def _fitting(rows: Sequence[Sequence[Cell]], widths: Sequence[float], size: float, room: float) -> int:
    """How many rows fit. The name of an operation is not left alone at the end."""
    used = 0.0
    for index, height in enumerate(row_heights(rows, widths, size)):
        used += height
        if used > room:
            while index > 0 and rows[index - 1][0].wide:
                index -= 1
            return index
    return len(rows)


def _step(deck: Deck, report: Report, entry: StepReport) -> None:
    step = entry.step
    marks = [f"Marked in the model: {text}" for text in step.annotations]
    written = step.operations or step.notes or marks or step.doubt or entry.placed
    if not (written or entry.pictures):
        return  # the summary lists it; an empty slide would say nothing more
    above = f"Step {step.number} of {len(report.steps)}"
    if step.kind.lower() != step.name.lower():
        above += f"  ·  {step.kind}"
    slide = deck.slide(step.name, above)
    slide.notes("\n\n".join([step.notes, *marks] if step.notes else marks))
    pictured = bool(entry.pictures)
    if pictured:
        slide.picture(entry.pictures[0], SIDE, TOP, PICTURE if written else INNER, ROOM, centered=not written)
    x, width = (SIDE + PICTURE + 24, ASIDE) if pictured else (SIDE, INNER)
    y, size = TOP, 12.0 if pictured else 14.0

    def write(words: list[Runs], gap: float = 0) -> None:
        nonlocal y
        height = height_of(words, size, width) + gap * (len(words) - 1)
        slide.write(words, x, y, width, height, size, gap=gap)
        y += height + 11

    if step.doubt:
        write([[Run("Out of date. ", WARN, bold=True), Run(step.doubt)]])
    if step.notes:
        write(_paragraphs(shortened(step.notes, size, width, 90 if pictured else 120, 4)), gap=4)
    for text in marks[:3]:
        write([[Run(shortened(text, size, width, 30), DIM)]])
    if entry.placed:
        words = shortened(", ".join(entry.placed), size, width, 30)
        write([[Run("By hand: "), Run(f"{words}, simulated", SIMULATED)]])
    for item in entry.resections[:2]:
        words = f"{item.name}: {item.volumes}"
        outcome = item.outcome[0].upper() + item.outcome[1:]
        write([[Run(outcome, SIMULATED, bold=True, scale=1.4)], [Run(words)]])

    rows = _compact(step.operations)
    if pictured:
        widths, places, size = (ASIDE - 92, 92.0), [x], 11.0
    else:
        widths, places, size = _wide(rows, BOTTOM - y)
    while rows:
        for left in places:
            if count := _fitting(rows, widths, size, BOTTOM - y):
                slide.table((), rows[:count], left, y, widths, size)
                rows = rows[count:]
            if not rows:
                break
        if rows:
            slide = deck.slide(f"{step.name}, continued", above)
            y = TOP
            widths, places, size = _wide(rows, ROOM)
    _gallery(deck, step.name, above, entry.pictures[1:])


def _wide(rows: Sequence[Sequence[Cell]], room: float) -> tuple[tuple[float, float], list[float], float]:
    """One column or two in the largest type that fits, or three in small type."""
    widths = (COLUMN - 130, 130.0)
    for places, sizes in (([SIDE], (15.0, 14.0, 13.0)), ([SIDE, SECOND], (15.0, 14.0, 13.0, 12.0))):
        for size in sizes:
            count = 0
            for _ in places:
                count += _fitting(rows[count:], widths, size, room)
            if count == len(rows):
                return widths, places, size
    third = (INNER - 48) / 3
    return (third - 92, 92.0), [SIDE + index * (third + 24) for index in range(3)], 11.0


# ---------------------------------------------------------------------------------- tables


def _trajectories(deck: Deck, report: Report) -> None:
    if not report.trajectories:
        return
    words = (
        "Positions in millimeters in the coordinates of the reference images: R/L right/left, "
        "A/P anterior/posterior, S/I superior/inferior. Angles are those of the straight line from entry "
        f"to target. {OF_TRAJECTORIES}"
    )
    heads = ["Trajectory", "Entry", "Target", "Length", "Angle to plane", "Corridor or implant"]
    widths = [244.0, 96.0, 96.0, 82.0, 130.0, 216.0]
    stereotactic = any(item.entry_acpc for item in report.trajectories)
    if stereotactic:
        words += " MCP: relative to the middle between the anterior and posterior commissure."
        heads[3:3] = ["Entry, MCP", "Target, MCP"]
        widths = [190.0, 84.0, 84.0, 84.0, 84.0, 78.0, 116.0, 144.0]
    rows: list[list[Cell]] = []
    for item in report.trajectories:
        rows.append(_trajectory(item, stereotactic))
        for start in range(0, len(item.margins), 8):  # no row is higher than a slide
            margins = [
                [Run(words, DANGER, bold=True) if conflict else Run(words)]
                for words, conflict in item.margins[start : start + 8]
            ]
            rows.append([Cell(margins, wide=True), *[_cell("")] * (len(heads) - 1)])
    deck.tables("Trajectories", report.title, heads, rows, widths, note=[[Run(words, DIM)]])


def _trajectory(item: Trajectory, stereotactic: bool) -> list[Cell]:
    path = item.path
    about = f"{path.purpose}, step {path.step_number}"
    if bends := len(path.points) - 2:
        about += f", bent at {plural(bends, 'point')}"
    angles = [
        [Run(amount(angle, "°")), Run(f"  {plane}", DIM, scale=0.9)]
        for angle, plane in zip(path.angles or (), ("sagittal", "coronal", "axial"), strict=False)
    ]

    def place(point: Vec3 | None, color: str = INK) -> Cell:
        return _cell(*(Run(part, color) for part in position(point).split("  "))) if point else _cell("–")

    return [
        _cell(
            Run(path.name, bold=True),
            Run("Preferred", ACCENT, bold=True) if path.preferred else "",
            Run(about, DIM, scale=0.9),
            Run(item.remark, WARN, scale=0.9) if item.remark else "",
        ),
        place(path.points[0]),
        place(path.points[-1]),
        *([place(item.entry_acpc, DIM), place(item.target_acpc, DIM)] if stereotactic else ()),
        _cell(Run(amount(path.length_mm, "mm"), bold=True)),
        _cell(*(angles or ["–"])),
        _cell(*([part for part in (path.corridor, path.implant) if part] or ["–"])),
    ]


def _measurements(deck: Deck, report: Report) -> None:
    for title, words, values, color in (
        (
            "Measurements: original anatomy",
            "Measured in the images, or on reconstructions that no simulated step has changed.",
            report.original,
            ACCENT,
        ),
        (
            "Measurements: simulated",
            "Measured on the model after simulated steps. These values do not describe the patient.",
            report.simulated,
            SIMULATED,
        ),
    ):
        if values:
            heads = ("Measurement", "Step", "Measured on", "Value")
            rows = [_measurement(value, report, color) for value in values]
            note: list[Runs] = [[Run(words, color, bold=True)]]
            widths = (296, 180, 298, 90)
            deck.tables(title, report.title, heads, rows, widths, right=(3,), color=color, note=note)


def _measurement(value: Value, report: Report, color: str) -> list[Cell]:
    structures = report.structures_of(value)
    return [
        _cell(value.label),
        _cell(f"{value.step_number}  {value.step}"),
        _cell(f"{value.source}: {structures}" if structures else value.source),
        _cell(Run(value.formatted, color if value.simulated else INK, bold=True), right=True),
    ]


def _structures(deck: Deck, report: Report) -> None:
    anatomy = [item for item in report.structures if not item.created]
    made = [item for item in report.structures if item.created]
    if anatomy:
        heads = ("Structure", "Source", "Review", "Volume as reconstructed", "In this plan")
        rows = [_structure(item) for item in anatomy]
        deck.tables("Structures", report.title, heads, rows, (300, 164, 110, 110, 180), right=(3,))
    if made:
        heads, widths, kept = ("Structure", "Volume", "In this plan"), (464, 160, 240), (0, 3, 4)
        if any(item.review for item in made):  # a model that was built from the mask of a simulated surface
            heads, widths, kept = (
                ("Structure", "Review", "Volume", "In this plan"),
                (354, 110, 160, 240),
                (0, 2, 3, 4),
            )
        rows = [[cells[column] for column in kept] for cells in map(_structure, made)]
        deck.tables("Created by the simulation", report.title, heads, rows, widths, right=(len(heads) - 2,))


def _structure(item: Structure) -> list[Cell]:
    name = [Run(item.name, bold=True)]
    if item.anatomy.lower() != item.name.lower():
        name.append(Run(f"  {item.anatomy}", DIM, scale=0.9))
    colors = {"Approved": OK, "Rejected": DANGER, "Unreviewed": WARN, NOT_KNOWN: WARN}
    return [
        _cell(
            name,
            Run(item.source, DIM, scale=0.9) if item.created and item.source else "",
            Run("Critical structure", DANGER, scale=0.9) if item.critical else "",
        ),
        _cell(item.source),
        _cell(Run(item.review, colors.get(item.review, DIM), bold=True)),
        _cell(item.volume, right=True),
        _cell(item.state),
    ]


def _imaging(deck: Deck, report: Report) -> None:
    if not report.series:
        return
    rows = [
        [
            _cell(Run(item.name, bold=True), *(Run(remark, DIM, scale=0.9) for remark in item.remarks[:2])),
            _cell(item.sequence),
            _cell(item.resolution),
            _cell(item.matrix),
            _cell(Run(item.position, *((WARN, True) if item.unplaced else ()))),
        ]
        for item in report.series
    ]
    heads = ("Series", "Sequence", "Voxel size", "Matrix", "Position")
    deck.tables("Imaging", report.title, heads, rows, (304, 140, 150, 130, 140))


def _limitations(deck: Deck, report: Report) -> None:
    slide = deck.slide("Limitations", report.title)
    texts: list[Runs] = [[Run(f"{title}. ", bold=True), Run(words)] for title, words in report.limitations]
    for size in (14.0, 13.0, 12.0, 11.0):
        heights = [height_of([runs], size, COLUMN) + 8 for runs in texts]
        # Where the longer of the two columns is as short as possible
        ends = [max(sum(heights[:index]), sum(heights[index:])) for index in range(len(texts) + 1)]
        if min(ends) <= ROOM:
            break
    split = ends.index(min(ends))
    for x, part in ((SIDE, texts[:split]), (SECOND, texts[split:])):
        if part:
            slide.write(part, x, TOP, COLUMN, ROOM, size, gap=8)


def render(report: Report) -> bytes:
    deck = Deck(report)
    _opening(deck, report)
    _checks(deck, report)
    wanted = report.chapters
    if report.notes and "notes" in wanted:
        slide = deck.slide("Notes", report.title)
        words = _paragraphs(shortened(report.notes, 15, INNER, ROOM, 8))
        slide.write(words, SIDE, TOP, INNER, ROOM, 15, gap=8)
        slide.notes(report.notes)
    if "summary" in wanted:
        _summary(deck, report)
    else:
        _gallery(deck, "Overview", report.title, report.pictures[1:])
    if "stages" in wanted:
        for entry in report.steps:
            _step(deck, report, entry)
    for name, chapter in (
        ("trajectories", _trajectories),
        ("measurements", _measurements),
        ("structures", _structures),
        ("imaging", _imaging),
        ("limitations", _limitations),
    ):
        if name in wanted:
            chapter(deck, report)
    output = io.BytesIO()
    deck.file.save(output)
    return output.getvalue()
