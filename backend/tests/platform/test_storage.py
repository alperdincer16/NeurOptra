"""Encryption at rest: the file format, the vault of a case, both backends and the work area."""

from __future__ import annotations

import os
import random
import subprocess
import sys
from datetime import timedelta

import pytest
from sqlalchemy import select
from support import SECRETS, test_settings

from neuroptra import clock
from neuroptra.config import BACKEND_DIR, generate_master_key
from neuroptra.db import new_id
from neuroptra.jobs import maintenance
from neuroptra.models import Blob, CaseKey
from neuroptra.runtime import Runtime
from neuroptra.security.keys import UnknownKeyError
from neuroptra.storage.backends import BlobMissingError, LocalStore, S3Store
from neuroptra.storage.crypto import HEADER_BYTES, TAG_BYTES, CorruptBlobError, decrypt_stream, encrypt_stream
from neuroptra.storage.names import safe_name, unique_names
from neuroptra.storage.vault import CaseKeyDestroyedError, CaseVault, open_vault, rewrap_case_keys
from neuroptra.storage.workdir import WorkArea

KEY = bytes(range(32))
CHUNK = 64


def encrypted(content: bytes, identity: str = "case/blob") -> bytes:
    return b"".join(encrypt_stream([content], KEY, identity, chunk_bytes=CHUNK))


def decrypted(content: bytes, identity: str = "case/blob", key: bytes = KEY) -> bytes:
    return b"".join(decrypt_stream([content], key, identity))


# ---------------------------------------------------------------------------------- the format


@pytest.mark.parametrize("size", [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, 5 * CHUNK, 5 * CHUNK + 7])
def test_round_trip_in_pieces_of_any_size(size):
    content = random.Random(size).randbytes(size)
    stored = encrypted(content)
    assert decrypted(stored) == content
    for piece in (1, 13, 1000):
        parts = [stored[start : start + piece] for start in range(0, len(stored), piece)]
        assert b"".join(decrypt_stream(parts, KEY, "case/blob")) == content
        plain = [content[start : start + piece] for start in range(0, size, piece)]
        assert decrypted(b"".join(encrypt_stream(plain, KEY, "case/blob", chunk_bytes=CHUNK))) == content


def test_the_same_content_never_looks_the_same():
    assert encrypted(b"a" * 100)[HEADER_BYTES:] != encrypted(b"a" * 100)[HEADER_BYTES:]
    assert b"aaaa" not in encrypted(b"a" * 1000)


def test_every_kind_of_tampering_is_noticed():
    content = random.Random(1).randbytes(4 * CHUNK + 10)
    stored = encrypted(content)
    size = CHUNK + TAG_BYTES
    chunks = [stored[start : start + size] for start in range(HEADER_BYTES, len(stored), size)]
    header, other = stored[:HEADER_BYTES], encrypted(content)
    assert len(chunks) == 5
    forged = {
        "swapped chunks": header + chunks[1] + chunks[0] + b"".join(chunks[2:]),
        "removed chunk": header + b"".join(chunks[:2] + chunks[3:]),
        "repeated chunk": header + chunks[0] + b"".join(chunks),
        "cut off at a chunk boundary": header + b"".join(chunks[:-1]),
        "cut off after the header": header,
        "cut off in the header": header[:20],
        "empty": b"",
        "something added": stored + b"\0",
        "a chunk of another file": header + other[HEADER_BYTES : HEADER_BYTES + size] + b"".join(chunks[1:]),
        "another header": other[:HEADER_BYTES] + b"".join(chunks),
        "another chunk size": header[:8] + (CHUNK * 2).to_bytes(4, "big") + header[12:] + b"".join(chunks),
        "another version": header[:4] + b"\x02" + stored[5:],
    }
    for position in (0, HEADER_BYTES, HEADER_BYTES + size + 3, len(stored) - 1):
        changed = bytearray(stored)
        changed[position] ^= 1
        forged[f"flipped bit at {position}"] = bytes(changed)
    for what, data in forged.items():
        with pytest.raises(CorruptBlobError):
            decrypted(data)
            pytest.fail(what)
    with pytest.raises(CorruptBlobError):
        decrypted(stored, identity="case/other")  # moved to another file or case
    with pytest.raises(CorruptBlobError):
        decrypted(stored, key=bytes(32))


def test_nothing_unauthenticated_is_handed_out():
    stored = bytearray(encrypted(b"x" * (3 * CHUNK)))
    stored[HEADER_BYTES + (CHUNK + TAG_BYTES) + 5] ^= 1
    parts = decrypt_stream([bytes(stored)], KEY, "case/blob")
    assert next(parts) == b"x" * CHUNK
    with pytest.raises(CorruptBlobError):
        next(parts)


