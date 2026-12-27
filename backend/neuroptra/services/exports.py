"""Files people take with them (docs/API.md section 12).

An export states where each surface or mask comes from. An archive carries that in
``manifest.json``; a single file only has its name and header for it.
"""

from __future__ import annotations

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
from neuroptra.imaging.types import MeshGeometry
from neuroptra.models import Blob, Case, Mesh, MeshVersion, Plan, Segmentation, SegmentationVersion, Series
from neuroptra.schemas.cases import ModelExportIn, SegmentationExportIn
from neuroptra.services import images, masks, plan_content, plans, surfaces
from neuroptra.services.tables import csv_stream
from neuroptra.services.values import IDENTITY, file_name, matrix, same_matrix
from neuroptra.services.wording import ANATOMY, NOTICE, humanize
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


def _package(case: Case, title: str, files: list[tuple[str, bytes]], manifest: dict[str, Any]) -> Download:
    """A single file as it is, several in an archive with a list of contents."""
    if len(files) == 1:
        name, content = files[0]
        base, dot, extension = name.partition(".")
        return Download(file_name(case.case_identifier, base, extension=extension if dot else "bin"), content)
    head = {
        "application": "NeurOptra",
        "application_version": neuroptra.__version__,
        "created_at": _stamp(),
        "notice": NOTICE,
        "case_identifier": case.case_identifier,
    }
    text = json.dumps({**head, **manifest}, indent=2, ensure_ascii=False).encode()
    content = images.zip_stream([*files, ("manifest.json", text)])
    return Download(file_name(case.case_identifier, title, extension="zip"), content)


def _distinct(names: Iterable[str]) -> list[str]:
    """Names that are still different after the exporters have reduced them to plain characters."""
    seen: set[str] = set()
    result = []
    for name in names:
        candidate, number = name, 1
        while (key := re.sub(r"[^a-z0-9+-]+", "_", candidate.lower()).strip("_")) in seen or not key:
            number += 1
            candidate = f"{name} {number}"
        seen.add(key)
        result.append(candidate)
    return result


# ------------------------------------------------------------------------------------ models


@dataclass(slots=True)
class _Model:
    name: str
    color: str
    transform: list[list[float]]
    mesh: Mesh
    version: MeshVersion
    blob: Blob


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
    models = []
    for item in wanted.items:
        version, mesh, blob = found[item.mesh_version_id]
        transform = IDENTITY
        if item.transform is not None:  # column by column, as in WebGL
            transform = [[item.transform[row + 4 * column] for column in range(4)] for row in range(4)]
            if not np.allclose(transform[3], (0, 0, 0, 1), atol=1e-9):
                raise invalid("A transform must be affine: its last row has to be 0, 0, 0, 1.")
            if abs(np.linalg.det(matrix(transform)[:3, :3])) < 1e-12:
                raise invalid("A transform must not flatten the model.")
        models.append(
            _Model(item.name or mesh.name, item.color or mesh.color, transform, mesh, version, blob)
        )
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


def _model_entry(model: _Model, geometry: MeshGeometry, files: list[str]) -> dict[str, Any]:
    version, moved = model.version, not same_matrix(model.transform, IDENTITY)
    metrics = engine.mesh_metrics(geometry) if moved else None
    volume = version.volume_ml
    if metrics is not None:
        volume = None if metrics.volume_mm3 is None else metrics.volume_mm3 / 1000
    entry = {
        "name": model.name,
        "files": files,
        "structure": model.mesh.structure,
        # "simulated" surfaces show a surgical step, not the anatomy in the images
        "kind": version.kind,
        "version": version.number,
        "version_label": version.label,
        "source_method": model.mesh.source_method,
        "volume_ml": volume,
        "area_cm2": metrics.area_mm2 / 100 if metrics else version.area_cm2,
        "vertices": version.vertex_count,
        "triangles": version.triangle_count,
        "closed": version.watertight,
        "mesh_id": model.mesh.id,
        "mesh_version_id": version.id,
        "stored_geometry_sha256": version.sha256,
    }
    if moved:
        entry["transform_rows"] = model.transform
    return entry


