"""Server-backed queued chat turns: idempotency, edit, cancel, promote, atomic claim & drain."""
from __future__ import annotations

from sqlalchemy import select

from app.core.database import SessionLocal
from app.domain.models import DurableJob
from app.services.queued_turns import QUEUED_CHAT_TURN_JOB_KIND


def _create_session(client, headers) -> str:
    resp = client.post("/api/v1/sessions", headers=headers, json={"title": "Queue Test"})
    assert resp.status_code == 201, resp.text
    return resp.json()["id"]


def test_queued_turn_idempotent_enqueue_edit_promote_and_cancel(client, register_user, auth_headers):
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    session_id = _create_session(client, headers)

    # Enqueue first turn (and replay with identical client_request_id -> no duplicate)
    r1 = client.post(
        f"/api/v1/sessions/{session_id}/queued-turns",
        headers=headers,
        json={"client_request_id": "req-1", "content": "first follow-up", "payload": {"agent_mode": True}},
    )
    assert r1.status_code == 201, r1.text
    turn1 = r1.json()
    assert turn1["status"] == "queued"
    assert turn1["content"] == "first follow-up"
    assert turn1["payload"]["agent_mode"] is True

    r1_replay = client.post(
        f"/api/v1/sessions/{session_id}/queued-turns",
        headers=headers,
        json={"client_request_id": "req-1", "content": "first follow-up", "payload": {"agent_mode": True}},
    )
    assert r1_replay.status_code == 201
    assert r1_replay.json()["id"] == turn1["id"]
    for content, payload in [("other", {"agent_mode": True}), ("first follow-up", {"file_ids": ["other"]})]:
        conflict = client.post(f"/api/v1/sessions/{session_id}/queued-turns", headers=headers,
                               json={"client_request_id": "req-1", "content": content, "payload": payload})
        assert conflict.status_code == 409

    # Enqueue second turn
    r2 = client.post(
        f"/api/v1/sessions/{session_id}/queued-turns",
        headers=headers,
        json={"client_request_id": "req-2", "content": "second follow-up"},
    )
    assert r2.status_code == 201
    turn2 = r2.json()

    # Edit second turn
    r_edit = client.patch(
        f"/api/v1/sessions/{session_id}/queued-turns/{turn2['id']}",
        headers=headers,
        json={"content": "second follow-up (edited)"},
    )
    assert r_edit.status_code == 200
    assert r_edit.json()["content"] == "second follow-up (edited)"

    # Promote second turn to front of queue
    r_promote = client.post(
        f"/api/v1/sessions/{session_id}/queued-turns/{turn2['id']}/promote",
        headers=headers,
        json={"cancel_active": False},
    )
    assert r_promote.status_code == 200
    assert r_promote.json()["turn"]["id"] == turn2["id"]

    listed = client.get(f"/api/v1/sessions/{session_id}/queued-turns", headers=headers)
    assert listed.status_code == 200
    assert [item["id"] for item in listed.json()["items"]] == [turn2["id"], turn1["id"]]

    # Cancel first turn
    r_cancel = client.delete(
        f"/api/v1/sessions/{session_id}/queued-turns/{turn1['id']}",
        headers=headers,
    )
    assert r_cancel.status_code == 200
    assert r_cancel.json()["status"] == "cancelled"

    listed_after = client.get(f"/api/v1/sessions/{session_id}/queued-turns", headers=headers)
    assert [item["id"] for item in listed_after.json()["items"]] == [turn2["id"]]


