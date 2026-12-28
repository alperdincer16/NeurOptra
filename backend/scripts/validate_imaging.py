"""Measures ingest, registration and mesh building on real public scans.

Prints the tables of docs/validation/imaging.md. Load the studies first:

    python scripts/fetch_public_data.py STUDY --out DIR     for every study it lists
    python scripts/validate_imaging.py DIR                  everything but the pairs, a quarter of an hour
    python scripts/validate_imaging.py DIR --only meshes
    python scripts/validate_imaging.py DIR --only pairs --studies ct-and-head-mr
                                                            every series of a person with every other one
    python scripts/validate_imaging.py DIR --only strangers --most 50
                                                            series of different persons, 50 random pairs

A registration takes about 20 seconds.
"""

from __future__ import annotations

import argparse
import re
import sys
import tempfile
import time
from collections.abc import Callable, Iterable, Sequence
from dataclasses import replace
from pathlib import Path

import numpy as np
import pydicom
import SimpleITK as sitk
from scipy.spatial.transform import Rotation

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from neuroptra.imaging.geometry import apply_affine
from neuroptra.imaging.ingest import ingest_files
from neuroptra.imaging.registration import register
from neuroptra.imaging.types import (
    IngestOptions,
    IngestResult,
    NullProgress,
    RegistrationResult,
    Volume,
)
from neuroptra.meshing.build import mask_from_mesh, mesh_from_mask
from neuroptra.meshing.topology import to_manifold

WITH_CT_AND_MR = ("ct-and-head-mr", "ct-and-head-mr-2", "ct-and-head-mr-3", "spine-ct-and-mr")
STUDIES = ("head-ct", "glioblastoma-mr", "brain-mr-segmented", "spine-ct", *WITH_CT_AND_MR)
WITHOUT_BRAIN = ("body-ct-and-head-mr", "body-ct-and-head-mr-2")  # the CT ends at the jaw; on request
FLIP = np.array([-1.0, -1.0, 1.0])  # between DICOM (LPS) and RAS

# Study and sequence of the two series, moving first
SAME_PERSON = (
    ("glioblastoma-mr", "T1C", "glioblastoma-mr", "T1"),
    ("glioblastoma-mr", "T2", "glioblastoma-mr", "T1C"),
    ("glioblastoma-mr", "FLAIR", "glioblastoma-mr", "T1C"),
    ("brain-mr-segmented", "T2", "brain-mr-segmented", "T1C"),
    ("brain-mr-segmented", "FLAIR", "brain-mr-segmented", "T1C"),
    *((study, moving, study, "T1") for study in WITH_CT_AND_MR for moving in ("T2", "T1C")),
    *((study, moving, study, "CT") for study in WITH_CT_AND_MR for moving in ("T1", "T2", "T1C")),
)
UNRELATED = (
    ("glioblastoma-mr", "T1C", "head-ct", "CT"),
    ("glioblastoma-mr", "T1C", "brain-mr-segmented", "T1C"),
    ("brain-mr-segmented", "T1C", "spine-ct", "CT"),
    ("head-ct", "CT", "spine-ct", "CT"),
    *((study, "T1", study, "CT") for study in WITHOUT_BRAIN),
)
# Three series A, B, C: B to A after C to B must do the same as C to A
LOOPS = (
    ("glioblastoma-mr", "T1", "T1C", "T2"),
    ("glioblastoma-mr", "T1", "T1C", "FLAIR"),
    ("brain-mr-segmented", "T1C", "T2", "FLAIR"),
    *((study, "CT", "T1", "T2") for study in WITH_CT_AND_MR),
)
# Pairs whose moving scan is displaced on purpose, to see whether the registration finds back
DISPLACED = (
    ("glioblastoma-mr", "T2", "glioblastoma-mr", "T1C"),
    ("brain-mr-segmented", "FLAIR", "brain-mr-segmented", "T1C"),
    ("ct-and-head-mr", "T1", "ct-and-head-mr", "CT"),
)
DISPLACEMENTS = 5  # per pair: up to 25 degrees about any axis and 40 mm in any direction
# With scaling and shearing, and with a local deformation on top
OTHER_MODES = (
    ("affine", "glioblastoma-mr", "T1C", "glioblastoma-mr", "T1"),
    ("affine", "brain-mr-segmented", "T2", "brain-mr-segmented", "T1C"),
    ("affine", "ct-and-head-mr", "T1", "ct-and-head-mr", "CT"),
    ("deformable", "glioblastoma-mr", "T1C", "glioblastoma-mr", "T1"),
    ("deformable", "brain-mr-segmented", "T2", "brain-mr-segmented", "T1C"),
    ("deformable", "ct-and-head-mr", "T1", "ct-and-head-mr", "CT"),
)


