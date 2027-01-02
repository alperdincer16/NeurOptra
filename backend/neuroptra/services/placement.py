"""Where the series of a case lie relative to each other (docs/API.md section 1).

The reference series defines the case world, and ``Series.to_world`` says where another one lies in it.
That place is known only if something leads from the reference series to the other one, step by step:

* They are images of one examination, see ``_Examinations``, and they lie in the same place. What they have
  in common says nothing once one of them was moved away.
* A person has said that one, which is a map, was made in the space of the other.
* A registration of one to the other was accepted.

When a series moves, the rest of its examination and whatever was placed relative to it move along. Where
the files only suggest that a series belongs to it, the series stays where it is and is marked.

The copy that a deformable registration makes lies on the grid of the fixed series. As long as nobody has
accepted the registration it is only there to be looked at, and nothing may be built on it.
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Callable, Container, Iterable, Sequence
from functools import cached_property
from itertools import combinations, product

import numpy as np
from sqlalchemy import select

from neuroptra.db import Session, new_id
from neuroptra.errors import conflict
from neuroptra.imaging.types import ORIGINAL_FRAME, Affine, DataWarning
from neuroptra.models import Case, Job, Mesh, MeshVersion, Registration, Series, Tractogram
from neuroptra.schemas.common import Warning_
from neuroptra.schemas.imaging import SeriesOut
from neuroptra.services import builds, images, plans, tracts
from neuroptra.services.values import IDENTITY, matrix, rows, same_matrix
from neuroptra.services.wording import SEQUENCE

Relation = Callable[[Series, Series], bool]

# Series.details holds under this key which series came with one upload. It is not shown to anybody. The
# uploads themselves are not enough: they stay with the original when a case is duplicated.
_UPLOAD = "upload"
# And under this one the series in whose space a map was made, if a person named it with the upload
_SPACE = "space_of"
# Beside it once that series was deleted: what tells other images of its examination, see ``_examination``
_FORMER = "space_was"
# In the details of a reference series: the ones before it under which the case world was the same
_SAME_WORLD = "same_world_as"
# What of the details is not shown to anybody
_INTERNAL = {_UPLOAD, _SPACE, _FORMER, _SAME_WORLD, "older_plans", tracts.PLACED, ORIGINAL_FRAME}
# How far the registration of images that already lay right may move a corner of them
_ACCURACY_MM = 3.0
# What is said of a map with the voxels of other images than those that were named for it. First that the
# reference series was not followed for this reason, then that another series was nevertheless
_BY_ITS_GRID = (
    "The activation map has the voxels of another series of this case ({}), not those of the reference "
    "series that was chosen for it. So it was not placed like the reference series. Check the overlay."
)
_AGAINST_ITS_GRID = (
    "This activation map was placed like the series that was chosen for it ({}), but it has the voxels of "
    "another one ({}). If it was resampled into the space of that one, delete it and add it again with that "
    "series."
)

# Why deformed images are only there to be looked at: what they are listed with, and what is answered to
# whoever wants to build something on them
_UNREVIEWED = (
    "The registration that deformed these images has not been accepted yet. Check the overlay, then accept "
    "or reject the registration. Until then they are not used for segmentation or as the reference series.",
    "These images were deformed by a registration that has not been accepted. Compare them with the fixed "
    "series and accept the registration first.",
)
_FAILED = (
    "The registration that deformed these images failed the automatic checks, so it cannot be accepted. They "
    "are not used for segmentation or as the reference series.",
    "These images were deformed by a registration that failed the automatic checks, so they can only be "
    "looked at. Use the original images instead.",
)
_NEVER_REVIEWED = (
    "The registration that deformed these images was deleted with one of its series before it had been "
    "accepted. They are not used for segmentation or as the reference series.",
    "The registration that deformed these images was deleted before it had been accepted, so they can only "
    "be looked at. Use the original images instead.",
)
# Why the reference series cannot be deleted: other images are left, or none
_NO_OTHER = (
    "The models and plans of this case are positioned relative to this series, and no other "
    "series could take its place. Delete them first."
)
_LAST = (
    "Models, tracts or plans of this case are positioned relative to this series, the last one with images. "
    "Delete them first, or make a new case for other images."
)


def _frames(series: Series) -> set[str]:
    """The UID of its frame of reference in every form that is known: as it is stored, and as the files state
    it if they were not de-identified."""
    known = (series.frame_of_reference_uid, series.details.get(ORIGINAL_FRAME))
    return {uid for uid in known if uid is not None}


def is_map(series: Series) -> bool:
    """Whether these are the statistics of a functional study, not images that somebody has acquired."""
    return series.details.get("role") == "activation"


def _same_frame(a: Series, b: Series) -> bool:
    return not _frames(a).isdisjoint(_frames(b))


def _same_space(a: Series, b: Series) -> bool:
    """Whether the scanner says that the two have one coordinate system, or a person does, see ``follow``."""
    one, other = a.details.get(_SPACE), b.details.get(_SPACE)  # which can have been deleted
    return _same_frame(a, b) or one == b.id or other == a.id or (one is not None and one == other)


def _other_frame(a: Series, b: Series) -> bool:
    """Whether the scanner says that the patient lay differently in the two.

    Every series carries the replaced UID of its frame, except some that were stored without de-identification
    in earlier versions. These have only the original one, which cannot be compared with a replaced one: both
    can come from the same scan, but nothing says that they do.
    """
    named = a.frame_of_reference_uid is not None and b.frame_of_reference_uid is not None
    replaced = all(item.deidentified or ORIGINAL_FRAME in item.details for item in (a, b))
    return named and (replaced or a.deidentified == b.deidentified) and not _same_frame(a, b)


def _same_grid(a: Series, b: Series) -> bool:
    return a.dims == b.dims and bool(np.allclose(matrix(a.affine), matrix(b.affine), rtol=0, atol=1e-3))


def _same_place(a: Series, b: Series) -> bool:
    return same_matrix(a.to_world, b.to_world)


def _examination(series: Series) -> str:
    """What tells later, when these images are gone, that others are of the same examination: their frame of
    reference or, if the files name none, that they are the same images once more. Two heads in a standard
    space have the same voxel grid, so the values count as well. Only to be compared, so it shows nothing."""
    grid = [*series.dims, *np.round(matrix(series.affine), 3).ravel().tolist()]
    images = [grid, sorted(series.intensity.items())]
    return hashlib.sha256(json.dumps(series.frame_of_reference_uid or images).encode()).hexdigest()


def _elsewhere(a: Series, b: Series) -> bool:
    """Whether the images of ``a`` would lie clearly elsewhere if they were placed like those of ``b``."""
    corners = matrix(a.affine) @ np.array([(*corner, 1) for corner in product(*((0, n) for n in a.dims))]).T
    steps = (matrix(a.to_world) - matrix(b.to_world)) @ corners
    return bool(np.linalg.norm(steps[:3], axis=0).max() > _ACCURACY_MM)


class _Examinations:
    """Tells which series are images of one examination.

    Those that name the same frame of reference are. A file that names none, like most NIfTI files, is taken
    to belong to the images with the same voxel grid, as an image and what was made from it have it. But the
    same protocol gives two examinations one grid as well, and once that shows, the grid no longer tells:

    * Scans on it name different frames, so the patient lay differently in them. A file without a frame may
      have been made from any of them.
    * Series on it lie in different places, so one of them was registered. Nobody knows which of the others
      belong to it.
    * A series on it came with others that all had to be registered to a place elsewhere, and it did not.

    Of a map, a person can have named the series. Then that is known, and its grid tells nothing more. Once
    that series was deleted, the map belongs to other images only if they are of the same examination, for
    example the same files once more.

    ``unplaced`` are new series whose place has yet to be found.
    """

    def __init__(self, placement: Placement, unplaced: Iterable[Series] = ()) -> None:
        self._placement = placement
        waiting = {item.id for item in unplaced}
        # Also if that series was deleted: it was not one of those with the grid of the map
        self._told = {item.id for item in placement.series.values() if _SPACE in item.details}
        grids: dict[int, list[Series]] = {}
        for item in placement.series.values():
            if not placement.is_copy(item) and item.id not in self._told:
                grids.setdefault(placement.grid_of(item), []).append(item)
        named = {grid: [item for item in group if _frames(item)] for grid, group in grids.items()}
        self._disputed = {
            grid
            for grid, group in named.items()
            if any(not _same_frame(a, b) for a, b in combinations(group, 2))
        }
        reference = placement.reference
        # What is known without the grids that are in question here
        known = (
            placement.known_from(reference, self.certain) if reference and placement.placed_alone() else ()
        )
        self._divided: set[int] = set()
        for grid, group in grids.items():
            placed = [item for item in group if item.id not in waiting]
            if any(not _same_place(item, placed[0]) for item in placed[1:]) or self._doubtful(placed, known):
                self._divided.add(grid)

    def _doubtful(self, group: list[Series], known: Container[str]) -> bool:
        """The last of the three cases. It matters only where the grid links a series to a known place."""
        if not any(item.id in known for item in group):
            return False
        for item in group:
            others = [
                other
                for other in self._placement.series.values()
                if other.id in known and self._placement.came_together(item, other)
            ]
            if item.id not in known and others and all(_elsewhere(item, other) for other in others):
                return True
        return False

    def possible(self, a: Series, b: Series) -> bool:
        """Whether the frame, a person or the grid speaks for it."""
        if _same_space(a, b):
            return True
        if not self._told.isdisjoint((a.id, b.id)):
            return any(one.details.get(_FORMER) == _examination(other) for one, other in ((a, b), (b, a)))
        grid = self._placement.grid_of(a)
        return grid == self._placement.grid_of(b) and grid not in self._disputed

    def certain(self, a: Series, b: Series) -> bool:
        """Whether it is sure enough to move one with the other. An upload has to confirm what a grid says."""
        if _same_space(a, b):
            return True
        placement, reference = self._placement, self._placement.reference
        if not self.possible(a, b) or not placement.came_together(a, b):
            return False
        # An upload with the reference series in it can hold another examination besides. Its files can be
        # from either, unless they have the grid of the reference or that of a scan with a frame
        return (
            reference is None
            or not placement.came_together(a, reference)
            or placement.grid_of(a) == placement.grid_of(reference)
            or a.frame_of_reference_uid is not None
            or b.frame_of_reference_uid is not None
        )

    def likely(self, a: Series, b: Series) -> bool:
        """Whether something speaks for it and nothing against it."""
        return self.certain(a, b) or (self.possible(a, b) and self._placement.grid_of(a) not in self._divided)


class Placement:
    def __init__(self, db: Session, case: Case) -> None:
        self._db = db
        self._case = case
        query = select(Series).where(Series.case_id == case.id).order_by(Series.created_at, Series.id)
        self.series = {item.id: item for item in db.scalars(query)}
        self._registrations = list(db.scalars(select(Registration).where(Registration.case_id == case.id)))
        self._accepted = [item for item in self._registrations if item.status == "accepted"]
        self._copies = {
            item.resampled_series_id: item for item in self._registrations if item.resampled_series_id
        }
        self._grids: dict[str, int] = {}
        self._first_on_grid: list[Series] = []

    @property
    def reference(self) -> Series | None:
        return self.series.get(self._case.reference_series_id or "")

    @property
    def origin(self) -> Series | None:
        """The reference series. Where only maps are left, the first of them stands in for it."""
        left = (item for item in self.series.values() if not self.is_unreviewed_copy(item))
        return self.reference or next(left, None)

    def is_copy(self, series: Series) -> bool:
        """Whether a registration made these images by deforming others."""
        return series.id in self._copies

    def grid_from(self, series: Series) -> Series:
        """The series whose grid these images lie on, if a registration made them by deforming others."""
        while (made := self._copies.get(series.id)) is not None:
            series = self.series[made.fixed_series_id]
        return series

    def _obstacle(self, series: Series) -> tuple[str, str] | None:
        """Why nothing may be built on these images, in the two forms above."""
        if (registration := self._copies.get(series.id)) is not None:
            if registration.quality == "failed":
                return _FAILED
            return None if registration.status == "accepted" else _UNREVIEWED
        # A registration is deleted with either of its series. Had it been accepted, the copy would no
        # longer name it, see remove()
        gone = series.registration_id is not None and all(
            item.id != series.registration_id for item in self._registrations
        )
        return _NEVER_REVIEWED if gone else None

    def is_unreviewed_copy(self, series: Series) -> bool:
        """Whether these are the deformed images of a registration that nobody has accepted."""
        return self._obstacle(series) is not None

    def refusal(self, series: Series) -> str | None:
        """What to answer whoever wants to build something on such images."""
        obstacle = self._obstacle(series)
        return obstacle[1] if obstacle else None

    def require_reviewed(self, *used: Series) -> None:
        """Refuses to build something on deformed images that nobody has accepted."""
        for series in used:
            if (reason := self.refusal(series)) is not None:
                raise conflict("registration_unreviewed", reason)

    # -------------------------------------------------------------------------- queries

    def _reach(self, start: Iterable[Series], follow: Callable[[Series, Series], bool]) -> set[str]:
        """Every series that can be reached step by step."""
        found = {item.id for item in start}
        queue = list(found)
        while queue:
            here = self.series[queue.pop()]
            for item in self.series.values():
                if item.id not in found and follow(here, item):
                    found.add(item.id)
                    queue.append(item.id)
        return found

    def _registered(self, a: Series, b: Series) -> bool:
        """Whether a registration places ``b`` relative to ``a``.

        A deformable one moves nothing, but its copy lies on ``a``, whether somebody accepted it or not,
        until the copy is registered by itself.
        """
        made = self._copies.get(b.id)
        if made is not None and made.fixed_series_id == a.id and b.registration_id == made.id:
            return _same_place(a, b)
        return any(
            item.fixed_series_id == a.id and item.moving_series_id == b.id and item.mode != "deformable"
            for item in self._accepted
        )

    def grid_of(self, series: Series) -> int:
        """A number that the series has in common with those on the same voxel grid."""
        if series.id not in self._grids:
            known = enumerate(self._first_on_grid)
            grid = next((n for n, other in known if _same_grid(series, other)), len(self._first_on_grid))
            if grid == len(self._first_on_grid):
                self._first_on_grid.append(series)
            self._grids[series.id] = grid
        return self._grids[series.id]

    @cached_property
    def _imports(self) -> dict[str, str]:
        """The import that made a series, for those from before ``place_new`` noted what came together."""
        query = select(Job.id, Job.result).where(
            Job.case_id == self._case.id, Job.kind.in_(("ingest", "sample")), Job.result.is_not(None)
        )
        return {
            series_id: job_id
            for job_id, result in self._db.execute(query)
            for series_id in (result or {}).get("series_ids", ())
        }

    def came_together(self, a: Series, b: Series) -> bool:
        """Whether both were added with one upload."""
        one, other = (item.details.get(_UPLOAD) or self._imports.get(item.id) for item in (a, b))
        return one is not None and one == other

    def known_from(self, start: Series, related: Relation | None = None) -> set[str]:
        """The series whose place relative to this one is known, with the series itself."""
        related = related or _Examinations(self).likely

        def leads(a: Series, b: Series) -> bool:
            if self.is_unreviewed_copy(b):
                return False
            together = related(a, b) and _same_place(a, b)
            return together or self._registered(a, b) or self._registered(b, a)

        return self._reach([start], leads)

    def aligned(self) -> set[str]:
        """The series whose place in the case world is known."""
        return self.known_from(self.origin) if self.origin else set()

    def companions(self, series: Series) -> list[tuple[Series, Affine]]:
        """The other series whose place relative to this one is known.

        Each comes with the affine that leads from its voxels to the coordinates of this one,
        so that an algorithm can compare them position by position.
        """
        return [] if self.is_unreviewed_copy(series) else self._seen_from(series, self.known_from(series))

    def unreviewed_companions(self, series: Series) -> list[tuple[Series, Affine]]:
        """The deformed copies that would be among them if somebody accepted their registration."""
        if self.is_unreviewed_copy(series):
            return []
        known = self.known_from(series)
        return self._seen_from(
            series,
            {
                item.resampled_series_id
                for item in self._registrations
                if item.status == "unreviewed" and item.quality != "failed" and item.fixed_series_id in known
            },
        )

    def _seen_from(self, series: Series, others: Container[str | None]) -> list[tuple[Series, Affine]]:
        back = np.linalg.inv(matrix(series.to_world))
        return [
            (item, back @ matrix(item.to_world) @ matrix(item.affine))
            for item in self.series.values()
            if item.id in others and item is not series
        ]

    def present(self, chosen: Iterable[Series] | None = None) -> list[SeriesOut]:
        known, reference = self.aligned(), self.reference
        shown_ones = images.in_order(self.series.values()) if chosen is None else list(chosen)
        stored, result = images.stored_sizes(self._db, shown_ones), []
        for item in shown_ones:
            obstacle = None if item is reference else self._obstacle(item)
            contradicts = reference is not None and _other_frame(item, reference)
            aligned = obstacle is not None or item.id in known
            shown = images.present(item, aligned=aligned, contradicts=contradicts, stored=stored[item.id])
            shown.metadata = {key: value for key, value in shown.metadata.items() if key not in _INTERNAL}
            if obstacle is not None:
                note = Warning_(code="unregistered", severity="info", message=obstacle[0])
                shown.warnings.append(note)
            result.append(shown)
        return result

    def placed_alone(self) -> set[str]:
        """The series that a registration of their own places."""
        return {item.moving_series_id for item in self._accepted if item.mode != "deformable"}

    def _followers(self, moving: Series, fixed: Series) -> set[str]:
        """What moves along with a series, without the series itself.

        The rest of its examination does, unless it contains the series it is registered to or the
        reference: then the patient moved between the images, and only this one is corrected.
        """
        examinations = _Examinations(self)
        reference, alone = self.reference, self.placed_alone()
        anchors = [item for item in (reference, fixed) if item is not None and item is not moving]
        staying = {
            item.id
            for item in self.series.values()
            if item is not moving
            and (item.id in alone or any(item is other or _same_space(item, other) for other in anchors))
        }
        staying |= self._reach(anchors, lambda a, b: b is not moving and examinations.certain(a, b))
        # A series that a registration has moved lent its place to whatever was added on its grid later
        lent = moving.id in alone and not any(_same_place(moving, other) for other in anchors)
        related = examinations.possible if lent else examinations.certain

        def follow(a: Series, b: Series) -> bool:
            if b is reference:
                return False
            return self._registered(a, b) or (b.id not in staying and related(a, b) and _same_place(a, b))

        return self._reach([moving], follow) - {moving.id}

    def _relative(self, series: Series, among: Iterable[Series], related: Relation) -> Series | None:
        """A series that shows where the examination of this one lies.

        The one that a person named comes first, then the reference, and last a series that was corrected
        within the examination.
        """
        named = series.details.get(_SPACE)
        corrected = {
            item.moving_series_id
            for item in self._accepted
            if item.mode != "deformable"
            and related(self.series[item.fixed_series_id], self.series[item.moving_series_id])
        }
        found = [item for item in among if related(item, series) and not self.is_unreviewed_copy(item)]
        return min(
            found,
            key=lambda item: (item.id != named, item is not self.reference, item.id in corrected),
            default=None,
        )

    # -------------------------------------------------------------------------- changes

    def follow(self, new: Series, series: Series, together: Iterable[Series] = ()) -> DataWarning | None:
        """Places a new map like the series in whose space a person says it was made. They move together.

        If the scanner says that the patient lay differently in the two, that person is wrong or has only left
        what the page suggests. The voxels can speak against it as well, if they are those of other images,
        also of ones that came ``together`` with the map. They outweigh the reference series, which is named
        most easily without a reason. Otherwise the person decides, and the note that is returned says so.
        """
        if _other_frame(new, series):
            return None
        other = self._other_grid(new, series, (*self.series.values(), *together))
        if other is not None and series is self.reference:
            return DataWarning("map_grid", "info", _BY_ITS_GRID.format(SEQUENCE[other.sequence]))
        new.details = {**new.details, _SPACE: series.id}
        new.to_world = series.to_world
        return None if other is None else self._against_its_grid(new, series, other)

    def _against_its_grid(self, new: Series, named: Series, other: Series) -> DataWarning:
        words = _AGAINST_ITS_GRID.format(SEQUENCE[named.sequence], SEQUENCE[other.sequence])
        note = DataWarning("map_grid", "warning", words)
        new.warnings = [*new.warnings, images.warning_json(note)]
        return note

    def _other_grid(self, new: Series, named: Series, among: Iterable[Series]) -> Series | None:
        """Images with the voxels of a map that the series named for it does not have, and that are not known
        to lie where that one lies."""
        if _same_grid(new, named):
            return None
        known = self.known_from(named)
        for item in among:
            there = item.id in known and _same_place(item, named)
            if not (there or is_map(item) or self.is_copy(item)) and _same_grid(item, new):
                return item
        return None

    def place_new(self, new: Iterable[Series]) -> list[DataWarning]:
        """Gives series that were just added with one upload the place of the examination they belong to.

        The notes that are returned say what they have shown about maps that were there before them.
        """
        upload, placed, added = new_id(), list(self.series.values()), list(new)
        for item in added:
            item.details = {**item.details, _UPLOAD: upload}
            self.series[item.id] = item
        self._place(added, placed)
        notes, again = [], []
        for item, named, other in self._with_grid_of(added):
            if named is not self.reference:
                notes.append(self._against_its_grid(item, named, other))
                continue
            # As if the map had come after these images, see follow()
            item.details = {key: value for key, value in item.details.items() if key != _SPACE}
            notes.append(DataWarning("map_grid", "info", _BY_ITS_GRID.format(SEQUENCE[other.sequence])))
            again.append(item)
        self._place(again, [item for item in self.series.values() if item not in again])
        return notes

    def _with_grid_of(self, new: Sequence[Series]) -> list[tuple[Series, Series, Series]]:
        """The maps that were there before new images with their voxels, which speak against the series that
        was named for them. Each comes with that one and with the new one."""
        found = []
        for item in self.series.values():
            named = self.series.get(item.details.get(_SPACE, ""))
            told = any(note["code"] == "map_grid" for note in item.warnings)
            if named is None or told or item in new or item.id in self.placed_alone():
                continue
            if (other := self._other_grid(item, named, new)) is not None:
                found.append((item, named, other))
        return found

    def _place(self, new: Iterable[Series], placed: list[Series]) -> None:
        waiting = list(new)

        def place(related: Relation) -> bool:
            found = [item for item in waiting if self._place_like(item, placed, related)]
            for item in found:
                waiting.remove(item)
            return bool(found)

        # One leads to the next: a scan by its frame, and the file it came with by its grid. What is certain
        # goes first, because it can show that a grid does not tell two examinations apart
        examinations = _Examinations(self, waiting)
        while place(examinations.certain) or place(examinations.likely):
            examinations = _Examinations(self, waiting)

    def _place_like(self, series: Series, placed: list[Series], related: Relation) -> bool:
        other = self._relative(series, placed, related)
        if other is not None:
            series.to_world = other.to_world
            placed.append(series)
        return other is not None

    def _move(self, moving: Series, to_world: list[list[float]], followers: Iterable[str]) -> None:
        change = matrix(to_world) @ np.linalg.inv(matrix(moving.to_world))
        for series_id in followers:
            follower = self.series[series_id]
            follower.to_world = rows(change @ matrix(follower.to_world))
        moving.to_world = to_world
        self._part_worlds([moving, *(self.series[series_id] for series_id in followers)])

    def _part_worlds(self, moved: Iterable[Series]) -> None:
        """Positions from when one of these was the reference series do not hold under the present one any
        more, and neither do those from before it that held under it."""
        if self.reference is None or _SAME_WORLD not in self.reference.details:
            return
        gone = {key for item in moved for key in (item.id, *item.details.get(_SAME_WORLD, ()))}
        self._note_world(self.reference, set(self.reference.details[_SAME_WORLD]) - gone)

    def accept(self, registration: Registration) -> None:
        if registration.quality == "failed":
            raise conflict(
                "registration_failed",
                "The automatic checks found that this registration failed, so it cannot be accepted. "
                "Try another mode, or another series as the fixed image.",
            )
        moving = self.series[registration.moving_series_id]
        fixed = self.series[registration.fixed_series_id]
        self.require_reviewed(moving, fixed)
        if registration.mode == "deformable":
            # The moving series stays where it is; the resampled copy already lies on the fixed grid
            registration.status = "accepted"
            return
        if moving.id == self._case.reference_series_id:
            raise conflict(
                "reference_series",
                "The reference series defines the coordinate system of the case and cannot be moved. "
                "Register the other series to it instead, or choose another reference series first.",
            )
        followers = self._followers(moving, fixed)
        if fixed.id in followers:
            raise conflict(
                "registration_cycle",
                "The fixed series was itself placed relative to this one. Register the series to the "
                "reference series instead.",
            )
        # At most one registration places a series
        for other in list(self._accepted):
            if other.moving_series_id == moving.id and other.mode != "deformable":
                other.status = "unreviewed"
                self._accepted.remove(other)
        self._move(moving, rows(matrix(fixed.to_world) @ matrix(registration.matrix)), followers)
        moving.registration_id = registration.id
        registration.status = "accepted"
        self._accepted.append(registration)

    def withdraw(self, registration: Registration) -> None:
        """Takes back what accepting a rigid or affine registration did."""
        moving = self.series[registration.moving_series_id]
        if moving.registration_id != registration.id:
            return
        followers = self._followers(moving, self.series[registration.fixed_series_id])
        # A deformed copy goes back onto the series that it was fitted to. Any other series does to its
        # examination, if there is something of it that does not depend on this registration
        copy_of = self._copies.get(moving.id)
        if copy_of is not None:
            home: Series | None = self.series[copy_of.fixed_series_id]
        else:
            others = [item for key, item in self.series.items() if key not in followers | {moving.id}]
            home = self._relative(moving, others, _Examinations(self).certain)
        self._move(moving, home.to_world if home else IDENTITY, followers)
        moving.registration_id = copy_of.id if copy_of else None
        self._accepted = [item for item in self._accepted if item.id != registration.id]

    def set_reference(self, series: Series) -> None:
        """Makes another series the origin of the case world."""
        if series.id == self._case.reference_series_id:
            return
        self.require_reviewed(series)
        # The world stays as it is only under a series that lies exactly where the reference does. One
        # whose place is not known has not been moved either, but nothing says where it lies
        former, moved = self.reference, not same_matrix(series.to_world, IDENTITY)
        stays = not moved and series.id in self.aligned()
        if not stays and self._has_geometry():
            advice = "Duplicate the case without plans, or delete them first."
            if self._has_geometry(with_plans=False):  # which a copy of the case has as well
                advice = "Delete them first, or duplicate the case and delete them in the copy."
            raise conflict(
                "reference_in_use",
                "Models, tracts or plans of this case are positioned relative to the current reference "
                f"series. Another reference series would displace them. {advice}",
            )
        if moved:
            self._take_world_of(series)
        self._turn_around(series)
        self._case.reference_series_id = series.id
        if former is not None and stays:
            self._keep_world(series, former)
        else:
            self._note_world(series)

    def _take_world_of(self, series: Series) -> None:
        """Moves all series together, so that the case world is that of this one."""
        change = np.linalg.inv(matrix(series.to_world))
        for item in self.series.values():
            item.to_world = rows(change @ matrix(item.to_world))
        series.to_world = IDENTITY

    def _keep_world(self, reference: Series, former: Series) -> None:
        """What is known of the case world under the former reference series holds under the new one."""
        self._note_world(reference, {former.id, *former.details.get(_SAME_WORLD, ())} - {reference.id})

    def _note_world(self, reference: Series, same: Iterable[str] = ()) -> None:
        """In place of what it has kept if it was the reference before: the world can have moved since."""
        kept = {key: value for key, value in reference.details.items() if key != _SAME_WORLD}
        reference.details = kept | ({_SAME_WORLD: sorted(same)} if same else {})

    def begin(self, reference: Series) -> None:
        """New images define the case world of a case without any. Maps alone do so only if something was
        positioned by them, which would be displaced otherwise."""
        map_ = self.origin if self._has_geometry() else None
        self._case.reference_series_id = (map_ or reference).id

    def has_world_of(self, series_id: str) -> bool:
        """Whether positions that somebody found while this was the reference series are still right."""
        reference, series = self.reference, self.series.get(series_id)
        noted = reference is not None and series_id in reference.details.get(_SAME_WORLD, ())
        if series is None:  # deleted, and others with it that were in its place
            return noted
        # The reference can have changed before that was noted
        return same_matrix(series.to_world, IDENTITY) and (noted or series.id in self.aligned())

    def _turn_around(self, reference: Series) -> None:
        """Registrations that placed the new reference now place the series it was fitted to."""
        chain, node = [], reference
        while node.registration_id is not None:
            step = next((item for item in self._accepted if item.id == node.registration_id), None)
            if step is None or step.mode == "deformable" or step in chain:
                break
            chain.append(step)
            node = self.series[step.fixed_series_id]
        for step in chain:
            step.moving_series_id, step.fixed_series_id = step.fixed_series_id, step.moving_series_id
            step.matrix = rows(np.linalg.inv(matrix(step.matrix)))
            self.series[step.moving_series_id].registration_id = step.id
        if chain:
            reference.registration_id = None

    def _has_geometry(self, *, with_plans: bool = True) -> bool:
        """Whether something in the case has a position, which would be wrong in the world of other images."""
        case_id = self._case.id
        queries = (
            select(Mesh.id).where(Mesh.case_id == case_id, Mesh.deleted_at.is_(None)),
            select(Tractogram.id).where(Tractogram.case_id == case_id),
        )
        made = any(self._db.scalars(query.limit(1)).first() is not None for query in queries)
        return made or (with_plans and plans.hold_positions(self._db, case_id))

    # ------------------------------------------------------------------------- deletion

    def _hand_over(self, series: Series, near: Container[str]) -> None:
        """What was made in the space of a series that is deleted was made in that of its examination, too.

        So another series of it in the same place keeps the notes, and what was brought in for the one that is
        gone goes by the place of that from now on. Without such a series the records themselves tell where it
        lay last, see remember_place(). A map can also stay with images in its place that have its voxels.
        ``near`` are the series whose place relative to the deleted one is known.
        """
        certain = _Examinations(self).certain
        others = [
            item
            for item in self.series.values()
            if item is not series and _same_place(series, item) and not (is_map(item) or self.is_copy(item))
        ]
        heir = next((item for item in others if certain(series, item)), None)
        for item in self.series.values():
            if item.details.get(_SPACE) != series.id:
                continue
            like = (
                other
                for other in others
                if other.id in near and (_same_frame(other, series) or _same_grid(other, item))
            )
            if _same_place(item, series) and (other := heir or next(like, None)) is not None:
                item.details = {**item.details, _SPACE: other.id}
            else:
                item.details = {**item.details, _FORMER: _examination(series)}
        if heir is None:
            return
        if lay := series.details.get(tracts.PLACED):
            heir.details = {**heir.details, tracts.PLACED: [*heir.details.get(tracts.PLACED, ()), *lay]}
        first = select(MeshVersion).join(Mesh, Mesh.original_version_id == MeshVersion.id)
        for version in self._db.scalars(first.where(Mesh.case_id == self._case.id)):
            for key in (builds.PLACED_WITH, builds.CUT_FROM):
                named = version.quality.get(key, {})
                brought = key == builds.PLACED_WITH or "imported" in named  # not a piece of what was built
                if brought and named.get("series_id") == series.id:
                    version.quality = {**version.quality, key: {**named, "series_id": heir.id}}

    def in_one_place(self) -> bool:
        """Whether all series of the case lie where the reference series does."""
        known = self.aligned()
        return all(
            item.id in known and same_matrix(item.to_world, IDENTITY)
            for item in self.series.values()
            if not self.is_unreviewed_copy(item)
        )

    def remove(self, series: Series) -> None:
        """Takes a series out before it is deleted. All others stay where they are."""
        # Before it and its registrations are gone
        known, near, origin = self.aligned(), self.known_from(series), self.origin
        builds.remember_place(self._db, series, series.id in known)
        tracts.remember_place(self._db, series, series.id in known)
        self._hand_over(series, near)
        self.series.pop(series.id, None)
        involved = {
            item.id for item in self._accepted if series.id in (item.moving_series_id, item.fixed_series_id)
        }
        for item in self.series.values():
            if item.registration_id in involved:  # goes with the series; nothing vouches for the place now
                item.registration_id = None
        self._accepted = [item for item in self._accepted if item.id not in involved]
        if series is origin:
            self._succeed(series, known)
        if self.in_one_place():
            builds.unname(self._db, self._case.id, unclear=False)
            tracts.unname(self._db, self._case.id, unclear=False)

    def _succeed(self, series: Series, known: Container[str]) -> None:
        """Another series takes over from that which defined the world. ``known`` were aligned with it."""
        self._case.reference_series_id = None
        # The statistics of a functional study are no images that anything else could be placed by
        others = [
            item for item in self.series.values() if not (is_map(item) or self.is_unreviewed_copy(item))
        ]
        # Where there were only maps, another one can take over what was positioned by this one
        maps = [item for item in self.series.values() if is_map(series) and is_map(item)]
        alike = others or (maps if self._has_geometry() else [])
        unmoved = [item for item in alike if item.id in known and same_matrix(item.to_world, IDENTITY)]
        if unmoved:  # lies exactly where the old one was, so nothing has to move
            successor = images.choose_reference(unmoved)
            self._case.reference_series_id = successor.id
            self._keep_world(successor, series)
        elif self._has_geometry():
            raise conflict("reference_in_use", _NO_OTHER if others or is_map(series) else _LAST)
        elif others:
            self.set_reference(images.choose_reference(others))
        elif self.origin is not None:
            self._take_world_of(self.origin)
