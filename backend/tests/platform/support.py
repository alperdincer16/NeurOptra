"""What the tests of the platform use to talk to it."""

from __future__ import annotations

import gzip
import hashlib
import json
import os
from datetime import timedelta
from typing import Any
from urllib.parse import parse_qs, urlsplit

import numpy as np
import pyotp
from fake_imaging import DIMS, cuboid, image_file
from httpx2 import Response
from sqlalchemy import select, text
from starlette.testclient import TestClient

from neuroptra import clock
from neuroptra.config import Settings, generate_master_key, generate_secret_key, load_settings
from neuroptra.db import new_id
from neuroptra.meshing.codec import encode_npmg
from neuroptra.models import Institution, OutboxEmail, User
from neuroptra.runtime import Runtime
from neuroptra.schemas.plans import PlanIn
from neuroptra.services.plans import STAGE_LISTS

POSTGRES = os.environ.get("NEUROPTRA_TEST_DATABASE_URL")
SECRETS = {"secret_key": generate_secret_key(), "master_key": generate_master_key()}
PASSWORD = "correct horse battery staple"
EMPTY_PLAN = {"schema": 1, "stages": [], "active_stage_id": None, "viewpoints": [], "critical_mesh_ids": []}


def test_settings(database_url: str, directory, **values) -> Settings:
    return load_settings(
        **{
            "env": "test",
            "var_dir": directory / "var",
            "database_url": database_url,
            "public_url": "https://testserver",
            "job_backend": "inline",
            "auth_floor_ms": 0,
            "argon2_time_cost": 1,
            "argon2_memory_kib": 8,
            "argon2_parallelism": 1,
            "log_level": "WARNING",
            **SECRETS,
            **values,
        }
    )


test_settings.__test__ = False  # not a test, whatever its name says


