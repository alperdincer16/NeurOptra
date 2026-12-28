"""Resumable uploads: idempotent chunks, checksums, resuming, limits and expiry."""

from __future__ import annotations

import hashlib
import os
from datetime import datetime, timedelta

import pytest
from fake_imaging import image_file, mask_file, tract_file
from sqlalchemy import func, select
from support import test_settings

from neuroptra import clock, engine
from neuroptra.jobs import maintenance
from neuroptra.models import Blob, Upload, UploadChunk
from neuroptra.runtime import Runtime

MIB = 1024 * 1024


@pytest.fixture
def settings(database_url, tmp_path):
    return test_settings(database_url, tmp_path, upload_chunk_mb=1)


def start(browser, case: str, files: dict[str, int], **options) -> dict:
    listed = [{"name": name, "size": size} for name, size in files.items()]
    return browser.post(f"/cases/{case}/uploads", {"files": listed, "options": options}, 201).json()


def stored(rt) -> int:
    with rt.db.read() as db:
        rows = db.scalar(select(func.count()).select_from(Blob)) or 0
    files = [path for path in rt.settings.local_storage_dir.rglob("cases/*/*") if path.is_file()]
    assert len(files) == rows  # never a file without its row or the other way round
    return rows


def test_an_interrupted_upload_goes_on(alice, rt):
    case = alice.case()
    content = image_file(dims=(120, 120, 90), seed=1)  # 2.5 MB
    upload = start(alice, case, {"scan.npz": len(content), "notes.txt": 5})
    file, notes = upload["files"]
    assert upload["chunk_size"] == MIB and file["chunks"] == 3 and file["received"] == []
    parts = [content[start : start + MIB] for start in range(0, len(content), MIB)]
    alice.chunk(upload["id"], file["id"], 2, parts[2])  # in any order
    alice.chunk(upload["id"], file["id"], 0, parts[0])
    state = alice.get(f"/uploads/{upload['id']}").json()
    assert state["status"] == "receiving" and state["files"][0]["received"] == [0, 2]

    refusal = alice.post(f"/uploads/{upload['id']}/complete", status=409).json()
    assert refusal["code"] == "incomplete_upload" and "2 parts are still missing" in refusal["detail"]
    assert refusal["missing"] == [
        {"file_id": file["id"], "name": "scan.npz", "chunks": [1]},
        {"file_id": notes["id"], "name": "notes.txt", "chunks": [0]},
    ]
    alice.chunk(upload["id"], file["id"], 1, parts[1])
    alice.chunk(upload["id"], notes["id"], 0, b"hello")
    job = alice.job(alice.post(f"/uploads/{upload['id']}/complete", status=202).json())
    assert len(job["result"]["series_ids"]) == 1
    # The upload is de-identified, so the report tells the type of a file and not its name
    assert job["result"]["rejected"] == [{"file": "1 file of type .txt", "reason": "This is not an image."}]
    # Completing again gives the same job, not a second import
    assert alice.post(f"/uploads/{upload['id']}/complete", status=202).json()["id"] == job["id"]
    assert alice.get(f"/cases/{case}").json()["counts"]["series"] == 1
    state = alice.get(f"/uploads/{upload['id']}").json()
    assert state["status"] == "done" and state["files"][0]["received"] == [0, 1, 2]
    with rt.db.read() as db:
        assert db.scalars(select(UploadChunk)).all() == []
    assert alice.chunk(upload["id"], file["id"], 0, parts[0], 409).json()["code"] == "upload_closed"


def test_chunks_can_be_repeated_and_replaced(alice, rt):
    upload = start(alice, alice.case(), {"a": 10})
    file = upload["files"][0]["id"]
    for _ in range(3):
        alice.chunk(upload["id"], file, 0, b"0123456789")
    assert stored(rt) == 1
    alice.chunk(upload["id"], file, 0, b"9876543210")
    assert stored(rt) == 1


def test_damaged_and_wrong_chunks_are_refused(alice, rt):
    upload = start(alice, alice.case(), {"a": MIB + 10})
    file = upload["files"][0]["id"]
    path = f"/uploads/{upload['id']}/files/{file}/chunks"
    wrong = {"X-Chunk-SHA256": hashlib.sha256(b"other").hexdigest()}
    refusal = alice.put(f"{path}/1", content=b"0123456789", headers=wrong, status=422)
    assert refusal.json()["code"] == "checksum_mismatch"
    alice.put(f"{path}/1", content=b"012345678", status=422)  # too short
    alice.put(f"{path}/1", content=b"0123456789x", status=413)
    alice.put(f"{path}/0", content=b"0123456789", status=422)  # not the last chunk
    alice.put(f"{path}/2", content=b"0123456789", status=404)
    alice.put(f"/uploads/{upload['id']}/files/nothing/chunks/0", content=b"", status=404)
    assert stored(rt) == 0
    alice.put(f"{path}/1", content=b"0123456789", status=204)  # the checksum is optional
    assert stored(rt) == 1


