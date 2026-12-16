from sqlalchemy import event
from sqlalchemy.exc import OperationalError


def test_observer_write_failure_still_completes_and_persists_chat(
    client, register_user, auth_headers, stub_chat_service,
):
    from app.services.sqlite_telemetry import drain_observations, telemetry_engine

    engine = telemetry_engine()

    token, workspace_id, _, _ = register_user()
    headers = auth_headers(token, workspace_id)
    created = client.post("/api/v1/sessions", headers=headers, json={"title": "Observer isolation"})
    assert created.status_code == 201, created.text
    session_id = created.json()["id"]
    attempts = []

    def fail_observer(conn, cursor, statement, parameters, context, executemany):
        if statement.startswith("INSERT INTO rsi_behavioral_signals"):
            attempts.append(statement)
            raise OperationalError(statement, parameters, Exception("database is locked"))

    event.listen(engine, "before_cursor_execute", fail_observer)
    try:
        response = client.post(
            f"/api/v1/sessions/{session_id}/messages/stream", headers=headers,
            json={"content": "hello", "agent_mode": False, "web_search": False},
        )
    finally:
        drain_observations()
        event.remove(engine, "before_cursor_execute", fail_observer)
    assert attempts, "the regression must exercise the failed observation write"
    assert response.status_code == 200, response.text
    assert "event: message.completed" in response.text, response.text
    assert "event: message.failed" not in response.text, response.text
    history = client.get(f"/api/v1/sessions/{session_id}/messages", headers=headers)
    assert history.status_code == 200, history.text
    messages = history.json()["items"]
    assert [(message["role"], message["status"]) for message in messages] == [
        ("user", "completed"), ("assistant", "completed"),
    ]


def test_optional_observations_follow_primary_commit_and_merge_history(client):
    from app.core.database import SessionLocal
    from app.domain.rsi_models import BehavioralSignal
    from app.services.rsi_observer import (
        count_behavioral_signals, list_behavioral_signals, observe_chat_turn_signal, record_behavioral_signal,
    )
    from app.services.sqlite_telemetry import drain_observations, sample_metrics, telemetry_engine
    from app.core.database import snapshot_sqlite_metrics
    from sqlalchemy import select

    scope = {"workspace_id": "telemetry-test", "user_id": "user"}
    with SessionLocal() as db:
        record_behavioral_signal(db, **scope, event_type="explicit")
        db.commit()
        observe_chat_turn_signal(db, **scope, session_id="session", user_message="rollback")
        db.rollback()
        db.execute(select(BehavioralSignal.id).limit(1))
        observe_chat_turn_signal(db, **scope, session_id="session", user_message="commit")
        db.commit()
        drain_observations()
        assert len(list_behavioral_signals(db, **scope)) == count_behavioral_signals(db, **scope) == 2
        assert list(db.scalars(select(BehavioralSignal.event_type).filter_by(**scope))) == ["explicit"]
    sample_metrics(snapshot_sqlite_metrics())
    with telemetry_engine().connect() as conn:
        assert conn.exec_driver_sql("SELECT count(*) FROM writer_metrics").scalar() > 0


def test_workspace_shards_merge_after_resize_and_keep_user_filter(client, monkeypatch):
    from app.core.database import SessionLocal
    from app.services import sqlite_telemetry as telemetry
    from app.services.rsi_observer import count_behavioral_signals, list_behavioral_signals, observe_chat_turn_signal
    from uuid import uuid4

    workspace = str(uuid4())
    monkeypatch.setattr(telemetry.settings, "sqlite_telemetry_shards", 4)
    while telemetry._shard(workspace) == 0:
        workspace = str(uuid4())
    scope = dict(workspace_id=workspace, user_id="reader")
    with SessionLocal() as db:
        for count in (1, 4, 2):
            monkeypatch.setattr(telemetry.settings, "sqlite_telemetry_shards", count)
            for user in ("reader", "other"):
                observe_chat_turn_signal(db, workspace_id=workspace, user_id=user,
                                         session_id=str(uuid4()), user_message="read me")
            db.commit()
            telemetry.drain_observations()
        monkeypatch.setattr(telemetry.settings, "sqlite_telemetry_shards", 1)
        assert count_behavioral_signals(db, **scope) == 3
        assert len(list_behavioral_signals(db, **scope, limit=2)) == 2
        assert all(row.user_id == "reader" for row in list_behavioral_signals(db, **scope))
