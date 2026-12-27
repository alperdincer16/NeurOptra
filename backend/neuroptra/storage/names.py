"""Uploaded file names, made safe to create below a private directory.

Folders are kept, because DICOM exports and FSL files depend on them, but nothing can lead out
of the directory. Names that would collide after cleaning get a number.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Container, Iterable
from pathlib import PurePosixPath

_CONTROL = re.compile(r"[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]")
_DRIVE = re.compile(r"^[A-Za-z]:")
_MAX_PART_BYTES = 200  # file systems allow 255; leaves room for a number
_MAX_DEPTH = 16


def _shorten(part: str) -> str:
    """Cuts the middle of a long name, so that extensions survive."""
    if len(part.encode()) <= _MAX_PART_BYTES:
        return part
    ending = "".join(PurePosixPath(part).suffixes[-2:])
    ending = ending if len(ending.encode()) <= 20 else ""
    kept = part[: len(part) - len(ending)].encode()[: _MAX_PART_BYTES - len(ending.encode())]
    return kept.decode(errors="ignore") + ending


def safe_name(name: str) -> str:
    """A relative path without ``..``, empty parts, drive letters or control characters."""
    text = _CONTROL.sub("", unicodedata.normalize("NFC", name)).replace("\\", "/")
    parts = []
    for raw in _DRIVE.sub("", text).split("/"):
        part = raw.strip()
        if part.strip("."):  # neither empty nor "." or ".."
            parts.append(_shorten(part))
    return "/".join(parts[-_MAX_DEPTH:]) or "file"


def unique_names(names: Iterable[str]) -> list[str]:
    """Safe names of which none equals another or a folder of another, whatever the case."""
    files: set[str] = set()
    folders: set[str] = set()
    moved: dict[str, str] = {}  # folder as uploaded -> folder as created
    counters: dict[str, int] = {}  # keeps thousands of equal names from being tried one by one
    result = []

    def free(path: str, *taken: Container[str]) -> str:
        """The path itself or the first numbered variant that is not taken."""
        candidate = path
        while any(candidate.casefold() in names for names in taken):
            number = counters[path.casefold()] = counters.get(path.casefold(), 1) + 1
            folder, slash, last = path.rpartition("/")
            stem, dot, extension = last.partition(".")
            last = f"{stem} ({number}){dot}{extension}" if stem else f"{last} ({number})"
            candidate = f"{folder}{slash}{last}"
        return candidate

    for name in names:
        *parents, last = safe_name(name).split("/")
        folder = ""
        for part in parents:
            wanted = f"{folder}{part}"
            if wanted.casefold() not in moved:
                moved[wanted.casefold()] = free(wanted, files)
                folders.add(moved[wanted.casefold()].casefold())
            folder = moved[wanted.casefold()] + "/"
        path = free(f"{folder}{last}", files, folders)
        files.add(path.casefold())
        result.append(path)
    return result
