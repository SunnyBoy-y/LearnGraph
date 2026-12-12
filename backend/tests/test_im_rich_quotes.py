"""A native reply anchor refers to its frozen ledger output, not a regenerated answer."""
import json
from types import SimpleNamespace
from datetime import timedelta
from hashlib import sha256
from unittest.mock import patch

import pytest
from sqlalchemy import delete, select

from app.api.routers.im import hub_messages
from app.domain.im_models import ChannelConversation, ChannelDeliveryRecord, ChannelMessage, ChannelMessagePart, IMChannelConfig, IMInbound, IMMessageContext, IMQuoteCache
from app.domain.models import ChatSession, Message, MessagePartRecord, MessageSubmission, MessageVersion, utc_now
from app.providers.ports.model import ProviderStreamEvent
from app.core.errors import AppError
from app.services import im_channels as im
from app.services.chat import ChatService
from app.services.provider_secrets import encrypt_provider_secret
from test_channel_hub import _make_env, _ready_rich_answer, _visual_answer_data


OLD = "quoted-original-node-7c1a"
NEW = "regenerated-unrelated-node-7c1a"


def diagram(label):
    data = _visual_answer_data("svg")
    data["nodes"].append({"id": "label", "tag": "text", "attrs": {"x": "20", "y": "40"}, "text": label})
    return data


def delivered(tmp_path, platform):
    db, settings, ctx, binding = _make_env(tmp_path)
    binding.connection = f"{platform}:bot1"
    row = IMInbound(workspace_id=binding.workspace_id, connection=binding.connection,
        binding_id=binding.id, message_id="quote-original", text="绘制", authored_text="绘制")
    db.add(row)
    db.flush()
    answer, _ = _ready_rich_answer(db, binding, key=f"im:{row.id}", part_type="svg", data=diagram(OLD))
    with patch.object(im, "_target", return_value=(binding, ctx)), patch("app.services.chat_service_factory.build_chat_service"), patch("app.services.im_visuals.render_visual_to_png", return_value=b"synthetic-png"):
        assert im.process(db, settings, row.id)
    if platform == "feishu":
        enc = encrypt_provider_secret(settings, "synthetic-secret")
        db.add(IMChannelConfig(provider="feishu", workspace_id="w1", user_id="u1", app_id="bot1", enabled=True,
            secret_ciphertext=enc.ciphertext, secret_algorithm=enc.algorithm,
            secret_key_provider=enc.key_provider, secret_key_version=enc.key_version))
    context = "synthetic-token" if platform == "wechat" else json.dumps({
        "chat_type": "p2p", "chat_id": "synthetic-room", "message_id": row.message_id})
    db.add(IMMessageContext(inbound_id=row.id, context_token=context))
    db.commit()
    transport = "app.services.im_wechat" if platform == "wechat" else "app.services.im_feishu"
    native_id = "accepted-original-canvas"
    with patch.object(im, "_target", return_value=(binding, ctx)), patch(f"{transport}.send_text", return_value=native_id), patch(f"{transport}.send_image", return_value="canvas-image-receipt"):
        im.deliver(db, row.id, settings)
    ledger = db.scalar(select(ChannelMessage).where(ChannelMessage.external_message_id == f"im_outbound:{row.id}"))
    assert ledger.delivery_status == "accepted"
    anchor = db.scalar(select(ChannelMessagePart).where(ChannelMessagePart.channel_message_id == ledger.id,
        ChannelMessagePart.part_type == "quote_anchor", ChannelMessagePart.external_item_id == native_id))
    cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == native_id))
    assert anchor is not None and anchor.payload["connection"] == binding.connection
    assert anchor.payload["text_sha256"] == sha256(cached.text.encode()).hexdigest()
    # A later media receipt can replace the delivery record's single final receipt.
    db.scalar(select(ChannelDeliveryRecord).where(ChannelDeliveryRecord.channel_message_id == ledger.id)).platform_receipt = "later-media-receipt"
    answer.version = 2
    version = MessageVersion(workspace_id=binding.workspace_id, message_id=answer.id, version=2, status="completed")
    db.add(version)
    db.flush()
    part = MessagePartRecord(workspace_id=binding.workspace_id, message_version_id=version.id,
        ordinal=0, part_type="svg", status="completed", data=diagram(NEW))
    db.add(part)
    db.flush()
    answer.parts = [{"id": part.id, "type": "svg", "status": "completed", "data": diagram(NEW)}]
    db.commit()
    return db, settings, ctx, binding, ledger, native_id


