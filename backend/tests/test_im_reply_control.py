"""Ordinary reply cancellation must work before a busy IM worker can poll again."""
from datetime import timedelta
import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.database import Base
from app.domain import channel_task_models  # noqa: F401
from app.domain.im_models import ChannelMessage, IMBinding, IMInbound, IMOutbound
from app.domain.models import ChatSession, DurableJob, Message, MessageControl, MessageSubmission, MessageVersion, User, Workspace, utc_now
from app.services import im_channels as im, im_commands, im_feishu
from app.services import im_channel_task_adapter as adapter


@pytest.fixture
def channel(monkeypatch):
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with Session(engine, expire_on_commit=False) as db:
        db.add(User(id="u", tenant_id="t", username="owner", username_normalized="owner", password_hash="unused"))
        db.add(Workspace(id="ws", tenant_id="t", owner_user_id="u", name="workspace"))
        binding = IMBinding(id="binding", workspace_id="ws", user_id="u", connection="feishu:test", sender="ou_owner")
        db.add(binding)
        db.commit()
        monkeypatch.setattr(im, "feishu_connection", lambda: binding.connection)
        yield db, binding
    engine.dispose()


def receive(db, binding, mid, text, *, room=None, topic=None, authored=None):
    context = json.dumps({"chat_type": "group", "chat_id": room, "root_id": topic, "message_id": mid}) if room else None
    im.intake(db, binding.connection, binding.sender, mid, text, authored_text=authored, context_token=context)
    return db.scalar(select(IMInbound).where(IMInbound.message_id == mid))


def active_submission(db, binding, row):
    chat = db.get(ChatSession, binding.session_id) if binding.session_id else None
    if chat is None:
        chat = ChatSession(workspace_id="ws", title="IM", session_kind="standalone")
        db.add(chat)
        db.flush()
    binding.session_id = chat.id
    question = Message(workspace_id="ws", session_id=chat.id, role="user", content="question")
    answer = Message(workspace_id="ws", session_id=chat.id, role="assistant", status="streaming")
    db.add_all([question, answer])
    db.flush()
    version = MessageVersion(workspace_id="ws", message_id=answer.id, status="streaming")
    db.add(version)
    db.flush()
    control = MessageControl(workspace_id="ws", message_version_id=version.id)
    submission = MessageSubmission(workspace_id="ws", session_id=chat.id,
        idempotency_key_hash=im.digest(f"im:{row.id}"), request_hash="request",
        user_message_id=question.id, assistant_message_id=answer.id, message_version_id=version.id, status="streaming")
    db.add_all([control, submission])
    db.commit()
    return submission, control


@pytest.mark.parametrize("command", ["/abort", "#停止回答", "停止回答", "停止回复", "停止回答。", "STOP ANSWERING!"])
def test_stop_is_a_local_command_and_takes_effect_during_intake(channel, command):
    db, binding = channel
    pending = receive(db, binding, "question", "explain this")
    assert im_commands.is_deterministic_command(command)
    stop = receive(db, binding, "stop", command)
    assert db.get(IMInbound, pending.id).status == "cancelled"
    assert stop.status == "processed"
    assert "停止" in db.get(IMOutbound, stop.id).text
    assert "后台任务" in db.get(IMOutbound, stop.id).text
    assert not db.scalar(select(DurableJob.id).where(DurableJob.dedupe_key == f"im.process:{stop.id}"))


def test_active_reply_is_stopped_before_newer_buffered_text(channel):
    db, binding = channel
    active = receive(db, binding, "active", "first question")
    submission, control = active_submission(db, binding, active)
    receive(db, binding, "newer", "new question")
    stop = receive(db, binding, "stop", "/abort")
    assert control.cancel_requested
    assert active.status == "cancelled"
    assert db.scalar(select(IMInbound.status).where(IMInbound.message_id == "newer")) == "queued"
    receive(db, binding, "stop", "/abort")
    assert db.scalar(select(IMInbound.status).where(IMInbound.message_id == "newer")) == "queued"
    assert db.get(IMOutbound, stop.id) is not None


