"""Reading TrackVis (.trk) and MRtrix (.tck) streamlines as RAS millimeters."""

from __future__ import annotations

import warnings
from pathlib import Path

import nibabel as nib
import numpy as np
from nibabel.streamlines import Tractogram

from neuroptra.imaging.archive import InputFile
from neuroptra.imaging.masks import display_name, stem_of
from neuroptra.imaging.types import DataWarning, ImagingError, ImportedTractogram

MOST_POINTS = 60_000_000


def read_tractogram(item: InputFile, deidentify: bool) -> ImportedTractogram:
    """All streamlines of a file. Both formats store them in a way that leads to scanner RAS."""
    found: list[DataWarning] = []
    try:
        with warnings.catch_warnings(record=True) as raised:
            warnings.simplefilter("always")
            loaded = nib.streamlines.load(str(item.path))
    except Exception as problem:  # nibabel raises many types for damaged headers
        raise ImagingError("damaged_file", "The tractogram is damaged or incomplete.") from problem
    if any("vox_to_ras" in str(entry.message) or "voxel_order" in str(entry.message) for entry in raised):
        found.append(
            DataWarning(
                "no_orientation",
                "error",
                "The tractogram does not say how it lies in the patient. Its position and sides may be "
                "wrong. Compare it with the images before use.",
            )
        )
    lines = [np.asarray(line, dtype=np.float32) for line in loaded.streamlines]
    whole = [line for line in lines if len(line) >= 2 and np.isfinite(line).all()]
    if not whole:
        raise ImagingError("empty_tractogram", "The file holds no streamline.")
    lengths = np.array([len(line) for line in whole], dtype=np.int64)
    if lengths.sum() > MOST_POINTS:
        raise ImagingError("too_large", "The tractogram has too many points to be shown. Reduce it first.")
    if len(whole) < len(lines):
        text = f"{len(lines) - len(whole)} streamlines without a usable course were left out."
        found.append(DataWarning("broken_streamlines", "info", text))
    points = np.concatenate(whole).astype(np.float32)
    if float(np.abs(points).max()) > 5000:
        text = (
            "The streamlines lie far outside a patient. The file may use another unit or an unusual header."
        )
        found.append(DataWarning("implausible_size", "warning", text))
    offsets = np.concatenate([[0], np.cumsum(lengths)]).astype(np.uint32)
    source = "tck" if isinstance(loaded, nib.streamlines.TckFile) else "trk"
    name = display_name(stem_of(item.name), "custom", deidentify, "Imported tracts")
    return ImportedTractogram(name, source, offsets, points, item.path, found)


def scrub_tractogram(tractogram: ImportedTractogram, original: Path, target: Path) -> None:
    """Writes a copy without the free text of the header (MRtrix stores command lines with paths)."""
    if tractogram.source_format == "tck":
        lines = np.split(tractogram.points, tractogram.offsets[1:-1].astype(np.int64))
        nib.streamlines.save(Tractogram(lines, affine_to_rasmm=np.eye(4)), str(target))
        return
    raw = bytearray(original.read_bytes())
    # Names of scalars and properties, reserved text; the geometry fields stay
    for start, length in ((38, 200), (240, 200), (504, 444)):
        raw[start : start + length] = bytes(length)
    target.write_bytes(bytes(raw))
