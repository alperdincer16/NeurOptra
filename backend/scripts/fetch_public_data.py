"""Downloads a small, real, de-identified DICOM study to try NeurOptra with.

The images come from the public archive of the NCI Imaging Data Commons. They are never part of
this repository; each study keeps its own license, which is shown before anything is loaded.

    python scripts/fetch_public_data.py                         list the studies
    python scripts/fetch_public_data.py head-ct --out DIR       download one of them
"""

from __future__ import annotations

import argparse
import re
import sys
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

HOSTS = ("https://idc-open-data.s3.amazonaws.com", "https://idc-open-data-two.s3.amazonaws.com")


@dataclass(frozen=True)
class Study:
    title: str
    megabytes: int
    license: str
    source: str
    citation: str
    series: tuple[tuple[str, str], ...]  # folder name, series identifier in the archive
    host: str = HOSTS[0]


ACRIN = (
    "Kinahan P, Muzi M, Bialecki B, Herman B, Coombs L. Data from the ACRIN 6668 Trial NSCLC-FDG-PET. "
    "The Cancer Imaging Archive, 2019."
)
STUDIES = {
    "head-ct": Study(
        "Head CT without contrast: axial soft tissue and bone kernel, coronal reformat, scout",
        96,
        "CC BY 4.0, https://creativecommons.org/licenses/by/4.0/",
        "CPTAC-AML, patient C3L-05387, https://doi.org/10.7937/tcia.2019.b6foe619",
        "National Cancer Institute Clinical Proteomic Tumor Analysis Consortium (CPTAC). The Clinical "
        "Proteomic Tumor Analysis Consortium Acute Myeloid Leukemia Collection (CPTAC-AML). The Cancer "
        "Imaging Archive, 2019.",
        (
            ("axial_5mm", "7970c831-4f86-4571-a063-ff1c9db9cdc7"),
            ("axial_bone_5mm", "64facd31-2fb0-486e-8e19-b1fa4c58c310"),
            ("coronal", "057f4b10-ec4f-40d2-b141-c5f3643ed177"),
            ("scout", "1c820fef-66be-4ca9-b597-a1a5c3998ceb"),
        ),
    ),
    "glioblastoma-mr": Study(
        "Brain MR of a glioblastoma: T1, T1 with contrast, T2 and FLAIR",
        19,
        "CC BY 4.0, https://creativecommons.org/licenses/by/4.0/",
        "UPENN-GBM, patient UPENN-GBM-00522, https://doi.org/10.7937/TCIA.709X-DN49",
        "Bakas S, Sako C, Akbari H, et al. Multi-parametric magnetic resonance imaging (mpMRI) scans for de "
        "novo Glioblastoma (GBM) patients from the University of Pennsylvania Health System (UPENN-GBM). The "
        "Cancer Imaging Archive, 2021.",
        (
            ("flair", "896a67f6-26a8-4c04-a0b7-b7071409389c"),
            ("t1", "6b9c3016-d7ef-48a5-b176-2c9d424155e1"),
            ("t2", "daf72435-6159-4122-85b1-d196ddc09f20"),
            ("t1_contrast", "40115d05-1b8e-4a88-8fa5-87d809ea94a7"),
        ),
    ),
    "brain-mr-segmented": Study(
        "Preoperative brain MR with DICOM segmentations of cerebrum, ventricles, tumor and cavity",
        40,
        "CC BY 4.0, https://creativecommons.org/licenses/by/4.0/",
        "ReMIND, patient ReMIND-017, https://doi.org/10.7937/3RAG-D070",
        "Juvekar P, Dorent R, Kögl F, et al. The Brain Resection Multimodal Imaging Database (ReMIND). The "
        "Cancer Imaging Archive, 2023.",
        (
            ("t2", "4c91dca7-e6a5-4e6e-b258-ef71e9f48310"),
            ("flair", "807786d9-4d00-4ebc-8517-1f3ccb990593"),
            ("t1_contrast", "901ab901-300a-4a66-9ebd-81fb58ba8eb0"),
            ("seg_ventricles", "6b56bbe3-c482-4a7a-9faa-a7988fb19d70"),
            ("seg_cerebrum", "0f1f6bbe-8710-4afd-a676-45b4a8ebac7f"),
            ("seg_cavity", "96856d21-0e29-4b8a-ab4b-d76809500379"),
            ("seg_tumor", "b9566d9c-8b91-4c2e-9e60-b2c5135bc8cd"),
        ),
    ),
    "spine-ct": Study(
        "Spine CT with a DICOM segmentation of the vertebrae (metastatic disease)",
        126,
        "CC BY 4.0, https://creativecommons.org/licenses/by/4.0/",
        "Spine-Mets-CT-SEG, patient 13800, https://doi.org/10.7937/kh36-ds04",
        "Pieper S, Haouchine N, Hackney DB, et al. Spine metastatic bone cancer: pre and post radiotherapy "
        "CT (Spine-Mets-CT-SEG). The Cancer Imaging Archive, 2024.",
        (
            ("ct", "65a7afee-c5bb-4c79-b004-36bff3026bc0"),
            ("seg_vertebrae", "6b3ec88e-10af-47ba-b22c-f95f8a857ac8"),
        ),
    ),
    "ct-and-head-mr": Study(
        "Whole-body CT and head MR of the same person, six days apart (for registration)",
        179,
        "CC BY 3.0, https://creativecommons.org/licenses/by/3.0/",
        "ACRIN-NSCLC-FDG-PET, patient ACRIN-NSCLC-FDG-PET-099, https://doi.org/10.7937/tcia.2019.30ilqfcl",
        ACRIN,
        (
            ("ct", "8db0b44e-21e4-4e8d-867c-e6fde1772bfa"),
            ("t1", "fc2776d9-f42b-4c18-aaa6-2bb75daa135c"),
            ("t1_sag", "2dd997fa-a419-455a-ac4f-abb502fc50e7"),
            ("t1c_cor", "83d79ff8-0ff8-4933-b262-662b02910ac4"),
            ("t2", "b792397f-0b0e-4e3e-9907-fd8827dfa195"),
        ),
        HOSTS[1],
    ),
    "ct-and-head-mr-2": Study(
        "Whole-body CT and head MR of a second person, three days apart",
        150,
        "CC BY 3.0, https://creativecommons.org/licenses/by/3.0/",
        "ACRIN-NSCLC-FDG-PET, patient ACRIN-NSCLC-FDG-PET-134, https://doi.org/10.7937/tcia.2019.30ilqfcl",
        ACRIN,
        (
            ("ct", "d77e2e06-94d1-4f89-91fb-00cdfbb190b6"),
            ("t1", "a7e5beea-ee44-41f5-bb43-3a969f74c996"),
            ("t1c_ax", "882cf24f-ba7c-417c-9dc5-6ca8611b042d"),
            ("t1c_cor", "e421bf4b-ca80-4f6c-beaa-db9c63d811d7"),
            ("t1c_sag", "4b2e51a7-29aa-4f7f-afb4-4a2d33ad2228"),
            ("t2", "33fc4a39-b803-4034-a4b1-e4e33a1d1afe"),
            ("flair", "dd497f64-91c9-4ac0-9806-0dfaf2be4de0"),
        ),
        HOSTS[1],
    ),
    "ct-and-head-mr-3": Study(
        "Whole-body CT and head MR of a third person, five days apart",
        161,
        "CC BY 3.0, https://creativecommons.org/licenses/by/3.0/",
        "ACRIN-NSCLC-FDG-PET, patient ACRIN-NSCLC-FDG-PET-164, https://doi.org/10.7937/tcia.2019.30ilqfcl",
        ACRIN,
        (
            ("ct", "005a1cef-e2c9-4d1a-b136-b8feb3a8f0a9"),
            ("t1", "1cb010c9-50f6-4b32-bd56-50710c82df1b"),
            ("t1c_ax", "0c1e1e39-0496-41b4-bfc0-0edef0370eb4"),
            ("t1c_cor", "bfe5c3dc-6e4e-4516-a360-6a02f3e782c3"),
            ("t1c_sag", "4ae26ff7-c51a-4bf9-a958-fedd372d1674"),
            ("t2", "4209608c-a8c9-43fe-957d-f450b4cf336d"),
            ("flair", "0f50a5b8-f7b1-46ab-9b55-921cb016ddaf"),
        ),
        HOSTS[1],
    ),
}


