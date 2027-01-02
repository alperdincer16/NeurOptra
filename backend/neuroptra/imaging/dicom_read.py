"""Second pass over DICOM files: decodes the pixels, builds volumes and writes cleaned copies."""

from __future__ import annotations

import copy
import logging
import re
import traceback
from collections import Counter
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from datetime import datetime
from itertools import pairwise
from pathlib import Path
from typing import Any

import numpy as np
import numpy.typing as npt
import pydicom
from pydicom.uid import UID
from scipy import ndimage

from neuroptra.imaging.archive import InputFile
from neuroptra.imaging.classify import Acquisition, agent_given, as_strings, classify
from neuroptra.imaging.derived import (
    Content,
    Origin,
    average_of_directions,
    cannot_be_negative,
    connect,
    content_of,
    described,
    is_calculated,
    says_isotropic,
    unit_key,
)
from neuroptra.imaging.dicom_deid import deidentify, replace_uid, write_deidentified
from neuroptra.imaging.dicom_headers import (
    DicomFile,
    Frame,
    Groups,
    Headers,
    frames_of,
    image_type_of,
    read_headers,
    require_memory,
    with_pixels,
    without_conversion_note,
)
from neuroptra.imaging.dicom_pixels import UNDECODABLE, CodedImage, compressed_with_loss, decoded
from neuroptra.imaging.dicom_stack import (
    FEWEST_SLICES,
    Layout,
    Stack,
    are_told_apart,
    blocks,
    count_others,
    distances,
    geometry_groups,
    lateral,
    layout,
    separate,
    to_stack,
)
from neuroptra.imaging.dicom_tags import number_of, text_of, value_of, vector_of
from neuroptra.imaging.geometry import LPS_TO_RAS, canonicalize, plane_of
from neuroptra.imaging.naming import body_part, clean_description
from neuroptra.imaging.types import (
    ORIGINAL_FRAME,
    Cancelled,
    DataWarning,
    ImagingError,
    IngestOptions,
    Modality,
    Progress,
    ScaledProgress,
    Volume,
    of_the_server,
)
from neuroptra.imaging.values import INT16, without_invalid

log = logging.getLogger(__name__)

_AIR = -1024.0
_LEAST_DENSE, _MOST_DENSE = -200.0, 3100.0  # what tissue, bone and teeth can have in HU, with a margin
_LISTED = 4  # series with the same fault that are listed one by one
_LONGEST = 5000.0  # mm between two slices of a volume: no patient and no scanner is that long
_PACKED = 10  # how many times larger than its files an image can be: more than lossless compression gains
_SLICE_FIELDS = (0x00182005, 0x00540080)  # lists with the place or the number of the slice of every image
_LOCALIZER = re.compile(
    r"localizer|localiser|\bscout\b|\bsurvey\b|topogram|surview|scanogram|\b(?:3|three)?\s*-?pl(?:ane)?[\s_-]*loc|\bloc\b",
    re.IGNORECASE,
)
# RescaleType without spaces, and how the unit is shown
_MR_UNITS = {
    "10^-6MM^2/S": "10⁻⁶ mm²/s",
    "10^-3MM^2/S": "10⁻³ mm²/s",
    "MRAD": "mrad",
    "RAD": "rad",
}
Pixels = npt.NDArray[Any]


@dataclass(slots=True)
class DicomResult:
    volumes: list[Volume] = field(default_factory=list)
    segmentations: list[DicomFile] = field(default_factory=list)
    rejected: list[tuple[str, str]] = field(default_factory=list)
    warnings: list[DataWarning] = field(default_factory=list)


@dataclass(slots=True)
class _Reader:
    """Decodes files once and remembers the cleaned copy made on the way."""

    options: IngestOptions
    folder: Path
    room: int  # bytes that the volumes still to come may take together
    copies: dict[Path, Path] = field(default_factory=dict)
    broken: dict[Path, str] = field(default_factory=dict)
    lossy: dict[Path, bool | None] = field(default_factory=dict)  # by compression; None: not known
    salt: bytes = b""

    def require(self, size: int) -> None:
        """Refuses a volume that needs more memory than is allowed, or than the ones before it have left."""
        require_memory(size, self.options.max_volume_mb << 20)
        if size > self.room:
            raise ImagingError(
                "too_large",
                "The image needs too much memory together with the other series of this upload. Upload it "
                "by itself.",
            )

    def decode(self, file: DicomFile, indices: list[int]) -> dict[int, Pixels]:
        """The requested frames as [column, row] arrays of stored values, from the first sound copy."""
        while not (found := self._decode(file, indices)) and file.copies:
            file.item = file.copies.pop(0)
        return found

    def _decode(self, file: DicomFile, indices: list[int]) -> dict[int, Pixels]:
        path = file.item.path
        try:
            dataset = with_pixels(path)
            if "TransferSyntaxUID" not in dataset.file_meta:
                dataset.file_meta.TransferSyntaxUID = _implied_syntax(dataset)
            images: list[CodedImage] = []
            found = dict(zip(indices, decoded(dataset, indices, images), strict=True))
            self.lossy[path] = compressed_with_loss(dataset, images)
        except ImagingError as problem:
            self.broken[path] = problem.message
            return {}
        except Exception as problem:  # every codec fails in its own way
            if of_the_server(problem):
                raise
            log.info("Pixel data could not be decoded: %s", type(problem).__name__)
            self.broken[path] = _decode_reason(path, problem)
            return {}
        if self.options.deidentify and path not in self.copies and not self._copied(dataset, path):
            return {}
        return {index: np.asarray(pixels).T for index, pixels in found.items()}

    def _copied(self, dataset: pydicom.Dataset, path: Path) -> bool:
        """Writes the cleaned copy of a file. Without one, its images are not used."""
        self.folder.mkdir(parents=True, exist_ok=True)
        target = self.folder / f"IM{len(self.copies) + 1:05d}.dcm"
        try:
            without_conversion_note(dataset)  # the cleaning would leave the word "enhanced" of it
            write_deidentified(dataset, target, self.salt)
        except (OSError, MemoryError):  # the disk or the memory, not the file
            raise
        except Exception as problem:
            log.info("A cleaned copy could not be written: %s", type(problem).__name__)
            self.broken[path] = (
                "The DICOM header is damaged or incomplete, so personal data could not be removed from it."
            )
            return False
        self.copies[path] = target
        return True


