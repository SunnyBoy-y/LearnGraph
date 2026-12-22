"""Tests for the independent Channel Hub ledger, unified outbound attribution, dual-mode send, and retry."""
from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.api.deps import WorkspaceContext
from app.api.routers.im import (
    ChannelHubSendRequest,
    ImBindingModelRequest,
    hub_update_conversation_model,
    hub_conversations,
    hub_delete_conversation,
    hub_messages,
    hub_retry_message,
    hub_send,
)
from app.core.config import Settings
from app.core.database import Base
from app.core.errors import AppError
from app.core.migrations import MIGRATIONS
from app.core.security import Principal
from app.domain.im_models import (
    ChannelConversation,
    ChannelDeliveryRecord,
    ChannelMessage,
    ChannelMessagePart,
    IMBinding,
    IMChannelConfig,
    IMChannelState,
    IMInbound,
)
from app.domain.models import ChatSession, FileRecord, Tenant, User, Workspace
from app.services import im_channels as im
from app.services.channel_hub import create_outbound_channel_message
from app.services.im_media import store_im_bytes
from app.services.provider_secrets import encrypt_provider_secret
from app.services.channel_rich_content import SNAPSHOT_PART_TYPE


def _make_env(tmp_path: Path, *, database_url: str = "sqlite://"):
    from app.domain import im_models, migration_models, models  # noqa: F401

    engine = create_engine(database_url)
    Base.metadata.create_all(engine)
    db = Session(engine, expire_on_commit=False)
    settings = Settings(
        storage_root=tmp_path,
        secret_provider="environment",
        master_key="channel-hub-test-master-key-32bytes",
        durable_queue_enabled=True,
    )
    tenant = Tenant(id="t1", name="Tenant 1", status="active")
    user = User(
        id="u1",
        tenant_id="t1",
        username="alice",
        username_normalized="alice",
        display_name="Alice",
        password_hash="x",
        status="active",
    )
    ws = Workspace(
        id="w1",
        tenant_id="t1",
        name="Personal",
        workspace_kind="personal",
        owner_user_id="u1",
    )
    db.add_all([tenant, user, ws])

    enc = encrypt_provider_secret(
        settings,
        im.encode_wechat_secret_payload(
            bot_token="wx-tok",
            base_url="https://ilinkai.weixin.qq.com",
            ilink_user_id="wx_alice",
        ),
    )
    cfg = IMChannelConfig(
        provider="wechat",
        workspace_id="w1",
        user_id="u1",
        app_id="bot1",
        secret_ciphertext=enc.ciphertext,
        secret_algorithm=enc.algorithm,
        secret_key_provider=enc.key_provider,
        secret_key_version=enc.key_version,
        enabled=True,
    )
    db.add(cfg)
    db.flush()
    db.add(IMChannelState(config_id=cfg.id, context_token="ctx-tok-1"))
    binding = IMBinding(
        connection="wechat:bot1",
        sender="wx_alice",
        workspace_id="w1",
        user_id="u1",
    )
    db.add(binding)
    db.commit()

    principal = Principal("u1", "alice", "t1", "web", "Alice", False)
    ctx = WorkspaceContext(principal, ws, {"workspace.read", "workspace.write"})
    return db, settings, ctx, binding


@pytest.mark.parametrize('platform', ['wechat', 'feishu'])
@pytest.mark.parametrize('state,expected', [('sent', 'accepted'), ('failed', 'failed'), ('cancelled', 'failed'), ('exhausted', 'failed'), ('sending', 'sending')])
def test_hub_reconciles_stuck_delivery_from_durable_evidence(tmp_path, platform, state, expected):
    from app.domain.im_models import IMOutbound
    from app.domain.models import DurableJob
    db, settings, ctx, binding = _make_env(tmp_path)
    binding.connection = f'{platform}:bot1'
    inbound = IMInbound(workspace_id='w1', connection=binding.connection, binding_id=binding.id,
        message_id='reconcile-test', text='hello')
    db.add(inbound)
    db.flush()
    db.add(IMOutbound(id=inbound.id, workspace_id='w1', text='reply',
        status='sending' if state == 'exhausted' else state, receipt='receipt' if state == 'sent' else None))
    if state == 'exhausted':
        db.add(DurableJob(workspace_id='w1', kind='im.send', status='failed', payload={'id': inbound.id},
            dedupe_key=f'im.send:{inbound.id}', last_error='attempt_budget_exhausted'))
    msg, _ = create_outbound_channel_message(db, binding=binding, text='reply',
        external_message_id=f'im_outbound:{inbound.id}', initial_status='sending')
    db.commit()
    result = hub_messages(msg.conversation_id, db, ctx, q=None, limit=50)
    entry = next(item for item in result['messages'] if item['id'] == msg.id)
    assert entry['delivery_status'] == expected
    assert entry['can_retry'] == (expected == 'failed')
    db.expire_all()
    assert db.get(ChannelMessage, msg.id).delivery_status == expected


def _ready_rich_answer(db, binding, *, key, part_type, data, part_status="completed"):
    from app.domain.models import Message, MessagePartRecord, MessageSubmission, MessageVersion

    source = ChatSession(workspace_id=binding.workspace_id, title="Rich answer", session_kind="standalone")
    db.add(source)
    db.flush()
    binding.session_id = source.id
    question = Message(workspace_id=binding.workspace_id, session_id=source.id, role="user", content="绘制")
    answer = Message(workspace_id=binding.workspace_id, session_id=source.id, role="assistant", status="completed",
        content="", parts=[{"id": "output", "type": part_type, "status": part_status, "sequence": 0, "data": data}])
    db.add_all([question, answer])
    db.flush()
    version = MessageVersion(workspace_id=binding.workspace_id, message_id=answer.id, status="completed")
    db.add(version)
    db.flush()
    db.add(MessagePartRecord(workspace_id=binding.workspace_id, message_version_id=version.id, ordinal=0,
        part_type=part_type, status=part_status, data=data))
    submission = MessageSubmission(workspace_id=binding.workspace_id, session_id=source.id,
        idempotency_key_hash=im.digest(key), request_hash="request", user_message_id=question.id,
        assistant_message_id=answer.id, message_version_id=version.id, status="completed")
    db.add(submission)
    db.commit()
    return answer, submission


