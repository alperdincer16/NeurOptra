"""Files people take with them (docs/API.md section 12).

An export states where each surface or mask comes from, and what is not known about it. An archive
carries that in ``manifest.json``; a single file only has its name and header for it. So a model that is
not a plain reconstruction of the images as they are now says so in both, and a mask whose place only the
list of contents can tell comes in an archive although it is alone.
"""

from __future__ import annotations

import hashlib
import json
import re
import zipfile
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import numpy as np
from sqlalchemy import select

import neuroptra
from neuroptra import clock, engine
from neuroptra.db import Session
from neuroptra.deps import CaseContext, ItemContext
from neuroptra.errors import conflict, invalid, not_found
from neuroptra.imaging.types import MaskOrigin, MeshGeometry
from neuroptra.models import (
    Blob,
    Case,
    Mesh,
    MeshVersion,
    Plan,
    PlanVersion,
    Segmentation,
    SegmentationVersion,
    Series,
)
from neuroptra.schemas.cases import ModelExportIn, SegmentationExportIn
from neuroptra.services import builds, figures, images, masks, plan_content, plans, surfaces
from neuroptra.services.placement import Placement
from neuroptra.services.provenance import Provenance, trace
from neuroptra.services.tables import csv_stream
from neuroptra.services.values import IDENTITY, file_name, matrix, same_matrix
from neuroptra.services.wording import ANATOMY, METHOD, NOTICE, VERSION_KIND, measurement
from neuroptra.storage.vault import CaseVault

_TYPES = {
    ".stl": "model/stl",
    ".obj": "model/obj",
    ".glb": "model/gltf-binary",
    ".gz": "application/gzip",
    ".dcm": "application/dicom",
    ".zip": "application/zip",
    ".csv": "text/csv; charset=utf-8",
    ".pdf": "application/pdf",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}


@dataclass(frozen=True, slots=True)
class Download:
    name: str
    content: bytes | Iterable[bytes]

    @property
    def media_type(self) -> str:
        return _TYPES.get(Path(self.name).suffix, "application/octet-stream")


def _stamp() -> str:
    return clock.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")


_STEM = 80  # characters of a name that the exporters keep for the name of a file


def _titled(case: Case, title: str, extension: str) -> str:
    """The name of a download: whose it is and what it holds.

    There is room for 120 characters. A longer name loses some in the middle of the identifier: the
    title says at its end that a model is simulated, and identifiers often differ only at theirs.
    """
    identifier = case.case_identifier
    room = 119 - min(len(title), _STEM)
    if len(identifier) > room:
        end = (room - 3) // 2
        identifier = f"{identifier[: room - 3 - end]}...{identifier[-end:]}"
    return file_name(identifier, title, extension=extension)


def _package(
    case: Case, title: str, files: list[tuple[str, bytes]], manifest: dict[str, Any], *, bare: bool = True
) -> Download:
    """A single file as it is, several in an archive with a list of contents.

    ``bare`` is False for a file that nobody can place without that list.
    """
    if len(files) == 1 and bare:
        name, content = files[0]
        base, dot, extension = name.partition(".")
        return Download(_titled(case, base, extension if dot else "bin"), content)
    head = {
        "application": "NeurOptra",
        "application_version": neuroptra.__version__,
        "created_at": _stamp(),
        "notice": NOTICE,
        "case_identifier": case.case_identifier,
    }
    text = json.dumps({**head, **manifest}, indent=2, ensure_ascii=False).encode()
    content = images.zip_stream([*files, ("manifest.json", text)])
    return Download(_titled(case, title, "zip"), content)


def _stem(name: str) -> str:
    """A name as the exporters of models write it into the name of a file."""
    return re.sub(r"[^A-Za-z0-9+-]+", "_", name).strip("_")[:_STEM]