def table(head: Iterable[str], rows: Iterable[Iterable[object]]) -> None:
    head = list(head)
    print("| " + " | ".join(head) + " |\n|" + "---|" * len(head))
    for row in rows:
        print("| " + " | ".join(str(value) for value in row) + " |", flush=True)
    print()


class Data:
    """Imports each study once."""

    def __init__(self, folder: Path, work: Path, names: Sequence[str], most: int | None) -> None:
        self.folder, self.work, self.names, self.most = folder, work, names, most
        self.results: dict[str, tuple[IngestResult, list[Path], float]] = {}

    def study(self, name: str) -> tuple[IngestResult, list[Path], float]:
        if name not in self.results:
            files = sorted((self.folder / name).rglob("*.dcm"))
            if not files:
                sys.exit(f"The study {name} is missing in {self.folder}. See fetch_public_data.py.")
            start = time.perf_counter()
            result = ingest_files(
                files, IngestOptions(uid_salt=b"validation"), [], self.work / name, NullProgress()
            )
            self.results[name] = (result, files, time.perf_counter() - start)
        return self.results[name]

    def series(self, study: str, sequence: str) -> Volume:
        """The largest series of this sequence."""
        found = [volume for volume in self.study(study)[0].volumes if volume.sequence == sequence]
        return max(found, key=lambda volume: volume.data.size)


def against_itk(result: IngestResult, files: list[Path]) -> tuple[int, float, float]:
    """Reads every slice with SimpleITK and looks up its voxels in the imported series.

    Returns the slices found again, and the largest differences in position (mm) and value.
    """
    rng = np.random.default_rng(1)
    found, offset, difference = 0, 0.0, 0.0
    for path in files:
        header = pydicom.dcmread(path, stop_before_pixels=True)
        if header.Modality not in {"CT", "MR"}:
            continue
        image = sitk.ReadImage(str(path))
        columns, rows = image.GetSize()[:2]
        values = sitk.GetArrayFromImage(image)[0]
        picked = np.stack([rng.integers(0, columns, 400), rng.integers(0, rows, 400)], axis=1)
        points = (
            np.array([image.TransformIndexToPhysicalPoint((int(c), int(r), 0)) for c, r in picked]) * FLIP
        )
        best: tuple[float, float] | None = None
        for volume in result.volumes:
            index = apply_affine(np.linalg.inv(volume.affine), points)
            near = np.rint(index).astype(int)
            if (near < 0).any() or (near >= volume.dims).any() or volume.data.ndim != 3:
                continue
            away = float(np.abs((index - near) * volume.spacing).max())
            wrong = float(np.abs(volume.data[tuple(near.T)] - values[picked[:, 1], picked[:, 0]]).max())
            if best is None or (wrong, away) < best:
                best = (wrong, away)
        if best is not None:
            found, difference, offset = found + 1, max(difference, best[0]), max(offset, best[1])
    return found, offset, difference


def frames_of(path: Path) -> list[tuple[float, np.ndarray]]:
    """Volume (mm³) and center of mass (RAS) of every segment, straight from the frames of a DICOM SEG."""
    data = pydicom.dcmread(path)
    shared = data.SharedFunctionalGroupsSequence[0]
    row, column = shared.PixelMeasuresSequence[0].PixelSpacing
    axes = np.array(shared.PlaneOrientationSequence[0].ImageOrientationPatient, dtype=float).reshape(2, 3)
    sums: dict[int, tuple[int, np.ndarray]] = {}
    heights = set()
    for frame, groups in zip(data.pixel_array, data.PerFrameFunctionalGroupsSequence, strict=True):
        number = int(groups.SegmentIdentificationSequence[0].ReferencedSegmentNumber)
        corner = np.array(groups.PlanePositionSequence[0].ImagePositionPatient, dtype=float)
        heights.add(round(float(np.cross(*axes) @ corner), 3))
        r, c = np.nonzero(frame)
        total = corner * len(r) + axes[0] * column * c.sum() + axes[1] * row * r.sum()
        count, before = sums.get(number, (0, np.zeros(3)))
        sums[number] = (count + len(r), before + total)
    thickness = float(np.median(np.diff(sorted(heights))))
    return [(n * row * column * thickness, total / n * FLIP) for n, total in sums.values() if n]


