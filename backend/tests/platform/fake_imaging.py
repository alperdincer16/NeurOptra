"""Small stand-ins for the imaging library with the signatures of ``imaging/types.py``.

They read files made by :func:`image_file` and :func:`mask_file`, so that tests of the platform
do not depend on file formats, and finish at once.
"""

from __future__ import annotations

import io
import json
from pathlib import Path

import numpy as np

from neuroptra.imaging.types import (
    Capability,
    DataWarning,
    Deviation,
    ImagingError,
    ImportedMask,
    ImportedMesh,
    ImportedTractogram,
    IngestResult,
    Mask,
    MeshBuild,
    MeshGeometry,
    RegistrationResult,
    SampleCase,
    SegmentationOutcome,
    Volume,
)
from neuroptra.meshing.build import mesh_metrics
from neuroptra.meshing.codec import decode_npmg

DIMS = (8, 7, 6)
AFFINE = np.array([[2.0, 0, 0, -8], [0, 2, 0, -7], [0, 0, 3, -9], [0, 0, 0, 1]])


# ------------------------------------------------------------------------------ test files


def _file(array, **info) -> bytes:
    out = io.BytesIO()
    np.savez(out, array=array, info=json.dumps(info))
    return out.getvalue()


def image_file(sequence="T1", *, seed=0, dims=DIMS, affine=AFFINE, frames=1, **info) -> bytes:
    shape = dims if frames == 1 else (*dims, frames)
    data = np.random.default_rng(seed).integers(0, 1000, shape, dtype=np.int16)
    return _file(data, what="image", sequence=sequence, affine=np.asarray(affine).tolist(), **info)


def box(dims=DIMS, start=(2, 2, 1), stop=(6, 5, 4)):
    mask = np.zeros(dims, dtype=np.uint8)
    mask[tuple(slice(a, b) for a, b in zip(start, stop, strict=True))] = 1
    return mask


def mask_file(mask=None, *, structure="tumor", affine=AFFINE) -> bytes:
    data = box() if mask is None else mask
    return _file(data, what="mask", structure=structure, affine=np.asarray(affine).tolist())


def tract_file(count=5) -> bytes:
    return _file(np.arange(count * 9, dtype=np.float32).reshape(-1, 3), what="tracts", count=count)


def cuboid(low=(0, 0, 0), high=(10, 10, 10)) -> MeshGeometry:
    """A closed box with outward triangles."""
    corners = [[x, y, z] for z in (0, 1) for y in (0, 1) for x in (0, 1)]
    low, high = np.asarray(low, float), np.asarray(high, float)
    vertices = np.asarray(corners) * (high - low) + low
    faces = [
        [0, 2, 1], [1, 2, 3], [4, 5, 6], [5, 7, 6], [0, 1, 4], [1, 5, 4],
        [2, 6, 3], [3, 6, 7], [0, 4, 2], [2, 4, 6], [1, 3, 5], [3, 7, 5],
    ]  # fmt: skip
    return MeshGeometry(vertices.astype(np.float32), np.asarray(faces, dtype=np.uint32))


# ------------------------------------------------------------------------------ the library


def ingest_files(files, options, references, workdir: Path, progress) -> IngestResult:
    result = IngestResult()
    for number, path in enumerate(files):
        progress.report(number / len(files), "Reading the files")
        if path.suffix == ".npmg":
            result.meshes.append(ImportedMesh(path.stem, decode_npmg(path.read_bytes()), path))
            continue
        if path.suffix == ".crash":
            raise RuntimeError(f"cannot read {path}")
        if path.suffix == ".refuse":
            raise ImagingError("bad_study", "The study is damaged.")
        try:
            with np.load(path) as content:
                array, info = content["array"], json.loads(str(content["info"]))
        except (OSError, ValueError, KeyError):
            result.rejected.append((path.name, "This is not an image."))
            continue
        if info["what"] == "tracts":
            offsets = np.arange(info["count"] + 1, dtype=np.uint32) * 3
            result.tractograms.append(ImportedTractogram(path.stem, "tck", offsets, array, path))
            continue
        affine = np.asarray(info["affine"])
        if info["what"] == "mask":
            _add_mask(result, path, array, affine, info, references)
            continue
        result.volumes.append(
            Volume(
                data=array,
                affine=affine,
                modality="CT" if info["sequence"] in ("CT", "CTA") else "MR",
                sequence=options.sequence or info["sequence"],
                sequence_source="user" if options.sequence else "header",
                description=info.get("description", path.stem),
                unit=info.get("unit", "a.u."),
                frame_of_reference_uid=info.get("frame"),
                study_uid=info.get("study"),
                series_uid=info.get("uid"),
                acquisition_plane="axial",
                metadata={"echo_time_ms": 3.5}
                | ({"role": "activation"} if options.kind == "activation" else {})
                | info.get("metadata", {}),
                warnings=[DataWarning("thick_slices", "info", "The slices are 3 mm apart.")],
                source_files=[path],
                deidentified=options.deidentify,
            )
        )
    return result


