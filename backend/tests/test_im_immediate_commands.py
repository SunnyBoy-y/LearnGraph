"""Receive-time controls retain durable leases and platform delivery semantics."""
import json
from unittest.mock import Mock

import pytest
from sqlalchemy import select

from app.core.config import Settings
from app.core.errors import AppError
from app.domain.im_models import IMInbound, IMOutbound
from app.domain.models import DurableJob
from app.services import durable_queue, im_channels as im, im_commands, im_feishu, im_wechat
from test_im_bot_interactions import channel  # noqa: F401


@pytest.fixture(params=["wechat", "feishu"])
def live_channel(channel, monkeypatch, request):
    db, binding = channel
    platform = request.param
    binding.connection = f"{platform}:test"
    db.commit()
    monkeypatch.setattr(im, "_target", lambda db, row: (binding, None))
    cfg = type("Config", (), {"app_id": "test"})()
    monkeypatch.setattr(im, "wechat_config_for_user", lambda *a, **kw: cfg)
    monkeypatch.setattr(im, "decrypt_wechat_credentials", lambda *a: ("token", "https://example.com", "uid"))
    send = Mock(return_value="receipt")
    monkeypatch.setattr(im_wechat, "send_text", send)
    monkeypatch.setattr(im_feishu, "send_text", send)
    return db, binding, send


def receive(db, binding, mid, text, **kwargs):
    im.intake(db, binding.connection, binding.sender, mid, text,
              context_token=kwargs.pop("context_token", "token" if binding.connection.startswith("wechat:") else None),
              immediate_commands=True, **kwargs)
    return db.scalar(select(IMInbound).where(IMInbound.message_id == mid))


@pytest.mark.parametrize("text", ["/?", " /？ ", "/  ?", "／？", "／ ?", "／　？", "/　？", "/help", "／ Ｈｅ ｌｐ", "#帮助", "＃ 帮 助", "/status", "/model", "/tasks", "/abort"])
def test_controls_are_sent_during_intake_without_a_worker(live_channel, text):
    db, binding, send = live_channel
    older = receive(db, binding, "older", "a slow question")
    row = receive(db, binding, "control", text)
    send.assert_called_once()
    outbound = db.get(IMOutbound, row.id)
    assert outbound.status == "sent"
    assert not im._can_batch_inbound(row)
    process_job = db.scalar(select(DurableJob).where(DurableJob.dedupe_key == f"im.process:{row.id}"))
    if process_job is not None:
        # No receive-time command should have the ordinary +8-second availability delay.
        assert (process_job.available_at - row.created_at).total_seconds() < 1
    if im_commands.is_help_command(text):
        assert "/?" in send.call_args.args[1]
        assert "/model" in send.call_args.args[1]
    if text != "/abort":
        assert db.get(IMInbound, older.id).status == "queued"
    if text != "/tasks":
        assert binding.session_id is None
    assert all(job.status == "completed" for job in db.scalars(
        select(DurableJob).execution_options(populate_existing=True).where(
            DurableJob.dedupe_key.in_([f"im.process:{row.id}", f"im.send:{row.id}"])
        )
    ))
    receive(db, binding, "control", text)
    send.assert_called_once()


def test_group_help_is_immediate_and_keeps_topic_routing(channel, monkeypatch):
    db, binding = channel
    send = Mock(return_value="receipt")
    monkeypatch.setattr(im_feishu, "send_text", send)
    context = json.dumps({"chat_type": "group", "chat_id": "room", "root_id": "topic", "message_id": "help"})
    row = receive(db, binding, "help", "/?", context_token=context)
    assert db.get(IMOutbound, row.id).status == "sent"
    assert "/model" not in send.call_args.args[1]
    assert send.call_args.args[0] == "room"
    assert send.call_args.kwargs["receive_id_type"] == "chat_id"


def test_send_failure_keeps_a_durable_retry_without_regenerating(live_channel):
    db, binding, send = live_channel
    send.side_effect = AppError(503, "platform_unavailable", "retry")
    row = receive(db, binding, "retry", "/?")
    job = db.scalar(select(DurableJob).where(DurableJob.dedupe_key == f"im.send:{row.id}"))
    db.refresh(job)
    assert job.status == "queued"
    assert job.attempt_count == 1
    send.side_effect = None
    queue = durable_queue.DurableQueue(db)
    claimed = queue.claim_next(job_id=job.id, now=job.available_at)
    assert claimed is not None
    durable_queue._execute_claimed_job(queue, claimed, Settings(), None)
    assert db.get(IMOutbound, row.id).status == "sent"
    assert send.call_count == 2


def test_control_does_not_restore_quoted_media(live_channel, monkeypatch):
    db, binding, send = live_channel
    restore = Mock(side_effect=AssertionError("Controls must not fetch quotes"))
    monkeypatch.setattr(im, "restore_quote_from_cache", restore)
    row = receive(db, binding, "quoted-help", "[引用消息: image] /?", authored_text="/?", ref_message_id="image")
    assert db.get(IMOutbound, row.id).status == "sent"
    restore.assert_not_called()


def test_new_chat_preserves_order_behind_pending_work(live_channel):
    db, binding, send = live_channel
    receive(db, binding, "older", "a question")
    row = receive(db, binding, "new", "/new")
    assert row.status == "queued"
    assert db.get(IMOutbound, row.id) is None
    send.assert_not_called()


@pytest.mark.parametrize("text", [
    "/? 你说啥呢???", "/  ? 你说啥呢???", "／　？你说啥呢？？？",
    "/? hello", "/? 123", "/?！", "/??", "／？？", "//?",
    "请发 /?", "/help 解释一下", "＃ 帮 助 更多",
])
def test_help_with_extra_content_stays_an_ordinary_message(live_channel, text):
    db, binding, send = live_channel
    assert not im_commands.is_help_command(text)
    # An English slash command with arguments may still receive existing unknown-command feedback.
    if "help" not in text:
        assert not im_commands.is_deterministic_command(text)
        assert im_commands.dispatch_im_command(db, binding, text) is None
        row = receive(db, binding, "ordinary", text)
        assert row.status == "queued"
        assert im._can_batch_inbound(row)
        assert db.get(IMOutbound, row.id) is None
        send.assert_not_called()


def test_immediate_path_does_not_take_another_workers_lease(live_channel):
    db, binding, send = live_channel
    im.intake(db, binding.connection, binding.sender, "owned", "/?")
    row = db.scalar(select(IMInbound).where(IMInbound.message_id == "owned"))
    job = durable_queue.DurableQueue(db).claim_next(kind="im.process")
    im._run_immediate_command(db, job.id, row.id)
    assert db.get(IMInbound, row.id).status == "queued"
    assert db.get(DurableJob, job.id).status == "leased"
    send.assert_not_called()
