"""Generated practice must reuse only the explicitly requested scoped batches."""

from __future__ import annotations

import pytest
from sqlalchemy import func, select

from app.core.database import SessionLocal
from app.domain.memory_event_models import LearningNodeState
from app.domain.models import AnswerRecord, Evidence, Exercise, GraphNode, MasterySchedule, PracticeSession
from test_practice_http import _seed_workspace


@pytest.fixture()
def batch_workspace(client, register_user, monkeypatch):
    from app.api.routers import practice as practice_router

    class Provider:
        available = True
        remote_capability = True

        def generate_json(self, *args, **kwargs):
            pytest.fail("Starting a saved batch must not call a model")

    monkeypatch.setattr(practice_router, "model_provider_for_workspace", lambda *a, **k: Provider())
    token, ws, *_ = register_user("batches")
    seeded = _seed_workspace(ws, overdue=False)
    with SessionLocal() as db:
        for exercise_id, batch_id in [(seeded["choice"], "batch-a"), (seeded["choice_b"], "batch-b")]:
            db.get(Exercise, exercise_id).generation_batch_id = batch_id
        db.commit()
    return {**seeded, "ws": ws, "headers": {"Authorization": f"Bearer {token}", "X-Workspace-ID": ws}}


def _snapshot(ws):
    with SessionLocal() as db:
        counts = tuple(db.scalar(select(func.count()).select_from(model).where(model.workspace_id == ws))
                       for model in [AnswerRecord, Evidence, LearningNodeState, PracticeSession, Exercise])
        nodes = [(row.id, row.mastery_stars, row.retrieval_state, row.evidence_state)
                 for row in db.scalars(select(GraphNode).where(GraphNode.workspace_id == ws).order_by(GraphNode.id))]
        schedules = [(row.id, row.next_review_at, row.last_qualified_recall_at)
                     for row in db.scalars(select(MasterySchedule).where(MasterySchedule.workspace_id == ws).order_by(MasterySchedule.id))]
        return counts, nodes, schedules


def _create(client, ws, **overrides):
    return client.post("/api/v1/practice/sessions", headers=ws["headers"], json={
        "mode": "material", "node_ids": [ws["node_a"]], "count": 1,
        "generation_batch_id": "batch-a", **overrides,
    })


@pytest.mark.parametrize("batch_id", ["missing", "foreign-batch"])
def test_missing_or_foreign_batch_never_falls_back(client, batch_workspace, register_user, batch_id):
    if batch_id == "foreign-batch":
        _, other_ws, *_ = register_user("foreignbatch")
        other = _seed_workspace(other_ws)
        with SessionLocal() as db:
            db.get(Exercise, other["choice"]).generation_batch_id = batch_id
            db.commit()
    before = _snapshot(batch_workspace["ws"])
    response = _create(client, batch_workspace, generation_batch_id=batch_id)
    assert response.status_code == 409, response.text
    assert _snapshot(batch_workspace["ws"]) == before


def test_multiple_batches_are_reused_without_new_generation(client, batch_workspace):
    before = _snapshot(batch_workspace["ws"])
    response = _create(client, batch_workspace, node_ids=[batch_workspace["node_a"], batch_workspace["node_b"]],
                       count=2, generation_batch_id=None, generation_batch_ids=["batch-a", "batch-b", "batch-a"])
    assert response.status_code == 201, response.text
    body = response.json()
    assert {row["exercise_id"] for row in body["items"]} == {batch_workspace["choice"], batch_workspace["choice_b"]}
    assert not body["warnings"]
    after = _snapshot(batch_workspace["ws"])
    assert after[0][:3] == before[0][:3]
    assert after[0][3] == before[0][3] + 1
    assert after[0][4] == before[0][4]
    assert after[1:] == before[1:]


def test_short_batch_warns_instead_of_refilling(client, batch_workspace):
    response = _create(client, batch_workspace, count=5)
    assert response.status_code == 201, response.text
    body = response.json()
    assert [row["exercise_id"] for row in body["items"]] == [batch_workspace["choice"]]
    assert body["warnings"] and "1" in body["warnings"][0] and "5" in body["warnings"][0]
    assert not body["model_setting_required"]