def _distinct(names: Iterable[tuple[str, str]]) -> list[str]:
    """Names with their labels that are still different in the file names the exporters make of them.

    A long name is cut here, so that its label and the number that tells it from another one lie
    within the characters that are kept.
    """
    seen: set[str] = set()
    result = []
    for name, label in names:
        number, counter = 1, ""
        while True:
            room = max(0, _STEM - len(counter) - len(label))
            candidate = f"{name[:room].rstrip()}{counter}{label}"
            key = _stem(candidate).lower()
            if key and key not in seen:
                break
            number += 1
            counter = f" {number}"
        seen.add(key)
        result.append(candidate)
    return result


# ------------------------------------------------------------------------------------ models

_JOINED = "models"  # how a file is called that holds several
_UNKNOWN = "unknown"


@dataclass(slots=True)
class _Model:
    name: str
    color: str  # with the opacity as a fourth pair of digits
    transform: list[list[float]]
    mesh: Mesh
    version: MeshVersion
    blob: Blob
    provenance: Provenance

    @property
    def moved(self) -> bool:
        return not same_matrix(self.transform, IDENTITY)

    @property
    def kind(self) -> str:
        """What the exported surface is. A plan that moves a model simulates, as one that cuts it."""
        if self.moved or self.mesh.origin == "simulation":
            return "simulated"
        return self.version.kind

    @property
    def source(self) -> str:
        """How this version was made, in the words of the interface. The case can have another one by now."""
        if self.mesh.origin == "simulation":
            return "simulation"
        return self.provenance.method or _UNKNOWN

    @property
    def method(self) -> str | None:
        """How the voxels behind it were found, for what a plan has made those of the structure that it was
        cut from. None for what was imported, and for a piece of which nothing tells."""
        if self.mesh.origin == "imaging":
            return self.source
        found = self.provenance.method
        return None if found == "imported" else found

    @property
    def estimated(self) -> bool:
        return self.provenance.estimated

    @property
    def drawn(self) -> bool:
        """Whether a person has edited the segmentation behind it: an estimate is still called one then."""
        return self.source == "edited" or (
            self.mesh.origin != "simulation" and self.provenance.edited is not None
        )


def _which(word: str, holds: Sequence[bool]) -> list[str]:
    """The word for what holds for the surfaces of a file: with "partly" if it does for some of them."""
    return ([word] if all(holds) else [f"partly {word}"]) if any(holds) else []


def _named(model: _Model) -> tuple[str, str]:
    """The name of a model and what ``_label`` adds to it. An imported mask, and so its surface, can be called
    "Tumor, simulated" already, which is not said twice."""
    name, label = model.name, _label([model])
    for word in ("simulated", "estimated"):
        if f", {word}" in label:
            name = name.removesuffix(f", {word}")
    return name, label


def _state(models: Sequence[_Model]) -> str:
    """A number for what a plan has made of the surfaces in a file and where it has put them.

    Two steps can move one version to two places, and the name of a joined file has no room for the
    versions in it. Empty where a name tells enough without it. Digits, because whoever takes a file
    back looks for a structure in the words of its name.
    """
    if all(model.kind == "original" for model in models) or (len(models) == 1 and not models[0].moved):
        return ""
    placed = sorted(
        f"{model.version.sha256} {[round(value, 6) + 0.0 for row in model.transform for value in row]}"
        for model in models
    )
    return f"{int(hashlib.sha256(' '.join(placed).encode()).hexdigest()[:12], 16) % 1_000_000:06d}"


