"""What the second review found about archived cases, deleting, retention, copies and sharing."""

from __future__ import annotations

import gzip
import io
from collections.abc import Callable
from datetime import datetime, timedelta
from threading import Barrier, Thread
from typing import Any

import fake_imaging
import pytest
from fake_imaging import box, cuboid, image_file
from PIL import Image
from sqlalchemy import select, update
from support import EMPTY_PLAN, Browser, form, plan_with, tamper, test_settings, wire
from test_access import Scene, about_cases, ask
from test_review_security import invite, join

from neuroptra import clock, deps, engine
from neuroptra.config import Settings
from neuroptra.db import Base
from neuroptra.jobs import execution, maintenance
from neuroptra.mailer import Messages
from neuroptra.models import Blob, Case, CaseKey, MeshVersion, PlanVersion
from neuroptra.runtime import Runtime
from neuroptra.services import cases, plans, removal, sharing

CASE = "/api/cases/{case_id}"
# Needs the right to edit and stays possible in an archived case: it adds nothing and frees storage
CANCEL_UPLOAD = ("DELETE", "/api/uploads/{upload_id}")


def picture(color: str = "red", size: int = 16) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", (size, size), color).save(out, "PNG")
    return out.getvalue()


def stage(name: str, *versions: dict[str, Any]) -> dict[str, Any]:
    """A step of a plan that shows these versions of models."""
    shown = [{"mesh_id": item["mesh_id"], "version_id": item["id"], "visible": True} for item in versions]
    return {"id": name, "name": name, "objects": shown}


def files_of(rt: Runtime) -> set[str]:
    return {key for key, _ in rt.store.list("cases")}


def rows_of(rt: Runtime) -> dict[str, list[str]]:
    """The whole database, except what says that somebody is signed in."""
    with rt.db.read() as db:
        return {
            table.name: sorted(str(row) for row in db.execute(select(table)))
            for table in Base.metadata.sorted_tables
            if table.name != "sessions"
        }


# ------------------------------------------ archived cases (collaboration-1, plans-server-2)


class ArchiveScene(Scene):
    """The scene of the access tests, with a colleague who may edit and with earlier versions."""

    def __init__(self, world) -> None:
        super().__init__(world)
        self.editor = world.person("editor")
        self.owner.share(self.case, self.editor, "edit")
        self.owner.put(self.url("/plans/{plan_id}"), {"revision": 1, "data": plan_with(stage("a"))}, 200)
        self.owner.draw(self.read("/segmentations/{segmentation_id}"), box(stop=(5, 5, 4)))
        self.owner.patch(self.url("/cases/{case_id}"), {"name": "The final record"})

    @property
    def case(self) -> str:
        return self.ids["case_id"]

    def read(self, path: str) -> Any:
        return self.owner.get(self.url(path)).json()

    def requests(self) -> dict[tuple[str, str], Callable[[], dict[str, Any]]]:
        """For every route that needs the right to edit and changes something, a request that the
        server would carry out. In an order in which one does not take away what the next one needs."""
        first, moving = self.ids["series_id"], next(
            item["id"]
            for item in self.read(f"{CASE}/series")
            if item["id"] != self.ids["series_id"]
        )  # fmt: skip
        chunk = self.read("/uploads/{upload_id}")["files"][0]["size"] * b"x"
        color = "#c05050"
        mask = {"content": gzip.compress(wire(box(stop=(4, 5, 4)))), "headers": {"Content-Encoding": "gzip"}}

        def new_mask() -> dict[str, Any]:
            headers = mask["headers"] | {
                "X-Base-Version": str(self.read("/segmentations/{segmentation_id}")["version"])
            }
            return mask | {"headers": headers}

        def new_version() -> dict[str, Any]:
            parent = self.read("/meshes/{mesh_id}")["original_version"]["id"]
            meta = {"kind": "edited", "label": "Late", "parent_version_id": parent}
            return {"files": form(meta, cuboid(high=(5, 5, 5)))}

        def new_revision() -> dict[str, Any]:
            data = plan_with(stage("a"), stage("b"))
            return {"json": {"revision": self.read("/plans/{plan_id}")["revision"], "data": data}}

        def json(**values: Any) -> Callable[[], dict[str, Any]]:
            return lambda: {"json": values}

        def simply() -> dict[str, Any]:
            return {}

        model = form({"name": "Late", "structure": "tumor", "origin": "imported", "color": color})
        return {
            ("PATCH", CASE): json(name="Renamed"),
            ("PUT", f"{CASE}/thumbnail"): lambda: {"content": picture()},
            ("POST", f"{CASE}/uploads"): json(files=[{"name": "late.npz", "size": 5}]),
            ("PUT", "/api/uploads/{upload_id}/files/{file_id}/chunks/{index}"): lambda: {"content": chunk},
            ("POST", "/api/uploads/{upload_id}/complete"): simply,
            ("POST", "/api/jobs/{job_id}/cancel"): simply,
            ("PATCH", "/api/series/{series_id}"): json(description="Late"),
            ("POST", "/api/series/{series_id}/register"): lambda: {
                "url": f"/series/{moving}/register",
                "json": {"fixed_series_id": first, "mode": "rigid"},
            },
            ("PATCH", "/api/registrations/{registration_id}"): json(status="accepted"),
            ("POST", f"{CASE}/segmentations/auto"): json(series_id=first, structures=["tumor"]),
            ("POST", f"{CASE}/segmentations"): json(series_id=first, structure="tumor", name="Late"),
            ("PATCH", "/api/segmentations/{segmentation_id}"): json(name="Late"),
            ("PUT", "/api/segmentations/{segmentation_id}/mask"): new_mask,
            ("POST", "/api/segmentations/{segmentation_id}/revert"): json(version=1),
            ("POST", "/api/segmentations/{segmentation_id}/duplicate"): simply,
            ("POST", "/api/segmentations/{segmentation_id}/mesh"): json(),
            ("POST", f"{CASE}/meshes"): lambda: {"files": model},
            ("PATCH", "/api/meshes/{mesh_id}"): json(name="Late"),
            ("POST", "/api/meshes/{mesh_id}/versions"): new_version,
            ("POST", "/api/meshes/{mesh_id}/restore"): lambda: {
                "json": {"version_id": self.read("/meshes/{mesh_id}")["original_version"]["id"]}
            },
            ("POST", "/api/meshes/{mesh_id}/voxelize"): json(series_id=first, name="Late"),
            ("PATCH", "/api/tractograms/{tractogram_id}"): json(name="Late"),
            ("POST", f"{CASE}/plans"): json(name="Late", data=EMPTY_PLAN),
            ("PUT", "/api/plans/{plan_id}"): new_revision,
            ("POST", "/api/plans/{plan_id}/branch"): json(name="Late branch"),
            ("POST", "/api/plans/{plan_id}/duplicate"): json(name="Late copy"),
            ("POST", "/api/plans/{plan_id}/restore"): json(revision=1),
            ("DELETE", "/api/plans/{plan_id}"): lambda: {
                "params": {"revision": self.read("/plans/{plan_id}")["revision"]}
            },
            ("DELETE", "/api/meshes/{mesh_id}"): simply,
            ("DELETE", "/api/segmentations/{segmentation_id}"): simply,
            ("DELETE", "/api/tractograms/{tractogram_id}"): simply,
            CANCEL_UPLOAD: simply,
            ("DELETE", "/api/series/{series_id}"): lambda: {
                "url": f"/series/{moving}",
                "params": {"cascade": "true"},
            },
        }