@pytest.fixture
def native_visuals():
    import io
    from PIL import Image

    output = io.BytesIO()
    Image.new("RGB", (80, 80), "white").save(output, "PNG")
    with (patch("app.services.im_visuals.render_visual_to_png", return_value=output.getvalue()),
          patch("app.services.im_wechat.send_image", return_value="image-receipt") as wechat,
          patch("app.services.im_feishu.send_image", return_value="image-receipt") as feishu):
        yield {"wechat": wechat, "feishu": feishu}


def _visual_answer_data(kind):
    return {
        "chart": {"title": "Weekly plan", "chart_type": "bar", "labels": ["A"], "series": [{"name": "Hours", "values": [2]}]},
        "svg": {"title": "Flow", "view_box": "0 0 320 180", "nodes": [{"id": "box", "tag": "rect", "attrs": {"width": "80", "height": "40"}, "text": ""}]},
        "ui": {"protocol": "suip/0.1", "block_id": "flow", "component": "graph", "revision": 1, "state": "completed",
               "props": {"title": "Flow"}, "nodes": [{"id": "a", "label": "A"}], "rows": [], "edges": [], "items": []},
        "magic_card": {"title": "Plan", "preview_html": "<main>Saved plan</main>"},
        "quiz": {"prompt": "选择传输层协议", "options": [{"id": "a", "label": "TCP", "is_correct": True}, {"id": "b", "label": "HTTP"}]},
    }[kind]


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
@pytest.mark.parametrize("kind,label", [("chart", "图表"), ("svg", "画布"), ("ui", "画布"), ("magic_card", "画布"), ("sandbox_artifact", "文件"), ("quiz", "题目")])
def test_inbound_completed_rich_only_answer_is_not_reported_as_empty(tmp_path, platform, kind, label, native_visuals):
    import json
    from app.domain.im_models import IMMessageContext, IMOutbound

    db, settings, ctx, binding = _make_env(tmp_path)
    binding.connection = f"{platform}:bot1"
    inbound = IMInbound(workspace_id=binding.workspace_id, connection=binding.connection,
        message_id="rich-only", binding_id=binding.id, text="绘制", authored_text="绘制")
    db.add(inbound)
    db.flush()
    if kind == "sandbox_artifact":
        file = store_im_bytes(db, ctx, settings, filename="canvas.html", content=b"<main>Plan</main>", mime_type="text/html")
        data = {"file_id": file.id, "filename": file.original_name, "mime_type": file.mime_type}
    else:
        data = _visual_answer_data(kind)
    answer, _ = _ready_rich_answer(db, binding, key=f"im:{inbound.id}", part_type=kind, data=data)
    with patch.object(im, "_target", return_value=(binding, ctx)), patch("app.services.chat_service_factory.build_chat_service") as factory:
        assert im.process(db, settings, inbound.id)
        assert im.process(db, settings, inbound.id)
        factory.return_value.create_stream.assert_not_called()
    outbound = db.get(IMOutbound, inbound.id)
    assert label in outbound.text and "LearnGraph" in outbound.text
    assert "没能生成答案" not in outbound.text
    ledger = db.scalar(select(ChannelMessage).where(ChannelMessage.external_message_id == f"im_outbound:{inbound.id}"))
    entry = next(m for m in hub_messages(ledger.conversation_id, db, ctx, q=None, limit=50)["messages"] if m["id"] == ledger.id)
    assert entry["source_message_id"] == answer.id
    assert entry["rich_parts"][0]["type"] == kind
    assert len(entry["parts"]) == (0 if kind == "quiz" else 1)
    expected_text = outbound.text
    if platform == "feishu":
        enc = encrypt_provider_secret(settings, "synthetic-secret")
        db.add(IMChannelConfig(provider="feishu", workspace_id="w1", user_id="u1", app_id="bot1",
            secret_ciphertext=enc.ciphertext, secret_algorithm=enc.algorithm,
            secret_key_provider=enc.key_provider, secret_key_version=enc.key_version, enabled=True))
    context = "synthetic-context" if platform == "wechat" else json.dumps({
        "chat_type": "p2p", "chat_id": "synthetic-chat", "message_id": "rich-only"})
    db.add(IMMessageContext(inbound_id=inbound.id, context_token=context))
    db.commit()
    transport = "app.services.im_wechat" if platform == "wechat" else "app.services.im_feishu"
    with patch.object(im, "_target", return_value=(binding, ctx)), patch(f"{transport}.send_text", return_value="native-receipt") as native, patch(f"{transport}.send_file", return_value="file-receipt") as native_file:
        im.deliver(db, inbound.id, settings)
        im.deliver(db, inbound.id, settings)
    assert native.call_count == 1 and native.call_args.args[1] == expected_text
    assert native_file.call_count == 0
    assert native_visuals[platform].call_count == (0 if kind == "quiz" else 1)
    delivered = next(m for m in hub_messages(ledger.conversation_id, db, ctx, q=None, limit=50)["messages"] if m["id"] == ledger.id)
    assert delivered["delivery_status"] == "accepted" and delivered["rich_parts"] == entry["rich_parts"]
    assert answer.content == ""
    db.close()


