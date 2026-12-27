"""What a stored plan says, prepared for tables and documents.

The document comes from the workstation and is stored as it is, so everything read from it is
checked here. Two rules matter for people who rely on the result:

* A number describes the original anatomy only when it says so. Everything else is simulated.
* The workstation carries results over from step to step. Each is listed once, with the step
  that introduced it, and again only when it was changed.
"""

from __future__ import annotations

import math
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from typing import Any

import numpy as np

from neuroptra.services.plans import Data, stages_of
from neuroptra.services.values import one_line
from neuroptra.services.wording import STAGE, amount, humanize

Vec3 = tuple[float, float, float]

KNOWN_UNITS = ("mm", "°", "cm²", "mL", "%", "HU")


# ----------------------------------------------------------------------------- careful reading


def _number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    return float(value)


def _text(value: Any, limit: int = 200) -> str:
    return one_line(value, limit) if isinstance(value, str) else ""


def _paragraphs(value: Any, limit: int = 20_000) -> str:
    return value.replace("\0", "").strip()[:limit] if isinstance(value, str) else ""


def _list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def _objects(value: Any) -> list[Data]:
    return [item for item in _list(value) if isinstance(item, dict)]


def _point(value: Any) -> Vec3 | None:
    numbers = [_number(item) for item in _list(value)]
    if len(numbers) != 3 or any(number is None for number in numbers):
        return None
    x, y, z = numbers
    return x or 0.0, y or 0.0, z or 0.0


def _points(value: Any) -> tuple[Vec3, ...]:
    return tuple(point for item in _list(value) if (point := _point(item)) is not None)


# ----------------------------------------------------------------------------------- content


@dataclass(frozen=True, slots=True)
class Value:
    """A measurement, or a number an operation reported."""

    label: str
    kind: str  # distance, angle, ... or "operation"
    number: float | None
    unit: str
    simulated: bool
    source: str  # Images or Model
    step: str
    step_number: int
    operation: str = ""
    points: tuple[Vec3, ...] = ()
    mesh_version_ids: tuple[str, ...] = ()
    created_at: str = ""

    @property
    def formatted(self) -> str:
        return amount(self.number, self.unit)


@dataclass(frozen=True, slots=True)
class Path:
    """A planned trajectory. The first point is the entry, the last one the target."""

    name: str
    purpose: str
    points: tuple[Vec3, ...]
    preferred: bool
    corridor: str
    implant: str
    notes: str
    step: str
    step_number: int

    @property
    def length_mm(self) -> float:
        return sum(math.dist(a, b) for a, b in zip(self.points, self.points[1:], strict=False))

    @property
    def angles(self) -> Vec3 | None:
        """Between the line from entry to target and the sagittal, coronal and axial plane."""
        direction = np.subtract(self.points[-1], self.points[0])
        length = float(np.linalg.norm(direction))
        if length < 1e-6:
            return None
        x, y, z = (math.degrees(math.asin(min(1.0, abs(float(part)) / length))) for part in direction)
        return x, y, z


@dataclass(frozen=True, slots=True)
class Operation:
    label: str
    parameters: tuple[tuple[str, str], ...]
    results: tuple[Value, ...]
    changed: tuple[str, ...]  # mesh ids
    created: tuple[str, ...]
    removed: tuple[str, ...]


@dataclass(slots=True)
class Step:
    id: str
    number: int
    name: str
    kind: str
    notes: str
    outdated: bool
    operations: list[Operation] = field(default_factory=list)
    measurements: list[Value] = field(default_factory=list)  # taken or changed in this step
    trajectories: list[Path] = field(default_factory=list)
    annotations: list[str] = field(default_factory=list)
    shown: dict[str, str] = field(default_factory=dict)  # visible meshes with their version


@dataclass(slots=True)
class PlanContent:
    steps: list[Step]
    midcommissural: tuple[Vec3, Vec3, Vec3] | None  # AC, PC and a point in the midsagittal plane

    @property
    def measurements(self) -> list[Value]:
        return [value for step in self.steps for value in step.measurements]

    @property
    def results(self) -> list[Value]:
        return [value for step in self.steps for operation in step.operations for value in operation.results]

    @property
    def trajectories(self) -> list[Path]:
        return [path for step in self.steps for path in step.trajectories]


