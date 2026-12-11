"""Deterministic policy tests for the external channel main assistant."""

from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.services import channel_task_runner as run


def scope():
    return SimpleNamespace(
        destination={}, workspace_id="ws", owner_id="u", session_id="s"
    )


def task(**kw):
    return SimpleNamespace(
        **{
            "id": "abcd1234-abcd",
            "status": "running",
            "version": 2,
            "goal": "对比三份资料",
            "resources": ["a", "b", "c"],
            "checkpoint": {},
            **kw,
        }
    )


@pytest.fixture
def route(monkeypatch):
    monkeypatch.setattr(run, "_authorized", lambda *args: True)
    monkeypatch.setattr(run.core, "find_event_task", lambda *args: None)
    return lambda text, **kw: run.route_channel_request(
        Mock(), origin=scope(), event_id="trusted-event", text=text, **kw
    )


@pytest.mark.parametrize(
    "text", ["你好", "怎么设计后台任务？", "取消订单", "stop payment"]
)
def test_regular_chat_and_unrelated_management_not_intercepted(
    route, text, monkeypatch
):
    monkeypatch.setattr(
        run.core, "list_tasks", lambda *args, **kw: pytest.fail("should stay inline")
    )
    assert route(text) is None


def test_narrow_followup_removes_file_before_any_reader_can_see_it(route, monkeypatch):
    t = task()
    monkeypatch.setattr(run.core, "list_tasks", lambda *a, **kw: [t])
    revise = Mock(return_value=(t, True))
    monkeypatch.setattr(run.core, "revise_task", revise)
    assert route("第三份不要了").task_id == t.id
    assert revise.call_args.kwargs["resources"] == ["a", "b"]
    assert revise.call_args.kwargs["expected_version"] == 2
    assert "第三份不要了" in revise.call_args.kwargs["goal"]


def test_asks_which_task_with_two_open_in_same_conversation(route, monkeypatch):
    t = task()
    other = task(id="ef012345-1234", goal="第二项")
    monkeypatch.setattr(run.core, "list_tasks", lambda *a, **kw: [t, other])
    assert route("看看进度").status == "clarify"
    assert "ef012345" in route("看看进度").text


def test_explicit_conversation_file_watch_can_start_empty_but_not_arbitrary_account_watch(
    route, monkeypatch
):
    t = task()
    monkeypatch.setattr(run.core, "list_tasks", lambda *a, **kw: [])
    create = Mock(return_value=(t, True))
    monkeypatch.setattr(run.core, "create_task", create)
    assert route("请持续检查这个会话新增的附件").task_id == t.id
    assert create.call_args.kwargs["budget"]["watch_source"] == "conversation_files"
    assert create.call_args.kwargs["resources"] == []
    create.reset_mock()
    assert route("持续检查股票价格").status == "clarify"
    assert not create.called


@pytest.mark.parametrize(
    ("s", "seconds"),
    [
        ("每 10 分钟", 600),
        ("每隔2小时", 7200),
        ("每天检查", 86400),
        ("every 3 weeks", 1814400),
    ],
)
def test_recurrence_respects_explicit_interval(s, seconds):
    assert run._cadence(s) == seconds


def test_never_silently_converts_clock_time_to_interval():
    with pytest.raises(ValueError):
        run._cadence("每天上午 9:30")


def test_unrelated_long_message_does_not_need_classifier():
    assert not run.may_route("你好，你在吗")
    assert run.may_route("请分析附件", 1)


def test_main_tool_is_bound_to_submission_not_model_supplied_session(monkeypatch):
    from app.core.errors import AppError
    from app.services import channel_task_tools as tools
    from app.services import im_channel_task_adapter as adapter

    runtime = SimpleNamespace()
    db = Mock()
    service = SimpleNamespace(agent_tool_runtime=runtime)
    binding = SimpleNamespace(session_id="source")
    row = SimpleNamespace(id="inbound", workspace_id="ws", message_id="platform")
    files = ["trusted"]
    tools.bind_channel_task_tool(
        service,
        db,
        row,
        binding,
        text="请逐段分析我发送的材料并整理提纲",
        file_ids=files,
    )
    with pytest.raises(AppError):
        runtime._channel_task_command(
            "create", chat_session_id="another", assistant_message_id="msg"
        )
    db.scalar.return_value = None
    with pytest.raises(AppError):
        runtime._channel_task_command(
            "create", chat_session_id="source", assistant_message_id="unmatched"
        )
    db.scalar.return_value = "verified-submission-id"
    src = scope()
    monkeypatch.setattr(adapter, "row_route", lambda *a: {"receive_id_type": "open_id"})
    monkeypatch.setattr(adapter, "conversation_for_route", lambda *a: object())
    monkeypatch.setattr(adapter, "make_scope", lambda *a: src)
    monkeypatch.setattr(tools, "_authorized", lambda *a: True)
    delegate = Mock(return_value=run.ChannelTaskReply("收到", "queued", "id"))
    monkeypatch.setattr(tools, "route_channel_request", delegate)
    out = runtime._channel_task_command(
        "create", chat_session_id="source", assistant_message_id="msg"
    )
    assert out["task_id"] == "id"
    assert delegate.call_args.kwargs == dict(
        origin=src,
        event_id="platform",
        text="请逐段分析我发送的材料并整理提纲",
        attachments=files,
        delegate=True,
    )
    with pytest.raises(AppError):
        runtime._channel_task_command(
            "cancel", chat_session_id="source", assistant_message_id="msg"
        )
    assert set(tools.tool_definition()["function"]["parameters"]["properties"]) == {
        "action"
    }


def test_final_review_is_personalized_but_never_gets_private_history(monkeypatch):
    from app.services import experimental_features, billing
    from app.providers import factory

    db = Mock()
    db.get.return_value = SimpleNamespace(agent_identity_id="bound-cat")
    db.execute.return_value.first.return_value = SimpleNamespace(
        identity_name="团子", companion_style="gentle"
    )
    binding = SimpleNamespace(
        agent_identity_id=None, preferred_model_id=None, preferred_provider_id=None
    )
    monkeypatch.setattr(run, "_authorized", lambda *_: binding)
    monkeypatch.setattr(experimental_features, "living_agent_enabled", lambda *_: True)
    provider = Mock(
        available=True,
        provider_id="test",
        model_id="test-mini",
        remote_capability=False,
        last_usage={},
    )
    provider.stream_answer.return_value = iter(["已核对"])
    monkeypatch.setattr(
        factory, "model_provider_for_workspace", lambda *a, **kw: provider
    )
    monkeypatch.setattr(billing, "BillingService", Mock(return_value=Mock()))
    origin = scope()
    origin.conversation_id = "origin"
    result = run.model_call(
        db, origin, stage="review", goal="比较文件", evidence=["已授权资料"]
    )
    assert result == "已核对"
    prompt = provider.stream_answer.call_args.args[0]
    assert "团子" in prompt and "gentle" in prompt and "已授权资料" in prompt
    assert "bio_text" not in prompt and db.execute.call_count == 1
