"""Reading TrackVis (.trk) and MRtrix (.tck) streamlines as RAS millimeters.

The library nibabel reads the headers, which say how the points lie in the patient. It would load all
of a file before anybody can tell how much that is, so the points are read here: counted first, and
only then copied.
"""

from __future__ import annotations

import io
import mmap
import shutil
import struct
import warnings
from array import array
from pathlib import Path
from typing import Any, Literal

import nibabel as nib
import numpy as np
import numpy.typing as npt
from nibabel.streamlines import Field, Tractogram
from nibabel.streamlines.trk import get_affine_trackvis_to_rasmm

from neuroptra.imaging.archive import InputFile
from neuroptra.imaging.geometry import Affine, apply_affine
from neuroptra.imaging.masks import display_name, stem_of
from neuroptra.imaging.mesh_files import mapped
from neuroptra.imaging.mesh_read import FARTHEST
from neuroptra.imaging.types import DataWarning, ImagingError, ImportedTractogram

MOST_POINTS = 60_000_000
MOST_LINES = 5_000_000
_LONGEST_HEADER = 1_000_000  # bytes
_BLOCK = 1_000_000  # points that are converted at once

_Points = npt.NDArray[np.float32]
_Lengths = npt.NDArray[np.int64]


def read_tractogram(item: InputFile, deidentify: bool) -> ImportedTractogram:
    """All streamlines of a file. Both formats store them in a way that leads to scanner RAS."""
    found: list[DataWarning] = []
    source: Literal["trk", "tck"]
    try:
        with warnings.catch_warnings(record=True) as raised:
            warnings.simplefilter("always")
            form, header = _header(item.path)
        if form is nib.streamlines.TckFile:
            source, affine = "tck", np.eye(4)
            points, lengths = _read_tck(item.path, header)
        else:
            source, affine = "trk", get_affine_trackvis_to_rasmm(header)
            points, lengths = _read_trk(item.path, header)
    except ImagingError:
        raise
    except MemoryError as problem:
        raise _too_large() from problem
    except Exception as problem:  # nibabel raises many types for damaged headers
        raise _damaged() from problem
    if any("vox_to_ras" in str(entry.message) or "voxel_order" in str(entry.message) for entry in raised):
        found.append(
            DataWarning(
                "no_orientation",
                "error",
                "The tractogram does not say how it lies in the patient. Its position and sides may be "
                "wrong. Compare it with the images before use.",
            )
        )
    if not lengths.any():
        raise ImagingError("empty_tractogram", "The file holds no streamline.")
    whole = _place(points, lengths, affine)
    if not whole.any():
        raise ImagingError("empty_tractogram", "The file holds no streamline with a usable course.")
    if broken := np.count_nonzero(lengths) - np.count_nonzero(whole):
        text = f"{broken} streamlines without a usable course were left out."
        found.append(DataWarning("broken_streamlines", "info", text))
        points, lengths = points[np.repeat(whole, lengths)], lengths[whole]
    lengths = lengths[lengths > 0]
    if max(float(points.max()), -float(points.min())) > 5000:
        text = (
            "The streamlines lie far outside a patient. The file may use another unit or an unusual header."
        )
        found.append(DataWarning("implausible_size", "warning", text))
    offsets = np.concatenate([[0], np.cumsum(lengths)]).astype(np.uint32)
    name = display_name(stem_of(item.name), "custom", deidentify, "Imported tracts")
    return ImportedTractogram(name, source, offsets, points, item.path, found)


def _damaged() -> ImagingError:
    return ImagingError("damaged_file", "The tractogram is damaged or incomplete.")


def _too_large() -> ImagingError:
    return ImagingError("too_large", "The tractogram has too many points to be shown. Reduce it first.")


def _header(path: Path) -> tuple[Any, dict[str, Any]]:
    """The format of a file, as the class that nibabel has for it, and what its header says."""
    with path.open("rb") as handle:
        head = io.BytesIO(handle.read(_LONGEST_HEADER))
    form = nib.streamlines.detect_format(head)
    return form, form._read_header(head)  # its "load" would go on to the points


