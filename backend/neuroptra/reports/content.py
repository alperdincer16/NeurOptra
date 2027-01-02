"""What a report says, gathered from the database before any of it is laid out.

Everything comes from the stored plan; the request only adds pictures and a note. The two
renderers, ``pdf`` and ``slides``, decide how it looks but never what it says.
"""

from __future__ import annotations

import json
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field, replace
from datetime import datetime

from sqlalchemy import select

from neuroptra import clock, engine
from neuroptra.db import Session
from neuroptra.deps import ItemContext
from neuroptra.errors import invalid
from neuroptra.models import AuditEntry, Case, Mesh, Plan, Registration, Segmentation, Tractogram
from neuroptra.reports import limitations
from neuroptra.reports.pictures import (
    IMPORTED_MODELS,
    PARTLY_ESTIMATED,
    RECONSTRUCTION,
    SIMULATED_PLAN,
    WITH_IMPORTED_MODELS,
    Picture,
)
from neuroptra.schemas.imaging import MeshOut, MeshVersionOut
from neuroptra.services import builds, figures, plan_content, plans, surfaces, tissue, tracts
from neuroptra.services.exports import cavities_of, mesh_names
from neuroptra.services.figures import Resection, changed
from neuroptra.services.placement import Placement
from neuroptra.services.plan_content import Path, PlanContent, Step, Value
from neuroptra.services.provenance import Provenance, Version, source_of, trace, versions_of
from neuroptra.services.wording import (
    FROM_ESTIMATE,
    NOT_KNOWN,
    REGION,
    REVIEW,
    SEQUENCE,
    amount,
    plural,
    structure,
)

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


@dataclass(slots=True)
class StepReport:
    step: Step
    pictures: list[Picture]
    resections: list[Resection]  # only when the step changed them
    placed: list[str]  # the structures that the step moves or resizes, without an operation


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

    @property
    def unplaced(self) -> bool:
        """Nobody has settled how it lies to the reference images."""
        return self.position in ("Not aligned", "Registration not accepted")


@dataclass(frozen=True, slots=True)
class Trajectory:
    path: Path
    entry_acpc: plan_content.Vec3 | None
    target_acpc: plan_content.Vec3 | None
    margins: tuple[tuple[str, bool], ...]  # those that were kept of it, and whether each is a conflict
    remark: str  # what the report does not tell about it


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
            (
                entry.step.operations,
                entry.step.measurements,
                entry.step.trajectories,
                entry.step.notes,
                entry.placed,
            )
            for entry in self.steps
        )


def chapters(wanted: Sequence[str]) -> frozenset[str]:
    """The limitations are always part of a report."""
    if unknown := [name for name in wanted if name not in SECTIONS]:
        raise invalid(
            f"A report has no section “{unknown[0]}”. Choose from: {', '.join(SECTIONS)}.", field="sections"
        )
    return frozenset(wanted or SECTIONS) | {"limitations"}


# ------------------------------------------------------------------------------- structures


def _starting_from(content: PlanContent, versions: dict[str, Version]) -> dict[str, Version]:
    """The version of each structure that the plan is built on, by the id of the mesh.

    It is the one in the first step that has the structure or, where that step shows what a simulation
    has made of a reconstruction, the reconstruction. The case can have another one by now.
    """
    found: dict[str, Version] = {}
    for step in content.steps:
        for item in step.objects:
            base = shown = versions.get(item.version_id)
            while base is not None and base.kind == "simulated":
                base = versions.get(base.parent_version_id or "")
            if shown is not None:
                found.setdefault(item.mesh_id, base or shown)
    return found


def _capital(words: str) -> str:
    return words[:1].upper() + words[1:]


def _numbers(steps: Iterable[int]) -> str:
    listed = [str(number) for number in dict.fromkeys(steps)]
    if len(listed) == 1:
        return f"step {listed[0]}"
    return f"steps {', '.join(listed[:-1])} and {listed[-1]}"