def test_group_stop_does_not_reach_private_or_other_topics(channel):
    db, binding = channel
    private = receive(db, binding, "private", "private question")
    other = receive(db, binding, "other", "other question", room="room", topic="other")
    own = receive(db, binding, "own", "own question", room="room", topic="topic")
    stop = receive(db, binding, "stop", "/abort", room="room", topic="topic")
    assert own.status == "cancelled"
    assert private.status == other.status == "queued"
    assert db.get(IMOutbound, stop.id)


def test_quotes_and_explanations_are_not_stop_authorization(channel):
    db, binding = channel
    active = receive(db, binding, "active", "question")
    receive(db, binding, "quote", "[引用消息: 停止回答]\n这是什么意思？", authored="这是什么意思？")
    receive(db, binding, "explanation", "停止回答的按钮怎么实现？")
    assert active.status == "queued"


def test_a_reply_already_sending_is_not_claimed_as_retracted(channel):
    db, binding = channel
    row = receive(db, binding, "sent", "question")
    row.status = "processed"
    db.add(IMOutbound(id=row.id, workspace_id="ws", text="answer", status="sending"))
    db.commit()
    stop = receive(db, binding, "stop", "/abort")
    assert "无法" in db.get(IMOutbound, stop.id).text
    assert row.status == "processed" and db.get(IMOutbound, row.id).status == "sending"


def test_cancelled_answer_is_not_queued_when_generation_returns_late(channel, monkeypatch):
    db, binding = channel
    row = receive(db, binding, "question", "question")
    def answer(*args, **kwargs):
        receive(db, binding, "stop", "/abort")
        return "late secret answer"
    monkeypatch.setattr(im, "_answer", answer)
    assert im.process(db, Settings(), row.id)
    assert row.status == "cancelled"
    assert db.get(IMOutbound, row.id) is None
    assert not db.scalar(select(ChannelMessage.id).where(ChannelMessage.text == "late secret answer"))


def test_cancelled_queued_delivery_never_reaches_the_transport(channel, monkeypatch):
    db, binding = channel
    row = receive(db, binding, "question", "question")
    row.status = "processed"
    db.add(IMOutbound(id=row.id, workspace_id="ws", text="old answer"))
    db.commit()
    receive(db, binding, "stop", "/abort")
    send = Mock()
    monkeypatch.setattr(im_feishu, "send_text", send)
    im.deliver(db, row.id, Settings())
    send.assert_not_called()
    assert db.get(IMOutbound, row.id).status == "cancelled"


def test_attached_stop_does_not_turn_into_a_background_task(channel):
    db, binding = channel
    row = receive(db, binding, "question", "question")
    im.intake(db, binding.connection, binding.sender, "stop", "停止回答",
        media=[{"kind": "image", "filename": "reference.png"}])
    assert row.status == "cancelled"
    assert db.scalar(select(IMInbound.status).where(IMInbound.message_id == "stop")) == "processed"
    assert not db.scalar(select(channel_task_models.ChannelTask.id))


def test_reply_stopping_does_not_cancel_a_delegated_background_task(channel):
    from app.services import channel_tasks

    db, binding = channel
    row = receive(db, binding, "background", "后台整理资料")
    route = adapter.row_route(db, row, binding)
    conv = adapter.conversation_for_route(db, binding, route)
    origin = adapter.make_scope(db, row, binding, conv, route)
    task, _ = channel_tasks.create_task(db, origin, event_id=row.message_id, goal="整理资料")
    stop = receive(db, binding, "stop", "/abort")
    assert task.status == "queued"
    assert "没有" in db.get(IMOutbound, stop.id).text


def test_waiting_card_is_settled_by_a_retryable_job(channel, monkeypatch):
    from app.services import durable_queue

    db, binding = channel
    row = receive(db, binding, "question", "question")
    im._store_feishu_placeholder(row.id, "original-card", db=db)
    receive(db, binding, "stop", "/abort")
    monkeypatch.setattr(im, "feishu_config_for_user", lambda *args, **kwargs: SimpleNamespace(app_id="test"))
    monkeypatch.setattr(im, "decrypt_feishu_credentials", lambda *args: ("secret", "feishu"))
    update = Mock(side_effect=[False, True])
    monkeypatch.setattr(im_feishu, "update_card_message", update)
    queue = durable_queue.DurableQueue(db, worker_id="stop-worker")
    job = queue.claim_next(kind="im.stop_card")
    assert job is not None
    durable_queue._execute_claimed_job(queue, job, Settings(), None)
    db.expire_all()
    assert db.get(DurableJob, job.id).status == "queued"
    assert im._get_feishu_placeholder(row.id, db=db) == "original-card"
    job = queue.claim_next(kind="im.stop_card", now=utc_now() + timedelta(minutes=10))
    assert job is not None
    durable_queue._execute_claimed_job(queue, job, Settings(), None)
    db.expire_all()
    assert db.get(DurableJob, job.id).status == "completed"
    assert im._get_feishu_placeholder(row.id, db=db) is None
    assert [call.args[0] for call in update.call_args_list] == ["original-card"] * 2
    assert all("已停止" in call.args[1] for call in update.call_args_list)


