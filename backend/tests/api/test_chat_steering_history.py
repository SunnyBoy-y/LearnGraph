"""Stop through HTTP, then continue from the persisted tool-batch prefix."""
from __future__ import annotations

import json

import pytest
from sqlalchemy import select

from app.core.database import SessionLocal
from app.domain.models import ContextSummary, Message, MessagePartRecord, MessageVersion
from app.providers.ports.model import ProviderStreamEvent
from app.services.chat import ChatService


@pytest.mark.parametrize("retry", [False, True], ids=["new-turn", "retry-turn"])
def test_http_stop_retains_completed_tools_for_the_followup(
    client, register_user, auth_headers, stub_chat_service, monkeypatch, retry,
):
    from app.api.routers import chat as router

    phase = {"value": "setup" if retry else "work"}
    captured = []
    executed = []
    cancelled = []

    def factory(*args, **kwargs):
        service = stub_chat_service(*args, **kwargs)
        base = type(service.model_provider)

        class Provider(base):
            supports_structured_chat = True
            supports_agent_tools = True
            context_window_tokens = 256_000

            def stream_chat(self, messages, **options):
                captured.append(list(messages))
                if phase["value"] == "work":
                    yield ProviderStreamEvent("tool_calls", tool_calls=[{
                        "id": cid, "type": "function", "function": {
                            "name": "sandbox_exec", "arguments": json.dumps({"command": command}),
                        },
                    } for cid, command in [("prepare-1", "prepare"), ("publish-2", "publish")]])
                else:
                    yield ProviderStreamEvent("text_delta", content="Continue using work/ready.json.")
                yield ProviderStreamEvent("completed", finish_reason="stop")

        service.model_provider = Provider()
        return service

    monkeypatch.setattr(router, "service", factory)
    monkeypatch.setattr(ChatService, "_agent_tool_definitions", lambda *_a, **_k: [{
        "type": "function", "function": {"name": "sandbox_exec", "description": "fixture work",
            "parameters": {"type": "object", "properties": {"command": {"type": "string"}}}},
    }])
    monkeypatch.setattr(ChatService, "_agent_skill_package_instructions", lambda *_a, **_k: "")

    token, workspace, *_ = register_user()
    headers = auth_headers(token, workspace)
    created = client.post("/api/v1/sessions", headers=headers, json={"title": "Steering fixture"})
    assert created.status_code == 201, created.text
    sid = created.json()["id"]
    path = f"/api/v1/sessions/{sid}/messages"

    def execute(_service, tool_call, *_args, **_kwargs):
        executed.append(tool_call["id"])
        if tool_call["id"] == "publish-2":
            with SessionLocal() as db:
                running = db.scalar(select(Message).where(
                    Message.session_id == sid, Message.role == "assistant",
                    Message.status.in_(("streaming", "pending")),
                ))
                assert running is not None
                mid = running.id
            stopped = client.post(f"{path}/{mid}/cancel", headers=headers)
            assert stopped.status_code == 200, stopped.text
            cancelled.append(mid)
            return "LATE RESULT MUST NOT BE CLAIMED", {"status": "completed"}, []
        return "Prepared all 9 PPTs at work/ready.json", {"status": "completed"}, []

    monkeypatch.setattr(ChatService, "_execute_agent_tool", execute)
    response = client.post(f"{path}/stream", headers=headers,
                           json={"content": "Build a document from the 9 PPTs", "agent_mode": True})
    if retry:
        assert "event: message.completed" in response.text, response.text[-4000:]
        with SessionLocal() as db:
            mid = db.scalar(select(Message.id).where(Message.session_id == sid, Message.role == "assistant"))
        phase["value"] = "work"
        response = client.post(f"{path}/{mid}/retry", headers=headers, json={"agent_mode": True})
    assert response.status_code == 200, response.text
    assert "event: message.cancelled" in response.text, response.text[-4000:]
    assert len(cancelled) == 1 and executed == ["prepare-1", "publish-2"]
    mid = cancelled[0]
    with SessionLocal() as db:
        version = db.scalar(select(MessageVersion).where(MessageVersion.message_id == mid)
                            .order_by(MessageVersion.version.desc()))
        assert version.status == "cancelled"
        step = db.scalar(select(MessagePartRecord).where(
            MessagePartRecord.message_version_id == version.id, MessagePartRecord.part_type == "agent_step",
        ))
        assert step.status != "completed"
        assert [r["tool_call_id"] for r in step.data["tool_results"]] == ["prepare-1"]

    phase["value"] = "followup"
    continued = client.post(f"{path}/stream", headers=headers,
                            json={"content": "Use this layout and continue", "agent_mode": True})
    assert "event: message.completed" in continued.text, continued.text[-4000:]
    history = captured[-1]
    assert [c["id"] for m in history for c in m.tool_calls] == ["prepare-1"]
    assert [m.tool_call_id for m in history if m.role == "tool"] == ["prepare-1"]
    assert any("work/ready.json" in (m.content or "") for m in history if m.role == "tool")
    handoff = next(m for m in history if m.context_kind == "interrupted_turn")
    assert "publish-2" in handoff.content and "状态未知" in handoff.content
    assert "LATE RESULT MUST NOT BE CLAIMED" not in json.dumps([m.as_payload() for m in history])
    assert executed == ["prepare-1", "publish-2"]
    saved = client.get(f"{path}/{mid}", headers=headers)
    assert saved.status_code == 200 and saved.json()["status"] == "cancelled"

    compacted = client.post(f"/api/v1/sessions/{sid}/compact?agent_mode=true",
                            headers=headers, json={"force": True})
    assert compacted.status_code == 200 and not compacted.json()["skipped"], compacted.text
    with SessionLocal() as db:
        summary = db.scalar(select(ContextSummary).where(ContextSummary.session_id == sid)
                            .order_by(ContextSummary.version.desc()))
        assert mid in summary.source_message_ids
        assert "cancelled" in summary.summary and "work/ready.json" in summary.summary
    continued = client.post(f"{path}/stream", headers=headers,
                            json={"content": "Continue after compaction", "agent_mode": True})
    assert "event: message.completed" in continued.text, continued.text[-4000:]
    summary_messages = [m for m in captured[-1] if m.context_kind == "history_summary"]
    assert summary_messages and "work/ready.json" in summary_messages[0].content
    assert executed == ["prepare-1", "publish-2"]