@pytest.fixture
def archive(world) -> ArchiveScene:
    return ArchiveScene(world)


def needing_edit(app, scene: ArchiveScene) -> list:
    """The routes with an edit guard, found by their answer to somebody who may only view the case."""
    leave = ("DELETE", "/api/shares/{share_id}")
    routes = [route for route in about_cases(app) if (route.method, route.path) != leave]
    return [route for route in routes if ask(scene.guest, route, scene.url(route.path))[1] == "view_only"]


def test_no_route_changes_an_archived_case(app, rt, archive):
    """The routes are found by what they answer, so a new one is part of this as soon as it exists."""
    routes = [route for route in needing_edit(app, archive) if (route.method, route.path) != CANCEL_UPLOAD]
    owner, url = archive.owner, archive.url(CASE)
    owner.patch(url, {"status": "archived"})
    before = rows_of(rt)
    for route in routes:
        for person in (owner, archive.editor):
            answer = ask(person, route, archive.url(route.path))
            wanted = (200, "") if route.method == "GET" else (403, "case_archived")
            assert answer == wanted, f"{route.method} {route.path}: {answer}"
    after = rows_of(rt)
    # The colleague has looked at uploads, and a sign-in notes from time to time when it was last used
    seen = ("audit_entries", "audit_chains", "case_user_state", "sessions")
    assert {name for name, rows in after.items() if rows != before[name]} <= set(seen)

    # Nothing else depends on it: looking, commenting, exporting, copying, sharing and deleting
    done = {(route.method, route.path) for route in routes}
    others = [route for route in about_cases(app) if (route.method, route.path) not in done]
    assert len(routes) > 30 and len(others) > 30
    for route in others:
        assert ask(owner, route, archive.url(route.path))[1] != "case_archived", route


def test_a_case_that_is_archived_during_a_request_is_not_changed_either(app, rt, archive, monkeypatch):
    """Every route, with a request that would be carried out if the case was still active."""
    requests = archive.requests()
    routes = {(route.method, route.path) for route in needing_edit(app, archive) if route.method != "GET"}
    assert routes == set(requests)  # add a request for the new route

    def send(key: tuple[str, str], meanwhile: Callable[[], None] | None = None):
        options = requests[key]()
        url = options.pop("url", archive.url(key[1]))
        with monkeypatch.context() as patch:
            if meanwhile is not None:  # this is the last thing that happens in the check of the access
                patch.setattr(deps, "_log_access", lambda *_: meanwhile())
            return archive.owner.request(key[0], url, **options)

    def status(value: str) -> None:
        with rt.db.write() as db:
            archived_at = clock.utcnow() if value == "archived" else None
            db.execute(update(Case).values(status=value, archived_at=archived_at))

    before, files = rows_of(rt), files_of(rt)
    for key in requests:
        if key == CANCEL_UPLOAD:
            continue
        response = send(key, meanwhile=lambda: status("archived"))
        assert response.status_code == 403, f"{key}: {response.status_code} {response.text}"
        assert response.json()["code"] == "case_archived", key
        status("active")
        assert rows_of(rt) == before and files_of(rt) == files, key
    for key in requests:
        assert send(key).status_code < 300, key