@pytest.mark.parametrize("part", [
    {"type": "reasoning_content", "status": "completed", "content": "Private reasoning"},
    {"type": "text", "status": "completed", "content": "Planning", "data": {"kind": "plan_narration"}},
    {"type": "chart", "status": "failed", "data": {"series": [1]}},
    {"type": "chart", "status": "streaming", "data": {"series": [1]}},
    {"type": "chart", "status": "completed", "data": {"title": "Only a title"}},
    {"type": "quiz", "status": "completed", "data": {"prompt": "   ", "options": ["A"]}},
    {"type": "quiz", "status": "completed", "data": {"prompt": "Question", "options": [{}]}},
    {"type": "quiz", "status": "completed", "data": {"prompt": "Question", "options": [""]}},
    {"type": "chart", "status": "completed", "data": {"series": [1], "artifact_registry": {"suppressed": True}}},
    {"type": "svg", "status": "completed", "data": {"nodes": [{"id": "unfinished"}]}},
    {"type": "ui", "status": "completed", "data": {"nodes": [{"id": "a"}], "state": "removed"}},
    {"type": "sandbox_artifact", "status": "completed", "data": {"file_id": "empty", "size_bytes": 0}},
    {"type": "magic_card", "status": "completed", "data": {"preview_html": "<main/>", "status": "error"}},
    {"type": {"malformed": True}, "status": "completed"},
])
def test_rich_only_notice_never_promotes_process_or_unavailable_output(part):
    from app.services.channel_rich_content import rich_only_reply_text

    assert rich_only_reply_text([part]) == ""


def test_rich_only_notice_uses_type_labels_not_model_titles_or_live_state():
    from app.services.channel_rich_content import rich_only_reply_text

    text = rich_only_reply_text([
        {"type": "chart", "status": "completed", "data": {**_visual_answer_data("chart"), "title": "PRIVATE <at user_id=all>"}},
        {"type": "component", "status": "completed", "data": {"component_type": "single_choice",
            "props": {"title": "Choose", "options": [{"id": "a", "label": "A"}]}, "state": {"selection": "a"}}},
    ])
    assert "图表" in text and "组件" in text
    assert "PRIVATE" not in text and "user_id" not in text and "selection" not in text


@pytest.mark.parametrize("kind", ["chart", "svg", "ui", "quiz"])
def test_hub_agent_delivers_rich_only_answer_with_web_snapshot(tmp_path, kind, native_visuals):
    from app.services.channel_hub import ensure_conversation_for_binding

    db, settings, ctx, binding = _make_env(tmp_path)
    answer, _ = _ready_rich_answer(db, binding, key="channel-hub-agent:rich-only", part_type=kind, data=_visual_answer_data(kind))
    conversation = ensure_conversation_for_binding(db, binding)
    db.commit()
    with patch("app.services.chat_service_factory.build_chat_service") as factory, patch("app.services.im_wechat.send_text", return_value="receipt") as native:
        factory.return_value.create_stream.return_value = iter(())
        result = hub_send(conversation.id, ChannelHubSendRequest(mode="agent", text="绘制", idempotency_key="rich-only"), db, ctx, settings)
    assert result["ok"] and native.call_count == 1
    assert "LearnGraph" in native.call_args.args[1]
    assert result["message"]["source_message_id"] == answer.id
    assert result["message"]["rich_parts"][0]["type"] == kind
    assert len(result["message"]["parts"]) == (0 if kind == "quiz" else 1)
    assert native_visuals["wechat"].call_count == (0 if kind == "quiz" else 1)
    assert result["message"]["delivery_status"] == "accepted"
    db.close()


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
def test_fresh_native_svg_flows_through_actual_chat_service(tmp_path, platform, native_visuals):
    from app.domain.im_models import IMOutbound
    from app.domain.models import Message, MessageSubmission
    from app.providers.ports.model import ProviderStreamEvent
    from app.services.chat import ChatService

    db, settings, ctx, binding = _make_env(tmp_path)
    binding.connection = f"{platform}:bot1"
    row = IMInbound(workspace_id=binding.workspace_id, connection=binding.connection,
        binding_id=binding.id, message_id="fresh-svg", text="绘制一个流程图", authored_text="绘制一个流程图")
    db.add(row)
    db.commit()
    svg = '\n'.join([':::svg flow', '{"viewBox":[0,0,320,180],"title":"Flow"}',
        '{"id":"box","tag":"rect","attrs":{"x":16,"y":16,"width":80,"height":40,"fill":"#dbeafe"}}',
        '{"id":"label","tag":"text","attrs":{"x":20,"y":40,"font-size":16},"text":"channel-node-c51a"}', ':::'])
    calls = []
    prompts = []
    class Provider:
        available = True
        provider_id = "local_mock"
        model_id = "local-mock"
        remote_capability = False
        thinking_mode = "off"
        actual_reasoning_effort = None
        supports_structured_chat = True
        search_route = "disabled"
        last_usage = {}
        def stream_chat(self, messages, *args, **kwargs):
            calls.append(True)
            prompts.append("\n".join(str(message.content or "") for message in messages))
            content = svg if len(calls) == 1 else "已说明上图中的步骤。"
            for offset in range(0, len(content), 17):
                yield ProviderStreamEvent(type="text_delta", content=content[offset:offset + 17])
            yield ProviderStreamEvent(type="completed", finish_reason="stop")
        def stream_answer(self, prompt, *args, **kwargs):
            calls.append(True)
            prompts.append(prompt)
            yield svg if len(calls) == 1 else "已说明上图中的步骤。"
        def generate_json(self, *args, **kwargs): return {}
    def build(db, **kwargs):
        return ChatService(db, ctx.workspace_id, binding.user_id, Provider(), settings=settings)
    with patch.object(im, "_target", return_value=(binding, ctx)), patch("app.services.chat_service_factory.build_chat_service", build), patch("app.services.durable_queue.enqueue_memory_extraction"):
        assert im.process(db, settings, row.id)
        assert im.process(db, settings, row.id)
    assert len(calls) == 1
    submission = db.scalar(select(MessageSubmission).where(MessageSubmission.idempotency_key_hash == im.digest(f"im:{row.id}")))
    assert submission.status == "completed"
    answer = db.get(Message, submission.assistant_message_id)
    assert any(p["type"] == "svg" and p["status"] == "completed" for p in answer.parts)
    native_text = db.get(IMOutbound, row.id).text
    assert "没能生成答案" not in native_text and ":::svg" not in native_text and "viewBox" not in native_text
    ledger = db.scalar(select(ChannelMessage).where(ChannelMessage.external_message_id == f"im_outbound:{row.id}"))
    entry = next(m for m in hub_messages(ledger.conversation_id, db, ctx, q=None, limit=50)["messages"] if m["id"] == ledger.id)
    assert any(p["type"] == "svg" and p["data"]["view_box"] == "0 0 320 180" for p in entry["rich_parts"])
    original_content = answer.content
    followup = IMInbound(workspace_id=binding.workspace_id, connection=binding.connection,
        binding_id=binding.id, message_id="svg-followup", text="解释刚才那张图中的步骤", authored_text="解释刚才那张图中的步骤")
    db.add(followup)
    db.commit()
    with patch.object(im, "_target", return_value=(binding, ctx)), patch("app.services.chat_service_factory.build_chat_service", build), patch("app.services.durable_queue.enqueue_memory_extraction"):
        assert im.process(db, settings, followup.id)
    assert len(calls) == 2
    label = "微信" if platform == "wechat" else "飞书"
    assert all(f"当前消息来自{label}（{platform}）" in prompt for prompt in prompts)
    assert all(f"channel='{platform}'" in prompt for prompt in prompts)
    assert "channel-node-c51a" in prompts[1]
    db.refresh(answer)
    assert answer.content == original_content
    db.close()


