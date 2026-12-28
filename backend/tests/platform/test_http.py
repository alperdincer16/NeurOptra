"""What holds for every request: headers, limits on bodies, errors and the log."""

from __future__ import annotations

import asyncio
import gzip
import io
import json
import logging
import zlib

import pytest
from fake_imaging import image_file
from sqlalchemy.exc import DataError
from support import EMPTY_PLAN, Browser, plan_with, wire

from neuroptra import engine, logs
from neuroptra.middleware import SECURITY_HEADERS
from neuroptra.services import cases

MB = 1024 * 1024


@pytest.fixture
def lines(settings, monkeypatch):
    """The log as it is written in production, one JSON object per line."""
    root, stream = logging.getLogger(), io.StringIO()
    before = (list(root.handlers), root.level)
    handler = logging.StreamHandler(stream)
    handler.setFormatter(logs.JsonFormatter())
    root.handlers[:] = [handler]
    root.setLevel(logging.INFO)
    monkeypatch.setattr(logging.getLogger("httpx2"), "disabled", True)  # the client of the tests
    yield lambda: [json.loads(line) for line in stream.getvalue().splitlines()]
    root.handlers[:], root.level = before


# --------------------------------------------------------------------------------- headers


def test_every_answer_has_the_security_headers(alice, app):
    case = alice.case()
    answers = [
        alice.get("/health"),
        alice.get(f"/cases/{case}"),
        alice.get("/cases/unknown", 404),
        alice.get("/no-such-page", 404),
        alice.request("PUT", "/health", 405),
        Browser(app).get("/cases", 401),
        alice.post("/cases", {}, 422),
        alice.post("/cases", content=b"x" * 2 * MB, headers={"Content-Type": "application/json"}, status=413),
        alice.post("/cases", {}, 403, headers={"Sec-Fetch-Site": "cross-site"}),
        alice.get("/openapi.json"),
    ]
    for answer in answers:
        for name, value in SECURITY_HEADERS.items():
            assert answer.headers[name] == value, answer.url
        assert answer.headers["strict-transport-security"].startswith("max-age=")
        assert answer.headers["cache-control"] == "private, no-store"
        assert len(answer.headers["x-request-id"]) == 32
        assert "server" not in answer.headers
        if answer.status_code >= 400:
            assert set(answer.json()) >= {"detail", "code"}


def test_request_ids(alice):
    given = "0b1f6a52-6c0e-4c1e-9d55-0a4a2e1c2f3d"
    assert alice.get("/health", headers={"X-Request-ID": given}).headers["x-request-id"] == given
    for wrong in ("short", "x" * 65, "with space and\ttab", "<script>alert(1)</script>"):
        answer = alice.get("/health", headers={"X-Request-ID": wrong})
        assert answer.headers["x-request-id"] != wrong


def test_no_answer_allows_other_websites(alice):
    answer = alice.get("/health", headers={"Origin": "https://evil.example"})
    assert not [name for name in answer.headers if name.startswith("access-control")]
    options = {"Origin": "https://evil.example", "Access-Control-Request-Method": "POST"}
    assert alice.request("OPTIONS", "/cases", headers=options).status_code == 405


# ---------------------------------------------------------------------------------- bodies