def test_only_the_status_of_an_archived_case_can_be_changed(alice, bob):
    case = alice.case(name="The final record")
    alice.share(case, bob, "edit")
    url = f"/cases/{case}"
    # Both at once is fine as long as the case is active
    changed = alice.patch(url, {"name": "Final", "status": "archived"}).json()
    assert (changed["name"], changed["status"]) == ("Final", "archived")
    for body in ({}, {"name": "Later"}, {"status": "active", "name": "Later"}, {"notes": "", "tags": []}):
        refusal = alice.patch(url, body, 403).json()
        assert refusal["code"] == "case_archived"
        assert refusal["detail"] == "This case is archived. Move it back to active to change it."
    assert bob.patch(url, {"name": "Later"}, 403).json()["code"] == "case_archived"
    assert bob.patch(url, {"status": "active"}, 403).json()["code"] == "owner_only"
    assert alice.patch(url, {"status": "archived"}).json() == changed
    assert alice.patch(url, {"status": "active"}).json()["status"] == "active"
    assert bob.patch(url, {"name": "Later"}).json()["name"] == "Later"


def test_an_archived_case_can_still_be_used_shared_copied_and_deleted(alice, bob, world):
    case, url = alice.case(), "/cases/{}"
    series, mesh = alice.series(case), alice.mesh(case)
    plan = alice.plan(case)
    share = alice.share(case, bob, "edit")
    alice.patch(url.format(case), {"status": "archived"})

    comment = bob.post(f"/cases/{case}/comments", {"body": "Well documented"}, 201).json()
    alice.patch(f"/comments/{comment['id']}", {"resolved": True})
    bob.put(f"/cases/{case}/workspace", {"layout": "one"}, 204)
    bob.get(f"/cases/{case}/uploads")
    bob.get(f"/series/{series['id']}/download")
    models = {"items": [{"mesh_version_id": mesh["current_version"]["id"]}], "format": "stl", "space": "RAS"}
    bob.post(f"/cases/{case}/exports/models", models | {"combined": False}, 200)
    bob.post(f"/plans/{plan['id']}/report", {"images": [], "sections": []}, 200)
    alice.patch(f"/shares/{share['id']}", {"permission": "view"})
    alice.share(case, world.person("carol"))
    copy = bob.post(f"/cases/{case}/duplicate", {}, 201).json()
    assert copy["status"] == "active"  # it is a new case
    bob.patch(url.format(copy["id"]), {"name": "My copy"})
    alice.delete(f"/cases/{case}?confirm=C-1")
    alice.get(url.format(case), 404)


def test_a_case_is_not_archived_while_something_is_still_added_to_it(rt, alice, monkeypatch):
    """What a job has calculated would otherwise arrive in the archived case."""
    case = alice.case(name="Not final")
    url = f"/cases/{case}"
    wanted = {"series_id": alice.series(case, "T1C")["id"], "structures": ["tumor"]}
    with monkeypatch.context() as patch:
        patch.setattr(rt.runner.backend, "dispatch", lambda job_id: None)  # nobody has time for it yet
        job = alice.post(f"{url}/segmentations/auto", wanted, 202).json()
    before = rows_of(rt)
    refusal = alice.patch(url, {"name": "Final", "status": "archived"}, 409).json()
    assert refusal["code"] == "jobs_running" and "or cancel it" in refusal["detail"]
    assert rows_of(rt) == before

    execution.execute(rt, job["id"])
    assert len(alice.job(job)["result"]["mesh_ids"]) == 1
    changed = alice.patch(url, {"name": "Final", "status": "archived"}).json()
    assert (changed["name"], changed["status"], changed["counts"]["meshes"]) == ("Final", "archived", 1)


def test_a_job_that_was_canceled_adds_nothing_to_the_archived_case(rt, alice, bob):
    """It can take a while until it notices. The case does not have to wait for that."""
    case = alice.case()
    url = f"/cases/{case}"
    alice.share(case, bob, "edit")

    def meanwhile(*args):
        [job] = alice.get(f"{url}/jobs?active=true").json()
        assert job["status"] == "running"
        assert alice.patch(url, {"status": "archived"}, 409).json()["code"] == "jobs_running"
        assert alice.post(f"/jobs/{job['id']}/cancel", status=202).json()["status"] == "running"
        assert alice.patch(url, {"status": "archived"}).json()["status"] == "archived"
        return fake_imaging.ingest_files(*args)

    engine.overrides["imaging.ingest:ingest_files"] = meanwhile
    bob.upload(case, {"late.npz": image_file("T1C", seed=1)}, "cancelled")
    archived = alice.get(url).json()
    assert (archived["status"], archived["counts"]["series"]) == ("archived", 0)
    assert stored(alice, case) == 0 and not files_of(rt)


def test_an_upload_can_be_canceled_after_the_case_was_archived(rt, alice, bob, world):
    """Its parts would otherwise take up storage for another day."""
    case, reader = alice.case(), world.person("reader")
    alice.share(case, bob, "edit")
    alice.share(case, reader)
    started = [alice.start_upload(case, {"late.npz": image_file("T1C", seed=seed)}) for seed in (1, 2)]
    alice.patch(f"/cases/{case}", {"status": "archived"})
    assert stored(alice, case) > 0
    for person, upload in zip((alice, bob), started, strict=True):
        url = f"/uploads/{upload['id']}"
        chunk = person.chunk(upload["id"], upload["files"][0]["id"], 0, b"more", 403)
        completed = person.post(f"{url}/complete", status=403)
        assert chunk.json()["code"] == completed.json()["code"] == "case_archived"
        assert reader.delete(url, 403).json()["code"] == "view_only"
        person.delete(url)
        person.delete(url)  # asking again does no harm
        assert person.get(url).json()["status"] == "aborted"
    assert stored(alice, case) == 0 and not files_of(rt)
    assert alice.audit(case).count("upload.aborted") == 2


