"""Jobs: progress, cancellation, honest failures, and recovery after a crash."""

from __future__ import annotations

import logging
import threading
import time
from datetime import timedelta

import fake_imaging
import pytest
from fake_imaging import image_file
from sqlalchemy import func, select
from support import test_settings

from neuroptra import clock, engine
from neuroptra.imaging.types import ImagingError
from neuroptra.jobs import execution, maintenance
from neuroptra.models import Blob, Job, Series
from neuroptra.runtime import Runtime
from neuroptra.services import images

INGEST = "imaging.ingest:ingest_files"


def waiting_job(browser, rt, monkeypatch, case: str, files: dict | None = None) -> dict:
    """A job that was queued but that no process has started yet."""
    upload = browser.start_upload(case, files or {"a.npz": image_file()})
    with monkeypatch.context() as patch:
        patch.setattr(rt.runner.backend, "dispatch", lambda job_id: None)
        return browser.post(f"/uploads/{upload['id']}/complete", status=202).json() | {"upload": upload["id"]}


def counts(rt) -> tuple[int, int]:
    with rt.db.read() as db:
        rows = db.scalar(select(func.count()).select_from(Blob)) or 0
        series = db.scalar(select(func.count()).select_from(Series)) or 0
    files = [path for path in rt.settings.local_storage_dir.rglob("cases/*/*") if path.is_file()]
    assert len(files) == rows
    return series, rows


def until(condition, seconds: float = 10):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if result := condition():
            return result
        time.sleep(0.02)
    raise AssertionError("this did not happen in time")


# ----------------------------------------------------------------------------------- failures


def test_an_unexpected_error_is_not_shown_but_logged(alice, rt, caplog):
    case = alice.case()
    upload = alice.start_upload(case, {"Mustermann.npz": image_file(), "Erika.crash": b"x"})
    with caplog.at_level(logging.INFO):
        job = alice.job(alice.post(f"/uploads/{upload['id']}/complete", status=202).json(), "failed")
    assert "unexpected problem" in job["error"] and job["id"] in job["error"]
    assert "Erika" not in job["error"] and "cannot read" not in job["error"]
    record = next(record for record in caplog.records if record.exc_info)
    assert record.exc_info[0] is RuntimeError
    # Nothing is half-visible, and the files are still there for another attempt
    assert alice.get(f"/cases/{case}/series").json() == []
    state = alice.get(f"/cases/{case}").json()
    assert state["processing_status"] == "error" and state["counts"]["series"] == 0
    assert counts(rt) == (0, 2)
    engine.overrides[INGEST] = lambda files, *rest: fake_imaging.ingest_files(files[:1], *rest)
    again = alice.job(alice.post(f"/uploads/{upload['id']}/complete", status=202).json())
    assert again["id"] != job["id"] and len(again["result"]["series_ids"]) == 1
    assert alice.get(f"/cases/{case}").json()["processing_status"] == "ready"


def test_a_problem_of_the_data_is_explained(alice, rt):
    case = alice.case()
    job = alice.upload(case, {"a.npz": image_file(), "b.refuse": b"x"}, "failed")
    assert job["error"] == "The study is damaged." and job["result"] is None
    assert counts(rt) == (0, 0)  # trying again would not help, so nothing is kept
    job = alice.upload(case, {"a.txt": b"x", "b.txt": b"x"}, "failed")
    assert job["error"] == "None of the files could be imported. This is not an image."
    assert [item["file"] for item in job["result"]["rejected"]] == ["2 files of type .txt"]  # de-identified


@pytest.mark.parametrize(
    ("problem", "message"),
    [
        (MemoryError(), "not have enough memory"),
        (OSError(12, "Cannot allocate memory"), "not have enough memory"),
        (OSError(28, "No space left on device"), "disk of the server is full"),
        (ImagingError("x", "The slices are missing."), "The slices are missing."),
        (KeyError("PatientName"), "unexpected problem"),
    ],
)
def test_messages_say_what_to_do(alice, problem, message):
    def fail(*_):
        raise problem

    engine.overrides[INGEST] = fail
    job = alice.upload(alice.case(), {"a.npz": image_file()}, "failed")
    assert message in job["error"] and "PatientName" not in job["error"]


