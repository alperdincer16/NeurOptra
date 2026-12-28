"""Where the series of a case lie relative to each other (docs/API.md section 1).

The reference series defines the case world. Another series has a known place when it shares
the scanner's frame of reference or the voxel grid with one whose place is known, or when a
registration to such a series was accepted. ``Series.to_world`` holds the result. A voxel grid
that scans of different frames of reference have tells nothing.

When a series moves, everything whose place was derived from it moves along.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable

import numpy as np
from sqlalchemy import select

from neuroptra.db import Session
from neuroptra.errors import conflict
from neuroptra.imaging.types import Affine
from neuroptra.models import Case, Mesh, Plan, Registration, Series, Tractogram
from neuroptra.schemas.imaging import SeriesOut
from neuroptra.services import images
from neuroptra.services.values import IDENTITY, matrix, rows, same_matrix


def _same_frame(a: Series, b: Series) -> bool:
    return a.frame_of_reference_uid is not None and a.frame_of_reference_uid == b.frame_of_reference_uid


def _same_grid(a: Series, b: Series) -> bool:
    return a.dims == b.dims and bool(np.allclose(matrix(a.affine), matrix(b.affine), rtol=0, atol=1e-3))


class Placement:
    def __init__(self, db: Session, case: Case) -> None:
        self._db = db
        self._case = case
        query = select(Series).where(Series.case_id == case.id).order_by(Series.created_at, Series.id)
        self.series = {item.id: item for item in db.scalars(query)}
        accepted = select(Registration).where(
            Registration.case_id == case.id, Registration.status == "accepted"
        )
        self._accepted = list(db.scalars(accepted))

    @property
    def reference(self) -> Series | None:
        return self.series.get(self._case.reference_series_id or "")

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

    def places_others(self, series: Series) -> bool:
        """Whether accepted registrations place other series relative to this one."""
        return any(item.fixed_series_id == series.id for item in self._accepted)

    def _registered(self, a: Series, b: Series) -> bool:
        """Whether an accepted registration places ``b`` relative to ``a``."""
        return any(
            registration.fixed_series_id == a.id
            and b.id in (registration.moving_series_id, registration.resampled_series_id)
            and (registration.mode != "deformable" or b.id == registration.resampled_series_id)
            for registration in self._accepted
        )

    def _sharing(self) -> Callable[[Series, Series], bool]:
        """The test of whether two series share their voxels, as an image and what was made from it do.

        The same grid means the same position only as long as nothing contradicts it. Scans that name
        different frames of reference can have one grid, as a follow-up with the same protocol: the
        scanner says that the patient lay differently. Such a grid belongs to no single examination,
        so it does not place a file without a frame either, which may have been made from any of them.
        """
        by_matrix: dict[tuple[int, int, int], list[Series]] = {}
        for item in self.series.values():
            by_matrix.setdefault(item.dims, []).append(item)
        disputed: set[str] = set()
        for group in by_matrix.values():
            scans = [item for item in group if item.frame_of_reference_uid]
            if len({item.frame_of_reference_uid for item in scans}) > 1:
                for item in group:
                    frames = {scan.frame_of_reference_uid for scan in scans if _same_grid(item, scan)}
                    if len(frames) > 1:
                        disputed.add(item.id)
        return lambda a, b: a.id not in disputed and b.id not in disputed and _same_grid(a, b)

    def aligned(self) -> set[str]:
        """The series whose place in the case world is known."""
        if self.reference is None:
            return set(self.series)
        same_voxels = self._sharing()
        return self._reach(
            [self.reference],
            lambda a, b: (
                _same_frame(a, b) or same_voxels(a, b) or self._registered(a, b) or self._registered(b, a)
            ),
        )

    def companions(self, series: Series) -> list[tuple[Series, Affine]]:
        """The other series whose place relative to this one is known.

        Each comes with the affine that leads from its voxels to the coordinates of this one,
        so that an algorithm can compare them position by position.
        """
        known = self.aligned()
        if series.id not in known:  # images of one examination fit together, wherever they are
            same_voxels = self._sharing()
            known = self._reach([series], lambda a, b: _same_frame(a, b) or same_voxels(a, b))
        back = np.linalg.inv(matrix(series.to_world))
        return [
            (item, back @ matrix(item.to_world) @ matrix(item.affine))
            for item in self.series.values()
            if item.id in known and item.id != series.id
        ]

    def present(self, chosen: Iterable[Series] | None = None) -> list[SeriesOut]:
        known, reference = self.aligned(), self.reference
        result = []
        for item in images.in_order(self.series.values()) if chosen is None else chosen:
            contradicts = bool(reference and item.frame_of_reference_uid and reference.frame_of_reference_uid)
            result.append(images.present(item, aligned=item.id in known, contradicts=contradicts))
        return result

    def _followers(self, moving: Series, fixed: Series | None) -> set[str]:
        """What moves along with a series, without the series itself.

        Images of the same examination do, unless they contain the one it is registered to:
        then the patient moved between the images and only this one is corrected.
        """
        together = fixed is None or not _same_frame(moving, fixed)

        def follow(a: Series, b: Series) -> bool:
            if b.id == self._case.reference_series_id:
                return False
            if self._registered(a, b):
                return True
            reference = self.reference
            free = b.registration_id is None and not (reference and _same_frame(b, reference))
            return together and free and _same_frame(a, b)

        return self._reach([moving], follow) - {moving.id}

    # -------------------------------------------------------------------------- changes

    def place_new(self, new: Iterable[Series]) -> None:
        """Gives series that were just added the place of what they share a frame or grid with."""
        placed = [item for item in self.series.values() if not same_matrix(item.to_world, IDENTITY)]
        new = list(new)
        self.series.update({item.id: item for item in new})
        same_voxels, reference = self._sharing(), self.reference
        for item in new:
            if reference is None or _same_frame(item, reference):
                continue
            partners = (other for other in placed if _same_frame(item, other) or same_voxels(item, other))
            if not same_voxels(item, reference) and (partner := next(partners, None)) is not None:
                item.to_world = partner.to_world

    def _move(self, moving: Series, to_world: list[list[float]], fixed: Series | None) -> None:
        change = matrix(to_world) @ np.linalg.inv(matrix(moving.to_world))
        for series_id in self._followers(moving, fixed):
            follower = self.series[series_id]
            follower.to_world = rows(change @ matrix(follower.to_world))
        moving.to_world = to_world

    def accept(self, registration: Registration) -> None:
        if registration.quality == "failed":
            raise conflict(
                "registration_failed",
                "The automatic checks found that this registration failed, so it cannot be accepted. "
                "Try another mode, or another series as the fixed image.",
            )
        moving = self.series[registration.moving_series_id]
        fixed = self.series[registration.fixed_series_id]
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
        if fixed.id in self._followers(moving, fixed):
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
        self._move(moving, rows(matrix(fixed.to_world) @ matrix(registration.matrix)), fixed)
        moving.registration_id = registration.id
        registration.status = "accepted"
        self._accepted.append(registration)

    def withdraw(self, registration: Registration) -> None:
        """Takes back what accepting a rigid or affine registration did."""
        moving = self.series[registration.moving_series_id]
        if moving.registration_id != registration.id:
            return
        fixed = self.series[registration.fixed_series_id]
        partners = (item for item in self.series.values() if item is not moving and _same_frame(item, moving))
        partner = next((item for item in partners if item.registration_id is not None), None)
        self._move(moving, partner.to_world if partner else IDENTITY, fixed)
        moving.registration_id = None
        self._accepted = [item for item in self._accepted if item.id != registration.id]

    def set_reference(self, series: Series) -> None:
        """Makes another series the origin of the case world."""
        if series.id == self._case.reference_series_id:
            return
        # The world stays as it is only under a series that lies exactly where the reference does. One
        # whose place is not known has not been moved either, but nothing says where it lies
        moved = not same_matrix(series.to_world, IDENTITY)
        if (moved or series.id not in self.aligned()) and self._has_geometry():
            raise conflict(
                "reference_in_use",
                "Models, tracts or plans of this case are positioned relative to the current reference "
                "series. Another reference series would displace them. Duplicate the case without "
                "plans, or delete them first.",
            )
        if moved:
            change = np.linalg.inv(matrix(series.to_world))
            for item in self.series.values():
                item.to_world = rows(change @ matrix(item.to_world))
            series.to_world = IDENTITY
        self._turn_around(series)
        self._case.reference_series_id = series.id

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

    def _has_geometry(self) -> bool:
        case_id = self._case.id
        queries = (
            select(Mesh.id).where(Mesh.case_id == case_id, Mesh.deleted_at.is_(None)),
            select(Tractogram.id).where(Tractogram.case_id == case_id),
            select(Plan.id).where(Plan.case_id == case_id),
        )
        return any(self._db.scalars(query.limit(1)).first() is not None for query in queries)

    # ------------------------------------------------------------------------- deletion

    def remove(self, series: Series) -> None:
        """Takes a series out before it is deleted. All others stay where they are."""
        known = self.aligned()  # before the series and its registrations are gone
        self.series.pop(series.id, None)
        involved = {
            item.id for item in self._accepted if series.id in (item.moving_series_id, item.fixed_series_id)
        }
        for item in self.series.values():
            if item.registration_id in involved:  # goes with the series; nothing vouches for the place now
                item.registration_id = None
        self._accepted = [item for item in self._accepted if item.id not in involved]
        if self._case.reference_series_id != series.id:
            return
        self._case.reference_series_id = None
        unmoved = [
            item for item in self.series.values() if item.id in known and same_matrix(item.to_world, IDENTITY)
        ]
        if unmoved:  # lies exactly where the old one was, so nothing has to move
            self._case.reference_series_id = images.choose_reference(unmoved).id
        elif self.series and not self._has_geometry():
            self.set_reference(images.choose_reference(list(self.series.values())))
        elif self.series:
            raise conflict(
                "reference_in_use",
                "The models and plans of this case are positioned relative to this series, and no other "
                "series could take its place. Delete them first.",
            )