def _state(mesh: MeshOut, content: PlanContent, placed: dict[int, str]) -> str:
    """``placed`` has the steps that move or resize the structure, which is not an operation."""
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
    for words in dict.fromkeys(placed.values()):
        parts.append(f"{words} in {_numbers([step for step, done in placed.items() if done == words])}")
    if not parts:
        shown = [item for step in content.steps for item in step.objects if item.mesh_id == mesh.id]
        parts.append("hidden" if shown and not any(item.visible for item in shown) else "unchanged")
    return _capital(", ".join(parts))


@dataclass(frozen=True, slots=True)
class _Basis:
    """The surface of a structure that the plan is built on, with what is known about the images behind it.

    The case can have another one by now, which was made in another way and reviewed since.
    """

    mesh: MeshOut
    version: Version | MeshVersionOut
    known: Provenance
    review: str
    resized: str  # how an affine registration has changed the size of its series
    doubled: bool  # whether the volume of what the plan shows of it can count parts of it twice
    planned: bool  # whether a step of the plan has made it, not a segmentation or a file

    @property
    def created(self) -> bool:
        return self.mesh.origin == "simulation"

    @property
    def source(self) -> str:
        """Where the structure comes from. Of what the simulation has made, only that it was made from an
        estimate, which no image shows."""
        if self.created:
            return _capital(FROM_ESTIMATE) if self.known.estimated else ""
        return source_of(self.known, self.version.kind)


def _once_approved(db: Session, case: Case) -> set[tuple[str | None, int | None]]:
    """The surfaces that somebody has approved after a correction, each with the number of its version, unless
    that was taken back. A surface itself keeps the last approval only, the audit trail has them all."""
    of = AuditEntry
    actions = ("mesh.approved", "mesh.review_withdrawn", "mesh.updated")
    query = select(of.action, of.resource_id, of.detail).where(of.case_id == case.id, of.action.in_(actions))
    approved: dict[str | None, set[int | None]] = {}
    for action, mesh_id, detail in db.execute(query.order_by(of.created_at, of.seq)):
        said, numbers = json.loads(detail), approved.setdefault(mesh_id, set())
        if action == "mesh.approved":
            numbers.add(said.get("version"))
        elif action == "mesh.review_withdrawn":
            numbers.discard(said.get("version"))
        elif "structure" in said.get("fields", ()):
            numbers.clear()  # they were for another structure
    return {(mesh_id, number) for mesh_id, numbers in approved.items() for number in numbers}


def _review(
    mesh: Mesh, version_id: str, known: Provenance, masks: dict[str, tuple[str, str]], once: bool
) -> str:
    """What a review says about a surface. ``masks`` has the reviews of the segmentations by their ids, each
    with the structure that the segmentation is called. ``once``: this very version has been approved before.

    It holds for the voxels that somebody has looked at or, once the surface was corrected, for that
    surface. A segmentation loses it when its voxels change, so nothing tells whether an earlier state
    of it ever had one.
    """
    if mesh.origin == "simulation" and not builds.was_built(mesh):
        return ""
    if (mask := masks.get(mesh.segmentation_id or "")) is None:
        return "Not applicable"
    if known.outdated is not False:
        return NOT_KNOWN
    status = surfaces.review_of_the_voxels(mesh, *mask)
    if known.corrected and mesh.reviewed_version_id != version_id:
        # Only the last approval of a correction is stored. An earlier version can have had its own
        newest = mesh.current_version_id == version_id
        never = not once and (newest or mesh.reviewed_version_id is None)
        return REVIEW["unreviewed"] if never else NOT_KNOWN
    return REVIEW["approved" if known.corrected else status]