# ------------------------------------------------- joining an institution (plans-server-1)


def member_of(world, institution: str, role: str = "admin") -> Browser:
    return world.person(f"{role}-{institution[:6]}", institution=institution, role=role)


def test_the_retention_period_counts_from_the_day_somebody_joined(world, rt, alice, bob):
    home = world.institution(name="Home", archived_retention_days=30)
    admin = member_of(world, home)
    case, other = alice.case(case_identifier="old-work"), bob.case()
    alice.series(case)
    for person, archived in ((alice, case), (bob, other)):
        person.patch(f"/cases/{archived}", {"status": "archived"})
    clock.shift(timedelta(days=400))
    admin.sign_in(admin.user["email"])
    before = archived_at(rt, other)
    join(world.anonymous(), invite(world, admin, "alice@example.org"), "alice@example.org")

    assert maintenance.retention(rt, dry_run=True) == []
    assert maintenance.cleanup(rt) == []  # what the server does every hour
    alice.sign_in("alice@example.org")
    kept = alice.get(f"/cases/{case}").json()
    assert (kept["status"], kept["counts"]["series"]) == ("archived", 1)
    clock.shift(timedelta(days=29))
    assert maintenance.retention(rt, dry_run=True) == []
    clock.shift(timedelta(days=2))
    assert maintenance.retention(rt, dry_run=True) == [(case, "old-work", 30)]
    assert archived_at(rt, other) == before  # somebody else's


def archived_at(rt: Runtime, case: str):
    with rt.db.read() as db:
        return db.get_one(Case, case).archived_at


def test_a_case_that_is_moved_back_in_time_is_not_deleted(world, rt, monkeypatch):
    """Deleting the cases whose time is over can take long, and the list is made before."""
    owner = world.person("owner", institution=world.institution(name="Home", archived_retention_days=30))
    first, second, third = (owner.case(case_identifier=name) for name in ("first", "second", "third"))
    for case in (first, second, third):
        owner.patch(f"/cases/{case}", {"status": "archived"})
    clock.shift(timedelta(days=31))
    owner.sign_in("owner@example.org")
    assert len(maintenance.retention(rt, dry_run=True)) == 3
    destroy = cases.destroy

    def destroy_later(rt: Runtime, case_id: str, **options: Any) -> bool:
        if case_id == second:
            owner.patch(f"/cases/{second}", {"status": "active"})
        return destroy(rt, case_id, **options)

    with monkeypatch.context() as patch:
        patch.setattr(cases, "destroy", destroy_later)
        assert maintenance.retention(rt, dry_run=False) == [(first, "first", 30), (third, "third", 30)]
    assert owner.get(f"/cases/{second}").json()["status"] == "active"
    owner.get(f"/cases/{first}", 404)


@pytest.mark.parametrize("days", [None, 30])
def test_an_invitation_tells_how_long_archived_cases_are_kept(world, days):
    admin = member_of(world, world.institution(name="Home", archived_retention_days=days))
    token = invite(world, admin, "new@example.org")
    answer = world.anonymous().get(f"/auth/invitations/{token}").json()
    assert answer["archived_retention_days"] == days
    assert answer["institution_name"] == "Home"


# ------------------------------------------------------- deleting a model (plans-server-3)


def stored(person: Browser, case: str) -> int:
    """What the files of the case occupy, as the case and as the account of its owner say."""
    size = person.get(f"/cases/{case}").json()["storage_bytes"]
    assert size == person.get("/account/storage").json()["used_bytes"]
    return size


def geometry(version: dict[str, Any]) -> str:
    return f"/mesh-versions/{version['id']}/geometry"


def delete_plan(person: Browser, plan: dict[str, Any]) -> None:
    revision = person.get(f"/plans/{plan['id']}").json()["revision"]
    person.delete(f"/plans/{plan['id']}", params={"revision": revision})


def days_later(person: Browser, days: float, rt: Runtime) -> None:
    clock.shift(timedelta(days=days))
    person.sign_in(person.user["email"])
    assert maintenance.cleanup(rt) == []


def test_a_deleted_model_gives_its_storage_back_a_day_later(rt, alice):
    case = alice.case()
    skull = alice.mesh(case, name="Skull")
    only_the_skull, its_files = stored(alice, case), files_of(rt)
    mesh = alice.mesh(case, cuboid(high=(9, 9, 9)))
    versions = [mesh["original_version"], alice.mesh_version(mesh, cuboid(high=(8, 8, 8)))]
    alice.delete(f"/meshes/{mesh['id']}")
    alice.patch(f"/cases/{case}", {"status": "archived"})
    before = alice.get(f"/cases/{case}").json()["updated_at"]

    # An open workstation can still save a plan that shows it
    days_later(alice, 0.9, rt)
    for version in versions:
        alice.get(geometry(version))
    assert stored(alice, case) > only_the_skull
    days_later(alice, 0.2, rt)
    for version in versions:
        alice.get(geometry(version), 404)
    assert stored(alice, case) == only_the_skull and files_of(rt) == its_files
    alice.get(geometry(skull["original_version"]))
    assert alice.get(f"/cases/{case}").json()["updated_at"] == before


