from datetime import timedelta

import pytest

from app.core.database import SessionLocal
from app.domain.models import Message, utc_now


@pytest.mark.parametrize("source_role", ["assistant", "user"])
def test_branch_inherits_reply_but_excludes_replaced_user_prompt(
    client, register_user, auth_headers, source_role
):
    token, workspace_id, _, _ = register_user(f"branch_{source_role}")
    headers = auth_headers(token, workspace_id)
    response = client.post("/api/v1/sessions", headers=headers, json={"title": "分支测试"})
    assert response.status_code == 201, response.text
    parent_id = response.json()["id"]

    reply_parts = [
        {"id": "branch-reply-text", "type": "text", "status": "completed", "content": "选中的回复", "data": {}}
    ]
    with SessionLocal() as db:
        started = utc_now() - timedelta(minutes=1)
        rows = [
            ("user", "上一轮问题", []),
            ("assistant", "上一轮回复", []),
            ("user", "这个 PPT 主要讲什么？", []),
            ("assistant", "选中的回复", reply_parts),
            ("user", "分支点之后的问题", []),
        ]
        messages = [
            Message(
                workspace_id=workspace_id,
                session_id=parent_id,
                role=role,
                content=content,
                parts=parts,
                status="completed",
                created_at=started + timedelta(seconds=index),
            )
            for index, (role, content, parts) in enumerate(rows)
        ]
        db.add_all(messages)
        db.flush()
        message_ids = [message.id for message in messages]
        db.commit()

    user_id, reply_id = message_ids[2:4]
    source_id = reply_id if source_role == "assistant" else user_id
    response = client.post(
        f"/api/v1/sessions/{parent_id}/messages/{source_id}/branch", headers=headers, json={}
    )
    assert response.status_code == 201, response.text
    branch = response.json()
    assert branch["source_message_id"] == source_id
    timeline_url = f"/api/v1/sessions/{branch['id']}/messages"
    response = client.get(timeline_url, headers=headers, params={"limit": 2})
    assert response.status_code == 200, response.text
    page = response.json()
    if source_role == "assistant":
        assert [item["id"] for item in page["items"]] == [user_id, reply_id]
        assert page["items"][-1]["content"] == "选中的回复"
        assert page["items"][-1]["parts"] == reply_parts
        assert page["has_more_before"] is True
        response = client.get(
            timeline_url, headers=headers, params={"before_id": page["oldest_id"], "limit": 2}
        )
        assert response.status_code == 200, response.text
        assert [item["id"] for item in response.json()["items"]] == message_ids[:2]
    else:
        assert [item["id"] for item in page["items"]] == message_ids[:2]
        assert page["has_more_before"] is False
