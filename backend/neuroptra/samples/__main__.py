"""Writes the demonstration cases as files, to try the upload by hand.

python -m neuroptra.samples export --out DIR
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from neuroptra.imaging.types import NullProgress
from neuroptra.samples import SAMPLES, build_sample
from neuroptra.samples.export import file_name, write_dicom_zip, write_nifti_files


def main(arguments: list[str] | None = None) -> int:
    summary = "Writes the demonstration cases as files, to try the upload by hand."
    parser = argparse.ArgumentParser(prog="python -m neuroptra.samples", description=summary)
    commands = parser.add_subparsers(dest="command", required=True)
    export = commands.add_parser(
        "export", help="write the cases as NIfTI files and the CT as a DICOM archive"
    )
    export.add_argument("--out", type=Path, required=True, metavar="DIR", help="folder for the files")
    export.add_argument("--case", choices=SAMPLES, action="append", help="only this case (default: all)")
    options = parser.parse_args(arguments)

    for name in options.case or SAMPLES:
        folder: Path = options.out / name
        folder.mkdir(parents=True, exist_ok=True)
        print(f"Building the {name} case ...", flush=True)
        case = build_sample(name, NullProgress())
        written = write_nifti_files(case, folder)
        [ct] = [volume for volume in case.volumes if volume.modality == "CT"]
        written.append(write_dicom_zip(ct, case, folder / f"{file_name(ct.description)}-dicom.zip"))
        for path in written:
            print(f"  {path}  {path.stat().st_size / 1e6:.1f} MB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