def test_a_failure_while_publishing_leaves_nothing(alice, rt, monkeypatch):
    from neuroptra.services import placement

    def fail(*_):
        raise RuntimeError("the database is gone")

    case = alice.case()
    monkeypatch.setattr(placement.Placement, "place_new", fail)
    alice.upload(case, {"a.npz": image_file()}, "failed")
    assert counts(rt) == (0, 1)  # the uploaded chunk
    assert alice.get(f"/cases/{case}").json()["reference_series_id"] is None


# ------------------------------------------------------------------------------- cancellation


def test_cancelling_a_waiting_job(alice, rt, monkeypatch):
    job = waiting_job(alice, rt, monkeypatch, alice.case())
    assert job["status"] == "queued" and job["progress"] == 0
    assert alice.post(f"/jobs/{job['id']}/cancel", status=202).json()["status"] == "cancelled"
    execution.execute(rt, job["id"])  # its message may still arrive
    alice.job(job, "cancelled")
    assert counts(rt) == (0, 0)
    assert alice.get(f"/uploads/{job['upload']}").json()["status"] == "aborted"
    assert alice.post(f"/jobs/{job['id']}/cancel", status=202).json()["status"] == "cancelled"


@pytest.fixture
def threads(app, world, database_url, tmp_path):
    """The application with jobs in threads and a library that waits for the test."""
    runtime = Runtime(
        test_settings(
            database_url,
            tmp_path,
            job_backend="thread",
            job_heartbeat_seconds=0.05,
            job_stale_seconds=0.5,
        )
    )
    app.state.runtime = runtime
    yield runtime
    runtime.close()


class Gate:
    """Replaces the library: starts, reports and waits until the test lets it go on."""

    def __init__(self) -> None:
        self.started, self.open, self.calls = threading.Event(), threading.Event(), 0
        engine.overrides[INGEST] = self

    def __call__(self, files, options, references, workdir, progress):
        self.calls += 1
        self.started.set()
        while not self.open.wait(0.01):
            progress.report(0.4, "Looking at the images")
        return fake_imaging.ingest_files(files, options, references, workdir, progress)


def begin(browser, case: str) -> dict:
    upload = browser.start_upload(case, {"a.npz": image_file()})
    return browser.post(f"/uploads/{upload['id']}/complete", status=202).json()


def status(browser, job: dict, wanted: str):
    return until(lambda: (found := browser.get(f"/jobs/{job['id']}").json())["status"] == wanted and found)


def test_progress_and_cancelling_a_running_job(alice, threads):
    gate, case = Gate(), alice.case()
    job = begin(alice, case)
    assert job["status"] in ("queued", "running")
    until(lambda: alice.get(f"/jobs/{job['id']}").json()["stage"] == "Looking at the images")
    seen = alice.get(f"/jobs/{job['id']}").json()
    assert seen["status"] == "running" and 0.3 < seen["progress"] < 0.5
    assert alice.get(f"/cases/{case}").json()["processing_status"] == "processing"
    asked = alice.post(f"/jobs/{job['id']}/cancel", status=202).json()
    assert asked["status"] == "running" and asked["stage"] == "Stopping"
    status(alice, job, "cancelled")
    assert not gate.open.is_set()
    assert counts(threads) == (0, 0)
    assert list(threads.settings.private_work_dir.rglob("a.npz")) == []


def test_jobs_run_in_threads(alice, threads):
    jobs = [begin(alice, alice.case()) for _ in range(6)]
    results = [status(alice, job, "done")["result"] for job in jobs]
    assert len({result["series_ids"][0] for result in results}) == 6


class Panic(BaseException):
    """How a decoder written in Rust says that it has failed: no Exception catches it."""


def test_a_library_that_panics_takes_only_its_own_job_with_it(alice, threads, monkeypatch):
    def panics(*_):
        raise Panic("index out of bounds")

    with monkeypatch.context() as patch:
        patch.setitem(engine.overrides, INGEST, panics)
        for job in [begin(alice, alice.case()) for _ in range(threads.settings.job_threads + 1)]:
            ended = status(alice, job, "failed")
            assert "unexpected problem" in ended["error"] and "bounds" not in ended["error"]
    status(alice, begin(alice, alice.case()), "done")  # the threads are still there


def test_a_process_that_has_to_end_does_not_blame_its_job(alice, rt, monkeypatch):
    def ends(*_):
        raise SystemExit(1)

    job = waiting_job(alice, rt, monkeypatch, alice.case())
    with monkeypatch.context() as patch, pytest.raises(SystemExit):
        patch.setitem(engine.overrides, INGEST, ends)
        execution.execute(rt, job["id"])
    assert alice.get(f"/jobs/{job['id']}").json()["status"] == "running"  # until the recovery finds it