def _implied_syntax(dataset: pydicom.Dataset) -> UID:
    """Transfer syntax of a file without the standard header, as the parser understood it."""
    implicit, little = dataset.original_encoding
    if implicit:
        return pydicom.uid.ImplicitVRLittleEndian
    return pydicom.uid.ExplicitVRLittleEndian if little else pydicom.uid.ExplicitVRBigEndian


def _decode_reason(path: Path, problem: Exception) -> str:
    text = str(problem).lower()
    if "expected" in text and ("length" in text or "bytes" in text):
        return "The file is incomplete: it ends before the last pixel."
    if "unable to decompress" in text or "unable to decode" in text:
        return UNDECODABLE
    if "pixel data" in text and ("no" in text or "missing" in text):
        return "The file holds no image."
    return "The pixels of the file could not be read; it is probably incomplete."


def _grouped(entries: list[tuple[InputFile, str, str]]) -> list[tuple[str, str]]:
    """One line per series and reason, or one per reason if it applies to many series."""
    reasons: dict[str, dict[str, list[InputFile]]] = {}
    for item, series, reason in entries:
        reasons.setdefault(reason, {}).setdefault(series, []).append(item)
    found = []
    for reason, series_of in reasons.items():
        groups = list(series_of.values())
        if len(groups) > _LISTED:
            groups = [[item for group in groups for item in group]]
        for items in groups:
            more = f" and {len(items) - 1:,} more" if len(items) > 1 else ""
            found.append((f"{items[0].name}{more}", reason))
    return found


def read_dicom(
    items: list[InputFile], options: IngestOptions, workdir: Path, progress: Progress
) -> DicomResult:
    """Reads all DICOM files of an upload."""
    result = DicomResult()
    most = options.max_volume_mb << 20
    headers = read_headers(items, ScaledProgress(progress, 0.0, 0.3).report, most)
    rejected = headers.rejected
    stacks: list[Stack] = []
    series: dict[str, list[DicomFile]] = {}
    for file in headers.files:
        series.setdefault(file.series, []).append(file)
    refused = Counter(name for _, name, _ in rejected)
    counts = {name: _count(files, refused[name]) for name, files in series.items()}
    unused: dict[str, list[DicomFile]] = {}
    for file in headers.unused:
        unused.setdefault(file.series, []).append(file)
    every = [*counts.values(), *(_count(files, 0) for name, files in unused.items() if name not in series)]
    for name, files in series.items():
        before = len(stacks)
        try:
            _collect(files, stacks, rejected)
        except Exception as problem:
            reason = _reason(problem)
            rejected += [(file.item, file.series, reason) for file in files]
        for stack in stacks[before:]:
            stack.warnings += _missing_ends(counts[name], every)
    result.warnings += _upload_warnings(headers)

    # All volumes stay in memory until the upload is read. A large study needs what its files hold; a small
    # upload gets no more than a single image, however many of them it announces
    room = max(most, _PACKED * sum(file.item.path.stat().st_size for file in headers.files))
    reader = _Reader(options, workdir / "clean" / "dicom", room, salt=options.uid_salt)
    origins: list[Origin] = []
    total = max(len(stacks), 1)
    examinations = _examinations(headers)
    for number, stack in enumerate(stacks):
        part = ScaledProgress(progress, 0.3 + 0.7 * number / total, 0.3 + 0.7 * (number + 1) / total)
        try:
            volume = _build(stack, reader, part.report)
            origin = _origin(volume, len(result.volumes), stack)
        except (Cancelled, OSError, MemoryError):
            raise
        except Exception as problem:
            reason = _reason(problem)
            used = {id(frame.file): frame.file for frames in stack.frames for frame in frames}
            # A file that is damaged itself is named with its own fault
            rejected += [
                (file.item, file.series, reader.broken.get(file.item.path, reason)) for file in used.values()
            ]
            continue
        if len(set(examinations.values())) > 1 and stack.first.file.study in examinations:
            volume.metadata["examination"] = examinations[stack.first.file.study]
        reader.room -= volume.data.nbytes
        origins.append(origin)
        result.volumes.append(volume)
    connect(origins)
    for file in headers.files:
        if (fault := reader.broken.get(file.item.path)) is not None:
            rejected.append((file.item, file.series, fault))
    result.segmentations = headers.segmentations
    result.rejected = _grouped(_unique(rejected))
    return result


def _reason(problem: Exception) -> str:
    """What to say about a file or a series that could not be read, whatever went wrong with it."""
    if isinstance(problem, ImagingError):
        return problem.message
    where = traceback.extract_tb(problem.__traceback__)[-1]
    kind = type(problem).__name__
    log.error("DICOM images could not be read: %s in %s, line %s", kind, where.name, where.lineno)
    if isinstance(problem, MemoryError):
        return "The images are too large to be opened here."
    return "The images are damaged or use an unusual variant of the format."


def _content(sets: list[list[Frame]]) -> Content | None:
    """What the images of a volume show if it is not the plain signal."""
    first = sets[0][0]
    dataset = first.file.dataset
    text = f"{text_of(dataset, 'SeriesDescription')} {text_of(dataset, 'ProtocolName')}"
    content = content_of(first.image_type, first.unit, text)
    weighted = [frames[0] for frames in sets if (frames[0].b_value or 0.0) > 0]
    single = len({frame.b_value for frame in weighted}) == len(weighted) > 0
    if (content is None or content.role == "part") and single and is_calculated(first.image_type):
        where = Groups(dataset, first.index or 0).item("MRDiffusionSequence")
        stated = text_of(where, "DiffusionDirectionality").upper() == "ISOTROPIC" or says_isotropic(text)
        if stated or all(frame.b_vector is None for frame in weighted):
            return average_of_directions(weighted[0].b_value if len(sets) == 1 else None)
    return content


def _origin(volume: Volume, index: int, stack: Stack) -> Origin:
    """The header fields that tell which measurement a volume comes from."""
    frame = stack.first
    dataset = frame.file.dataset
    acquisitions, instances, sources = set(), set(), set()
    complete = True
    for file in {id(frame.file): frame.file for frames in stack.frames for frame in frames}.values():
        instances.add(file.sop_uid)
        sources |= {text_of(item, "ReferencedSOPInstanceUID") for item in _source_images(file.dataset)}
        moment = _moment(file.dataset)
        complete &= moment is not None
        if moment is not None:
            acquisitions.add((text_of(file.dataset, "AcquisitionNumber"), *moment))
    known = volume.metadata.get("contrast_agent")
    return Origin(
        volume,
        index,
        frame.file.series,
        frame.file.study,
        frame.file.frame_of_reference,
        frame.image_type,
        _content(stack.frames),
        (number_of(dataset, "RepetitionTime"), frame.echo, number_of(dataset, "FlipAngle")),
        frame.kernel,
        frozenset(acquisitions) if complete else frozenset(),
        frozenset(instances),
        frozenset(source for source in sources if source),
        [known] if isinstance(known, bool) else [],
    )


