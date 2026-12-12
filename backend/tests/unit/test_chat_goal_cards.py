from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.core.database import Base
from app.core.errors import AppError
from app.domain.models import ChatSession, Message, MessagePartRecord, MessageVersion, Workspace
from app.services.chat_goal_cards import CARD_REFS, card_digest, goal_card_results, merge_card_references, validate_card_dispatch


@pytest.fixture
def card_env():
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine, tables=[model.__table__ for model in (Workspace, ChatSession, Message, MessageVersion, MessagePartRecord)])
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    resource = {"kind": "review", "title": "Proposal", "description": "Choose a name", "fields": [],
                "goal_id": "g", "goal_job_id": "original-job"}
    result = {"action": "edit", "values": {"name": "CHOSEN"}, "note": "Recorded decision"}
    ref = {"part_id": "p", "message_id": "m", "message_version_id": "v", "goal_id": "g", "actor_id": "a",
           "source_job_id": "original-job", "resume_job_id": "resume-job", "receipt_digest": "r" * 64,
           "definition_digest": card_digest(resource), "result_digest": card_digest(result)}
    goal = SimpleNamespace(id="g", workspace_id="w", session_id="s", actor_id="a", created_at=start,
                           checkpoint={CARD_REFS: [ref]})
    with Session(engine, expire_on_commit=False) as db:
        db.add(Workspace(id="w", tenant_id="t", owner_user_id="a", name="Card scope"))
        db.add(ChatSession(id="s", workspace_id="w", title="Card scope"))
        db.flush()
        db.add(Message(id="m", workspace_id="w", session_id="s", role="assistant", status="completed",
                       created_at=start + timedelta(seconds=1)))
        db.flush()
        db.add(MessageVersion(id="v", workspace_id="w", message_id="m", version=1, status="completed"))
        db.flush()
        part = MessagePartRecord(id="p", workspace_id="w", message_version_id="v", ordinal=1, part_type="widget",
            status="completed", data={"widget": "card.review", "resource": resource,
                "receipt": {"actor_id": "a", "resumed": True, "digest": ref["receipt_digest"], "result": result}})
        db.add(part)
        db.commit()
        yield db, goal, part, ref
    engine.dispose()


def test_recorded_decision_retains_original_version_and_references(card_env):
    db, goal, part, ref = card_env
    db.get(Message, "m").version = 2
    db.add(MessageVersion(id="v2", workspace_id="w", message_id="m", version=2, status="completed"))
    db.commit()
    decision = goal_card_results(db, goal)[0]
    assert decision["source_version"] == 1 and decision["current_version"] == 2
    assert decision["reference"] == ref and decision["result"]["values"]["name"] == "CHOSEN"
    checkpoint = goal.checkpoint
    for phase in ("ready", "waiting", "verification"):
        checkpoint = merge_card_references(checkpoint, {"phase": phase})
        assert checkpoint[CARD_REFS] == [ref]


@pytest.mark.parametrize("change", ["goal", "actor", "workspace", "session", "message", "version", "job", "digest", "definition", "result", "removed"])
def test_card_source_cannot_be_rebound_or_silently_dropped(card_env, change):
    db, goal, part, ref = card_env
    if change in {"goal", "actor", "workspace", "session"}:
        setattr(goal, {"goal": "id", "actor": "actor_id", "workspace": "workspace_id", "session": "session_id"}[change], "foreign")
    elif change in {"message", "version", "job", "digest"}:
        key = {"message": "message_id", "version": "message_version_id", "job": "source_job_id", "digest": "receipt_digest"}[change]
        goal.checkpoint = {CARD_REFS: [{**ref, key: "foreign"}]}
    elif change == "definition":
        part.data = {**part.data, "resource": {**part.data["resource"], "description": "Different proposal"}}
    elif change == "result":
        part.data = {**part.data, "receipt": {**part.data["receipt"], "result": {"action": "approve", "values": {}, "note": ""}}}
    else:
        db.delete(part)
    db.commit()
    with pytest.raises(AppError) as error:
        goal_card_results(db, goal)
    assert error.value.code == "chat_goal_card_source_unavailable"


