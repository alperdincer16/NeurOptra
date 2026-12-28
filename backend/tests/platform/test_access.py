"""Nobody reaches what is not theirs, on any route."""

from __future__ import annotations

from datetime import timedelta

import pytest
from fake_imaging import image_file, tract_file
from fastapi import FastAPI
from support import Browser, World

from neuroptra import clock
from neuroptra.api import protection
from neuroptra.db import new_id

# Changes that people who may only look at a case can make: they concern themselves, or make a copy
OPEN_TO_VIEWERS = {
    ("PUT", "/api/cases/{case_id}/workspace"),
    ("POST", "/api/cases/{case_id}/exports/models"),
    ("POST", "/api/cases/{case_id}/exports/segmentations"),
    ("POST", "/api/cases/{case_id}/exports/log"),
    ("POST", "/api/plans/{plan_id}/report"),
    ("POST", "/api/plans/{plan_id}/presentation"),
}
# The same for those whose role allows changes in other cases
OPEN_TO_VIEW_SHARES = OPEN_TO_VIEWERS | {
    ("POST", "/api/cases/{case_id}/duplicate"),
    ("POST", "/api/cases/{case_id}/comments"),
    ("PATCH", "/api/comments/{comment_id}"),
}
OWNER_ONLY = {
    ("DELETE", "/api/cases/{case_id}"),
    ("GET", "/api/cases/{case_id}/audit"),
    ("POST", "/api/cases/{case_id}/shares"),
    ("PATCH", "/api/shares/{share_id}"),
    ("DELETE", "/api/shares/{share_id}"),
    ("DELETE", "/api/comments/{comment_id}"),  # or its author
    ("DELETE", "/api/meshes/{mesh_id}"),  # when it was made from images
}
PART_OF_EDITING = {("GET", "/api/uploads/{upload_id}"), ("GET", "/api/cases/{case_id}/uploads")}
CASE_PARAMETERS = {
    "case_id", "upload_id", "job_id", "series_id", "registration_id", "segmentation_id", "mesh_id",
    "mesh_version_id", "tractogram_id", "plan_id", "share_id", "comment_id",
}  # fmt: skip


class Scene:
    """A case with one of everything, and people with different relations to it."""

    def __init__(self, world: World) -> None:
        home = world.institution(name="Home", allow_external_sharing=True)
        away = world.institution(name="Away")
        self.owner = world.person("owner", institution=home)
        self.admin = world.person("admin", institution=home, role="admin")
        self.stranger = world.person("stranger")
        self.other_admin = world.person("other", institution=away, role="admin")
        self.guest = world.person("guest")
        self.world = world

        owner = self.owner
        case = owner.case()
        first = owner.series(case, seed=1)
        second = owner.series(case, "T2", seed=2)
        moved = owner.job(owner.post(f"/series/{second['id']}/register", {
            "fixed_series_id": first["id"], "mode": "rigid"}, 202).json())  # fmt: skip
        tracts = owner.upload(case, {"fibers.npz": tract_file()})
        automatic = owner.job(owner.post(f"/cases/{case}/segmentations/auto", {
            "series_id": first["id"], "structures": ["tumor"]}, 202).json())  # fmt: skip
        mesh = owner.get(f"/meshes/{automatic['result']['mesh_ids'][0]}").json()
        upload = owner.start_upload(case, {"more.npz": image_file(seed=3)})
        self.ids = {
            "case_id": case,
            "series_id": first["id"],
            "registration_id": moved["result"]["registration_id"],
            "tractogram_id": tracts["result"]["tractogram_ids"][0],
            "segmentation_id": automatic["result"]["segmentation_ids"][0],
            "mesh_id": mesh["id"],
            "mesh_version_id": mesh["current_version"]["id"],
            "job_id": automatic["id"],
            "upload_id": upload["id"],
            "file_id": upload["files"][0]["id"],
            "index": "0",
            "plan_id": owner.plan(case)["id"],
            "share_id": owner.share(case, self.guest)["id"],
            "comment_id": owner.post(f"/cases/{case}/comments", {"body": "Look"}, 201).json()["id"],
            "session_id": owner.get("/account/sessions").json()[0]["id"],
            "user_id": owner.user["id"],
            "invitation_id": self.admin.post(
                "/institution/invitations", {"email": "new@example.org", "role": "resident"}, 201
            ).json()["id"],
        }

    def url(self, path: str, ids: dict[str, str] | None = None) -> str:
        return path.removeprefix("/api").format_map(ids or self.ids)


@pytest.fixture
def scene(world) -> Scene:
    return Scene(world)


