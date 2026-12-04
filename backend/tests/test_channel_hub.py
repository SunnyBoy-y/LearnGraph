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


def _make_env(tmp_path: Path):
    from app.domain import im_models, migration_models, models  # noqa: F401

    engine = create_engine("sqlite://")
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
    assert retried["message"]["parts"][1]["delivery_status"] == "accepted"


def test_svg_classified_as_file_not_raster_image():
    from app.services.im_media import infer_im_media_kind

    assert infer_im_media_kind("pelican_bicycle.svg", "image/svg+xml") == "file"
    assert infer_im_media_kind("diagram.SVG", "application/octet-stream") == "file"
    assert infer_im_media_kind("photo.jpg", "image/jpeg") == "image"
    assert infer_im_media_kind("chart.png", "image/png") == "image"