def check_ingest(data: Data) -> None:
    print("### Import\n")
    rows, series, masks = [], [], []
    for name in data.names:
        result, files, seconds = data.study(name)
        slices, offset, difference = against_itk(result, files)
        used = {path for volume in result.volumes for path in volume.source_files}
        rows.append(
            (
                name,
                len(files),
                f"{seconds:.1f} s",
                len(result.volumes),
                len(result.masks),
                len(result.rejected),
                f"{slices} of {sum(1 for path in used)}",
                f"{offset:.4f} mm",
                f"{difference:g}",
            )
        )
        for volume in result.volumes:
            size = " x ".join(map(str, volume.dims))
            spacing = " x ".join(f"{value:.2f}" for value in volume.spacing)
            notes = ", ".join(warning.code for warning in volume.warnings) or "none"
            series.append((name, volume.description, volume.sequence, size, spacing, notes))
        raw = [path for path in files if pydicom.dcmread(path, specific_tags=["Modality"]).Modality == "SEG"]
        expected = [entry for path in raw for entry in frames_of(path)]
        for item in result.masks:
            index = item.upload_volume_index
            grid = result.volumes[index] if index is not None else item.volume
            center = apply_affine(grid.affine, np.argwhere(item.mask.data)).mean(axis=0)
            size = float(item.mask.data.sum()) * grid.voxel_volume_mm3
            before, middle = min(expected, key=lambda entry: abs(entry[0] - size))
            masks.append(
                (
                    name,
                    item.mask.name,
                    f"{size / 1000:.3f} ml",
                    f"{100 * (size / before - 1):+.3f} %",
                    f"{np.linalg.norm(center - middle):.4f} mm",
                    "yes" if item.mask.limitations else "no",
                )
            )
    head = "Study|Files|Time|Series|Masks|Rejected|Slices compared|Largest offset|Largest difference"
    table(head.split("|"), rows)
    table(("Study", "Description", "Sequence", "Size", "Spacing (mm)", "Warnings"), series)
    print("Masks compared with the raw frames of the DICOM segmentations:\n")
    head = "Study|Name|Volume|Difference in volume|Shift of the center|Put onto the grid of the image"
    table(head.split("|"), masks)


def tissue(volume: Volume) -> np.ndarray:
    """Positions of some thousand voxels that are not air."""
    values = volume.data.astype(np.float32)
    limit = values.min() + 0.15 * (np.percentile(values, 99) - values.min())
    return apply_affine(volume.affine, np.argwhere(values > limit)[::997])


