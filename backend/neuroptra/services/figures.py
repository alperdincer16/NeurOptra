"""The figures of a plan besides its measurements: paths, surfaces and how much of each tumor is left.

The report and the table (services/exports.py) take the resections from here, so that both say the same.
"""

from __future__ import annotations

import re
from collections.abc import Collection, Iterator, Mapping, Sequence
from dataclasses import dataclass
from itertools import pairwise

from sqlalchemy import select

from neuroptra.db import Session
from neuroptra.models import Case, Mesh, MeshVersion
from neuroptra.services import builds, surfaces
from neuroptra.services.plan_content import Placed, PlanContent, Step, Vec3
from neuroptra.services.provenance import source_of, trace
from neuroptra.services.wording import ANATOMY, VERSION_KIND, amount

TWICE = "can count parts of it twice"  # said of a volume
RESIZED = "in its size before it was resized by hand"  # the same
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


def volume_as_cut(item: Placed, volumes: Mapping[str, float | None]) -> tuple[float | None, str]:
    """The volume of a surface and, for a folded flap, what it is the volume of. A fold changes it, so the
    flap has the volume that it was cut with, as in the workstation."""
    if item.folded and item.unfolded in volumes:
        return volumes[item.unfolded], "before folding"
    return volumes.get(item.version_id), "as folded" if item.folded else ""


@dataclass(frozen=True, slots=True)
class Resection:
    """How much of a tumor is left. What the plan starts with comes from the images, unless it was resized or
    cut before the first step shows it. The rest is simulated."""

    name: str
    original_ml: float
    residual_ml: float
    doubled: bool = False  # whether these can count parts of it twice
    resized: bool = False  # by hand, which these volumes leave out
    mesh_id: str = ""  # two tumors can have the same name
    simulated: bool = False  # what the plan starts with

    @property
    def extent(self) -> str:
        """Rounded, but "100%" only when nothing is left and "0%" only when nothing is gone."""
        share = min(1.0, max(0.0, 1 - self.residual_ml / self.original_ml))
        percent = round(share * 100)
        if percent == 100 and self.residual_ml > 0:
            return "> 99%"
        if percent == 0 and share > 0:
            return "< 1%"
        return f"{percent}%"

    @property
    def percent(self) -> float:
        """The same as a number. It is not 100, either, while something is left."""
        share = 100 * min(1.0, max(0.0, 1 - self.residual_ml / self.original_ml))
        return min(share, 99.9999) if self.residual_ml > 0 else share

    @property
    def volumes(self) -> str:
        said = "".join(f", {remark}" for remark in self.remarks)
        start = "at the start, simulated" if self.simulated else "originally"
        return f"{amount(self.original_ml, 'mL')} {start}, {amount(self.residual_ml, 'mL')} left{said}"

    @property
    def remarks(self) -> list[str]:
        """What to know about the volumes."""
        return [*([RESIZED] if self.resized else []), *([TWICE] if self.doubled else [])]


def _is_tumor(mesh: Mesh) -> bool:
    return "tumor" in mesh.structure


def _families(meshes: Sequence[Mesh]) -> dict[str, set[str]]:
    """Every reconstructed tumor with the parts that the simulation separated from it."""
    made = {mesh.id for mesh in meshes if mesh.origin == "simulation" and not builds.was_built(mesh)}
    families = {mesh.id: {mesh.id} for mesh in meshes if _is_tumor(mesh) and mesh.id not in made}
    for mesh in meshes:  # parts are younger than what they come from
        if mesh.id in made and _is_tumor(mesh):
            for members in families.values():
                if mesh.parent_mesh_id in members:
                    members.add(mesh.id)
    return families