def receive(db, binding, event_id, text, native_id=None):
    context = "synthetic-token" if binding.connection.startswith("wechat:") else json.dumps({
        "chat_type": "p2p", "chat_id": "synthetic-room", "message_id": event_id})
    with patch("app.services.im_feishu.fetch_message_detail", return_value=None):
        im.intake(db, binding.connection, binding.sender, event_id, text,
            authored_text=text, context_token=context, ref_message_id=native_id)
    return db.scalar(select(IMInbound).where(IMInbound.message_id == event_id))


def generate(db, settings, ctx, binding, row):
    captured = []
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
        def stream_chat(self, messages, **kwargs):
            captured.extend(messages)
            yield ProviderStreamEvent(type="text_delta", content="已根据引用说明。")
            yield ProviderStreamEvent(type="completed", finish_reason="stop")
        def generate_json(self, *args, **kwargs): return {}
    def build(db, **kwargs):
        return ChatService(db, ctx.workspace_id, binding.user_id, Provider(), settings=settings)
    with patch.object(im, "_target", return_value=(binding, ctx)), patch("app.services.chat_service_factory.build_chat_service", build), patch("app.services.durable_queue.enqueue_memory_extraction"), patch("app.services.im_feishu.send_thinking_card", return_value=""):
        assert im.process(db, settings, row.id)
    return "\n".join(str(message.content or "") for message in captured if message.role == "user")


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
@pytest.mark.parametrize("state", ["regenerated", "new_session", "source_deleted"])
def test_quoted_canvas_uses_the_delivered_version_without_polluting_user_text(tmp_path, platform, state):
    db, settings, ctx, binding, ledger, native_id = delivered(tmp_path, platform)
    try:
        if state != "regenerated":
            old_session = binding.session_id
            new = ChatSession(workspace_id=binding.workspace_id, title="New private chat", session_kind="standalone")
            db.add(new)
            db.flush()
            binding.session_id = new.id
            conversation = db.get(ChannelConversation, ledger.conversation_id)
            conversation.default_session_id = new.id
            db.flush()
            if state == "source_deleted":
                versions = select(MessageVersion.id).join(Message, Message.id == MessageVersion.message_id).where(Message.session_id == old_session)
                db.execute(delete(MessageSubmission).where(MessageSubmission.session_id == old_session))
                db.execute(delete(MessagePartRecord).where(MessagePartRecord.message_version_id.in_(versions)))
                db.execute(delete(MessageVersion).where(MessageVersion.id.in_(versions)))
                db.execute(delete(Message).where(Message.session_id == old_session))
                db.execute(delete(ChatSession).where(ChatSession.id == old_session))
            db.commit()
        row = receive(db, binding, "quoted-followup", "quote-target-question: 解释这条引用中的节点", native_id)
        evidence = generate(db, settings, ctx, binding, row)
        assert OLD in evidence and NEW not in evidence
        user = db.scalar(select(Message).where(Message.session_id == binding.session_id,
            Message.role == "user", Message.content.contains("quote-target-question")))
        assert OLD not in user.content
        assert OLD in user.provider_trace["ui_context"] and "ui_action" not in user.provider_trace
        inbound = db.scalar(select(ChannelMessage).where(ChannelMessage.conversation_id == ledger.conversation_id,
            ChannelMessage.external_message_id == "quoted-followup", ChannelMessage.direction == "inbound"))
        cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == "quoted-followup"))
        assert OLD not in inbound.text and OLD not in cached.text
        entries = hub_messages(ledger.conversation_id, db, ctx, q=None, limit=50)["messages"]
        assert all(part["part_type"] != "quote_anchor" for entry in entries for part in entry["parts"])
        assert all(not any(key.startswith("_lg_") for key in (entry["reply_to_preview"] or {})) for entry in entries)
    finally:
        db.close()


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
@pytest.mark.parametrize("failure", ["expired", "human_cache", "wrong_scope", "tampered_anchor", "snapshot_before", "snapshot_after", "ledger_removed"])
def test_invalid_or_missing_reference_never_substitutes_live_source(tmp_path, platform, failure):
    db, settings, ctx, binding, ledger, native_id = delivered(tmp_path, platform)
    try:
        cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == native_id))
        if failure == "expired":
            cached.text_expires_at = utc_now() - timedelta(seconds=1)
        elif failure == "human_cache":
            cached.sender = binding.sender
        elif failure == "wrong_scope":
            other = ChannelConversation(workspace_id=binding.workspace_id, user_id=binding.user_id,
                connection=binding.connection, platform=platform, external_conversation_id="elsewhere", title="Other")
            db.add(other)
            db.flush()
            cached.chat_id = other.id
        elif failure == "tampered_anchor":
            anchor = db.scalar(select(ChannelMessagePart).where(ChannelMessagePart.channel_message_id == ledger.id,
                ChannelMessagePart.part_type == "quote_anchor"))
            anchor.payload = {**anchor.payload, "text_sha256": "0" * 64}
            # A known stale anchor must not fall back to the looser legacy path.
            db.scalar(select(ChannelDeliveryRecord).where(ChannelDeliveryRecord.channel_message_id == ledger.id)).platform_receipt = native_id
        elif failure == "snapshot_before":
            db.execute(delete(ChannelMessagePart).where(ChannelMessagePart.channel_message_id == ledger.id,
                ChannelMessagePart.part_type == "web_content"))
        elif failure == "ledger_removed":
            db.execute(delete(ChannelMessagePart).where(ChannelMessagePart.channel_message_id == ledger.id))
            db.execute(delete(ChannelDeliveryRecord).where(ChannelDeliveryRecord.channel_message_id == ledger.id))
            db.delete(ledger)
        db.commit()
        row = receive(db, binding, "quote-negative", "请解释这条引用，不要猜测版本", native_id)
        if failure == "snapshot_after":
            db.execute(delete(ChannelMessagePart).where(ChannelMessagePart.channel_message_id == ledger.id,
                ChannelMessagePart.part_type == "web_content"))
            db.commit()
        evidence = generate(db, settings, ctx, binding, row)
        assert OLD not in evidence and NEW not in evidence
        if failure == "snapshot_after":
            assert "不要用会话最新生成的画布冒充原引用" in evidence
        db.refresh(cached)
        if failure == "expired":
            assert cached.text_expires_at.replace(tzinfo=None) < utc_now().replace(tzinfo=None)
    finally:
        db.close()


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
def test_burst_merge_keeps_a_quote_from_the_later_native_event(tmp_path, platform):
    db, settings, ctx, binding, ledger, native_id = delivered(tmp_path, platform)
    try:
        first = receive(db, binding, "batch-first", "一起解释接下来的问题")
        second = receive(db, binding, "batch-quoted", "quote-target-question: 解释这条引用", native_id)
        evidence = generate(db, settings, ctx, binding, first)
        assert OLD in evidence and NEW not in evidence
        db.refresh(second)
        assert second.status == "processed"
        assert db.scalar(select(MessageSubmission.id).where(MessageSubmission.idempotency_key_hash == im.digest(f"im:{second.id}"))) is None
        entries = hub_messages(ledger.conversation_id, db, ctx, q=None, limit=50)["messages"]
        assert all(not any(key.startswith("_lg_") for key in (entry["reply_to_preview"] or {})) for entry in entries)
        assert all(OLD not in entry["text"] for entry in entries if entry["direction"] == "inbound")
    finally:
        db.close()


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
def test_legacy_quote_requires_unique_exact_receipt_text_and_scope(tmp_path, platform):
    from app.services.im_quote_context import source_for_quote

    db, settings, ctx, binding, ledger, native_id = delivered(tmp_path, platform)
    try:
        db.execute(delete(ChannelMessagePart).where(ChannelMessagePart.channel_message_id == ledger.id,
            ChannelMessagePart.part_type == "quote_anchor"))
        record = db.scalar(select(ChannelDeliveryRecord).where(ChannelDeliveryRecord.channel_message_id == ledger.id))
        record.platform_receipt = native_id
        db.commit()
        conversation = db.get(ChannelConversation, ledger.conversation_id)
        cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == native_id))
        assert source_for_quote(db, binding=binding, conversation=conversation, native_id=native_id, text=cached.text).id == ledger.id
        assert source_for_quote(db, binding=binding, conversation=conversation, native_id=native_id, text="different text") is None
        duplicate = ChannelMessage(workspace_id=binding.workspace_id, conversation_id=conversation.id,
            direction="outbound", sender_role="assistant", text=ledger.text)
        db.add(duplicate)
        db.flush()
        db.add(ChannelDeliveryRecord(workspace_id=binding.workspace_id, channel_message_id=duplicate.id,
            status="accepted", platform_receipt=native_id))
        db.commit()
        assert source_for_quote(db, binding=binding, conversation=conversation, native_id=native_id, text=cached.text) is None
    finally:
        db.close()