def check_registration(data: Data) -> None:
    print("### Rigid registration\n")
    results: dict[tuple[str, str, str, str], tuple[RegistrationResult, float]] = {}

    def run(*pair: str) -> tuple[RegistrationResult, float]:
        moving_study, moving_name, fixed_study, fixed_name = pair
        key = (moving_study, moving_name, fixed_study, fixed_name)
        if key not in results:
            moving, fixed = data.series(moving_study, moving_name), data.series(fixed_study, fixed_name)
            start = time.perf_counter()
            results[key] = register(fixed, moving, "rigid", NullProgress()), time.perf_counter() - start
        return results[key]

    def wanted(pairs: Iterable[tuple[str, ...]], *places: int) -> list[tuple[str, ...]]:
        """Those whose studies were asked for."""
        return [pair for pair in pairs if all(pair[place] in data.names for place in places)]

    for title, pairs in (("Same person", SAME_PERSON), ("Little or nothing in common", UNRELATED)):
        rows = []
        for pair in wanted(pairs, 0, 2):
            found, seconds = run(*pair)
            moving, fixed = data.series(*pair[:2]), data.series(*pair[2:])
            shift = "separate coordinate systems"
            if fixed.frame_of_reference_uid == moving.frame_of_reference_uid:
                points = tissue(moving)
                away = np.linalg.norm(apply_affine(found.matrix, points) - points, axis=1)
                shift = f"{away.mean():.2f} mm"
            consistency = found.inverse_consistency_mm
            rows.append(
                (
                    " ".join(pair[:2]),
                    " ".join(pair[2:]),
                    f"{seconds:.1f} s",
                    found.quality,
                    "none" if consistency is None else f"{consistency:.2f} mm",
                    f"{100 * found.overlap_fraction:.0f} %",
                    shift,
                )
            )
        print(f"{title}:\n")
        head = "Moving|Fixed|Time|Verdict|Inverse consistency|Overlap|Shift against the scanner"
        table(head.split("|"), rows)

    rows = []
    for study, a, b, c in wanted(LOOPS, 0):
        points = tissue(data.series(study, c))
        direct = apply_affine(run(study, c, study, a)[0].matrix, points)
        around = run(study, b, study, a)[0].matrix @ run(study, c, study, b)[0].matrix
        error = np.linalg.norm(apply_affine(around, points) - direct, axis=1)
        rows.append((study, f"{c} to {b} to {a}", f"{error.mean():.2f} mm", f"{error.max():.2f} mm"))
    print("Closed loops of three separate registrations:\n")
    table(("Study", "Way around", "Mean error", "Largest error"), rows)

    rows, rng = [], np.random.default_rng(7)
    for pair in wanted(DISPLACED, 0, 2):
        moving, fixed = data.series(*pair[:2]), data.series(*pair[2:])
        points = tissue(moving)
        expected = apply_affine(run(*pair)[0].matrix, points)
        errors, verdicts = [], []
        for _ in range(DISPLACEMENTS):
            axis, way = rng.normal(size=3), rng.normal(size=3)
            turn = np.radians(rng.uniform(5, 25)) * axis / np.linalg.norm(axis)
            step = np.eye(4)
            step[:3, :3] = Rotation.from_rotvec(turn).as_matrix()
            middle = points.mean(axis=0)
            step[:3, 3] = middle - step[:3, :3] @ middle + rng.uniform(5, 40) * way / np.linalg.norm(way)
            displaced = replace(moving, affine=step @ moving.affine, frame_of_reference_uid=None)
            found = register(fixed, displaced, "rigid", NullProgress())
            back = apply_affine(found.matrix, apply_affine(step, points))
            errors.append(float(np.linalg.norm(back - expected, axis=1).mean()))
            verdicts.append(found.quality)
        rows.append(
            (
                " ".join(pair[:2]),
                " ".join(pair[2:]),
                f"{np.median(errors):.2f} mm",
                f"{max(errors):.2f} mm",
                ", ".join(f"{verdicts.count(name)} {name}" for name in sorted(set(verdicts))),
            )
        )
    print(f"The moving scan displaced {DISPLACEMENTS} times by up to 25 degrees and 40 mm:\n")
    head = "Moving|Fixed|Median difference to the undisturbed result|Largest|Verdicts"
    table(head.split("|"), rows)

    rows = []
    for mode, *pair in wanted(OTHER_MODES, 1, 3):
        start = time.perf_counter()
        found = register(data.series(*pair[2:]), data.series(*pair[:2]), mode, NullProgress())
        consistency = found.inverse_consistency_mm
        rows.append(
            (
                mode,
                " ".join(pair[:2]),
                " ".join(pair[2:]),
                f"{time.perf_counter() - start:.1f} s",
                found.quality,
                "none" if consistency is None else f"{consistency:.2f} mm",
                f"{found.metric_before:.3f} to {found.metric_after:.3f}",
                " ".join(text for name, passed, text in found.checks if not passed or name == "No folding"),
            )
        )
    print("Affine and deformable registration:\n")
    head = "Mode|Moving|Fixed|Time|Verdict|Inverse consistency|Mutual information|Remarks"
    table(head.split("|"), rows)