def read(data: Data, names: Mapping[str, str] | None = None) -> PlanContent:
    """``names`` maps mesh ids to names, for parameters that refer to a structure."""
    stages = stages_of(data)
    steps = []
    seen: dict[str, set[str]] = {}
    for number, stage in enumerate(stages, 1):
        kind = _text(stage.get("kind"))
        label = STAGE.get(kind, STAGE["custom"])
        step = Step(
            id=_text(stage.get("id")),
            number=number,
            name=_text(stage.get("name")) or label,
            kind=label,
            notes=_paragraphs(stage.get("notes")),
            outdated=_is_outdated(stages, number - 1),
        )
        for item in _objects(stage.get("measurements")):
            if _is_new(seen, item, ("value", "unit", "label", "basis", "points")):
                step.measurements.append(_measurement(item, step))
        for item in _objects(stage.get("trajectories")):
            points = _points(item.get("points"))
            described = ("name", "purpose", "points", "preferred", "corridor", "implant", "notes")
            if len(points) >= 2 and _is_new(seen, item, described):
                step.trajectories.append(_trajectory(item, points, step))
        for item in _objects(stage.get("annotations")):
            if (text := _text(item.get("text"), 500)) and _is_new(seen, item, ("text",)):
                step.annotations.append(text)
        for item in _objects(stage.get("operations")):
            step.operations.append(_operation(item, step, names or {}))
        for item in _objects(stage.get("objects")):
            mesh_id, version_id = item.get("mesh_id"), item.get("version_id")
            if item.get("visible") is True and isinstance(mesh_id, str) and isinstance(version_id, str):
                step.shown[mesh_id] = version_id
        steps.append(step)
    return PlanContent(steps, _commissures(data.get("acpc")))


def _is_new(seen: dict[str, set[str]], item: Data, fields: Iterable[str]) -> bool:
    """Whether an item appears for the first time, or differently from before."""
    key = item.get("id")
    if not isinstance(key, str):
        return True
    state = repr([item.get(name) for name in fields])
    states = seen.setdefault(key, set())
    if state in states:
        return False
    states.add(state)
    return True


def _is_outdated(stages: list[Data], index: int) -> bool:
    """The step was built on another one that has since changed, moved behind it or disappeared."""
    base = stages[index].get("based_on")
    if not isinstance(base, dict):
        return False
    earlier = (stage for stage in stages[:index] if stage.get("id") == base.get("stage_id"))
    origin = next(earlier, None)
    return origin is None or origin.get("updated_at") != base.get("updated_at")


def _simulated(item: Data) -> bool:
    return item.get("basis") != "original"


def _measurement(item: Data, step: Step) -> Value:
    kind = _text(item.get("type"))
    return Value(
        label=_text(item.get("label")) or humanize(kind) or "Measurement",
        kind=kind,
        number=_number(item.get("value")),
        unit=_text(item.get("unit"), 10),
        simulated=_simulated(item),
        source="Images" if item.get("source") == "image" else "Model",
        step=step.name,
        step_number=step.number,
        points=_points(item.get("points")),
        mesh_version_ids=tuple(_text(entry) for entry in _list(item.get("mesh_version_ids"))),
        created_at=_text(item.get("created_at"), 40),
    )


def _millimeters(value: Any) -> str:
    number = _number(value)
    return "?" if number is None else f"{number:g}"


def _trajectory(item: Data, points: tuple[Vec3, ...], step: Step) -> Path:
    purposes = {"surgical": "Surgical approach", "electrode": "Electrode", "screw": "Screw"}
    purpose = _text(item.get("purpose"))
    return Path(
        name=_text(item.get("name")) or "Trajectory",
        purpose=purposes.get(purpose) or humanize(purpose),
        points=points,
        preferred=item.get("preferred") is True,
        corridor=_corridor(item.get("corridor")),
        implant=_implant(item.get("implant")),
        notes=_paragraphs(item.get("notes"), 4000),
        step=step.name,
        step_number=step.number,
    )


def _corridor(value: Any) -> str:
    if not isinstance(value, dict):
        return ""
    at_entry, at_target = _number(value.get("entry_radius_mm")), _number(value.get("target_radius_mm"))
    if value.get("shape") == "cylinder" and at_entry is not None:
        return f"Cylinder, diameter {2 * at_entry:g} mm"
    if value.get("shape") == "cone" and at_entry is not None and at_target is not None:
        return f"Cone, diameter {2 * at_entry:g} mm at entry, {2 * at_target:g} mm at target"
    return ""


