"""Cases: the list and its filters, editing, deleting for good, copying, pictures and workspace."""

from __future__ import annotations

import io
import json
from datetime import timedelta

import pytest
from fake_imaging import image_file, mask_file, tract_file
from PIL import Image
from sqlalchemy import func, select, text
from support import EMPTY_PLAN, plan_with

from neuroptra import clock
from neuroptra.db import Base
from neuroptra.jobs import maintenance
from neuroptra.models import AuditEntry, Blob, Case, CaseKey, Segmentation, Series


def picture(size=(20, 10), kind="PNG") -> bytes:
    out = io.BytesIO()
    Image.new("RGB", size, (200, 30, 30)).save(out, kind)
    return out.getvalue()


def names(browser, query: str = "") -> list[str]:
    return [item["name"] for item in browser.get(f"/cases{query}").json()["items"]]


# --------------------------------------------------------------------------------- the basics


def test_a_new_case(alice):
    body = {
        "case_identifier": " MRN 1 ",
        "name": "Left  frontal lesion",
        "pathology": "Glioma",
        "region": "cranial",
        "procedure": " ",
        "notes": "First line\nSecond line",
        "tags": ["Awake", "awake", " urgent "],
    }
    case = alice.post("/cases", body, 201).json()
    assert case["case_identifier"] == "MRN 1" and case["procedure"] is None
    assert case["notes"] == "First line\nSecond line" and case["tags"] == ["Awake", "urgent"]
    assert case["status"] == "active" and case["processing_status"] == "empty"
    assert case["permission"] == "owner" and case["owner"]["full_name"] == "Dr. Alice"
    assert case["counts"] == dict.fromkeys(["series", "segmentations", "meshes", "plans", "comments"], 0)
    assert not case["has_thumbnail"] and case["last_opened_at"] is None
    opened = alice.get(f"/cases/{case['id']}").json()
    assert opened["last_opened_at"] is not None and opened["updated_at"] == case["updated_at"]


@pytest.mark.parametrize(
    ("body", "field"),
    [
        ({"name": "x"}, "case_identifier"),
        ({"case_identifier": " ", "name": "x"}, "case_identifier"),
        ({"case_identifier": "1", "name": "x" * 5000}, "name"),
        ({"case_identifier": "1", "name": "x", "region": "leg"}, "region"),
        ({"case_identifier": "1", "name": "x", "tags": ["y"] * 500}, "tags"),
        ({"case_identifier": "1", "name": "a\x00b\x1b"}, "name"),
    ],
)
def test_wrong_input_names_the_field(alice, body, field):
    problem = alice.post("/cases", body, 422).json()
    assert [error["field"] for error in problem["errors"]] == [field]


def test_editing(alice):
    case = alice.case(notes="old")
    changed = alice.patch(f"/cases/{case}", {"notes": None, "region": "vascular", "name": "New"}).json()
    assert (changed["notes"], changed["region"], changed["name"]) == (None, "vascular", "New")
    for wrong in ({"name": None}, {"tags": None}, {"status": None}, {"reference_series_id": "missing"}):
        alice.patch(f"/cases/{case}", wrong, 422)
    before = alice.get(f"/cases/{case}").json()["updated_at"]
    alice.patch(f"/cases/{case}", {"name": "New"})
    alice.patch(f"/cases/{case}", {})
    assert alice.audit(case).count("case.updated") == 1  # saving without a change is no change
    assert alice.get(f"/cases/{case}").json()["updated_at"] == before


def test_archiving_is_up_to_the_owner(alice, bob):
    case = alice.case()
    alice.share(case, bob, "edit")
    bob.patch(f"/cases/{case}", {"name": "Edited by Bob"})
    assert bob.patch(f"/cases/{case}", {"status": "archived"}, 403).json()["code"] == "owner_only"
    assert alice.patch(f"/cases/{case}", {"status": "archived"}).json()["status"] == "archived"
    assert names(alice) == [] and names(alice, "?status=archived") == ["Edited by Bob"]
    alice.patch(f"/cases/{case}", {"status": "active"})
    assert [action for action in alice.audit(case) if "archived" in action or "activated" in action] == [
        "case.archived",
        "case.reactivated",
    ]