@pytest.mark.parametrize("kind", ["svg", "quiz"])
def test_visual_output_survives_plain_and_readonly_history_projection(tmp_path, kind):
    from app.domain.models import ContextSummary
    from app.services.chat import ChatService
    from app.services.context_compaction import build_structured_mechanical_summary

    db, settings, ctx, binding = _make_env(tmp_path)
    data = _visual_answer_data(kind)
    marker = "visual-context-marker-73bf"
    if kind == "svg":
        data["nodes"].append({"id": "label", "tag": "text", "attrs": {"x": "20", "y": "40"}, "text": marker})
    else:
        data["prompt"] = marker
    answer, _ = _ready_rich_answer(db, binding, key="visual-history", part_type=kind, data=data)
    provider = SimpleNamespace(provider_id="local_mock", model_id="local-mock", available=False,
        remote_capability=False, thinking_mode="off", actual_reasoning_effort=None, search_route="disabled")
    service = ChatService(db, ctx.workspace_id, binding.user_id, provider, settings=settings)
    prompt, _ = service._build_model_prompt(binding.session_id, "解释上面的内容", include_memory=False, prepared_context="")
    assert marker in prompt
    replay = service._structured_history_messages(binding.session_id, include_execution_state=False)
    assert marker in "\n".join(message.content or "" for message in replay)
    assert marker in service._message_context_estimate_text(answer)
    assert marker in build_structured_mechanical_summary([answer])
    timeline = service._session_timeline(binding.session_id)
    db.add(ContextSummary(workspace_id=ctx.workspace_id, session_id=binding.session_id, version=1, kind="model",
        source_message_ids=[message.id for message in timeline],
        source_hash=service._hash("\n".join(f"{message.id}:{message.content}" for message in timeline)),
        summary="Earlier discussion.", estimated_tokens_before=100, estimated_tokens_after=4))
    db.commit()
    cached_prompt, _ = service._build_model_prompt(binding.session_id, "解释上面的内容", include_memory=False, prepared_context="")
    assert marker in cached_prompt
    cached_messages, _ = service._build_structured_messages(binding.session_id, "解释上面的内容", agent_mode_enabled=False)
    assert marker in "\n".join(message.content or "" for message in cached_messages)
    assert answer.content == ""
    db.close()


