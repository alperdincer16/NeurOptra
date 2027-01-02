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
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any

import numpy as np
import numpy.typing as npt

from neuroptra.services.plans import Data, stages_of
from neuroptra.services.values import one_line, several_lines
from neuroptra.services.wording import STAGE, amount, humanize, measurement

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
    return several_lines(value, limit) if isinstance(value, str) else ""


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
    name: str = ""  # the label without what it says of a value that no longer fits
    path: str = ""  # the name of the path that this is the margin of
    critical: bool = False  # such a margin to a critical structure
    kept_label: str = ""  # what the workstation has called it, if a person gave it another name
    fits: bool | None = True  # what the step shows now. None if nothing tells

    @property
    def formatted(self) -> str:
        return amount(self.number, self.unit)

    @property
    def conflict(self) -> bool:
        """Whether it is the margin of a path that touches a structure, cuts into it or crosses it."""
        return self.kind == "clearance" and self.number is not None and self.number <= 0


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
    margins: tuple[Value, ...] = ()  # that steps with the path as it is here have kept of it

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

    @property
    def present_margins(self) -> list[Value]:
        """Without those of a path or a structure that was changed since."""
        return [margin for margin in self.margins if margin.fits is not False]


@dataclass(frozen=True, slots=True)
class Change:
    """A surface that an operation has made of another one."""

    mesh_id: str
    before: str | None  # the version. None for what the operation has created
    after: str | None  # None for what it took out of the step


@dataclass(frozen=True, slots=True)
class Operation:
    label: str
    parameters: tuple[tuple[str, str], ...]
    results: tuple[Value, ...]
    changed: tuple[str, ...]  # mesh ids
    created: tuple[str, ...]
    removed: tuple[str, ...]
    placed: tuple[tuple[str, Any], ...] = ()  # mesh ids with the transforms set by hand before it
    type: str = ""
    id: str = ""
    changes: tuple[Change, ...] = ()
    # Mesh ids with the versions that were set by hand before it. None is the reconstruction
    chosen: tuple[tuple[str, str | None], ...] = ()

    @property
    def versions(self) -> list[tuple[str, str]]:
        """Mesh ids with what was there before or after it, or was chosen by hand before it."""
        changes = [(item.mesh_id, name) for item in self.changes for name in (item.before, item.after)]
        return [(mesh_id, version) for mesh_id, version in (*self.chosen, *changes) if version]


@dataclass(frozen=True, slots=True)
class Placed:
    """A surface as a step shows it."""

    mesh_id: str
    version_id: str
    visible: bool
    scale: float  # of its volume, when it was not only moved but also resized
    moved: bool = False  # by the plan, away from where it was reconstructed
    transform: Any = None  # how, as it is stored
    folded: bool = False  # a flap that is turned back
    unfolded: str | None = None  # the version that it was cut as, unless an operation has changed it since

    @property
    def area_scale(self) -> float | None:
        """Of its area. None when it was stretched along an axis: then that depends on where it faces."""
        sizes = np.linalg.svd(_transform(self.transform)[:3, :3], compute_uv=False)
        return float(sizes[0] * sizes[1]) if np.allclose(sizes, sizes[0], rtol=1e-4) else None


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
    trajectories: list[Path] = field(default_factory=list)  # planned or changed in this step
    annotations: list[str] = field(default_factory=list)
    objects: list[Placed] = field(default_factory=list)
    shows_solid: bool = False  # of a planned implant or corridor, also of one from an earlier step
    follows: int = 0  # the number of the first step before this one that is out of date
    based_on: str = ""  # the id of the step that it was made from
    # Mesh ids with the versions that it had before anything was done in it. None if nothing tells which
    began_with: Mapping[str, str | None] = field(default_factory=dict)

    @property
    def doubt(self) -> str:
        """Why the step is out of date, if it is. The workstation counts what follows such a step as well."""
        if self.outdated:
            return "Built on an earlier state of another step. The result may no longer fit."
        if self.follows:
            return f"Built on step {self.follows}, which is out of date. The result may no longer fit."
        return ""