def test_deleting_a_case_stops_its_jobs(alice, threads):
    gate, case = Gate(), alice.case()
    begin(alice, case)
    assert gate.started.wait(5)
    alice.delete(f"/cases/{case}", params={"confirm": "C-1"})
    until(lambda: not any(thread.name == "heartbeat" for thread in threading.enumerate()))
    assert counts(threads) == (0, 0)
    assert not gate.open.is_set()


def test_a_stopping_server_gives_its_jobs_back(alice, threads, app, database_url, tmp_path):
    """Running and waiting ones. The next process takes them as soon as it starts."""
    gate = Gate()
    jobs = [begin(alice, alice.case()) for _ in range(threads.settings.job_threads + 2)]
    until(lambda: gate.calls == threads.settings.job_threads)
    threads.close()
    with threads.db.read() as db:
        rows = [db.get_one(Job, job["id"]) for job in jobs]
        assert {(row.status, row.worker, row.attempts) for row in rows} == {("queued", None, 0)}
    gate.open.set()
    successor = Runtime(test_settings(database_url, tmp_path, job_backend="thread"))
    app.state.runtime = successor
    assert maintenance.recover(successor) == len(jobs)
    for job in jobs:
        status(alice, job, "done")
    successor.close()


def test_a_job_that_takes_too_long_is_stopped(alice, app, database_url, tmp_path):
    runtime = Runtime(test_settings(database_url, tmp_path, job_max_minutes=0.002))
    app.state.runtime = runtime
    Gate()
    job = alice.upload(alice.case(), {"a.npz": image_file()}, "failed")
    assert "longer than the limit of 0.002 minutes" in job["error"]
    runtime.close()


# ------------------------------------------------------------------------------------ recovery


def abandon(rt, job: dict) -> None:
    """What the database looks like after the process of a running job was killed."""
    with rt.db.write() as db:
        row = db.get_one(Job, job["id"])
        row.status, row.worker, row.attempts = "running", "dead-process", row.attempts + 1
        row.heartbeat_at = clock.utcnow() - timedelta(minutes=5)


def test_a_job_of_a_dead_process_is_started_again(alice, rt, monkeypatch):
    job = waiting_job(alice, rt, monkeypatch, alice.case())
    abandon(rt, job)
    assert maintenance.recover(rt) == 1
    done = alice.job(job)
    assert len(done["result"]["series_ids"]) == 1
    assert maintenance.recover(rt) == 0


def test_a_job_that_kills_its_process_is_given_up(alice, rt, monkeypatch):
    case = alice.case()
    job = waiting_job(alice, rt, monkeypatch, case)
    with rt.db.write() as db:
        db.get_one(Job, job["id"]).attempts = 1
    abandon(rt, job)
    assert maintenance.recover(rt) == 0
    failed = alice.job(job, "failed")
    assert "interrupted 2 times" in failed["error"] and "smaller image" in failed["error"]
    # The upload is still complete, so it can be tried once more without sending it again
    alice.job(alice.post(f"/uploads/{job['upload']}/complete", status=202).json())


def test_a_cancelled_job_of_a_dead_process_stays_cancelled(alice, rt, monkeypatch):
    job = waiting_job(alice, rt, monkeypatch, alice.case())
    abandon(rt, job)
    alice.post(f"/jobs/{job['id']}/cancel", status=202)
    assert maintenance.recover(rt) == 0
    alice.job(job, "cancelled")
    assert counts(rt) == (0, 0)


def test_living_jobs_are_left_alone(alice, rt, monkeypatch):
    job = waiting_job(alice, rt, monkeypatch, alice.case())
    abandon(rt, job)
    with rt.db.write() as db:
        db.get_one(Job, job["id"]).heartbeat_at = clock.utcnow()
    assert maintenance.recover(rt) == 0
    alice.job(job, "running")


def test_cancelling_while_files_are_written(alice, rt, monkeypatch):
    """A large image takes a while to encrypt, and nothing reports a progress meanwhile."""
    job = waiting_job(alice, rt, monkeypatch, alice.case())
    before = counts(rt)
    monkeypatch.setattr(execution, "LOOK_INTERVAL", 0)
    store, pieces = images.store, []

    def cancelled_meanwhile(vault, volume, **options):
        look = vault.checkpoint

        def checkpoint() -> None:
            pieces.append(1)
            if len(pieces) == 3:
                alice.post(f"/jobs/{job['id']}/cancel", status=202)
            look()

        vault.checkpoint = checkpoint
        return store(vault, volume, **options)

    monkeypatch.setattr(images, "store", cancelled_meanwhile)
    execution.execute(rt, job["id"])
    alice.job(job, "cancelled")
    assert len(pieces) == 3
    assert before[0] == 0 and counts(rt) == (0, 0)


