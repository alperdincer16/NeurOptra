"""Writes DICOM files with exactly known geometry and content for the tests.

The content is an analytic scene defined in patient space, so that a wrong axis, sign or
spacing anywhere shows up as a wrong voxel value and not only as a wrong matrix.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np
import pydicom
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.sequence import Sequence
from pydicom.uid import ExplicitVRLittleEndian, generate_uid

CT_CLASS = "1.2.840.10008.5.1.4.1.1.2"
MR_CLASS = "1.2.840.10008.5.1.4.1.1.4"
ENHANCED_MR = "1.2.840.10008.5.1.4.1.1.4.1"
SCREENSHOT = "1.2.840.10008.5.1.4.1.1.7"

Scene = Callable[[np.ndarray], np.ndarray]


def markers(points: np.ndarray) -> np.ndarray:
    """A soft ball with one marker each to the right, front and top. ``points`` are RAS mm."""
    value = np.where(np.linalg.norm(points, axis=-1) < 60, 100.0, 0.0)
    for center, level in (((40, 0, 0), 400.0), ((0, 40, 0), 700.0), ((0, 0, 40), 1000.0)):
        value = np.where(np.linalg.norm(points - np.array(center), axis=-1) < 12, level, value)
    return value


def ramp(points: np.ndarray) -> np.ndarray:
    """Linear in space: interpolation reproduces it exactly, any misplacement changes it."""
    return 500 + 3 * points[..., 0] + 2 * points[..., 1] + points[..., 2]


@dataclass
class Series:
    """Geometry (LPS, as in DICOM) and header of a series to write."""

    folder: Path
    scene: Scene = markers
    rows: int = 64
    columns: int = 48
    spacing: tuple[float, float] = (2.0, 2.5)  # between rows, between columns
    orientation: np.ndarray = field(default_factory=lambda: np.array([1.0, 0, 0, 0, 1, 0]))
    offsets: Iterable[float] = field(default_factory=lambda: np.arange(-48, 49, 3.0))
    direction: np.ndarray | None = None  # along which slices advance; the normal unless tilted
    center: np.ndarray = field(default_factory=lambda: np.zeros(3))
    modality: str = "MR"
    slope: float = 1.0
    intercept: float = 0.0
    dtype: str = "int16"
    header: dict[str, Any] = field(default_factory=dict)
    series_uid: str = field(default_factory=generate_uid)
    study_uid: str = field(default_factory=generate_uid)
    frame_uid: str = field(default_factory=generate_uid)
    prefix: str = "slice"
    number_from: int = 1

    def positions(self) -> list[np.ndarray]:
        """Upper left pixel of every slice."""
        x, y = self.orientation[:3], self.orientation[3:]
        way = np.cross(x, y) if self.direction is None else self.direction / np.linalg.norm(self.direction)
        corner = -x * self.spacing[1] * (self.columns - 1) / 2 - y * self.spacing[0] * (self.rows - 1) / 2
        return [self.center + way * offset + corner for offset in self.offsets]

    def pixels(self, position: np.ndarray) -> np.ndarray:
        """Stored values of the slice whose first pixel is at ``position``."""
        x, y = self.orientation[:3], self.orientation[3:]
        r, c = np.meshgrid(np.arange(self.rows), np.arange(self.columns), indexing="ij")
        lps = position + c[..., None] * self.spacing[1] * x + r[..., None] * self.spacing[0] * y
        value = self.scene(lps * np.array([-1.0, -1.0, 1.0]))
        return np.rint((value - self.intercept) / self.slope).astype(self.dtype)

    def dataset(self, number: int, position: np.ndarray) -> Dataset:
        """One single-frame image."""
        data = self.pixels(position)
        ds = Dataset()
        ds.SOPClassUID = CT_CLASS if self.modality == "CT" else MR_CLASS
        ds.SOPInstanceUID = generate_uid()
        ds.SeriesInstanceUID, ds.StudyInstanceUID = self.series_uid, self.study_uid
        ds.FrameOfReferenceUID = self.frame_uid
        ds.Modality = self.modality
        ds.ImageType = ["ORIGINAL", "PRIMARY", "AXIAL" if self.modality == "CT" else "M"]
        ds.PatientName, ds.PatientID = "Test^Phantom", "PHANTOM"
        ds.InstanceNumber = number
        ds.ImagePositionPatient = [f"{v:.6f}" for v in position]
        ds.ImageOrientationPatient = [f"{v:.8f}" for v in self.orientation]
        ds.PixelSpacing = [str(v) for v in self.spacing]
        ds.SliceThickness = "3"
        ds.Rows, ds.Columns = data.shape
        ds.SamplesPerPixel = 1
        ds.PhotometricInterpretation = "MONOCHROME2"
        ds.BitsAllocated = ds.BitsStored = data.dtype.itemsize * 8
        ds.HighBit = ds.BitsStored - 1
        ds.PixelRepresentation = int(data.dtype.kind == "i")
        if self.modality == "CT" or self.slope != 1 or self.intercept:
            ds.RescaleSlope, ds.RescaleIntercept = str(self.slope), str(self.intercept)
        ds.PixelData = data.astype(data.dtype.newbyteorder("<")).tobytes()
        ds["PixelData"].VR = "OW"
        for key, value in self.header.items():
            setattr(ds, key, value)
        ds.file_meta = meta(ds)
        return ds

    def write(self, change: Callable[[int, Dataset], Dataset | None] | None = None) -> list[Path]:
        """Writes one file per slice in scrambled order. ``change`` may edit or skip (None) a slice."""
        self.folder.mkdir(parents=True, exist_ok=True)
        paths = []
        for index, position in enumerate(self.positions()):
            ds: Dataset | None = self.dataset(index + self.number_from, position)
            if change is not None:
                ds = change(index, ds)
            if ds is None:
                continue
            # File names must not betray the order
            path = self.folder / f"{self.prefix}{(index * 37) % 1000:04d}"
            pydicom.dcmwrite(path, ds, enforce_file_format=True)
            paths.append(path)
        return sorted(paths)


def meta(ds: Dataset, syntax: str = ExplicitVRLittleEndian) -> FileMetaDataset:
    found = FileMetaDataset()
    found.MediaStorageSOPClassUID = ds.SOPClassUID
    found.MediaStorageSOPInstanceUID = ds.SOPInstanceUID
    found.TransferSyntaxUID = syntax
    return found


def enhanced(series: Series, path: Path) -> Path:
    """The same slices as one enhanced multi-frame object, frames in scrambled order."""
    positions = series.positions()
    order = np.random.default_rng(3).permutation(len(positions))
    ds = series.dataset(1, positions[0])
    for keyword in ("ImagePositionPatient", "ImageOrientationPatient", "PixelSpacing", "SliceThickness"):
        delattr(ds, keyword)
    ds.SOPClassUID = ENHANCED_MR
    ds.NumberOfFrames = len(positions)
    orientation, measures, shared, value = Dataset(), Dataset(), Dataset(), Dataset()
    orientation.ImageOrientationPatient = [f"{v:.8f}" for v in series.orientation]
    measures.PixelSpacing = [str(v) for v in series.spacing]
    measures.SliceThickness = "3"
    value.RescaleSlope, value.RescaleIntercept, value.RescaleType = "1", "0", "US"
    shared.PlaneOrientationSequence = Sequence([orientation])
    shared.PixelMeasuresSequence = Sequence([measures])
    shared.PixelValueTransformationSequence = Sequence([value])
    ds.SharedFunctionalGroupsSequence = Sequence([shared])
    frames = []
    for index in order:
        place, group = Dataset(), Dataset()
        place.ImagePositionPatient = [f"{v:.6f}" for v in positions[index]]
        group.PlanePositionSequence = Sequence([place])
        frames.append(group)
    ds.PerFrameFunctionalGroupsSequence = Sequence(frames)
    ds.PixelData = b"".join(series.pixels(positions[index]).astype("<i2").tobytes() for index in order)
    ds.file_meta = meta(ds)
    path.parent.mkdir(parents=True, exist_ok=True)
    pydicom.dcmwrite(path, ds, enforce_file_format=True)
    return path
