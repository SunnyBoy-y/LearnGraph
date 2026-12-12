import hashlib
import json

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.core.database import Base
from app.core.errors import AppError
from app.domain.models import ChatGoalRun, ChatSession, Message, MessagePartRecord, MessageSubmission, MessageVersion, User, Workspace
from app.services.chat_goal_recovery import RECOVERY_KEY, capture_incomplete_round, merge_recovery_checkpoint, read_recovery, recovery_summary


@pytest.fixture
def recovery_env():
    engine = create_engine("sqlite:///:memory:")
    models = (ChatSession, Message, MessageVersion, MessagePartRecord, MessageSubmission, ChatGoalRun, User, Workspace)
    Base.metadata.create_all(engine, tables=[model.__table__ for model in models])
    with Session(engine, expire_on_commit=False) as db:
        db.add(User(id="a", tenant_id="tenant", username="fixture", username_normalized="fixture", password_hash="not-used"))
        db.add(Workspace(id="w", tenant_id="tenant", owner_user_id="a", name="Recovery workspace"))
        db.add(ChatSession(id="s", workspace_id="w", title="Recovery"))
        db.flush()
        db.add_all([Message(id="u", workspace_id="w", session_id="s", role="user", content="Objective"),
                    Message(id="m", workspace_id="w", session_id="s", role="assistant", status="failed")])
        db.flush()
        db.add(MessageVersion(id="v", workspace_id="w", message_id="m", status="failed"))
        db.flush()
        submission = MessageSubmission(workspace_id="w", session_id="s", user_message_id="u", assistant_message_id="m",
            message_version_id="v", status="failed", request_hash="fixture",
            idempotency_key_hash=hashlib.sha256(b"goal:g:1:old-job").hexdigest())
        db.add(submission)
        goal = ChatGoalRun(session_id="s", workspace_id="w", id="g", actor_id="a", job_id="current-job",
                           objective="Objective", options={"objective": "Objective"}, status="running")
        goal.checkpoint = capture_incomplete_round({}, goal, submission, 1, "old-job")
        db.add(goal)
        parts = [
            MessagePartRecord(id="ok", workspace_id="w", message_version_id="v", ordinal=1, part_type="tool_call", status="completed",
                data={"tool_name": "sandbox_write_file", "input": {"path": "draft.txt", "content": "PAYLOAD"}, "output": {"status": "completed"}}),
            MessagePartRecord(id="unknown", workspace_id="w", message_version_id="v", ordinal=2, part_type="tool_call", status="failed",
                data={"tool_name": "sandbox_exec", "input": {"command": "inspect state", "job_id": "existing-job"},
                      "output": {"status": "failed", "reason": "agent_tool_timeout"}}),
            MessagePartRecord(id="private", workspace_id="w", message_version_id="v", ordinal=3, part_type="reasoning_content", status="completed",
                content="PRIVATE_REASONING"),
            MessagePartRecord(id="step", workspace_id="w", message_version_id="v", ordinal=4, part_type="agent_step", status="completed",
                data={"provider_assistant": {"reasoning_content": "PRIVATE_REASONING", "encrypted_content": "OPAQUE_STATE", "tool_calls": [
                    {"id": "write", "function": {"name": "sandbox_write_file", "arguments": "{}"}},
                    {"id": "reader", "function": {"name": "read_goal_recovery", "arguments": "{}"}},
                ]}, "tool_results": [{"tool_call_id": "write", "content": "Visible output"},
                                      {"tool_call_id": "reader", "content": "RECURSIVE_RECOVERY_DATA"},
                                      {"tool_call_id": "unlinked", "content": "UNLINKED_DATA"}]}),
            MessagePartRecord(id="reader", workspace_id="w", message_version_id="v", ordinal=5, part_type="tool_call", status="completed",
                data={"tool_name": "read_goal_recovery", "output": {"status": "completed"}}),
        ]
        db.add_all(parts)
        db.commit()
        scope = dict(workspace_id="w", session_id="s", actor_id="a", goal_id="g", job_id="current-job")
        yield db, goal, submission, scope
    engine.dispose()


def test_recovery_summary_distinguishes_records_from_unconfirmed_effects(recovery_env):
    db, goal, _, _ = recovery_env
    summary = recovery_summary(db, goal)
    assert summary["recorded_tool_calls"] == 2 and summary["recorded_completed"] == summary["unconfirmed"] == 1
    assert summary["operations"][0]["tool_name"] == "sandbox_exec"
    assert summary["operations"][0]["outcome"] == "unconfirmed"
    assert "PAYLOAD" not in json.dumps(summary)


def test_reader_returns_original_inputs_without_private_or_recursive_protocol_state(recovery_env):
    db, _, _, scope = recovery_env
    page = read_recovery(db, **scope, arguments={"round": 1})
    payload = json.loads(page["content"])
    assert len(payload["tool_records"]) == 2 and payload["tool_records"][0]["input"]["content"] == "PAYLOAD"
    assert payload["tool_results"] == [{"tool_call_id": "write", "tool_name": "sandbox_write_file", "content": "Visible output"}]
    assert not any(value in page["content"] for value in ("PRIVATE_REASONING", "OPAQUE_STATE", "RECURSIVE_RECOVERY_DATA", "UNLINKED_DATA"))


