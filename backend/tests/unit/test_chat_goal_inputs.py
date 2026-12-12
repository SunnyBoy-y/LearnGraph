from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from app.core.database import Base
from app.core.errors import AppError
from app.domain.models import ChatSession, Message, MessagePartRecord, MessageVersion, Workspace
from app.services.chat_goal_inputs import goal_input_snapshot


@pytest.fixture
def input_env():
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine, tables=[model.__table__ for model in (Workspace, ChatSession, Message, MessageVersion, MessagePartRecord)])
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    goal = SimpleNamespace(id="g", workspace_id="w", session_id="s", actor_id="a", checkpoint={}, created_at=start)
    with Session(engine, expire_on_commit=False) as db:
        db.add_all([Workspace(id="w", tenant_id="t", owner_user_id="a", name="Input scope"),
                    Workspace(id="foreign", tenant_id="t", owner_user_id="a", name="Other scope")])
        db.add_all([ChatSession(id="s", workspace_id="w", title="Input scope"),
                    ChatSession(id="other", workspace_id="w", title="Other session"),
                    ChatSession(id="foreign-s", workspace_id="foreign", title="Foreign scope")])
        db.commit()
        yield db, goal
    engine.dispose()


def test_input_snapshot_scopes_messages_and_uses_host_origin_not_text_prefix(input_env):
    db, goal = input_env
    base = dict(workspace_id="w", session_id="s", role="user", status="completed",
                created_at=goal.created_at + timedelta(seconds=1))
    for mid, changes in [
        ("real", {"content": "[Runtime goal continuation] This is actually a user constraint"}),
        ("before", {"content": "BEFORE_GOAL", "created_at": goal.created_at - timedelta(seconds=1)}),
        ("runtime", {"content": "AUTOMATIC_PROMPT", "provider_trace": {"turn_origin": {"kind": "goal_continuation", "goal_id": "g"}}}),
        ("start", {"content": "ORIGINAL_GOAL_COPY", "provider_trace": {"turn_origin": {"kind": "goal_start", "goal_id": "g"}}}),
        ("assistant", {"role": "assistant", "content": "ASSISTANT_RESULT"}),
        ("cancelled", {"status": "cancelled", "content": "CANCELLED_INPUT"}),
        ("other", {"session_id": "other", "content": "OTHER_SESSION"}),
        ("foreign", {"workspace_id": "foreign", "session_id": "foreign-s", "content": "OTHER_WORKSPACE"}),
    ]:
        db.add(Message(id=mid, **{**base, **changes}))
    db.commit()
    snapshot = goal_input_snapshot(db, goal)
    assert [message["message_id"] for message in snapshot["messages"]] == ["real"]
    assert snapshot["messages"][0]["content"].endswith("user constraint")


def test_inputs_are_complete_and_same_version_edits_change_the_fingerprint(input_env):
    db, goal = input_env
    text = "x" * 1800 + " KEEP_MIDDLE_APPROVAL_REQUIREMENT " + "y" * 1800 + " KEEP_TAIL"
    message = Message(id="input", workspace_id="w", session_id="s", role="user", content=text,
        created_at=goal.created_at + timedelta(seconds=1),
        provider_trace={"ui_context": "SELECTED_PARAGRAPH", "opaque_provider_state": "DO_NOT_PROJECT_TRACE"},
        parts=[{"id": "attachment", "type": "attachment", "data": {"file_id": "private-file", "opaque": "DO_NOT_PROJECT"}}])
    db.add(message)
    db.commit()
    original = goal_input_snapshot(db, goal)
    assert original["messages"][0]["content"] == text
    assert original["messages"][0]["non_text_parts"] == [{"part_id": "attachment", "type": "attachment", "file_id": "private-file"}]
    assert "DO_NOT_PROJECT" not in str(original)
    assert original["messages"][0]["ui_context"] == "SELECTED_PARAGRAPH"
    message.content = "Changed requirement"
    db.commit()
    updated = goal_input_snapshot(db, goal)
    assert updated["fingerprint"] != original["fingerprint"] and message.version == 1
    message.parts = [{"id": "attachment", "type": "attachment", "data": {"file_id": "new-file"}}]
    db.commit()
    assert goal_input_snapshot(db, goal)["fingerprint"] != updated["fingerprint"]


def test_failed_input_query_cannot_be_treated_as_an_empty_snapshot(input_env):
    from sqlalchemy.exc import OperationalError

    _, goal = input_env
    db = Mock()
    db.execute.side_effect = OperationalError("SELECT", {}, RuntimeError("unavailable"))
    with pytest.raises(AppError) as error:
        goal_input_snapshot(db, goal)
    assert error.value.code == "chat_goal_inputs_unavailable" and error.value.status_code == 503


def test_missing_goal_start_cannot_be_treated_as_no_input():
    db = Mock()
    with pytest.raises(AppError) as error:
        goal_input_snapshot(db, SimpleNamespace(created_at=None))
    assert error.value.code == "chat_goal_inputs_unavailable"
    db.execute.assert_not_called()


def test_no_card_receipts_keep_the_existing_empty_input_fingerprint(input_env):
    import hashlib
    from app.services.harness_contracts import canonical_json

    db, goal = input_env
    snapshot = goal_input_snapshot(db, goal)
    assert snapshot["card_results"] == []
    assert snapshot["fingerprint"] == hashlib.sha256(canonical_json({"goal_id": "g", "messages": []}).encode()).hexdigest()


def test_compaction_cannot_trim_full_user_updates_to_fit():
    from app.providers.ports.model import ProviderChatMessage
    from app.services.context_compaction import build_rehydration_note, compact_in_loop_provider_messages, estimate_provider_messages_tokens

    content = "x" * 1800 + " DO_NOT_PUBLISH " + "y" * 1800 + " REQUIRE_FINAL_APPROVAL"
    note = build_rehydration_note(user_inputs={"messages": [{"message_id": "human", "content": content}]})
    result, _ = compact_in_loop_provider_messages([ProviderChatMessage(role="user", content="Continue")],
        keep_tail_tokens=100, max_input_tokens=200, rehydration_note=note)
    working = [message for message in result if message.context_kind == "working_state"]
    assert len(working) == 1 and content in working[0].content
    assert working[0].role == "user" and estimate_provider_messages_tokens(result) > 200