def _label(models: Sequence[_Model]) -> str:
    """What a name says of surfaces that are not plain reconstructions: ", estimated, simulated v3".

    "Edited" stands for the segmentation or for the surface itself, then with its version: ", edited v2".
    The number of its version tells one state of a model from another. A model that was moved and a joined
    file have the number of ``_state`` as well. After the kind stands what keeps a model from fitting the
    images: ", not aligned" and ", outdated".
    """
    words = _which("estimated", [model.estimated for model in models])
    words += _which(f"source {_UNKNOWN}", [model.source == _UNKNOWN for model in models])
    words += _which("edited", [model.drawn or model.kind == "edited" for model in models])
    words += _which("simulated", [model.kind == "simulated" for model in models])
    if len(models) == 1 and models[0].kind != "original":
        words[-1] += f" v{models[0].version.number}"
        if models[0].moved:  # the version does not say where the plan has put it
            words.append(f"moved {_state(models)}")
    words += _which("not aligned", [model.provenance.aligned is False for model in models])
    words += _which("outdated", [model.provenance.outdated is True for model in models])
    if len(models) > 1:
        state = [number] if (number := _state(models)) else []
        if len(" ".join([_JOINED, *words, *state])) > _STEM:
            # Every word has to be there. What holds for all surfaces comes first, "partly" is said once
            some = [word for word in words if word.startswith("partly ")]
            words = [word for word in words if word not in some]
            words.append(", ".join(some).replace(", partly ", ", "))
        words += state
    return "".join(f", {word}" for word in words)


def _marks(models: Sequence[_Model], fmt: str = "") -> dict[str, str]:
    """What the header of a file says about its surfaces, the most important first."""
    marks: dict[str, str] = {}
    sources = {model.source for model in models}
    if any(model.estimated for model in models):  # a flap of an estimated skull is one, too
        sources.add("estimated")
    for key, order, found in (
        ("KIND", (*VERSION_KIND,), {model.kind for model in models}),
        ("SOURCE", (*METHOD, "simulation"), sources),
    ):
        known = [word for word in order if word in found]
        marks[key] = "+".join([*known, *sorted(found.difference(order))])
    if len(models) == 1 and models[0].kind != "original":  # of which there is only one version
        marks["VERSION"] = str(models[0].version.number)
        if models[0].moved:
            marks["MOVED"] = "yes"
    # That of an STL file has no room for it beside what matters more
    if fmt != "stl" and (state := _state(models)):
        marks["STATE"] = state
    for key, answer, holds in (
        ("ALIGNED", "no", [model.provenance.aligned is False for model in models]),
        ("OUTDATED", "yes", [model.provenance.outdated is True for model in models]),
        # Not a second word of SOURCE, which has one for each of several surfaces
        ("EDITED", "yes", [model.drawn for model in models]),
    ):
        if any(holds):
            marks[key] = answer if all(holds) else "partly"
    return marks


def _models(ctx: CaseContext, wanted: ModelExportIn) -> list[_Model]:
    ids = {item.mesh_version_id for item in wanted.items}
    query = (
        select(MeshVersion, Mesh, Blob)
        .join(Mesh, Mesh.id == MeshVersion.mesh_id)
        .join(Blob, Blob.id == MeshVersion.geometry_blob_id)
        .where(MeshVersion.id.in_(ids), MeshVersion.case_id == ctx.case.id)
    )
    found = {row[0].id: row for row in ctx.db.execute(query)}
    if len(found) < len(ids):
        raise not_found("model version")
    rows = [found[item.mesh_version_id] for item in wanted.items]
    traced = trace(ctx.db, ctx.case, ids)
    models = []
    for item, (version, mesh, blob) in zip(wanted.items, rows, strict=True):
        transform = IDENTITY
        if item.transform is not None:  # column by column, as in WebGL
            transform = [[item.transform[row + 4 * column] for column in range(4)] for row in range(4)]
            if not np.allclose(transform[3], (0, 0, 0, 1), atol=1e-9):
                raise invalid("A transform must be affine: its last row has to be 0, 0, 0, 1.")
            if abs(np.linalg.det(matrix(transform)[:3, :3])) < 1e-12:
                raise invalid("A transform must not flatten the model.")
        name, color = item.name or mesh.name, item.color or mesh.color
        if item.opacity < 1:
            color += f"{round(255 * item.opacity):02x}"
        models.append(_Model(name, color, transform, mesh, version, blob, traced[version.id]))
    triangles = sum(model.version.triangle_count for model in models)
    vertices = sum(model.version.vertex_count for model in models)
    if 12 * (triangles + vertices) > ctx.rt.settings.max_geometry_bytes:
        raise invalid(
            f"The selected models have {triangles:,} triangles in total, more than can be exported at once. "
            "Export them in smaller groups.",
            code="export_too_large",
        )
    return models