def test_actual_chat_stream_observes_the_im_stop_signal(channel, monkeypatch):
    from app.services.chat import ChatService
    from app.providers.ports.model import ProviderStreamEvent

    db, binding = channel
    row = receive(db, binding, "question", "explain this")
    closed = []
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
        def stream_chat(self, *args, **kwargs):
            try:
                receive(db, binding, "stop", "/abort")
                yield ProviderStreamEvent(type="text_delta", content="late answer must not be delivered")
                yield ProviderStreamEvent(type="completed", finish_reason="stop")
            finally:
                closed.append(True)
        def stream_answer(self, *args, **kwargs):
            try:
                receive(db, binding, "stop", "/abort")
                yield "late answer must not be delivered"
            finally:
                closed.append(True)
        def generate_json(self, *args, **kwargs): return {}
    provider = Provider()
    def build(db, *, workspace_context, settings, **kwargs):
        # The synthetic abort is injected through the caller's SQLite session.
        settings = settings.model_copy(update={"stream_delta_window_ms": 0})
        return ChatService(db, workspace_context.workspace_id, binding.user_id, provider, settings=settings)
    monkeypatch.setattr("app.services.chat_service_factory.build_chat_service", build)
    original_answer = im._answer
    def checked_answer(*args, **kwargs):
        from app.core.errors import AppError
        try:
            return original_answer(*args, **kwargs)
        except AppError as error:
            pytest.fail(f"The synthetic chat setup failed before cancellation: {error.code}: {error.message}")
    monkeypatch.setattr(im, "_answer", checked_answer)
    assert im.process(db, Settings(), row.id)
    assert closed, {"outbound": getattr(db.get(IMOutbound, row.id), "text", None),
                    "submissions": list(db.scalars(select(MessageSubmission.status)))}
    assert db.get(IMInbound, row.id).status == "cancelled"
    assert db.get(IMOutbound, row.id) is None
    submission = db.scalar(select(MessageSubmission).where(MessageSubmission.idempotency_key_hash == im.digest(f"im:{row.id}")))
    assert submission.status == "cancelled"
    assert db.get(MessageControl, submission.message_version_id).cancel_requested


@pytest.fixture
def concurrent_channel(tmp_path, monkeypatch):
    engine = create_engine(f"sqlite:///{(tmp_path / 'im-stop.sqlite').as_posix()}")
    Base.metadata.create_all(engine)
    with Session(engine, expire_on_commit=False) as db:
        db.add(User(id="u", tenant_id="t", username="owner", username_normalized="owner", password_hash="unused"))
        db.add(Workspace(id="ws", tenant_id="t", owner_user_id="u", name="workspace"))
        binding = IMBinding(id="binding", workspace_id="ws", user_id="u", connection="feishu:test", sender="ou_owner")
        db.add(binding)
        db.commit()
        monkeypatch.setattr(im, "feishu_connection", lambda: "feishu:test")
        yield db, binding
    engine.dispose()


def test_cross_session_stop_after_postprocessing_wins_over_the_answer_commit(concurrent_channel, monkeypatch):
    db, binding = concurrent_channel
    row = receive(db, binding, "question", "question")
    chat = ChatSession(workspace_id="ws", title="IM", session_kind="standalone")
    db.add(chat)
    db.flush()
    binding.session_id = chat.id
    db.commit()
    monkeypatch.setattr(im, "_answer", lambda *args, **kwargs: "late answer")
    stale = []
    def postprocess(*args, **kwargs):
        with Session(db.bind) as listener:
            receive(listener, listener.get(IMBinding, binding.id), "stop", "/abort")
        stale.append(row.status)
        return "late answer", []
    monkeypatch.setattr(im, "_build_outbound_media", postprocess)
    assert im.process(db, Settings(), row.id)
    assert stale == ["queued"]
    assert db.get(IMInbound, row.id).status == "cancelled"
    assert db.get(IMOutbound, row.id) is None