# ----------------------------------------------------------------------------------- the list


def test_filters_facets_and_sorting(alice, bob):
    rows = [
        ("Acoustic neuroma", "A-1", "Schwannoma", "skull_base", "Retrosigmoid craniotomy", ["hearing"]),
        ("beta", "B_2", "Glioma", "cranial", "Craniotomy", []),
        ("Cervical stenosis 100%", "C-3", None, "spine_cervical", None, ["Rückenmark"]),
        ("delta", "D-4", "Glioma", "cranial", None, []),
    ]
    ids = []
    for name, identifier, pathology, region, procedure, tags in rows:
        clock.shift(timedelta(minutes=1))
        body = {"name": name, "case_identifier": identifier, "pathology": pathology, "region": region}
        ids.append(alice.case(**body, procedure=procedure, tags=tags))
    alice.series(ids[1])
    alice.series(ids[3], "CT")
    alice.series(ids[3], "T1", seed=2)
    theirs = bob.case(name="Bob's case", pathology="Glioma")
    bob.share(theirs, alice)

    newest = ["Bob's case", "delta", "Cervical stenosis 100%", "beta", "Acoustic neuroma"]
    assert names(alice, "?sort=created") == newest
    assert names(alice, "?sort=name")[:3] == ["Acoustic neuroma", "beta", "Bob's case"]
    assert names(alice, "?shared=shared") == ["Bob's case"]
    assert len(names(alice, "?shared=mine")) == 4
    assert set(names(alice, "?pathology=Glioma")) == {"beta", "delta", "Bob's case"}
    assert set(names(alice, "?pathology=Glioma&region=cranial&modality=CT")) == {"delta"}
    assert names(alice, "?procedure=Craniotomy") == ["beta"]
    for query, expected in (
        ("craniotomy", {"beta", "Acoustic neuroma"}),
        ("GLIOMA delta", {"delta"}),
        ("b_2", {"beta"}),
        ("_", {"beta"}),
        ("100%", {"Cervical stenosis 100%"}),
        ("%", {"Cervical stenosis 100%"}),
        ("rückenmark", {"Cervical stenosis 100%"}),
        ("\\", set()),
        ("nothing like this", set()),
    ):
        found = alice.get("/cases", params={"q": query}).json()
        assert {item["name"] for item in found["items"]} == expected, query
        assert found["total"] == len(expected)
    page = alice.get("/cases?limit=2&offset=1&sort=name").json()
    assert page["total"] == 5 and [item["name"] for item in page["items"]] == ["beta", "Bob's case"]

    facets = alice.get("/cases/facets").json()
    assert facets["regions"] == [
        {"value": "cranial", "count": 2},
        {"value": "skull_base", "count": 1},
        {"value": "spine_cervical", "count": 1},
    ]
    assert facets["pathologies"] == [{"value": "Glioma", "count": 3}, {"value": "Schwannoma", "count": 1}]
    assert facets["modalities"] == [{"value": "MR", "count": 2}, {"value": "CT", "count": 1}]
    assert bob.get("/cases/facets").json()["regions"] == []

    clock.shift(timedelta(minutes=1))
    alice.get(f"/cases/{ids[2]}")
    clock.shift(timedelta(minutes=1))
    alice.get(f"/cases/{ids[0]}")
    alice.get(f"/cases/{ids[3]}", headers={"X-Background": "1"})  # polling is not a visit
    assert names(alice, "?sort=opened")[:2] == ["Acoustic neuroma", "Cervical stenosis 100%"]
    alice.patch(f"/cases/{ids[1]}", {"notes": "changed"})
    assert names(alice, "?sort=updated")[0] == "beta"
    for wrong in ("?status=none", "?limit=0", "?limit=1000", "?offset=-1", "?sort=size", "?shared=x"):
        alice.get(f"/cases{wrong}", 422)


# ---------------------------------------------------------------------------------- deleting