def percent(result: RegistrationResult, check: str) -> int | None:
    """The number that a check of the registration reports."""
    for name, _, detail in result.checks:
        if name == check and (match := re.search(r"(\d+)% (worse|better)|by (-?\d+)%", detail)):
            return int(match[3]) if match[3] else int(match[1]) * (1 if match[2] == "worse" else -1)
        if name == check and "just as well" in detail:
            return 0
    return None


def spread(values: Iterable[float | int | None], unit: str, digits: int = 0) -> str:
    known = [value for value in values if value is not None]
    return f"{min(known):.{digits}f} to {max(known):.{digits}f} {unit}" if known else "none"


class Pairs:
    """Registers pairs of series and sums up the verdicts by the kind of pair."""

    FACTS = (
        *("Moving", "Fixed", "Verdict", "Inverse consistency", "Overlap", "Loss when displaced"),
        *("Mirror image worse by", "Doubts"),
    )

    def __init__(self, data: Data) -> None:
        self.series = [
            (study, f"{study} {volume.description or volume.sequence}", volume)
            for study in data.names
            for volume in sorted(data.study(study)[0].volumes, key=lambda volume: volume.modality != "CT")
        ]
        self.found: dict[str, list[tuple[str, str, RegistrationResult]]] = {}

    def run(self, kind: str, moving: int, fixed: int, swap: bool = False) -> RegistrationResult:
        """With ``swap``, the voxels of the moving scan run the other way on the same grid, as in a
        file whose header names the wrong side."""
        volume = self.series[moving][2]
        if swap:
            volume = replace(volume, data=volume.data[::-1].copy(), frame_of_reference_uid=None)
        result = register(self.series[fixed][2], volume, "rigid", NullProgress())
        pair = (self.series[moving][1], self.series[fixed][1], result)
        self.found.setdefault(kind, []).append(pair)
        print(" | ".join((kind, *self.facts(*pair))), file=sys.stderr, flush=True)
        return result

    @staticmethod
    def facts(moving: str, fixed: str, result: RegistrationResult) -> tuple[str, ...]:
        away, doubts = (
            result.inverse_consistency_mm,
            [name for name, passed, _ in result.checks if not passed],
        )
        return (
            moving,
            fixed,
            result.quality,
            "none" if away is None else f"{away:.2f} mm",
            f"{100 * result.overlap_fraction:.0f} %",
            f"{percent(result, 'Distinct optimum')} %",
            f"{percent(result, 'Left and right')} %",
            ", ".join(doubts) or "none",
        )

    def show(self) -> None:
        rows = []
        for kind, results in sorted(self.found.items()):
            verdicts = [result.quality for *_, result in results]
            rows.append(
                (
                    kind,
                    len(results),
                    *(verdicts.count(verdict) for verdict in ("good", "review", "failed")),
                    spread((r.inverse_consistency_mm for *_, r in results), "mm", 1),
                    spread((percent(r, "Distinct optimum") for *_, r in results), "%"),
                    spread((percent(r, "Left and right") for *_, r in results), "%"),
                )
            )
        head = "Pairs|Number|Good|Review|Failed|Inverse consistency|Loss when displaced|Mirror image worse by"
        table(head.split("|"), rows)
        print("Pairs that did not get the verdict they deserve:\n")
        odd = [
            (kind, *self.facts(*pair))
            for kind, results in sorted(self.found.items())
            for pair in results
            if pair[2].quality != ("good" if " to " in kind else "failed")
        ]
        table(("Pair", *self.FACTS), odd)