def test_a_deleted_model_stays_for_the_plans_that_show_it(rt, alice):
    """Also for an earlier revision of a plan, which can be restored at any time."""
    case = alice.case()
    mesh = alice.mesh(case)
    version = mesh["original_version"]
    now, earlier = (alice.plan(case, plan_with(stage("a", version))) for _ in range(2))
    alice.put(f"/plans/{earlier['id']}", {"revision": 1, "data": EMPTY_PLAN}, 200)
    alice.delete(f"/meshes/{mesh['id']}")
    days_later(alice, 3, rt)
    alice.get(geometry(version))

    delete_plan(alice, now)
    days_later(alice, 3, rt)
    alice.get(geometry(version))
    restored = alice.post(f"/plans/{earlier['id']}/restore", {"revision": 1}, 200).json()
    assert restored["data"]["stages"][0]["objects"][0]["version_id"] == version["id"]
    delete_plan(alice, earlier)
    assert maintenance.cleanup(rt) == []
    alice.get(geometry(version), 404)
    assert stored(alice, case) == 0 and not files_of(rt)


def test_nothing_is_left_of_a_series_that_was_deleted_with_its_models(rt, alice):
    case = alice.case()
    series = alice.series(case, "T1C")
    wanted = {"series_id": series["id"], "structures": ["tumor"]}
    alice.job(alice.post(f"/cases/{case}/segmentations/auto", wanted, 202).json())
    assert len(alice.get(f"/cases/{case}/meshes").json()) == 1
    alice.delete(f"/series/{series['id']}?cascade=true")
    days_later(alice, 1.1, rt)
    assert stored(alice, case) == 0 and not files_of(rt)


def test_deleted_models_are_removed_a_few_at_a_time(rt, alice, monkeypatch):
    case = alice.case()
    meshes = [alice.mesh(case) for _ in range(3)]
    for mesh in meshes:
        alice.delete(f"/meshes/{mesh['id']}")
    clock.shift(timedelta(days=2))
    alice.sign_in("alice@example.org")
    assert removal.leftover_meshes(rt, limit=2) == 2
    kept = meshes[-1]["original_version"]
    alice.get(geometry(kept))

    # Somebody saves a plan that shows the last one right after it was found
    write = rt.db.write

    def a_moment_later():
        monkeypatch.undo()
        alice.plan(case, plan_with(stage("a", kept)))
        return write()

    monkeypatch.setattr(rt.db, "write", a_moment_later)
    assert removal.leftover_meshes(rt) == 0
    alice.get(geometry(kept))
    assert removal.leftover_meshes(rt) == 0


def save(person: Browser, plan: dict[str, Any], *versions: dict[str, Any]) -> None:
    """Saves the plan as one that shows these versions of models, like an open workstation does."""
    body = {"revision": plan["revision"], "data": plan_with(stage("a", *versions))}
    plan["revision"] = person.put(f"/plans/{plan['id']}", body, 200).json()["revision"]


def revisions_of(rt: Runtime, plan: dict[str, Any]) -> list[int]:
    query = select(PlanVersion.revision).where(PlanVersion.plan_id == plan["id"])
    with rt.db.read() as db:
        return list(db.scalars(query.order_by(PlanVersion.revision)))


def early_tomorrow(person: Browser) -> None:
    """The history of a plan keeps the last revision of an hour and later of a day, so tests of it start
    at the beginning of both."""
    now = clock.utcnow()
    clock.shift(now.replace(hour=6, minute=5) + timedelta(days=1) - now)
    person.sign_in(person.user["email"])


def test_a_deleted_model_is_not_kept_for_revisions_that_were_dropped(rt, alice):
    case = alice.case()
    skull, brief, longer = (alice.mesh(case, name=name) for name in ("Skull", "Brief", "Longer"))
    plan = alice.plan(case)
    early_tomorrow(alice)
    for shown in ((skull, brief), (longer,), (longer,)):
        save(alice, plan, *(mesh["original_version"] for mesh in shown))
    clock.shift(timedelta(hours=1))
    alice.sign_in("alice@example.org")
    for _ in range(3):
        save(alice, plan)
    for mesh in (brief, longer):
        alice.delete(f"/meshes/{mesh['id']}")

    def there() -> list[str]:
        versions = {mesh["name"]: mesh["original_version"] for mesh in (skull, brief, longer)}
        return [name for name, item in versions.items() if alice.get(geometry(item), None).is_success]

    days_later(alice, 0.5, rt)
    assert revisions_of(rt, plan) == [1, 2, 3, 4, 5, 6, 7]
    days_later(alice, 1.5, rt)
    assert revisions_of(rt, plan) == [1, 4, 6, 7]
    assert there() == ["Skull", "Longer"]
    days_later(alice, 29, rt)
    assert revisions_of(rt, plan) == [1, 6, 7]
    assert there() == ["Skull"]  # which nobody deleted
    assert len(files_of(rt)) == 1


def thinned(rt: Runtime, person: Browser, count: int = 1) -> tuple[list[dict], list[dict]]:
    """Plans that each showed a model for a moment, and these models, two days after they were deleted.
    The revisions with the models are gone, and that is all that has happened since."""
    early_tomorrow(person)
    case, changed, shown = person.case(), [], []
    for _ in range(count):
        mesh, plan = person.mesh(case), person.plan(case)
        for versions in ((mesh["original_version"],), (), ()):
            save(person, plan, *versions)
        person.delete(f"/meshes/{mesh['id']}")
        changed.append(plan)
        shown.append(mesh["original_version"])
    clock.shift(timedelta(days=2))
    person.sign_in(person.user["email"])
    with rt.db.write() as db:
        assert plans.thin_history(db) == count
    return changed, shown