@dataclass(slots=True)
class PlanContent:
    steps: list[Step]
    midcommissural: tuple[Vec3, Vec3, Vec3] | None  # AC, PC and a point in the midsagittal plane
    critical: frozenset[str]  # ids of the meshes that are marked as critical

    @property
    def named(self) -> list[tuple[str, str]]:
        """Mesh ids with the versions that a step shows or began with, or that an operation names."""
        found = [(item.mesh_id, item.version_id) for step in self.steps for item in step.objects]
        found += [one for step in self.steps for item in step.operations for one in item.versions]
        began = [one for step in self.steps for one in step.began_with.items()]
        return found + [(mesh_id, version) for mesh_id, version in began if version]

    @property
    def versions(self) -> set[str]:
        return {version for _, version in self.named}

    @property
    def measurements(self) -> list[Value]:
        return [value for step in self.steps for value in step.measurements]

    @property
    def results(self) -> list[Value]:
        return [value for step in self.steps for operation in step.operations for value in operation.results]

    @property
    def trajectories(self) -> list[Path]:
        return [path for step in self.steps for path in step.trajectories]


_ORIGIN = (0.0, 0.0, 0.0)
_SHOWN = ("value", "unit", "label", "basis", "points")  # what a table shows of a measurement


def read(data: Data, cavities: Collection[str] = ()) -> PlanContent:
    """``cavities`` are the ids of the meshes that stand for what was taken out."""
    stages = stages_of(data)
    critical = frozenset(item for item in _list(data.get("critical_mesh_ids")) if isinstance(item, str))
    steps: list[Step] = []
    seen: dict[str, set[str]] = {}
    paths: list[tuple[Step, Data, tuple[Vec3, ...]]] = []
    reshaped = {
        change.get("after_version_id")
        for stage in stages
        for operation in _objects(stage.get("operations"))
        for change in _objects(operation.get("changes"))
        if change.get("before_version_id")
    }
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
            based_on=_text(next(iter(_objects([stage.get("based_on")])), {}).get("stage_id")),
            began_with=_began_with(stage, stages),
        )
        for item in _objects(stage.get("measurements")):
            if _is_new(seen, item, _SHOWN):
                step.measurements.append(_measurement(item, step, stage, critical, cavities))
        for item in _objects(stage.get("trajectories")):
            points = _points(item.get("points"))
            if len(points) < 2:
                continue
            solid = _corridor(item.get("corridor")) or _implant(item.get("implant"))
            step.shows_solid |= item.get("visible") is True and bool(solid)
            described = ("name", "purpose", "points", "preferred", "corridor", "implant", "notes")
            if _is_new(seen, item, described):
                paths.append((step, item, points))
        for item in _objects(stage.get("annotations")):
            if (text := _text(item.get("text"), 500)) and _is_new(seen, item, ("text",)):
                step.annotations.append(text)
        for item in _objects(stage.get("operations")):
            step.operations.append(_operation(item, step))
        for item in _objects(stage.get("objects")):
            mesh_id, version_id = item.get("mesh_id"), item.get("version_id")
            if isinstance(mesh_id, str) and isinstance(version_id, str):
                visible, placed = item.get("visible") is True, item.get("transform")
                scale, moved = _volume_scale(placed), _is_moved(placed)
                flap = item.get("flap") if isinstance(item.get("flap"), dict) else {}
                unfolded = None if version_id in reshaped else _text(flap.get("rest_version_id"))
                step.objects.append(
                    Placed(mesh_id, version_id, visible, scale, moved, placed, bool(flap), unfolded)
                )
        step.follows = next((earlier.number for earlier in steps if earlier.outdated), 0)
        steps.append(step)
    for step, item, points in paths:
        margins = _margins(item, steps, stages, critical)
        step.trajectories.append(_trajectory(item, points, step, margins))
    return PlanContent(steps, _commissures(data.get("acpc")), critical)


