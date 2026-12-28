"""Writes a demonstration case as files that the upload accepts."""

from __future__ import annotations

import re
import zipfile
from io import BytesIO
from pathlib import Path

import nibabel as nib
import numpy as np
import pydicom
from pydicom.dataset import FileMetaDataset
from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian

from neuroptra.imaging.types import SampleCase, Volume
from neuroptra.imaging.volume import nifti_bytes
from neuroptra.samples.images import uid

_LOWEST = -1024  # HU, stored as 0


def file_name(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")


def write_nifti_files(case: SampleCase, folder: Path) -> list[Path]:
    """Images, masks and tracts of the case as single files."""
    written = []
    for volume in case.volumes:
        path = folder / f"{file_name(volume.description)}.nii.gz"
        path.write_bytes(nifti_bytes(volume.data, volume.affine))
        written.append(path)
    (folder / "masks").mkdir(exist_ok=True)
    for index, mask in case.masks:
        path = folder / "masks" / f"{file_name(mask.name)}.nii.gz"
        path.write_bytes(nifti_bytes(mask.data, case.volumes[index].affine, label=True))
        written.append(path)
    for tracts in case.tractograms:
        lines = np.split(tracts.points, tracts.offsets[1:-1])
        reference = case.volumes[0]
        header = {
            "dimensions": np.array(reference.dims, dtype=np.int16),
            "voxel_sizes": np.array(reference.spacing, dtype=np.float32),
            "voxel_to_rasmm": reference.affine,
            "voxel_order": b"RAS",
        }
        path = folder / f"{file_name(tracts.name)}.trk"
        nib.streamlines.save(
            nib.streamlines.Tractogram(lines, affine_to_rasmm=np.eye(4)), path, header=header
        )
        written.append(path)
    return written


def write_dicom_zip(volume: Volume, case: SampleCase, path: Path) -> Path:
    """The CT as one DICOM file per slice, with a made-up patient whose data the upload removes."""
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        for number in range(volume.dims[2]):
            stream = BytesIO()
            _slice(volume, case, number).save_as(stream, enforce_file_format=True)
            entry = zipfile.ZipInfo(f"CT/{number + 1:04d}.dcm", date_time=(2026, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(entry, stream.getvalue())
    return path


def _slice(volume: Volume, case: SampleCase, number: int) -> pydicom.Dataset:
    """Rows run to the back and columns to the left of the patient, as usual for a CT."""
    across, down, up = volume.spacing
    corner = volume.affine @ [volume.dims[0] - 1, volume.dims[1] - 1, number, 1]
    pixels = volume.data[::-1, ::-1, number].T.astype(np.int32) - _LOWEST

    data = pydicom.Dataset()
    data.file_meta = FileMetaDataset()
    data.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
    data.file_meta.MediaStorageSOPClassUID = CTImageStorage
    data.SOPClassUID = CTImageStorage
    data.SOPInstanceUID = uid(f"{case.case_identifier}/instance/{number}")
    data.file_meta.MediaStorageSOPInstanceUID = data.SOPInstanceUID
    data.ImageType = ["DERIVED", "PRIMARY", "AXIAL"]

    data.PatientName = "Demonstration^Not a real person"
    data.PatientID = case.case_identifier
    data.PatientBirthDate = "19700101"
    data.PatientSex = "O"
    data.StudyInstanceUID = volume.study_uid
    data.SeriesInstanceUID = volume.series_uid
    data.FrameOfReferenceUID = volume.frame_of_reference_uid
    data.PositionReferenceIndicator = ""
    data.StudyDate = data.SeriesDate = data.ContentDate = "20260101"
    data.StudyTime = data.SeriesTime = data.ContentTime = "120000"
    data.StudyID = "1"
    data.AccessionNumber = ""
    data.ReferringPhysicianName = ""
    data.StudyDescription = case.name
    data.SeriesDescription = volume.description
    data.Manufacturer = "NeurOptra demonstration data"
    data.PatientPosition = "HFS"
    data.Modality = "CT"
    data.SeriesNumber = 1
    data.AcquisitionNumber = 1
    data.InstanceNumber = number + 1
    data.KVP = None

    data.PixelSpacing = [round(down, 6), round(across, 6)]
    data.SliceThickness = round(up, 6)
    data.ImageOrientationPatient = [1, 0, 0, 0, 1, 0]
    data.ImagePositionPatient = [round(float(value), 6) for value in (-corner[0], -corner[1], corner[2])]
    data.SliceLocation = round(float(corner[2]), 6)

    data.Rows, data.Columns = pixels.shape
    data.SamplesPerPixel = 1
    data.PhotometricInterpretation = "MONOCHROME2"
    data.BitsAllocated, data.BitsStored, data.HighBit = 16, 12, 11
    data.PixelRepresentation = 0
    data.RescaleIntercept, data.RescaleSlope, data.RescaleType = _LOWEST, 1, "HU"
    if volume.window:
        data.WindowCenter, data.WindowWidth = volume.window
    data.PixelData = pixels.astype("<u2").tobytes()
    return data
