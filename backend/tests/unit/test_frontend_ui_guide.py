from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.core.config import Settings
from app.services.chat import ChatService
from app.services.frontend_ui_guide import frontend_ui_guide_context


@pytest.mark.parametrize(
    ("question", "reference", "landmark"),
    [
        ("精致回答在哪开启？", "chat", "关闭精致解答"),
        ("回顾页面", "reflections", "收起状态不会显示「更多」"),
        ("回顾是什么？", "reflections", "成长时间线"),
        ("右边麦克风图标是干什么的", "chat", "开始语音输入"),
        ("资料库按钮在哪里", "pages", "搜索文件、会话和消息"),
        ("用量与预算在哪配置？", "settings", "任务模型分配"),
    ],
)
def test_ui_questions_get_the_relevant_navigation_reference(question, reference, landmark):
    context = frontend_ui_guide_context(question, origin="app")
    assert f"### references/{reference}.md" in context
    assert landmark in context
    assert len(context) <= 9_000


@pytest.mark.parametrize(
    ("question", "origin"),
    [
        ("解释一下二分查找", "app"),
        ("帮我复习线性代数", "app"),
        ("如何配置 nginx", "app"),
        ("回顾页面在哪", "wechat"),
        ("精致回答在哪", "feishu"),
        ("生成每日回顾", "scheduler"),
    ],
)
def test_unrelated_turns_do_not_carry_the_ui_guide(question, origin):
    assert frontend_ui_guide_context(question, origin=origin) == ""


def test_ui_skill_reaches_both_provider_prompt_paths_without_agent_tools(monkeypatch):
    service = ChatService(None, "ws", "user", None, settings=Settings(_env_file=None))
    session = SimpleNamespace(session_kind="normal", context_capsule={})
    monkeypatch.setattr(service.sessions, "require", lambda *_: session)
    monkeypatch.setattr(service, "_session_timeline", lambda *_: [])
    monkeypatch.setattr(service, "_latest_prefix_summary", lambda *_: None)
    monkeypatch.setattr(service, "_structured_history_messages", lambda *_, **__: [])
    monkeypatch.setattr(service, "_style_instructions", lambda **_: "")
    monkeypatch.setattr(service, "_style_instruction_parts", lambda **_: ("", ""))
    monkeypatch.setattr(service, "_authorized_context", lambda *_, **__: "")
    monkeypatch.setattr(service, "_build_v2_memory_context", lambda *_, **__: (None, {}))
    text, _ = service._build_model_prompt("session", "精致回答怎么打开？")
    assert "### references/chat.md" in text
    messages, _ = service._build_structured_messages("session", "回顾页面在哪里？")
    assert any(
        message.role == "system" and "### references/reflections.md" in message.content
        for message in messages
    )