def _transform(value: Any) -> npt.NDArray[np.float64]:
    """Stored column by column, as in WebGL. What is no transform moves nothing."""
    numbers = [_number(item) for item in _list(value)]
    if len(numbers) != 16 or any(number is None for number in numbers):
        return np.eye(4)
    return np.array(numbers, dtype=np.float64).reshape(4, 4)


def _volume_scale(value: Any) -> float:
    """By how much a transform changes volumes."""
    scale = abs(float(np.linalg.det(_transform(value)[:3, :3])))
    return 1.0 if abs(scale - 1) < 1e-6 else scale


def _is_moved(value: Any, since: Any = None) -> bool:
    """Whether a transform puts an object anywhere but where it is, or anywhere but where another one did.

    The workstation asks the same.
    """
    return bool(np.abs(_transform(value) - _transform(since)).max() > 1e-6)


def placements(steps: Iterable[Step], mesh_id: str, centers: Mapping[str, Sequence[float]]) -> dict[int, str]:
    """What is done by hand to the place of a surface, by step: "moved", "resized" or both.

    A new version starts where it was made, without a transform. ``centers`` has those of the versions.
    """
    found: dict[int, str] = {}
    version, before = "", np.eye(4)
    for step in steps:
        words: set[str] = set()
        for operation in step.operations:  # one that changes the surface keeps where it was put before
            for now in (_transform(value) for owner, value in operation.placed if owner == mesh_id):
                words |= _done(before, now, centers.get(version, _ORIGIN))
                before = now
        if item := next((item for item in step.objects if item.mesh_id == mesh_id), None):
            now = _transform(item.transform)
            if any(mesh_id in operation.created for operation in step.operations):
                before = now  # the operation has put it there
            elif item.version_id != version:
                before = np.eye(4)
            words |= _done(before, now, centers.get(item.version_id, _ORIGIN))
            version, before = item.version_id, now
        if words:
            found[step.number] = " and ".join(sorted(words))
    return found


def _done(before: npt.NDArray[np.float64], now: npt.NDArray[np.float64], center: Sequence[float]) -> set[str]:
    """What is resized around its own center stays where it is, although its transform shifts it."""
    left, sizes, right = np.linalg.svd((np.linalg.pinv(before) @ now)[:3, :3])
    shift = (*center, 1.0) @ (now - before)
    moved = np.linalg.norm(shift) > 0.01 or not np.allclose(left @ right, np.eye(3), atol=1e-4)
    resized = not np.allclose(sizes, 1, atol=1e-4)
    return {word for word, done in (("moved", moved), ("resized", resized)) if done}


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
    """The step does not show what the one it was built on leads to.

    That one has since changed, moved behind it or disappeared, or work was put between the two: an
    operation, or an object that was placed by hand. Or it shows another surface by now than the step
    was made from. This is the rule of the workstation (``isOutdated`` and ``beganElsewhere`` in
    ``frontend/src/workstation/state/plan-data.ts``), which marks the same steps.
    """
    base = stages[index].get("based_on")
    if not isinstance(base, dict):
        return False
    found = (at for at, stage in enumerate(stages) if stage.get("id") == base.get("stage_id"))
    at = next(found, None)
    if at is None or at > index or stages[at].get("updated_at") != base.get("updated_at"):
        return True
    between = stages[at + 1 : index]
    if any(_list(stage.get("operations")) or _list(stage.get("adjusted")) for stage in between):
        return True
    return _began_elsewhere(stages[index], stages[at])