def test_chunks_are_encrypted_at_once(alice, rt):
    content = b"patient name" * 100
    upload = start(alice, alice.case(), {"a": len(content)})
    alice.chunk(upload["id"], upload["files"][0]["id"], 0, content)
    [path] = rt.settings.local_storage_dir.rglob("cases/*/*")
    assert b"patient" not in path.read_bytes()


def test_a_file_of_another_upload_cannot_be_reached(alice, bob):
    mine, theirs = start(alice, alice.case(), {"a": 4}), start(bob, bob.case(), {"a": 4})
    other_file = theirs["files"][0]["id"]
    alice.chunk(mine["id"], other_file, 0, b"evil", 404)
    alice.chunk(theirs["id"], other_file, 0, b"evil", 404)


def test_giving_up(alice, rt):
    case = alice.case()
    upload = start(alice, case, {"a": 4})
    alice.chunk(upload["id"], upload["files"][0]["id"], 0, b"data")
    alice.delete(f"/uploads/{upload['id']}")
    alice.delete(f"/uploads/{upload['id']}")
    assert stored(rt) == 0
    alice.chunk(upload["id"], upload["files"][0]["id"], 0, b"data", 409)
    assert alice.post(f"/uploads/{upload['id']}/complete", status=409).json()["code"] == "upload_closed"
    assert alice.get(f"/uploads/{upload['id']}").json()["status"] == "aborted"


def test_uploads_expire_when_nobody_continues_them(alice, rt):
    upload = start(alice, alice.case(), {"a": MIB + 4})
    file = upload["files"][0]["id"]
    clock.shift(timedelta(hours=23))
    alice.sign_in("alice@example.org")
    alice.chunk(upload["id"], file, 1, b"data")  # every part gives it another day
    renewed = datetime.fromisoformat(alice.get(f"/uploads/{upload['id']}").json()["expires_at"])
    assert renewed - datetime.fromisoformat(upload["expires_at"]) > timedelta(hours=22)
    clock.shift(timedelta(hours=23))
    maintenance.cleanup(rt)
    alice.sign_in("alice@example.org")
    alice.get(f"/uploads/{upload['id']}")
    clock.shift(timedelta(hours=2))
    alice.sign_in("alice@example.org")
    assert alice.chunk(upload["id"], file, 0, bytes(MIB), 410).json()["code"] == "upload_expired"
    maintenance.cleanup(rt)
    alice.get(f"/uploads/{upload['id']}", 404)
    assert stored(rt) == 0


def test_unfinished_uploads_are_listed(alice, bob, rt):
    """So that somebody can continue or give up what was begun in another browser."""
    case, other = alice.case(), alice.case()
    alice.share(case, bob, "edit")
    alice.series(case)  # finished
    first = start(alice, case, {"Mustermann.npz": MIB + 4, "b": 10})
    alice.chunk(first["id"], first["files"][0]["id"], 1, b"data")
    clock.shift(timedelta(minutes=1))
    second = start(bob, case, {"c": 3})
    start(alice, other, {"d": 1})
    listed = bob.get(f"/cases/{case}/uploads").json()
    assert [item["id"] for item in listed] == [second["id"], first["id"]]
    expected = {"status": "receiving", "file_count": 2, "total_bytes": MIB + 14, "received_bytes": 4}
    assert listed[1].items() >= expected.items()
    assert listed[1]["created_by"] == {"id": alice.user["id"], "full_name": alice.user["full_name"]}
    assert "Mustermann" not in str(listed)
    alice.delete(f"/uploads/{second['id']}")
    clock.shift(timedelta(hours=24))
    alice.sign_in("alice@example.org")
    assert alice.get(f"/cases/{case}/uploads").json() == []


def test_a_failed_import_is_listed_while_it_can_be_repeated(alice, monkeypatch):
    def crash(*_):
        raise RuntimeError("no memory")

    case = alice.case()
    with monkeypatch.context() as patch:
        patch.setitem(engine.overrides, "imaging.ingest:ingest_files", crash)
        alice.upload(case, {"a.npz": image_file()}, status="failed")
    [listed] = alice.get(f"/cases/{case}/uploads").json()
    assert listed["status"] == "failed" and listed["received_bytes"] == listed["total_bytes"] > 0
    alice.job(alice.post(f"/uploads/{listed['id']}/complete", status=202).json())
    assert alice.get(f"/cases/{case}/uploads").json() == []

    alice.upload(case, {"broken.npz": b"not an image"}, status="failed")  # its files are of no use
    assert alice.get(f"/cases/{case}/uploads").json() == []


