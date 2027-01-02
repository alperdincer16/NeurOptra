"""The seam between the imaging library and the platform.

The platform (API, jobs, database, storage) calls the functions documented at the end of
this module and exchanges only the types defined here. The imaging library implements
them without knowing about users, cases or storage.

Conventions, identical to docs/API.md section 1:

* Arrays are indexed ``[i, j, k]`` with +i ~ Right, +j ~ Anterior, +k ~ Superior after
  re-ordering to closest canonical axes. In memory they may be C or Fortran ordered;
  on the network ``i`` runs fastest, which :func:`from_wire` reads.
* Affines are 4x4 float64, voxel index -> RAS millimetres.
* Mesh vertices are float32 RAS millimetres, triangles uint32 and outward CCW.
"""

from __future__ import annotations

import errno
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Protocol

import numpy as np
import numpy.typing as npt

FloatArray = npt.NDArray[np.floating[Any]]
Affine = npt.NDArray[np.float64]
MaskArray = npt.NDArray[np.uint8]

Modality = Literal["MR", "CT", "OTHER"]
Sequence_ = Literal[
    "T1", "T1C", "T2", "FLAIR", "DWI", "ADC", "SWI", "CT", "CTA", "MRA", "MRV", "DTI", "FMRI", "PD", "OTHER"
]
# What can be the reference series of a case. Among images that are equally sharp, the first one comes first
ANATOMICAL: Sequence[str] = ("T1C", "T1", "CTA", "CT", "T2", "FLAIR", "MRA", "MRV", "PD", "SWI", "OTHER")
Severity = Literal["info", "warning", "error"]
Method = Literal["automated", "estimated", "manual", "edited", "imported"]
AlgorithmKind = Literal["classical", "atlas", "ai_model"]


class Cancelled(Exception):  # control flow, not an error
    """Raised by :meth:`Progress.report` when the user cancelled the job."""


class Progress(Protocol):
    def report(self, fraction: float, stage: str) -> None:
        """Publish progress (0..1) and a short present-tense stage text.

        Raises :class:`Cancelled` when the job should stop. Call it at least every few seconds.
        """


class NullProgress:
    def report(self, fraction: float, stage: str) -> None:
        return None


class ScaledProgress:
    """Maps a sub-task's 0..1 onto a window of the parent's progress."""

    def __init__(self, parent: Progress, start: float, end: float) -> None:
        self._parent, self._start, self._end = parent, start, end

    def report(self, fraction: float, stage: str) -> None:
        clipped = min(max(fraction, 0.0), 1.0)
        self._parent.report(self._start + (self._end - self._start) * clipped, stage)


# What the limitations of an imported mask say if its file, or the name of that, tells how it was made. It
# stands nowhere else, so such a mask is recognized by these words (services/builds.py)
TOLD = {
    "estimated": "says that it was estimated, not found in the images",
    "automated": "says that it was made automatically",
}
# The same if only the name of its file calls it simulated. What the file itself says is kept in other words
CALLED_SIMULATED = "Its file name says that it was simulated, so it may not show the anatomy in the images."


def of_the_server(problem: BaseException) -> bool:
    """Whether the memory or the disk of the server gave out. That says nothing about a file, and another
    attempt can help, so it ends the whole job (jobs/execution.py)."""
    its_own = (errno.ENOMEM, errno.ENOSPC, errno.EDQUOT, errno.EIO)
    return isinstance(problem, MemoryError) or (isinstance(problem, OSError) and problem.errno in its_own)


class ImagingError(Exception):
    """A problem with the user's data, with a message fit to show to them.

    ``code`` is stable and machine readable. Never put patient information in it.
    """

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(slots=True)
class DataWarning:
    code: str
    severity: Severity
    message: str


# Volume.metadata holds under this key the UID of the frame of reference as the files state it, if they were
# not de-identified. The series itself always carries the replaced one, so that any two can be compared
ORIGINAL_FRAME = "original_frame_of_reference"