def _resized_before(
    content: PlanContent, meshes: Sequence[Mesh], family: set[str], simulated: Collection[str]
) -> dict[str, float | None]:
    """By how much each surface that the plan shows of a tumor and its parts is larger than it was
    reconstructed, because somebody had resized it by hand before an operation: that takes a tumor as it is
    shown, and what it leaves has that size. None where the plan does not tell.

    This is the rule of the workstation (``resizedBefore`` in ``frontend/src/workstation/state/measures.ts``).
    """
    steps = content.steps
    shown = {item.version_id for step in steps for item in step.objects if item.mesh_id in family}
    scales = [item.scale for step in steps for item in step.objects if item.mesh_id in family]
    scales += [
        scale or 1.0
        for step in steps
        for operation in step.operations
        for mesh_id, _, scale in operation.hand
        if mesh_id in family
    ]
    if all(scale == 1.0 for scale in scales):
        return dict.fromkeys(shown, 1.0)
    parents = {mesh.id: mesh.parent_mesh_id for mesh in meshes}
    known: dict[str, float | None] = {item.version_id: 1.0 for item in steps[0].objects}

    def made(version_id: str) -> float | None:
        """What no step has made can come from another size."""
        return known.get(version_id, None if version_id in simulated else 1.0)

    for before, step in pairwise(steps):
        base = next((item for item in steps if item.id == step.base), before)
        now: dict[str, tuple[float | None, float | None]] = {
            # A size that was changed since is not the one that the operations found
            item.mesh_id: (made(item.version_id), item.scale if step.base_kept or item.scale == 1.0 else None)
            for item in base.objects
        }
        for operation in step.operations:
            for mesh_id, version_id, scale in operation.hand:
                if version_id is not None:
                    now[mesh_id] = (made(version_id) if version_id else 1.0, 1.0)
                if scale is not None and mesh_id in now:
                    now[mesh_id] = (now[mesh_id][0], scale)
            sizes = {
                mesh_id: None if first is None or scale is None else first * scale
                for mesh_id, (first, scale) in now.items()
            }
            changes = [change for change in operation.versions if change[0] in family]
            gone = [sizes.get(mesh_id) for mesh_id, _, after in changes if not after]
            for mesh_id, earlier, after in changes:
                if after:
                    # A part is as large as what it comes from. What is joined has to be of one size
                    size = sizes.get(mesh_id if earlier else parents.get(mesh_id) or "")
                    same = size is not None and all(other and abs(other / size - 1) < 1e-6 for other in gone)
                    known[after] = size if same else None
                    now[mesh_id] = (known[after], 1.0)
    return {version_id: made(version_id) for version_id in shown}


def resections(
    content: PlanContent,
    meshes: Sequence[Mesh],
    volumes: dict[str, float | None],
    doubled: Collection[str],
    simulated: Collection[str],
) -> tuple[list[list[Resection]], list[str]]:
    """What is left of each tumor after each step. A part counts until it is taken out. ``simulated`` are the
    versions that do not show the anatomy in the images.

    All volumes are in the size that was reconstructed: a tumor that somebody has made smaller by hand is not
    resected. The names are those of the tumors of which the plan does not tell how much is left.
    """
    if not content.steps:
        return [], []
    names = {mesh.id: mesh.name for mesh in meshes}
    families = _families(meshes)
    result: list[list[Resection]] = [[] for _ in content.steps]
    unknown: list[str] = []
    for first in content.steps[0].objects:
        original = volumes.get(first.version_id)
        if first.mesh_id not in families or not original:
            continue
        family = families[first.mesh_id]
        sizes = _resized_before(content, meshes, family, simulated)
        for index, step in enumerate(content.steps):
            shown = [
                item
                for item in step.objects
                if item.mesh_id in family and (item.visible or item.mesh_id == first.mesh_id)
            ]
            parts = [(volumes.get(item.version_id), sizes[item.version_id]) for item in shown]
            if any(volume is None for volume, _ in parts):
                continue  # an open surface has no volume
            if any(size is None for _, size in parts):
                unknown.append(names[first.mesh_id])
                continue
            residual = sum((volume or 0.0) / (size or 1.0) for volume, size in parts)
            twice = not family.isdisjoint(doubled)
            resized = any(item.scale != 1.0 or sizes[item.version_id] != 1.0 for item in shown)
            cut = first.version_id in simulated
            result[index].append(
                Resection(names[first.mesh_id], original, residual, twice, resized, first.mesh_id, cut)
            )
    return result, list(dict.fromkeys(unknown))