def get(url: str) -> bytes:
    if not url.startswith(tuple(f"{host}/" for host in HOSTS)):
        raise ValueError("Only the public archive is contacted.")
    with urllib.request.urlopen(url, timeout=120) as answer:  # noqa: S310 - fixed https host
        content: bytes = answer.read()
    return content


def files_of(host: str, series: str) -> list[tuple[str, int]]:
    """Keys and sizes of all files of a series."""
    found: list[tuple[str, int]] = []
    token = ""
    while True:
        query = {"list-type": "2", "prefix": f"{series}/"}
        if token:
            query["continuation-token"] = token
        page = get(f"{host}/?{urllib.parse.urlencode(query)}").decode("utf-8")
        found += [
            (key, int(size))
            for key, size in re.findall(r"<Key>([^<]+)</Key>.*?<Size>(\d+)</Size>", page, re.DOTALL)
            if int(size) > 0  # folders appear as empty objects
        ]
        more = re.search(r"<NextContinuationToken>([^<]+)</NextContinuationToken>", page)
        if not more:
            return found
        token = more.group(1)


def download(study: Study, target: Path) -> int:
    """Loads the files that are not there yet. Returns the number of bytes on disk."""
    jobs: list[tuple[str, int, Path]] = []
    for folder, series in study.series:
        files = files_of(study.host, series)
        if not files:
            raise RuntimeError(f"The archive no longer holds the series {series}.")
        (target / folder).mkdir(parents=True, exist_ok=True)
        jobs += [(key, size, target / folder / f"{n:04d}.dcm") for n, (key, size) in enumerate(files, 1)]

    def load(job: tuple[str, int, Path]) -> int:
        key, size, path = job
        if not path.exists() or path.stat().st_size != size:
            content = get(f"{study.host}/{urllib.parse.quote(key)}")
            if len(content) != size:
                raise RuntimeError(f"{key} arrived incomplete. Run the command again.")
            path.write_bytes(content)
        return size

    with ThreadPoolExecutor(8) as pool:
        total = 0
        for number, size in enumerate(pool.map(load, jobs), start=1):
            total += size
            if number % 25 == 0 or number == len(jobs):
                print(f"  {number} of {len(jobs)} files, {total / 1e6:.0f} MB", flush=True)
    return total


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("study", nargs="?", choices=sorted(STUDIES))
    parser.add_argument("--out", type=Path, help="target folder")
    parser.add_argument("--yes", action="store_true", help="accept the license without asking")
    options = parser.parse_args()
    if options.study is None:
        for name, study in STUDIES.items():
            print(f"{name:20s} {study.megabytes:4d} MB  {study.title}\n{'':29s}{study.license}")
        return 0
    if options.out is None:
        parser.error("--out DIR is needed for a download")
    study = STUDIES[options.study]
    print(f"{study.title}\nSource:   {study.source}\nLicense:  {study.license}\nCite as:  {study.citation}\n")
    if (
        not options.yes
        and input(f"Download about {study.megabytes} MB under this license? [y/N] ").lower() != "y"
    ):
        return 1
    target = options.out / options.study
    download(study, target)
    notice = f"{study.title}\nSource: {study.source}\nLicense: {study.license}\nCite as: {study.citation}\n"
    (target / "LICENSE.txt").write_text(notice, encoding="utf-8")
    print(f"Done. The files are in {target}; upload that folder or a ZIP of it.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
