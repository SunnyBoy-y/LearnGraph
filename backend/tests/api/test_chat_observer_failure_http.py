from sqlalchemy import event
from sqlalchemy.exc import OperationalError


def test_observer_write_failure_still_completes_and_persists_chat(
    client, register_user, auth_headers, stub_chat_service,
):
    from app.core.database import engine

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
