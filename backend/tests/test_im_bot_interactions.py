"""Bot interaction contracts using isolated storage and synthetic platform receipts."""
from datetime import timedelta
import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.database import Base
from app.core.errors import AppError
from app.domain import channel_task_models  # noqa: F401
from app.domain.im_models import ChannelConversation, ChannelMessage, IMBinding, IMInbound, IMMessageContext, IMOutbound
from app.domain.models import User, Workspace, utc_now
from app.services import channel_task_runner as runner, channel_tasks as tasks
from app.services import im_channel_task_adapter as adapter, im_channels as im, im_commands, im_feishu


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
        monkeypatch.setattr(im, "feishu_connection", lambda: "feishu:test")
        monkeypatch.setattr(im, "_answer", Mock(side_effect=AssertionError("Commands must not start a chat turn")))
        monkeypatch.setattr(runner, "model_call", Mock(side_effect=AssertionError("Commands must not call a model")))
        yield db, binding
    engine.dispose()


def receive(db, binding, mid, text, *, room=None, topic=None):
    context = json.dumps({"chat_type": "group", "chat_id": room, "root_id": topic, "message_id": mid}) if room else None
    im.intake(db, binding.connection, binding.sender, mid, text, context_token=context)
    return db.scalar(select(IMInbound).where(IMInbound.message_id == mid))


def scope(db, binding, row):
    route = adapter.row_route(db, row, binding)
    conv = adapter.conversation_for_route(db, binding, route)
    return adapter.make_scope(db, row, binding, conv, route)


def process_text(db, row):
    assert im.process(db, Settings(), row.id)
    return db.get(IMOutbound, row.id).text


def test_group_help_is_useful_without_exposing_private_settings(channel):
    db, binding = channel
    binding.preferred_model_id = "private-model-marker"
    row = receive(db, binding, "help", "/help", room="room", topic="topic")
    text = process_text(db, row)
    assert "/tasks" in text and "/stop" in text
    assert "@" in text and "引用" in text
    assert "private-model-marker" not in text
    assert "/model" not in text and "/feishu" not in text
    assert binding.session_id is None


@pytest.mark.parametrize("text", ["/model", "/status", "/new", "/feishu"])
def test_group_account_commands_stay_private(channel, text):
    db, binding = channel
    row = receive(db, binding, "private-command", text, room="room")
    assert "仅可在私聊" in process_text(db, row)
    assert binding.session_id is None


def test_read_only_commands_can_respond_while_older_chat_is_pending(channel):
    db, binding = channel
    older = receive(db, binding, "slow", "a question")
    older.created_at = utc_now() - timedelta(seconds=30)
    db.commit()
    help_row = receive(db, binding, "help-now", "/help")
    assert "/tasks" in process_text(db, help_row)
    assert db.get(IMInbound, older.id).status == "queued"


def test_status_does_not_count_itself_as_busy(channel):
    db, binding = channel
    row = receive(db, binding, "status", "/status")
    assert "空闲" in process_text(db, row)


@pytest.mark.parametrize("text", ["/tasks", "#任务", "/task", "#进度", "/stop", "#取消任务"])
def test_task_commands_are_not_merged_or_sent_to_ai(channel, text):
    db, binding = channel
    row = receive(db, binding, "control", text)
    assert not im._can_batch_inbound(row)
    reply = process_text(db, row)
    assert "没有" in reply and "任务" in reply
    assert not tasks.list_tasks(db, scope(db, binding, row))