@dataclass(slots=True)
class Volume:
    """A 3-D (or 4-D, frames last) image in canonical axis order."""

    data: npt.NDArray[Any]  # int16, uint8 or float32; [i, j, k] or [i, j, k, t]
    affine: Affine
    modality: Modality
    sequence: Sequence_
    sequence_source: Literal["header", "inferred", "user"]
    description: str = ""
    unit: str = "a.u."
    source_format: Literal["dicom", "nifti", "nrrd", "derived"] = "nifti"
    window: tuple[float, float] | None = None  # centre, width from the header, if any
    frame_of_reference_uid: str | None = None  # replaced with the salt of the case
    study_uid: str | None = None
    series_uid: str | None = None
    acquisition_plane: Literal["axial", "coronal", "sagittal", "oblique", "isotropic"] = "isotropic"
    metadata: dict[str, Any] = field(default_factory=dict)  # JSON-serialisable, no direct identifiers
    warnings: list[DataWarning] = field(default_factory=list)
    source_files: list[Path] = field(default_factory=list)  # files to preserve verbatim
    deidentified: bool = False
    derived_from: int | None = None  # index in IngestResult.volumes of the series it was calculated from

    @property
    def dims(self) -> tuple[int, int, int]:
        return self.data.shape[0], self.data.shape[1], self.data.shape[2]

    @property
    def frames(self) -> int:
        return self.data.shape[3] if self.data.ndim == 4 else 1

    @property
    def spacing(self) -> tuple[float, float, float]:
        s = np.linalg.norm(self.affine[:3, :3], axis=0)
        return float(s[0]), float(s[1]), float(s[2])

    @property
    def voxel_volume_mm3(self) -> float:
        return float(abs(np.linalg.det(self.affine[:3, :3])))

    @property
    def known_frames(self) -> set[str]:
        """The UID of its frame of reference in every form that is known."""
        return {uid for uid in (self.frame_of_reference_uid, self.metadata.get(ORIGINAL_FRAME)) if uid}

    @property
    def unstated(self) -> Literal["how", "where"] | None:
        """What the file leaves open: how the patient lies in it or only where. The affine is then made up."""
        if self.metadata.get("orientation_source") == "none":
            return "how"
        return "where" if any(warning.code == "no_position" for warning in self.warnings) else None


@dataclass(slots=True)
class Mask:
    data: MaskArray  # 0 or 1, same grid as its reference volume
    name: str
    structure: str  # key of the structure catalogue
    method: Method
    algorithm: dict[str, Any] | None = None  # {name, version, kind, params}
    confidence: tuple[float, str] | None = None  # (0..1, what the number is based on)
    limitations: list[str] = field(default_factory=list)


@dataclass(frozen=True, slots=True)
class MaskOrigin:
    """How a mask was made. Its file says so, because a file may travel alone."""

    method: Method
    review_status: str = "unreviewed"  # or approved, or rejected
    algorithm: dict[str, Any] | None = None  # as in Mask
    edited: bool = False  # true also of an estimate that a person corrected
    simulated: bool = False  # shows what a surgical step left, not the images


@dataclass(slots=True)
class MeshGeometry:
    vertices: npt.NDArray[np.float32]  # (V, 3)
    faces: npt.NDArray[np.uint32]  # (T, 3)


@dataclass(slots=True)
class MeshMetrics:
    vertex_count: int
    triangle_count: int
    volume_mm3: float | None  # None when the surface is not closed
    area_mm2: float
    watertight: bool
    manifold: bool
    bounds: tuple[tuple[float, float, float], tuple[float, float, float]]
    components: int
    boundary_edges: int
    non_manifold_edges: int
    degenerate_triangles: int
    extra: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class Deviation:
    max_mm: float
    mean_mm: float
    tolerance_mm: float


@dataclass(slots=True)
class MeshBuild:
    geometry: MeshGeometry
    preview: MeshGeometry  # at most 20 000 triangles
    metrics: MeshMetrics
    deviation: Deviation  # against the voxel surface
    notes: list[str] = field(default_factory=list)


@dataclass(slots=True)
class ImportedMesh:
    name: str
    geometry: MeshGeometry  # already converted to RAS mm
    source_file: Path
    warnings: list[DataWarning] = field(default_factory=list)
    # The structure that the name in the file tells, None if it was not looked up. ``name`` is made to be
    # read and can tell less: it no longer shows where the identifier of a case ends, as "GBM-03 Left_veins"
    structure: str | None = None


@dataclass(slots=True)
class ImportedTractogram:
    name: str
    source_format: Literal["trk", "tck"]
    offsets: npt.NDArray[np.uint32]  # (S + 1,)
    points: npt.NDArray[np.float32]  # (P, 3), RAS mm
    source_file: Path
    warnings: list[DataWarning] = field(default_factory=list)


