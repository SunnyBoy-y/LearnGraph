import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from sqlalchemy import create_engine, update
from sqlalchemy.orm import Session

from app.core.database import Base
from app.core.errors import AppError
from app.domain.models import Message, MessagePartRecord, MessageVersion, ChatSession, Workspace
from app.services.chat_goals import _evaluate


@pytest.fixture
def verification_env():
    engine = create_engine("sqlite:///:memory:")
    models = (Workspace, ChatSession, Message, MessageVersion, MessagePartRecord)
    Base.metadata.create_all(engine, tables=[model.__table__ for model in models])
    with Session(engine, expire_on_commit=False) as db:
        db.add(Workspace(id="w", tenant_id="tenant", owner_user_id="actor", name="Verification"))
        db.add(ChatSession(id="s", workspace_id="w", title="Verification"))
        db.flush()
        message = Message(id="m", workspace_id="w", session_id="s", role="assistant",
                          status="completed", content="Visible answer", parts=[])
        db.add(message)
        db.flush()
        db.add(MessageVersion(id="v", workspace_id="w", message_id="m", version=1, status="completed"))
        db.commit()
        provider = SimpleNamespace(last_usage={}, generate_json=Mock(return_value={
            "verdict": "continue", "summary": "Check the remaining acceptance criteria", "evidence": "",
            "next_step": "Inspect the saved receipt", "made_progress": True,
        }))
        chat = SimpleNamespace(db=db, workspace_id="w", model_provider=provider,
            _preflight_model_call=Mock(return_value=object()), billing=SimpleNamespace(record_usage=Mock()))
        yield db, message, chat
    engine.dispose()


def _prompt(chat, message):
    _evaluate(chat, "Deliver the verified result", "Previous checkpoint", message)
    return chat.model_provider.generate_json.call_args.args[0]


@pytest.mark.parametrize("assistant_key", ["provider_assistant", "deepseek_assistant"])
def test_verifier_sees_linked_results_without_private_provider_state(verification_env, assistant_key):
    db, message, chat = verification_env
    data = {assistant_key: {"reasoning_content": "PRIVATE_REASONING_SENTINEL",
        "encrypted_content": "OPAQUE_PROVIDER_STATE", "tool_calls": [
            {"id": "inspect", "function": {"name": "sandbox_read_file", "arguments": "{}"}},
        ]}, "tool_results": [{"tool_call_id": "inspect", "content": "PUBLIC_TOOL_RESULT"},
                            {"tool_call_id": "foreign", "content": "UNLINKED_TOOL_RESULT"}]}
    message.parts = [{"type": "agent_step", "status": "completed", "data": data}]
    db.add(MessagePartRecord(id="step", workspace_id="w", message_version_id="v", ordinal=1,
                             part_type="agent_step", status="completed", data=data))
    db.commit()
    prompt = _prompt(chat, message)
    assert "PUBLIC_TOOL_RESULT" in prompt
    assert not any(value in prompt for value in (
        "PRIVATE_REASONING_SENTINEL", "OPAQUE_PROVIDER_STATE", "UNLINKED_TOOL_RESULT"))


def test_verifier_reads_canonical_parts_of_the_exact_reply_version(verification_env):
    db, message, chat = verification_env
    message.parts = [{"type": "tool_call", "data": {"tool_name": "inspect", "output": "STALE_MATERIALIZED_RESULT"}}]
    db.add_all([
        MessagePartRecord(id="current", workspace_id="w", message_version_id="v", ordinal=1,
            part_type="tool_call", status="completed", data={"tool_name": "inspect", "output": {"receipt": "CANONICAL_RESULT"}}),
        MessagePartRecord(id="foreign", workspace_id="foreign", message_version_id="v", ordinal=2,
            part_type="tool_call", status="completed", data={"tool_name": "inspect", "output": {"receipt": "FOREIGN_RESULT"}}),
        MessagePartRecord(id="reasoning", workspace_id="w", message_version_id="v", ordinal=3,
            part_type="reasoning_content", status="completed", content="PRIVATE_REASONING_SENTINEL"),
    ])
    db.commit()
    prompt = _prompt(chat, message)
    assert "CANONICAL_RESULT" in prompt
    assert not any(value in prompt for value in ("STALE_MATERIALIZED_RESULT", "FOREIGN_RESULT", "PRIVATE_REASONING_SENTINEL"))