class Browser:
    """One person's browser: keeps the cookie and sends the CSRF token, like the real client."""

    def __init__(self, app: Any) -> None:
        self.http = TestClient(app, base_url="https://testserver", client=("203.0.113.7", 4000))
        self.csrf: str | None = None
        self.user: dict[str, Any] = {}

    def request(self, method: str, path: str, status: int | None = None, **options: Any) -> Response:
        """``status`` is the answer the test needs; anything else is an error that shows the reason."""
        headers = dict(options.pop("headers", None) or {})
        if self.csrf and method not in ("GET", "HEAD"):
            headers.setdefault("X-CSRF-Token", self.csrf)
        response = self.http.request(method, f"/api{path}", headers=headers, **options)
        if status is not None and response.status_code != status:
            raise AssertionError(
                f"{method} {path} answered {response.status_code} instead of {status}: {response.text[:800]}"
            )
        return response

    def get(self, path: str, status: int | None = 200, **options: Any) -> Response:
        return self.request("GET", path, status, **options)

    def post(self, path: str, body: Any = None, status: int | None = None, **options: Any) -> Response:
        if "content" not in options and "files" not in options:
            options["json"] = {} if body is None else body
        return self.request("POST", path, status, **options)

    def put(self, path: str, body: Any = None, status: int | None = None, **options: Any) -> Response:
        if body is not None:
            options["json"] = body
        return self.request("PUT", path, status, **options)

    def patch(self, path: str, body: Any, status: int | None = 200, **options: Any) -> Response:
        return self.request("PATCH", path, status, json=body, **options)

    def delete(self, path: str, status: int | None = 204, **options: Any) -> Response:
        return self.request("DELETE", path, status, **options)

    # ------------------------------------------------------------------------ signing in

    def sign_in(self, email: str, password: str = PASSWORD) -> dict[str, Any]:
        state = self.post("/auth/login", {"email": email, "password": password}, 200).json()
        self.take(state)
        return state

    def take(self, state: dict[str, Any]) -> None:
        self.csrf, self.user = state["csrf_token"], state["user"] or {}

    # ------------------------------------------------------------------------------ cases

    def case(self, **values: Any) -> str:
        body = {"case_identifier": "C-1", "name": "A case", "contains_phi": False} | values
        return self.post("/cases", body, 201).json()["id"]

    def start_upload(self, case_id: str, files: dict[str, bytes], **options: Any) -> dict[str, Any]:
        """Sends every chunk but does not complete the upload."""
        listed = [{"name": name, "size": len(content)} for name, content in files.items()]
        upload = self.post(f"/cases/{case_id}/uploads", {"files": listed, "options": options}, 201).json()
        size = upload["chunk_size"]
        for file, content in zip(upload["files"], files.values(), strict=True):
            for index in range(file["chunks"]):
                self.chunk(upload["id"], file["id"], index, content[index * size : (index + 1) * size])
        return upload

    def chunk(self, upload_id: str, file_id: str, index: int, content: bytes, status: int = 204) -> Response:
        return self.put(
            f"/uploads/{upload_id}/files/{file_id}/chunks/{index}",
            content=content,
            status=status,
            headers={"X-Chunk-SHA256": hashlib.sha256(content).hexdigest()},
        )

    def job(self, job: dict[str, Any], status: str = "done") -> dict[str, Any]:
        """The state of a job now. Jobs run inside the request that starts them."""
        found = self.get(f"/jobs/{job['id']}").json()
        assert found["status"] == status, found
        return found

    def upload(self, case_id: str, files: dict[str, bytes], status: str = "done", **options: Any) -> dict:
        upload = self.start_upload(case_id, files, **options)
        return self.job(self.post(f"/uploads/{upload['id']}/complete", status=202).json(), status)

    def series(self, case_id: str, sequence: str = "T1", **options: Any) -> dict[str, Any]:
        """Adds one series. A different ``seed`` gives different voxels."""
        job = self.upload(case_id, {f"{sequence}.npz": image_file(sequence, **options)})
        return self.get(f"/series/{job['result']['series_ids'][0]}").json()

    def segmentation(self, case_id: str, series_id: str, **values: Any) -> dict[str, Any]:
        body = {"series_id": series_id, "structure": "tumor", "name": "Tumor"} | values
        return self.post(f"/cases/{case_id}/segmentations", body, 201).json()

    def draw(self, segmentation: dict[str, Any], mask: Any, status: int = 200, **headers: str) -> Response:
        """Saves a mask, compressed like the workstation does."""
        return self.put(
            f"/segmentations/{segmentation['id']}/mask",
            content=gzip.compress(wire(mask)),
            status=status,
            headers={"Content-Encoding": "gzip", "X-Base-Version": str(segmentation["version"])} | headers,
        )

    def mesh(self, case_id: str, geometry: Any = None, status: int = 201, **meta: Any) -> dict[str, Any]:
        meta = {"name": "Model", "structure": "tumor", "origin": "imported", "color": "#c05050"} | meta
        return self.post(f"/cases/{case_id}/meshes", files=form(meta, geometry), status=status).json()

    def mesh_version(self, mesh: dict[str, Any], geometry: Any, status: int = 201, **meta: Any) -> dict:
        parent = mesh["original_version"]["id"]
        meta = {"kind": "edited", "label": "Step", "parent_version_id": parent} | meta
        if meta["kind"] == "simulated" and mesh.get("plan_id") is None:
            # As the workstation does, for a step that took a reconstructed structure in its own size
            own = [mesh["id"]] if "tumor" in mesh.get("structure", "") else []
            meta = {"tissue": {"scale": 1, "tumors": own, "other": False}} | meta
        return self.post(f"/meshes/{mesh['id']}/versions", files=form(meta, geometry), status=status).json()

    def plan(self, case_id: str, data: dict[str, Any] | None = None, **values: Any) -> dict[str, Any]:
        body = {"name": "Plan A", "data": data or EMPTY_PLAN} | values
        return self.post(f"/cases/{case_id}/plans", body, 201).json()

    def share(self, case_id: str, other: Browser, permission: str = "view", **values: Any) -> dict:
        body = {"email": other.user["email"], "permission": permission} | values
        return self.post(f"/cases/{case_id}/shares", body, 201).json()

    def audit(self, case_id: str) -> list[str]:
        """The actions recorded for a case, oldest first."""
        return [entry["action"] for entry in self.get(f"/cases/{case_id}/audit").json()["items"]][::-1]


def wire(array: Any) -> bytes:
    return np.asarray(array).tobytes(order="F")