def test_a_broker_that_is_away(alice, rt, monkeypatch, caplog):
    """The request succeeds, and the job starts within a minute after the broker is back."""

    def broken(job_id):
        raise ConnectionError("redis is away")

    upload = alice.start_upload(alice.case(), {"a.npz": image_file()})
    with monkeypatch.context() as patch:
        patch.setattr(rt.runner.backend, "volatile", False)
        patch.setattr(rt.runner.backend, "dispatch", broken)
        job = alice.post(f"/uploads/{upload['id']}/complete", status=202).json()
        assert job["status"] == "queued" and "could not be handed" in caplog.text
        for _ in range(2):  # still away
            assert maintenance.recover(rt) == 1
            alice.job(job, "queued")
        patch.undo()
        patch.setattr(rt.runner.backend, "volatile", False)
        assert maintenance.recover(rt) == 1
    alice.job(job)
    assert maintenance.recover(rt) == 0


def test_a_lost_message_is_sent_again(alice, rt, monkeypatch):
    monkeypatch.setattr(rt.runner.backend, "volatile", False)
    job = waiting_job(alice, rt, monkeypatch, alice.case())
    clock.shift(timedelta(minutes=9))
    assert maintenance.recover(rt) == 0  # it may still be waiting behind others
    clock.shift(timedelta(minutes=2))
    assert maintenance.recover(rt) == 1
    alice.job(job)


def test_a_job_runs_only_once(alice, rt, monkeypatch):
    calls = []

    def counted(*arguments):
        calls.append(1)
        return fake_imaging.ingest_files(*arguments)

    engine.overrides[INGEST] = counted
    job = waiting_job(alice, rt, monkeypatch, alice.case())
    workers = [threading.Thread(target=execution.execute, args=(rt, job["id"])) for _ in range(4)]
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join()
    execution.execute(rt, job["id"])
    assert calls == [1] and counts(rt)[0] == 1
    alice.job(job)


def test_a_process_that_lost_its_job_publishes_nothing(alice, rt, monkeypatch):
    """It was believed dead, another process took over, and then it woke up again."""
    case = alice.case()
    job = waiting_job(alice, rt, monkeypatch, case)

    def slow(*arguments):
        with rt.db.write() as db:
            row = db.get_one(Job, job["id"])
            row.worker = "the other process"
        return fake_imaging.ingest_files(*arguments)

    engine.overrides[INGEST] = slow
    execution.execute(rt, job["id"])
    alice.job(job, "running")  # the other process is still at it
    assert counts(rt) == (0, 1)
    assert alice.get(f"/cases/{case}/series").json() == []


def test_progress_is_written_at_a_bounded_rate(alice, rt, monkeypatch):
    writes = []
    beat = execution.JobProgress.beat
    monkeypatch.setattr(execution.JobProgress, "beat", lambda self: writes.append(1) or beat(self))

    def chatty(files, options, references, workdir, progress):
        for step in range(5000):
            progress.report(step / 5000, "Working")
        return fake_imaging.ingest_files(files, options, references, workdir, progress)

    engine.overrides[INGEST] = chatty
    started = time.monotonic()
    alice.upload(alice.case(), {"a.npz": image_file()})
    assert len(writes) <= 3 + (time.monotonic() - started) / execution.WRITE_INTERVAL


def test_the_last_report_is_shown_and_never_goes_backwards(alice, threads):
    """Also when it came right after another one and a long computation follows."""
    stop = threading.Event()

    def odd(files, options, references, workdir, progress):
        for fraction in (0.5, -3, 99, 0.1):
            progress.report(fraction, f"Step {fraction}")
        stop.wait(10)
        return fake_imaging.ingest_files(files, options, references, workdir, progress)

    engine.overrides[INGEST] = odd
    job = begin(alice, alice.case())
    seen = until(lambda: (found := alice.get(f"/jobs/{job['id']}").json())["stage"] == "Step 0.1" and found)
    assert 0.7 < seen["progress"] <= 1
    stop.set()
    status(alice, job, "done")