def test_large_files_need_little_memory():
    script = """
import resource, sys
from neuroptra.storage.crypto import decrypt_stream, encrypt_stream
before = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
parts = (bytes(1 << 20) for _ in range(300))
size = sum(len(p) for p in decrypt_stream(encrypt_stream(parts, bytes(32), "x"), bytes(32), "x"))
assert size == 300 << 20
print((resource.getrusage(resource.RUSAGE_SELF).ru_maxrss - before) // 1024)
"""
    done = subprocess.run(
        [sys.executable, "-c", script], capture_output=True, text=True, check=True, cwd=BACKEND_DIR
    )
    assert int(done.stdout) < 40  # MB, for 300 MB of data


# ---------------------------------------------------------------------------------- the backends


@pytest.fixture
def bucket(monkeypatch):
    boto3 = pytest.importorskip("boto3")
    moto = pytest.importorskip("moto")
    for name in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"):
        monkeypatch.setenv(name, "testing")
    with moto.mock_aws():
        client = boto3.client("s3", region_name="us-east-1")
        client.create_bucket(Bucket="patients")
        yield client


@pytest.fixture(params=["local", "s3"])
def store(request, tmp_path):
    if request.param == "local":
        return LocalStore(tmp_path / "files")
    return S3Store(request.getfixturevalue("bucket"), "patients", "neuroptra/")


def test_what_a_store_promises(store):
    large = os.urandom(20 * 1024 * 1024)  # more than one part of an S3 upload
    assert store.put("cases/a/1", [large[:5], large[5:]]) == len(large)
    assert b"".join(store.open("cases/a/1")) == large
    store.put("cases/a/2", [])
    store.put("cases/a/2", [b"second"])
    assert b"".join(store.open("cases/a/2")) == b"second"
    store.put("cases/ab/3", [b"third"])
    assert [key for key, _ in store.list("cases/a")] == ["cases/a/1", "cases/a/2"]
    assert all(written.tzinfo is not None for _, written in store.list("cases/a"))

    store.delete("cases/a/2")
    store.delete("cases/a/2")
    with pytest.raises(BlobMissingError):
        store.open("cases/a/2")
    assert store.delete_prefix("cases/a") == 1
    assert store.delete_prefix("cases/a") == 0
    assert b"".join(store.open("cases/ab/3")) == b"third"
    store.check()
    for key in ("../x", "/etc/passwd", "a//b", "a/../b", "A", "a/", ""):
        with pytest.raises(ValueError, match="Invalid storage key"):
            store.put(key, [b""])


@pytest.mark.parametrize("size", [10, 12 * 1024 * 1024])
def test_an_interrupted_write_leaves_nothing(store, size):
    def parts():
        yield bytes(size)
        raise RuntimeError("the disk of the sender is broken")

    with pytest.raises(RuntimeError, match="broken"):
        store.put("cases/a/1", parts())
    assert list(store.list("cases/a")) == []
    with pytest.raises(BlobMissingError):
        store.open("cases/a/1")


def test_local_files_are_private(tmp_path):
    store = LocalStore(tmp_path / "files")
    store.put("cases/a/1", [b"x"])
    for path, mode in (("files", 0o700), ("files/cases/a", 0o700), ("files/cases/a/1", 0o600)):
        assert (tmp_path / path).stat().st_mode & 0o777 == mode


def test_the_application_works_with_s3(app, world, bucket, tmp_path, database_url):
    runtime = Runtime(
        test_settings(
            database_url, tmp_path, storage_backend="s3", s3_bucket="patients", s3_region="us-east-1"
        )
    )
    app.state.runtime = runtime
    try:
        alice = world.person("alice")
        case = alice.case()
        series = alice.series(case)
        voxels = alice.get(f"/series/{series['id']}/volume").content
        assert len(voxels) == series["size_bytes"]
        stored = bucket.list_objects_v2(Bucket="patients", Prefix=f"cases/{case}/")["Contents"]
        for item in stored:
            content = bucket.get_object(Bucket="patients", Key=item["Key"])["Body"].read()
            assert content.startswith(b"NPEB") and voxels[:16] not in content
        alice.delete(f"/cases/{case}", params={"confirm": "C-1"})
        assert bucket.list_objects_v2(Bucket="patients").get("KeyCount") == 0
    finally:
        runtime.close()


# ------------------------------------------------------------------------------------- the vault


