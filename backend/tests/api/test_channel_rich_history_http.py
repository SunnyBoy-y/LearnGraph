from uuid import uuid4

import pytest

from app.core.database import SessionLocal
from app.domain.im_models import ChannelConversation, ChannelMessage, IMBinding
from app.domain.models import ChatSession, Message, Workspace
from app.services.channel_hub import create_outbound_channel_message
from app.services.im_receipts import send_text_with_quote_cache


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
def test_rich_history_http_preserves_exact_output_and_access_scope(
    client, register_user, auth_headers, platform,
):
    token, workspace_id, *_ = register_user(f"rich{platform}")
    peer_token, peer_workspace, *_ = register_user(f"peer{platform}")
    headers = auth_headers(token, workspace_id)
    with SessionLocal() as db:
        owner_id = db.get(Workspace, workspace_id).owner_user_id
        source = ChatSession(workspace_id=workspace_id, title="Canvas source")
        db.add(source)
        db.flush()
        binding = IMBinding(workspace_id=workspace_id, user_id=owner_id, session_id=source.id,
            connection=f"{platform}:{uuid4().hex}", sender="synthetic-owner")
        answer = Message(workspace_id=workspace_id, session_id=source.id, role="assistant", status="completed",
            parts=[
                {"id": "private", "type": "reasoning_content", "status": "completed", "sequence": 10, "content": "PRIVATE REASONING"},
                {"id": "before", "type": "text", "status": "completed", "sequence": 11, "content": "Before the canvas."},
                {"id": "canvas", "type": "magic_card", "status": "completed", "sequence": 12,
                 "data": {"title": "Canvas", "preview_html": "<main>Saved canvas</main>",
                          "subapp_session_id": "old-session", "trusted_renderer": {"token": "PRIVATE CAPABILITY"}}},
                {"id": "quiz", "type": "quiz", "status": "completed", "sequence": 13, "data": {
                    "prompt": "Which protocol?", "options": [{"id": "a", "label": "TCP"}, {"id": "b", "label": "HTTP"}],
                    "ui_state": {"answer": "a", "submitted": True}}},
                {"id": "after", "type": "text", "status": "completed", "sequence": 14, "content": "After the canvas."},
            ])
        db.add_all([binding, answer])
        db.flush()
        message, _ = create_outbound_channel_message(db, binding=binding, text="Native summary",
            source_session_id=source.id, source_message_id=answer.id,
            media_parts=[{"kind": "file", "file_id": "native-file", "filename": "answer.html"}], initial_status="accepted")
        db.commit()
        conversation_id, message_id, source_id = message.conversation_id, message.id, source.id
        conversation = db.get(ChannelConversation, conversation_id)
        send_text_with_quote_cache(db, binding=binding, conversation=conversation,
            route={"receive_id": binding.sender, "receive_id_type": "peer" if platform == "wechat" else "open_id"},
            text="Native summary", nonce="native-http-fixture", transport=lambda *args, **kwargs: "native-http-receipt",
            transport_kwargs={}, channel_message_id=message_id)
        inbound = ChannelMessage(workspace_id=workspace_id, conversation_id=conversation_id,
            direction="inbound", sender_role="user", text="Follow-up", reply_to_message_id=message_id,
            reply_to_preview={"sender": "Assistant", "text": "Native summary",
                "_lg_quote_native_id": "native-http-receipt", "_lg_batch_refs": ["private-event"]})
        db.add(inbound)
        db.commit()

    url = f"/api/v1/im/hub/conversations/{conversation_id}/messages"
    response = client.get(url, headers=headers)
    assert response.status_code == 200, response.text
    entry = next(item for item in response.json()["messages"] if item["id"] == message_id)
    assert entry["id"] == message_id and entry["text"] == "Native summary"
    assert [p["id"] for p in entry["rich_parts"]] == ["before", "canvas", "quiz", "after"]
    assert [p["sequence"] for p in entry["rich_parts"]] == [11, 12, 13, 14]
    assert entry["rich_parts"][2]["data"]["ui_state"] == {"answer": "a", "submitted": True}
    assert len(entry["parts"]) == 1 and entry["parts"][0]["part_type"] == "file"
    assert entry["delivery_status"] == "accepted" and not entry["can_retry"]
    quoted = next(item for item in response.json()["messages"] if item["direction"] == "inbound")
    assert quoted["reply_to_message_id"] == message_id
    assert quoted["reply_to_preview"] == {"sender": "Assistant", "text": "Native summary"}
    assert "quote_anchor" not in response.text and "_lg_" not in response.text
    assert "PRIVATE" not in response.text and "old-session" not in response.text
    assert client.get(url).status_code in (401, 422)
    assert client.get(url, headers=auth_headers(peer_token, peer_workspace)).status_code == 404
    assert client.get(url, headers=auth_headers(peer_token, workspace_id)).status_code in (403, 404)

    deleted = client.post(f"/api/v1/sessions/{source_id}/delete", headers=headers,
        json={"confirmation_text": "Canvas source"})
    assert deleted.status_code == 200, deleted.text
    restored = client.get(url, headers=headers)
    assert restored.status_code == 200, restored.text
    historical = next(item for item in restored.json()["messages"] if item["id"] == message_id)
    assert historical["source_session_exists"] is False
    assert historical["rich_parts"] == entry["rich_parts"]
    assert historical["parts"] == entry["parts"]