def changed(now: list[Resection], before: list[Resection]) -> list[Resection]:
    known = {item.mesh_id: item.residual_ml for item in before}
    return [item for item in now if abs(item.residual_ml - known.get(item.mesh_id, item.original_ml)) > 5e-4]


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
    return [
        *_of_paths(content),
        *_of_resections(db, case, content, meshes, doubled),
        *_of_surfaces(db, case, content, {mesh.id: mesh for mesh in meshes}, resized, doubled),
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


def _of_resections(
    db: Session, case: Case, content: PlanContent, meshes: Sequence[Mesh], doubled: Collection[str]
) -> Iterator[Figure]:
    """What is left of each tumor after a step that takes something of it."""
    of = MeshVersion
    versions = db.execute(select(of.id, of.volume_ml, of.kind).where(of.case_id == case.id)).all()
    made = {row.id for row in versions if row.kind == "simulated"}
    after, _ = resections(content, meshes, {row.id: row.volume_ml for row in versions}, doubled, made)
    # Like everywhere else, a structure that was moved is no longer the one in the images. That somebody has
    # resized it is left out of these volumes
    begin = content.steps[0].objects if content.steps else []
    moved = {item.mesh_id for item in begin if item.moved and item.scale == 1.0}
    for step, now, before in zip(content.steps, after, [[], *after], strict=False):
        for item in changed(now, before):
            for words, type_, value, unit, unreal in (
                (
                    "Volume at the start",
                    "Volume",
                    item.original_ml,
                    "mL",
                    item.simulated or item.mesh_id in moved,
                ),
                ("Volume left", "Volume", item.residual_ml, "mL", True),
                ("Extent of resection", "", item.percent, "%", True),
            ):
                label, anatomy = f"{item.name}: {words}", ANATOMY[unreal]
                label += f" ({', '.join(item.remarks)})" if item.remarks else ""
                yield Figure(step, "Resection", label, type_, value, unit, anatomy, item.name)


def _of_surfaces(
    db: Session,
    case: Case,
    content: PlanContent,
    meshes: dict[str, Mesh],
    resized: dict[str, str],
    doubled: Collection[str],
) -> Iterator[Figure]:
    """Each surface in the step that first shows it, and wherever a step shows another one or moves it."""
    shown = {item.version_id for step in content.steps for item in step.objects}
    of = MeshVersion
    query = select(of.id, of.kind, of.volume_ml, of.area_cm2).where(of.case_id == case.id)
    rows = list(db.execute(query))
    versions = {row.id: row for row in rows if row.id in shown}
    volumes = {row.id: row.volume_ml for row in rows}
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
            source = "Simulation" if created else source_of(known[version.id], version.kind)
            measured, state = volume_as_cut(item, volumes)
            volume = None if measured is None else measured * item.scale
            area = None if item.area_scale is None else version.area_cm2 * item.area_scale
            sizes = [state, resized.get(version.id, ""), TWICE if mesh.id in doubled else ""]
            about_volume = "open surface" if volume is None else ", ".join(filter(None, sizes))
            about_area = "stretched, not known" if area is None else ""
            for type_, value, unit, remark in (
                ("Volume", volume, "mL", about_volume),
                ("Surface area", area, "cm²", about_area),
            ):
                label = f"{mesh.name}: {type_}{f' ({remark})' if remark else ''}"
                about = (label, type_, value, unit, ANATOMY[simulated], mesh.name)
                yield Figure(step, "Surface", *about, surface=kind, source=source)