def test_files_on_disk_hold_nothing_readable(alice, rt):
    case = alice.case()
    series = alice.series(case)
    alice.segmentation(case, series["id"])
    alice.mesh(case)
    alice.plan(case)
    voxels = alice.get(f"/series/{series['id']}/volume").content
    files = list(rt.settings.local_storage_dir.rglob("cases/*/*"))
    assert len(files) >= 3
    for file in files:
        content = file.read_bytes()
        assert content.startswith(b"NPEB")
        assert voxels[:16] not in content and content[HEADER_BYTES : HEADER_BYTES + 3] != b"\x1f\x8b\x08"


def test_files_cannot_be_moved_between_cases(alice, rt):
    first, second = alice.case(), alice.case()
    a, b = (alice.series(case) for case in (first, second))
    with rt.db.read() as db:
        blobs = {blob.case_id: blob.id for blob in db.scalars(select(Blob).where(Blob.kind == "volume"))}
    root = rt.settings.local_storage_dir / "cases"
    (root / second / blobs[second]).write_bytes((root / first / blobs[first]).read_bytes())
    alice.get(f"/series/{a['id']}/volume")
    assert "damaged" in alice.get(f"/series/{b['id']}/volume", 500).json()["detail"]


def test_a_destroyed_key_makes_everything_unreadable(alice, rt):
    case = alice.case()
    alice.series(case)
    with rt.db.write() as db:
        blob = db.scalars(select(Blob).where(Blob.case_id == case)).first()
        vault = open_vault(db, rt.store, rt.master_keys, case)
        assert vault.read(blob)
        db.delete(db.get(CaseKey, case))
    with rt.db.read() as db, pytest.raises(CaseKeyDestroyedError):
        open_vault(db, rt.store, rt.master_keys, case)
    with pytest.raises(CorruptBlobError):
        CaseVault(rt.store, case, os.urandom(32)).read(blob)


def test_replacing_the_master_key(alice, rt, app, tmp_path, database_url):
    cases = [alice.case() for _ in range(3)]
    series = [alice.series(case)["id"] for case in cases]
    before = [alice.get(f"/series/{item}/volume").content for item in series]
    files = {path: path.read_bytes() for path in rt.settings.local_storage_dir.rglob("cases/*/*")}

    new = generate_master_key()
    without = Runtime(test_settings(database_url, tmp_path, master_key=new))
    with without.db.read() as db, pytest.raises(UnknownKeyError, match="NEUROPTRA_MASTER_KEY_PREVIOUS"):
        open_vault(db, without.store, without.master_keys, cases[0])
    without.close()

    both = Runtime(
        test_settings(database_url, tmp_path, master_key=new, master_key_previous=SECRETS["master_key"])
    )
    app.state.runtime = both
    assert [alice.get(f"/series/{item}/volume").content for item in series] == before
    with both.db.write() as db:
        assert rewrap_case_keys(db, both.master_keys, limit=2) == 2
    with both.db.write() as db:
        assert rewrap_case_keys(db, both.master_keys, limit=2) == 1
        assert rewrap_case_keys(db, both.master_keys) == 0
    both.close()

    after = Runtime(test_settings(database_url, tmp_path, master_key=new))
    app.state.runtime = after
    assert [alice.get(f"/series/{item}/volume").content for item in series] == before
    after.close()
    assert {path: path.read_bytes() for path in rt.settings.local_storage_dir.rglob("cases/*/*")} == files


# ---------------------------------------------------------------------------------- names, folders


def test_uploaded_names_cannot_leave_the_directory(tmp_path):
    names = [
        "../../etc/passwd",
        "..\\..\\windows\\system32",
        "/absolute/path.dcm",
        "C:\\scan.dcm",
        "a/./b/../c.nii.gz",
        "....//....//x",
        "nul\x00byte",
        "",
        ".",
        "..",
        "/" * 50,
        "x" * 5000 + ".nii.gz",
        "é" * 300 + ".dcm",
        "/".join("d" * 40),
        "\u202egnp.exe",
    ]
    safe = unique_names(names)
    assert len({name.casefold() for name in safe}) == len(names)
    for name in safe:
        path = (tmp_path / name).resolve()
        assert path.is_relative_to(tmp_path) and path != tmp_path
        assert ".." not in name.split("/") and "\x00" not in name and "\u202e" not in name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"")  # every one of them can exist, together with the others
    assert safe[11].endswith(".nii.gz")
    assert safe_name("study/series 1/IM0001") == "study/series 1/IM0001"  # normal names stay as they are