def test_foreign_receipt_is_not_promoted_to_current_actor_context(card_env):
    db, goal, part, _ = card_env
    goal.checkpoint = {}
    part.data = {**part.data, "receipt": {**part.data["receipt"], "actor_id": "foreign"}}
    db.commit()
    assert goal_card_results(db, goal) == []


def test_new_source_resolves_identical_results_by_reference_not_display_text(card_env):
    db, goal, _, ref = card_env
    first = goal_card_results(db, goal)[0]
    second = {**first, "part_id": "p2", "reference": {**ref, "part_id": "p2", "resume_job_id": "different-job"}}
    copy = {"title": first["title"], **first["result"]}
    job = SimpleNamespace(id="resume-job", payload={"card_result": copy, "card_source": ref})
    validate_card_dispatch(job, [first, second])
    for payload in ({"card_result": copy}, {"card_result": copy, "card_source": second["reference"]}):
        with pytest.raises(AppError):
            validate_card_dispatch(SimpleNamespace(id="resume-job", payload=payload), [first, second])


def test_legacy_dispatch_requires_one_unambiguous_canonical_receipt(card_env):
    db, goal, _, _ = card_env
    goal.checkpoint = {}
    legacy = goal_card_results(db, goal)[0]
    assert legacy["provenance"] == "legacy_receipt" and legacy["reference"] is None
    job = SimpleNamespace(id="legacy-job", payload={"card_result": {"title": legacy["title"], **legacy["result"]}})
    validate_card_dispatch(job, [legacy])
    with pytest.raises(AppError):
        validate_card_dispatch(job, [legacy, {**legacy, "part_id": "another-part"}])


def test_card_digest_is_independent_of_mapping_key_order():
    assert card_digest({"b": {"y": 2, "x": 1}, "a": "same"}) == card_digest({"a": "same", "b": {"x": 1, "y": 2}})


def test_source_write_fence_does_not_retimestamp_the_message(card_env):
    from app.services import card_actions

    db, _, _, _ = card_env
    context = SimpleNamespace(workspace_id="w")
    record = card_actions.lookup(db, "w", "p")
    original = db.scalar(select(Message.updated_at).where(Message.id == "m"))
    card_actions._lock_action_source(db, context, record)
    db.commit()
    with Session(db.get_bind()) as fresh:
        assert fresh.get(Message, "m").updated_at == original


def test_unbound_form_submission_and_recorded_replay_still_work(card_env):
    from sqlalchemy import func
    from app.domain.models import AuditEvent
    from app.services import card_actions
    from app.services.card_protocol import CardAction

    db, _, part, _ = card_env
    Base.metadata.create_all(db.get_bind(), tables=[AuditEvent.__table__])
    part.data = {"widget": "card.form", "resource": {"kind": "form", "title": "Unbound form", "fields": [
        {"key": "answer", "label": "Answer", "kind": "text", "required": True}]}}
    db.commit()
    context = SimpleNamespace(workspace_id="w", principal=SimpleNamespace(user_id="a"))
    action = CardAction(action="submit", revision=1, request_id="unbound-form-result", values={"answer": "CHOSEN"})
    response = card_actions.act(db, context, card_actions.lookup(db, "w", "p"), action, queue_enabled=False)
    assert response["status"] == "recorded" and response["resumed"] is False
    db.get(Message, "m").version = 2
    db.add(MessageVersion(id="v2", workspace_id="w", message_id="m", version=2, status="completed"))
    db.commit()
    with Session(db.get_bind(), expire_on_commit=False) as replay:
        assert card_actions.act(replay, context, card_actions.lookup(replay, "w", "p"), action, queue_enabled=False) == response
    assert db.scalar(select(func.count()).select_from(AuditEvent).where(AuditEvent.resource_id == "p")) == 1