@pytest.mark.parametrize("mutation", ["actor", "goal", "job", "workspace", "session", "source_workspace", "source_version", "reference_goal"])
def test_reader_cannot_escape_current_goal_or_submission_provenance(recovery_env, mutation):
    db, goal, submission, scope = recovery_env
    key = {"actor": "actor_id", "goal": "goal_id", "job": "job_id", "workspace": "workspace_id", "session": "session_id"}.get(mutation)
    if key:
        scope[key] = "foreign"
    elif mutation == "source_workspace":
        submission.workspace_id = "foreign"
    elif mutation == "source_version":
        goal.checkpoint = {RECOVERY_KEY: [{**goal.checkpoint[RECOVERY_KEY][0], "version_id": "foreign"}]}
    else:
        goal.checkpoint = {RECOVERY_KEY: [{**goal.checkpoint[RECOVERY_KEY][0], "goal_id": "foreign"}]}
    db.commit()
    with pytest.raises(AppError):
        read_recovery(db, **scope, arguments={"round": 1})


def test_private_parts_cannot_be_selected_directly(recovery_env):
    db, _, _, scope = recovery_env
    with pytest.raises(AppError) as error:
        read_recovery(db, **scope, arguments={"round": 1, "part_id": "private"})
    assert error.value.code == "chat_goal_recovery_part_not_found"


def test_reader_keeps_the_original_version_after_a_later_message_retry(recovery_env):
    db, _, _, scope = recovery_env
    db.get(Message, "m").version = 2
    db.add(MessageVersion(id="v2", workspace_id="w", message_id="m", version=2, status="completed"))
    db.flush()
    db.add(MessagePartRecord(id="later", workspace_id="w", message_version_id="v2", ordinal=1,
        part_type="tool_call", status="completed", data={"tool_name": "sandbox_write_file",
        "input": {"path": "later.txt", "content": "LATER_VERSION"}, "output": {"status": "completed"}}))
    db.commit()
    page = read_recovery(db, **scope, arguments={"round": 1})
    payload = json.loads(page["content"])
    assert payload["message_version_id"] == "v" and payload["source_version"] == 1
    assert payload["current_version"] == 2
    assert "PAYLOAD" in page["content"] and "LATER_VERSION" not in page["content"]


def test_conflicting_versions_for_the_same_submission_stop_recovery(recovery_env):
    db, goal, _, scope = recovery_env
    ref = goal.checkpoint[RECOVERY_KEY][0]
    goal.checkpoint = {RECOVERY_KEY: [ref, {**ref, "version_id": "conflicting-version"}]}
    db.commit()
    with pytest.raises(AppError) as error:
        read_recovery(db, **scope, arguments={"round": 1})
    assert error.value.code == "chat_goal_recovery_unavailable"


def test_recovery_detail_pagination_is_complete_and_version_bound(recovery_env):
    db, _, _, scope = recovery_env
    arguments = {"round": 1, "max_chars": 256}
    content = ""
    for _ in range(20):
        page = read_recovery(db, **scope, arguments=arguments)
        assert len(page["content"]) <= 256
        content += page["content"]
        if not page["has_more"]:
            break
        arguments = {**arguments, "cursor": page["next_cursor"]}
    else:
        pytest.fail("Recovery pagination did not terminate")
    assert json.loads(content)["tool_records"][0]["part_id"] == "ok"
    first = read_recovery(db, **scope, arguments={"round": 1, "max_chars": 256})
    part = db.get(MessagePartRecord, "ok")
    part.data = {**part.data, "input": {"path": "changed.txt"}}
    db.commit()
    with pytest.raises(AppError) as error:
        read_recovery(db, **scope, arguments={"round": 1, "max_chars": 256, "cursor": first["next_cursor"]})
    assert error.value.code == "read_version_changed"


def test_recovery_references_survive_ready_and_waiting_checkpoints(recovery_env):
    _, goal, submission, _ = recovery_env
    previous = goal.checkpoint
    assert capture_incomplete_round(previous, goal, submission, 1, "old-job")[RECOVERY_KEY] == previous[RECOVERY_KEY]
    for phase in ("verification", "waiting", "ready"):
        previous = merge_recovery_checkpoint(previous, {"phase": phase})
        assert len(previous[RECOVERY_KEY]) == 1


@pytest.mark.parametrize("change", ["user_status", "workspace_tenant"])
def test_reader_rechecks_authorization_with_retained_identity_map_rows(recovery_env, monkeypatch, change):
    from app.services.chat_goals import _actor_context
    from app.services.authorization import AuthorizationService

    db, goal, _, scope = recovery_env
    monkeypatch.setattr(AuthorizationService, "can_access_resource", lambda *args: True)
    monkeypatch.setattr(AuthorizationService, "workspace_permissions", lambda *args: frozenset())
    retained_user, retained_workspace = db.get(User, "a"), db.get(Workspace, "w")
    read_recovery(db, **scope, arguments={"round": 1}, authorize=lambda row: _actor_context(db, row))
    with Session(db.get_bind()) as other:
        if change == "user_status":
            other.get(User, "a").status = "disabled"
        else:
            other.get(Workspace, "w").tenant_id = "different-tenant"
        other.commit()
    assert retained_user.status == "active" and retained_workspace.tenant_id == "tenant"
    with pytest.raises(AppError) as error:
        read_recovery(db, **scope, arguments={"round": 1}, authorize=lambda row: _actor_context(db, row))
    assert error.value.code == "chat_goal_access_revoked"