@pytest.mark.parametrize("mode", ["inbound", "hub"])
@pytest.mark.parametrize("original_kind", ["chart", "text"])
def test_channel_output_is_bound_to_original_completed_version(tmp_path, mode, original_kind, native_visuals):
    from app.domain.im_models import IMOutbound
    from app.domain.models import MessagePartRecord
    from app.services.channel_hub import ensure_conversation_for_binding

    db, settings, ctx, binding = _make_env(tmp_path)
    row = IMInbound(workspace_id="w1", connection=binding.connection, binding_id=binding.id,
        message_id="original-version", text="绘制", authored_text="绘制")
    db.add(row)
    db.flush()
    key = f"im:{row.id}" if mode == "inbound" else "channel-hub-agent:original-version"
    data = _visual_answer_data("chart") if original_kind == "chart" else {"kind": "final_answer"}
    answer, submission = _ready_rich_answer(db, binding, key=key, part_type=original_kind, data=data)
    original = db.scalar(select(MessagePartRecord).where(MessagePartRecord.message_version_id == submission.message_version_id))
    if original_kind == "text":
        original.content = "Original answer."
    answer.version = 2
    answer.content = "NEWER ANSWER MUST NOT REPLACE THE SENT VERSION"
    answer.parts = [{"id": "newer", "type": "text", "status": "completed", "content": answer.content}]
    db.commit()
    with patch("app.services.chat_service_factory.build_chat_service") as factory:
        factory.return_value.create_stream.return_value = iter(())
        if mode == "inbound":
            with patch.object(im, "_target", return_value=(binding, ctx)):
                assert im.process(db, settings, row.id)
            native_text = db.get(IMOutbound, row.id).text
            ledger = db.scalar(select(ChannelMessage).where(ChannelMessage.external_message_id == f"im_outbound:{row.id}"))
            entry = next(m for m in hub_messages(ledger.conversation_id, db, ctx, q=None, limit=50)["messages"] if m["id"] == ledger.id)
        else:
            conversation = ensure_conversation_for_binding(db, binding)
            db.commit()
            with patch("app.services.im_wechat.send_text", return_value="receipt") as native:
                result = hub_send(conversation.id, ChannelHubSendRequest(mode="agent", text="绘制", idempotency_key="original-version"), db, ctx, settings)
            native_text = native.call_args.args[1]
            entry = result["message"]
    assert "NEWER ANSWER" not in native_text
    assert "图表" in native_text if original_kind == "chart" else native_text == "Original answer."
    assert entry["rich_parts"][0]["type"] == original_kind
    assert "NEWER ANSWER" not in str(entry["rich_parts"])
    db.close()


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
def test_channel_rich_snapshot_preserves_order_without_changing_native_delivery(tmp_path, platform):
    from app.domain.models import Message
    from app.services.channel_hub import update_outbound_delivery_status

    db, _, ctx, binding = _make_env(tmp_path)
    binding.connection = f"{platform}:bot1"
    chat = ChatSession(workspace_id="w1", title="Canvas source")
    db.add(chat)
    db.flush()
    parts = [
        {"id": "private", "type": "reasoning_content", "status": "completed", "content": "DO NOT EXPORT"},
        {"id": "intro", "type": "text", "status": "completed", "content": "Before **canvas**"},
        {"id": "figure", "type": "svg", "status": "completed", "data": {"svg_markup": "<svg/>", "title": "Diagram"}},
        {"id": "chart", "type": "chart", "status": "completed", "data": {"chart_type": "bar"}},
        {"id": "html", "type": "magic_card", "status": "completed", "data": {
            "preview_html": "<h1>HTML</h1>", "chat_session_id": chat.id, "subapp_mode": True,
            "interaction_contract": {}, "trusted_renderer": {"token": "NEVER EXPORT"},
        }},
        {"id": "call", "type": "tool_call", "status": "completed", "data": {"arguments": "PRIVATE"}},
        {"id": "approval", "type": "user_confirmation", "status": "completed", "data": {"token": "PRIVATE"}},
        {"id": "pending", "type": "image", "status": "streaming"},
        {"id": "end", "type": "text", "status": "completed", "content": "After canvas"},
    ]
    answer = Message(workspace_id="w1", session_id=chat.id, role="assistant", status="completed", parts=parts)
    db.add(answer)
    db.flush()
    msg, _ = create_outbound_channel_message(db, binding=binding, text="Native summary",
        media_parts=[{"kind": "file", "file_id": "native-file", "filename": "answer.html"}],
        source_session_id=chat.id, source_message_id=answer.id)
    db.commit()
    update_outbound_delivery_status(db, channel_message_id=msg.id, status="partial_failed",
        part_outcomes=[(0, "failed", None, "retry native file")])
    db.commit()
    listed = hub_messages(msg.conversation_id, db, ctx, q=None, limit=50)["messages"][0]
    assert listed["text"] == "Native summary"
    assert len(listed["parts"]) == 1 and listed["parts"][0]["delivery_status"] == "failed"
    assert [p["id"] for p in listed["rich_parts"]] == ["intro", "figure", "chart", "html", "end"]
    assert [p["sequence"] for p in listed["rich_parts"]] == [1, 2, 3, 4, 8]
    assert listed["rich_parts"][3]["data"] == {"preview_html": "<h1>HTML</h1>"}
    snapshot = db.scalar(select(ChannelMessagePart).where(
        ChannelMessagePart.channel_message_id == msg.id, ChannelMessagePart.part_type == SNAPSHOT_PART_TYPE))
    assert snapshot.delivery_status == "not_applicable" and snapshot.file_id is None
    db.delete(answer)
    db.delete(chat)
    db.commit()
    restored = hub_messages(msg.conversation_id, db, ctx, q=None, limit=50)["messages"][0]
    assert restored["rich_parts"] == listed["rich_parts"]
    assert restored["source_session_exists"] is False
    db.close()


def test_rich_source_cannot_cross_workspace_or_session(tmp_path):
    from app.domain.models import Message
    from app.services.channel_rich_content import source_parts

    db, _, _, _ = _make_env(tmp_path)
    chat = ChatSession(workspace_id="other", title="Other workspace")
    db.add(chat)
    db.flush()
    message = Message(workspace_id="other", session_id=chat.id, role="assistant", status="completed",
        parts=[{"type": "text", "status": "completed", "content": "PRIVATE"}])
    db.add(message)
    db.flush()
    assert source_parts(db, workspace_id="w1", session_id=chat.id, message_id=message.id) == []
    assert source_parts(db, workspace_id="other", session_id="wrong-session", message_id=message.id) == []
    db.close()


def test_regular_im_reply_links_the_exact_generated_answer(tmp_path):
    from app.domain.models import Message, MessagePartRecord, MessageSubmission, MessageVersion

    db, _, ctx, binding = _make_env(tmp_path)
    im.intake(db, binding.connection, binding.sender, "rich-in", "show a diagram", context_token="ctx")
    row = db.scalar(select(IMInbound).where(IMInbound.message_id == "rich-in"))
    chat = ChatSession(workspace_id="w1", title="Source")
    db.add(chat)
    db.flush()
    binding.session_id = chat.id
    question = Message(workspace_id="w1", session_id=chat.id, role="user", content="show a diagram")
    answer = Message(workspace_id="w1", session_id=chat.id, role="assistant", status="completed",
        parts=[{"id": "diagram", "type": "svg", "status": "completed", "data": {"svg_markup": "<svg/>"}}])
    db.add_all([question, answer])
    db.flush()
    version = MessageVersion(workspace_id="w1", message_id=answer.id, status="completed")
    db.add(version)
    db.flush()
    db.add(MessagePartRecord(workspace_id="w1", message_version_id=version.id, ordinal=0,
        part_type="svg", status="completed", data={"svg_markup": "<svg/>"}))
    db.add(MessageSubmission(workspace_id="w1", session_id=chat.id,
        idempotency_key_hash=im.digest(f"im:{row.id}"), request_hash="request",
        user_message_id=question.id, assistant_message_id=answer.id, message_version_id=version.id, status="completed"))
    db.commit()
    from app.services.channel_hub import ensure_conversation_for_binding
    conv = ensure_conversation_for_binding(db, binding)
    assert im._queue_reply(db, row, binding, conv, "Native summary", []) is True
    messages = hub_messages(conv.id, db, ctx, q=None, limit=50)["messages"]
    outbound = next(m for m in messages if m["direction"] == "outbound")
    assert outbound["source_message_id"] == answer.id
    assert outbound["rich_parts"][0]["type"] == "svg"
    # Pre-upgrade ledgers omitted source_message_id but kept the exact inbound key.
    archived = db.get(ChannelMessage, outbound["id"])
    archived.source_message_id = None
    snapshot = db.scalar(select(ChannelMessagePart).where(
        ChannelMessagePart.channel_message_id == archived.id, ChannelMessagePart.part_type == SNAPSHOT_PART_TYPE))
    db.delete(snapshot)
    db.commit()
    restored = next(m for m in hub_messages(conv.id, db, ctx, q=None, limit=50)["messages"] if m["id"] == archived.id)
    assert restored["rich_parts"][0]["type"] == "svg"
    answer.version = 2
    answer.status = "streaming"
    answer.parts = [{"id": "regenerated", "type": "text", "status": "completed", "content": "NOT THE SENT ANSWER"}]
    db.commit()
    restored = next(m for m in hub_messages(conv.id, db, ctx, q=None, limit=50)["messages"] if m["id"] == archived.id)
    assert [p["type"] for p in restored["rich_parts"]] == ["svg"]
    # Another inbound command cannot accidentally archive the last answer.
    im.intake(db, binding.connection, binding.sender, "help-in", "/help", context_token="ctx")
    command = db.scalar(select(IMInbound).where(IMInbound.message_id == "help-in"))
    im._queue_reply(db, command, binding, conv, "Help", [])
    command_message = next(m for m in hub_messages(conv.id, db, ctx, q=None, limit=50)["messages"] if m["text"] == "Help")
    assert command_message["rich_parts"] == [] and command_message["source_message_id"] is None
    db.close()