def _began_elsewhere(stage: Data, base: Data) -> bool:
    """The operations of a step began with another version of a structure than its base shows now.

    The surface was replaced in the case, and what was cut from the old one no longer fits the new one. The
    workstation finds that when it opens a plan, and stores it only with the next change. A version or a
    fold that was set by hand before an operation is none of these: it is set again with the step.
    """
    shown: dict[str, str] = {}
    for item in _objects(base.get("objects")):
        shown.setdefault(_text(item.get("mesh_id")), _text(item.get("version_id")))
    seen: set[str] = set()
    for operation in _objects(stage.get("operations")):
        for state in _objects(operation.get("hand")):
            if state.get("version_id") or state.get("reconstruction") or state.get("fold"):
                seen.add(_text(state.get("mesh_id")))
        for change in _objects(operation.get("changes")):
            mesh_id, before = _text(change.get("mesh_id")), _text(change.get("before_version_id"))
            if mesh_id not in seen and before and shown.get(mesh_id, before) != before:
                return True
            seen.add(mesh_id)
    return False


def _began_with(stage: Data, stages: list[Data]) -> dict[str, str | None]:
    """The version of each mesh that a step had before anything was done in it: what the step shows that it
    was made from. Where that has changed since, it is what the operations began with, and for the rest what
    the step shows. None for a version that was exchanged by hand in a plan of an older version of the
    workstation: nothing tells what it was.

    The workstation does the same (``versionsAtStart`` in ``frontend/src/workstation/state/tissue.ts``).
    """
    made_from = next(iter(_objects([stage.get("based_on")])), {})
    at = made_from.get("stage_id"), made_from.get("updated_at")
    base = next((one for one in stages if made_from and (one.get("id"), one.get("updated_at")) == at), None)
    began: dict[str, str | None] = {
        _text(item.get("mesh_id")): _text(item.get("version_id"))
        for item in _objects((base or stage).get("objects"))
    }
    first: dict[str, str | None] = {}  # None for such an exchange, and no version for what was created
    for operation in _objects(stage.get("operations")):
        for mark in _objects(operation.get("hand")):
            if mark.get("version_id") or mark.get("reconstruction"):
                first.setdefault(_text(mark.get("mesh_id")), _text(mark.get("before_version_id")) or None)
        for change in _objects(operation.get("changes")):
            first.setdefault(_text(change.get("mesh_id")), _text(change.get("before_version_id")))
    for mark in _objects(stage.get("adjusted")):
        if mark.get("version") or mark.get("reset"):
            first.setdefault(_text(mark.get("mesh_id")), _text(mark.get("before_version_id")) or None)
    for mesh_id, version in first.items():
        if version == "":
            began.pop(mesh_id, None)
        elif version or not base:
            began[mesh_id] = version
    return began


def _simulated(item: Data) -> bool:
    return item.get("basis") != "original"


def _has_shape(path: Data, shape: Any) -> bool:
    """Whether a path is still as it was when a margin of it was kept."""
    parts = ("points", "corridor", "implant")
    return isinstance(shape, dict) and all(shape.get(part) == path.get(part) for part in parts)


def _measured_on(item: Data, stage: Data) -> list[Data]:
    """The surfaces a value was taken on, as the step shows them. One that it does not show is left out."""
    shown = {_text(placed.get("version_id")): placed for placed in _objects(stage.get("objects"))}
    versions = map(_text, _list(item.get("mesh_version_ids")))
    return [shown[version] for version in versions if version in shown]


def _moved_since(item: Data, surfaces: list[Data], original: bool) -> bool | None:
    """Whether surfaces lie elsewhere than when a value was taken on them. None if nothing tells.

    Older plans do not say where they lay. What was taken on the original anatomy was taken where that was
    reconstructed. Anything else can have been taken before a surface was moved, or after that.
    """
    now, then = [placed.get("transform") for placed in surfaces], _list(item.get("mesh_transforms"))
    if len(then) == len(now):
        return any(_is_moved(place, before) for place, before in zip(now, then, strict=True))
    if not any(map(_is_moved, now)):
        return False
    return True if original else None