def _anchor_recording_time(db, goal, part, ref, stamp):
    goal.checkpoint = {CARD_REFS: [{**ref, "recorded_at": stamp}]}
    part.data = {**part.data, "receipt": {**part.data["receipt"], "recorded_at": stamp}}
    db.commit()


@pytest.mark.parametrize("stamp", ["2026-01-01T08:00:02+08:00", "2026-01-01T00:00:02Z"])
def test_anchored_recording_time_is_normalized_and_not_replaced_by_part_updates(card_env, stamp):
    from app.services.chat_goal_inputs import goal_input_snapshot

    db, goal, part, ref = card_env
    _anchor_recording_time(db, goal, part, ref, stamp)
    initial = goal_input_snapshot(db, goal)
    assert initial["card_results"][0]["recorded_at"] == "2026-01-01T00:00:02.000000+00:00"
    part.updated_at = goal.created_at + timedelta(days=7)
    db.commit()
    current = goal_input_snapshot(db, goal)
    assert current["card_results"][0]["recorded_at_source"] == "anchored_server_receipt"
    assert current["fingerprint"] == initial["fingerprint"]
    assert current["ordering_fingerprint"] == initial["ordering_fingerprint"]


def test_equal_storage_times_remain_explicitly_unordered(card_env):
    from app.services.chat_goal_inputs import goal_input_snapshot

    db, goal, part, ref = card_env
    stamp = goal.created_at + timedelta(seconds=2)
    _anchor_recording_time(db, goal, part, ref, stamp.isoformat())
    db.add(Message(id="human", workspace_id="w", session_id="s", role="user", content="Conflicting input", created_at=stamp))
    db.commit()
    order = goal_input_snapshot(db, goal)["input_order"]
    assert len(order["ties"]) == 1 and order["undated"] == []
    assert {item["kind"] for item in order["ties"][0]["references"]} == {"message", "card_result"}


def test_old_receipt_time_is_unknown_and_fingerprint_stays_compatible(card_env):
    import hashlib
    from app.services.chat_goal_inputs import goal_input_snapshot
    from app.services.harness_contracts import canonical_json

    db, goal, part, _ = card_env
    part.updated_at = goal.created_at + timedelta(days=10)
    db.commit()
    snapshot = goal_input_snapshot(db, goal)
    card = snapshot["card_results"][0]
    assert card["recorded_at"] is None and card["recorded_at_source"] == "unavailable"
    assert snapshot["input_order"]["events"] == []
    assert snapshot["input_order"]["undated"][0]["part_id"] == part.id
    previous_card = {key: value for key, value in card.items() if key not in {"recorded_at", "recorded_at_source"}}
    expected = {"goal_id": goal.id, "messages": [], "card_results": [previous_card]}
    assert snapshot["fingerprint"] == hashlib.sha256(canonical_json(expected).encode()).hexdigest()


def test_receipt_time_without_an_anchor_is_not_promoted_to_ordering_evidence(card_env):
    from app.services.chat_goal_inputs import goal_input_snapshot

    db, goal, part, _ = card_env
    before = goal_input_snapshot(db, goal)
    part.data = {**part.data, "receipt": {**part.data["receipt"], "recorded_at": "2026-01-01T00:00:03+00:00"}}
    db.commit()
    after = goal_input_snapshot(db, goal)
    assert after["card_results"][0]["recorded_at"] is None
    assert after["input_order"]["events"] == []
    assert after["fingerprint"] == before["fingerprint"]


@pytest.mark.parametrize("stamp", [None, "not-time", "2026-01-01T00:00:02"])
def test_invalid_or_timezone_free_anchored_receipt_times_fail_closed(card_env, stamp):
    db, goal, part, ref = card_env
    _anchor_recording_time(db, goal, part, ref, stamp)
    with pytest.raises(AppError) as error:
        goal_card_results(db, goal)
    assert error.value.code == "chat_goal_card_source_unavailable"
