"""Unpacks uploaded ZIP files without trusting anything in them.

* Names from the archive are never used as paths: every member is written to a numbered
  directory under a sanitized base name.
* Sizes are counted while writing, not taken from the headers. The limits on files and bytes are
  those of the whole upload, however many archives it holds.
* Overlapping members, absurd compression ratios, links and passwords are refused.
* Compressed voxels of other files are unpacked only as far as the header of the file announces.
"""

from __future__ import annotations

import bz2
import gzip
import io
import os
import re
import shutil
import stat
import unicodedata
import zipfile
import zlib
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Literal

from neuroptra.imaging.sniff import sniff
from neuroptra.imaging.types import Progress

_BLOCK = 1 << 20


@dataclass(frozen=True, slots=True)
class Limits:
    files: int = 60_000
    total_bytes: int = 12 << 30
    ratio: float = 400.0  # of everything unpacked so far, checked beyond ratio_from bytes
    ratio_from: int = 512 << 20
    depth: int = 2


@dataclass(frozen=True, slots=True)
class InputFile:
    """A file to import. ``name`` is what the user knows it by, including the folders that matter.

    ``place`` is where it lay in the upload, with every folder and archive around it. Folders often
    hold files of the same names, so this and not the name tells which files belong together.
    """

    path: Path
    name: str
    place: PurePosixPath


@dataclass(slots=True)
class Unpacked:
    files: list[InputFile] = field(default_factory=list)
    rejected: list[tuple[str, str]] = field(default_factory=list)


class _TooMuch(Exception):
    """An archive goes beyond a limit. ``shared``: the limit is that of all archives of the upload."""

    def __init__(self, reason: str, shared: bool = True) -> None:
        super().__init__(reason)
        self.shared = shared


@dataclass(slots=True)
class _Budget:
    """What the archives of one upload may unpack together, and what the open one has unpacked."""

    limits: Limits
    packed: int = 0  # size of the uploaded archive that is open
    own: int = 0  # bytes unpacked from it, with the archives inside it
    files: int = 0  # of all archives of the upload
    written: int = 0

    def add(self, count: int) -> None:
        self.written += count
        self.own += count
        if self.written > self.limits.total_bytes:
            raise _TooMuch("it holds more data than NeurOptra accepts in one upload")
        if self.own > self.limits.ratio_from and self.own > self.limits.ratio * max(self.packed, 1):
            raise _TooMuch("its compression ratio is implausible for medical images", shared=False)


def inflated(packed: bytes, most: int, encoding: Literal["gzip", "bzip2"] = "gzip") -> bytes:
    """Compressed data without its compression: ``most`` bytes, and one more if more would follow.

    How much comes out cannot be told from what goes in: a few kilobytes unpack to gigabytes. So the
    caller says how much the header of its file announces, and nothing is unpacked beyond that.
    Data that is damaged or ends early raises EOFError, OSError or zlib.error.
    """
    stream = io.BytesIO(packed)
    with gzip.GzipFile(fileobj=stream) if encoding == "gzip" else bz2.BZ2File(stream) as source:
        return source.read(most + 1)


def safe_name(name: str) -> str:
    """A harmless file name that still carries the hints of the original."""
    base = PurePosixPath(name.replace("\\", "/")).name
    cleaned = re.sub(r"[^A-Za-z0-9._+-]+", "_", base).lstrip(".")
    return cleaned[-120:] or "file"


def _place(path: str) -> PurePosixPath:
    """A path in the one of two spellings for accents that most systems use."""
    return PurePosixPath(unicodedata.normalize("NFC", path))


def _is_unsafe(name: str) -> bool:
    parts = name.replace("\\", "/").split("/")
    return (
        name.startswith(("/", "\\")) or ".." in parts or bool(re.match(r"^[A-Za-z]:", name)) or "\0" in name
    )


def _overlaps(archive: zipfile.ZipFile) -> bool:
    """Members sharing the same bytes: the trick behind non-recursive ZIP bombs."""
    end = -1
    for info in sorted(archive.infolist(), key=lambda item: item.header_offset):
        if info.header_offset < end:
            return True
        end = info.header_offset + 30 + info.compress_size
    return False