def _cover_since(item: Data, stage: Data, cavities: Collection[str]) -> tuple[bool | None, str]:
    """What has become of the structures that could be in the way when an exposure was measured.

    Hidden ones counted as removed, and a cavity is in the way of nothing.
    """
    if not isinstance(around := item.get("in_the_way"), dict):
        return True, ""
    versions, surfaces = _list(around.get("mesh_version_ids")), _measured_on(around, stage)
    if len(surfaces) < len(versions):
        return False, "has changed"
    if (moved := _moved_since(around, surfaces, not _simulated(item))) is not False:
        return (False if moved else None), "has been moved"
    if any(placed.get("visible") is not True for placed in surfaces):
        return False, "was hidden"
    known = (*versions, *_list(item.get("mesh_version_ids")))
    for placed in _objects(stage.get("objects")):
        new = placed.get("version_id") not in known and placed.get("mesh_id") not in cavities
        if new and placed.get("visible") is True:
            return False, "was shown"
    return True, ""


def _since(item: Data, stage: Data, cavities: Collection[str]) -> tuple[bool | None, str]:
    """Whether the step still shows what a value was taken on, and otherwise what has happened to that.

    The workstation says so beside the path and the measurement, where a table has only the number. The
    margin of a path comes with the shape that the path had (``marginAsKept`` in
    ``frontend/src/workstation/state/margins.ts``), every value on the model with the surfaces it was taken
    on, and an exposure with those that can be in the way. The rule is ``changedSince`` in ``kept.ts``.
    """
    if isinstance(path_id := item.get("trajectory_id"), str):
        found = (path for path in _objects(stage.get("trajectories")) if path.get("id") == path_id)
        path = next(found, None)
        if path is None:
            return False, "the path was deleted"
        if not _has_shape(path, item.get("trajectory_shape")):
            return False, "the path has changed"
    if _list(item.get("mesh_version_ids")) and not isinstance(stage.get("objects"), list):
        return None, ""  # a plan from elsewhere that does not list what the step shows
    versions, surfaces = _list(item.get("mesh_version_ids")), _measured_on(item, stage)
    what = "a structure" if len(versions) > 1 else "the structure"
    if len(surfaces) < len(versions):
        return False, f"{what} has changed"
    if (moved := _moved_since(item, surfaces, not _simulated(item))) is not False:
        return (False if moved else None), f"{what} has been moved"
    fits, cover = _cover_since(item, stage, cavities)
    return fits, cover and f"a structure that can be in the way {cover}"


def _doubt(fits: bool | None, reason: str) -> str:
    """What a table adds to the name of a value that is not, or may not be, that of what the step shows."""
    if not reason:
        return ""
    return f" (may be out of date: {reason})" if fits is None else f" (out of date: {reason} since)"


def _margins(
    path: Data, steps: list[Step], stages: list[Data], critical: Collection[str]
) -> tuple[Value, ...]:
    """The margins that steps have kept of a path, as far as they show it as it is here. Each once."""
    found = []
    seen: dict[str, set[str]] = {}
    for step, stage in zip(steps, stages, strict=True):
        shown = [item for item in _objects(stage.get("trajectories")) if item.get("id") == path.get("id")]
        if not shown or not _has_shape(path, shown[0]):
            continue
        for item in _objects(stage.get("measurements")):
            if item.get("type") == "clearance" and item.get("trajectory_id") == path.get("id"):
                margin = _measurement(item, step, stage, critical)
                if _is_new(seen, item | {"fits": margin.fits}, (*_SHOWN, "fits")):
                    found.append(margin)
    return tuple(found)