def _add_mask(result, path, array, affine, info, references) -> None:
    mask = Mask(array, path.stem, info["structure"], "imported")
    for index, reference in enumerate(references):
        if reference.dims == array.shape and np.allclose(reference.affine, affine):
            result.masks.append(ImportedMask(mask, None, index, path))
            return
    for index, volume in enumerate(result.volumes):
        if volume.dims == array.shape and np.allclose(volume.affine, affine):
            result.masks.append(ImportedMask(mask, volume, None, path, index))
            return
    grid = Volume(array, affine, "OTHER", "OTHER", "inferred", path.stem)
    result.masks.append(ImportedMask(mask, grid, None, path))


def intensity_summary(volume: Volume) -> dict[str, float]:
    low, p01, middle, p99, high = np.percentile(volume.data, (0, 1, 50, 99, 100)).tolist()
    return {"min": low, "max": high, "p01": p01, "p50": middle, "p99": p99}


def default_window(volume: Volume) -> tuple[float, float]:
    return 500.0, 1000.0


def thumbnail_png(volume: Volume, size: int = 256) -> bytes:
    from PIL import Image

    out = io.BytesIO()
    middle = volume.data.reshape(*volume.dims, -1)[:, :, volume.dims[2] // 2, 0]
    Image.fromarray(np.uint8(np.int64(middle) % 256)).save(out, "PNG")
    return out.getvalue()


def register(fixed: Volume, moving: Volume, mode: str, progress) -> RegistrationResult:
    progress.report(0.5, "Comparing the images")
    matrix = np.eye(4)
    matrix[:3, 3] = (1.0, 2.0, 3.0)
    resampled = None
    if mode == "deformable":
        resampled = Volume(
            data=np.ones(fixed.dims, dtype=np.int16),
            affine=fixed.affine,
            modality=moving.modality,
            sequence=moving.sequence,
            sequence_source="inferred",
            description="Deformed",
            source_format="derived",
        )
    checks = [("Overlap", True, "The images overlap by 90 %.")]
    return RegistrationResult(matrix, "mutual information", -0.2, -0.6, 0.3, 0.9, "good", checks, resampled)


def capabilities(volume_header: Volume, others: list[Volume]) -> list[Capability]:
    contrast = volume_header.sequence == "T1C"
    reason = "" if contrast else "This needs a T1 series with contrast."
    kind, yields = ("classical", "automated") if contrast else ("manual", None)
    return [Capability("tumor", "Tumor", "Lesion", contrast, kind, yields, reason, ["T1C"])]


def segment(
    volume: Volume, structures: list[str], progress, companions=(), workdir: Path | None = None
) -> SegmentationOutcome:
    outcome = SegmentationOutcome([], [])
    for number, key in enumerate(structures):
        progress.report(number / len(structures), "Finding the structures")
        if key == "tumor":
            algorithm = {"name": "Threshold", "version": "1", "kind": "classical", "params": {}}
            outcome.masks.append(
                Mask(
                    box(volume.dims), "Tumor", key, "automated", algorithm, (0.8, "contrast"), ["Test only."]
                )
            )
        else:
            outcome.skipped.append((key, "Draw this structure by hand."))
    return outcome


def mask_quality(mask) -> dict:
    return {
        "components": 1,
        "largest_component_fraction": 1.0,
        "holes": 0,
        "touches_border": False,
        "notes": [],
    }


def model_registry() -> list[dict]:
    return []


def mesh_from_mask(mask, affine, *, smoothing="standard", max_deviation_mm=None, progress) -> MeshBuild:
    """A box around the mask in world coordinates; smoother settings make it a little smaller."""
    progress.report(0.5, "Building the surface")
    inside = np.argwhere(mask)
    if not len(inside):
        raise ImagingError("empty_mask", "The mask is empty.")
    margin = {"none": 0.5, "light": 0.45, "standard": 0.4, "strong": 0.3}[smoothing]
    geometry = cuboid(inside.min(axis=0) - margin, inside.max(axis=0) + margin)
    geometry.vertices = (geometry.vertices @ affine[:3, :3].T + affine[:3, 3]).astype(np.float32)
    deviation = Deviation(0.4, 0.1, max_deviation_mm or 0.5)
    return MeshBuild(geometry, geometry, mesh_metrics(geometry), deviation, ["Made by a test."])


def build_sample(name: str, progress) -> SampleCase:
    progress.report(0.5, "Drawing the images")
    volume = Volume(np.ones(DIMS, dtype=np.int16), AFFINE, "MR", "T1C", "header", "Sample", window=(1, 2))
    return SampleCase(
        case_identifier="SAMPLE-1",
        name="A sample tumor",
        pathology="Meningioma",
        region="cranial",
        procedure="Craniotomy",
        notes="Synthetic.",
        volumes=[volume],
        masks=[(0, Mask(box(), "Tumor", "tumor", "automated"))],
    )


OVERRIDES = {
    "imaging.ingest:ingest_files": ingest_files,
    "imaging.volume:intensity_summary": intensity_summary,
    "imaging.volume:default_window": default_window,
    "imaging.volume:thumbnail_png": thumbnail_png,
    "imaging.registration:register": register,
    "segmentation.auto:capabilities": capabilities,
    "segmentation.auto:segment": segment,
    "segmentation.auto:mask_quality": mask_quality,
    "segmentation.auto:model_registry": model_registry,
    "meshing.build:mesh_from_mask": mesh_from_mask,
    "samples:build_sample": build_sample,
}