def _source_images(dataset: pydicom.Dataset) -> list[pydicom.Dataset]:
    """The images an image was calculated from, where the header names them."""
    found = list(value_of(dataset, "SourceImageSequence") or [])
    for keyword in ("SharedFunctionalGroupsSequence", "PerFrameFunctionalGroupsSequence"):
        for group in value_of(dataset, keyword) or []:
            for item in value_of(group, "DerivationImageSequence") or []:
                found += value_of(item, "SourceImageSequence") or []
    return found


def _written(dataset: pydicom.Dataset) -> tuple[str, float | None]:
    """Date and time of day (in seconds) of the acquisition as the header states them."""
    both = text_of(dataset, "AcquisitionDateTime")
    day = both[:8] or text_of(dataset, "AcquisitionDate") or text_of(dataset, "StudyDate")
    return day, _clock(both[8:] or text_of(dataset, "AcquisitionTime"))


def _moment(dataset: pydicom.Dataset) -> tuple[str, float] | None:
    """Date and time of day (in seconds) of the acquisition, None if missing or erased."""
    day, seconds = _written(dataset)
    return (day, seconds) if seconds else None  # erased times are often written as zero


def _since(day: str, seconds: float | None, first: str) -> float | None:
    """Seconds from the beginning of the first day, as a scan can go on after midnight."""
    try:
        days = (datetime.strptime(day, "%Y%m%d") - datetime.strptime(first, "%Y%m%d")).days
    except ValueError:
        days = 0
    return None if seconds is None else round(86_400 * days + seconds, 3)


def _clock(text: str) -> float | None:
    """A DICOM time of day in seconds."""
    match = re.match(r"(\d{2}):?(\d{2}):?(\d{2}(?:\.\d+)?)", text)
    return round(3600 * int(match[1]) + 60 * int(match[2]) + float(match[3]), 3) if match else None


def _agent(dataset: pydicom.Dataset) -> str | None:
    """The contrast agent field, None if there is none."""
    agent = value_of(dataset, "ContrastBolusAgent")
    if agent is None and value_of(dataset, "ContrastBolusAgentSequence") is not None:
        return "yes"
    return None if agent is None else str(agent)


def _unique(entries: list[tuple[InputFile, str, str]]) -> list[tuple[InputFile, str, str]]:
    """The first reason for every file."""
    seen: set[Path] = set()
    return [entry for entry in entries if not (entry[0].path in seen or seen.add(entry[0].path))]


def _upload_warnings(headers: Headers) -> list[DataWarning]:
    warnings = []
    if headers.duplicates:
        text = f"{headers.duplicates} images were contained twice in the upload and were imported once."
        warnings.append(DataWarning("duplicate_files", "info", text))
    if len(headers.patients) > 1:
        warnings.append(
            DataWarning(
                "several_patients",
                "error",
                f"The images carry {len(headers.patients)} different patient names or numbers. Make sure "
                "that they all belong to this case before using them.",
            )
        )
    return warnings


@dataclass(slots=True)
class _Count:
    """What the images of a series say about how many there are."""

    study: str
    images: int
    numbers: set[float]
    stated: set[float | None]  # images of the whole acquisition
    acquisitions: set[tuple[str, tuple[str, float] | None]]  # number, date and time of day
    acquired: bool  # one in each file, and none calculated: those repeat what their source says
    step: float  # mm between two slices, 0 if it is not known

    @property
    def unbroken(self) -> bool:
        """Whether the images are numbered from the first one on. Then only the last ones can be missing."""
        return any(self.numbers == set(range(first, first + self.images)) for first in (0, 1))


def _count(files: list[DicomFile], refused: int) -> _Count:
    headers = [file.dataset for file in files]
    return _Count(
        files[0].study,
        len(files) + refused,
        {number for header in headers if (number := number_of(header, "InstanceNumber")) is not None},
        {number_of(header, "ImagesInAcquisition") for header in headers},
        {(text_of(header, "AcquisitionNumber"), _moment(header)) for header in headers},
        not any(
            (number_of(header, "NumberOfFrames") or 1) > 1 or is_calculated(image_type_of(header, None))
            for header in headers
        ),
        _step(headers),
    )


def _step(headers: list[pydicom.Dataset]) -> float:
    """The mean distance between two slices, by how far the series reaches."""
    found = [vector_of(header, "ImagePositionPatient", 3) for header in headers]
    places = np.array([place for place in found if place is not None])
    if len(places) < 2:
        return 0.0
    end = places[np.linalg.norm(places - places[0], axis=1).argmax()]
    return float(np.linalg.norm(places - end, axis=1).max()) / (len(places) - 1)


def _missing_ends(own: _Count, every: Iterable[_Count]) -> list[DataWarning]:
    """Whether a series lacks its first or last images, which leaves no gap between two slices.

    The fields that tell it are often empty or used in another way, so a note is given only where the
    other series of the examination do not explain them.
    """
    if not own.acquired:
        return []
    others = [other for other in every if other is not own and other.study == own.study]
    first, last = min(own.numbers, default=0), max(own.numbers, default=0)
    between = last - first + 1 - len(own.numbers) if own.numbers else 0  # a gap has a note of its own
    stated = next(iter(own.stated)) if len(own.stated) == 1 else None
    if stated and len(scans := {number for number, _ in own.acquisitions}) == 1 and "" not in scans:
        arrived = own.images + sum(other.images for other in others if _share_acquisition(own, other))
        numbered = [other for other in others if scans & {number for number, _ in other.acquisitions}]
        # Two reconstructions of one acquisition can have times of their own
        if arrived + between >= stated or own.images + sum(other.images for other in numbered) == stated:
            return []
        # The number can also be that of other images, like the thin slices behind thick ones or all echoes.
        # Then it is much larger, or it is that of none of several series, or that of another reconstruction
        alike = [other for other in numbered if other.acquired and other.stated == own.stated]
        fits_none = alike and all(other.unbroken and other.images != stated for other in alike)
        fits_other = any(
            other.images == stated and own.step and other.step and abs(own.step / other.step - 1) > 0.1
            for other in alike
        )
        if own.unbroken and (2 * own.images <= stated or fits_none or fits_other):
            return []
        text = (
            f"The header speaks of {stated:,.0f} images, {arrived:,} arrived. The series may be incomplete "
        )
        return [DataWarning("fewer_images", "warning", text + "at its beginning or end.")]
    if first <= 1 or between or len(own.numbers) < own.images:
        return []
    if any(max(other.numbers, default=0) == first - 1 for other in others):  # it continues another series
        return []
    text = f"The first image has the number {first:,.0f}. Check that the series begins where it should."
    return [DataWarning("late_first_image", "info", text)]