def _volume(basis: _Basis, content: PlanContent, volumes: dict[str, float | None]) -> str:
    flaps = [item for step in content.steps for item in step.objects if item.folded]
    flap = next((item for item in flaps if item.version_id == basis.version.id), None)
    volume, state = figures.as_cut(flap, volumes) if flap else (basis.version.volume_ml, "")
    if volume is None:
        return _capital(figures.without_volume(basis.version.quality))
    remarks = [basis.resized, figures.TWICE if basis.doubled else ""]
    return ", ".join([f"{amount(volume, 'mL')} {state}".strip(), *filter(None, remarks)])


def _structures(
    bases: Sequence[_Basis],
    content: PlanContent,
    placed: dict[str, dict[int, str]],
    volumes: dict[str, float | None],
) -> list[Structure]:
    return [
        Structure(
            name=item.mesh.name,
            anatomy=structure(item.mesh.structure),
            color=item.mesh.color,
            source=item.source,
            review=item.review,
            volume=_volume(item, content, volumes),
            state=_state(item.mesh, content, placed[item.mesh.id]),
            critical=item.mesh.id in content.critical,
            created=item.created,
        )
        for item in bases
    ]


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
        elif placement.is_unreviewed_copy(item):
            position = "Registration not accepted"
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


def _out_of_date(steps: Sequence[Step]) -> list[str]:
    """Names the steps that no longer fit: those whose base has changed, and all that follow the first."""
    outdated = [step.number for step in steps if step.outdated]
    if not outdated:
        return []
    verb = "was" if len(outdated) == 1 else "were"
    words = (
        f"{_capital(_numbers(outdated))} {verb} built on an earlier state of another step that has changed "
        "since."
    )
    following = [step.number for step in steps if step.follows and not step.outdated]
    if following:
        verb = "builds" if len(following) == 1 else "build"
        words += f" {_capital(_numbers(following))} {verb} on step {outdated[0]}."
    result = "result" if len(outdated) + len(following) == 1 else "results"
    return [f"{words} The {result} may no longer fit."]


def _not_in_model(db: Session, case: Case, bases: Sequence[_Basis]) -> list[str]:
    """The structures whose distance matters for every path in this part of the body, as far as the plan has
    none of them. The page that compares a path with the model says so as well (``notInModel``)."""
    region = "spinal" if (case.region or "").startswith("spine") else "cranial"
    present = {item.mesh.structure for item in bases}
    if db.scalars(select(Tractogram.id).where(Tractogram.case_id == case.id).limit(1)).first() is not None:
        present.add("white_matter_tracts")
    return [
        item.label.lower()
        for item in engine.structures()
        if item.critical and item.region == region and item.key not in present
    ]


def _misplaced(db: Session, case: Case) -> tuple[list[str], list[str], list[str]]:
    """The fiber tracts of series without a known place, those that lie where their series lay before, and
    those for which no series was named."""
    query = select(Tractogram).where(Tractogram.case_id == case.id).order_by(Tractogram.created_at)
    found = db.scalars(query).all()
    unaligned, outdated = tracts.misplaced(found, Placement(db, case))
    unnamed = tracts.unnamed(found)
    unaligned -= unnamed
    groups = [[item.name for item in found if item.id in ids] for ids in (unaligned, outdated, unnamed)]
    return groups[0], groups[1], groups[2]


