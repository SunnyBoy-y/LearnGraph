from app.core.database import SessionLocal
from app.domain.models import Message


def test_side_reference_is_scoped_to_selected_source(client, register_user, auth_headers, stub_chat_service):
    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)

    def create(**values):
        response = client.post("/api/v1/sessions", headers=headers, json=values)
        assert response.status_code == 201, response.text
        return response.json()

    source = create(title="操作系统概论")
    other = create(title="另一个会话")
    side = create(title="侧边追问", session_kind="side", parent_session_id=source["id"], reference_session_id=source["id"])
    assert side["context_capsule"]["side_reference"]["session_id"] == source["id"]
    with SessionLocal() as db:
        first = Message(workspace_id=workspace, session_id=source["id"], role="assistant", content="分时系统轮换 CPU。", status="completed", parts=[])
        second = Message(workspace_id=workspace, session_id=other["id"], role="assistant", content="不属于来源会话。", status="completed", parts=[])
        db.add_all([first, second])
        db.flush()
        first_id, second_id = first.id, second.id
        db.commit()

    stream_url = f"/api/v1/sessions/{side['id']}/messages/stream"
    mixed = client.post(stream_url, headers=headers, json={"content": "继续解释", "conversation_reference": {"session_id": source["id"], "message_ids": [first_id, second_id]}})
    assert mixed.status_code == 409, mixed.text
    valid = client.post(stream_url, headers=headers, json={"content": "继续解释", "conversation_reference": {"session_id": source["id"], "message_ids": [first_id]}})
    assert valid.status_code == 200, valid.text
    page = client.get(f"/api/v1/sessions/{side['id']}/messages?compact=false", headers=headers).json()
    user_message = next(item for item in page["items"] if item["role"] == "user")
    quote = next(part for part in user_message["parts"] if part["type"] == "selection_quote")
    assert quote["content"] == "分时系统轮换 CPU。"
    assert quote["data"]["source_message_id"] == first_id