def _extract(zipped: InputFile, label: str, target: Path, budget: _Budget, depth: int, out: Unpacked) -> None:
    """Writes the members of an archive to ``target``. ``label`` goes in front of their names."""
    try:
        archive = zipfile.ZipFile(zipped.path)
    except (zipfile.BadZipFile, OSError, ValueError):
        out.rejected.append((zipped.name, "The ZIP file is damaged or incomplete."))
        return
    with archive:
        if _overlaps(archive):
            out.rejected.append((zipped.name, "The ZIP file is malformed and was not opened."))
            return
        for info in archive.infolist():
            if info.is_dir():
                continue
            parts = info.filename.replace("\\", "/").split("/")
            name = label + "/".join(parts)
            if "__MACOSX" in parts or parts[-1].startswith("._"):
                continue
            if _is_unsafe(info.filename):
                out.rejected.append((name, "Its path points outside the archive; it was not unpacked."))
                continue
            if stat.S_ISLNK(info.external_attr >> 16):
                out.rejected.append((name, "Links inside archives are not followed."))
                continue
            if info.flag_bits & 0x1:
                out.rejected.append((name, "It is password protected. Unpack it and upload the files."))
                continue
            budget.files += 1
            if budget.files > budget.limits.files:
                raise _TooMuch("it contains too many files")
            folder = target / f"{budget.files:06d}"
            folder.mkdir(parents=True)
            destination = folder / safe_name(info.filename)
            try:
                with archive.open(info) as source, destination.open("wb") as sink:
                    while block := source.read(_BLOCK):
                        budget.add(len(block))
                        sink.write(block)
            except (zipfile.BadZipFile, zlib.error, EOFError, OSError, NotImplementedError, RuntimeError):
                destination.unlink(missing_ok=True)
                out.rejected.append((name, "It could not be unpacked; the archive is damaged."))
                continue
            member = InputFile(destination, name, zipped.place / _place("/".join(parts)))
            if sniff(destination) == "zip":
                if depth + 1 >= budget.limits.depth:
                    out.rejected.append(
                        (name, "Archives nested this deeply are not opened. Unpack it first.")
                    )
                else:
                    _extract(member, f"{name}/", target, budget, depth + 1, out)
                destination.unlink(missing_ok=True)
                continue
            out.files.append(member)


def _as_uploaded(files: list[Path]) -> list[InputFile]:
    """Files with their names, and with those folders that not all of them share."""
    places = [path.absolute() for path in files]
    shared = os.path.commonpath([place.parent for place in places]) if places else ""
    return [
        InputFile(path, place.relative_to(shared).as_posix(), _place(place.as_posix()))
        for path, place in zip(files, places, strict=True)
    ]


def unpack(files: list[Path], workdir: Path, progress: Progress, limits: Limits | None = None) -> Unpacked:
    """Replaces ZIP files by their members; other files pass through."""
    out = Unpacked()
    budget = _Budget(limits or Limits())  # one for all archives: many small ones add up like a large one
    for index, item in enumerate(_as_uploaded(files)):
        path = item.path
        if sniff(path) != "zip":
            out.files.append(item)
            continue
        progress.report(index / len(files), "Unpacking the archive")
        before = len(out.files)
        files_before, written_before = budget.files, budget.written
        budget.packed, budget.own = path.stat().st_size, 0
        target = workdir / f"unpacked{index:03d}"
        try:
            _extract(item, f"{item.name}/" if len(files) > 1 else "", target, budget, 0, out)
        except _TooMuch as problem:
            shutil.rmtree(target, ignore_errors=True)
            del out.files[before:]
            # What was given up is gone from the disk and no longer counts
            budget.files, budget.written = files_before, written_before
            earlier = problem.shared and (files_before or written_before)
            others = "with the archives before it, " if earlier else ""
            out.rejected.append((item.name, f"The archive was not opened: {others}{problem}."))
    return out