def _checks(
    content: PlanContent,
    bases: Sequence[_Basis],
    series: Sequence[ImageSeries],
    case: Case,
    absent: Sequence[str],
    unknown: Sequence[tuple[str, str]],
    tracts: tuple[Sequence[str], Sequence[str], Sequence[str]],
) -> list[str]:
    """What has to be settled before anybody relies on this plan. ``unknown`` are the tumors of which nothing
    tells how much is left, each with the reason. ``tracts`` are those of series without a known place, those
    that were left behind when their series was moved, and those for which nobody has named a series."""
    found = _out_of_date(content.steps)
    for reason in dict.fromkeys(reason for _, reason in unknown):
        names = _listed([name for name, why in unknown if why == reason])
        found.append(f"The residual volume and the extent of resection of {names} are not known: {reason}.")
    anatomy = [item for item in bases if not item.planned]
    reviews: dict[str, list[str]] = {}
    for item in anatomy:
        reviews.setdefault(item.review, []).append(item.mesh.name)
    if other := [
        item.mesh.name
        for item in anatomy
        if item.version.kind != "simulated" and item.version.id != item.mesh.current_version.id
    ]:
        found.append(
            f"The plan shows another reconstruction than the case has now: {_listed(other)}. "
            "Volume, source and review in this report are those of the one in the plan."
        )
    if rejected := reviews.get(REVIEW["rejected"]):
        found.append(f"Rejected in review, but still part of the plan: {_listed(rejected)}.")
    if open_ := reviews.get(REVIEW["unreviewed"]):
        found.append(f"Nobody has reviewed {plural(len(open_), 'structure')}: {_listed(open_)}.")
    if unsure := reviews.get(NOT_KNOWN):
        found.append(f"Nothing says whether the reconstruction in the plan was reviewed: {_listed(unsure)}.")
    changed = [item for item in anatomy if item.known.changed]
    # A piece that the plan has made lies where the surface lies that it was cut from
    moved = [item for item in bases if item.known.moved and item.mesh.origin != "imported"]
    imported = [item for item in anatomy if item.known.moved and item.mesh.origin == "imported"]
    either = [item for item in anatomy if item.known.outdated and item not in (*changed, *moved, *imported)]
    for words, old in (
        ("The segmentation was changed after the model was built", changed),
        ("The series was moved after the model was built, so the model lies at the earlier place", moved),
        ("The segmentation was changed, or its series was moved, after the model was built", either),
        ("The series was moved after the model was imported, so it lies at the earlier place", imported),
    ):
        if old:
            found.append(f"{words}: {_listed([item.mesh.name for item in old])}.")
    unaligned, outdated, unnamed = tracts
    if outdated:
        found.append(
            "The series was moved after these fiber tracts were imported, so they lie at the earlier place. "
            f"Margins to them were measured there: {_listed(outdated)}."
        )
    if unaligned:
        found.append(
            "These fiber tracts were imported for images that are not aligned with the reference images, so "
            f"nothing confirms their place or the margins to them: {_listed(unaligned)}."
        )
    unplaced = [item for item in bases if item.known.aligned is False]
    if apart := [item.mesh.name for item in unplaced if not item.known.unnamed]:
        found.append(
            "Made from images that are not aligned with the reference images, so nothing confirms the place: "
            f"{_listed(apart)}."
        )
    if open_ := [*(item.mesh.name for item in unplaced if item.known.unnamed), *unnamed]:
        found.append(
            "No series was named for these files when they were imported, so nothing confirms their place or "
            f"the margins to them: {_listed(open_)}."
        )
    if estimated := [item.mesh.name for item in anatomy if item.known.estimated]:
        found.append(
            f"Estimated from an average anatomy, not seen in the images: {_listed(estimated)}. "
            "A mass or edema can displace the real structure."
        )
    if unknown := [item.mesh.name for item in anatomy if item.known.method is None]:
        found.append(
            f"Nothing says how the reconstruction in the plan was made: {_listed(unknown)}. "
            "It may have been estimated from an average anatomy."
        )
    if twice := [item.mesh.name for item in bases if item.doubled]:
        found.append(
            "Parts of these surfaces overlap. How much they share could not be measured, so their volumes "
            f"and what is resected of them can count that more than once: {_listed(twice)}."
        )
    for words, fits in (
        ("These measurements are out of date, because what they were taken on has changed since", False),
        ("These measurements may be out of date, because a structure was moved", None),
    ):
        doubted = (value for value in content.measurements if value.label != value.name)
        if doubtful := list(dict.fromkeys(value.name for value in doubted if value.fits is fits)):
            found.append(f"{words}: {_listed(doubtful)}.")
    if absent and bases:
        found.append(
            f"Not part of the model: {_listed(absent)}. Distances and conflicts say nothing about them."
        )
    if away := [item.name for item in series if item.unplaced]:
        found.append(f"Not aligned with the reference images: {_listed(away)}.")
    if case.reference_series_id is None and not series:
        lost = [item.mesh.name for item in anatomy if item.mesh.origin == "imaging"]
        words = f"These structures were made from images that have been deleted: {_listed(lost)}."
        found.append(
            f"The case has no images. {words if lost else 'All structures were imported or created by hand.'}"
        )
    return found