def _placed(geometry: MeshGeometry, transform: list[list[float]]) -> MeshGeometry:
    if same_matrix(transform, IDENTITY):
        return geometry
    affine = matrix(transform)
    vertices = (geometry.vertices @ affine[:3, :3].T + affine[:3, 3]).astype(np.float32)
    faces = geometry.faces
    if np.linalg.det(affine[:3, :3]) < 0:  # a mirror image would show its inside
        faces = faces[:, ::-1].copy()
    return MeshGeometry(vertices, faces)


def _merged(geometries: Sequence[MeshGeometry]) -> MeshGeometry:
    offsets = np.cumsum([0, *(len(item.vertices) for item in geometries[:-1])])
    faces = [item.faces + offset for item, offset in zip(geometries, offsets, strict=True)]
    return MeshGeometry(
        np.concatenate([item.vertices for item in geometries]), np.concatenate(faces).astype(np.uint32)
    )


# So many saved states of a plan are read for a surface that it no longer shows. As a rule the first one
# after the surface was stored shows it
_LOOK_THROUGH = 20


def _folded(ctx: CaseContext, chosen: Sequence[_Model]) -> tuple[dict[str, float | None], set[str]]:
    """The flaps among the models that their plan has turned back, with the volume each was cut with.

    Null for a flap that was changed after it was turned back: then only the volume with the fold is known.
    The second value has the simulated surfaces of which no saved state of a plan tells whether they are one.
    """
    of_plan = {model.version.id: model.version.plan_id for model in chosen if model.version.plan_id}
    cut_as: dict[str, str | None] = {}
    seen: set[str] = set()

    def look(data: bytes) -> None:
        for step in plan_content.read(plans.unpack(data)).steps:
            for item in step.objects:
                # A flap as it was cut is known as well: no step shows it, but the fold names it.
                seen.update({item.version_id, item.unfolded} & of_plan.keys())
                if item.folded and item.version_id in of_plan:
                    cut_as[item.version_id] = item.unfolded

    for plan in ctx.db.scalars(select(Plan).where(Plan.id.in_(set(of_plan.values())))):
        look(plans.current(ctx.db, plan).data)
    simulated = [model.version for model in chosen if model.version.kind == "simulated"]
    for version in simulated:
        if version.id in seen or not version.plan_id:
            continue
        saved = (
            select(PlanVersion.data)
            .where(PlanVersion.plan_id == version.plan_id, PlanVersion.created_at >= version.created_at)
            .order_by(PlanVersion.revision)
            .limit(_LOOK_THROUGH)
        )
        for data in ctx.db.scalars(saved):
            look(data)
            if version.id in seen:
                break
    query = select(MeshVersion.id, MeshVersion.volume_ml).where(MeshVersion.id.in_(set(cut_as.values())))
    volumes = {row.id: row.volume_ml for row in ctx.db.execute(query)}
    known = {version_id: volumes.get(unfolded) for version_id, unfolded in cut_as.items()}
    return known, {version.id for version in simulated} - seen