def _measurement(
    item: Data, step: Step, stage: Data, critical: Collection[str], cavities: Collection[str] = ()
) -> Value:
    kind = _text(item.get("type"))
    label, kept_label = _text(item.get("label")), _text(item.get("kept_label"))
    on_images = item.get("source") == "image"
    fits, reason = (True, "") if on_images else _since(item, stage, cavities)
    margin = kind == "clearance" and isinstance(item.get("trajectory_id"), str)
    paths = {_text(path.get("id")): _text(path.get("name")) for path in _objects(stage.get("trajectories"))}
    # A fiber tract is always critical. It has no surface, so its margin names none
    versions = tuple(_text(entry) for entry in _list(item.get("mesh_version_ids")))
    to = {_text(item.get("structure_id")), *(_text(on.get("mesh_id")) for on in _measured_on(item, stage))}
    name = label or measurement(kind) or "Measurement"
    return Value(
        label=name + _doubt(fits, reason),
        kind=kind,
        number=_number(item.get("value")),
        unit=_text(item.get("unit"), 10),
        simulated=_simulated(item),
        source="Images" if on_images else "Model",
        step=step.name,
        step_number=step.number,
        points=_points(item.get("points")),
        mesh_version_ids=versions,
        created_at=_text(item.get("created_at"), 40),
        name=name,
        path=paths.get(_text(item.get("trajectory_id")), "") if margin else "",
        critical=margin and (not versions or not to.isdisjoint(critical)),
        kept_label=kept_label if kept_label != label else "",
        fits=fits,
    )


def _millimeters(value: Any) -> str:
    number = _number(value)
    return "?" if number is None else f"{number:g}"


def _trajectory(item: Data, points: tuple[Vec3, ...], step: Step, margins: tuple[Value, ...]) -> Path:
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
        margins=margins,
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


def _operation(item: Data, step: Step) -> Operation:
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
        parameters=tuple(_parameters(item.get("params"), label)),
        results=results,
        changed=tuple(
            change["mesh_id"]
            for change in changes
            if change.get("before_version_id") and change.get("after_version_id")
        ),
        created=tuple(change["mesh_id"] for change in changes if not change.get("before_version_id")),
        removed=tuple(change["mesh_id"] for change in changes if not change.get("after_version_id")),
        chosen=tuple(
            (str(mark.get("mesh_id")), _text(mark.get("version_id")) or None)
            for mark in _objects(item.get("hand"))
            if mark.get("reconstruction") is True or mark.get("version_id")
        ),
        placed=tuple(
            (str(mark.get("mesh_id")), mark["transform"])
            for mark in _objects(item.get("hand"))
            if "transform" in mark
        ),
        type=_text(item.get("type")),
        id=_text(item.get("id")),
        changes=tuple(
            Change(
                change["mesh_id"],
                _text(change.get("before_version_id")) or None,
                _text(change.get("after_version_id")) or None,
            )
            for change in changes
        ),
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

# The settings of the operations in the words of the workstation. Others keep their own name.
_LABELS = {
    "kind": "Type",
    "width_mm": "Width of the cut",
    "spread_mm": "Held open by",
    "angle_deg": "Turned back by",
    "bend_mm": "Bend radius at the base",
    "layer_mm": "Superficial layer",
    "kerf_mm": "Saw kerf",
    "burr_holes": "Burr holes",
    "burr_diameter_mm": "Burr hole diameter",
    "max_depth_mm": "Deepest cut",
    "flap": "Bone flap",
    "channel_mm": "Slit before retraction",
    "influence": "Reach of the displacement",
    "open_deg": "Opened by",
    "rim_mm": "Remaining rim",
}
_WORDS = {"lift": "Lifted", "remove": "Taken away", "in-place": "Left in place"}
# Of interest to the workstation only: how to repeat the operation and where to show its result.
# The structures it worked on are listed with what it changed.
_TECHNICAL = {
    *("label", "closed", "cut_before", "strokes", "around", "resumed", "lift_mm"),
    *("mesh_id", "other_id", "targets", "layers", "follow"),
}
# Settings that had no effect because of the choice made for another one
_WITHOUT_EFFECT: dict[tuple[str, Any], set[str]] = {
    ("flap", False): {"flap", "angle_deg", "bend_mm"},
    ("flap", True): {"flap", "spread_mm"},  # the name of the operation says so; the flap leaves the opening
    ("technique", "submuscular"): {"layer_mm"},
    ("method", "corticectomy"): {"channel_mm", "influence"},
    ("method", "complete"): {"rim_mm"},
    ("method", "exposed"): {"rim_mm"},
    ("kind", "remove"): {"kind", "angle_deg", "bend_mm"},  # an excision, as its name says
    ("kind", "laminectomy"): {"side", "open_deg"},
    ("kind", "hemilaminectomy"): {"open_deg"},
    ("kind", "laminotomy"): {"open_deg"},
    ("kind", "facetectomy"): {"open_deg"},
}