def test_a_plan_that_shows_a_deleted_model_again_keeps_it(rt, alice, monkeypatch):
    """Somebody whose workstation is still open saves right after the history was looked through."""
    [plan], [model] = thinned(rt, alice)
    write = rt.db.write

    def a_moment_later():
        monkeypatch.undo()
        save(alice, plan, model)
        return write()

    monkeypatch.setattr(rt.db, "write", a_moment_later)
    removal.forget_dropped_revisions(rt)
    assert rt.db.write == write
    assert removal.leftover_meshes(rt) == 0
    alice.get(geometry(model))


def test_the_histories_are_looked_through_a_few_at_a_time(rt, alice):
    thinned(rt, alice, 3)
    for left in (1, 0):
        removal.forget_dropped_revisions(rt, limit=2)
        removal.leftover_meshes(rt)
        assert len(files_of(rt)) == left


def test_a_damaged_revision_keeps_the_models_of_its_plan_and_no_others(rt, alice, bob):
    """Nobody can tell any more what it showed."""
    [damaged], [unsure] = thinned(rt, alice)
    _, [unused] = thinned(rt, bob)
    statement = "UPDATE plan_versions SET data = :data WHERE plan_id = :plan AND revision = 1"
    tamper(rt, statement, data=b"?", plan=damaged["id"])
    assert maintenance.cleanup(rt) == []
    alice.sign_in("alice@example.org")
    alice.get(geometry(unsure))
    bob.get(geometry(unused), 404)


def test_a_case_whose_key_cannot_be_opened_gives_storage_back_like_every_other(rt, alice, bob):
    """The master key of an older backup is missing, for example. Nobody has to read what is deleted."""
    kept = [person.mesh(person.case()) for person in (alice, bob)]
    files = files_of(rt)
    for person, mesh in zip((alice, bob), kept, strict=True):
        deleted = person.mesh(mesh["case_id"], cuboid(high=(9, 9, 9)))
        person.delete(f"/meshes/{deleted['id']}")
    with rt.db.write() as db:
        first = CaseKey.case_id == kept[0]["case_id"]
        db.execute(update(CaseKey).where(first).values(master_key_id="0000-gone"))
    clock.shift(timedelta(days=2))
    assert maintenance.cleanup(rt) == []
    assert files_of(rt) == files
    with rt.db.read() as db:
        assert {f"cases/{blob.case_id}/{blob.id}" for blob in db.scalars(select(Blob))} == files
        assert set(db.scalars(select(MeshVersion.mesh_id))) == {mesh["id"] for mesh in kept}


# ------------------------------------------------------------ emails (security-1, security-6)


def test_whoever_loses_cases_to_another_member_is_told(world):
    home = world.institution(name="Home")
    admin = member_of(world, home)
    leaving, staying = (world.person(name, institution=home) for name in ("leaving", "staying"))
    for number in range(2):
        leaving.case(case_identifier=f"C-{number}", name="Left temporal")
    member, target = f"/institution/members/{leaving.user['id']}", {"to_user_id": staying.user["id"]}
    admin.patch(member, {"disabled": True})
    assert admin.post(f"{member}/transfer-cases", target, 200).json() == {"transferred": 2}
    [mail] = world.outbox()
    assert mail.to == "leaving@example.org" and "2 of your cases" in mail.body
    for name in ("Staying", "Admin", "Home", "temporal", "C-0"):
        assert name not in mail.subject + mail.body
    assert admin.post(f"{member}/transfer-cases", target, 200).json() == {"transferred": 0}
    assert len(world.outbox()) == 1  # nothing was left to transfer, so there is nothing to tell


def test_the_invitation_email_says_where_the_institution_is_named():
    mail = Messages("https://plan.example.org").invitation("ada@example.org", "a-token", 7)
    assert mail.subject == "Invitation to join an institution on NeurOptra"
    assert "The page behind the link names it and your role." in mail.body
    assert "https://plan.example.org/accept-invite?token=a-token" in mail.body and "7 days" in mail.body
    assert "second factor" in mail.body  # an account that has one cannot be moved with the password alone


# ------------------------------------------------- sharing (security-7 and collaboration-4)


def ask_to_share(person: Browser, case: str, email: str, **values: Any):
    return person.post(f"/cases/{case}/shares", {"email": email, "permission": "view"} | values)


def refusals(person: Browser, case: str) -> list[dict[str, Any]]:
    entries = person.get(f"/cases/{case}/audit").json()["items"]
    return [entry["detail"] for entry in entries if entry["action"] == "share.refused"]


def test_sharing_tells_only_a_few_times_that_an_address_has_no_account(alice, bob, monkeypatch):
    monkeypatch.setattr(sharing, "REFUSALS_PER_HOUR", 3, raising=False)
    first, second = alice.case(), alice.case()
    for case, name in ((first, "one"), (second, "two"), (first, "three")):
        assert ask_to_share(alice, case, f"{name}@example.org").json()["code"] == "no_such_user"
    # From now on the answer is the same, whether an address has an account or not
    answers = [ask_to_share(alice, second, f"{name}@example.org") for name in ("four", "bob")]
    for answer in answers:
        assert answer.status_code == 429 and answer.json()["code"] == "too_many_attempts"
        assert 0 < int(answer.headers["Retry-After"]) <= 3600
    assert answers[0].json() == answers[1].json()
    assert alice.get(f"/cases/{second}/shares").json() == []
    bob.share(bob.case(), alice)  # everybody has mistakes of their own

    clock.shift(timedelta(minutes=61))
    alice.sign_in("alice@example.org")
    alice.share(second, bob)
    assert ask_to_share(alice, second, "five@example.org").status_code == 404
    # The trail says that it happened, but not which addresses were tried
    assert refusals(alice, first) == [{"reason": "no_such_user"}] * 2
    assert refusals(alice, second) == [{"reason": "no_such_user"}] * 2