def check_pairs(data: Data) -> None:
    """Every series of a person with every other one, also with the sides of one of them swapped.

    Three series make a closed loop of independent registrations.
    """
    print("### Every series of a person with every other one\n")
    pairs = Pairs(data)
    known: dict[tuple[int, int], RegistrationResult] = {}
    for last, (study, _, moving) in enumerate(pairs.series):
        for first, (other, _, fixed) in enumerate(pairs.series[:last]):
            if study == other and study in WITHOUT_BRAIN and fixed.modality == "CT":
                pairs.run("CT without the brain", last, first)
            elif study == other:
                known[last, first] = pairs.run(f"{moving.modality} to {fixed.modality}", last, first)
                pairs.run("Sides swapped", last, first, swap=True)
    pairs.show()

    loops: dict[tuple[str, str, str], list[tuple[float, float]]] = {}
    for (last, first), direct in known.items():
        points = tissue(pairs.series[last][2])
        for between in range(first + 1, last):
            there, back = known[last, between], known[between, first]
            verdicts = {direct.quality, there.quality, back.quality}
            if "failed" in verdicts:
                continue
            around = apply_affine(back.matrix @ there.matrix, points)
            error = np.linalg.norm(around - apply_affine(direct.matrix, points), axis=1)
            scans = " and ".join(sorted({pairs.series[n][2].modality for n in (last, between, first)}))
            key = (pairs.series[last][0], scans, "all good" if verdicts == {"good"} else "review among them")
            loops.setdefault(key, []).append((error.mean(), error.max()))
    print("Closed loops of three separate registrations that did not fail:\n")
    rows = [
        (
            *key,
            len(errors),
            f"{np.median([mean for mean, _ in errors]):.2f} mm",
            f"{max(mean for mean, _ in errors):.2f} mm",
            f"{max(largest for _, largest in errors):.2f} mm",
        )
        for key, errors in sorted(loops.items())
    ]
    head = "Study|Scans|Verdicts|Loops|Median of the mean errors|Largest mean error|Largest error anywhere"
    table(head.split("|"), rows)


def check_strangers(data: Data) -> None:
    """Series of different persons, which the verdict has to reject."""
    print("### Series of different persons\n")
    pairs = Pairs(data)
    strangers = [
        (last, first)
        for last, (study, *_) in enumerate(pairs.series)
        for first, (other, *_) in enumerate(pairs.series[:last])
        if study != other
    ]
    chosen = np.random.default_rng(3).permutation(len(strangers))[: data.most]
    for number in sorted(chosen):
        pairs.run("Different persons", *strangers[number])
    pairs.show()


def check_meshes(data: Data) -> None:
    print("### Surfaces from the segmentations of the collections\n")
    rows = []
    for name in ("brain-mr-segmented", "spine-ct"):
        result, _, _ = data.study(name)
        for item in result.masks:
            index = item.upload_volume_index
            grid = result.volumes[index] if index is not None else item.volume
            start = time.perf_counter()
            build = mesh_from_mask(item.mask.data, grid.affine, progress=NullProgress())
            seconds = time.perf_counter() - start
            solid = to_manifold(build.geometry.vertices, build.geometry.faces)
            voxels = float(item.mask.data.sum()) * grid.voxel_volume_mm3
            again = mask_from_mesh(build.geometry, grid.dims, grid.affine)
            overlap = 2 * float((again & item.mask.data).sum()) / float(again.sum() + item.mask.data.sum())
            rows.append(
                (
                    item.mask.name,
                    " x ".join(f"{value:.2f}" for value in grid.spacing),
                    f"{voxels / 1000:.1f} ml",
                    "failed" if solid is None else f"{100 * (solid.volume() / voxels - 1):+.3f} %",
                    f"{build.deviation.mean_mm:.2f} / {build.deviation.max_mm:.2f} mm",
                    f"{overlap:.4f}",
                    len(build.geometry.faces),
                    f"{seconds:.1f} s",
                )
            )
    head = "Mask|Voxel size (mm)|Volume|Volume error|Deviation mean / largest|Dice again|Triangles|Time"
    table(head.split("|"), rows)


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    checks: dict[str, Callable[[Data], None]] = {
        "ingest": check_ingest,
        "registration": check_registration,
        "meshes": check_meshes,
        "pairs": check_pairs,
        "strangers": check_strangers,
    }
    parser.add_argument("data", type=Path, help="folder with the downloaded studies")
    parser.add_argument("--only", nargs="+", choices=list(checks), default=list(checks)[:3])
    parser.add_argument(
        "--studies", nargs="+", choices=STUDIES + WITHOUT_BRAIN, default=STUDIES, help="not for the meshes"
    )
    parser.add_argument("--most", type=int, metavar="N", help="of different persons, only N random pairs")
    options = parser.parse_args()
    with tempfile.TemporaryDirectory() as work:
        data = Data(options.data, Path(work), options.studies, options.most)
        for name in options.only:
            checks[name](data)


if __name__ == "__main__":
    main()