@pytest.mark.parametrize("mutation", ["missing_version", "changed_version", "foreign_workspace"])
def test_verification_stops_before_model_call_when_original_source_is_unavailable(verification_env, mutation):
    db, message, chat = verification_env
    if mutation == "missing_version":
        db.delete(db.get(MessageVersion, "v"))
    elif mutation == "changed_version":
        db.execute(update(Message).where(Message.id == "m").values(version=2).execution_options(synchronize_session=False))
    else:
        chat.workspace_id = "foreign"
    db.commit()
    with pytest.raises(AppError) as error:
        _prompt(chat, message)
    assert error.value.code == "chat_goal_evidence_unavailable"
    chat._preflight_model_call.assert_not_called()
    chat.model_provider.generate_json.assert_not_called()


def test_plain_completed_reply_does_not_require_a_tool_record(verification_env):
    _, message, chat = verification_env
    assert "Visible answer" in _prompt(chat, message)


def test_verifier_identifies_original_sources_and_lossy_excerpts(verification_env):
    db, message, chat = verification_env
    message.content = "visible " * 2000
    db.add(MessagePartRecord(id="large", workspace_id="w", message_version_id="v", ordinal=1,
        part_type="tool_call", status="completed", data={"tool_name": "sandbox_write_file",
        "input": {"path": "receipt.txt", "content": "data " * 2000}, "output": {"status": "completed"}}))
    db.commit()
    _evaluate(chat, "Objective", "checkpoint " * 400, message)
    prompt = chat.model_provider.generate_json.call_args.args[0]
    payload = json.loads(prompt.split("\n\n", 1)[1])
    assert payload["current_reply_truncated"] and payload["previous_checkpoint_truncated"]
    assert payload["evidence_source"] == {"message_id": "m", "message_version_id": "v", "version": 1,
                                           "visible_record_count": 1, "tool_records_truncated": True}


def test_verifier_does_not_substitute_an_older_versions_parts(verification_env):
    db, message, chat = verification_env
    message.version = 2
    db.add(MessageVersion(id="v2", workspace_id="w", message_id="m", version=2, status="completed"))
    db.flush()
    for part_id, version_id, receipt in (("old", "v", "OLD_RECEIPT"), ("new", "v2", "NEW_RECEIPT")):
        db.add(MessagePartRecord(id=part_id, workspace_id="w", message_version_id=version_id, ordinal=1,
            part_type="tool_call", status="completed", data={"tool_name": "inspect", "output": receipt}))
    db.commit()
    prompt = _prompt(chat, message)
    assert "NEW_RECEIPT" in prompt and "OLD_RECEIPT" not in prompt


def test_evidence_read_failure_stops_before_preflight_and_is_retryable(verification_env, monkeypatch):
    from sqlalchemy.exc import OperationalError

    db, message, chat = verification_env
    monkeypatch.setattr(db, "execute", Mock(side_effect=OperationalError("SELECT", {}, RuntimeError("offline"))))
    with pytest.raises(AppError) as error:
        _prompt(chat, message)
    assert error.value.status_code == 503 and error.value.code == "chat_goal_evidence_unavailable"
    chat._preflight_model_call.assert_not_called()
    chat.model_provider.generate_json.assert_not_called()
    chat.billing.record_usage.assert_not_called()


@pytest.mark.parametrize("invalid_id", [[], {}, None, 3])
def test_visible_tool_result_projection_ignores_unlinked_or_invalid_ids(invalid_id):
    from app.services.chat_goal_evidence import visible_tool_results

    data = {"provider_assistant": {"tool_calls": [{"id": "known", "function": {"name": "inspect"}}]},
        "tool_results": [{"tool_call_id": invalid_id, "content": "UNLINKED"},
                         {"tool_call_id": "known", "content": "VISIBLE"}]}
    assert visible_tool_results(data) == [{"tool_call_id": "known", "tool_name": "inspect", "content": "VISIBLE"}]