@dataclass(slots=True)
class ImportedMask:
    mask: Mask
    volume: Volume | None  # set when the mask does not fit any known series grid
    reference_index: int | None  # index into the ``references`` given to ingest_files
    source_file: Path
    # Index into IngestResult.volumes when the mask fits an image of the same upload. ``volume``
    # is then that very object (compare with ``is``), so that no second series is created for it.
    upload_volume_index: int | None = None
    simulated: bool = False  # whether its file says that it shows the result of a surgical step


@dataclass(slots=True)
class GridReference:
    """An existing series that an uploaded mask may belong to."""

    dims: tuple[int, int, int]
    affine: Affine
    # As stored. Series from before ORIGINAL_FRAME was noted carry the one of their files if these were not
    # de-identified
    frame_of_reference_uid: str | None = None
    series_uid: str | None = None  # a replaced one if the files were de-identified
    oriented: bool = True  # whether its file says how the patient lies in it; if not, the affine is made up
    positioned: bool = True  # the same for where the patient lies in it
    other_frames: tuple[str, ...] = ()  # the same frame of reference in other forms, as far as they are known
    copied: bool = False  # whether these are other images that were deformed onto the grid of a series
    name: str = ""  # the kind of its images, as a note calls it
    only_masks: bool = False  # whether it has no images, because it was made for masks that fit no series
    to_world: Affine | None = None  # where it lies in the case, which a registration can have changed


@dataclass(slots=True)
class IngestOptions:
    deidentify: bool = True
    kind: Literal["auto", "mask", "activation"] = "auto"
    sequence: Sequence_ | None = None
    mesh_space: Literal["auto", "RAS", "LPS"] = "auto"
    mesh_unit: Literal["mm", "cm", "m"] = "mm"
    preferred_reference: int | None = None
    uid_salt: bytes = b""  # per case, so that de-identified UIDs stay consistent across uploads
    max_volume_mb: int = 2048  # a volume that would need more memory is refused


@dataclass(slots=True)
class IngestResult:
    volumes: list[Volume] = field(default_factory=list)
    masks: list[ImportedMask] = field(default_factory=list)
    meshes: list[ImportedMesh] = field(default_factory=list)
    tractograms: list[ImportedTractogram] = field(default_factory=list)
    rejected: list[tuple[str, str]] = field(default_factory=list)  # (file name, reason)
    warnings: list[DataWarning] = field(default_factory=list)


@dataclass(slots=True)
class RegistrationResult:
    matrix: Affine  # moving RAS -> fixed RAS
    metric_name: str
    metric_before: float
    metric_after: float
    inverse_consistency_mm: float | None
    overlap_fraction: float
    quality: Literal["good", "review", "failed"]
    checks: list[tuple[str, bool, str]]  # name, passed, detail
    resampled: Volume | None  # deformable mode only, on the fixed grid; None when the checks failed


@dataclass(slots=True)
class Capability:
    structure: str
    label: str
    group: str
    supported: bool
    kind: Literal["classical", "atlas", "ai_model", "manual"]
    yields: Literal["automated", "estimated"] | None
    reason: str
    requires: list[str] = field(default_factory=list)


@dataclass(slots=True)
class Companion:
    """Another image of the same case, for algorithms that need more than one sequence.

    Its place relative to the segmented series is known: they share the scanner's frame of
    reference or the voxel grid, or a registration was accepted. Its affine leads to the
    coordinates of the segmented series, so both can be compared position by position.
    """

    header: Volume  # without voxels
    load: Callable[[], Volume]


@dataclass(slots=True)
class SegmentationOutcome:
    masks: list[Mask]
    skipped: list[tuple[str, str]]  # (structure, reason fit for the user)


@dataclass(slots=True)
class SampleCase:
    """A complete demonstration case. Reference series first."""

    case_identifier: str
    name: str
    pathology: str
    region: str
    procedure: str
    notes: str
    volumes: list[Volume]
    masks: list[tuple[int, Mask]]  # (index into volumes, mask)
    tractograms: list[ImportedTractogram] = field(default_factory=list)


def from_wire(raw: bytes, dims: Sequence[int], dtype: str) -> npt.NDArray[Any]:
    """The array of little-endian bytes with ``i`` fastest, as documented in docs/API.md."""
    array = np.frombuffer(raw, dtype=np.dtype(dtype).newbyteorder("<"))
    expected = int(np.prod(dims))
    if array.size != expected:
        raise ImagingError("size_mismatch", f"Expected {expected} voxels but received {array.size}.")
    return array.reshape(tuple(dims), order="F")