def test_cross_session_stop_wins_before_the_delivery_claim(concurrent_channel, monkeypatch):
    db, binding = concurrent_channel
    row = receive(db, binding, "question", "question")
    row.status = "processed"
    outbound = IMOutbound(id=row.id, workspace_id="ws", text="must not send")
    db.add(outbound)
    db.commit()
    monkeypatch.setattr(im, "feishu_config_for_user", lambda *args, **kwargs: SimpleNamespace(app_id="test"))
    def credentials(*args):
        with Session(db.bind) as listener:
            receive(listener, listener.get(IMBinding, binding.id), "stop", "/abort")
        assert outbound.status == "queued"
        return "secret", "feishu"
    monkeypatch.setattr(im, "decrypt_feishu_credentials", credentials)
    send = Mock()
    monkeypatch.setattr(im_feishu, "send_text", send)
    im.deliver(db, row.id, Settings())
    send.assert_not_called()
    assert db.get(IMOutbound, row.id).status == "cancelled"


def test_stop_and_acknowledgement_roll_back_together(channel, monkeypatch):
    db, binding = channel
    row = receive(db, binding, "question", "question")
    _, control = active_submission(db, binding, row)
    def broken_ack(*args, **kwargs):
        raise RuntimeError("simulated crash before the acknowledgement commit")
    monkeypatch.setattr(im, "_queue_reply", broken_ack)
    with pytest.raises(RuntimeError):
        receive(db, binding, "stop", "/abort")
    db.rollback()
    db.expire_all()
    assert row.status == "queued"
    assert control.cancel_requested is False
    assert not db.scalar(select(IMInbound.id).where(IMInbound.message_id == "stop"))
    assert not db.scalar(select(DurableJob.id).where(DurableJob.kind == "im.stop_card"))


def test_group_stream_stops_and_closes_the_provider_while_recording_usage(channel, monkeypatch):
    from app.services import billing, channel_task_runner as runner
    from app.providers import factory

    db, binding = channel
    row = receive(db, binding, "question", "hello", room="room", topic="topic")
    job = db.scalar(select(DurableJob).where(DurableJob.dedupe_key == f"im.process:{row.id}"))
    job.status = "leased"
    db.commit()
    closed = []
    class Provider:
        available = True
        provider_id = "test"
        model_id = "test"
        remote_capability = False
        last_usage = {}
        def stream_answer(self, *args, **kwargs):
            try:
                yield "first piece"
                receive(db, binding, "stop", "/abort", room="room", topic="topic")
                yield "this must not be delivered"
                pytest.fail("The cancelled provider must not be consumed again")
            finally:
                closed.append(True)
    monkeypatch.setattr(factory, "model_provider_for_workspace", lambda *args, **kwargs: Provider())
    billing_service = Mock()
    monkeypatch.setattr(billing, "BillingService", lambda *args, **kwargs: billing_service)
    assert im.process(db, Settings(), row.id)
    assert closed == [True]
    billing_service.record_usage.assert_called_once()
    assert row.status == "cancelled"
    assert db.get(IMOutbound, row.id) is None


def test_quoting_a_reply_to_stop_it_never_fetches_remote_quote_content(channel, monkeypatch):
    db, binding = channel
    row = receive(db, binding, "question", "question")
    monkeypatch.setattr(im, "feishu_config_for_user", lambda *args, **kwargs: SimpleNamespace(app_id="test"))
    fetch = Mock(side_effect=AssertionError("Urgent stop must not wait for a quote download"))
    monkeypatch.setattr(im_feishu, "fetch_message_detail", fetch)
    im.intake(db, binding.connection, binding.sender, "stop", "/abort", ref_message_id="uncached-reply")
    fetch.assert_not_called()
    assert row.status == "cancelled"


