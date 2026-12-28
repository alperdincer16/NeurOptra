"""The display window that a CT brings along, from the upload to the stored series."""

from __future__ import annotations

import io

import numpy as np
import pytest
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian, generate_uid

pytestmark = pytest.mark.real_library


def head(center: float, width: float) -> dict[str, bytes]:
    """A CT of a head whose header asks for this window, one file for each of its slices."""
    x, y = np.meshgrid(np.arange(32) - 15.5, np.arange(32) - 15.5)
    pixels = np.where(np.hypot(x, y) < 12, 1024 + 35, 24).astype("<u2")
    study, series, place = generate_uid(), generate_uid(), generate_uid()
    files = {}
    for number in range(8):
        image = Dataset()
        image.SOPClassUID, image.SOPInstanceUID, image.Modality = CTImageStorage, generate_uid(), "CT"
        image.StudyInstanceUID, image.SeriesInstanceUID, image.FrameOfReferenceUID = study, series, place
        image.SeriesDescription, image.InstanceNumber = "Head", number + 1
        image.ImagePositionPatient = [-93, -93, 10 * number]
        image.ImageOrientationPatient = [1, 0, 0, 0, 1, 0]
        image.PixelSpacing, image.SliceThickness = [6, 6], 10
        image.RescaleSlope, image.RescaleIntercept = 1, -1024
        image.WindowCenter, image.WindowWidth = center, width
        image.Rows, image.Columns = pixels.shape
        image.SamplesPerPixel, image.PhotometricInterpretation = 1, "MONOCHROME2"
        image.BitsAllocated = image.BitsStored = 16
        image.HighBit, image.PixelRepresentation = 15, 0
        image.PixelData = pixels.tobytes()
        image.file_meta = FileMetaDataset()
        image.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
        content = io.BytesIO()
        image.save_as(content, enforce_file_format=True)
        files[f"{number:03d}.dcm"] = content.getvalue()
    return files


@pytest.mark.parametrize(
    ("header", "stored"),
    [
        ((8000, 20000), (40, 160)),  # as scans with an extended scale for metal have it: shows no anatomy
        ((35, 80), (35, 80)),
    ],
)
def test_a_window_that_shows_no_anatomy_is_not_stored(alice, header, stored):
    done = alice.upload(alice.case(), head(*header))
    [series] = done["result"]["series_ids"]
    window = alice.get(f"/series/{series}").json()["window"]
    assert (window["center"], window["width"]) == stored
