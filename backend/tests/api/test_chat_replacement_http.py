"""New retries replace answers; editing resends in the original session."""

import json

import pytest
from sqlalchemy import select

from app.core.database import SessionLocal
from app.domain.models import Message, MessagePartRecord, MessageStreamEvent, MessageVersion


def _turn(client, register_user, auth_headers):
    token, workspace_id, _, _ = register_user("replace")
    headers = auth_headers(token, workspace_id)
    response = client.post("/api/v1/sessions", headers=headers, json={"title": "原会话"})
    assert response.status_code == 201, response.text
    session_id = response.json()["id"]
    url = f"/api/v1/sessions/{session_id}/messages"
    response = client.post(f"{url}/stream", headers=headers, json={"content": "原问题"})
    assert response.status_code == 200, response.text
    rows = client.get(url, headers=headers).json()["items"]
    return headers, session_id, url, rows[0], rows[1]


def _events(response):
    return [json.loads(line[5:]) for line in response.text.splitlines() if line.startswith("data:")]


def test_repeated_retry_discards_answer_snapshots_and_replay(
    client, register_user, auth_headers, stub_chat_service
):
    headers, sid, url, user, answer = _turn(client, register_user, auth_headers)
    original = client.get(f"{url}/{answer['id']}/versions", headers=headers).json()[0]
    for revision in (2, 3):
        response = client.post(f"{url}/{answer['id']}/retry", headers=headers, json={})
        assert response.status_code == 200, response.text
        assert any(event["type"] == "message.completed" for event in _events(response))
        versions = client.get(f"{url}/{answer['id']}/versions", headers=headers).json()
        assert len(versions) == 1
        assert versions[0]["version"] == revision
        assert len(client.get(url, headers=headers).json()["items"]) == 2
    response = client.get(
        f"{url}/{answer['id']}", headers=headers,
        params={"message_version_id": original["id"]},
    )
    assert response.status_code == 410
    with SessionLocal() as db:
        assert db.scalar(select(MessagePartRecord).where(MessagePartRecord.message_version_id == original["id"])) is None
        assert db.scalar(select(MessageStreamEvent).where(MessageStreamEvent.message_version_id == original["id"])) is None
        tombstone = db.get(MessageVersion, original["id"])
        assert tombstone.status == "replaced"
        assert set(tombstone.provider_trace) == {"replaced_by_version_id"}


def test_retry_keeps_preexisting_older_history(
    client, register_user, auth_headers, stub_chat_service
):
    headers, sid, url, user, answer = _turn(client, register_user, auth_headers)
    old = client.get(f"{url}/{answer['id']}/versions", headers=headers).json()[0]
    with SessionLocal() as db:
        message = db.get(Message, answer["id"])
        message.version = 2
        latest = MessageVersion(workspace_id=message.workspace_id, message_id=message.id, version=2, status="completed")
        db.add(latest)
        db.flush()
        db.add(MessagePartRecord(workspace_id=message.workspace_id, message_version_id=latest.id, ordinal=0, part_type="text", status="completed", content="当前回答"))
        db.commit()
    response = client.post(f"{url}/{answer['id']}/retry", headers=headers, json={})
    assert response.status_code == 200, response.text
    versions = client.get(f"{url}/{answer['id']}/versions", headers=headers).json()
    assert [item["version"] for item in versions] == [1, 3]
    assert versions[0] == old


@pytest.mark.parametrize("without_answer", [False, True])
def test_edit_resends_in_place_without_creating_a_branch(
    client, register_user, auth_headers, stub_chat_service, monkeypatch, without_answer
):
    from model_stub import StubModelProvider

    prompts = []
    def stream_answer(self, prompt):
        prompts.append(prompt)
        yield "修改后的回答"
    headers, sid, url, user, answer = _turn(client, register_user, auth_headers)
    if without_answer:
        # Simulate a persisted question whose first generation never started.
        with SessionLocal() as db:
            row = db.get(Message, user["id"])
            new_user = Message(workspace_id=row.workspace_id, session_id=sid, role="user", content="未回答的问题", status="completed", parts=[])
            db.add(new_user)
            db.flush()
            version = MessageVersion(workspace_id=row.workspace_id, message_id=new_user.id, version=1, status="completed")
            db.add(version)
            db.flush()
            db.add(MessagePartRecord(workspace_id=row.workspace_id, message_version_id=version.id, ordinal=0, part_type="text", status="completed", content=new_user.content))
            db.commit()
            user = {"id": new_user.id}
    monkeypatch.setattr(StubModelProvider, "stream_answer", stream_answer)
    sessions_before = client.get("/api/v1/sessions", headers=headers).json()
    response = client.post(f"{url}/{user['id']}/retry", headers=headers, json={"edited_content": "修改后的问题"})
    assert response.status_code == 200, response.text
    assert any(event["type"] == "message.completed" for event in _events(response)), response.text
    rows = client.get(url, headers=headers).json()["items"]
    edited = next(item for item in rows if item["id"] == user["id"])
    reply = next(item for item in rows if item["parent_message_id"] == user["id"])
    assert edited["content"] == "修改后的问题"
    assert reply["content"] == "修改后的回答"
    assert reply["session_id"] == sid
    if not without_answer:
        assert reply["id"] == answer["id"]
        assert len(rows) == 2
    assert "修改后的问题" in prompts[-1]
    sessions_after = client.get("/api/v1/sessions", headers=headers).json()
    assert [s["id"] for s in sessions_after] == [s["id"] for s in sessions_before]
    snapshot = client.get(f"{url}/{user['id']}", headers=headers).json()
    assert snapshot["content"] == "修改后的问题"
    assert any(part["content"] == "修改后的问题" for part in snapshot["parts"] if part["type"] == "text")


def test_edit_preserves_non_text_parts_before_the_prompt(
    client, register_user, auth_headers, stub_chat_service
):
    headers, sid, url, user, answer = _turn(client, register_user, auth_headers)
    context = {"id": "existing-quote", "type": "selection_quote", "status": "completed",
               "content": "原有引用", "data": {"file_id": "quoted-file"}}
    with SessionLocal() as db:
        row = db.get(Message, user["id"])
        row.parts = [context, *row.parts]
        db.commit()
    response = client.post(
        f"{url}/{user['id']}/retry", headers=headers, json={"edited_content": "新的问题"},
    )
    assert response.status_code == 200, response.text
    assert any(event["type"] == "message.completed" for event in _events(response))
    edited = next(row for row in client.get(url, headers=headers).json()["items"] if row["id"] == user["id"])
    assert edited["parts"][0] == context
    assert next(part for part in edited["parts"] if part["type"] == "text")["content"] == "新的问题"


@pytest.mark.parametrize("content", ["", "x" * 50_001], ids=["empty", "too-long"])
def test_invalid_edit_does_not_change_history(
    client, register_user, auth_headers, stub_chat_service, content
):
    headers, sid, url, user, answer = _turn(client, register_user, auth_headers)
    response = client.post(f"{url}/{user['id']}/retry", headers=headers, json={"edited_content": content})
    assert response.status_code == 422
    rows = client.get(url, headers=headers).json()["items"]
    assert rows[0]["content"] == user["content"]
    assert rows[1]["content"] == answer["content"]