def guarded(app: FastAPI) -> list[protection.Endpoint]:
    routes = [
        item for item in protection.endpoints(app) if item.parameters and "token" not in item.parameters
    ]
    assert len(routes) > 70
    return routes


def about_cases(app: FastAPI) -> list[protection.Endpoint]:
    return [item for item in guarded(app) if CASE_PARAMETERS & set(item.parameters)]


def ask(browser: Browser, route: protection.Endpoint, url: str) -> tuple[int, str]:
    body = {} if route.method in ("POST", "PUT", "PATCH") else None
    response = browser.request(route.method, url, json=body)
    code = response.json()["code"] if response.status_code >= 400 else ""
    return response.status_code, code


# --------------------------------------------------------------------------------- everybody


def test_strangers_find_nothing_on_any_route(app, world, scene):
    """Fails for every route that is added without a guard for the ids in its path."""
    people = {
        "a stranger": scene.stranger,
        "the administrator of another institution": scene.other_admin,
    }
    for route in guarded(app):
        url = scene.url(route.path)  # KeyError: add an example of the new resource to the scene
        assert ask(world.anonymous(), route, url) == (401, "not_authenticated"), route
        for who, person in people.items():
            assert ask(person, route, url) == (404, "not_found"), f"{who}: {route.method} {route.path}"


def test_administrators_have_no_access_to_the_cases_of_their_members(app, scene):
    for route in about_cases(app):
        assert ask(scene.admin, route, scene.url(route.path)) == (404, "not_found"), route


def test_a_share_ends_at_once_when_it_expires(app, scene):
    url = f"/shares/{scene.ids['share_id']}"
    soon = (clock.utcnow() + timedelta(minutes=5)).isoformat()
    scene.owner.patch(url, {"expires_at": soon, "permission": "edit"})
    scene.guest.get(f"/cases/{scene.ids['case_id']}")
    clock.shift(timedelta(minutes=6))
    for route in about_cases(app):
        assert ask(scene.guest, route, scene.url(route.path)) == (404, "not_found"), route
    assert scene.guest.get("/cases").json()["total"] == 0


def test_the_owner_does_reach_every_one_of_these_routes(app, scene):
    """Otherwise the tests above would also pass with a mistyped address."""
    # Deleting one thing takes others with it, so everything is deleted from the leaves upwards, and
    # the session at the very end
    last = ["mesh_id", "plan_id", "segmentation_id", "series_id", "case_id", "session_id"]

    def position(route: protection.Endpoint) -> int:
        if route.method != "DELETE":
            return 0
        return 2 + last.index(route.parameters[0]) if route.parameters[0] in last else 1

    for route in sorted(guarded(app), key=position):
        person = scene.admin if {"user_id", "invitation_id"} & set(route.parameters) else scene.owner
        status, code = ask(person, route, scene.url(route.path))
        assert status not in (401, 403, 404), f"{route.method} {route.path}: {status} {code}"
        assert status < 500, f"{route.method} {route.path}: {status} {code}"
        if route.path.endswith("/shares/{share_id}") and route.method == "DELETE":
            assert ask(scene.guest, route, scene.url(route.path))[0] == 404


def test_unknown_and_malformed_ids_look_like_those_of_others(app, scene):
    for value in (new_id(), "x", "0" * 500, "%00", "..", "' OR 1=1 --"):
        ids = dict.fromkeys(scene.ids, value) | {"index": "0"}
        for route in guarded(app):
            if route.path.startswith("/api/institution"):
                continue
            answer = ask(scene.owner, route, scene.url(route.path, ids))
            assert answer in ((404, "not_found"), (405, "method_not_allowed")), (route, value)


# ------------------------------------------------------------------------------- permissions


LEAVE = ("DELETE", "/api/shares/{share_id}")


def _attempts(app, scene, person: Browser) -> dict[tuple[str, str], tuple[int, str]]:
    """What each route answers. Leaving the case, which everybody may, comes last."""
    routes = sorted(about_cases(app), key=lambda item: (item.method, item.path) == LEAVE)
    return {(item.method, item.path): ask(person, item, scene.url(item.path)) for item in routes}


def test_people_who_may_only_view_cannot_change_anything(app, scene):
    for key, (status, code) in _attempts(app, scene, scene.guest).items():
        if key == LEAVE:
            assert status == 204
        elif key in OPEN_TO_VIEW_SHARES:
            assert status != 403, key
        elif key[0] == "GET" and key not in OWNER_ONLY | PART_OF_EDITING:
            assert status == 200, key
        elif key == ("DELETE", "/api/meshes/{mesh_id}"):
            assert (status, code) == (403, "view_only")  # with an imported one, "edit" would do
        else:
            assert (status, code) == (403, "owner_only" if key in OWNER_ONLY else "view_only"), key