def fill(alice, bob) -> str:
    """A case with something in every table that belongs to cases."""
    case = alice.case()
    files = {"t1.npz": image_file("T1C", seed=1), "mask.npz": mask_file(), "tract.npz": tract_file()}
    result = alice.upload(case, files)["result"]
    fixed = result["series_ids"][0]
    moving = alice.series(case, "T2", seed=2)["id"]
    body = {"fixed_series_id": fixed, "mode": "deformable"}
    job = alice.job(alice.post(f"/series/{moving}/register", body, 202).json())
    assert job["result"]["registration_id"]
    segmentation = alice.get(f"/segmentations/{result['segmentation_ids'][0]}").json()
    mesh_job = alice.job(alice.post(f"/segmentations/{segmentation['id']}/mesh", {}, 202).json())
    mesh = alice.get(f"/meshes/{mesh_job['result']['mesh_id']}").json()
    plan = alice.plan(case)
    simulated = alice.mesh_version(mesh, None, kind="simulated", plan_id=plan["id"])
    objects = [{"mesh_id": mesh["id"], "version_id": simulated["id"], "visible": True}]
    stage = {"id": "s1", "name": "Resection", "objects": objects}
    data = plan_with(stage)
    alice.put(f"/plans/{plan['id']}", {"data": data, "revision": 1}, 200)
    alice.post(f"/plans/{plan['id']}/branch", {"name": "Plan B"}, 201)
    alice.post(f"/cases/{case}/comments", {"body": "Look here", "anchor": {"plan_id": plan["id"]}}, 201)
    alice.share(case, bob)
    alice.put(f"/cases/{case}/thumbnail", content=picture(), status=204)
    alice.put(f"/cases/{case}/workspace", {"layout": 1}, 204)
    alice.start_upload(case, {"unfinished": b"x"})
    return case


def rows_of(rt, case: str) -> dict[str, int]:
    """How many rows of every table refer to a case, directly or not."""
    with rt.db.read() as db:
        found = {}
        for table in Base.metadata.sorted_tables:
            if "case_id" in table.columns and table.name != "audit_entries":
                query = select(func.count()).select_from(table).where(table.c.case_id == case)
                found[table.name] = db.scalar(query) or 0
        return found


def test_deleting_destroys_everything(alice, bob, rt):
    case, other = fill(alice, bob), alice.case(case_identifier="other")
    alice.series(other)
    before = rows_of(rt, case)
    assert all(before.values()), before  # the test really covers every table
    with rt.db.read() as db:
        totals = {t.name: db.scalar(select(func.count()).select_from(t)) for t in Base.metadata.sorted_tables}

    assert alice.delete(f"/cases/{case}", 422).json()["code"] == "confirmation_required"
    alice.delete(f"/cases/{case}", 422, params={"confirm": "wrong"})
    alice.delete(f"/cases/{case}", params={"confirm": "C-1"})
    for browser in (alice, bob):
        browser.get(f"/cases/{case}", 404)
    assert not any(rows_of(rt, case).values())
    assert not (rt.settings.local_storage_dir / "cases" / case).exists()
    # Tables without a case of their own are emptied with their parents
    with rt.db.read() as db:
        for name in ("series_frames", "segmentation_versions", "mesh_versions", "plan_versions"):
            table = Base.metadata.tables[name]
            left = db.scalar(select(func.count()).select_from(table)) or 0
            assert left == (1 if name == "series_frames" else 0) < totals[name], name
        assert db.scalar(select(func.count()).where(AuditEntry.case_id == case)) > 10
        if rt.db.is_sqlite:
            assert db.execute(text("PRAGMA foreign_key_check")).all() == []
    assert alice.get(f"/cases/{other}").json()["counts"]["series"] == 1