def test_task_list_progress_and_cancel_are_scoped_and_validate_ids(channel):
    db, binding = channel
    first = receive(db, binding, "seed", "a question", room="room", topic="topic")
    origin = scope(db, binding, first)
    task, _ = tasks.create_task(db, origin, event_id="task", goal="summarize the attached material")
    task.checkpoint = {"notes": {"one": "done"}, "total": 2}
    first.status = "processed"
    db.commit()

    listing = receive(db, binding, "list", "/tasks", room="room", topic="topic")
    assert task.id[:8] in process_text(db, listing)
    progress = receive(db, binding, "progress", f"/task {task.id[:8]}", room="room", topic="topic")
    assert "1/2" in process_text(db, progress)
    wrong = receive(db, binding, "wrong", "/stop 00000000", room="room", topic="topic")
    assert "没有找到" in process_text(db, wrong)
    assert db.get(type(task), task.id).status != "cancelled"
    private = receive(db, binding, "private-list", "/tasks")
    assert task.id[:8] not in process_text(db, private)
    foreign = receive(db, binding, "private-cancel", f"/stop {task.id[:8]}")
    assert "没有找到" in process_text(db, foreign)
    assert db.get(type(task), task.id).status != "cancelled"
    other = receive(db, binding, "other-list", "/tasks", room="room", topic="other")
    assert task.id[:8] not in process_text(db, other)
    cancel = receive(db, binding, "cancel", f"/stop {task.id[:8]}", room="room", topic="topic")
    assert "已取消" in process_text(db, cancel)
    assert db.get(type(task), task.id).status == "cancelled"


def test_ambiguous_cancel_does_not_pick_a_task(channel):
    db, binding = channel
    first = receive(db, binding, "seed", "a question")
    origin = scope(db, binding, first)
    created = [tasks.create_task(db, origin, event_id=f"task-{i}", goal=f"goal {i}")[0] for i in range(2)]
    first.status = "processed"
    db.commit()
    row = receive(db, binding, "ambiguous", "/stop")
    text = process_text(db, row)
    assert "编号" in text
    assert all(t.id[:8] in text and t.status != "cancelled" for t in created)


def test_cancel_does_not_jump_ahead_of_task_creation(channel):
    db, binding = channel
    older = receive(db, binding, "create", "后台整理资料")
    older.created_at = utc_now() - timedelta(seconds=30)
    db.commit()
    row = receive(db, binding, "cancel", "/stop")
    assert im.process(db, Settings(), row.id) is False
    assert db.get(IMOutbound, row.id) is None


@pytest.mark.parametrize("text", ["/hep", "/models-typo", "/stop not-a-task-id"])
def test_mistyped_commands_get_actionable_local_feedback(channel, text):
    db, binding = channel
    row = receive(db, binding, "typo", text)
    assert not im._can_batch_inbound(row)
    reply = process_text(db, row)
    assert "/help" in reply or "/stop" in reply


def test_paths_and_tts_are_not_mistaken_for_unknown_commands():
    assert not im_commands.is_deterministic_command("/tmp/example.py")
    assert not im_commands.is_deterministic_command("/tts explain this")
    assert not im_commands.is_deterministic_command("#an-ordinary-hashtag")


def test_feishu_placeholder_retries_reuse_the_same_card(channel, monkeypatch):
    db, binding = channel
    row = receive(db, binding, "retry", "question")
    db.add(IMOutbound(id=row.id, workspace_id="ws", text="answer"))
    im._store_feishu_placeholder(row.id, "om_placeholder", db=db)
    send = Mock(side_effect=[AppError(503, "feishu_unavailable", "retry"), "om_placeholder"])
    monkeypatch.setattr(im_feishu, "send_text", send)
    with pytest.raises(AppError):
        im.deliver(db, row.id)
    im._FEISHU_PLACEHOLDERS.clear()
    im.deliver(db, row.id)
    assert db.get(IMOutbound, row.id).status == "sent"
    assert [call.kwargs.get("placeholder_id") for call in send.call_args_list] == ["om_placeholder"] * 2