def test_first_accepted_fragment_keeps_frozen_context_when_later_send_fails(tmp_path, monkeypatch):
    from app.services.im_quote_context import quoted_context_for_inbound
    from test_im_quote_continuity import fake_feishu

    db, settings, ctx, binding, original, _ = delivered(tmp_path, "feishu")
    try:
        accepted = fake_feishu(monkeypatch, fail_at=1)
        try:
            result = im.proactive_send_im(db, settings, ctx, channel="feishu",
                text="VISIBLE-FIRST " + "x" * 9000 + " UNSENT-TAIL",
                source_session_id=binding.session_id, source_message_id=original.source_message_id,
                idempotency_key="partial-rich-reference")
            assert not result["ok"]
        except AppError as error:
            assert error.status_code in (429, 503)
        db.rollback()
        assert len(accepted) == 1
        native_id, visible, _ = accepted[0]
        cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == native_id))
        assert cached.text == visible and "UNSENT-TAIL" not in cached.text
        anchor = db.scalar(select(ChannelMessagePart).where(ChannelMessagePart.part_type == "quote_anchor",
            ChannelMessagePart.external_item_id == native_id))
        assert anchor is not None
        row = receive(db, binding, "partial-followup", "解释这一段对应的图", native_id)
        context = quoted_context_for_inbound(db, row=row, binding=binding)
        assert NEW in context and OLD not in context and "UNSENT-TAIL" not in context
        assert len(context) <= 4000
    finally:
        db.close()


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
@pytest.mark.parametrize("mismatch", ["owner", "workspace", "connection", "group"])
def test_rich_quote_scope_cannot_widen_to_another_owner_or_group(tmp_path, platform, mismatch):
    from app.services.im_quote_context import source_for_quote

    db, settings, ctx, binding, ledger, native_id = delivered(tmp_path, platform)
    try:
        conversation = db.get(ChannelConversation, ledger.conversation_id)
        cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == native_id))
        candidate = SimpleNamespace(id=binding.id, workspace_id=binding.workspace_id,
            user_id=binding.user_id, connection=binding.connection, sender=binding.sender)
        if mismatch == "owner":
            candidate.user_id = "another-owner"
        elif mismatch == "workspace":
            candidate.workspace_id = "another-workspace"
        elif mismatch == "connection":
            candidate.connection = f"{platform}:another-app"
        else:
            # Even matching owner/cache rows do not open a new rich-data path in groups.
            conversation.external_conversation_id = "group:another-route"
            db.flush()
        assert source_for_quote(db, binding=candidate, conversation=conversation, native_id=native_id, text=cached.text) is None
    finally:
        db.close()