def test_an_interrupted_deletion_is_completed(alice, rt, monkeypatch):
    """The key goes first: whatever happens later, nobody can read the files any more."""
    case = alice.case()
    series = alice.series(case)

    def broken(prefix):
        raise OSError("the storage is away")

    with monkeypatch.context() as patch:
        patch.setattr(rt.store, "delete_prefix", broken)
        alice.delete(f"/cases/{case}", params={"confirm": "C-1"})
    alice.get(f"/cases/{case}", 404)
    alice.get(f"/series/{series['id']}", 404)
    assert names(alice) == []
    with rt.db.read() as db:
        assert db.get(CaseKey, case) is None and db.get(Case, case) is not None
    assert (rt.settings.local_storage_dir / "cases" / case).exists()
    maintenance.cleanup(rt)
    assert not (rt.settings.local_storage_dir / "cases" / case).exists()
    assert not any(rows_of(rt, case).values())


def test_files_without_a_row_are_removed_after_a_day(alice, rt):
    case = alice.case()
    alice.series(case)
    rt.store.put(f"cases/{case}/0123456789abcdef", [b"left by a crash"])
    before = len(list(rt.store.list("cases")))
    maintenance.cleanup(rt)
    assert len(list(rt.store.list("cases"))) == before  # it may belong to a transaction under way
    clock.shift(timedelta(days=2))
    maintenance.cleanup(rt)
    assert len(list(rt.store.list("cases"))) == before - 1


# ----------------------------------------------------------------------------------- copying


def test_a_copy_is_complete_and_independent(alice, bob, rt):
    case = fill(alice, bob)
    copy = alice.post(f"/cases/{case}/duplicate", {"include_plans": True}, 201).json()
    source = alice.get(f"/cases/{case}").json()
    assert copy["name"] == "A case (copy)" and copy["case_identifier"] == "C-1-copy"
    assert copy["counts"] == source["counts"] | {"comments": 0}
    assert copy["reference_series_id"] and copy["reference_series_id"] != source["reference_series_id"]
    assert alice.get(f"/cases/{copy['id']}/shares").json() == []

    def series(case_id):
        found = alice.get(f"/cases/{case_id}/series").json()
        return {(item["description"], item["sequence"]): item for item in found}

    old, new = series(case), series(copy["id"])
    assert old.keys() == new.keys()
    for key, item in old.items():
        assert new[key]["id"] != item["id"]
        assert alice.get(f"/series/{new[key]['id']}/volume").content == (
            alice.get(f"/series/{item['id']}/volume").content
        )
    # Every id in the copy leads to something in the copy
    everything = json.dumps(
        [
            alice.get(f"/cases/{copy['id']}/{part}").json()
            for part in ("series", "registrations", "segmentations", "meshes", "tractograms", "plans")
        ]
        + [
            alice.get(f"/plans/{plan['id']}").json()
            for plan in alice.get(f"/cases/{copy['id']}/plans").json()
        ]
    )
    with rt.db.read() as db:
        for table in ("series", "registrations", "segmentations", "meshes", "tractograms", "plans"):
            columns = Base.metadata.tables[table].c
            for old_id in db.scalars(select(columns.id).where(columns.case_id == case)):
                assert old_id not in everything, table
        shared = db.scalars(select(Blob.id).where(Blob.case_id == copy["id"])).all()
        assert shared
        versions = Base.metadata.tables["mesh_versions"].c
        for version_id in db.scalars(select(versions.id).where(versions.case_id == case)):
            assert version_id not in everything
    alice.delete(f"/cases/{case}", params={"confirm": "C-1"})
    for item in new.values():
        alice.get(f"/series/{item['id']}/volume")
    [mesh] = [m for m in alice.get(f"/cases/{copy['id']}/meshes").json() if m["origin"] != "simulation"]
    alice.get(f"/mesh-versions/{mesh['current_version']['id']}/geometry")


