"""Unpacks uploaded ZIP files without trusting anything in them.

* Names from the archive are never used as paths: every member is written to a numbered
  directory under a sanitized base name.
* Sizes are counted while writing, not taken from the headers.
* Overlapping members, absurd compression ratios, links and passwords are refused.
"""

from __future__ import annotations

import re
import stat
import zipfile
import zlib
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath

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
    """A file to import. ``name`` is what the user knows it by, including folders in an archive."""

    path: Path
    name: str


@dataclass(slots=True)
class Unpacked:
    files: list[InputFile] = field(default_factory=list)
    rejected: list[tuple[str, str]] = field(default_factory=list)


class _TooMuch(Exception):
    pass


@dataclass(slots=True)
class _Budget:
    limits: Limits
    packed: int
    files: int = 0
    written: int = 0

    def add(self, count: int) -> None:
        self.written += count
        if self.written > self.limits.total_bytes:
            raise _TooMuch("it holds more data than NeurOptra accepts in one upload")
        if self.written > self.limits.ratio_from and self.written > self.limits.ratio * max(self.packed, 1):
            raise _TooMuch("its compression ratio is implausible for medical images")


def safe_name(name: str) -> str:
    """A harmless file name that still carries the hints of the original."""
    base = PurePosixPath(name.replace("\\", "/")).name
    cleaned = re.sub(r"[^A-Za-z0-9._+-]+", "_", base).lstrip(".")
    return cleaned[-120:] or "file"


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


def _extract(path: Path, label: str, target: Path, budget: _Budget, depth: int, out: Unpacked) -> None:
    try:
        archive = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, OSError, ValueError):
        out.rejected.append((label, "The ZIP file is damaged or incomplete."))
        return
    with archive:
        if _overlaps(archive):
            out.rejected.append((label, "The ZIP file is malformed and was not opened."))
            return
        for info in archive.infolist():
            if info.is_dir():
                continue
            name = f"{label}/{info.filename}" if depth else info.filename
            parts = info.filename.replace("\\", "/").split("/")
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
            if sniff(destination) == "zip":
                if depth + 1 >= budget.limits.depth:
                    out.rejected.append(
                        (name, "Archives nested this deeply are not opened. Unpack it first.")
                    )
                else:
                    _extract(destination, name, target, budget, depth + 1, out)
                destination.unlink(missing_ok=True)
                continue
            out.files.append(InputFile(destination, name))


def unpack(files: list[Path], workdir: Path, progress: Progress, limits: Limits | None = None) -> Unpacked:
    """Replaces ZIP files by their members; other files pass through."""
    limits = limits or Limits()
    out = Unpacked()
    for index, path in enumerate(files):
        if sniff(path) != "zip":
            out.files.append(InputFile(path, path.name))
            continue
        progress.report(index / len(files), "Unpacking the archive")
        before = len(out.files)
        budget = _Budget(limits, path.stat().st_size)
        try:
            _extract(path, path.name, workdir / f"unpacked{index:03d}", budget, 0, out)
        except _TooMuch as problem:
            for item in out.files[before:]:
                item.path.unlink(missing_ok=True)
            del out.files[before:]
            out.rejected.append((path.name, f"The archive was not opened: {problem}."))
    return out
