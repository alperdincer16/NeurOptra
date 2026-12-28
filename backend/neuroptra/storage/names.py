"""Uploaded file names, made safe to create below a private directory.

Folders are kept, because the import tells by them which files belong together, but nothing can
lead out of the directory. Files and folders that would collide after cleaning get a number.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Container, Iterable
from pathlib import PurePosixPath
from posixpath import join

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
    """Safe names of which none equals another or a folder of another, whatever the case.

    Files share a folder only if they were uploaded in the same one, even if two folders look alike
    after cleaning: a header next to the voxels of another scan would be read as an image.
    """
    files: set[str] = set()
    folders: set[str] = set()
    homes: dict[str, str] = {}  # folder as uploaded -> the one that is created for its files
    occupied: set[str] = set()  # the created ones; other folders only lead to them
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

    def home(parents: list[str]) -> str:
        """A folder without any files so far."""
        folder = ""
        for part in parents:
            folder = free(join(folder, part), files)
            folders.add(folder.casefold())
        if folder.casefold() in occupied:
            folder = free(folder or "folder", files, folders)
            folders.add(folder.casefold())
        occupied.add(folder.casefold())
        return folder

    for name in names:
        *parents, last = safe_name(name).split("/")
        uploaded = name[: max(name.rfind("/"), name.rfind("\\")) + 1]
        if uploaded not in homes:
            homes[uploaded] = home(parents)
        path = free(join(homes[uploaded], last), files, folders)
        files.add(path.casefold())
        result.append(path)
    return result