def test_feishu_waiting_card_stays_in_the_original_thread(monkeypatch):
    sent = []
    class Client:
        def __init__(self, *args, **kwargs): pass
        def __enter__(self): return self
        def __exit__(self, *args): pass
        def post(self, url, **kwargs):
            sent.append((url, kwargs["json"]))
            return SimpleNamespace()
    monkeypatch.setattr(im_feishu.httpx, "Client", Client)
    monkeypatch.setattr(im_feishu, "_tenant_token", lambda *args, **kwargs: "token")
    monkeypatch.setattr(im_feishu, "_result", lambda response: {"data": {"message_id": "receipt"}})
    assert im_feishu.send_thinking_card("room", "nonce", receive_id_type="chat_id", reply_message_id="source", reply_in_thread=True) == "receipt"
    url, payload = sent[0]
    assert url.endswith("/source/reply") and payload["reply_in_thread"] is True
    assert "正在处理" in json.loads(payload["content"])["elements"][0]["content"]


def test_task_acknowledgement_includes_usable_controls(channel):
    db, binding = channel
    row = receive(db, binding, "background", "后台整理资料")
    origin = scope(db, binding, row)
    reply = runner.route_channel_request(db, origin=origin, event_id="background", text="后台分析这个问题，好了发回这里")
    assert reply.task_id[:8] in reply.text
    assert f"/task {reply.task_id[:8]}" in reply.text
    assert f"/stop {reply.task_id[:8]}" in reply.text


def test_cancel_reports_when_a_result_is_already_sending(channel):
    db, binding = channel
    row = receive(db, binding, "source", "background")
    origin = scope(db, binding, row)
    task, _ = tasks.create_task(db, origin, event_id="task", goal="goal")
    task.status, task.delivery_status = "completed", "sending"
    row.status = "processed"
    db.commit()
    cancel = receive(db, binding, "late-stop", f"/stop {task.id[:8]}")
    assert "无法保证撤回" in process_text(db, cancel)
    assert db.get(type(task), task.id).status == "completed"


def test_processing_retry_and_group_reply_reuse_one_waiting_card(channel, monkeypatch):
    db, binding = channel
    row = receive(db, binding, "slow-group", "a question", room="room", topic="topic")
    monkeypatch.setattr(im, "feishu_config_for_user", lambda *args, **kwargs: SimpleNamespace(app_id="test"))
    monkeypatch.setattr(im, "decrypt_feishu_credentials_with_actions", lambda *args: ("secret", "feishu", False))
    send = Mock(return_value="om_wait")
    monkeypatch.setattr(im_feishu, "send_thinking_card", send)
    monkeypatch.setattr(runner, "scoped_inline_reply", Mock(side_effect=[AppError(503, "temporary", "retry"), "answer"]))
    with pytest.raises(AppError):
        im.process(db, Settings(), row.id)
    im._FEISHU_PLACEHOLDERS.clear()
    assert im.process(db, Settings(), row.id)
    assert send.call_count == 1
    assert send.call_args.args[0] == "room"
    assert send.call_args.kwargs["reply_message_id"] == "slow-group"
    assert send.call_args.kwargs["reply_in_thread"] is True
    context = json.loads(db.get(IMMessageContext, row.id).context_token)
    assert context["chat_id"] == "room" and context["placeholder_id"] == "om_wait"


@pytest.mark.parametrize("fire_while_answering", [False, True])
def test_wechat_delayed_feedback_never_appears_after_the_final_reply(channel, monkeypatch, fire_while_answering):
    from app.services import im_wechat

    db, binding = channel
    binding.connection = "wechat:test"
    db.commit()
    row = receive(db, binding, "wechat-question", "a question")
    db.add(IMMessageContext(inbound_id=row.id, context_token="context"))
    db.commit()
    monkeypatch.setattr(im, "_target", lambda *args: (binding, None))
    monkeypatch.setattr(im, "wechat_config_for_user", lambda *args, **kwargs: SimpleNamespace(app_id="test"))
    monkeypatch.setattr(im, "decrypt_wechat_credentials", lambda *args: ("token", "base", "uid"))
    scheduled = []
    class Timer:
        def __init__(self, delay, callback):
            self.delay, self.callback = delay, callback
            self.cancelled = self.joined = False
            scheduled.append(self)
        def start(self): pass
        def cancel(self): self.cancelled = True
        def join(self): self.joined = True
    monkeypatch.setattr(im.threading, "Timer", Timer)
    send = Mock()
    monkeypatch.setattr(im_wechat, "send_text", send)
    def answer(*args):
        if fire_while_answering:
            scheduled[0].callback()
        return "answer"
    monkeypatch.setattr(im, "_answer", answer)
    assert im.process(db, Settings(), row.id)
    timer = scheduled[0]
    timer.callback()
    assert timer.cancelled and timer.joined
    assert send.call_count == int(fire_while_answering)
    if fire_while_answering:
        assert "正在思考" not in send.call_args.args[1]
        assert "处理中" in send.call_args.args[1]
    assert db.get(IMOutbound, row.id).text == "answer"