def _share_acquisition(one: _Count, other: _Count) -> bool:
    """Whether two series can be of one acquisition, like two echoes or two reconstructions."""
    numbers = {number for number, _ in one.acquisitions} & {number for number, _ in other.acquisitions}
    times, more = ({moment for _, moment in count.acquisitions} for count in (one, other))
    return bool(numbers) and (None in times | more or bool(times & more))


def _examinations(headers: Headers) -> dict[str, int]:
    """Numbers the days of examination in order, because dates themselves are not kept."""
    days = sorted({date for date in headers.study_dates.values() if date})
    return {study: days.index(date) + 1 for study, date in headers.study_dates.items() if date}


def _hold_one_slice_each(files: list[DicomFile]) -> bool:
    """Whether files that do not describe their images can each hold images of one slice, like some over time.

    The next file then holds the next slice. Files that lie further apart than that hold several slices each,
    and nothing says where these are.
    """
    first = files[0].dataset
    pointer = value_of(first, "FrameIncrementPointer")  # the field that tells one image from the next
    fields = [] if pointer is None else [pointer] if isinstance(pointer, int) else list(pointer)
    cosines = vector_of(first, "ImageOrientationPatient", 6)
    places = [vector_of(file.dataset, "ImagePositionPatient", 3) for file in files]
    if cosines is None or any(field in _SLICE_FIELDS for field in fields):
        return False
    normal = np.cross(cosines[:3], cosines[3:])
    along = np.unique(np.round([float(place @ normal) for place in places if place is not None], 2))
    keywords = ("SpacingBetweenSlices", "SliceThickness")  # the first one is the gap in some files
    nominal = max(number_of(first, keyword) or 0.0 for keyword in keywords)
    return len(along) >= FEWEST_SLICES and float(np.median(np.diff(along))) < 1.5 * nominal


@dataclass(slots=True)
class _Scan:
    """A volume of a series, or several on the same slices, and the blocks in which the slices lie."""

    stack: Stack
    name: str  # what tells it from the others of its series
    blocks: list[slice]
    whole: list[slice]  # the blocks that form a volume
    gaps: list[float]  # mm, between these, where the numbers of the images do not run on
    room: tuple[float, float]  # how many images would fill the gaps, at least and at most
    lost: int  # numbers between its own that no image of the series has


def _scan(part: list[Frame], name: str) -> _Scan:
    stack, numbers = to_stack(part), {frame.turn for frame in part}
    along = distances(stack.frames[0], stack.first.normal)
    cut = blocks(along, np.array([frame.instance for frame in stack.frames[0]]))
    whole = [block for block in cut if block.stop - block.start >= FEWEST_SLICES]
    gaps, least, most = [], 0.0, 0.0
    for below, above in pairwise(whole):
        last, first = below.stop - 1, above.start
        if abs(stack.frames[0][last].turn - stack.frames[0][first].turn) > 1:
            gaps.append(float(along[first] - along[last]))
            steps = [float(np.median(np.diff(along[block]))) for block in (below, above)]
            least += len(stack.frames) * (gaps[-1] / max(steps) - 1)
            most += len(stack.frames) * (gaps[-1] / min(steps) - 1)
    lost = max(numbers) - min(numbers) + 1 - len(numbers)
    return _Scan(stack, name, cut, whole, gaps, (least, most), lost)


def _lost_between(scan: _Scan, every: tuple[float, float]) -> DataWarning | None:
    """Whether images are missing between the parts of a series.

    Its images tell it if about as many numbers are left out as there is room for. ``every`` is the room in
    all volumes of the series: two echoes can be numbered one after the other, or in turn. Where the numbers
    run on, the parts were scanned one by one.
    """
    gaps, lost = scan.gaps, scan.lost
    room = min((scan.room, every), key=lambda room: abs(lost - sum(room) / 2))
    if not gaps or not lost or not 0.5 * room[0] <= lost <= 1.5 * room[1]:
        return None
    lost = round(lost * sum(scan.room) / sum(room))
    if lost < 1:  # its own gaps have no room for them
        return None
    where = (
        f"a gap of {gaps[0]:.0f} mm" if len(gaps) == 1 else f"{len(gaps)} gaps of up to {max(gaps):.0f} mm"
    )
    text = (
        f"The series has {where} in which {lost:,} images are missing, so its parts were imported one by "
        "one. Upload the complete series."
    )
    return DataWarning("series_in_parts", "warning", text)


def _collect(files: list[DicomFile], stacks: list[Stack], rejected: list[tuple[InputFile, str, str]]) -> None:
    """Finds the volumes in one series."""
    frames: list[Frame] = []
    one_slice = _hold_one_slice_each(files)
    for file in files:
        try:
            frames += frames_of(file, one_slice)
        except Exception as problem:
            rejected.append((file.item, file.series, _reason(problem)))
    if not frames:
        return
    description = (
        f"{text_of(files[0].dataset, 'SeriesDescription')} {text_of(files[0].dataset, 'ProtocolName')}"
    )
    groups = geometry_groups(frames)
    found: list[Stack] = []
    small: list[Frame] = []
    parts = [part for group in groups for part in separate(group)]
    count_others([images for images, _ in parts])
    scans = [_scan(part, name) for part, name in parts]
    every = sum(scan.room[0] for scan in scans), sum(scan.room[1] for scan in scans)
    for scan in scans:
        stack, name, cut, whole = scan.stack, scan.name, scan.blocks, scan.whole
        alone = sum(n for block in cut if (n := block.stop - block.start) < FEWEST_SLICES)
        if alone and len(cut) > 1:
            text = f"{alone} slices of the same series lie apart from this block and were"
            if alone == 1:
                text = "1 slice of the same series lies apart from this block and was"
            text += f" left out, because fewer than {FEWEST_SLICES} do not form a volume."
            stack.warnings.append(DataWarning("slices_left_out", "info", text))
        lost = _lost_between(scan, every)
        for block in cut:
            piece = Stack([frames[block] for frames in stack.frames], list(stack.warnings), name)
            if lost is not None and block in whole:
                words = (name, f"part {whole.index(block) + 1} of {len(whole)}")
                piece.part = ", ".join(word for word in words if word)
                piece.warnings.append(lost)
            if len(piece.frames[0]) < FEWEST_SLICES:
                small += [frame for frames in piece.frames for frame in frames]
            else:
                found.append(piece)
    if _LOCALIZER.search(description) and sum(len(stack.frames[0]) for stack in found) < 60:
        small += [frame for stack in found for frames in stack.frames for frame in frames]
        found = []
        reason = "Localizer images only serve to plan a scan and were not imported."
    elif len(groups) > 1 and not found:
        reason = (
            f"The {len(frames)} images point in {len(groups)} different directions (localizer, rotating "
            "projection or radial scan) and do not form a volume."
        )
    else:
        reason = f"Fewer than {FEWEST_SLICES} parallel slices do not form a volume."
    kept = {id(frame.file) for stack in found for frames in stack.frames for frame in frames}
    names = {id(frame.file): frame.file for frame in small if id(frame.file) not in kept}
    rejected += [(file.item, file.series, reason) for file in names.values()]
    stacks += found