def bomb(size: int) -> bytes:
    compressor = zlib.compressobj(9, zlib.DEFLATED, 31)
    parts = [compressor.compress(bytes(MB)) for _ in range(size // MB)]
    return b"".join([*parts, compressor.flush()])


def test_a_small_request_cannot_expand(alice, monkeypatch):
    """200 MB of zeros arrive as 200 KB. Unpacking stops where the limit is."""
    unpacked = 0
    original = zlib.decompressobj

    class Counting:
        def __init__(self, bits):
            self.inner = original(bits)

        def decompress(self, data, limit):
            nonlocal unpacked
            piece = self.inner.decompress(data, limit)
            unpacked += len(piece)
            return piece

        def __getattr__(self, name):
            return getattr(self.inner, name)

    monkeypatch.setattr(zlib, "decompressobj", Counting)
    content = bomb(200 * MB)
    assert len(content) < MB
    headers = {"Content-Type": "application/json", "Content-Encoding": "gzip"}
    refusal = alice.post("/cases", content=content, headers=headers, status=413).json()
    assert refusal["code"] == "payload_too_large" and "1 MB" in refusal["detail"]
    assert 0 < unpacked <= MB + 256 * 1024

    unpacked = 0
    case = alice.case()
    segmentation = alice.segmentation(case, alice.series(case, dims=(30, 30, 30))["id"])
    headers = {"Content-Encoding": "gzip", "X-Base-Version": "1"}
    path, small = f"/segmentations/{segmentation['id']}/mask", bomb(8 * MB)  # 8 KB for 27,000 voxels
    alice.put(path, content=small, headers=headers, status=413)
    assert 0 < unpacked <= 256 * 1024


def test_damaged_compression(alice):
    good = gzip.compress(b"{}")
    headers = {"Content-Type": "application/json", "Content-Encoding": "gzip"}
    for content in (b"not gzip at all", good[:-6], good + b"more", good + good, b""):
        assert alice.post("/cases", content=content, headers=headers).status_code in (400, 422), content


def test_other_encodings_are_refused(alice):
    for encoding in ("br", "deflate", "gzip, gzip", "zstd"):
        headers = {"Content-Type": "application/json", "Content-Encoding": encoding}
        assert alice.post("/cases", content=b"{}", headers=headers, status=415).json()["code"]


def test_the_limit_holds_without_an_announced_length(alice):
    def stream():
        for _ in range(8):
            yield b" " * (MB // 4)

    headers = {"Content-Type": "application/json"}
    alice.post("/cases", content=stream(), headers=headers, status=413)


def test_a_larger_limit_only_for_those_who_may(alice, bob, app):
    """The limit of a mask or a plan is raised after the check of who is asking."""
    case = alice.case()
    plan = alice.plan(case)
    body = json.dumps({"revision": 1, "data": EMPTY_PLAN | {"x": "y" * 3 * MB}})
    headers = {"Content-Type": "application/json"}
    for browser, status in ((Browser(app), 401), (bob, 404), (alice, 200)):
        browser.put(f"/plans/{plan['id']}", content=body, headers=headers, status=status)


def test_names_with_unusual_characters(alice):
    """Every text the database cannot hold is refused, everything else comes back unchanged."""
    for name in ("a\x00b", "\u2028", "\ud800"):
        body = json.dumps({"case_identifier": "1", "name": name}).encode()
        alice.post("/cases", content=body, headers={"Content-Type": "application/json"}, status=422)
    for name in ("Ødegård 🧠 – 頭", "<b>&amp;</b>", "'; DROP TABLE cases; --"):
        case = alice.case(name=name)
        assert alice.get(f"/cases/{case}").json()["name"] == name


def test_the_character_that_postgresql_refuses(alice, bob, app):
    """A NUL is a problem in every text, also in those that are only looked up."""
    nul = "x\0"
    case = alice.case()
    plan, series = alice.plan(case)["id"], alice.series(case)["id"]
    alice.get("/cases/x%00", 404)
    alice.get(f"/plans/{plan}%00/versions/1", 404)
    alice.get("/cases?q=x%00", 422)
    alice.get(f"/cases/{case}/meshes?plan_id=%00", 422)
    alice.patch(f"/cases/{case}", {"reference_series_id": nul}, 422)
    alice.post(f"/cases/{case}/segmentations", {"series_id": nul, "name": "x", "structure": "tumor"}, 422)
    alice.post(f"/cases/{case}/segmentations/auto", {"series_id": series, "structures": [nul]}, 422)
    alice.post(f"/cases/{case}/exports/segmentations", {"segmentation_ids": [nul]}, 422)
    alice.post(f"/cases/{case}/comments", {"body": "Hello", "anchor": {"stage_id": nul}}, 422)
    alice.post(f"/cases/{case}/exports/models", {"items": [{"mesh_version_id": nul}], "format": "stl"}, 422)
    alice.post(f"/plans/{plan}/branch", {"name": "x", "from_stage_id": nul}, 422)
    alice.put(f"/plans/{plan}", {"revision": 1, "data": plan_with({"id": nul})}, 200)
    assert alice.get(f"/plans/{plan}").json()["data"]["stages"][0]["id"] == nul  # it is kept compressed
    alice.post(f"/plans/{plan}/report", {"images": [], "sections": []}, 200)
    alice.put(f"/cases/{case}/workspace", {"note": nul}, 422)
    Browser(app).post("/auth/login", {"email": f"a{nul}@example.org", "password": nul}, 401)
    Browser(app).post("/auth/reset-password", {"token": nul, "password": "correct horse battery"}, 400)


def test_a_value_that_only_the_database_refuses(alice, monkeypatch, lines):
    def broken(*args, **kwargs):
        raise DataError("SELECT 1", {}, ValueError("Mustermann"))

    monkeypatch.setattr(engine, "structures", broken)
    assert alice.get("/system/structures", 422).json()["code"] == "invalid_value"
    assert any("refused a value" in line["message"] for line in lines())
    assert "Mustermann" not in json.dumps(lines())


# ---------------------------------------------------------------------------------- errors


def test_mistakes_in_answers_do_not_bring_names_into_the_log(alice, monkeypatch, lines):
    """What pydantic and FastAPI say about a wrong value contains the value."""
    case = alice.case(name="Mustermann")
    monkeypatch.setattr(engine, "structures", lambda: [{"key": ["Mustermann"]}])
    alice.get("/system/structures", 500)
    wrong = [{"id": case, "name": ["Mustermann"]}]
    monkeypatch.setattr(cases, "present", lambda *args, **kwargs: wrong)
    alice.get(f"/cases/{case}", 500)
    errors = [line for line in lines() if line["level"] == "error"]
    assert len(errors) == 2 and "StructureOut" in errors[0]["traceback"]
    assert "does not match its schema: response.case_identifier (missing)" in errors[1]["traceback"]
    assert "response.name (string_type)" in errors[1]["traceback"]
    assert "Mustermann" not in json.dumps(lines())


def test_an_unexpected_error_reveals_nothing(app, alice, lines, monkeypatch):
    def broken(*args, **kwargs):
        raise RuntimeError("secret detail of the server")

    monkeypatch.setattr(engine, "structures", broken)
    answer = alice.get("/system/structures", 500)
    body = answer.json()
    assert body["code"] == "internal_error" and answer.headers["x-request-id"] in body["detail"]
    assert "secret" not in answer.text and answer.headers["x-content-type-options"] == "nosniff"
    [entry] = [line for line in lines() if line["level"] == "error"]
    assert "secret detail" in entry["traceback"] and entry["request_id"] == answer.headers["x-request-id"]


def test_a_visitor_who_leaves_while_sending_is_no_error(app, alice, lines):
    """A closed window or a lost connection during an upload must not look like a fault."""
    files = {"files": [{"name": "T1.npz", "size": 1000}]}
    upload = alice.post(f"/cases/{alice.case()}/uploads", files, 201).json()
    path = f"/api/uploads/{upload['id']}/files/{upload['files'][0]['id']}/chunks/0"
    request = alice.http.build_request("PUT", path, content=b"x" * 1000)
    headers = {**request.headers, "x-csrf-token": alice.csrf}
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "PUT",
        "scheme": "https",
        "path": path,
        "raw_path": path.encode(),
        "root_path": "",
        "query_string": b"",
        "headers": [(name.lower().encode(), value.encode()) for name, value in headers.items()],
        "client": ("203.0.113.7", 4000),
        "server": ("testserver", 443),
    }
    received = iter([{"type": "http.request", "body": b"x" * 100, "more_body": True}])
    answers = []

    async def receive():
        return next(received, {"type": "http.disconnect"})

    async def send(message):
        answers.append(message)

    asyncio.run(app(scope, receive, send))
    assert answers == []
    assert [line for line in lines() if line["level"] == "error"] == []
    assert lines()[-1]["message"].startswith("PUT /api/uploads/") and lines()[-1]["status"] == 499
    alice.chunk(upload["id"], upload["files"][0]["id"], 0, b"x" * 1000)  # and can be sent again


def test_unknown_methods_and_paths(alice):
    assert alice.get("/cases/", 404).json()["code"] == "not_found"  # no redirect to another address
    refusal = alice.request("DELETE", "/cases", 405)
    assert refusal.json()["code"] == "method_not_allowed" and refusal.headers["allow"]


# ------------------------------------------------------------------------------------- log


def test_the_log_contains_no_patient_data(alice, lines):
    names = ("Mustermann", "Erika", "MRN-778", "geheim")
    case = alice.case(name="Erika Mustermann", case_identifier="MRN-778", tags=["geheim"])
    alice.get("/cases?q=Mustermann&tag=geheim")
    alice.get("/cases/Mustermann", 404)
    alice.get("/Mustermann", 404)
    files = {"Mustermann_Erika/T1.npz": image_file("T1"), "Mustermann_Erika/broken.dcm": b"MRN-778" * 40}
    upload = alice.start_upload(case, files)
    alice.post(f"/uploads/{upload['id']}/complete", status=202)
    alice.patch(f"/cases/{case}", {"description": "Mustermann", "pathology": 7}, 422)
    alice.post("/auth/login", {"email": "erika@mustermann.example", "password": "geheim"}, 401)
    [series] = alice.get(f"/cases/{case}/series").json()
    segmentation = alice.segmentation(case, series["id"], name="Mustermann")
    alice.put(f"/segmentations/{segmentation['id']}/mask", content=wire(b"")[:0] or b"Erika", status=422)
    text = json.dumps(lines(), ensure_ascii=False).lower()
    assert "/api/cases/{case_id}" in text and "(no route)" in text
    for name in names:
        assert name.lower() not in text

    entry = lines()[0]
    assert entry["message"] == "POST /api/cases" and entry["status"] == 201 and entry["ms"] >= 0
    assert entry["user_id"] == alice.user["id"] and len(entry["request_id"]) == 32


def test_file_names_are_removed_from_tracebacks(alice, lines, monkeypatch):
    def crash(paths, *_):
        raise OSError(f"cannot read {paths[0]}")

    monkeypatch.setitem(engine.overrides, "imaging.ingest:ingest_files", crash)
    case = alice.case()
    job = alice.upload(case, {"Mustermann^Erika.dcm": b"content"}, status="failed")
    assert "Mustermann" not in job["error"]
    errors = [line for line in lines() if "traceback" in line]
    assert errors and all("Mustermann" not in json.dumps(line) for line in lines())
    assert "[file]" in errors[0]["traceback"] and errors[0]["job_id"] == job["id"]