# --------------------------------------------------------------------------------- assembly


def _margin(value: Value) -> tuple[str, bool]:
    """A margin as it stands below its path. The name that a person gave it need not tell of a conflict."""
    said = f" ({value.kept_label})" if value.conflict and value.kept_label else ""
    return f"{value.label}{said}: {value.formatted}, step {value.step_number}", value.conflict


def _facts(case: Case, plan: Plan, content: PlanContent) -> list[tuple[str, str]]:
    facts = [
        ("Pathology", case.pathology),
        ("Region", REGION.get(case.region or "")),
        ("Procedure", case.procedure),
        ("Approach", plan.approach),
        ("Steps", str(len(content.steps)) if content.steps else None),
    ]
    return [(label, value) for label, value in facts if value]


def _operated(step: Step, content: PlanContent, origins: dict[str, str]) -> bool:
    """Whether a structure from the images was taken out of the step, or changed by one of its operations."""
    touched = {
        mesh_id for operation in step.operations for mesh_id in (*operation.changed, *operation.removed)
    }
    # The workstation puts all anatomy into every step: where a step lacks some, it was taken out. Once its
    # model was deleted no step has it any more, but the operation that took it out is still there
    gone = {item.mesh_id for other in content.steps for item in other.objects}
    for earlier in content.steps[: step.number]:
        gone.update(mesh_id for operation in earlier.operations for mesh_id in operation.removed)
    touched |= gone - {item.mesh_id for item in step.objects}
    # A model that is not known at all comes from the images, unless the plan has made it
    made = {mesh_id for other in content.steps for item in other.operations for mesh_id in item.created}
    return any(
        origins.get(mesh_id, "simulation" if mesh_id in made else "imaging") == "imaging"
        for mesh_id in touched
    )


def _shown(
    step: Step,
    content: PlanContent,
    origins: dict[str, str],
    simulated: set[str],
    known: dict[str, Provenance],
) -> str:
    """What a picture of the step shows, in the words that the workstation writes onto its pictures.

    It shows a plan as soon as anything in it is not in the images: a surface that a step of the plan
    has made, changed or moved, the solid of a planned implant or corridor, or the state in which a
    step has left a reconstructed structure that it changed or took out. Without a visible surface it
    shows the images themselves.
    """
    visible = [item for item in step.objects if item.visible]
    kinds = {origins.get(item.mesh_id, "simulation") for item in visible}
    if (
        step.shows_solid
        or "simulation" in kinds
        or any(item.moved or item.version_id in simulated for item in visible)
        or _operated(step, content, origins)
    ):
        return SIMULATED_PLAN
    if kinds == {"imported"}:
        return IMPORTED_MODELS
    words = RECONSTRUCTION
    if any(known[item.version_id].estimated for item in visible if item.version_id in known):
        words += PARTLY_ESTIMATED
    if "imported" in kinds:
        words += WITH_IMPORTED_MODELS
    return words