def test_what_the_policy_refuses_counts_as_well(world, bob, monkeypatch):
    """It tells that the address has an account, and nobody else would notice that it was asked."""
    monkeypatch.setattr(sharing, "REFUSALS_PER_HOUR", 2, raising=False)
    home = world.institution(name="Home", allow_external_sharing=False)
    owner, colleague = (world.person(name, institution=home) for name in ("owner", "colleague"))
    case = owner.case()
    for _ in range(2):
        assert ask_to_share(owner, case, "bob@example.org").json()["code"] == "external_sharing_disabled"
    for person in (bob, colleague):
        assert ask_to_share(owner, case, person.user["email"]).status_code == 429
    assert refusals(owner, case) == [{"reason": "external_sharing_disabled"}] * 2


def test_what_is_wrong_with_the_request_itself_tells_nothing_about_an_address(alice, bob, monkeypatch):
    monkeypatch.setattr(sharing, "REFUSALS_PER_HOUR", 1, raising=False)
    case = alice.case()
    for name in ("bob", "nobody", "alice"):
        answer = ask_to_share(alice, case, f"{name}@example.org", expires_at="2020-01-01T00:00:00Z")
        assert [item["field"] for item in answer.json()["errors"]] == ["expires_at"]
    assert ask_to_share(alice, case, "alice@example.org").status_code == 422  # her own address
    alice.share(case, bob)