def _read_trk(path: Path, header: dict[str, Any]) -> tuple[_Points, _Lengths]:
    """The points of all streamlines, one after the other, and how many each of them has."""
    data = mapped(path)
    begins, lengths, step, _ = _find_lines(data, header)
    kind = np.dtype(header[Field.ENDIANNESS] + "f4")
    points, done = np.empty((sum(lengths), 3), dtype=np.float32), 0
    for begin, length in zip(begins, lengths, strict=True):
        points[done : done + length] = np.ndarray((length, 3), kind, data, begin, (step, kind.itemsize))
        done += length
    return points, np.array(lengths, dtype=np.int64)


def _find_lines(data: mmap.mmap, header: dict[str, Any]) -> tuple[array[int], array[int], int, int]:
    """Where the points of each streamline begin and how many it has, the bytes from one point to the
    next, and where the last streamline ends.

    A streamline begins with the number of its points. Other values follow each point and each
    streamline.
    """
    number = struct.Struct(header[Field.ENDIANNESS] + "i")
    announced = int(header[Field.NB_STREAMLINES])  # 0 if the file does not say it
    more = int(header[Field.NB_SCALARS_PER_POINT]), int(header[Field.NB_PROPERTIES_PER_STREAMLINE])
    if announced < 0 or min(more) < 0:
        raise _damaged()
    step, behind = 4 * (3 + more[0]), 4 * more[1]
    begins, lengths, total = array("q"), array("q"), 0
    place = nib.streamlines.TrkFile.HEADER_SIZE
    while place < len(data) and not (announced and len(lengths) == announced):
        (length,) = number.unpack_from(data, place)
        begins.append(place + number.size)
        lengths.append(length)
        place += number.size + length * step + behind
        total += length
        if length < 0 or place > len(data):
            raise _damaged()
        if total > MOST_POINTS or len(lengths) > MOST_LINES:
            raise _too_large()
    return begins, lengths, step, place


def _read_tck(path: Path, header: dict[str, Any]) -> tuple[_Points, _Lengths]:
    """The same from a list of points in which a row of NaN ends a streamline, and one of Inf the file."""
    begin = int(header["file"].split()[1])
    rows = (path.stat().st_size - begin) // 12
    if rows > MOST_POINTS + MOST_LINES:
        raise _too_large()
    kind = np.dtype(header[Field.ENDIANNESS] + "f4")
    points = np.fromfile(path, kind, 3 * rows, offset=begin).reshape(-1, 3).astype(np.float32)
    ends = np.isnan(points).all(axis=1)
    if not np.isinf(points[-1]).all() or (rows > 1 and not ends[-2]):
        raise _damaged()  # the rest of it is missing
    lengths = np.diff(np.flatnonzero(ends), prepend=-1) - 1
    points = points[:-1][~ends[:-1]]
    if len(points) > MOST_POINTS or len(lengths) > MOST_LINES:
        raise _too_large()
    return points, lengths


def _place(points: _Points, lengths: _Lengths, affine: Affine) -> npt.NDArray[np.bool_]:
    """Moves the points into the patient, and says which streamlines have a usable course there."""
    lost = np.empty(len(points) + 1, dtype=np.int32)  # points without a usable position before each one
    lost[0] = 0
    for begin in range(0, len(points), _BLOCK):
        block = points[begin : begin + _BLOCK]
        with np.errstate(over="ignore", invalid="ignore"):
            block[:] = apply_affine(affine, block)
            lost[begin + 1 : begin + 1 + len(block)] = ~(np.abs(block) <= FARTHEST).all(axis=1)
    np.cumsum(lost, dtype=np.int32, out=lost)
    ends = np.cumsum(lengths)
    usable: npt.NDArray[np.bool_] = (lengths >= 2) & (lost[ends] == lost[ends - lengths])
    return usable


def scrub_tractogram(tractogram: ImportedTractogram, original: Path, target: Path) -> None:
    """Writes a copy without the free text of the header (MRtrix stores command lines with paths)."""
    if tractogram.source_format == "tck":
        lines = np.split(tractogram.points, tractogram.offsets[1:-1].astype(np.int64))
        nib.streamlines.save(Tractogram(lines, affine_to_rasmm=np.eye(4)), str(target))
        return
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")  # the import has told what the header lacks
        _, header = _header(original)
    *_, end = _find_lines(mapped(original), header)
    shutil.copyfile(original, target)
    with target.open("r+b") as copy:
        copy.truncate(end)  # what follows the last streamline is not read either
        # Names of scalars and properties, reserved text; the geometry fields stay
        for start, length in ((38, 200), (240, 200), (504, 444)):
            copy.seek(start)
            copy.write(bytes(length))