def test_the_role_viewer_cannot_change_anything_even_with_edit_permission(app, world, scene):
    reader = world.person("reader", role="viewer")
    share = scene.owner.share(scene.ids["case_id"], reader, "edit")
    scene.ids["share_id"] = share["id"]
    for key, (status, code) in _attempts(app, scene, reader).items():
        if key == LEAVE:
            assert status == 204
        elif key in OPEN_TO_VIEWERS:
            assert status != 403, key
        elif key[0] == "GET" and key not in OWNER_ONLY | PART_OF_EDITING:
            assert status == 200, key
        else:
            assert (status, code) == (403, "read_only_role"), key
    for path, body in (
        ("/cases", {"case_identifier": "1", "name": "x"}),
        ("/cases/sample", {"sample": "spine"}),
    ):
        assert reader.post(path, body, 403).json()["code"] == "read_only_role"


def test_a_viewer_cannot_change_a_case_they_own(app, world, scene):
    """A role can be taken away from somebody who already has cases."""
    scene.admin.patch(f"/institution/members/{scene.owner.user['id']}", {"role": "viewer"})
    case = scene.ids["case_id"]
    assert scene.owner.get(f"/cases/{case}").json()["permission"] == "view"
    assert scene.owner.patch(f"/cases/{case}", {"name": "New"}, 403).json()["code"] == "read_only_role"
    assert scene.owner.delete(f"/cases/{case}?confirm=C-1", 403).json()["code"] == "read_only_role"


def test_people_with_edit_permission_can_change_but_not_manage(app, scene):
    scene.owner.patch(f"/shares/{scene.ids['share_id']}", {"permission": "edit"})
    deletions = [item for item in about_cases(app) if item.method == "DELETE"]
    assert len(deletions) >= 9
    for route in [item for item in about_cases(app) if item.method != "DELETE"] + deletions:
        key = (route.method, route.path)
        if key == LEAVE:
            continue
        status, code = ask(scene.guest, route, scene.url(route.path))
        if key in OWNER_ONLY:
            assert (status, code) == (403, "owner_only"), key
        else:  # 404: it was deleted together with something else a moment ago
            assert status != 403 and (status != 404 or route.method == "DELETE"), key


def test_guests_can_leave_but_not_send_others_away(world, scene):
    case = scene.ids["case_id"]
    second = world.person("second")
    share = scene.owner.share(case, second)
    assert scene.guest.delete(f"/shares/{share['id']}", 403).json()["code"] == "owner_only"
    scene.guest.delete(f"/shares/{scene.ids['share_id']}")
    scene.guest.get(f"/cases/{case}", 404)
    second.get(f"/cases/{case}")


# ------------------------------------------------------------------- the protection of routes


def test_every_route_without_parameters_needs_a_session(app, world):
    for route in protection.endpoints(app):
        if (route.method, route.path) in protection.PUBLIC or route.parameters:
            continue
        status, code = ask(world.anonymous(), route, route.path.removeprefix("/api"))
        assert (status, code) == (401, "not_authenticated"), route


def test_the_application_refuses_to_start_with_an_unprotected_route(app):
    from fastapi import APIRouter

    def build(*routes) -> FastAPI:
        extra = APIRouter(prefix="/api")
        for path, endpoint in routes:
            extra.add_api_route(path, endpoint)
        candidate = FastAPI(openapi_url=None)
        candidate.include_router(extra)
        return candidate

    from neuroptra.deps import CaseView, SignedIn

    def open_to_all() -> None: ...
    def unchecked(case_id: str, principal: SignedIn) -> None: ...
    def other_id(ctx: CaseView, note_id: str) -> None: ...

    for path, endpoint, problem in (
        ("/secret", open_to_all, "GET /api/secret does not require a signed-in person"),
        ("/cases/{case_id}/x", unchecked, "does not check who may use the {case_id}"),
        ("/cases/{case_id}/notes/{note_id}", other_id, "does not check who may use the {note_id}"),
    ):
        with pytest.raises(protection.UnprotectedRouteError) as refusal:
            protection.verify(build((path, endpoint)))
        assert problem in str(refusal.value)


def test_the_check_does_not_overlook_other_kinds_of_routes():
    from starlette.responses import Response

    for add in (
        lambda app: app.mount("/api/files", lambda scope, receive, send: None),
        lambda app: app.add_route("/api/raw", lambda request: Response()),
        lambda app: app.add_api_websocket_route("/api/live", lambda websocket: None),
    ):
        candidate = FastAPI(openapi_url=None)
        add(candidate)
        with pytest.raises(protection.UnprotectedRouteError):
            protection.verify(candidate)