def test_stop_cancels_a_buffered_burst_not_only_its_last_fragment(channel):
    db, binding = channel
    first = receive(db, binding, "part-one", "first part of the question")
    second = receive(db, binding, "part-two", "second part of the same question")
    receive(db, binding, "stop", "/abort")
    assert first.status == second.status == "cancelled"


def test_stop_command_does_not_split_a_burst_on_same_clock_tick(channel):
    from sqlalchemy import event

    db, binding = channel
    tick = utc_now()

    def same_tick(mapper, connection, row):
        row.created_at = tick
        row.id = {"first": "a", "second": "c", "stop": "b"}[row.message_id]

    event.listen(IMInbound, "before_insert", same_tick)
    try:
        first = receive(db, binding, "first", "first part of the question")
        second = receive(db, binding, "second", "second part of the same question")
        stop = receive(db, binding, "stop", "/abort")
        assert stop.status == "processed"
        assert first.status == second.status == "cancelled"
    finally:
        event.remove(IMInbound, "before_insert", same_tick)


def test_stopping_a_burst_preserves_an_older_separate_question(channel):
    db, binding = channel
    older = receive(db, binding, "older", "earlier separate question")
    older.created_at = utc_now() - timedelta(minutes=1)
    db.commit()
    current = receive(db, binding, "current", "new question")
    receive(db, binding, "stop", "/abort")
    assert current.status == "cancelled" and older.status == "queued"


def test_burst_stop_respects_the_forward_twenty_second_partition(channel):
    db, binding = channel
    base = utc_now() - timedelta(minutes=1)
    rows = []
    for offset in (0, 7, 14, 20, 21):
        row = receive(db, binding, f"part-{offset}", f"part {offset}")
        row.created_at = base + timedelta(seconds=offset)
        rows.append(row)
        db.commit()
    receive(db, binding, "stop", "/abort")
    assert [row.status for row in rows] == ["queued"] * 4 + ["cancelled"]


def test_native_wechat_stop_event_is_applied_and_its_acknowledgement_is_delivered(channel, monkeypatch):
    from app.services import im_wechat

    db, binding = channel
    binding.connection, binding.sender = "wechat:test", "wx_owner"
    db.commit()
    monkeypatch.setattr(im, "wechat_config_for_user", lambda *args, **kwargs: SimpleNamespace(app_id="test", id="cfg"))
    monkeypatch.setattr(im, "decrypt_wechat_credentials", lambda *args: ("token", "base", "uid"))
    row = receive(db, binding, "question", "question")
    parsed = im_wechat.parse_message_rich({
        "message_type": 1, "from_user_id": binding.sender, "message_id": "stop",
        "context_token": "current-context", "item_list": [{"type": 1, "text_item": {"text": "停止回答"}}],
    })
    im.intake(db, binding.connection, parsed["sender"], parsed["message_id"], parsed["text"],
        authored_text=parsed["authored_text"], context_token=parsed["context_token"])
    stop = db.scalar(select(IMInbound).where(IMInbound.message_id == "stop"))
    assert row.status == "cancelled" and stop.status == "processed"
    send = Mock(return_value="wx_receipt")
    monkeypatch.setattr(im_wechat, "send_text", send)
    im.deliver(db, stop.id, Settings())
    assert send.call_args.args[0] == "wx_owner" and "停止" in send.call_args.args[1]
    assert send.call_args.kwargs["context_token"] == "current-context"
    assert db.get(IMOutbound, stop.id).status == "sent"
    assert not db.scalar(select(DurableJob.id).where(DurableJob.kind == "im.stop_card"))


def test_questions_about_stopping_replies_do_not_cancel_background_work(channel):
    from app.services import channel_task_runner as runner, channel_tasks

    db, binding = channel
    row = receive(db, binding, "background", "后台整理资料")
    route = adapter.row_route(db, row, binding)
    conv = adapter.conversation_for_route(db, binding, route)
    origin = adapter.make_scope(db, row, binding, conv, route)
    task, _ = channel_tasks.create_task(db, origin, event_id=row.message_id, goal="整理资料")
    for text in ("停止回答的按钮怎么实现？", "stop answering?"):
        assert runner.route_channel_request(db, origin=origin, event_id=text, text=text) is None
    assert task.status == "queued"
