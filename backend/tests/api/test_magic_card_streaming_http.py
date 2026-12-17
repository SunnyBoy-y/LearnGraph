"""Exercise real chat SSE persistence for Streaming HTML magic_card tool deltas."""
import json

from sqlalchemy import select

from app.providers.ports.model import ProviderStreamEvent
from app.services.chat import ChatService
from test_stream_ui_http import UIProvider


def test_magic_card_streams_incrementally_and_promotes_in_place(client, register_user, auth_headers, monkeypatch):
    from app.api.routers import chat as router
    from app.domain.models import MessagePartRecord

    services = []
    saw_streaming_part = []

    full_args = {
        "title": "今日学习计划",
        "card_id": "cet6-plan",
        "display_mode": "inline",
        "height_mode": "auto",
        "preview_html": (
            "<style>.card{padding:12px;border:1px solid var(--border);border-radius:8px}</style>"
            '<div class="card">'
            "<h3>今日学习计划</h3>"
            '<div class="task">高频核心词汇 · 20 分钟</div>'
            '<div class="task">听力专项训练 · 25 分钟</div>'
            "<script>window.__cardReady = true;</script>"
            "</div>"
        ),
    }
    raw_args = json.dumps(full_args, ensure_ascii=True)

    class MagicCardProvider(UIProvider):
        def stream_chat(self, messages, **kwargs):
            if messages[-1].role == "tool":
                yield ProviderStreamEvent("text_delta", content="已为你生成流式学习计划卡片。")
                yield ProviderStreamEvent("completed", finish_reason="stop")
                return
            split_a = raw_args.index("</div>") + 6
            pieces = [raw_args[:split_a], raw_args[split_a:]]
            for idx, piece in enumerate(pieces):
                yield ProviderStreamEvent(
                    "tool_call_delta",
                    tool_calls=[
                        {
                            "id": "mc_call_1",
                            "index": 0,
                            "function": {"name": "canvas_emit_magic_card", "arguments": piece},
                        }
                    ],
                )
                if idx == 0:
                    service = services[-1]
                    parts = list(
                        service.db.scalars(
                            select(MessagePartRecord).where(
                                MessagePartRecord.part_type == "magic_card",
                                MessagePartRecord.workspace_id == service.workspace_id,
                            )
                        )
                    )
                    assert len(parts) == 1
                    assert parts[0].status == "streaming"
                    assert parts[0].data["stream_state"] == "streaming"
                    assert ".card{padding:12px" in parts[0].data["stream_styles"]
                    assert "<script" not in parts[0].data["stream_body_html"]
                    saw_streaming_part.append(parts[0].id)
            yield ProviderStreamEvent(
                "tool_calls",
                tool_calls=[
                    {
                        "id": "mc_call_1",
                        "type": "function",
                        "function": {"name": "canvas_emit_magic_card", "arguments": raw_args},
                    }
                ],
            )
            yield ProviderStreamEvent("completed", finish_reason="tool_calls")

    provider = MagicCardProvider()

    def factory(db, context, settings, **kwargs):
        # The fake provider inspects the preceding delta before emitting the next one.
        settings = settings.model_copy(update={"stream_delta_window_ms": 0})
        service = ChatService(db, context.workspace_id, context.principal.user_id, provider, settings=settings)
        service._build_fast_preface_provider = lambda: None
        from app.services.chat_service_factory import build_agent_tool_runtime

        service.agent_tool_runtime = build_agent_tool_runtime(db, context, settings)
        services.append(service)
        return service

    monkeypatch.setattr(router, "service", factory)

    token, workspace, _, _ = register_user()
    headers = auth_headers(token, workspace)
    session_id = client.post("/api/v1/sessions", json={"title": "Streaming HTML"}, headers=headers).json()["id"]

    response = client.post(
        f"/api/v1/sessions/{session_id}/messages/stream",
        json={"content": "生成一个今日学习计划卡片", "agent_mode": True},
        headers=headers,
    )
    assert response.status_code == 200
    body = response.text

    assert saw_streaming_part, "Expected a streaming magic_card part before tool commit"
    assert "magic_card.mount" in body
    assert "part.replaced" in body

    messages = client.get(f"/api/v1/sessions/{session_id}/messages", headers=headers).json()["items"]
    assistant = next(msg for msg in messages if msg["role"] == "assistant")
    card_parts = [p for p in assistant["parts"] if p["type"] == "magic_card"]
    # One stable part promoted in-place rather than duplicated.
    assert len(card_parts) == 1
    assert card_parts[0]["id"] == saw_streaming_part[0]
    assert card_parts[0]["status"] == "completed"
    assert card_parts[0]["data"]["stream_state"] == "ready"
    assert "<script>window.__cardReady = true;</script>" in card_parts[0]["data"]["preview_html"]