def test_a_copy_knows_the_same_about_its_images_and_masks(alice, rt):
    case = alice.case()
    [first] = alice.upload(case, {"a.npz": image_file("T1C")})["result"]["series_ids"]
    [deformed] = alice.upload(case, {"b.npz": image_file("FLAIR", seed=1)})["result"]["series_ids"]
    mask = alice.segmentation(case, first)
    read = [{"sequence": "T1C", "series_id": first}, {"sequence": "T1", "description": "another"}]
    with rt.db.write() as db:
        # The images that a registration deformed, which was deleted before anybody had accepted it
        db.get_one(Series, deformed).registration_id = "f" * 32
        db.get_one(Segmentation, mask["id"]).algorithm = {
            "name": "A model",
            "version": "1",
            "kind": "ai_model",
            "params": {"inputs": read},
        }

    def known(case_id: str) -> tuple[dict, list]:
        listed = alice.get(f"/cases/{case_id}/series").json()
        [segmentation] = alice.get(f"/cases/{case_id}/segmentations").json()
        notes = {item["sequence"]: [note["message"] for note in item["warnings"]] for item in listed}
        ids = {item["id"]: item["sequence"] for item in listed}
        inputs = segmentation["algorithm"]["params"]["inputs"]
        return notes, [
            item | {"series_id": ids[item["series_id"]]} if "series_id" in item else item for item in inputs
        ]

    copy = alice.post(f"/cases/{case}/duplicate", {}, 201).json()["id"]
    notes, inputs = known(case)
    assert any("deleted" in note and "not used for segmentation" in note for note in notes["FLAIR"])
    assert inputs == [{"sequence": "T1C", "series_id": "T1C"}, {"sequence": "T1", "description": "another"}]
    assert known(copy) == (notes, inputs)


def test_whoever_sees_a_case_may_copy_it(alice, bob, world):
    case = alice.case()
    alice.series(case)
    alice.plan(case)
    alice.share(case, bob)
    copy = bob.post(f"/cases/{case}/duplicate", {"name": "Mine", "case_identifier": "B"}, 201).json()
    assert copy["permission"] == "owner" and copy["owner"]["full_name"] == "Dr. Bob"
    assert copy["counts"]["plans"] == 0 and copy["name"] == "Mine"
    alice.get(f"/cases/{copy['id']}", 404)
    assert "case.duplicated" in alice.audit(case)
    reader = world.person("reader", role="viewer")
    alice.share(case, reader)
    reader.post(f"/cases/{case}/duplicate", {}, 403)


def test_a_failed_copy_leaves_nothing(alice, rt, monkeypatch):
    from neuroptra.services.duplicates import Duplicate

    case = alice.case()
    alice.series(case)
    before = len(list(rt.store.list("cases")))
    with monkeypatch.context() as patch:
        patch.setattr(Duplicate, "_insert_document", lambda *_: (_ for _ in ()).throw(RuntimeError()))
        alice.plan(case)
        alice.post(f"/cases/{case}/duplicate", {"include_plans": True}, 500)
    assert len(list(rt.store.list("cases"))) == before
    assert alice.get("/cases").json()["total"] == 1


# ------------------------------------------------------------------------ picture, workspace


def test_the_picture(alice):
    case = alice.case()
    alice.get(f"/cases/{case}/thumbnail", 404)
    alice.series(case)
    slice_of_series = alice.get(f"/cases/{case}/thumbnail")
    assert slice_of_series.headers["content-type"] == "image/png"
    before = alice.get(f"/cases/{case}").json()["updated_at"]
    for kind in ("PNG", "WEBP"):
        content = picture(kind=kind)
        alice.put(f"/cases/{case}/thumbnail", content=content, status=204)
        shown = alice.get(f"/cases/{case}/thumbnail")
        assert shown.content == content and shown.headers["content-type"] == f"image/{kind.lower()}"
        assert shown.headers["cache-control"] == "private, no-store"
    tag = {"If-None-Match": shown.headers["etag"]}
    assert alice.get(f"/cases/{case}/thumbnail", 304, headers=tag).content == b""
    for wrong in (b"", b"GIF89a", picture(kind="JPEG"), picture((5000, 5000)), picture()[:40]):
        refusal = alice.put(f"/cases/{case}/thumbnail", content=wrong, status=422)
        assert refusal.json()["code"] == "bad_picture"
    alice.put(f"/cases/{case}/thumbnail", content=bytes(2 << 20), status=413)
    # The workstation takes the picture by itself, so whoever only looks at a case has not changed it
    assert alice.get(f"/cases/{case}").json()["updated_at"] == before
    alice.patch(f"/cases/{case}", {"name": "Changed"})
    assert alice.get(f"/cases/{case}").json()["updated_at"] > before