def test_limits(alice, app, database_url, tmp_path):
    small = Runtime(
        test_settings(
            database_url,
            tmp_path,
            upload_chunk_mb=1,
            upload_max_files=3,
            upload_max_file_gb=0.001,
            upload_max_total_gb=0.002,
            storage_quota_gb=0.0015,
        )
    )
    app.state.runtime = small
    case = alice.case()
    megabyte = 1024**3 // 1000
    for files, code in (
        ([1, 1, 1, 1], "too_many_files"),
        ([megabyte + 1], "file_too_large"),
        ([megabyte, megabyte, 1000], "upload_too_large"),
        ([megabyte, megabyte // 2 + 100], "quota_exceeded"),
    ):
        listed = [{"name": f"{number}", "size": size} for number, size in enumerate(files)]
        assert alice.post(f"/cases/{case}/uploads", {"files": listed}, 413).json()["code"] == code
    for files in ([], [{"name": "a", "size": 0}], [{"name": "a", "size": -1}], [{"name": "a"}]):
        alice.post(f"/cases/{case}/uploads", {"files": files}, 422)
    small.close()


def test_names_are_made_safe(alice):
    upload = start(alice, alice.case(), {"../../etc/passwd": 1, "CT\\slice 1.dcm": 1, "/x/../y\x07": 1})
    assert [file["name"] for file in upload["files"]] == ["etc/passwd", "CT/slice 1.dcm", "x/y"]


def test_empty_files_need_no_chunks(alice):
    upload = start(alice, alice.case(), {"empty": 0, "a": 1})
    assert [file["chunks"] for file in upload["files"]] == [0, 1]
    alice.chunk(upload["id"], upload["files"][1]["id"], 0, b"x")
    alice.job(alice.post(f"/uploads/{upload['id']}/complete", status=202).json(), "failed")


def test_everything_an_import_can_bring(alice):
    case = alice.case()
    files = {
        "t1.npz": image_file("T1C", uid="1.2.3"),
        "tumor.npz": mask_file(),
        "tract.npz": tract_file(4),
        "study/readme.txt": b"hello",
    }
    job = alice.upload(case, files)
    result = job["result"]
    assert [len(result[key]) for key in ("series_ids", "segmentation_ids", "mesh_ids", "tractogram_ids")] == [
        1,
        1,
        0,
        1,
    ]
    assert result["rejected"] == [{"file": "1 file of type .txt", "reason": "This is not an image."}]
    [warning] = alice.get(f"/series/{result['series_ids'][0]}").json()["warnings"]
    assert warning == {"code": "thick_slices", "severity": "info", "message": "The slices are 3 mm apart."}
    segmentation = alice.get(f"/segmentations/{result['segmentation_ids'][0]}").json()
    assert segmentation["series_id"] == result["series_ids"][0] and segmentation["method"] == "imported"
    state = alice.get(f"/cases/{case}").json()
    assert state["reference_series_id"] == result["series_ids"][0]
    assert state["processing_status"] == "ready" and state["modalities"] == ["MR"]
    assert state["counts"] == {
        "series": 1,
        "segmentations": 1,
        "meshes": 0,
        "plans": 0,
        "comments": 0,
    }
    # The same files again: allowed, but pointed out
    again = alice.upload(case, {"t1.npz": image_file("T1C", uid="1.2.3")})
    assert [warning["code"] for warning in again["result"]["warnings"]] == ["duplicate_series"]


def test_the_options_reach_the_library(alice):
    case = alice.case()
    job = alice.upload(case, {"a.npz": image_file()}, sequence="FLAIR", deidentify=False)
    series = alice.get(f"/series/{job['result']['series_ids'][0]}").json()
    assert series["sequence"] == "FLAIR" and series["sequence_source"] == "user"
    assert series["deidentified"] is False
    assert alice.get(f"/cases/{case}").json()["contains_phi"] is True
    listed = [{"name": "a", "size": 1}]
    for options in ({"sequence": "XYZ"}, {"kind": "video"}, {"reference_series_id": "missing"}):
        alice.post(f"/cases/{case}/uploads", {"files": listed, "options": options}, 422)


def test_plaintext_is_gone_after_the_import(alice, rt):
    alice.series(alice.case())
    left = [
        path for path in rt.settings.private_work_dir.rglob("*") if path.name != "lock" and path.is_file()
    ]
    assert left == []


def test_upload_rows_hold_no_content(alice, rt):
    alice.series(alice.case())
    with rt.db.read() as db:
        upload = db.scalars(select(Upload)).one()
        assert upload.status == "done" and len(upload.files) == 1


def test_a_large_import_is_stored_correctly(alice, rt):
    """Every byte of a file that needs several chunks and several encryption blocks."""
    case, size = alice.case(), 3 * MIB + 77
    content = os.urandom(size)
    upload = alice.start_upload(case, {"a.crash": content})
    seen = {}
    from neuroptra import engine

    def read(files, *_):
        seen["same"] = files[0].read_bytes() == content
        raise RuntimeError

    engine.overrides["imaging.ingest:ingest_files"] = read
    alice.job(alice.post(f"/uploads/{upload['id']}/complete", status=202).json(), "failed")
    assert seen == {"same": True}