# --------------------------------------------------------------------------------------
# Entry points implemented by the imaging library and called by the platform
#
# neuroptra.imaging.ingest
#   ingest_files(files: list[Path], options: IngestOptions, references: list[GridReference],
#                workdir: Path, progress: Progress) -> IngestResult
#       Files are plain (already decrypted) temporary files whose names are the user's
#       original names. With options.deidentify the DICOM files in Volume.source_files are
#       de-identified copies written to workdir.
#
# neuroptra.imaging.volume
#   intensity_summary(volume: Volume) -> dict[str, float]            # min max p01 p50 p99
#   default_window(volume: Volume) -> tuple[float, float]            # centre, width
#   thumbnail_png(volume: Volume, size: int = 256) -> bytes          # mid-slice montage or MIP
#   write_volume(volume_data, affine, fmt: "nifti" | "nrrd") -> tuple[bytes, str]   # content, extension
#
# neuroptra.imaging.registration
#   register(fixed: Volume, moving: Volume, mode: "rigid" | "affine" | "deformable",
#            progress: Progress) -> RegistrationResult
#
# neuroptra.segmentation.catalogue
#   STRUCTURES: list[StructureInfo]      # key label group region color opacity critical
#
# neuroptra.segmentation.auto
#   capabilities(volume_header: Volume, others: list[Volume]) -> list[Capability]
#       Volumes may be passed without voxel data (``data`` is an empty array of the right
#       shape via np.broadcast_to) because only headers are inspected. ``others`` are the
#       images that ``segment`` would receive as companions.
#   segment(volume: Volume, structures: list[str], progress: Progress,
#           companions: Sequence[Companion] = (), workdir: Path | None = None) -> SegmentationOutcome
#       ``workdir`` is an empty private directory for plain files; the caller removes it.
#       Without it a temporary directory of the system is used.
#   mask_quality(mask: MaskArray) -> dict   # components largest_component_fraction holes touches_border notes
#   model_registry() -> list[dict]          # SystemCapabilities.models
#
# neuroptra.meshing.build
#   mesh_from_mask(mask: MaskArray, affine: Affine, *, smoothing: str = "standard",
#                  max_deviation_mm: float | None = None, progress: Progress) -> MeshBuild
#   preview_mesh(geometry: MeshGeometry) -> MeshGeometry
#   mask_from_mesh(geometry: MeshGeometry, dims, affine) -> MaskArray
#   mesh_metrics(geometry: MeshGeometry) -> MeshMetrics
#   mesh_deviation(a: MeshGeometry, b: MeshGeometry, tolerance_mm: float) -> Deviation
#       Raises ImagingError "comparison_too_long" when it does not end in time.
#
# neuroptra.meshing.codec
#   encode_npmg(geometry) -> bytes ; decode_npmg(raw: bytes) -> MeshGeometry
#   encode_npst(offsets, points) -> bytes
#
# neuroptra.meshing.exporters
#   export_mesh(items: Sequence[tuple[str, MeshGeometry, str]], fmt: "stl" | "obj" | "ply" | "glb",
#               space: "RAS" | "LPS") -> list[tuple[str, bytes]]     # one combined scene for glb and obj
#       The third member is the color: #rrggbb, or #rrggbbaa with the opacity, which GLB and OBJ keep. That
#       of a surface joined from several can be a list of their colors with the numbers of their vertices.
#       An item may bring a fourth member, marks for the header of the file such as
#       {"KIND": "simulated", "SOURCE": "automated"}: written as KEY=value after SPACE and UNIT.
#
# neuroptra.segmentation.exporters
#   export_masks(masks: list[tuple[str, str, str, MaskArray]], affine, source: Volume | None,
#                source_dicom: list[Path], fmt: "nifti" | "nrrd" | "dicom-seg", combined: bool)
#       -> list[tuple[str, bytes]]
#       A mask may bring a MaskOrigin as a fifth member: what its file says about how it was made.
#
# neuroptra.samples
#   build_sample(name: "cranial" | "spine", progress: Progress) -> SampleCase
# --------------------------------------------------------------------------------------

EntryPoint = Callable[..., Any]