def test_proactive_send_keeps_web_canvas_separate_from_platform_text(tmp_path):
    from app.domain.models import Message

    db, settings, ctx, _ = _make_env(tmp_path)
    chat = ChatSession(workspace_id="w1", title="Web source")
    db.add(chat)
    db.flush()
    answer = Message(workspace_id="w1", session_id=chat.id, role="assistant", status="completed",
        parts=[{"id": "chart", "type": "chart", "status": "completed", "data": {
            "chart_type": "bar", "labels": ["A", "B"], "series": [{"name": "hours", "values": [2, 3]}],
        }}])
    db.add(answer)
    db.commit()
    with patch("app.services.im_wechat.send_text", return_value="receipt") as native:
        result = im.proactive_send_im(db, settings, ctx, channel="wechat", text="Native summary",
            source_kind="agent_session", source_session_id=chat.id, source_message_id=answer.id)
    assert result["ok"]
    assert native.call_args.args[1] == "Native summary"
    conv_id = result["channels"]["wechat"]["conversation_id"]
    entry = hub_messages(conv_id, db, ctx, q=None, limit=50)["messages"][0]
    assert entry["parts"] == [] and entry["delivery_status"] == "accepted"
    assert entry["rich_parts"][0]["data"]["series"][0]["values"] == [2, 3]
    db.close()


def test_channel_hub_ledger_persists_inbound_outbound_and_survives_session_deletion(tmp_path: Path):
    db, settings, ctx, binding = _make_env(tmp_path)
    normal_session = ChatSession(
        id="sess-java",
        workspace_id="w1",
        title="Java 学习会话",
        session_kind="standalone",
    )
    db.add(normal_session)
    db.commit()

    # 1. Inbound WeChat message -> process -> deliver (IMInbound/IMOutbound text gets wiped, ledger stays intact)
    im.intake(db, "wechat:bot1", "wx_alice", "wx-in-1", "帮我看看杭州的天气", context_token="ctx-tok-1")
    inbound_id = db.scalar(select(IMInbound.id).where(IMInbound.message_id == "wx-in-1"))
    with (
        patch.object(im, "actor", return_value=ctx),
        patch.object(im, "_answer", return_value="杭州目前晴，气温 7.8°C。"),
    ):
        assert im.process(db, settings, inbound_id) is True
    with (
        patch.object(im, "actor", return_value=ctx),
        patch("app.services.im_wechat.send_text", return_value="wx-rcpt-1"),
    ):
        im.deliver(db, inbound_id, settings)

    # 2. Proactive send from a separate normal ChatSession lands in the SAME Channel Ledger with source attribution
    pdf_file = store_im_bytes(
        db,
        ctx,
        settings,
        filename="Java 学习路线.pdf",
        content=b"%PDF-1.4 fake pdf",
        mime_type="application/pdf",
    )
    with (
        patch("app.services.im_wechat.send_text", return_value="wx-rcpt-2"),
        patch("app.services.im_wechat.send_file", return_value="wx-file-rcpt-2"),
    ):
        res = im.proactive_send_im(
            db,
            settings,
            ctx,
            channel="wechat",
            text="这是你今天的 Java 学习路线。",
            attachments=[{"file_id": pdf_file.id, "kind": "file"}],
            source_kind="agent_session",
            source_session_id="sess-java",
            source_title="Java 学习会话",
        )
    assert res["ok"] is True
    conv_id = res["channels"]["wechat"]["conversation_id"]

    # 3. Delete the normal ChatSession — channel history MUST remain intact!
    db.delete(normal_session)
    db.commit()

    convs = hub_conversations(db, ctx, settings)
    assert convs["personal_workspace"] is True
    assert len(convs["conversations"]) == 1
    assert convs["conversations"][0]["id"] == conv_id
    assert convs["conversations"][0]["message_count"] == 3

    listing = hub_messages(conv_id, db, ctx, q=None, limit=50)
    msgs = listing["messages"]
    assert len(msgs) == 3
    assert msgs[0]["direction"] == "inbound"
    assert msgs[0]["text"] == "帮我看看杭州的天气"
    assert msgs[1]["direction"] == "outbound"
    assert msgs[1]["text"] == "杭州目前晴，气温 7.8°C。"
    assert msgs[1]["delivery_status"] == "accepted"
    assert msgs[2]["direction"] == "outbound"
    assert msgs[2]["source_session_id"] == "sess-java"
    assert msgs[2]["source_title"] == "Java 学习会话"
    assert msgs[2]["source_session_exists"] is False
    assert len(msgs[2]["parts"]) == 1
    assert msgs[2]["parts"][0]["filename"] == "Java 学习路线.pdf"

    # Search query filters by filename or text
    filtered = hub_messages(conv_id, db, ctx, q="学习路线", limit=50)
    assert len(filtered["messages"]) == 1
    assert filtered["messages"][0]["id"] == msgs[2]["id"]


