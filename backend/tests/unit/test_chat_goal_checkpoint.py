from unittest.mock import Mock
from types import SimpleNamespace
from contextlib import nullcontext

import pytest
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.dialects import postgresql
from sqlalchemy.schema import CreateColumn
from sqlalchemy.exc import OperationalError

from app.core.errors import AppError
from app.core.migrations.chat_goal_checkpoint import apply_chat_goal_checkpoint
from app.domain.models import ChatGoalRun
from app.providers.remote.openai import (
    ProviderHTTPError, ProviderInvalidUrlError, ProviderResponseError, ProviderTimeoutError, ProviderTransportError,
)
from app.services.chat_goals import _verification_retryable, _verification_version_current
from app.services.chat import ChatService


def test_checkpoint_migration_preserves_existing_goals_and_is_idempotent():
    engine = create_engine("sqlite:///:memory:")
    try:
        with engine.begin() as connection:
            connection.exec_driver_sql("CREATE TABLE chat_goal_runs (session_id TEXT PRIMARY KEY, summary TEXT)")
            connection.exec_driver_sql("INSERT INTO chat_goal_runs VALUES ('old-session', 'saved progress')")
            apply_chat_goal_checkpoint(connection)
            apply_chat_goal_checkpoint(connection)
            assert "checkpoint" in {item["name"] for item in inspect(connection).get_columns("chat_goal_runs")}
            row = connection.execute(text("SELECT * FROM chat_goal_runs")).mappings().one()
            assert row["summary"] == "saved progress" and row["checkpoint"] == "{}"
    finally:
        engine.dispose()


def test_checkpoint_column_has_a_postgresql_compatible_server_default():
    ddl = str(CreateColumn(ChatGoalRun.__table__.c.checkpoint).compile(dialect=postgresql.dialect()))
    assert "JSON" in ddl and "DEFAULT '{}'" in ddl and "NOT NULL" in ddl


def test_isolated_tool_checks_its_own_session_before_executing(monkeypatch):
    from app.core import database

    coordinator_db, worker_db, runtime = Mock(), Mock(), Mock()
    monkeypatch.setattr(database, "SessionLocal", lambda: worker_db)
    service = ChatService.__new__(ChatService)
    service.db = coordinator_db
    service.tool_worker_factory = lambda db: runtime

    def lost_lease(db):
        assert db is worker_db and db is not coordinator_db
        raise AppError(409, "chat_goal_lease_lost", "Lease lost")

    service.execution_guard = lost_lease
    with pytest.raises(AppError, match="Lease lost"):
        service._run_agent_tool_isolated({"function": {"name": "get_current_time"}}, [], "session",
                                       assistant_message_id=None, assistant_version_id=None,
                                       source_message_id=None, disclosed_tool_names=set())
    runtime.execute.assert_not_called()
    worker_db.close.assert_called_once()


def test_regular_chat_has_no_background_execution_guard():
    service = ChatService.__new__(ChatService)
    service._check_execution_guard()


@pytest.mark.parametrize("mode", ["agent", "rich"])
def test_model_usage_start_hook_runs_only_after_execution_admission(mode):
    service = ChatService.__new__(ChatService)
    service.db = object()
    service.model_provider = SimpleNamespace(stream_chat=Mock(), stream_answer=Mock())
    service.execution_guard = Mock(side_effect=AppError(409, "chat_goal_lease_lost", "Lease lost"))
    started = Mock()
    with pytest.raises(AppError, match="Lease lost"):
        if mode == "agent":
            list(service._stream_agent_chat([], tools=None, session_id="s", on_start=started))
        else:
            list(service._stream_rich_answer("Prompt", on_start=started))
    started.assert_not_called()
    service.model_provider.stream_chat.assert_not_called()
    service.model_provider.stream_answer.assert_not_called()


def test_stream_source_read_failure_does_not_mean_source_deleted():
    service = ChatService.__new__(ChatService)
    error = OperationalError("SELECT", {}, RuntimeError("offline"))
    service.db = SimpleNamespace(no_autoflush=nullcontext(), scalar=Mock(side_effect=error), rollback=Mock())
    service.workspace_id = "w"
    service._pending_event_snapshots = [{"message_id": "m"}]
    checkpoint = lambda: None
    service._stream_checkpoint_fn = checkpoint
    with pytest.raises(OperationalError) as raised:
        service._discard_deleted_stream_source("s", "m", "v")
    assert raised.value is error
    service.db.rollback.assert_not_called()
    assert service._pending_event_snapshots == [{"message_id": "m"}] and service._stream_checkpoint_fn is checkpoint


@pytest.mark.parametrize("sqlstate", ["55P03", "40P01", "40001", "08006", None])
def test_source_contention_is_distinct_from_deadlocks_and_storage_failure(sqlstate):
    db = Mock()
    row = SimpleNamespace(workspace_id="w", session_id="s", checkpoint={"message_id": "m", "message_version_id": "v"})
    error = OperationalError("SELECT", {}, SimpleNamespace(sqlstate=sqlstate))
    db.execute.side_effect = error
    if sqlstate == "55P03":
        assert _verification_version_current(db, row) is None
    else:
        with pytest.raises(OperationalError) as raised:
            _verification_version_current(db, row)
        assert raised.value is error


@pytest.mark.parametrize("error,retryable", [
    (ProviderTimeoutError("timeout"), True),
    (ProviderTransportError("connection reset"), True),
    (ProviderHTTPError("overloaded", status_code=529), True),
    (ProviderHTTPError("rate limit", status_code=429), True),
    (ProviderHTTPError("unavailable", status_code=503), True),
    (ProviderHTTPError("bad request", status_code=400), False),
    (ProviderHTTPError("unauthorized", status_code=401), False),
    (ProviderHTTPError("unknown status"), False),
    (ProviderInvalidUrlError("invalid URL"), False),
    (ProviderResponseError("invalid JSON"), False),
    (AppError(503, "service_unavailable", "Unavailable"), True),
    (AppError(403, "access_revoked", "Forbidden"), False),
    (ValueError("invalid verdict"), False),
])
def test_verification_reuses_provider_error_policy(error, retryable):
    assert _verification_retryable(error) is retryable