def models(ctx: CaseContext, wanted: ModelExportIn) -> Download:
    chosen = _models(ctx, wanted)
    ctx.db.commit()  # what follows takes a while and must not keep others from writing
    names = _distinct(model.name for model in chosen)
    geometries = [_placed(surfaces.read_geometry(ctx.vault, model.blob), model.transform) for model in chosen]
    items = [(name, geometry, m.color) for name, geometry, m in zip(names, geometries, chosen, strict=True)]
    fmt, space = wanted.format, "RAS" if wanted.format == "glb" else wanted.space
    files: list[tuple[str, bytes]] = []
    belonging: list[list[str]] = []
    if wanted.combined and len(items) > 1:
        if fmt in ("stl", "ply"):  # these formats hold one surface
            items = [("models", _merged(geometries), chosen[0].color)]
        files = engine.export_mesh(items, fmt, space)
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
        "models": [
            _model_entry(model, geometry, names_of)
            for model, geometry, names_of in zip(chosen, geometries, belonging, strict=True)
        ],
    }
    kinds = [model.version.kind for model in chosen]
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
    ctx.db.commit()
    files: list[tuple[str, bytes]] = []
    entries = []
    for number, (series_id, rows) in enumerate(groups.items(), 1):
        series: Series = rows[0][2]
        folder = f"series_{number}_{series.sequence.lower()}/" if len(groups) > 1 else ""
        made = _masks_of_series(ctx, series, rows, originals[series_id], wanted)
        files += [(folder + name, content) for name, content in made]
        entries.append(_series_entry(series, rows, folder, [name for name, _ in made]))
    ctx.audit(
        "export.segmentations",
        "case",
        ctx.case.id,
        {"format": wanted.format, "segmentations": len(found), "combined": wanted.combined},
    )
    return _package(ctx.case, "segmentations", files, {"series": entries})


def _series_entry(series: Series, rows: list[Any], folder: str, files: list[str]) -> dict[str, Any]:
    return {
        "series_id": series.id,
        "sequence": series.sequence,
        "files": [folder + name for name in files],
        "segmentations": [
            {
                "name": item.name,
                "structure": item.structure,
                "method": version.method,
                "review_status": item.review_status,
                "version": item.version,
                "voxels": version.voxel_count,
                "volume_ml": version.volume_ml,
                "edited_fraction": version.edited_fraction,
                "limitations": item.limitations,
            }
            for item, version, _, _ in rows
        ],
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
        )
        for item, _, _, blob in rows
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
    volume = images.load(ctx.rt.db, vault, series)
    content, extension = engine.write_volume(volume.data, volume.affine, fmt)
    name = file_name(ctx.case.case_identifier, title, extension=extension.lstrip("."))
    return Download(name, content), len(content)


# ----------------------------------------------------------------------------- measurements

_COLUMNS = (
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
)


def mesh_names(db: Session, case_id: str) -> dict[str, str]:
    """Names by mesh id. Deleted meshes are included: earlier steps still show them."""
    return {row[0]: row[1] for row in db.execute(select(Mesh.id, Mesh.name).where(Mesh.case_id == case_id))}


def measurements_csv(db: Session, plan: Plan) -> Download:
    names = mesh_names(db, plan.case_id)
    content = plan_content.read(plans.unpack(plans.current(db, plan).data))
    wanted = {version_id for value in content.measurements for version_id in value.mesh_version_ids}
    owners: dict[str, str] = {}
    if wanted:
        query = select(MeshVersion.id, MeshVersion.mesh_id).where(
            MeshVersion.case_id == plan.case_id, MeshVersion.id.in_(sorted(wanted)[:5000])
        )
        owners = {row[0]: names.get(row[1], "") for row in db.execute(query)}

    def rows() -> Iterator[tuple[Any, ...]]:
        for value in (*content.measurements, *content.results):
            result = value.kind == "operation"
            yield (
                plan.name,
                plan.revision,
                value.step_number,
                value.step,
                "Result of an operation" if result else "Measurement",
                f"{value.operation}: {value.label}" if result else value.label,
                "" if result else humanize(value.kind),
                None if value.number is None else round(value.number, 4),
                value.unit,
                ANATOMY[value.simulated],
                value.source,
                ", ".join(dict.fromkeys(filter(None, map(owners.get, value.mesh_version_ids)))),
                "; ".join(" ".join(f"{part:.2f}" for part in point) for point in value.points),
                value.created_at,
            )

    return Download(file_name(plan.name, "measurements", extension="csv"), csv_stream(_COLUMNS, rows()))