def test_channel_hub_delete_clears_history_and_keeps_binding(tmp_path: Path):
    db, settings, ctx, binding = _make_env(tmp_path)
    db.connection().exec_driver_sql("PRAGMA foreign_keys=ON")
    source = ChatSession(id="source", workspace_id="w1", title="来源会话", session_kind="standalone")
    db.add(source)
    db.flush()
    binding.session_id = source.id
    message, delivery = create_outbound_channel_message(
        db,
        binding=binding,
        text="清理前的消息",
        media_parts=[{"kind": "file", "filename": "notes.txt"}],
    )
    db.commit()
    conversation_id = message.conversation_id
    message_id, delivery_id = message.id, delivery.id
    part_id = db.scalar(select(ChannelMessagePart.id).where(ChannelMessagePart.channel_message_id == message_id))

    with pytest.raises(AppError) as unauthorized:
        hub_delete_conversation(conversation_id, db, WorkspaceContext(
            Principal("u2", "bob", "t1", "web", "Bob", False),
            ctx.workspace,
            {"workspace.read", "workspace.write"},
        ))
    assert unauthorized.value.status_code == 403
    assert hub_delete_conversation(conversation_id, db, ctx) == {"ok": True}
    assert hub_delete_conversation(conversation_id, db, ctx) == {"ok": True}
    db.expire_all()
    assert db.get(IMBinding, binding.id).session_id == source.id
    assert db.get(ChatSession, source.id) is not None
    assert db.get(ChannelMessage, message_id) is None
    assert db.get(ChannelMessagePart, part_id) is None
    assert db.scalar(select(ChannelDeliveryRecord).where(ChannelDeliveryRecord.id == delivery_id)) is None
    assert hub_conversations(db, ctx, settings)["conversations"] == []
    with pytest.raises(AppError) as missing:
        hub_messages(conversation_id, db, ctx, q=None, limit=50)
    assert missing.value.status_code == 404

    im.intake(db, binding.connection, binding.sender, "wx-after-delete", "新消息", context_token="ctx-tok-1")
    conversations = hub_conversations(db, ctx, settings)["conversations"]
    assert [(item["id"], item["message_count"]) for item in conversations] == [(conversation_id, 1)]
    messages = hub_messages(conversation_id, db, ctx, q=None, limit=50)["messages"]
    assert [item["text"] for item in messages] == ["新消息"]


def test_channel_hub_visibility_migration_preserves_existing_conversations():
    migration = next(item for item in MIGRATIONS if item.revision == "v1.24.0")
    with create_engine("sqlite://").begin() as connection:
        connection.exec_driver_sql("CREATE TABLE channel_conversations (id VARCHAR(36) PRIMARY KEY)")
        connection.exec_driver_sql("INSERT INTO channel_conversations (id) VALUES ('existing')")
        migration.apply(connection)
        migration.apply(connection)
        assert connection.exec_driver_sql(
            "SELECT hidden_from_hub FROM channel_conversations WHERE id = 'existing'"
        ).scalar_one() == 0


def test_channel_hub_unexpected_transport_failure_finishes_sending_status(tmp_path):
    db, settings, ctx, _binding = _make_env(tmp_path)
    conv_id = hub_conversations(db, ctx, settings)['conversations'][0]['id']
    with patch('app.services.im_wechat.send_text', side_effect=RuntimeError('transport disconnected')):
        with pytest.raises(AppError) as error:
            hub_send(conv_id, ChannelHubSendRequest(mode='direct', text='hello'), db, ctx, settings)
    assert error.value.code == 'im_delivery_error'
    entry = hub_messages(conv_id, db, ctx, q=None, limit=50)['messages'][-1]
    assert entry['delivery_status'] == 'failed'
    assert entry['can_retry'] is True


def test_channel_hub_direct_send_partial_failure_and_retry(tmp_path: Path):
    db, settings, ctx, _binding = _make_env(tmp_path)
    convs = hub_conversations(db, ctx, settings)
    conv_id = convs["conversations"][0]["id"]

    f1 = store_im_bytes(db, ctx, settings, filename="a.pdf", content=b"%PDF-a", mime_type="application/pdf")
    f2 = store_im_bytes(db, ctx, settings, filename="b.pdf", content=b"%PDF-b", mime_type="application/pdf")

    # First attachment succeeds, second fails -> partial_failed
    def _flaky_send_file(_sender, _content, filename, _nonce, **_kwargs):
        if filename == "b.pdf":
            raise AppError(502, "wechat_upload_failed", "上传超时")
        return "rcpt-a"

    with (
        patch("app.services.im_wechat.send_text", return_value="rcpt-text"),
        patch("app.services.im_wechat.send_file", side_effect=_flaky_send_file),
        patch('app.services.im_channels._send_wechat_share', side_effect=AppError(502, 'share_unavailable', '分享链接不可用')),
    ):
        sent = hub_send(
            conv_id,
            ChannelHubSendRequest(mode="direct", text="两份资料", file_ids=[f1.id, f2.id]),
            db,
            ctx,
            settings,
        )
    assert sent["partial"] is True
    msg = sent["message"]
    assert msg["delivery_status"] == "partial_failed"
    assert msg["can_retry"] is True
    assert msg["parts"][0]["delivery_status"] == "accepted"
    assert msg["parts"][1]["delivery_status"] == "failed"

    # Retry only re-sends the failed part (b.pdf) and marks message accepted with retry_count=1
    sent_filenames: list[str] = []

    def _ok_send_file(_sender, _content, filename, _nonce, **_kwargs):
        sent_filenames.append(filename)
        return "rcpt-b"

    with (
        patch("app.services.im_wechat.send_text") as send_text_mock,
        patch("app.services.im_wechat.send_file", side_effect=_ok_send_file),
    ):
        retried = hub_retry_message(msg["id"], db, ctx, settings)

    assert retried["ok"] is True
    assert sent_filenames == ["b.pdf"]
    send_text_mock.assert_not_called()
    assert retried["message"]["delivery_status"] == "accepted"
    assert retried["message"]["retry_count"] == 1
    assert retried["message"]["can_retry"] is False
    assert retried["message"]["parts"][0]["delivery_status"] == "accepted"
    assert retried["message"]["parts"][1]["delivery_status"] == "accepted"