def test_cancel_replay_and_other_owners_cannot_affect_task(channel):
    db, binding = channel
    first = receive(db, binding, "source", "a question")
    origin = scope(db, binding, first)
    task, _ = tasks.create_task(db, origin, event_id="created", goal="goal")
    command = im_commands.parse_task_command(f"/stop {task.id[:8]}")
    reply = runner.dispatch_task_command(db, origin=origin, event_id="stop", command=command)
    version = task.version
    assert "已取消" in reply.text
    assert "不会重复" in runner.dispatch_task_command(db, origin=origin, event_id="stop", command=command).text
    assert task.version == version
    from dataclasses import replace
    with pytest.raises(AppError):
        runner.dispatch_task_command(db, origin=replace(origin, owner_id="other"), event_id="intruder", command=command)


def test_group_followup_uses_only_delivered_history_in_the_same_topic(channel, monkeypatch):
    db, binding = channel
    base = utc_now() - timedelta(minutes=1)
    first = receive(db, binding, "first", "explain the first concept", room="room", topic="topic")
    origin = scope(db, binding, first)
    first.status = "processed"
    first_message = db.scalar(select(ChannelMessage).where(ChannelMessage.external_message_id == "first"))
    first_message.created_at = base
    for mid, room, topic in [("private-secret", None, None), ("other-room", "other", "topic"), ("other-topic", "room", "else")]:
        other = receive(db, binding, mid, mid, room=room, topic=topic)
        scope(db, binding, other)
        other.status = "processed"
    for marker, status, session, offset in [
        ("delivered-explanation", "accepted", origin.session_id, 1),
        ("unsent-explanation", "pending", origin.session_id, 2),
        ("failed-explanation", "failed", origin.session_id, 3),
        ("old-session-secret", "accepted", "old-session", 4),
        ("future-explanation", "accepted", origin.session_id, 50),
    ]:
        db.add(ChannelMessage(workspace_id="ws", conversation_id=origin.conversation_id,
            direction="outbound", sender_role="assistant", source_session_id=session,
            text=marker, delivery_status=status, created_at=base + timedelta(seconds=offset)))
    pending = receive(db, binding, "pending-question", "unprocessed-question", room="room", topic="topic")
    scope(db, binding, pending)
    row = receive(db, binding, "followup", "what about its second part?", room="room", topic="topic")
    current_scope = scope(db, binding, row)
    current_message = db.scalar(select(ChannelMessage).where(ChannelMessage.external_message_id == "followup"))
    current_message.created_at = base + timedelta(seconds=40)
    db.commit()
    model = Mock(return_value="connected answer")
    monkeypatch.setattr(runner, "model_call", model)
    assert runner.scoped_inline_reply(db, origin=current_scope, text=row.text) == "connected answer"
    evidence = model.call_args.kwargs["evidence"]
    assert evidence == [
        {"role": "user", "text": "explain the first concept"},
        {"role": "assistant", "text": "delivered-explanation"},
    ]