def _model_entry(
    model: _Model,
    geometry: MeshGeometry,
    files: list[str],
    folded: dict[str, float | None],
    unclear: set[str],
) -> dict[str, Any]:
    version, moved, edited = model.version, model.moved, model.provenance.edited
    metrics = engine.mesh_metrics(geometry) if moved else None
    volume = version.volume_ml
    if metrics is not None:
        volume = None if metrics.volume_mm3 is None else metrics.volume_mm3 / 1000
    entry = {
        "name": model.name,
        "files": files,
        "structure": model.mesh.structure,
        # "simulated" surfaces show a surgical step, not the anatomy in the images. The stored version is
        # of another kind if the plan has only moved it, which "transform_rows" tells
        "kind": model.kind,
        "stored_kind": version.kind,
        "version": version.number,
        "version_label": version.label,
        "source_method": model.method,
        # How much of the voxels a person has changed. Null if nobody has, or if nothing tells
        "source_edited_fraction": edited.share if edited and model.mesh.origin == "imaging" else None,
        "volume_ml": volume,
        "area_cm2": metrics.area_mm2 / 100 if metrics else version.area_cm2,
        "vertices": version.vertex_count,
        "triangles": version.triangle_count,
        "closed": version.watertight,
        "mesh_id": model.mesh.id,
        "mesh_version_id": version.id,
        "stored_geometry_sha256": version.sha256,
        # Null is what nothing tells, for example where the images of an imported model lie
        "aligned": model.provenance.aligned,
        "outdated": model.provenance.outdated,
    }
    if model.provenance.coordinates:
        entry["coordinates"] = model.provenance.coordinates
    if moved:
        entry["transform_rows"] = model.transform
    if version.id in folded:  # which changes the volume, not the tissue
        before, scale = folded[version.id], abs(np.linalg.det(matrix(model.transform)[:3, :3]))
        entry |= {"folded": True, "volume_before_folding_ml": None if before is None else before * scale}
    elif version.id in unclear:  # null: no saved state of a plan shows it, so nothing tells
        entry["folded"] = None
    return entry


def models(ctx: CaseContext, wanted: ModelExportIn) -> Download:
    chosen = _models(ctx, wanted)
    folded, unclear = _folded(ctx, chosen)
    ctx.db.commit()  # what follows takes a while and must not keep others from writing
    # A file may travel alone, so the name of a model says when it is not a plain reconstruction
    names = _distinct(_named(model) for model in chosen)
    geometries = [_placed(surfaces.read_geometry(ctx.vault, model.blob), model.transform) for model in chosen]
    # Name, surface, color and, as the fourth member, what the header of the file says about it
    fmt, space = wanted.format, "RAS" if wanted.format == "glb" else wanted.space
    items: list[Any] = [
        (name, geometry, model.color, _marks([model], fmt))
        for name, geometry, model in zip(names, geometries, chosen, strict=True)
    ]
    files: list[tuple[str, bytes]] = []
    belonging: list[list[str]] = []
    if wanted.combined and len(items) > 1:
        whole = f"{_JOINED}{_label(chosen)}"
        if fmt in ("stl", "ply"):  # these formats hold one surface
            colors = [
                (model.color, len(part.vertices)) for model, part in zip(chosen, geometries, strict=True)
            ]
            items = [(whole, _merged(geometries), colors, _marks(chosen, fmt))]
        files = engine.export_mesh(items, fmt, space)
        if fmt == "glb":  # one file without a list of contents, like the joined ones above
            files = [(f"{_stem(whole)}.glb", content) for _, content in files]
        belonging = [[name for name, _ in files]] * len(chosen)
    else:
        for item in items:
            made = engine.export_mesh([item], fmt, space)
            files += made
            belonging.append([name for name, _ in made])
    manifest = {
        "unit": "m" if fmt == "glb" else "mm",
        "coordinate_system": "glTF, with a root node that converts from RAS millimeters"
        if fmt == "glb"
        else space,
        "coordinates": _MODELS if ctx.case.reference_series_id else _NO_IMAGES,
        "reference_series_id": ctx.case.reference_series_id,
        "models": [
            _model_entry(model, geometry, names_of, folded, unclear)
            for model, geometry, names_of in zip(chosen, geometries, belonging, strict=True)
        ],
    }
    kinds = [model.kind for model in chosen]
    ctx.audit(
        "export.models",
        "case",
        ctx.case.id,
        {
            "format": fmt,
            "coordinates": space,
            "models": len(chosen),
            **{kind: kinds.count(kind) for kind in ("original", "edited", "simulated") if kind in kinds},
        },
    )
    return _package(ctx.case, "models", files, manifest)