# --------------------------------------------------------------------------- building a volume


@dataclass(slots=True)
class _Grid:
    """Where the slices of a volume go."""

    plan: Layout  # along the normal
    shifts: npt.NDArray[np.float64] | None  # sideways, in pixels
    extra: tuple[int, int]  # columns and rows that the shifts add
    origin: npt.NDArray[np.float64]


def _grid(sets: list[list[Frame]], reader: _Reader) -> _Grid:
    """The regular grid for the slices, refused if a volume on it needs more memory than allowed.

    All of it follows from the headers, so it is settled before an image is decoded: a few kilobytes can
    announce images of any size, and small images far apart need a grid as large.
    """
    first = sets[0][0]
    apart = np.abs([frame.position - first.position for frame in sets[0]])
    if not apart.max() <= _LONGEST:  # said this way around because it may not be a number
        raise ImagingError(
            "bad_geometry",
            f"The slices lie more than {_LONGEST / 1000:g} m apart, so the positions in their headers cannot "
            "be right.",
        )
    shifts, extra, origin = lateral(sets[0], first.normal)
    # Two bytes hold whole numbers, unless the values turn out to be too large for them
    whole = all(_whole_scale(frame) for frames in sets for frame in frames)
    level = (first.file.columns + extra[0]) * (first.file.rows + extra[1]) * len(sets) * (2 if whole else 4)
    reader.require(level * len(sets[0]))
    plan = layout(distances(sets[0], first.normal), _thickness(first))
    reader.require(level * plan.count)
    return _Grid(plan, shifts, extra, origin)


def _build(stack: Stack, reader: _Reader, report: Callable[[float, str], None]) -> Volume:
    grid = _grid(stack.frames, reader)
    wanted: dict[int, tuple[DicomFile, list[Frame]]] = {}
    for frames in stack.frames:
        for frame in frames:
            wanted.setdefault(id(frame.file), (frame.file, []))[1].append(frame)
    pixels: dict[int, Pixels] = {}
    for number, (file, frames) in enumerate(wanted.values()):
        if number % 8 == 0:
            report(0.9 * number / len(wanted), "Decoding the images")
        found = reader.decode(file, [frame.index or 0 for frame in frames])
        for frame in frames:
            if (frame.index or 0) in found:
                pixels[id(frame)] = found[frame.index or 0]
    report(0.9, "Building the volume")

    warnings = list(stack.warnings)
    lost = sum(id(frame) not in pixels for frames in stack.frames for frame in frames)
    sets = stack.frames
    if lost:
        # A position is usable only if it was read for every time frame
        good = [level for level in range(len(sets[0])) if all(id(frames[level]) in pixels for frames in sets)]
        sets = [[frames[level] for level in good] for frames in sets]
        what = "1 image" if lost == 1 else f"{lost} images"
        text = f"{what} could not be decoded and {'is' if lost == 1 else 'are'} missing from the volume."
        warnings.append(DataWarning("undecodable_images", "error", text))
        if len(sets[0]) < FEWEST_SLICES:
            raise ImagingError("damaged_file", "Too few images of the series could be decoded.")
        grid = _grid(sets, reader)

    first = sets[0][0]
    normal = first.normal
    warnings += grid.plan.warnings
    is_ct = first.file.modality == "CT"
    if grid.shifts is not None:
        warnings.append(_tilt_warning(sets[0], normal, is_ct))
    masked = first.file.modality == "MR" and cannot_be_negative(first.image_type, first.unit)
    data = _assemble(sets, pixels, grid, is_ct, masked, reader, warnings)
    data, sets = _drop_repeated(data, sets, warnings)

    lps = np.eye(4)
    lps[:3, 0] = first.along_columns * first.spacing[0]
    lps[:3, 1] = first.along_rows * first.spacing[1]
    lps[:3, 2] = normal * grid.plan.step
    lps[:3, 3] = grid.origin
    data, affine = canonicalize(data, LPS_TO_RAS @ lps)
    return _describe(np.ascontiguousarray(data), affine, sets, grid.plan, reader, warnings, stack.part)


def _thickness(frame: Frame) -> float | None:
    dataset = frame.file.dataset
    if (plain := number_of(dataset, "SliceThickness")) is not None:
        return plain
    return number_of(Groups(dataset, frame.index or 0).item("PixelMeasuresSequence"), "SliceThickness")


def _tilt_warning(frames: list[Frame], normal: npt.NDArray[np.float64], is_ct: bool) -> DataWarning:
    way = frames[-1].position - frames[0].position
    angle = float(np.degrees(np.arccos(np.clip(abs(way @ normal) / np.linalg.norm(way), 0, 1))))
    cause = "The CT gantry was tilted" if is_ct else "The slices are displaced sideways"
    return DataWarning(
        "gantry_tilt",
        "warning",
        f"{cause} by {angle:.1f} degrees. The slices were moved to their true position on a rectangular "
        "grid by interpolation within each slice; fine detail is slightly smoothed.",
    )


def _whole_scale(frame: Frame) -> bool:
    return float(frame.slope).is_integer() and float(frame.intercept).is_integer()