@pytest.mark.parametrize("platform", ["wechat", "feishu"])
def test_create_ack_cannot_overwrite_a_cache_row_created_during_the_race(tmp_path, platform, monkeypatch):
    from app.services.im_receipts import send_text_with_quote_cache

    db, settings, ctx, binding, ledger, _ = delivered(tmp_path, platform)
    try:
        conversation = db.get(ChannelConversation, ledger.conversation_id)
        original_cache = im.cache_quote_message
        def race(db, **kwargs):
            original_cache(db, connection=binding.connection, message_id=kwargs["message_id"],
                sender="assistant", text="FIRST-CREATED-BODY", chat_id=conversation.id)
            return original_cache(db, **kwargs)
        monkeypatch.setattr(im, "cache_quote_message", race)
        result = send_text_with_quote_cache(db, binding=binding, conversation=conversation,
            route={"receive_id": binding.sender, "receive_id_type": "peer" if platform == "wechat" else "open_id"},
            text="SECOND-REQUEST-BODY", nonce="cache-race", channel_message_id=ledger.id,
            transport=lambda *args, **kwargs: "racing-create-receipt", transport_kwargs={})
        assert result == "racing-create-receipt"
        cached = db.scalar(select(IMQuoteCache).where(IMQuoteCache.message_id == result))
        assert cached.text == "FIRST-CREATED-BODY"
        assert db.scalar(select(ChannelMessagePart.id).where(ChannelMessagePart.part_type == "quote_anchor",
            ChannelMessagePart.external_item_id == result)) is None
    finally:
        db.close()


def test_optional_anchor_failure_does_not_roll_back_an_accepted_native_text(tmp_path, monkeypatch):
    from app.services.im_receipts import send_text_with_quote_cache

    db, settings, ctx, binding, ledger, _ = delivered(tmp_path, "wechat")
    try:
        def fail(*args, **kwargs):
            raise RuntimeError("synthetic metadata failure")
        monkeypatch.setattr("app.services.im_quote_context.remember_quote_anchor", fail)
        conversation = db.get(ChannelConversation, ledger.conversation_id)
        result = send_text_with_quote_cache(db, binding=binding, conversation=conversation,
            route={"receive_id": binding.sender, "receive_id_type": "peer"}, text="VISIBLE-ACCEPTED-TEXT",
            nonce="metadata-failure", channel_message_id=ledger.id,
            transport=lambda *args, **kwargs: "accepted-without-metadata", transport_kwargs={})
        assert result == "accepted-without-metadata"
        text, _ = im.restore_quote_from_cache(db, connection=binding.connection, ref_message_id=result, scope_id=conversation.id)
        assert text == "VISIBLE-ACCEPTED-TEXT"
    finally:
        db.close()