# ----------------------------------------------------------------------------- segmentations


def segmentations(ctx: CaseContext, wanted: SegmentationExportIn) -> Download:
    query = (
        select(Segmentation, SegmentationVersion, Series, Blob)
        .join(
            SegmentationVersion,
            (SegmentationVersion.segmentation_id == Segmentation.id)
            & (SegmentationVersion.version == Segmentation.version),
        )
        .join(Series, Series.id == Segmentation.series_id)
        .join(Blob, Blob.id == SegmentationVersion.blob_id)
        .where(Segmentation.id.in_(wanted.segmentation_ids), Segmentation.case_id == ctx.case.id)
    )
    found = {row[0].id: row for row in ctx.db.execute(query)}
    if len(found) < len(wanted.segmentation_ids):
        raise not_found("segmentation")
    groups: dict[str, list[Any]] = {}
    for segmentation_id in wanted.segmentation_ids:
        row = found[segmentation_id]
        groups.setdefault(row[2].id, []).append(row)
    originals = {
        series_id: ctx.db.get(Blob, rows[0][2].originals_blob_id) if rows[0][2].originals_blob_id else None
        for series_id, rows in groups.items()
    }
    reference, aligned = ctx.case.reference_series_id, Placement(ctx.db, ctx.case).aligned()
    started = masks.began(ctx.db, wanted.segmentation_ids)
    ctx.db.commit()
    files: list[tuple[str, bytes]] = []
    entries = []
    moved = False
    for number, (series_id, rows) in enumerate(groups.items(), 1):
        series: Series = rows[0][2]
        folder = f"series_{number}_{series.sequence.lower()}/" if len(groups) > 1 else ""
        made = _masks_of_series(ctx, series, rows, originals[series_id], wanted)
        files += [(folder + name, content) for name, content in made]
        names = [folder + name for name, _ in made]
        listed = [_mask_entry(item, version, series, started.get(item.id)) for item, version, _, _ in rows]
        entries.append(_series_entry(series, names, series.id in aligned) | {"segmentations": listed})
        moved = moved or not same_matrix(series.to_world, IDENTITY)
    ctx.audit(
        "export.segmentations",
        "case",
        ctx.case.id,
        {"format": wanted.format, "segmentations": len(found), "combined": wanted.combined},
    )
    # A mask stays on the grid of its images. Where a registration has moved them, only the list of
    # contents says how to get from there to the models
    manifest = {"reference_series_id": reference, "series": entries}
    return _package(ctx.case, "segmentations", files, manifest, bare=not moved)


# Where the numbers of a file lie (docs/API.md section 1)
_IN_WORLD = "Case world: the coordinates of the reference series, in which models are exported."
_MODELS = (
    "Case world: the coordinates of the reference series. A model for which this does not hold, or is not "
    'known, says so in "coordinates".'
)
_NO_IMAGES = "Case world. The case has no images, so these are the coordinates that its models came with."
_ROWS = "4 x 4, row by row, for x right, y anterior and z superior in millimeters."
_OWN = (
    "The coordinates of this series. to_world_rows leads from them to the case world, the coordinates of "
    f"the reference series, in which models are exported: {_ROWS}"
)
_APART = (
    "The coordinates of this series. It is not aligned with the reference series, so its place in the case "
    "world is not confirmed. to_world_rows leads to where NeurOptra puts the models that are built from "
    f"it: {_ROWS}"
)


def _series_entry(series: Series, files: list[str], aligned: bool) -> dict[str, Any]:
    """The files of a series and where their voxels lie: masks and images keep the place of the scan."""
    unmoved = same_matrix(series.to_world, IDENTITY)
    return {
        "series_id": series.id,
        "sequence": series.sequence,
        "files": files,
        "aligned": aligned,
        "coordinates": _APART if not aligned else _IN_WORLD if unmoved else _OWN,
        # Also of a series whose place is not confirmed: its models have been built there
        "to_world_rows": series.to_world,
    }


