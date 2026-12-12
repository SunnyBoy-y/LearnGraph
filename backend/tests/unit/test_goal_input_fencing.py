from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import create_engine, event, func, select
from sqlalchemy.orm import Session

from app.core.database import Base
from app.domain.models import ChatGoalRun, ChatSession, Message, Workspace
from app.domain.queued_turn_models import QueuedChatTurn


@pytest.fixture
def fence_env():
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine, tables=[model.__table__ for model in (Workspace, ChatSession, Message, ChatGoalRun, QueuedChatTurn)])
    with Session(engine, expire_on_commit=False) as db:
        start = datetime(2026, 1, 1, tzinfo=timezone.utc)
        db.add(Workspace(id="w", tenant_id="t", owner_user_id="a", name="Fence scope"))
        db.add(ChatSession(id="s", workspace_id="w", title="Fence scope"))
        db.flush()
        db.add(ChatGoalRun(id="g", workspace_id="w", session_id="s", actor_id="a", job_id="job",
            objective="Original goal", options={}, status="running", created_at=start))
        db.commit()
        statements = []

        @event.listens_for(engine, "after_cursor_execute")
        def capture(_connection, cursor, statement, _parameters, _context, _many):
            statements.append((statement, cursor.rowcount))

        yield db, start, statements
    engine.dispose()


def _goal_updates(statements):
    return [count for statement, count in statements if statement.lstrip().upper().startswith("UPDATE CHAT_GOAL_RUNS")]


def test_native_input_batch_takes_one_fence_without_changing_goal_state_or_time(fence_env):
    db, start, statements = fence_env
    before = db.scalar(select(ChatGoalRun.updated_at).where(ChatGoalRun.id == "g"))
    db.add_all([Message(id="u1", workspace_id="w", session_id="s", role="user", content="First", created_at=start + timedelta(seconds=1)),
                Message(id="u2", workspace_id="w", session_id="s", role="user", content="Second", created_at=start + timedelta(seconds=2)),
                QueuedChatTurn(workspace_id="w", session_id="s", created_by="a", client_request_id="queued-input", content="Queued")])
    db.commit()
    assert _goal_updates(statements) == [1]
    assert db.scalar(select(ChatGoalRun.updated_at).where(ChatGoalRun.id == "g")) == before
    row = db.get(ChatGoalRun, "s")
    assert row.status == "running" and row.rounds_used == 0 and row.checkpoint == {}


@pytest.mark.parametrize("origin", [None, "goal_start", "goal_continuation"])
def test_assistant_and_host_runtime_updates_do_not_query_or_fence_goals(fence_env, origin):
    db, start, statements = fence_env
    message = Message(id="runtime", workspace_id="w", session_id="s", role="assistant" if origin is None else "user",
        content="First", created_at=start + timedelta(seconds=1),
        provider_trace={"turn_origin": {"kind": origin}} if origin else {})
    db.add(message)
    db.commit()
    message.content = "Updated"
    db.commit()
    assert _goal_updates(statements) == []
    assert not any(statement.lstrip().upper().startswith("SELECT") for statement, _ in statements)


def test_user_edit_and_delete_are_fenced_but_diagnostic_trace_change_is_not(fence_env):
    db, start, statements = fence_env
    message = Message(id="u", workspace_id="w", session_id="s", role="user", content="First",
                      created_at=start + timedelta(seconds=1), provider_trace={"ui_context": "Selection"})
    db.add(message)
    db.commit()
    statements.clear()
    message.provider_trace = {**message.provider_trace, "diagnostic": "Not user input"}
    db.commit()
    assert _goal_updates(statements) == []
    statements.clear()
    message.provider_trace = {**message.provider_trace, "ui_context": "Changed selection"}
    db.commit()
    assert _goal_updates(statements) == [1]
    statements.clear()
    message.content = "Changed requirement"
    db.commit()
    assert _goal_updates(statements) == [1]
    statements.clear()
    db.delete(message)
    db.commit()
    assert _goal_updates(statements) == [1]


def test_queued_edit_and_withdrawal_are_fenced(fence_env):
    db, _, statements = fence_env
    queued = QueuedChatTurn(workspace_id="w", session_id="s", created_by="a", client_request_id="queue-change", content="First")
    db.add(queued)
    db.commit()
    statements.clear()
    queued.content = "Changed"
    db.commit()
    assert _goal_updates(statements) == [1]
    statements.clear()
    queued.status = "cancelled"
    db.commit()
    assert _goal_updates(statements) == [1]


def test_input_rollback_does_not_publish_a_message(fence_env):
    db, start, statements = fence_env
    db.add(Message(workspace_id="w", session_id="s", role="user", content="Not committed", created_at=start + timedelta(seconds=1)))
    db.flush()
    assert _goal_updates(statements) == [1]
    db.rollback()
    assert db.scalar(select(func.count()).select_from(Message)) == 0
    assert db.get(ChatGoalRun, "s").status == "running"


def test_plain_message_storage_without_a_goal_table_remains_supported():
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine, tables=[model.__table__ for model in (Workspace, ChatSession, Message)])
    with Session(engine) as db:
        db.add(Workspace(id="w", tenant_id="t", owner_user_id="a", name="No goal table"))
        db.add(ChatSession(id="s", workspace_id="w", title="Plain storage"))
        db.flush()
        db.add(Message(workspace_id="w", session_id="s", role="user", content="Plain message"))
        db.commit()
        assert db.scalar(select(func.count()).select_from(Message)) == 1
    engine.dispose()


@pytest.mark.parametrize("status", ["completed", "cleared", "clearing"])
def test_followup_input_does_not_reactivate_a_finished_or_clearing_goal(fence_env, status):
    db, start, statements = fence_env
    db.get(ChatGoalRun, "s").status = status
    db.commit()
    statements.clear()
    db.add(Message(workspace_id="w", session_id="s", role="user", content="Followup", created_at=start + timedelta(seconds=1)))
    db.commit()
    assert _goal_updates(statements) == [0]
    assert db.get(ChatGoalRun, "s").status == status


def test_pre_goal_history_is_not_published_as_a_new_supplement(fence_env):
    db, start, statements = fence_env
    db.add(Message(workspace_id="w", session_id="s", role="user", content="Older history", created_at=start - timedelta(seconds=1)))
    db.commit()
    assert _goal_updates(statements) == [0]


def test_partial_flush_does_not_fence_an_unpublished_input(fence_env):
    db, start, statements = fence_env
    db.add(Message(workspace_id="w", session_id="s", role="user", content="Pending input", created_at=start + timedelta(seconds=1)))
    unrelated = Workspace(id="other", tenant_id="t", owner_user_id="a", name="Unrelated flush")
    db.add(unrelated)
    db.flush([unrelated])
    assert _goal_updates(statements) == []
    db.flush([])
    assert _goal_updates(statements) == [1]
    db.rollback()