def test_svg_classified_as_file_not_raster_image():
    from app.services.im_media import infer_im_media_kind

    assert infer_im_media_kind("pelican_bicycle.svg", "image/svg+xml") == "file"
    assert infer_im_media_kind("diagram.SVG", "application/octet-stream") == "file"
    assert infer_im_media_kind("photo.jpg", "image/jpeg") == "image"
    assert infer_im_media_kind("chart.png", "image/png") == "image"



def test_channel_model_preferences_survive_database_reopen_and_drive_agent(tmp_path):
    database_url = f"sqlite:///{(tmp_path / 'channel-models.db').as_posix()}"
    db, settings, ctx, wechat = _make_env(tmp_path, database_url=database_url)
    encrypted = encrypt_provider_secret(settings, im.encode_feishu_secret_payload("feishu-secret"))
    db.add(IMChannelConfig(
        provider="feishu", workspace_id="w1", user_id="u1", app_id="feishu-bot",
        secret_ciphertext=encrypted.ciphertext, secret_algorithm=encrypted.algorithm,
        secret_key_provider=encrypted.key_provider, secret_key_version=encrypted.key_version,
        enabled=True,
    ))
    feishu = IMBinding(connection="feishu:feishu-bot", sender="ou_alice", workspace_id="w1", user_id="u1")
    db.add(feishu)
    db.commit()
    conversations = {item["platform"]: item for item in hub_conversations(db, ctx, settings)["conversations"]}
    ids = {platform: item["id"] for platform, item in conversations.items()}
    expected = {
        "wechat": {"preferred_provider_id": "provider-wx", "preferred_model_id": "wx-" + "x" * 140},
        "feishu": {"preferred_provider_id": "provider-fs", "preferred_model_id": "feishu-model"},
    }
    for platform, selection in expected.items():
        request = ImBindingModelRequest(
            provider_id=" " + selection["preferred_provider_id"] + " ",
            model_id=" " + selection["preferred_model_id"] + " ",
        )
        assert hub_update_conversation_model(ids[platform], request, db, ctx) == selection
        assert hub_update_conversation_model(ids[platform], request, db, ctx) == selection
    engine = db.get_bind()
    db.close()
    engine.dispose()

    with Session(create_engine(database_url), expire_on_commit=False) as reopened:
        restored = {item["platform"]: item for item in hub_conversations(reopened, ctx, settings)["conversations"]}
        for platform, selection in expected.items():
            assert {key: restored[platform][key] for key in selection} == selection
            with patch("app.services.chat_service_factory.build_chat_service", side_effect=RuntimeError("model captured")) as factory:
                with pytest.raises(RuntimeError, match="model captured"):
                    hub_send(ids[platform], ChannelHubSendRequest(mode="agent", text="hello"), reopened, ctx, settings)
            assert factory.call_args.kwargs["provider_id"] == selection["preferred_provider_id"]
            assert factory.call_args.kwargs["model_id"] == selection["preferred_model_id"]
        assert hub_update_conversation_model(ids["wechat"], ImBindingModelRequest(), reopened, ctx) == {
            "preferred_provider_id": None, "preferred_model_id": None,
        }

    with Session(create_engine(database_url)) as reopened:
        restored = {item["platform"]: item for item in hub_conversations(reopened, ctx, settings)["conversations"]}
        assert restored["wechat"]["preferred_provider_id"] is None
        assert restored["wechat"]["preferred_model_id"] is None
        assert restored["feishu"]["preferred_model_id"] == "feishu-model"
        with patch("app.services.chat_service_factory.build_chat_service", side_effect=RuntimeError("model captured")) as factory:
            with pytest.raises(RuntimeError, match="model captured"):
                hub_send(ids["wechat"], ChannelHubSendRequest(mode="agent", text="hello"), reopened, ctx, settings)
        assert factory.call_args.kwargs["provider_id"] is None
        assert factory.call_args.kwargs["model_id"] is None


@pytest.mark.parametrize("state", ["missing", "other-user", "other-workspace", "hidden", "unbound", "rebound"])
def test_channel_model_update_rejects_inaccessible_or_stale_conversations(tmp_path, state):
    db, settings, ctx, binding = _make_env(tmp_path)
    conversation_id = hub_conversations(db, ctx, settings)["conversations"][0]["id"]
    conversation = db.get(ChannelConversation, conversation_id)
    if state == "missing":
        conversation_id = "missing-conversation"
    elif state == "other-user":
        conversation.user_id = "other-user"
    elif state == "other-workspace":
        conversation.workspace_id = "other-workspace"
    elif state == "hidden":
        conversation.hidden_from_hub = True
    elif state == "unbound":
        db.delete(binding)
    elif state == "rebound":
        binding.sender = "new-sender"
    db.commit()
    with pytest.raises(AppError) as error:
        hub_update_conversation_model(conversation_id, ImBindingModelRequest(provider_id="p", model_id="m"), db, ctx)
    assert error.value.status_code == 404
    if state != "unbound":
        db.expire_all()
        assert db.get(IMBinding, binding.id).preferred_provider_id is None
        assert db.get(IMBinding, binding.id).preferred_model_id is None
    db.close()
