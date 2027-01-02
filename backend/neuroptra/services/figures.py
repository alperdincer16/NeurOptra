"""The figures of a plan besides its measurements: paths, surfaces and how much of each tumor is left.

The report and the table (services/exports.py) take the resections from here, so that both say the same.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Collection, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from itertools import product
from typing import Any

from sqlalchemy import select

from neuroptra.db import Session
from neuroptra.models import Case, Mesh, MeshVersion
from neuroptra.services import builds, surfaces, tissue
from neuroptra.services.plan_content import Operation, Placed, PlanContent, Step, Vec3
from neuroptra.services.provenance import source_of, trace
from neuroptra.services.tissue import Piece, Tissue
from neuroptra.services.wording import ANATOMY, FROM_ESTIMATE, VERSION_KIND, amount

TWICE = "can count parts of it twice"  # said of a volume
RESIZED = "in its size before it was resized by hand"  # the same
NOT_COUNTED = "model of a simulated surface, not counted as a tumor"  # the same
_PLANES = ("sagittal", "coronal", "axial")
_IN_SCAN = re.compile(r"[\d.]+% (?:larger|smaller) than in the scan")  # from the words of masks.size_note


def about_sizes(db: Session, case: Case, ids: Collection[str]) -> tuple[dict[str, str], set[str]]:
    """What the volumes of these versions do not tell: how much a registration has changed the size of the
    series behind a version, and the surfaces whose parts share a space that could not be measured."""
    of = MeshVersion
    query = select(of.id, of.mesh_id, of.parent_version_id, of.kind, of.quality).where(of.case_id == case.id)
    versions = {row.id: row for row in db.execute(query)}  # a step can rest on hundreds of others
    resized, doubled = {}, set()
    for version in (versions[key] for key in ids if key in versions):
        if said := _IN_SCAN.search(" ".join(surfaces.size_notes(version, versions.get))):
            resized[version.id] = said.group(0)
        if version.quality.get("overlap_mm3", 0.0) is None:
            doubled.add(version.mesh_id)
    return resized, doubled


def as_cut(item: Placed, sizes: Mapping[str, float | None]) -> tuple[float | None, str]:
    """The volume or the area of a surface and, for a folded flap, what it is the size of. A fold changes
    both, so the flap has those that it was cut with, as in the workstation."""
    if item.folded and item.unfolded in sizes:
        return sizes[item.unfolded], "before folding"
    return sizes.get(item.version_id), "as folded" if item.folded else ""


def without_volume(quality: Mapping[str, Any]) -> str:
    """Why a surface has no volume. A closed one has none either where its parts share edges."""
    if quality.get("boundary_edges") != 0:
        return "open surface"
    return "no volume, parts share edges" if quality.get("non_manifold_edges") else "no volume"


@dataclass(frozen=True, slots=True)
class Resection:
    """How much of a tumor is left, or of several that one surface holds together. What the plan starts with
    comes from the images, unless it was resized or cut before the first step shows it. The rest is
    simulated."""

    name: str
    original_ml: float
    residual_ml: float | None  # None if nothing tells. Then ``unknown`` says why
    doubled: bool = False  # whether these can count parts of it twice
    resized: bool = False  # by hand, which these volumes leave out
    tumors: tuple[str, ...] = ()  # mesh ids: two tumors can have the same name
    simulated: bool = False  # what the plan starts with
    unknown: str = ""

    @property
    def share(self) -> float | None:
        """Of the volume that is gone. What merging and moving rounds off the corners is not."""
        if self.residual_ml is None:
            return None
        share = min(1.0, max(0.0, 1 - self.residual_ml / self.original_ml))
        return 0.0 if share < 1e-5 else share

    @property
    def extent(self) -> str:
        """Rounded, but "100%" only when nothing is left and "0%" only when nothing is gone."""
        if (share := self.share) is None:
            return "–"
        percent = round(share * 100)
        if percent == 100 and self.residual_ml:
            return "> 99%"
        if percent == 0 and share > 0:
            return "< 1%"
        return f"{percent}%"

    @property
    def percent(self) -> float | None:
        """The same as a number. It is not 100, either, while something is left."""
        if (share := self.share) is None:
            return None
        return min(100 * share, 99.9999) if self.residual_ml else 100 * share

    @property
    def outcome(self) -> str:
        return "extent of resection not known" if self.unknown else f"{self.extent} resected, simulated"

    @property
    def volumes(self) -> str:
        said = "".join(f", {remark}" for remark in self.remarks)
        start = "at the start, simulated" if self.simulated else "originally"
        start = f"{amount(self.original_ml, 'mL')} {start}"
        if self.residual_ml is None:
            return f"{start}{said}, what is left is not known: {self.unknown}"
        return f"{start}, {amount(self.residual_ml, 'mL')} left{said}"

    @property
    def remarks(self) -> list[str]:
        """What to know about the volumes."""
        return [*([RESIZED] if self.resized else []), *([TWICE] if self.doubled else [])]


# Why nothing tells how much of a tumor is left
UNRECORDED = "the surface was stored before NeurOptra recorded what it is made of"
UNMARKED = "it was not marked as a tumor when it was operated on"
JOINED = "another structure was joined with it"
SIZES = "parts that overlap or have different sizes were joined"
SHOWN_TWICE = "part of it is shown twice"
MISSING = "some of it is in no structure of the step, and no operation up to this step has taken it out"
OPEN = "its surface is open, which encloses no volume"


@dataclass(frozen=True, slots=True)
class _Part:
    """A surface in a step that has tissue of tumors."""

    item: Placed
    tumors: tuple[str, ...]  # mesh ids
    scale: float | None  # how much larger its volume is than it was reconstructed
    doubt: str  # why it does not tell how much of it is left of them
    pieces: tuple[Piece, ...] = ()  # which parts of them it has, see ``Tissue``


def _is_tumor(mesh: Mesh) -> bool:
    return _is_real(mesh) and "tumor" in mesh.structure


def _is_real(mesh: Mesh) -> bool:
    """Reconstructed or imported, and not made by a plan."""
    return mesh.origin != "simulation" or builds.was_built(mesh)


def _pieces(known: Tissue, mesh: Mesh | None) -> tuple[Piece, ...]:
    """What was never divided has all of its own structure, and of the tumors in it."""
    own = (mesh.id,) if mesh is not None and _is_real(mesh) else ()
    return known.pieces or tuple((name,) for name in dict.fromkeys((*own, *known.tumors)))


_UNSURE = "?"  # begins the name of a side when nobody knows the others: more of it can be somewhere else


def _as_all(piece: Piece) -> Piece:
    """The same as if that was all of it."""
    at = next((at for at, side in enumerate(piece) if side.startswith(_UNSURE)), len(piece))
    return piece[:at]


Held = Callable[[str, str], tuple[Piece, ...]]


def _held_before(
    content: PlanContent, meshes: Mapping[str, Mesh], recorded: Mapping[str, Tissue | None]
) -> Held:
    """The parts of tumors that a version of a mesh has. One that was stored before there were records has
    what the operations of the plan tell: what was there before, on a side of its own when that was divided,
    and everything that was merged. Where no operation tells how it was made, because that step was deleted,
    it can have its own tumor, the one that it is a part or a copy of, and what was ever merged into that
    structure. Nothing tells whether that is all of it then."""
    operations = [operation for step in content.steps for operation in step.operations]
    tumors = {name for name, mesh in meshes.items() if _is_tumor(mesh)}
    can: dict[str, set[str]] = {}

    def of(mesh_id: str) -> set[str]:
        if mesh_id not in can:
            can[mesh_id] = set()
            mesh = meshes.get(mesh_id)
            if mesh_id in tumors:
                can[mesh_id].add(mesh_id)
            elif mesh is not None and not _is_real(mesh) and "tumor" in mesh.structure:
                can[mesh_id] |= of(mesh.parent_mesh_id or "")
        return can[mesh_id]

    for operation in operations:
        if operation.type == "merge":
            gone = set[str]().union(*map(of, operation.removed))
            for mesh_id in operation.changed:
                of(mesh_id).update(gone)
    makers: dict[str, tuple[Operation, int]] = {}
    for operation in operations:
        for number, change in enumerate(operation.changes):
            if change.after:
                makers.setdefault(change.after, (operation, number))
    held: dict[str, tuple[Piece, ...]] = {}

    def before(mesh_id: str, version_id: str) -> tuple[Piece, ...]:
        if version_id in held:
            return held[version_id]

        def unsure(names: Iterable[str]) -> list[Piece]:
            return [(name, f"{_UNSURE}{version_id}.0") for name in sorted(names)]

        # Operations can lead back to it, because equal surfaces are stored once
        held[version_id] = tuple(unsure(of(mesh_id)))
        # A reconstruction needs no record. Of a structure that the case has lost nothing is known
        own = Tissue(tumors=(mesh_id,) if mesh_id in tumors else ()) if mesh_id in meshes else None
        known = recorded.get(version_id, own)
        if known is not None:
            pieces = list(_pieces(known, meshes.get(mesh_id)))
        elif version_id in makers:
            operation, number = makers[version_id]
            left = [change for change in operation.changes if change.after]
            of_all = {"merge": operation.changes, "separate": left}
            made_from = of_all.get(operation.type, [operation.changes[number]])
            pieces = [piece for c in made_from if c.before for piece in before(c.mesh_id, c.before)]
            if operation.type == "separate":
                side = tissue.side_of(operation.id, number, len(left))
                pieces = [(*piece, side) for piece in pieces]
            elif operation.type == "optimize":
                # What was united with it in the panel has stayed in the step. Nothing but the name of the
                # operation tells what that was
                for other in meshes.values():
                    if operation.label.startswith(f"Unite {other.name} with "):
                        pieces += unsure(of(other.id))
        else:
            return held[version_id]
        held[version_id] = tuple(piece for piece in pieces if piece[0] in tumors)
        return held[version_id]

    return before


def _parts(
    step: Step,
    meshes: Mapping[str, Mesh],
    recorded: Mapping[str, Tissue | None],
    has: Held,
) -> list[_Part]:
    """The surfaces of a step that have tissue of tumors. What a plan has separated from them counts as taken
    out when it is hidden."""
    found = []
    for item in step.objects:
        mesh = meshes.get(item.mesh_id)
        if mesh is None or not (item.visible or _is_real(mesh)):
            continue
        own = (mesh.id,) if _is_tumor(mesh) else ()
        known = recorded.get(item.version_id, Tissue(tumors=own))
        if known is None:
            names = dict.fromkeys(name for name, *_ in has(mesh.id, item.version_id))
            part = _Part(item, tuple(names), None, UNRECORDED)
        else:
            pieces = _pieces(known, mesh)
            # What was separated from a structure before that was marked as a tumor does not say so
            marked = [*own, *(name for name, *_ in pieces if name in meshes and _is_tumor(meshes[name]))]
            doubt = JOINED if known.other else SIZES if known.scale is None else ""
            if not set(marked).issubset(known.tumors):
                doubt = UNMARKED
            part = _Part(item, tuple(dict.fromkeys((*marked, *known.tumors))), known.scale, doubt, pieces)
        if part.tumors:
            found.append(part)
    return found


def _is_twice(parts: Iterable[_Part], tumors: Collection[str]) -> bool:
    """Whether there is a part beside the whole that it was separated from, or a tumor beside the one that it
    was merged into."""
    return not tissue.are_apart([[piece for piece in part.pieces if piece[0] in tumors] for part in parts])


def _taken_out(
    content: PlanContent, meshes: Mapping[str, Mesh], has: Held, known: Collection[Piece]
) -> list[set[Piece]]:
    """What the operations have taken out by the end of each step. Those of the steps before it count, and of
    the steps that it was made from, wherever these are now. An operation takes out what the surfaces had that
    it removed, but not what another surface of its step has then. A merge takes out nothing.

    A surface can have been exchanged by hand after the operation, or used up by a later one. So those count
    that the step has at its end and those that it had at its start. Where nothing tells what these were,
    nothing tells what was taken out, either."""
    named = [(item.mesh_id, item.version_id) for step in content.steps for item in step.objects]
    named += [version for step in content.steps for item in step.operations for version in item.versions]
    holders = {name for name, version in named if has(name, version)}
    there = {step.id for step in content.steps}
    taken: dict[str, set[Piece]] = {}
    for step in content.steps:
        out = taken.setdefault(step.id, set())
        shown: dict[str, str | None] = {item.mesh_id: item.version_id for item in step.objects}
        began = dict(step.began_with)
        for operation in step.operations:
            for name, version in operation.chosen:
                if version := version or (meshes[name].current_version_id if name in meshes else None):
                    shown[name] = began[name] = version
            for state, change in product((shown, began), operation.changes):
                if change.after:
                    state[change.mesh_id] = change.after
                else:
                    state.pop(change.mesh_id, None)
            unknown = {name for name, version in began.items() if version is None}
            if step.based_on in there:
                unknown &= holders  # what never has tissue of a tumor in the plan had none then, either
            if operation.type == "merge" or unknown:
                continue
            both = {(name, version) for name, version in (*shown.items(), *began.items()) if version}
            beside = [piece for name, version in both for piece in has(name, version)]
            removed = [change for change in operation.changes if change.before and not change.after]
            gone = {piece for change in removed for piece in has(change.mesh_id, change.before)}
            parts = {one for one in known if any(one[: len(piece)] == piece for piece in gone)}
            out.update(one for one in parts if tissue.are_apart([[one], beside]))
    made_from = {step.id: step.based_on for step in content.steps}
    by_step = []
    for number, step in enumerate(content.steps, 1):
        counted, line = {one.id for one in content.steps[:number]}, [step.id]
        while (one := made_from.get(line[-1])) in made_from and one not in line:
            line.append(one)
        by_step.append(set[Piece]().union(*(taken[one] for one in counted.union(line))))
    return by_step


def _together(sets: Iterable[Collection[str]]) -> list[set[str]]:
    """Joins the sets that have a member in common."""
    groups: list[set[str]] = []
    for members in sets:
        touched = [group for group in groups if not group.isdisjoint(members)]
        groups = [group for group in groups if group not in touched]
        groups.append(set(members).union(*touched))
    return groups


def resections(
    content: PlanContent,
    meshes: Sequence[Mesh],
    volumes: Mapping[str, float | None],
    doubled: Collection[str],
    simulated: Collection[str],
    recorded: Mapping[str, Tissue | None],
) -> tuple[list[list[Resection]], list[tuple[str, str]], list[str]]:
    """What each step leaves of the tumors that the first one shows. ``simulated`` are the versions that do
    not show the anatomy in the images, ``recorded`` what those of a plan say of the tumors: all of its
    ``versions``.

    Every surface with tissue of a tumor counts, in the size that was reconstructed: a tumor that somebody has
    made smaller by hand is not resected. Tumors that one surface holds together cannot be told apart, so
    they are one. All of a tumor has to be in a surface of the step, shown or hidden, or an operation of the
    plan has taken out the surface that had it. Otherwise nothing tells how much is left. The names are those
    of the tumors of which that is so, with the reason. The last are the ids of tumors that steps show and
    that do not count, because they were built from a simulated surface.

    This is the rule of the workstation (``tumorsLeft`` in ``frontend/src/workstation/state/tissue.ts``).
    """
    if not content.steps:
        return [], [], []
    by_id = {mesh.id: mesh for mesh in meshes}
    has = _held_before(content, by_id, recorded)
    inside = [
        {piece for item in step.objects for piece in has(item.mesh_id, item.version_id)}
        for step in content.steps
    ]
    known = set[Piece]().union(*inside)
    for operation in (operation for step in content.steps for operation in step.operations):
        known.update(*(has(mesh_id, version) for mesh_id, version in operation.versions))
    taken = _taken_out(content, by_id, has, known)
    shown = [_parts(step, by_id, recorded, has) for step in content.steps]
    first = shown[0]
    named = dict.fromkeys(name for part in first for name in part.tumors)
    tumors = [name for name in named if name in by_id and _is_tumor(by_id[name])]
    # A model of what a step has left of a tumor is no second one. It counts where the plan starts with such
    # models alone.
    tumors = [name for name in tumors if by_id[name].origin != "simulation"] or tumors
    visible = {item.mesh_id for step in content.steps for item in step.objects if item.visible}
    models = [mesh.id for mesh in meshes if mesh.origin == "simulation" and _is_tumor(mesh)]
    left_out = [name for name in models if name in visible and tumors and name not in tumors]
    result: list[list[Resection]] = []
    unknown: list[tuple[str, str]] = []
    for parts, pieces, gone in zip(shown, inside, taken, strict=True):
        there = gone | pieces
        rows: list[Resection] = []
        held = [set(part.tumors).intersection(tumors) for part in (*first, *parts)]
        for group in _together([*([name] for name in tumors), *filter(None, held)]):
            members = tuple(name for name in tumors if name in group)
            start, left = (
                [part for part in some if not group.isdisjoint(part.tumors)] for some in (first, parts)
            )
            # An open surface has no volume. That is told of a tumor of which a step has taken something
            first_shown, now_shown = ({part.item.version_id for part in some} for some in (start, left))
            open_ = {version for version in first_shown | now_shown if volumes.get(version) is None}
            if open_ and first_shown == now_shown:
                continue

            def doubt(part: _Part) -> str:
                # What the first step does not show as a tumor is other tissue
                return part.doubt or ("" if set(part.tumors).issubset(tumors) else JOINED)

            def volume(some: Iterable[_Part]) -> float:
                return sum((volumes[part.item.version_id] or 0.0) / (part.scale or 1.0) for part in some)

            twice = [_is_twice(some, group) for some in (start, left)]
            name = _listed([by_id[member].name for member in members])
            reason = next(filter(None, map(doubt, (*left, *start))), "")
            if not reason and any(twice):
                reason = SHOWN_TWICE
            if not reason:
                began = [piece for part in start for piece in part.pieces if piece[0] in group]
                lost = [piece for piece in began if not tissue.is_there(piece, there, known)]
                if lost:
                    possible = {_as_all(piece) for piece in there}
                    unsure = all(tissue.is_there(piece, possible, known) for piece in lost)
                    reason = UNRECORDED if unsure else MISSING
            reason = reason or (OPEN if open_ else "")
            if reason:
                unknown.append((name, reason))
            original = volume(start)
            if (
                not original
                or open_ & first_shown
                or twice[0]
                or any(doubt(part) in (JOINED, SIZES) for part in start)
            ):
                continue
            scales = [*(part.scale or 1.0 for part in (*start, *left)), *(part.item.scale for part in left)]
            rows.append(
                Resection(
                    name,
                    original,
                    None if reason else volume(left),
                    any(part.item.mesh_id in doubled for part in (*start, *left)),
                    any(scale != 1.0 for scale in scales),
                    members,
                    any(part.item.version_id in simulated for part in start),
                    reason,
                )
            )
        result.append(sorted(rows, key=lambda row: tumors.index(row.tumors[0])))
    return result, list(dict.fromkeys(unknown)), left_out


def _listed(names: Sequence[str]) -> str:
    return " and ".join([", ".join(names[:-1]), names[-1]] if len(names) > 1 else names)


def changed(now: list[Resection], before: list[Resection]) -> list[Resection]:
    """The rows that a step has changed. Tumors that it has joined are compared with what was left of each."""
    told = []
    for item in now:
        if item.residual_ml is None:
            if not any(row.unknown and row.tumors == item.tumors for row in before):
                told.append(item)
            continue
        known = [row for row in before if not set(row.tumors).isdisjoint(item.tumors)]
        left = [row.residual_ml for row in known if row.residual_ml is not None]
        same = len(left) == len(known) and {name for row in known for name in row.tumors} == set(item.tumors)
        is_known_again = any(row.unknown for row in known)
        # A figure that other tumors share does not hold for these, unless nothing was missing of them
        is_apart = not same and any(abs((row.residual_ml or 0.0) - row.original_ml) > 5e-4 for row in known)
        was = sum(left) if same else item.original_ml
        if is_known_again or is_apart or abs(item.residual_ml - was) > 5e-4:
            told.append(item)
    return told


@dataclass(frozen=True, slots=True)
class Figure:
    """A row of the table, as far as it has a column for it."""

    step: Step
    kind: str
    label: str
    type: str
    value: float | None
    unit: str
    anatomy: str = ""
    structure: str = ""
    points: Sequence[Vec3] = ()
    path: str = ""
    surface: str = ""
    source: str = ""


def of_plan(db: Session, case: Case, content: PlanContent) -> list[Figure]:
    query = select(Mesh).where(Mesh.case_id == case.id).order_by(Mesh.created_at, Mesh.id)
    meshes = list(db.scalars(query))
    shown = {item.version_id for step in content.steps for item in step.objects}
    resized, doubled = about_sizes(db, case, shown)
    left, left_out = _what_is_left(db, case, content, meshes, doubled)
    return [
        *_of_paths(content),
        *_of_resections(content, left),
        *_of_surfaces(db, case, content, {mesh.id: mesh for mesh in meshes}, resized, doubled, left_out),
    ]


def _of_paths(content: PlanContent) -> Iterator[Figure]:
    for step in content.steps:
        for path in step.trajectories:
            name, length = path.name, path.length_mm
            yield Figure(
                step, "Path", f"{name}: Length", "Length", length, "mm", points=path.points, path=name
            )
            for plane, angle in zip(_PLANES, path.angles or (), strict=False):
                label = f"{name}: Angle to the {plane} plane"
                yield Figure(step, "Path", label, "Angle", angle, "°", path=name)


def _what_is_left(
    db: Session, case: Case, content: PlanContent, meshes: Sequence[Mesh], doubled: Collection[str]
) -> tuple[list[list[Resection]], list[str]]:
    """Of each tumor after each step, and the models that do not count as one."""
    of = MeshVersion
    versions = db.execute(select(of.id, of.volume_ml, of.kind).where(of.case_id == case.id)).all()
    made = {row.id for row in versions if row.kind == "simulated"}
    volumes = {row.id: row.volume_ml for row in versions}
    recorded = tissue.recorded(db, case, content.versions)
    after, _, left_out = resections(content, meshes, volumes, doubled, made, recorded)
    return after, left_out


def _of_resections(content: PlanContent, after: Sequence[list[Resection]]) -> Iterator[Figure]:
    """What is left of each tumor after a step that takes something of it, and of all after the first one."""
    # Like everywhere else, a structure that was moved is no longer the one in the images. That somebody has
    # resized it is left out of these volumes
    begin = content.steps[0].objects if content.steps else []
    moved = {item.mesh_id for item in begin if item.moved and item.scale == 1.0}
    is_first = True  # where all tumors are told, also those that are left as they were
    for step, now, before in zip(content.steps, after, [[], *after], strict=False):
        told = changed(now, before)
        for item in now if told and is_first else told:
            unreal = item.simulated or not moved.isdisjoint(item.tumors)
            doubt = [f"not known: {item.unknown}"] if item.unknown else []
            for words, type_, value, unit, simulated, remarks in (
                ("Volume at the start", "Volume", item.original_ml, "mL", unreal, item.remarks),
                ("Volume left", "Volume", item.residual_ml, "mL", True, doubt or item.remarks),
                ("Extent of resection", "", item.percent, "%", True, doubt or item.remarks),
            ):
                label = f"{item.name}: {words}" + (f" ({', '.join(remarks)})" if remarks else "")
                yield Figure(step, "Resection", label, type_, value, unit, ANATOMY[simulated], item.name)
        is_first = is_first and not told


def _of_surfaces(
    db: Session,
    case: Case,
    content: PlanContent,
    meshes: dict[str, Mesh],
    resized: dict[str, str],
    doubled: Collection[str],
    left_out: Collection[str],
) -> Iterator[Figure]:
    """Each surface in the step that first shows it, and wherever a step shows another one or moves it."""
    shown = {item.version_id for step in content.steps for item in step.objects}
    of = MeshVersion
    query = select(of.id, of.kind, of.volume_ml, of.area_cm2, of.quality).where(of.case_id == case.id)
    rows = list(db.execute(query))
    versions = {row.id: row for row in rows if row.id in shown}
    volumes = {row.id: row.volume_ml for row in rows}
    areas = {row.id: row.area_cm2 for row in rows}
    known = trace(db, case, shown)
    before: dict[str, tuple[str, float, bool]] = {}
    for step in content.steps:
        for item in step.objects:
            now = item.version_id, item.scale, item.moved
            version, mesh = versions.get(item.version_id), meshes.get(item.mesh_id)
            if version is None or mesh is None or before.get(mesh.id) == now:
                continue
            before[mesh.id] = now
            simulated = item.moved or version.kind == "simulated"
            kind = VERSION_KIND["simulated" if simulated else version.kind]
            created = mesh.origin == "simulation"
            source = source_of(known[version.id], version.kind)
            if created:
                source = f"Simulation, {FROM_ESTIMATE}" if known[version.id].estimated else "Simulation"
            measured, state = as_cut(item, volumes)
            volume = None if measured is None else measured * item.scale
            surface, _ = as_cut(item, areas)
            area = None if surface is None or item.area_scale is None else surface * item.area_scale
            sizes = [state, resized.get(version.id, ""), TWICE if mesh.id in doubled else ""]
            no_volume = [without_volume(version.quality)]
            no_tumor = [NOT_COUNTED] if mesh.id in left_out else []
            about_volume = ", ".join(filter(None, [*(no_volume if volume is None else sizes), *no_tumor]))
            about_area = "stretched, not known" if area is None else state
            for type_, value, unit, remark in (
                ("Volume", volume, "mL", about_volume),
                ("Surface area", area, "cm²", about_area),
            ):
                label = f"{mesh.name}: {type_}{f' ({remark})' if remark else ''}"
                about = (label, type_, value, unit, ANATOMY[simulated], mesh.name)
                yield Figure(step, "Surface", *about, surface=kind, source=source)