def _implant(value: Any) -> str:
    if not isinstance(value, dict):
        return ""
    diameter = _millimeters(value.get("diameter_mm"))
    if value.get("kind") == "screw":
        return f"Screw {diameter} × {_millimeters(value.get('length_mm'))} mm"
    if value.get("kind") == "electrode":
        contacts = _millimeters(value.get("contacts"))
        return (
            f"Electrode, diameter {diameter} mm, {contacts} contacts of "
            f"{_millimeters(value.get('contact_length_mm'))} mm with gaps of "
            f"{_millimeters(value.get('contact_spacing_mm'))} mm"
        )
    return ""


def _operation(item: Data, step: Step, names: Mapping[str, str]) -> Operation:
    label = _text(item.get("label")) or humanize(_text(item.get("type"))) or "Operation"
    changes = [change for change in _objects(item.get("changes")) if isinstance(change.get("mesh_id"), str)]
    results = tuple(
        Value(
            label=_text(metric.get("label")) or humanize(_text(metric.get("key"))),
            kind="operation",
            number=_number(metric.get("value")),
            unit=_text(metric.get("unit"), 10),
            simulated=_simulated(metric),
            source="Model",
            step=step.name,
            step_number=step.number,
            operation=label,
            created_at=_text(item.get("at"), 40),
        )
        for metric in _objects(item.get("metrics"))
    )
    return Operation(
        label=label,
        parameters=tuple(_parameters(item.get("params"), names)),
        results=results,
        changed=tuple(
            change["mesh_id"]
            for change in changes
            if change.get("before_version_id") and change.get("after_version_id")
        ),
        created=tuple(change["mesh_id"] for change in changes if not change.get("before_version_id")),
        removed=tuple(change["mesh_id"] for change in changes if not change.get("after_version_id")),
    )


# ------------------------------------------------------------------------------- parameters

_SUFFIXES = {
    "mm": "mm",
    "cm2": "cm²",
    "ml": "mL",
    "deg": "°",
    "degrees": "°",
    "percent": "%",
    "pct": "%",
    "hu": "HU",
}
_IDENTIFIER = re.compile(r"[0-9a-f]{32}|local-.*")


def _parameters(value: Any, names: Mapping[str, str], depth: int = 0) -> list[tuple[str, str]]:
    """The settings of an operation as far as a person can read them: no points, no matrices."""
    if not isinstance(value, dict):
        return []
    found = []
    for key, item in value.items():
        words = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", str(key)).lower().split("_")
        unit = _SUFFIXES.get(words[-1], "") if len(words) > 1 else ""
        label = humanize(
            " ".join(word for word in (words[:-1] if unit else words) if word not in ("id", "ids"))
        )
        if isinstance(item, dict) and depth < 2:
            found += _parameters(item, names, depth + 1)
        elif label and (text := _parameter(item, unit, names)):
            found.append((label[:80], text))
    return found[:20]


def _parameter(value: Any, unit: str, names: Mapping[str, str]) -> str:
    if isinstance(value, bool):
        return "Yes" if value else "No"
    if (number := _number(value)) is not None:
        return amount(number, unit) if unit else f"{number:.4g}"
    if isinstance(value, str):
        if value in names:
            return names[value]
        if not value.strip() or _IDENTIFIER.fullmatch(value):
            return ""
        return humanize(value) if re.fullmatch(r"[a-z][a-z_\-]*", value) else one_line(value, 200)
    if isinstance(value, list) and value and all(isinstance(item, str) for item in value):
        return ", ".join(text for item in value[:12] if (text := _parameter(item, unit, names)))
    return ""


# --------------------------------------------------------------------- stereotactic coordinates


def _commissures(value: Any) -> tuple[Vec3, Vec3, Vec3] | None:
    if not isinstance(value, dict):
        return None
    ac, pc, midline = (_point(value.get(key)) for key in ("ac", "pc", "midline"))
    if ac is None or pc is None or midline is None or math.dist(ac, pc) < 1.0:
        return None
    return ac, pc, midline


def from_midcommissural_point(point: Vec3, commissures: tuple[Vec3, Vec3, Vec3]) -> Vec3 | None:
    """Right, anterior and superior of the middle between the commissures, in millimeters."""
    ac, pc, midline = (np.array(item) for item in commissures)
    anterior = (ac - pc) / np.linalg.norm(ac - pc)
    right = np.cross(anterior, midline - pc)
    length = float(np.linalg.norm(right))
    if length < 1e-6:
        return None  # the three points lie on a line and define no plane
    right = right / length * (1.0 if right[0] >= 0 else -1.0)
    offset = np.array(point) - (ac + pc) / 2
    x, y, z = (float(offset @ axis) for axis in (right, anterior, np.cross(right, anterior)))
    return x, y, z