def test_group_history_is_bounded_and_hidden_conversations_are_not_read(channel, monkeypatch):
    db, binding = channel
    first = receive(db, binding, "source", "a question", room="room")
    origin = scope(db, binding, first)
    base = utc_now() - timedelta(minutes=1)
    for index in range(25):
        db.add(ChannelMessage(workspace_id="ws", conversation_id=origin.conversation_id,
            direction="outbound", sender_role="assistant", source_session_id=origin.session_id,
            text=f"history-{index}:" + "x" * 5000, delivery_status="accepted", created_at=base + timedelta(seconds=index)))
    current = receive(db, binding, "followup", "continue", room="room")
    current_scope = scope(db, binding, current)
    db.commit()
    model = Mock(return_value="answer")
    monkeypatch.setattr(runner, "model_call", model)
    runner.scoped_inline_reply(db, origin=current_scope, text=current.text)
    evidence = model.call_args.kwargs["evidence"]
    assert evidence and len(evidence) <= 12
    assert sum(len(message["text"]) for message in evidence) <= 12000
    assert "history-24:" in evidence[-1]["text"]
    model.reset_mock()
    db.get(ChannelConversation, origin.conversation_id).hidden_from_hub = True
    db.commit()
    assert "权限" in runner.scoped_inline_reply(db, origin=current_scope, text="continue")
    model.assert_not_called()


def test_wechat_native_events_to_task_controls_and_delivery(channel, monkeypatch):
    from app.services import im_wechat

    db, binding = channel
    binding.connection = "wechat:test"
    binding.sender = "wx_owner"
    db.commit()
    seed = receive(db, binding, "source", "background")
    origin = scope(db, binding, seed)
    task, _ = tasks.create_task(db, origin, event_id="created", goal="goal")
    seed.status = "processed"
    db.commit()
    monkeypatch.setattr(im, "_target", lambda *args: (binding, None))
    monkeypatch.setattr(im, "wechat_config_for_user", lambda *args, **kwargs: SimpleNamespace(app_id="test"))
    monkeypatch.setattr(im, "decrypt_wechat_credentials", lambda *args: ("token", "base", "uid"))
    send = Mock(return_value="wx_receipt")
    monkeypatch.setattr(im_wechat, "send_text", send)
    for index, command in enumerate(["/tasks", f"/task {task.id[:8]}", f"/stop {task.id[:8]}"]):
        event = {"message_type": 1, "from_user_id": binding.sender, "message_id": f"wx-{index}",
            "context_token": f"context-{index}", "item_list": [{"type": 1, "text_item": {"text": command}}]}
        parsed = im_wechat.parse_message_rich(event)
        im.intake(db, binding.connection, parsed["sender"], parsed["message_id"], parsed["text"],
            authored_text=parsed["authored_text"], context_token=parsed["context_token"])
        row = db.scalar(select(IMInbound).where(IMInbound.message_id == parsed["message_id"]))
        assert im.process(db, Settings(), row.id)
        im.deliver(db, row.id, Settings())
        assert db.get(IMOutbound, row.id).status == "sent"
        assert send.call_args.args[0] == "wx_owner" and task.id[:8] in send.call_args.args[1]
        assert send.call_args.kwargs["context_token"] == f"context-{index}"
    assert db.get(type(task), task.id).status == "cancelled"
    runner.model_call.assert_not_called()


def test_group_dispatcher_itself_protects_private_settings(channel):
    db, binding = channel
    binding.preferred_model_id = "private-model-marker"
    for text in ("/status", "/model", "/new", "/feishu"):
        reply = im_commands.dispatch_im_command(db, binding, text, group=True)
        assert reply.name == "private_only"
        assert "private-model-marker" not in reply.reply
    assert binding.preferred_model_id == "private-model-marker"


def test_status_counts_queued_work_but_not_the_status_request(channel):
    db, binding = channel
    older = receive(db, binding, "work", "question")
    older.created_at = utc_now() - timedelta(seconds=30)
    db.commit()
    row = receive(db, binding, "status-now", "/status")
    assert "处理中或排队 1 条，待发送 0 条" in process_text(db, row)