def _physical(frame: Frame, stored: Pixels, is_ct: bool, masked: bool) -> tuple[Pixels, bool, bool]:
    """Rescaled values, whether they are whole numbers, and whether some became too large for float32.

    Those are infinite. ``masked`` stands for calculated images in which a stored zero means that there is
    no value.
    """
    outside = _padded(frame, stored) if is_ct else None
    if outside is not None:
        # The number that fills them has no meaning, and is often the largest that there is
        stored = np.where(outside, stored.dtype.type(0), stored)
    whole = _whole_scale(frame) and stored.dtype.kind in "iu"
    if whole:
        # Up to here every whole number has a value of its own in float32, which larger ones have not
        largest = max(abs(int(stored.min())), abs(int(stored.max())), 1)
        whole = largest * abs(frame.slope) + abs(frame.intercept) <= 1 << 24
    lost = False
    if whole:
        values: Pixels = stored.astype(np.int32) * int(frame.slope) + int(frame.intercept)
    else:
        with np.errstate(over="ignore", invalid="ignore"):
            values = (stored.astype(np.float64) * frame.slope + frame.intercept).astype(np.float32)
        lost = bool((np.isinf(values) & np.isfinite(stored)).any())
    if outside is not None:
        values = np.where(outside, np.asarray(_AIR, dtype=values.dtype), values)
    if masked and frame.intercept < 0:
        # With the offset, places without a value would get a negative diffusion coefficient or
        # brightness, which cannot exist, and another one in every slice with its own offset
        values = np.where(stored == 0, np.asarray(0, dtype=values.dtype), values)
    return values, whole, lost


def _padded(frame: Frame, stored: Pixels) -> npt.NDArray[np.bool_] | None:
    """Where an image is filled up because nothing was measured there. None if that is nowhere.

    A number that fills an image can also be that of water in the head, so what has the density of tissue is
    only followed from the edge of the image inward. A range with such numbers in it is not believed.
    """
    dataset = frame.file.dataset
    padding = number_of(dataset, "PixelPaddingValue")
    if padding is None:
        return None
    limit = number_of(dataset, "PixelPaddingRangeLimit")
    low, high = sorted((padding, padding if limit is None else limit))
    dark, bright = sorted(value * frame.slope + frame.intercept for value in (low, high))
    tissue = bright > _LEAST_DENSE and dark < _MOST_DENSE
    outside = stored == padding if tissue else (stored >= low) & (stored <= high)
    if tissue and outside.any():
        edge = np.ones_like(outside)
        edge[1:-1, 1:-1] = False
        outside = ndimage.binary_propagation(edge & outside, mask=outside)
    return outside if outside.any() else None


def _assemble(
    sets: list[list[Frame]],
    pixels: dict[int, Pixels],
    grid: _Grid,
    is_ct: bool,
    masked: bool,
    reader: _Reader,
    warnings: list[DataWarning],
) -> Pixels:
    """Fills the regular grid, keeping whole numbers whole."""
    plan, shifts, extra = grid.plan, grid.shifts, grid.extra
    first = pixels[id(sets[0][0])]
    shape = first.shape[0] + extra[0], first.shape[1] + extra[1], plan.count, len(sets)
    fill = _AIR if is_ct else 0.0
    wanted: dict[int, list[tuple[int, float]]] = {}
    for k, parts in enumerate(plan.weights):
        for i, weight in parts:
            wanted.setdefault(i, []).append((k, weight))
    blended = any(len(parts) > 1 for parts in plan.weights)
    dtype: Any = np.float32 if blended else np.int16
    data: Pixels = np.full(shape, fill, dtype=dtype)
    if blended:
        for k, parts in enumerate(plan.weights):
            if parts:
                data[:, :, k] = 0
    all_whole, scaled_up = True, False
    for t, frames in enumerate(sets):
        for i, frame in enumerate(frames):
            if i not in wanted:
                continue
            values, whole, lost = _physical(frame, pixels.pop(id(frame)), is_ct, masked)
            all_whole, scaled_up = all_whole and whole, scaled_up or lost
            if shifts is not None:
                values = _shift(values, shifts[i], extra, fill, whole)
            if data.dtype == np.int16 and not (
                whole and INT16.min <= values.min() and values.max() <= INT16.max
            ):
                reader.require(2 * data.nbytes)
                data = data.astype(np.float32)
            for k, weight in wanted[i]:
                if weight == 1.0:
                    data[:, :, k, t] = values
                else:
                    data[:, :, k, t] += weight * values.astype(np.float32)
    if blended and all_whole and np.abs(data).max() <= INT16.max:
        data = np.rint(data).astype(np.int16)
    reader.require(data.nbytes)
    data, notes = without_invalid(data, fill, scaled_up=scaled_up)
    if scaled_up and data.min() == data.max():
        raise ImagingError(
            "bad_voxels", "The scale in the headers makes the values of the series too large to be used."
        )
    warnings += notes
    if not is_ct and text_of(sets[0][0].file.dataset, "PhotometricInterpretation").upper() == "MONOCHROME1":
        # Low values are meant to be bright; turn the scale around. By halves, because the way from the
        # lowest value to the highest can be too long for float32
        middle = data.min() / 2 + data.max() / 2
        data = 2 * (middle - data / 2) if data.dtype.kind == "f" else _invert(data)
    return data[..., 0] if len(sets) == 1 else data


def _invert(data: Pixels) -> Pixels:
    wide = data.astype(np.int32)
    return (int(wide.max()) + int(wide.min()) - wide).astype(np.int16)


def _shift(
    values: Pixels, shift: npt.NDArray[np.float64], extra: tuple[int, int], fill: float, whole: bool
) -> Pixels:
    """Moves a slice sideways by a fraction of a pixel, on a larger canvas."""
    shape = values.shape[0] + extra[0], values.shape[1] + extra[1]
    moved: Pixels = ndimage.affine_transform(
        values.astype(np.float32), np.ones(2), offset=-shift, output_shape=shape, order=1, mode="nearest"
    )
    # Beyond the edge of the slice nothing was measured
    for axis, (size, length) in enumerate(zip(values.shape, shape, strict=True)):
        place = np.arange(length) - shift[axis]
        outside = (place < -0.5) | (place > size - 0.5)
        moved[(outside, slice(None)) if axis == 0 else (slice(None), outside)] = fill
    return np.rint(moved).astype(np.int32) if whole else moved


def _drop_repeated(
    data: Pixels, sets: list[list[Frame]], warnings: list[DataWarning]
) -> tuple[Pixels, list[list[Frame]]]:
    """Removes time frames that are copies of the first one (the same images sent twice)."""
    if data.ndim == 3 or data.shape[3] > 4:
        return data, sets
    keep = [0] + [t for t in range(1, data.shape[3]) if not np.array_equal(data[..., t], data[..., 0])]
    if len(keep) == data.shape[3]:
        return data, sets
    warnings.append(DataWarning("duplicate_slices", "info", "Images contained twice were imported once."))
    kept = [sets[t] for t in keep]
    return (data[..., 0] if len(keep) == 1 else data[..., keep]), kept