@pytest.mark.parametrize("overrides", [
    {"question_type": "fill_blank"},
    {"difficulty": "hard"},
    {"node_ids": []},
    {"mode": "scheduled"},
    {"mode": "wrong_book"},
    {"generation_batch_ids": ["missing"]},
])
def test_incompatible_batch_is_rejected_before_writes(client, batch_workspace, overrides):
    before = _snapshot(batch_workspace["ws"])
    response = _create(client, batch_workspace, **overrides)
    assert response.status_code in {409, 422}, response.text
    assert _snapshot(batch_workspace["ws"]) == before


def test_batch_from_different_node_is_not_substituted(client, batch_workspace):
    response = _create(client, batch_workspace, generation_batch_id="batch-b")
    assert response.status_code == 409, response.text


def test_legacy_scalar_works_without_a_provider(client, batch_workspace, monkeypatch):
    from app.api.routers import practice as practice_router

    monkeypatch.setattr(practice_router, "model_provider_for_workspace", lambda *a, **k: None)
    response = _create(client, batch_workspace)
    assert response.status_code == 201, response.text
    assert [row["exercise_id"] for row in response.json()["items"]] == [batch_workspace["choice"]]
    assert not response.json()["model_setting_required"]


def test_explicit_material_requires_generation_before_session(client, batch_workspace):
    before = _snapshot(batch_workspace["ws"])
    response = _create(client, batch_workspace, mode="custom", generation_batch_id=None, file_ids=["unavailable"])
    assert response.status_code == 409, response.text
    assert _snapshot(batch_workspace["ws"]) == before


def test_batch_checks_current_authorized_materials(client, batch_workspace):
    upload = client.post("/api/v1/files", headers=batch_workspace["headers"], files={"file": ("english.txt", b"An authored sentence for practice.", "text/plain")})
    assert upload.status_code == 201, upload.text
    file_id = upload.json()["id"]
    rejected = _create(client, batch_workspace, file_ids=[file_id])
    assert rejected.status_code == 409, rejected.text
    with SessionLocal() as db:
        db.get(Exercise, batch_workspace["choice"]).metadata_json = {"file_ids": [file_id, "another-linked-file"]}
        db.commit()
    accepted = _create(client, batch_workspace, file_ids=[file_id])
    assert accepted.status_code == 201, accepted.text
    denied = _create(client, batch_workspace, file_ids=["foreign-or-deleted-file"])
    assert denied.status_code in {403, 404, 422}, denied.text


def test_source_link_and_session_reads_do_not_create_learning_evidence(client, batch_workspace):
    upload = client.post("/api/v1/files", headers=batch_workspace["headers"], files={"file": ("context.txt", b"An original source sentence.", "text/plain")})
    assert upload.status_code == 201, upload.text
    before = _snapshot(batch_workspace["ws"])
    linked = client.post(
        f"/api/v1/graphs/{batch_workspace['graph_id']}/nodes/{batch_workspace['node_a']}/resources",
        headers=batch_workspace["headers"], json={
            "resource_kind": "file", "file_id": upload.json()["id"],
            "locator": "page:1", "page_start": 1, "page_end": 1,
            "fragment_label": "context", "reason": "A personal meaning, not an answer key",
            "source": "user", "status": "confirmed",
        },
    )
    assert linked.status_code in {200, 201}, linked.text
    assert _snapshot(batch_workspace["ws"]) == before
    created = _create(client, batch_workspace)
    assert created.status_code == 201, created.text
    session_id = created.json()["session"]["id"]
    after_create = _snapshot(batch_workspace["ws"])
    viewed = client.get(f"/api/v1/practice/sessions/{session_id}", headers=batch_workspace["headers"])
    assert viewed.status_code == 200
    reveal = client.get(f"/api/v1/practice/sessions/{session_id}/items/{batch_workspace['choice']}/review", headers=batch_workspace["headers"])
    assert reveal.status_code == 409
    assert _snapshot(batch_workspace["ws"]) == after_create
    assert after_create[0][:3] == before[0][:3]
    assert after_create[1:] == before[1:]