def test_the_picture_goes_with_what_it_showed(alice):
    """The workstation took it of the models. Of a case without images and models there is none."""
    case = alice.case()
    first, second = alice.series(case), alice.series(case, "T2", seed=2)
    mask = alice.segmentation(case, second["id"])

    def taken() -> None:
        alice.put(f"/cases/{case}/thumbnail", content=picture(), status=204)
        assert alice.get(f"/cases/{case}/thumbnail").content == picture()

    def own_slice() -> bytes:
        return alice.get(f"/cases/{case}/thumbnail").content

    model = alice.mesh(case)
    for path in (f"/meshes/{model['id']}", f"/segmentations/{mask['id']}", f"/series/{second['id']}"):
        taken()
        alice.delete(path)
        assert own_slice() != picture()  # that of the reference series
    taken()
    alice.delete(f"/series/{first['id']}")
    alice.get(f"/cases/{case}/thumbnail", 404)
    assert not alice.get(f"/cases/{case}").json()["has_thumbnail"]


def test_what_the_series_of_a_case_take_of_the_storage(alice):
    case = alice.case()
    series = [alice.series(case, kind, seed=n) for n, kind in enumerate(("T1", "T2", "FLAIR"))]
    listed = {item["id"]: item["stored_bytes"] for item in alice.get(f"/cases/{case}/series").json()}
    assert all(0 < listed[item["id"]] == item["stored_bytes"] for item in series)
    for item in series:
        before = alice.get(f"/cases/{case}").json()["storage_bytes"]
        alice.delete(f"/series/{item['id']}")
        assert before - alice.get(f"/cases/{case}").json()["storage_bytes"] == listed[item["id"]]


def test_the_workspace_belongs_to_the_person(alice, bob):
    case = alice.case()
    alice.share(case, bob)
    assert alice.get(f"/cases/{case}/workspace").json() == {}
    alice.put(f"/cases/{case}/workspace", {"plan": 1}, 204)
    bob.put(f"/cases/{case}/workspace", {"plan": 2}, 204)  # viewing is enough
    assert alice.get(f"/cases/{case}/workspace").json() == {"plan": 1}
    assert bob.get(f"/cases/{case}/workspace").json() == {"plan": 2}
    alice.put(f"/cases/{case}/workspace", {"x": "y" * 300_000}, 413)
    before = alice.get(f"/cases/{case}").json()["updated_at"]
    alice.put(f"/cases/{case}/workspace", {}, 204)
    assert alice.get(f"/cases/{case}").json()["updated_at"] == before


def test_a_sample_case(alice):
    answer = alice.post("/cases/sample", {"sample": "cranial"}, 202).json()
    assert answer["case"]["is_sample"] and answer["job"]["kind"] == "sample"
    alice.job(answer["job"])
    case = alice.get(f"/cases/{answer['case']['id']}").json()
    assert case["name"] == "A sample tumor" and case["case_identifier"] == "SAMPLE-1"
    assert case["counts"]["series"] == 1 and case["counts"]["segmentations"] == 1
    assert case["processing_status"] == "ready"
    alice.post("/cases/sample", {"sample": "knee"}, 422)


def test_jobs_of_a_case(alice):
    case = alice.case()
    alice.series(case)
    [job] = alice.get(f"/cases/{case}/jobs").json()
    assert (job["kind"], job["status"], job["progress"]) == ("ingest", "done", 1)
    assert alice.get(f"/cases/{case}/jobs?active=true").json() == []


def test_copying_keeps_plans_empty_or_not(alice):
    case = alice.case()
    alice.plan(case, EMPTY_PLAN)
    copy = alice.post(f"/cases/{case}/duplicate", {"include_plans": True}, 201).json()
    [plan] = alice.get(f"/cases/{copy['id']}/plans").json()
    assert alice.get(f"/plans/{plan['id']}").json()["data"] == EMPTY_PLAN