def _parameters(value: Any, operation: str, depth: int = 0) -> list[tuple[str, str]]:
    """The settings of an operation as far as a person can read them: no points, no matrices."""
    if not isinstance(value, dict):
        return []
    settings = {re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", str(key)).lower(): item for key, item in value.items()}
    ignored = set(_TECHNICAL)
    for key, item in settings.items():
        if isinstance(item, (str, bool)):
            ignored |= _WITHOUT_EFFECT.get((key, item), set())
    if settings.get("burr_holes") == []:
        ignored |= {"burr_holes", "burr_diameter_mm"}
    if not settings.get("spread_mm"):  # only as wide as the blade has cut
        ignored.add("spread_mm")
    found = _diameters(settings)
    for key, item in settings.items():
        if key in ignored or key in ("entry_radius_mm", "target_radius_mm"):
            continue
        if isinstance(item, dict) and depth < 2:
            found += _parameters(item, operation, depth + 1)
            continue
        words = key.split("_")
        unit = _SUFFIXES.get(words[-1], "") if len(words) > 1 else ""
        label = _LABELS.get(key) or humanize(" ".join(words[:-1] if unit else words))
        text = _setting(key, item, unit)
        # "Debulk tumor" needs no "Method: Debulk"
        if label and text and not (isinstance(item, str) and text.lower() in operation.lower()):
            found.append((label[:80], text))
    return found[:20]


def _diameters(settings: Data) -> list[tuple[str, str]]:
    """A corridor is stored with its radii, but people name a retractor by its diameter."""
    entry, target = (_number(settings.get(f"{end}_radius_mm")) for end in ("entry", "target"))
    if entry is None or target is None:
        return []
    if entry == target:
        return [("Diameter", _chosen(2 * entry, "mm"))]
    ends = (("Diameter at entry", entry), ("Diameter at target", target))
    return [(label, _chosen(2 * radius, "mm")) for label, radius in ends]


def _chosen(number: float, unit: str) -> str:
    """A setting. People chose a round number, so it is not shown with the digits of a result."""
    return f"{round(number, 2):g}{'' if unit == '°' else ' '}{unit}".rstrip()


def _setting(key: str, value: Any, unit: str) -> str:
    if key == "burr_holes" and isinstance(value, list):
        return str(len(value))
    if key == "influence" and (number := _number(value)) is not None:
        return f"{number:g} corridor radii"
    if key == "size" and (size := _point(value)) is not None:  # of the block of bone that is removed
        return " × ".join(f"{part:.0f}" for part in size) + " mm (width × depth × height)"
    return _parameter(value, unit)


def _parameter(value: Any, unit: str) -> str:
    if isinstance(value, bool):
        return "Yes" if value else "No"
    if (number := _number(value)) is not None:
        return _chosen(number, unit)
    if isinstance(value, str):
        if not value.strip() or _IDENTIFIER.fullmatch(value):
            return ""
        if value in _WORDS:
            return _WORDS[value]
        return humanize(value) if re.fullmatch(r"[a-z][a-z_\-]*", value) else one_line(value, 200)
    if isinstance(value, list) and value and all(isinstance(item, str) for item in value):
        texts = [text for item in value if (text := _parameter(item, unit))]
        return ", ".join(texts[:12]) + (f" and {len(texts) - 12} more" if len(texts) > 12 else "")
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
