"""What a report says, gathered from the database before any of it is laid out.

Everything comes from the stored plan; the request only adds pictures and a note. The two
renderers, ``pdf`` and ``slides``, decide how it looks but never what it says.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field, replace
from datetime import datetime

from sqlalchemy import select

from neuroptra import clock
from neuroptra.db import Session
from neuroptra.deps import ItemContext
from neuroptra.errors import invalid
from neuroptra.models import Case, Mesh, MeshVersion, Plan, Registration
from neuroptra.reports import limitations
from neuroptra.reports.pictures import RECONSTRUCTION, SIMULATED_PLAN, Picture
from neuroptra.schemas.imaging import MeshOut
from neuroptra.services import plan_content, plans, surfaces
from neuroptra.services.exports import mesh_names
from neuroptra.services.placement import Placement
from neuroptra.services.plan_content import Path, PlanContent, Step, Value
from neuroptra.services.wording import METHOD, REGION, REVIEW, SEQUENCE, amount, plural, structure

SECTIONS = (
    "summary",
    "stages",
    "trajectories",
    "measurements",
    "structures",
    "imaging",
    "notes",
    "limitations",
)


@dataclass(frozen=True, slots=True)
class Resection:
    """How much of a tumor is left. The original comes from the images, the rest is simulated."""

    name: str
    original_ml: float
    residual_ml: float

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
    def volumes(self) -> str:
        return f"{amount(self.original_ml, 'mL')} originally, {amount(self.residual_ml, 'mL')} left"


@dataclass(slots=True)
class StepReport:
    step: Step
    pictures: list[Picture]
    resections: list[Resection]  # only when the step changed them


@dataclass(frozen=True, slots=True)
class Structure:
    name: str
    anatomy: str
    color: str
    source: str
    review: str
    volume: str
    state: str  # what the plan does to it
    critical: bool
    created: bool  # by the simulation


@dataclass(frozen=True, slots=True)
class ImageSeries:
    name: str
    sequence: str
    resolution: str
    coarsest_mm: float
    matrix: str
    position: str
    remarks: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class Trajectory:
    path: Path
    entry_acpc: plan_content.Vec3 | None
    target_acpc: plan_content.Vec3 | None


@dataclass(slots=True)
class Report:
    title: str
    case_name: str
    case_identifier: str
    preferred: bool
    contains_phi: bool
    is_sample: bool
    facts: list[tuple[str, str]]
    description: str
    revision: int
    author: str
    saved_at: datetime
    created_by: str
    created_at: datetime
    chapters: frozenset[str]
    steps: list[StepReport]
    pictures: list[Picture]  # that belong to no step
    resections: list[Resection]
    trajectories: list[Trajectory]
    original: list[Value]
    simulated: list[Value]
    structures: list[Structure]
    series: list[ImageSeries]
    checks: list[str]
    limitations: list[tuple[str, str]]
    notes: str
    mesh_names: dict[str, str] = field(default_factory=dict)
    version_names: dict[str, str] = field(default_factory=dict)  # of the mesh a version belongs to

    def structures_of(self, value: Value) -> str:
        """What a measurement was taken on."""
        found = (self.version_names.get(version_id, "") for version_id in value.mesh_version_ids)
        return ", ".join(dict.fromkeys(filter(None, found)))

    @property
    def is_empty(self) -> bool:
        return not any(
            (entry.step.operations, entry.step.measurements, entry.step.trajectories, entry.step.notes)
            for entry in self.steps
        )


def chapters(wanted: Sequence[str]) -> frozenset[str]:
    """The limitations are always part of a report."""
    if unknown := [name for name in wanted if name not in SECTIONS]:
        raise invalid(
            f"A report has no section “{unknown[0]}”. Choose from: {', '.join(SECTIONS)}.", field="sections"
        )
    return frozenset(wanted or SECTIONS) | {"limitations"}


# ----------------------------------------------------------------------------------- tumors


def _is_tumor(mesh: Mesh) -> bool:
    return "tumor" in mesh.structure


def _families(meshes: Sequence[Mesh]) -> dict[str, set[str]]:
    """Every reconstructed tumor with the parts that the simulation separated from it."""
    families = {mesh.id: {mesh.id} for mesh in meshes if _is_tumor(mesh) and mesh.origin != "simulation"}
    for mesh in meshes:  # parts are younger than what they come from
        if mesh.origin == "simulation" and _is_tumor(mesh):
            for members in families.values():
                if mesh.parent_mesh_id in members:
                    members.add(mesh.id)
    return families


def _resections(
    content: PlanContent, meshes: Sequence[Mesh], volumes: dict[str, float | None]
) -> list[list[Resection]]:
    """What is left of each tumor after each step. A part counts until it is taken out."""
    if not content.steps:
        return []
    names = {mesh.id: mesh.name for mesh in meshes}
    families = _families(meshes)
    result: list[list[Resection]] = [[] for _ in content.steps]
    for first in content.steps[0].objects:
        original = volumes.get(first.version_id)
        if first.mesh_id not in families or not original:
            continue
        family = families[first.mesh_id]
        for index, step in enumerate(content.steps):
            parts = [
                (volumes.get(item.version_id), item.scale)
                for item in step.objects
                if item.mesh_id in family and (item.visible or item.mesh_id == first.mesh_id)
            ]
            if any(volume is None for volume, _ in parts):
                continue  # an open surface has no volume
            residual = sum((volume or 0.0) * scale for volume, scale in parts)
            result[index].append(Resection(names[first.mesh_id], original * first.scale, residual))
    return result


def _changed(now: list[Resection], before: list[Resection]) -> list[Resection]:
    known = {item.name: item.residual_ml for item in before}
    return [item for item in now if abs(item.residual_ml - known.get(item.name, item.original_ml)) > 5e-4]


# ------------------------------------------------------------------------------- structures


def _numbers(steps: Iterable[int]) -> str:
    listed = [str(number) for number in dict.fromkeys(steps)]
    if len(listed) == 1:
        return f"step {listed[0]}"
    return f"steps {', '.join(listed[:-1])} and {listed[-1]}"


def _state(mesh: MeshOut, content: PlanContent) -> str:
    created, changed, removed = (
        [
            step.number
            for step in content.steps
            for operation in step.operations
            if mesh.id in getattr(operation, what)
        ]
        for what in ("created", "changed", "removed")
    )
    parts = []
    if created:
        parts.append(f"created in {_numbers(created)}")
    if changed:
        parts.append(f"changed in {_numbers(changed)}")
    if removed:
        parts.append(f"taken out in {_numbers(removed)}")
    if not parts:
        placed = [item for step in content.steps for item in step.objects if item.mesh_id == mesh.id]
        parts.append("hidden" if placed and not any(item.visible for item in placed) else "unchanged")
    text = ", ".join(parts)
    return text[:1].upper() + text[1:]


def _structures(
    meshes: Sequence[MeshOut], content: PlanContent, volumes: dict[str, float | None], critical: set[str]
) -> list[Structure]:
    first: dict[str, plan_content.Placed] = {}
    for step in content.steps:
        for item in step.objects:
            first.setdefault(item.mesh_id, item)
    result = []
    for mesh in meshes:
        created = mesh.origin == "simulation"
        placed = first.get(mesh.id)
        version_id = placed.version_id if placed else mesh.current_version.id
        volume = volumes.get(version_id)
        result.append(
            Structure(
                name=mesh.name,
                anatomy=structure(mesh.structure),
                color=mesh.color,
                source=_source(mesh),
                review="" if created else REVIEW.get(mesh.review_status or "", "Not applicable"),
                volume="Open surface" if volume is None else amount(volume, "mL"),
                state=_state(mesh, content),
                critical=mesh.id in critical,
                created=created,
            )
        )
    return result


def _source(mesh: MeshOut) -> str:
    if mesh.origin == "simulation":
        return "Simulation"
    source = METHOD.get(mesh.source_method or "", "Imported")
    if mesh.current_version.kind == "edited" and source != "Edited":
        return f"{source}, model edited"
    return source


# ----------------------------------------------------------------------------------- images


def _series(db: Session, case: Case) -> list[ImageSeries]:
    placement = Placement(db, case)
    query = select(Registration).where(Registration.case_id == case.id, Registration.status == "accepted")
    registrations = {item.id: item for item in db.scalars(query)}
    reference = case.reference_series_id
    aligned = placement.aligned()
    result = []
    for item in placement.present():
        registration = registrations.get(item.registration_id or "")
        if item.id == reference:
            position = "Reference"
        elif registration is not None:
            position = f"Registered ({registration.mode})"
        else:
            position = "Aligned" if item.id in aligned else "Not aligned"
        result.append(
            ImageSeries(
                name=item.description or SEQUENCE[item.sequence],
                sequence=SEQUENCE[item.sequence],
                resolution=" × ".join(f"{size:.2g}" for size in item.spacing) + " mm",
                coarsest_mm=max(item.spacing),
                matrix=" × ".join(str(size) for size in item.dims)
                + (f" × {item.frames}" if item.frames > 1 else ""),
                position=position,
                remarks=tuple(w.message for w in item.warnings if w.severity != "info"),
            )
        )
    return result


# ------------------------------------------------------------------- what a reader should know


def _listed(names: Sequence[str], limit: int = 8) -> str:
    shown = ", ".join(names[:limit])
    return f"{shown} and {len(names) - limit} more" if len(names) > limit else shown


def _checks(
    content: PlanContent, meshes: Sequence[MeshOut], series: Sequence[ImageSeries], case: Case
) -> list[str]:
    """What has to be settled before anybody relies on this plan."""
    found = []
    if outdated := [step.number for step in content.steps if step.outdated]:
        verb = "was" if len(outdated) == 1 else "were"
        numbers = _numbers(outdated)
        found.append(
            f"{numbers[:1].upper()}{numbers[1:]} {verb} built on an earlier state of another step that has "
            "changed since. The result may no longer fit."
        )
    anatomy = [mesh for mesh in meshes if mesh.origin != "simulation"]
    if rejected := [mesh.name for mesh in anatomy if mesh.review_status == "rejected"]:
        found.append(f"Rejected in review, but still part of the plan: {_listed(rejected)}.")
    if open_ := [mesh.name for mesh in anatomy if mesh.review_status == "unreviewed"]:
        found.append(f"Nobody has reviewed {plural(len(open_), 'structure')}: {_listed(open_)}.")
    if old := [mesh.name for mesh in anatomy if mesh.outdated]:
        found.append(f"The segmentation was changed after the model was built: {_listed(old)}.")
    if estimated := [mesh.name for mesh in anatomy if mesh.source_method == "estimated"]:
        found.append(
            f"Estimated from an average anatomy, not seen in the images: {_listed(estimated)}. "
            "A mass or edema can displace the real structure."
        )
    if away := [item.name for item in series if item.position == "Not aligned"]:
        found.append(f"Not aligned with the reference images: {_listed(away)}.")
    if case.reference_series_id is None and not series:
        found.append("The case has no images. All structures were imported or created by hand.")
    return found


# --------------------------------------------------------------------------------- assembly


def _facts(case: Case, plan: Plan, content: PlanContent) -> list[tuple[str, str]]:
    facts = [
        ("Pathology", case.pathology),
        ("Region", REGION.get(case.region or "")),
        ("Procedure", case.procedure),
        ("Approach", plan.approach),
        ("Steps", str(len(content.steps)) if content.steps else None),
    ]
    return [(label, value) for label, value in facts if value]


def _shown(step: Step, simulated: set[str], reconstructed: set[str]) -> str:
    """What a picture of the step shows. The workstation writes the same onto the pictures it saves.

    A surface is simulated when a step of a plan has made, changed or moved it.
    """
    for item in step.objects:
        if item.visible and (item.moved or item.version_id in simulated or item.mesh_id not in reconstructed):
            return SIMULATED_PLAN
    return RECONSTRUCTION


def gather(
    ctx: ItemContext[Plan], wanted: frozenset[str], pictures: Sequence[tuple[str | None, Picture]], notes: str
) -> Report:
    db, case, plan = ctx.db, ctx.case, ctx.item
    data = plans.unpack(plans.current(db, plan).data)
    names = mesh_names(db, case.id)
    content = plan_content.read(data)

    columns = select(MeshVersion.id, MeshVersion.mesh_id, MeshVersion.volume_ml, MeshVersion.kind)
    rows = db.execute(columns.where(MeshVersion.case_id == case.id)).all()
    volumes: dict[str, float | None] = {row[0]: row[2] for row in rows}
    owners = {row[0]: names.get(row[1], "") for row in rows}
    simulated = {row[0] for row in rows if row[3] == "simulated"}

    # The plan can still show a model that was deleted from the case after it was made
    query = select(Mesh).where(Mesh.case_id == case.id, Mesh.plan_id.is_(None) | (Mesh.plan_id == plan.id))
    meshes = list(db.scalars(query.order_by(Mesh.created_at, Mesh.id)))
    placed = {item.mesh_id for step in content.steps for item in step.objects}
    touched = {
        mesh_id
        for step in content.steps
        for operation in step.operations
        for mesh_id in (*operation.created, *operation.changed, *operation.removed)
    }
    used = [
        mesh
        for mesh in meshes
        if mesh.id in placed | touched or (not placed and mesh.deleted_at is None and mesh.plan_id is None)
    ]
    presented = surfaces.present(db, used)

    known = {step.id for step in content.steps}
    by_step: dict[str, list[Picture]] = {}
    general = []
    for stage_id, picture in pictures:
        if stage_id in known:
            by_step.setdefault(str(stage_id), []).append(picture)
        else:
            general.append(picture)

    resections = _resections(content, meshes, volumes)
    reconstructed = {mesh.id for mesh in meshes if mesh.origin != "simulation"}
    steps = [
        StepReport(
            step,
            [
                replace(picture, shows=_shown(step, simulated, reconstructed))
                for picture in by_step.get(step.id, [])
            ],
            _changed(now, before),
        )
        for step, now, before in zip(content.steps, resections, [[], *resections], strict=False)
    ]
    commissures = content.midcommissural
    trajectories = [
        Trajectory(
            path,
            plan_content.from_midcommissural_point(path.points[0], commissures) if commissures else None,
            plan_content.from_midcommissural_point(path.points[-1], commissures) if commissures else None,
        )
        for path in content.trajectories
    ]
    series = _series(db, case)
    marked = data.get("critical_mesh_ids")
    critical = {item for item in marked if isinstance(item, str)} if isinstance(marked, list) else set()
    return Report(
        title=plan.name,
        case_name=case.name,
        case_identifier=case.case_identifier,
        preferred=plan.is_preferred,
        contains_phi=case.contains_phi,
        is_sample=case.is_sample,
        facts=_facts(case, plan, content),
        description=(plan.description or "").strip(),
        revision=plan.revision,
        author=plan.author.full_name if plan.author else "",
        saved_at=plan.updated_at,
        created_by=ctx.user.full_name,
        created_at=clock.utcnow(),
        chapters=wanted,
        steps=steps,
        pictures=general,
        resections=[item for item in resections[-1] if item.residual_ml != item.original_ml]
        if resections
        else [],
        trajectories=trajectories,
        original=[value for value in content.measurements if not value.simulated],
        simulated=[value for value in content.measurements if value.simulated],
        structures=_structures(presented, content, volumes, critical),
        series=series,
        checks=_checks(content, presented, series, case),
        limitations=limitations.listed(
            coarsest_mm=max((item.coarsest_mm for item in series), default=None),
            registered=any(item.position.startswith("Registered") for item in series),
            implants=any(path.implant for path in content.trajectories),
        ),
        notes=notes.strip(),
        mesh_names=names,
        version_names=owners,
    )