def test_questions_at_the_same_moment_are_counted_one_by_one(alice, monkeypatch):
    monkeypatch.setattr(sharing, "REFUSALS_PER_HOUR", 2, raising=False)
    case, barrier, answers = alice.case(), Barrier(6), []

    def work(number: int) -> None:
        browser = Browser(alice.http.app)
        browser.http.cookies, browser.csrf = alice.http.cookies, alice.csrf
        barrier.wait()
        answers.append(ask_to_share(browser, case, f"nobody{number}@example.org").status_code)

    threads = [Thread(target=work, args=(number,)) for number in range(6)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert sorted(answers) == [404, 404, 429, 429, 429, 429]


def test_a_change_of_the_permission_also_brings_a_share_within_the_limit(world):
    home = world.institution(name="Home")
    admin = member_of(world, home)
    owner = world.person("owner", institution=home)
    case, now = owner.case(), clock.utcnow()
    ends = {"never": None, "late": 300, "soon": 2, "over": 1}
    shares = {}
    for name, days in ends.items():
        end = days and (now + timedelta(days=days)).isoformat()
        shares[name] = owner.share(case, world.person(name, institution=home), expires_at=end)
        del shares[name]["notified"]  # only the answer to a new share says whether an email went out
    clock.shift(timedelta(days=1, hours=1))
    for person in (owner, admin):
        person.sign_in(person.user["email"])
    settings = admin.get("/institution").json()["settings"]
    admin.patch("/institution/settings", settings | {"max_share_days": 10})
    limit = clock.utcnow() + timedelta(days=10)

    for name, share in shares.items():
        assert owner.patch(f"/shares/{share['id']}", {}).json() == share  # nothing was changed
        changed = owner.patch(f"/shares/{share['id']}", {"permission": "edit"}).json()
        assert changed["permission"] == "edit"
        if name in ("soon", "over"):
            assert changed["expires_at"] == share["expires_at"]
        else:
            assert abs(datetime.fromisoformat(changed["expires_at"]) - limit) < timedelta(minutes=1)


# --------------------------------------------------------- creating an account (security, extra)


@pytest.mark.parametrize("registration", ["open", "invitation"])
def test_everybody_can_see_whether_accounts_can_be_created_without_an_invitation(
    world, alice, app, database_url, tmp_path, registration
):
    changed = Runtime(test_settings(database_url, tmp_path, registration=registration))
    app.state.runtime = changed
    for person, status in ((world.anonymous(), "anonymous"), (alice, "authenticated")):
        state = person.get("/auth/session").json()
        assert (state["status"], state["registration"]) == (status, registration)
    changed.close()


# -------------------------------------------------------------- copying a case (plans-server-7)


def files_to_change(rt: Runtime, case: str) -> set[str]:
    """The files that go away when somebody replaces the picture and deletes the plan of the case."""
    with rt.db.read() as db:
        blobs = db.scalars(select(Blob).where(Blob.case_id == case)).all()
        steps = select(MeshVersion.geometry_blob_id).where(MeshVersion.kind == "simulated")
        wanted = {db.get_one(Case, case).thumbnail_blob_id, *db.scalars(steps)}
    return {f"cases/{case}/{blob.id}" for blob in blobs if blob.id in wanted}


def before_the_last_of(rt: Runtime, patch, keys: set[str], action: Callable[[], None]) -> None:
    """Acts right before the last of these files is opened. All others were read by then."""
    left, opened = set(keys), rt.store.open

    def open_after(key: str):
        if key in left:
            left.remove(key)
            if not left:
                action()
        return opened(key)

    patch.setattr(rt.store, "open", open_after)


@pytest.fixture
def original(alice, bob) -> dict[str, Any]:
    """A case with a picture and a plan that has a step of its own, shared with Bob."""
    case = alice.case()
    alice.series(case)
    alice.put(f"/cases/{case}/thumbnail", content=picture("red"), status=204)
    anatomy, plan = alice.mesh(case), alice.plan(case)
    cut = cuboid(high=(5, 5, 5))
    step = alice.mesh_version(anatomy, cut, kind="simulated", plan_id=plan["id"])
    alice.put(f"/plans/{plan['id']}", {"revision": 1, "data": plan_with(stage("a", step))}, 200)
    alice.share(case, bob)
    return {"case": case, "plan": plan}


def test_a_case_that_is_changed_while_it_is_copied(rt, alice, bob, original, monkeypatch):
    case, content = original["case"], picture("blue")

    def change() -> None:
        alice.put(f"/cases/{case}/thumbnail", content=content, status=204)
        delete_plan(alice, original["plan"])

    with monkeypatch.context() as patch:
        before_the_last_of(rt, patch, files_to_change(rt, case), change)
        copy = bob.post(f"/cases/{case}/duplicate", {"include_plans": True}, 201).json()
    source = alice.get(f"/cases/{case}").json()
    assert source["counts"]["plans"] == 0  # the change was made in time
    assert copy["counts"] == source["counts"]
    assert bob.get(f"/cases/{copy['id']}/thumbnail").content == content
    [series] = bob.get(f"/cases/{copy['id']}/series").json()
    bob.get(f"/series/{series['id']}/volume")
    # What was copied before it was deleted is not part of the copy
    with rt.db.read() as db:
        rows = set(db.scalars(select(Blob.id).where(Blob.case_id == copy["id"])))
    folder = f"cases/{copy['id']}/"
    assert {key.removeprefix(folder) for key in files_of(rt) if key.startswith(folder)} == rows


def test_a_case_that_is_changed_all_the_time_is_not_copied(rt, alice, bob, original, monkeypatch):
    case, opened, before = original["case"], rt.store.open, len(files_of(rt))

    def open_after_a_change(key: str):
        if key in files_to_change(rt, case):
            alice.put(f"/cases/{case}/thumbnail", content=picture("blue"), status=204)
        return opened(key)

    with monkeypatch.context() as patch:
        patch.setattr(rt.store, "open", open_after_a_change)
        refusal = bob.post(f"/cases/{case}/duplicate", {}, 409).json()
    assert refusal["code"] == "conflict" and "changed while it was copied" in refusal["detail"]
    assert len(files_of(rt)) == before and bob.get("/cases").json()["total"] == 1
    bob.post(f"/cases/{case}/duplicate", {}, 201)


def test_a_case_that_is_deleted_while_it_is_copied(rt, alice, bob, original, monkeypatch):
    case = original["case"]

    def delete() -> None:
        alice.delete(f"/cases/{case}?confirm=C-1")

    with monkeypatch.context() as patch:
        before_the_last_of(rt, patch, files_to_change(rt, case), delete)
        refusal = bob.post(f"/cases/{case}/duplicate", {"include_plans": True}, 404).json()
    assert refusal["code"] == "not_found"
    assert files_of(rt) == set() and bob.get("/cases").json()["total"] == 0


def test_a_copy_still_says_when_a_stored_file_is_missing(rt, bob, original):
    """The row is there and the file is not: this is what a damaged storage looks like."""
    case, before = original["case"], files_of(rt)
    lost = min(files_to_change(rt, case))
    rt.store.delete(lost)
    refusal = bob.post(f"/cases/{case}/duplicate", {"include_plans": True}, 500).json()
    assert refusal["code"] == "stored_file_damaged"
    assert files_of(rt) == before - {lost}


def test_copies_made_at_the_same_time_count_together(rt, alice, bob, original, monkeypatch):
    """Each of them would fit into the storage of the person alone."""
    case = original["case"]
    size = alice.get(f"/cases/{case}").json()["storage_bytes"]

    def copy_again() -> None:
        bob.post(f"/cases/{case}/duplicate", {}, 201)

    with monkeypatch.context() as patch:
        patch.setattr(Settings, "storage_quota_bytes", property(lambda _: int(1.5 * size)))
        before_the_last_of(rt, patch, files_to_change(rt, case), copy_again)
        refusal = bob.post(f"/cases/{case}/duplicate", {"include_plans": True}, 413).json()
    assert refusal["code"] == "quota_exceeded"
    assert bob.get("/cases").json()["total"] == 2  # the shared one and the first copy
    with rt.db.read() as db:
        assert {key.rpartition("/")[2] for key in files_of(rt)} == set(db.scalars(select(Blob.id)))


def test_the_picture_of_a_case_needs_room_like_every_other_file(rt, alice, monkeypatch):
    case = alice.case()
    url = f"/cases/{case}/thumbnail"
    alice.put(url, content=picture("red"), status=204)
    used = stored(alice, case)
    with monkeypatch.context() as patch:
        patch.setattr(Settings, "storage_quota_bytes", property(lambda _: used))
        alice.put(url, content=picture("red"), status=204)  # the one it replaces makes room for it
        before = files_of(rt)
        assert alice.put(url, content=picture("red", 256), status=413).json()["code"] == "quota_exceeded"
    assert files_of(rt) == before and alice.get(url).content == picture("red")