def test_equal_names_stay_apart():
    names = ["a/IM1", "a/IM1", "A/im1", "a"]
    assert unique_names(names) == ["a/IM1", "a/IM1 (2)", "A (2)/im1", "a (3)"]
    disc = ["disc/DICOMDIR", "disc/S1/IM1", "disc/S1/IM2", "disc/S2/IM1", "disc/s2/raw/IM1", "note.txt"]
    assert unique_names(disc) == disc


def test_only_files_of_the_same_folder_end_up_in_the_same_folder():
    """Otherwise half of one pair of files could meet the other half of another pair."""
    assert unique_names(["a/T1.hdr", "A/T1.img"]) == ["a/T1.hdr", "A (2)/T1.img"]
    long = "x" * 300  # is cut, and the difference is in what is cut off
    deep = "/".join("d" * 20)  # only the last folders are kept
    folders = [
        *("", "a/", "A/", "a/b/", "A/b/", "a/B/", "A/B/c/", "f/", "F/", "a\\b/"),
        *(f"{long}1/", f"{long}2/", f"{long}1/a/", f"{long}2/a/", f"1/{deep}/", f"2/{deep}/"),
        *("é/", "e\u0301/", " /", ".../", "../", "/", "\x01/", "C:/", "folder/", "Folder (2)/"),
    ]
    pair = ("T1.hdr", "T1.img")
    for order in (folders, folders[::-1]):
        safe = unique_names(["f", *(folder + file for folder in order for file in pair)])
        assert len({name.casefold() for name in safe}) == len(safe)
        places = [name.casefold().rpartition("/") for name in safe[1:]]
        assert [file for *_, file in places] == [file.casefold() for file in pair] * len(folders)
        headers, voxels = ([folder for folder, *_ in places[start::2]] for start in (0, 1))
        assert headers == voxels
        assert len(set(headers)) == len(folders)


def test_work_directories_are_private_and_vanish(tmp_path):
    area = WorkArea(tmp_path / "work")
    with area.directory("ingest") as path:
        assert path.stat().st_mode & 0o777 == 0o700 and path.parent.stat().st_mode & 0o777 == 0o700
        (path / "locked").mkdir()
        (path / "locked" / "file").write_bytes(b"patient")
        (path / "locked").chmod(0o500)
    assert not path.exists()
    with pytest.raises(RuntimeError), area.directory("ingest") as path:
        (path / "file").write_bytes(b"patient")
        raise RuntimeError
    assert not path.exists()
    area.close()
    assert list((tmp_path / "work").iterdir()) == []


def test_what_a_crashed_process_left_behind_is_removed(tmp_path):
    script = f"""
import os
from pathlib import Path
from neuroptra.storage.workdir import WorkArea
with WorkArea(Path({str(tmp_path)!r})).directory("ingest") as path:
    (path / "scan.dcm").write_bytes(b"patient")
    os._exit(9)
"""
    subprocess.run([sys.executable, "-c", script], check=False, cwd=BACKEND_DIR)
    assert len(list(tmp_path.rglob("scan.dcm"))) == 1
    running = WorkArea(tmp_path)
    with running.directory("ingest") as path:
        (path / "mine").write_bytes(b"")
        assert WorkArea(tmp_path).sweep() == 1
        assert (path / "mine").exists()  # the work of a living process is left alone
    assert list(tmp_path.rglob("scan.dcm")) == []


def test_files_that_belong_to_nothing_are_removed_after_a_day(alice, rt):
    """A process that is killed leaves a file without a row, or one that is only half written."""
    case = alice.case()
    assert alice.series(case)
    kept = {key for key, _ in rt.store.list("cases")}
    lost = f"cases/{case}/{new_id()}"
    rt.store.put(lost, [b"no row"])
    draft = rt.settings.local_storage_dir / "cases" / case / f".{new_id()}.0123456789ab"
    draft.write_bytes(b"half")

    assert maintenance.cleanup(rt) == []
    assert {key for key, _ in rt.store.list("cases")} == kept | {lost}  # somebody may be about to use it
    assert draft.exists()
    clock.shift(timedelta(hours=25))
    assert maintenance.cleanup(rt) == []
    assert {key for key, _ in rt.store.list("cases")} == kept
    assert not draft.exists()


def test_blobs_belong_to_their_case(rt, alice, bob):
    """The database itself refuses a file of one case in the row of another."""
    from sqlalchemy.exc import IntegrityError

    first, second = alice.case(), bob.case()
    series = alice.series(first)
    assert series
    with rt.db.read() as db:
        assert db.scalars(select(Blob).where(Blob.case_id == second)).all() == []
    with pytest.raises(IntegrityError), rt.db.write() as db:
        db.add(Blob(id=new_id(), case_id="missing", kind="x", size=1, stored_size=1))