def form(meta: dict[str, Any], geometry: Any = None) -> dict[str, Any]:
    raw = geometry if isinstance(geometry, bytes) else encode_npmg(geometry or cuboid())
    return {
        "meta": (None, json.dumps(meta)),
        "geometry": ("geometry.npmg.gz", gzip.compress(raw), "application/gzip"),
    }


def empty_mask() -> np.ndarray:
    return np.zeros(DIMS, dtype=np.uint8)


class World:
    """Creates people directly in the database and signs them in through the API."""

    def __init__(self, app: Any, rt: Runtime) -> None:
        self.app = app
        self.rt = rt
        self._hash = rt.passwords.hash(PASSWORD)

    def institution(self, **values: Any) -> str:
        with self.rt.db.write() as db:
            institution = Institution(id=new_id(), name=values.pop("name", "Test Hospital"), **values)
            db.add(institution)
        return institution.id

    def user(self, name: str, *, institution: str | None = None, role: str = "surgeon", **values: Any) -> str:
        with self.rt.db.write() as db:
            user = User(
                id=new_id(),
                email=f"{name}@example.org",
                full_name=f"Dr. {name.title()}",
                role=role,
                institution_id=institution,
                password_hash=self._hash,
                email_verified_at=clock.utcnow(),
                **values,
            )
            db.add(user)
        return user.id

    def person(self, name: str, **values: Any) -> Browser:
        """A new person who is signed in."""
        self.user(name, **values)
        browser = Browser(self.app)
        browser.sign_in(f"{name}@example.org")
        return browser

    def anonymous(self) -> Browser:
        return Browser(self.app)

    def outbox(self) -> list[OutboxEmail]:
        """Newest first."""
        with self.rt.db.read() as db:
            return list(db.scalars(select(OutboxEmail).order_by(OutboxEmail.created_at.desc())))


def token_of(link: str) -> str:
    return parse_qs(urlsplit(link).query)["token"][0]


def code_of(secret: str, steps: int = 0) -> str:
    return pyotp.TOTP(secret).at(int(clock.timestamp()) + 30 * steps)


def next_step() -> None:
    """A code works once, so the next sign-in needs the next one."""
    clock.shift(timedelta(seconds=30))


def turn_on_mfa(browser: Browser) -> tuple[str, list[str]]:
    secret = browser.post("/account/mfa/setup", {"password": PASSWORD}, 200).json()["secret"]
    answer = browser.post("/account/mfa/confirm", {"code": code_of(secret)}, 200).json()
    browser.take(answer["auth"])
    next_step()
    return secret, answer["recovery_codes"]


def tamper(rt: Runtime, statement: str, **values: Any) -> None:
    """What somebody with full access to the database could do."""
    with rt.db.write() as db:
        if rt.db.is_sqlite:
            for name in db.scalars(text("SELECT name FROM sqlite_master WHERE type = 'trigger'")).all():
                db.execute(text(f"DROP TRIGGER {name}"))
        else:
            db.execute(text("SET LOCAL session_replication_role = replica"))
        assert db.execute(text(statement), values).rowcount == 1


# What the server needs in every entry of a stage, for tests that are about something else
_ENTRIES: dict[str, dict[str, Any]] = {
    "objects": {"visible": True, "opacity": 1, "color": "#c05050", "transform": [*([1, 0, 0, 0, 0] * 3), 1]},
    "operations": {"params": {}, "changes": [], "metrics": []},
    "measurements": {"points": [], "value": 1, "mesh_version_ids": [], "created_at": "2026-01-01"},
    "trajectories": {"name": "Path", "color": "#f2c14e", "points": [[0, 0, 60], [0, 0, 0]], "corridor": {}},
}


def plan_with(*stages: dict[str, Any], **values: Any) -> dict[str, Any]:
    """A plan with these stages. Lists that they leave out are empty, and their entries are made complete."""

    def whole(stage: dict[str, Any]) -> dict[str, Any]:
        return stage | {
            name: [_ENTRIES.get(name, {}) | entry for entry in stage.get(name, [])] for name in STAGE_LISTS
        }

    first = stages[0]["id"] if stages else None
    data = EMPTY_PLAN | {"stages": [whole(stage) for stage in stages], "active_stage_id": first}
    PlanIn.model_validate({"name": "x", "data": data | values})  # a mistake in a test, not in the API
    return data | values