def _mask_entry(
    item: Segmentation, version: SegmentationVersion, series: Series, started: str | None
) -> dict[str, Any]:
    """A mask with the figures that the application shows. Its voxels lie in the scan itself."""
    note = masks.size_note(version.voxel_count, series)
    said = masks.account(item, version.edited_fraction, started).limitations
    return {
        "name": item.name,
        "structure": item.structure,
        "method": version.method,
        "review_status": item.review_status,
        "version": item.version,
        "voxels": version.voxel_count,
        # In the case, where models are measured as well. An affine registration changes the size of a scan
        "volume_ml": masks.world_volume_ml(version.voxel_count, series),
        "volume_in_scan_ml": version.volume_ml,
        "edited_fraction": version.edited_fraction,
        "limitations": [*said, note] if note else said,
    }


def _masks_of_series(
    ctx: CaseContext, series: Series, rows: list[Any], originals: Blob | None, wanted: SegmentationExportIn
) -> list[tuple[str, bytes]]:
    loaded = [
        (
            item.name,
            item.structure,
            item.color,
            masks.to_array(ctx.vault.read(blob, size=series.voxels), series),
            MaskOrigin(
                builds.method_of(item, version),
                item.review_status,
                item.algorithm,
                edited=version.method == "edited" or version.edited_fraction is not None,
                simulated=builds.is_called_simulated(item),
            ),
        )
        for item, version, _, blob in rows
    ]

    def export(source: list[Path]) -> list[tuple[str, bytes]]:
        header = images.header(series)
        return engine.export_masks(
            loaded, matrix(series.affine), header, source, wanted.format, wanted.combined
        )

    if wanted.format == "dicom-seg" and series.source_format == "dicom" and originals is not None:
        with ctx.rt.work.directory("export") as directory:
            return export(unpack_originals(ctx.vault, originals, directory))
    return export([])


def unpack_originals(vault: CaseVault, originals: Blob, directory: Path) -> list[Path]:
    """The stored source files of a series, in their order and under neutral names."""
    archive_path = directory / "originals.zip"
    with archive_path.open("xb") as output:
        for part in vault.open(originals.id):
            output.write(part)
    paths = []
    with zipfile.ZipFile(archive_path) as archive:
        for number, info in enumerate(archive.infolist()):
            path = directory / f"{number:06d}"
            with archive.open(info) as source, path.open("xb") as target:
                while part := source.read(1024 * 1024):
                    target.write(part)
            paths.append(path)
    archive_path.unlink()
    return paths


# ----------------------------------------------------------------------------------- series


def series_file(
    ctx: ItemContext[Series], fmt: Literal["nifti", "nrrd", "original"]
) -> tuple[Download, int | None]:
    """The images of a series, and the length of the answer when it is known."""
    series, vault = ctx.item, ctx.vault
    title = series.description or series.sequence
    if fmt == "original":
        blob = ctx.db.get(Blob, series.originals_blob_id) if series.originals_blob_id else None
        if blob is None:
            raise conflict(
                "no_original",
                "This series was computed by NeurOptra, so there are no source files. Download it as "
                "NIfTI or NRRD.",
            )
        name = file_name(ctx.case.case_identifier, title, "original files", extension="zip")
        return Download(name, vault.open(blob.id)), blob.size
    moved = not same_matrix(series.to_world, IDENTITY)
    aligned = moved and series.id in Placement(ctx.db, ctx.case).aligned()
    reference = ctx.case.reference_series_id
    volume = images.load(ctx.rt.db, vault, series)
    content, extension = engine.write_volume(volume.data, volume.affine, fmt)
    if not moved:
        name = file_name(ctx.case.case_identifier, title, extension=extension.lstrip("."))
        return Download(name, content), len(content)
    # The file keeps the coordinates of the scan. A registration has moved the series away from them,
    # so the way to the case world goes with it, as for its masks
    inside = file_name(title, extension=extension.lstrip("."))
    manifest = {"reference_series_id": reference, "series": [_series_entry(series, [inside], aligned)]}
    return _package(ctx.case, title, [(inside, content)], manifest, bare=False), None


