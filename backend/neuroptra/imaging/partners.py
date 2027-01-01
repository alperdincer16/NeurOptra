"""Which files of an upload belong together.

Some formats spread an image or a model over two files. A header with the voxels of another scan
looks like any other image, so nothing is guessed here: files are joined only when they lie in the
same folder, or when one names the other with its folder, and when no other file could be meant.
Folders are those of the upload or of an archive in it, never those that files are unpacked to.
"""

from __future__ import annotations

import posixpath
import re
import unicodedata
from collections.abc import Container, Iterable, Mapping
from functools import cached_property
from pathlib import Path, PurePosixPath

from neuroptra.imaging.archive import InputFile
from neuroptra.imaging.masks import stem_of
from neuroptra.imaging.sniff import Kind
from neuroptra.imaging.types import ImagingError

IMAGES: tuple[Kind, ...] = ("nifti", "nifti_header", "analyze", "nrrd")
VOXELS = re.compile(r"\.img(\.gz)?$", re.IGNORECASE)
_HEADER = re.compile(r"\.hdr(\.gz)?$", re.IGNORECASE)
# When an upload is stored, further files of the same name become "T1 (2).hdr", "T1 (3).hdr" and
# so on. This also happens to files whose folders differ in upper and lower case only
_NUMBERED = re.compile(r"^([^.]+) \(\d+\)(\..*)?$", re.DOTALL)


def _alike(name: str) -> str:
    """Names are compared without regard to case, because some systems do not distinguish it."""
    return name.casefold()


def _before(name: str, others: Container[str]) -> str:
    """The name that a file may have had before it was numbered."""
    while (match := _NUMBERED.match(name)) and match[1] + (match[2] or "") in others:
        name = match[1] + (match[2] or "")
    return name


def _uncertain() -> ImagingError:
    return ImagingError(
        "ambiguous_data_file",
        "Several files of the same name were uploaded, so it is not certain which of them belong together. "
        "Upload each series in a folder or ZIP file of its own.",
    )


class _Folder:
    """The files of one folder by their names."""

    def __init__(self, files: list[InputFile]) -> None:
        self.files = files
        self.names: dict[Path, tuple[str, str]] = {}  # as it is now, as it may have been before
        self.exact: dict[str, list[InputFile]] = {}
        self.equal: dict[str, list[InputFile]] = {}  # by the name before
        self.near: dict[str, list[InputFile]] = {}  # by the name without its extension
        present = {_alike(file.place.name) for file in files}
        for file in files:
            name = _alike(file.place.name)
            before = _before(name, present)
            self.names[file.path] = name, before
            self.exact.setdefault(name, []).append(file)
            self.equal.setdefault(before, []).append(file)
            for stem in {stem_of(name), stem_of(before)}:
                self.near.setdefault(stem, []).append(file)


class Partners:
    """Finds the files that another file needs, and refuses to choose between several."""

    def __init__(self, files: Mapping[Kind, Iterable[InputFile]]) -> None:
        self.unclear: set[Path] = set()  # descriptions that may belong to more than one image
        self._files = files
        self._folders: dict[str, _Folder] = {}  # those that were asked for: a disc can hold thousands

    @cached_property
    def _kinds(self) -> dict[Path, Kind]:
        return {item.path: kind for kind, items in self._files.items() for item in items}

    @cached_property
    def _places(self) -> dict[str, list[InputFile]]:
        found: dict[str, list[InputFile]] = {}
        for items in self._files.values():
            for item in items:
                found.setdefault(str(item.place.parent), []).append(item)
        return found

    def _folder(self, place: PurePosixPath) -> _Folder:
        """The folder of a file."""
        name = str(place.parent)
        if name not in self._folders:
            self._folders[name] = _Folder(self._places.get(name, []))
        return self._folders[name]

    def _is_doubled(self, item: InputFile) -> bool:
        """Whether another file of the folder may have had the same name."""
        folder = self._folder(item.place)
        return len(folder.equal[folder.names[item.path][1]]) > 1

    def _beside(self, item: InputFile) -> list[InputFile]:
        """The files of the folder that share the name of a file but for the extension, itself included."""
        folder = self._folder(item.place)
        stems = {stem_of(name) for name in folder.names[item.path]}
        return list({file.path: file for stem in stems for file in folder.near[stem]}.values())

    def voxels(self, header: InputFile) -> InputFile:
        """The .img file of a NIfTI or Analyze header."""
        near = self._beside(header)
        images = [file for file in near if VOXELS.search(file.place.name)]
        headers = [file for file in near if _HEADER.search(file.place.name) or file.path == header.path]
        if not images:
            raise ImagingError(
                "missing_data_file",
                "This header needs the .img file with its voxels, which has the same name and lies in the "
                "same folder. Upload both files together.",
            )
        if len(images) > 1 or len(headers) > 1 or self._is_doubled(images[0]):
            raise _uncertain()
        return images[0]

    def named(self, item: InputFile, path: str) -> InputFile:
        """The file that another one refers to by a path that starts at its own folder."""
        path = path.replace("\\", "/")
        if path.startswith("/") or re.match(r"[A-Za-z]:", path):
            # A place on the computer that wrote the file. Only the name can be of use here
            path = re.sub(r"^[A-Za-z]:", "", path).rsplit("/", 1)[-1]
        path = unicodedata.normalize("NFC", path)
        place = PurePosixPath(posixpath.normpath(item.place.parent / path))
        found = self._folder(place).exact.get(_alike(place.name), [])
        if not found:
            raise ImagingError(
                "missing_data_file",
                "This file refers to a second file that was not uploaded with it or lies in another folder "
                "than it says. Upload both files as they were stored.",
            )
        if len(found) > 1 or self._is_doubled(item) or self._is_doubled(found[0]):
            raise _uncertain()
        return found[0]

    def description(self, item: InputFile, kind: Kind) -> InputFile | None:
        """The table or JSON file that has the name of an image."""
        found = [file for file in self._beside(item) if self._kinds[file.path] == kind]
        if len(found) == 1 and not self._is_doubled(item) and not self._is_doubled(found[0]):
            return found[0]
        self.unclear.update(file.path for file in found)
        return None

    def legend(self, item: InputFile) -> InputFile | None:
        """The JSON file that says what the labels of a label map mean, called as the export calls it."""
        folder = self._folder(item.place)
        stems = {f"{stem_of(name)}_labels" for name in folder.names[item.path]}
        near = {file.path: file for stem in stems for file in folder.near.get(stem, [])}
        found = [file for file in near.values() if file.place.suffix.lower() == ".json"]
        if len(found) == 1 and not self._is_doubled(item) and not self._is_doubled(found[0]):
            return found[0]
        self.unclear.update(file.path for file in found)
        return None

    def folder_table(self, item: InputFile, kind: Kind) -> InputFile | None:
        """The only file of a kind in the folder of an image, unless its name is that of an image."""
        found = [file for file in self._folder(item.place).files if self._kinds[file.path] == kind]
        if len(found) != 1 or any(self._kinds[file.path] in IMAGES for file in self._beside(found[0])):
            return None
        return found[0]

    def other_images(self, item: InputFile) -> list[InputFile]:
        """The other images in the folder of an image."""
        files = self._folder(item.place).files
        return [file for file in files if file.path != item.path and self._kinds[file.path] in IMAGES]