def gather(
    ctx: ItemContext[Plan], wanted: frozenset[str], pictures: Sequence[tuple[str | None, Picture]], notes: str
) -> Report:
    db, case, plan = ctx.db, ctx.case, ctx.item
    data = plans.unpack(plans.current(db, plan).data)
    names = mesh_names(db, case.id)
    content = plan_content.read(data, cavities_of(db, case.id))

    versions = versions_of(db, case.id)
    volumes: dict[str, float | None] = {row.id: row.volume_ml for row in versions.values()}
    owners = {row.id: names.get(row.mesh_id, "") for row in versions.values()}
    simulated = {row.id for row in versions.values() if row.kind == "simulated"}
    started = _starting_from(content, versions)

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
    based = {mesh.id: started.get(mesh.id, mesh.current_version) for mesh in presented}
    shown = {item.version_id for step in content.steps for item in step.objects}
    used_versions = shown | {version.id for version in based.values()}
    known = trace(db, case, used_versions)
    resized, doubled = figures.about_sizes(db, case, used_versions)
    masks = select(Segmentation.id, Segmentation.review_status, Segmentation.structure)
    reviews = {row[0]: (row[1], row[2]) for row in db.execute(masks.where(Segmentation.case_id == case.id))}
    approved = _once_approved(db, case)
    bases = []
    for mesh, present in zip(used, presented, strict=True):
        version, about = based[mesh.id], known[based[mesh.id].id]
        once = (mesh.id, versions[version.id].number) in approved
        if versions[version.id].created_at < case.created_at:  # a copy of a case, without its audit trail
            once = mesh.reviewed_version_id is not None or [version.id] != present.reconstruction_ids[-1:]
        review = _review(mesh, version.id, about, reviews, once)
        planned = mesh.origin == "simulation" and not builds.was_built(mesh)
        size, twice = resized.get(version.id, ""), mesh.id in doubled
        bases.append(_Basis(present, version, about, review, size, twice, planned))

    centers = {row.id: row.center for row in versions.values()}
    placements = {mesh.id: plan_content.placements(content.steps, mesh.id, centers) for mesh in used}

    step_ids = {step.id for step in content.steps}
    by_step: dict[str, list[Picture]] = {}
    general = []
    for stage_id, picture in pictures:
        if stage_id in step_ids:
            by_step.setdefault(str(stage_id), []).append(picture)
        else:
            general.append(picture)

    recorded = tissue.recorded(db, case, content.versions)
    resections, unknown, left_out = figures.resections(content, meshes, volumes, doubled, simulated, recorded)
    models = [mesh.name for mesh in meshes if mesh.id in left_out]
    origins = {mesh.id: mesh.origin for mesh in meshes}
    steps = [
        StepReport(
            step,
            [
                replace(picture, shows=_shown(step, content, origins, simulated, known))
                for picture in by_step.get(step.id, [])
            ],
            changed(now, before),
            [f"{mesh.name} {words}" for mesh in used if (words := placements[mesh.id].get(step.number))],
        )
        for step, now, before in zip(content.steps, resections, [[], *resections], strict=False)
    ]
    commissures = content.midcommissural
    trajectories = [
        Trajectory(
            path,
            plan_content.from_midcommissural_point(path.points[0], commissures) if commissures else None,
            plan_content.from_midcommissural_point(path.points[-1], commissures) if commissures else None,
            tuple(_margin(margin) for margin in path.present_margins),
            limitations.of_path(path.margins),
        )
        for path in content.trajectories
    ]
    series = _series(db, case)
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
        # A tumor of which nothing is taken is told, too, once something is taken of another one
        resections=resections[-1] if any(item.share != 0 for row in resections[-1:] for item in row) else [],
        trajectories=trajectories,
        original=[value for value in content.measurements if not value.simulated],
        simulated=[value for value in content.measurements if value.simulated],
        structures=_structures(bases, content, placements, volumes),
        series=series,
        checks=[
            *_checks(
                content, bases, series, case, _not_in_model(db, case, bases), unknown, _misplaced(db, case)
            ),
            *([f"Models of simulated surfaces, not counted as tumors: {_listed(models)}."] if models else []),
        ],
        limitations=limitations.listed(
            coarsest_mm=max((item.coarsest_mm for item in series), default=None),
            registered=any(item.position.startswith("Registered") for item in series),
            implants=any(path.implant for path in content.trajectories),
        ),
        notes=notes.strip(),
        mesh_names=names,
        version_names=owners,
    )