# ----------------------------------------------------------------------------- measurements

_COLUMNS = (
    "Case",
    "Plan",
    "Revision",
    "Step number",
    "Step",
    "Kind",
    "Label",
    "Type",
    "Value",
    "Unit",
    "Anatomy",
    "Measured on",
    "Structures",
    "Points (x y z in mm; x right, y anterior, z superior)",
    "Time (UTC)",
    # Whether the step still shows what a value on the model was taken on. New columns come last
    "Still fits",
    "Path",
    "Surface",
    "Source",
)
_FITS = {True: "Yes", False: "No", None: "Not known"}


def _written(points: Iterable[plan_content.Vec3]) -> str:
    return "; ".join(" ".join(f"{part:.2f}" for part in point) for point in points)


def mesh_names(db: Session, case_id: str) -> dict[str, str]:
    """Names by mesh id. Deleted meshes are included: earlier steps still show them."""
    return {row[0]: row[1] for row in db.execute(select(Mesh.id, Mesh.name).where(Mesh.case_id == case_id))}


def cavities_of(db: Session, case_id: str) -> frozenset[str]:
    """The meshes that stand for what was taken out."""
    return frozenset(db.scalars(select(Mesh.id).where(Mesh.case_id == case_id, Mesh.structure == "cavity")))


def measurements_csv(db: Session, case: Case, plan: Plan) -> Download:
    """One row for each measurement and result, and for the figures of the paths, the surfaces and the
    resection. The table names its case, in the file and in every row."""
    names = mesh_names(db, plan.case_id)
    content = plan_content.read(plans.unpack(plans.current(db, plan).data), cavities_of(db, plan.case_id))
    wanted = {version_id for value in content.measurements for version_id in value.mesh_version_ids}
    owners: dict[str, str] = {}
    if wanted:
        query = select(MeshVersion.id, MeshVersion.mesh_id).where(
            MeshVersion.case_id == plan.case_id, MeshVersion.id.in_(sorted(wanted)[:5000])
        )
        owners = {row[0]: names.get(row[1], "") for row in db.execute(query)}
    more = figures.of_plan(db, case, content)

    def rows() -> Iterator[tuple[Any, ...]]:
        for value in (*content.measurements, *content.results):
            result = value.kind == "operation"
            yield (
                case.case_identifier,
                plan.name,
                plan.revision,
                value.step_number,
                value.step,
                "Result of an operation" if result else "Measurement",
                f"{value.operation}: {value.label}" if result else value.label,
                "" if result else measurement(value.kind),
                None if value.number is None else round(value.number, 4),
                value.unit,
                ANATOMY[value.simulated],
                value.source,
                ", ".join(dict.fromkeys(filter(None, map(owners.get, value.mesh_version_ids)))),
                _written(value.points),
                value.created_at,
                "" if result or value.source == "Images" else _FITS[value.fits],
                value.path,
                "",
                "",
            )
        for figure in more:
            yield (
                case.case_identifier,
                plan.name,
                plan.revision,
                figure.step.number,
                figure.step.name,
                figure.kind,
                figure.label,
                figure.type,
                None if figure.value is None else round(figure.value, 4),
                figure.unit,
                figure.anatomy,
                "" if figure.path else "Model",
                figure.structure,
                _written(figure.points),
                "",
                "",
                figure.path,
                figure.surface,
                figure.source,
            )

    name = file_name(case.case_identifier, plan.name, "measurements", extension="csv")
    return Download(name, csv_stream(_COLUMNS, rows()))