def _describe(
    data: Pixels,
    affine: npt.NDArray[np.float64],
    sets: list[list[Frame]],
    plan: Layout,
    reader: _Reader,
    warnings: list[DataWarning],
    part: str,
) -> Volume:
    """Header information that is useful and not identifying."""
    middle = sets[0][len(sets[0]) // 2]
    dataset, options = middle.file.dataset, reader.options
    # Text shown to users comes from a cleaned copy of the header, never from the original
    shown = deidentify(copy.deepcopy(dataset), reader.salt) if options.deidentify else dataset
    if float(data.min()) == float(data.max()):
        raise ImagingError("empty_volume", "Every pixel of the series has the same value; it is empty.")
    weights = tuple(sets[t][0].b_value for t in range(len(sets)))
    b_values = tuple(value for value in weights if value is not None)
    vectors = {frames[0].b_vector for frames in sets if frames[0].b_vector and (frames[0].b_value or 0) > 50}
    # Some headers of one scan can lack the field. Later volumes can follow the injection
    agents = (_agent(frame.file.dataset) for frame in sets[0])
    agent = next((name for name in agents if agent_given(name)), _agent(dataset))
    groups = Groups(dataset, middle.index or 0)
    timing = groups.item("MRTimingAndRelatedParametersSequence")
    tr = number_of(timing, "RepetitionTime") or number_of(dataset, "RepetitionTime")
    flip = number_of(timing, "FlipAngle") or number_of(dataset, "FlipAngle")
    ti = number_of(dataset, "InversionTime") or number_of(groups.item("MRModifierSequence"), "InversionTimes")
    found = classify(
        Acquisition(
            modality=middle.file.modality,
            text=text_of(dataset, "SeriesDescription"),
            protocol=text_of(dataset, "ProtocolName"),
            image_type=middle.image_type,
            scanning_sequence=as_strings(value_of(dataset, "ScanningSequence"))
            or _enhanced_sequence(dataset),
            sequence_variant=as_strings(value_of(dataset, "SequenceVariant")),
            scan_options=as_strings(value_of(dataset, "ScanOptions")),
            sequence_name=text_of(dataset, "SequenceName") or text_of(dataset, "PulseSequenceName"),
            tr=tr,
            te=middle.echo,
            ti=ti,
            flip=flip,
            three_d=text_of(dataset, "MRAcquisitionType") == "3D",
            agent=agent,
            unit=middle.unit,
            angio=text_of(dataset, "AngioFlag").upper() == "Y",
            b_values=b_values,
            directions=len(vectors),
            frames=len(sets),
        )
    )
    warnings += [DataWarning("sequence_conflict", "warning", note) for note in found.notes]
    sequence, source = found.sequence, found.source
    modality: Modality = (
        "MR" if middle.file.modality == "MR" else "CT" if middle.file.modality == "CT" else "OTHER"
    )
    window = _median_window(sets[0])
    if modality != "CT" and text_of(dataset, "PhotometricInterpretation").upper() == "MONOCHROME1":
        window = None
    unit = _unit(modality, dataset, data, middle, warnings)
    paths = list(dict.fromkeys(frame.file.item.path for frames in sets for frame in frames))
    _content_warnings(dataset, middle, options, {reader.lossy.get(path) for path in paths}, warnings)

    syntax = dataset.file_meta.get("TransferSyntaxUID")
    metadata: dict[str, Any] = {
        "manufacturer": text_of(shown, "Manufacturer")[:64],
        "model": text_of(shown, "ManufacturerModelName")[:64],
        "field_strength_t": number_of(dataset, "MagneticFieldStrength") if modality == "MR" else None,
        "repetition_time_ms": tr,
        "echo_time_ms": middle.echo,
        "inversion_time_ms": ti,
        "flip_angle_deg": flip,
        "tube_voltage_kv": number_of(dataset, "KVP") if modality == "CT" else None,
        "kernel": " ".join(as_strings(value_of(shown, "ConvolutionKernel")))[:32],
        "slice_thickness_mm": _thickness(middle),
        "slice_spacing_mm": round(plan.step, 4),
        "body_part": body_part(text_of(shown, "BodyPartExamined")),
        "patient_position": text_of(shown, "PatientPosition")[:16],
        "image_type": list(image_type_of(shown, middle.index)),
        "series_number": number_of(dataset, "SeriesNumber"),
        "contrast_agent": found.contrast if found.contrast is not None else agent_given(agent),
        "compression": UID(str(syntax)).name if syntax and UID(str(syntax)).is_compressed else None,
        "orientation_source": "header",
        ORIGINAL_FRAME: None if options.deidentify else middle.file.frame_of_reference,
    }
    told_apart = are_told_apart(sets)
    if not told_apart:
        text = (
            f"The series has {len(sets)} images at every position, and their numbers and acquisition times "
            "do not say which of them belong together. They are shown as frames, but each frame can hold "
            "slices of several volumes. Upload the original series if you have it."
        )
        warnings.append(DataWarning("unexplained_images", "warning", text))
    if b_values and max(b_values) > 0:
        metadata["b_values"] = list(weights)  # None where the file does not state it
        if vectors:
            metadata["b_vectors_ras"] = [
                [round(-v[0], 4), round(-v[1], 4), round(v[2], 4)] if (v := frames[0].b_vector) else [0, 0, 0]
                for frames in sets
            ]
    elif len(sets) > 1 and told_apart:
        spacing, dynamic = _time_between(sets, tr)
        metadata["frame_spacing_s"] = spacing
        if not dynamic:
            numbered = all(one[0].instance < later[0].instance for one, later in pairwise(sets))
            order = " in the order of their numbers" if numbered else ""
            text = (
                f"The series has {len(sets)} images at every position, and its header does not say how they "
                f"differ. They are shown as frames{order}; this is not a time series."
            )
            warnings.append(DataWarning("unexplained_images", "warning", text))

    def uid(value: str) -> str | None:
        return (replace_uid(value, reader.salt) if options.deidentify else value) or None

    # The part says only that the kernel tells it from others: the kernel itself is free text, like the title
    kernel = value_of(shown, "ConvolutionKernel") or ""
    kernel = (kernel if isinstance(kernel, str) else " ".join(map(str, kernel)))[:32].strip()
    part = part.replace("kernel", f"kernel {kernel}" if kernel else "")
    part = ", ".join(word for word in part.split(", ") if word)
    volume = Volume(
        data,
        affine,
        modality,
        sequence,
        source,
        description=_name(shown, options.deidentify, _content(sets), part),
        unit=unit,
        source_format="dicom",
        window=window,
        frame_of_reference_uid=replace_uid(middle.file.frame_of_reference, reader.salt) or None,
        study_uid=uid(middle.file.study),
        series_uid=uid(middle.file.series),
        acquisition_plane=plane_of(affine, _slice_axis(affine, sets[0], data)),
        metadata={key: value for key, value in metadata.items() if value not in (None, "", [])},
        warnings=warnings,
        source_files=[reader.copies[path] for path in paths] if options.deidentify else paths,
        deidentified=options.deidentify,
    )
    if options.sequence is not None:
        volume.sequence, volume.sequence_source = options.sequence, "user"
    return volume


def _name(shown: pydicom.Dataset, deidentify: bool, content: Content | None, part: str) -> str:
    """What the series is called, and what it shows where the name does not tell."""
    title, label = _title(shown, deidentify), ""
    if content is not None and content.role != "part":
        label = content.label if described(title, content.label, content.said) != title else ""
    return described(title, ", ".join(word for word in (label, part) if word))


def _time_between(sets: list[list[Frame]], tr: float | None) -> tuple[float | None, bool]:
    """Seconds between two time frames if they can be told, and whether these are time frames."""
    images = [frames[0] for frames in sets]
    clocks = []
    for image in images:
        content = Groups(image.file.dataset, image.index or 0).item("FrameContentSequence")
        both = text_of(content, "FrameAcquisitionDateTime")
        trigger = number_of(image.file.dataset, "TriggerTime")
        clocks.append(
            (
                (both[:8], _clock(both[8:])),
                _written(image.file.dataset) if image.index is None else ("", None),
                ("", trigger / 1000.0 if trigger is not None else None),
            )
        )
    for column in zip(*clocks, strict=True):
        since = [_since(day, seconds, column[0][0]) for day, seconds in column]
        times = np.array([value for value in since if value is not None])
        if len(times) == len(sets) and (np.diff(times) > 0).all():
            return round(float(np.median(np.diff(times))), 4), True
    numbered = len({image.temporal for image in images}) == len(sets)
    echo_planar = "EP" in as_strings(value_of(images[0].file.dataset, "ScanningSequence"))
    if numbered or echo_planar:
        # Echo planar imaging takes one volume per repetition; other techniques need many
        return (round(tr / 1000.0, 4) if echo_planar and tr else None), True
    return None, False


def _title(dataset: pydicom.Dataset, deidentify: bool) -> str:
    """Series description, or the protocol name when there is none."""
    texts = (text_of(dataset, name) for name in ("SeriesDescription", "ProtocolName"))
    return next((text for text in map(clean_description if deidentify else str.strip, texts) if text), "")


def _slice_axis(affine: npt.NDArray[np.float64], frames: list[Frame], data: Pixels) -> int | None:
    """Voxel axis along which slices were stacked, None for (nearly) isotropic volumes."""
    spacing = np.linalg.norm(affine[:3, :3], axis=0)
    if spacing.max() <= 1.25 * spacing.min() and spacing.max() <= 1.5:
        return None
    normal = LPS_TO_RAS[:3, :3] @ frames[0].normal
    return int(np.argmax(np.abs(normal @ (affine[:3, :3] / spacing))))


def _enhanced_sequence(dataset: pydicom.Dataset) -> tuple[str, ...]:
    """Scanning sequence of an enhanced MR object in the terms of the classic one."""
    kinds = {"SPIN": ("SE",), "GRADIENT": ("GR",), "BOTH": ("SE", "GR")}.get(
        text_of(dataset, "EchoPulseSequence").upper(), ()
    )
    if text_of(dataset, "InversionRecovery").upper() == "YES":
        kinds = (*kinds, "IR")
    if text_of(dataset, "EchoPlanarPulseSequence").upper() == "YES":
        kinds = (*kinds, "EP")
    return kinds


def _median_window(frames: list[Frame]) -> tuple[float, float] | None:
    windows = [frame.window for frame in frames if frame.window is not None]
    if not windows:
        return None
    center, width = np.median(np.array(windows), axis=0)
    return float(center), float(width)


def _unit(
    modality: Modality,
    dataset: pydicom.Dataset,
    data: Pixels,
    frame: Frame,
    warnings: list[DataWarning],
) -> str:
    if modality != "CT":
        return _MR_UNITS.get(unit_key(frame.unit), "a.u.")
    stated = text_of(dataset, "RescaleType").upper()
    if stated in ("", "HU", "US") and not (frame.slope == 1.0 and frame.intercept == 0.0 and data.min() >= 0):
        return "HU"
    if stated == "HU":
        return "HU"
    warnings.append(
        DataWarning(
            "not_hounsfield",
            "warning",
            "The values of this CT are not Hounsfield units. Thresholds for bone and tissue do not apply.",
        )
    )
    return "a.u."


def _content_warnings(
    dataset: pydicom.Dataset,
    frame: Frame,
    options: IngestOptions,
    lossy: set[bool | None],
    warnings: list[DataWarning],
) -> None:
    """Notes what the images themselves show. ``lossy`` holds what is known about their compression."""
    if text_of(dataset, "BurnedInAnnotation").upper() == "YES":
        warnings.append(
            DataWarning(
                "burned_in_text",
                "error" if options.deidentify else "warning",
                "The header states that text is drawn into the pixels. It may identify the patient and "
                "cannot be removed automatically. Look through the slices before sharing this series.",
            )
        )
    if True in lossy:
        warnings.append(
            DataWarning(
                "lossy_compression",
                "warning",
                "The images were compressed with loss before they were uploaded. Fine structures and "
                "intensity values may be altered.",
            )
        )
    elif None in lossy:
        warnings.append(
            DataWarning(
                "compression_unstated",
                "info",
                "The images were stored with a compression that can lose detail. Their header does not say "
                "whether it did.",
            )
        )
    tilt = number_of(dataset, "GantryDetectorTilt")
    upright = abs(frame.normal[2]) > 0.99999
    if tilt and abs(tilt) > 0.5 and upright and not any(w.code == "gantry_tilt" for w in warnings):
        warnings.append(
            DataWarning(
                "tilt_inconsistent",
                "warning",
                f"The header reports a gantry tilt of {tilt:.1f} degrees, but the slice positions show none. "
                "The geometry may have been changed by other software; check it against a second series.",
            )
        )