def test_queued_turn_atomic_claim_prevents_double_dispatch_and_supports_requeue(
    client, register_user, auth_headers, stub_chat_service
):
    token, ws, _, _ = register_user()
    headers = auth_headers(token, ws)
    session_id = _create_session(client, headers)

    created = client.post(
        f"/api/v1/sessions/{session_id}/queued-turns",
        headers=headers,
        json={"client_request_id": "req-atomic", "content": "only send once"},
    ).json()
    turn_id = created["id"]

    # First tab wins atomic claim CAS
    claim1 = client.post(
        f"/api/v1/sessions/{session_id}/queued-turns/{turn_id}/claim",
        headers=headers,
    )
    assert claim1.status_code == 200, claim1.text
    assert claim1.json()["status"] == "dispatching"

    # Second tab receives 409 Conflict
    claim2 = client.post(
        f"/api/v1/sessions/{session_id}/queued-turns/{turn_id}/claim",
        headers=headers,
    )
    assert claim2.status_code == 409

    # Requeue on client-side validation error allows claiming again
    requeued = client.post(
        f"/api/v1/sessions/{session_id}/queued-turns/{turn_id}/requeue",
        headers=headers,
        json={"claim_token": claim1.json()["claim_token"]},
    )
    assert requeued.status_code == 200
    assert requeued.json()["status"] == "queued"

    claim3 = client.post(
        f"/api/v1/sessions/{session_id}/queued-turns/{turn_id}/claim",
        headers=headers,
    )
    assert claim3.status_code == 200

    premature = client.post(
        f"/api/v1/sessions/{session_id}/queued-turns/{turn_id}/complete",
        headers=headers,
        json={"dispatched_message_id": "msg-123"},
    )
    assert premature.status_code == 409
    stale = client.post(f"/api/v1/sessions/{session_id}/queued-turns/{turn_id}/requeue",
                        headers=headers, json={"claim_token": claim1.json()["claim_token"]})
    assert stale.status_code == 409
    response = client.post(f"/api/v1/sessions/{session_id}/messages/stream",
                           headers={**headers, "Idempotency-Key": f"queued-turn:{turn_id}"},
                           json={"content": "only send once", "queued_turn_token": claim3.json()["claim_token"]})
    assert "event: message.completed" in response.text, response.text
    completed = client.post(f"/api/v1/sessions/{session_id}/queued-turns/{turn_id}/complete", headers=headers)
    assert completed.status_code == 200
    assert completed.json()["status"] == "dispatched"
    assert completed.json()["dispatched_message_id"]

    # Dispatched turns no longer appear in active queue
    listed = client.get(f"/api/v1/sessions/{session_id}/queued-turns", headers=headers)
    assert listed.json()["items"] == []

    # Verify a durable drain job was scheduled when enqueueing on an idle session
    with SessionLocal() as db:
        job = db.scalar(
            select(DurableJob).where(
                DurableJob.workspace_id == ws,
                DurableJob.kind == QUEUED_CHAT_TURN_JOB_KIND,
            )
        )
        assert job is not None
        assert job.payload["session_id"] == session_id


def test_worker_reclaims_after_crash_without_duplicate_send(client, register_user, auth_headers,
                                                             stub_chat_service, monkeypatch):
    from datetime import timedelta
    from app.domain.models import Message
    from app.domain.queued_turn_models import QueuedChatTurn
    from app.services import chat_service_factory
    from app.services.durable_queue import DurableQueue, utc_now
    from app.services.queued_turns import QueuedTurnService, run_queued_turn_dispatch

    token, ws, *_ = register_user()
    headers = auth_headers(token, ws)
    sid = _create_session(client, headers)
    turn = client.post(f"/api/v1/sessions/{sid}/queued-turns", headers=headers,
                       json={"client_request_id": "crash", "content": "resumable"}).json()
    tid = turn["id"]
    with SessionLocal() as db:
        job_id = db.scalar(select(DurableJob.id).where(DurableJob.dedupe_key == f"queued-turn-drain:{tid}"))
        first = DurableQueue(db, worker_id="first", lease_seconds=1).claim_next(
            now=utc_now()+timedelta(seconds=10), job_id=job_id)
        claimed = QueuedTurnService(db, ws, turn["created_by"]).claim_turn(sid, tid, job=first)
        assert claimed.status == "dispatching"
    with SessionLocal() as db:
        second = DurableQueue(db, worker_id="second").claim_next(now=utc_now()+timedelta(seconds=20), job_id=job_id)
        assert second.attempt_count == 2
        db.expunge(second)
    def factory(db, workspace_context, settings, **kwargs):
        return stub_chat_service(db, workspace_context, settings, **kwargs)
    monkeypatch.setattr(chat_service_factory, "build_chat_service", factory)
    run_queued_turn_dispatch(second, "second")
    run_queued_turn_dispatch(second, "second")
    with SessionLocal() as db:
        assert db.get(DurableJob, job_id).status == "completed"
        saved = db.get(QueuedChatTurn, tid)
        assert saved.status == "dispatched"
        assert list(db.scalars(select(Message.id).where(Message.session_id == sid, Message.role == "user"))) == [saved.dispatched_message_id]
