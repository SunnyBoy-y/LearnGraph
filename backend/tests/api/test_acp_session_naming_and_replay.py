from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

from app.core.database import SessionLocal
from app.domain.acp_models import ACPAgentConfig
from app.domain.models import ChatSession, Message
from app.services.acp.config_replay import replay_saved_session_config
from app.services.acp.internal_mcp import ACPInternalMCPScope
from app.services.acp.session_naming import (
    build_session_system_prompt_kwargs,
    detect_system_prompt_append_mode,
    execute_lg_session_set_title,
    normalize_session_title,
    should_inject_naming_instruction,
)
from app.services.acp.turn_runner import run_acp_prompt_turn


def test_system_prompt_append_mode_and_kwargs() -> None:
    ag_caps = {"_meta": {"antigravity": {"systemPrompt": {"append": True}}}}
    assert detect_system_prompt_append_mode(ag_caps) == "antigravity_meta"
    kw_ag = build_session_system_prompt_kwargs(ag_caps, inject_learngraph_mcp=True)
    assert "antigravity" in kw_ag
    assert "lg_session_set_title" in kw_ag["antigravity"]["systemPrompt"]["append"]
    assert build_session_system_prompt_kwargs(ag_caps, inject_learngraph_mcp=False) == {}

    std_caps = {"sessionCapabilities": {"systemPrompt": {}}}
    assert detect_system_prompt_append_mode(std_caps) == "standard"
    kw_std = build_session_system_prompt_kwargs(std_caps, inject_learngraph_mcp=True)
    assert kw_std["system_prompt"].mode == "append"
    assert "lg_session_set_title" in kw_std["system_prompt"].content[0].text

    assert detect_system_prompt_append_mode({}) is None
    assert build_session_system_prompt_kwargs({}, inject_learngraph_mcp=True) == {}


def test_normalize_session_title_strips_quotes_and_collapses_whitespace() -> None:
    assert normalize_session_title('  "ACP 协议\n快速入门"  ') == "ACP 协议 快速入门"
    assert normalize_session_title("「学习路线」") == "学习路线"
    assert len(normalize_session_title("a" * 120)) == 80


def test_session_naming_instruction_and_tool_execution(register_user) -> None:
    _, workspace, *_ = register_user("acp-naming-user")
    with SessionLocal() as db:
        cs = ChatSession(workspace_id=workspace, title="新会话")
        db.add(cs)
        db.commit()
        session_id = cs.id

        assert should_inject_naming_instruction(db, workspace, session_id, "帮我理解ACP协议") is True
        assert should_inject_naming_instruction(db, workspace, session_id, "/compact") is False

        db.add(
            Message(
                workspace_id=workspace,
                session_id=session_id,
                role="user",
                status="completed",
                content="帮我理解ACP协议的通信机制和生命周期",
                parts=[],
            )
        )
        cs.title = "帮我理解ACP协议的通信机制和生命周期"[:24]
        db.commit()
        assert should_inject_naming_instruction(db, workspace, session_id, "继续讲") is True

    # Denied without workspace.write
    ro_scope = ACPInternalMCPScope(
        workspace_id=workspace,
        chat_session_id=session_id,
        actor_id="u1",
        tenant_id="t1",
        permissions=frozenset({"workspace.read"}),
        expires_at=None,  # type: ignore[arg-type]
    )
    out_denied, is_err, events = execute_lg_session_set_title(ro_scope, SessionLocal, {"title": "New"})
    assert is_err is True
    assert json.loads(out_denied)["error"] == "permission_denied"
    assert events == []

    # Allowed with workspace.write
    rw_scope = ACPInternalMCPScope(
        workspace_id=workspace,
        chat_session_id=session_id,
        actor_id="u1",
        tenant_id="t1",
        permissions=frozenset({"workspace.read", "workspace.write"}),
        expires_at=None,  # type: ignore[arg-type]
    )
    out_ok, is_err, events = execute_lg_session_set_title(
        rw_scope,
        SessionLocal,
        {"title": "“ACP协议通信与生命周期”"},
    )
    assert is_err is False
    assert json.loads(out_ok)["title"] == "ACP协议通信与生命周期"
    assert events == [
        {
            "type": "session.title_updated",
            "session_id": session_id,
            "title": "ACP协议通信与生命周期",
        }
    ]

    with SessionLocal() as db:
        assert db.get(ChatSession, session_id).title == "ACP协议通信与生命周期"  # type: ignore[union-attr]
        assert should_inject_naming_instruction(db, workspace, session_id, "继续讲") is False


def test_turn_runner_applies_fallback_title_and_injects_naming_block(register_user) -> None:
    _, workspace, *_ = register_user("acp-turn-title-user")
    with SessionLocal() as db:
        cs = ChatSession(workspace_id=workspace, title="新会话")
        agent = ACPAgentConfig(
            workspace_id=workspace,
            agent_key="agy-title-test",
            display_name="agy",
            command=["agy"],
            args=["acp", "--stdio"],
            inject_learngraph_mcp=True,
        )
        db.add_all([cs, agent])
        db.commit()
        session_id = cs.id
        agent_snapshot = SimpleNamespace(
            id=agent.id,
            agent_key=agent.agent_key,
            inject_learngraph_mcp=True,
        )

    captured_calls: list[dict] = []

    class FakeConnection:
        async def prompt(self, *, session_id: str, prompt: list):
            captured_calls.append({"session_id": session_id, "prompt": prompt})
            return SimpleNamespace(stop_reason="end_turn")

    conn = SimpleNamespace(
        connection=FakeConnection(),
        session_queues={},
        meta_buffers={},
    )

    async def _collect():
        out = []
        async for ev in run_acp_prompt_turn(
            conn=conn,
            session_factory=SessionLocal,
            workspace_id=workspace,
            chat_session_id=session_id,
            agent=agent_snapshot,  # type: ignore[arg-type]
            external_session_id="ext-1",
            content="请帮我系统学习ACP协议与MCP集成",
            context_blocks=None,
            cancel_fn=lambda: asyncio.sleep(0),  # type: ignore[arg-type, return-value]
        ):
            out.append(ev)
        return out

    events = asyncio.run(_collect())
    started = next(e for e in events if e["type"] == "message.started")
    assert started["session_title"] == "请帮我系统学习ACP协议与MCP集成"[:24]

    prompt_blocks = captured_calls[0]["prompt"]
    assert len(prompt_blocks) == 2
    assert "lg_session_set_title" in prompt_blocks[0].text
    assert prompt_blocks[1].text == "请帮我系统学习ACP协议与MCP集成"

    with SessionLocal() as db:
        assert db.get(ChatSession, session_id).title == "请帮我系统学习ACP协议与MCP集成"[:24]  # type: ignore[union-attr]
        saved_user = db.query(Message).filter_by(session_id=session_id, role="user").one()
        assert saved_user.content == "请帮我系统学习ACP协议与MCP集成"

    # When systemPrompt.append is supported, turn_runner must NOT prepend a per-turn naming block.
    captured_calls.clear()
    conn_sp = SimpleNamespace(
        connection=FakeConnection(),
        session_queues={},
        meta_buffers={},
        initialize_result={"agentCapabilities": {"_meta": {"antigravity": {"systemPrompt": {"append": True}}}}},
    )

    async def _collect_sp():
        out = []
        async for ev in run_acp_prompt_turn(
            conn=conn_sp,
            session_factory=SessionLocal,
            workspace_id=workspace,
            chat_session_id=session_id,
            agent=agent_snapshot,  # type: ignore[arg-type]
            external_session_id="ext-1",
            content="继续讲解",
            context_blocks=None,
            cancel_fn=lambda: asyncio.sleep(0),  # type: ignore[arg-type, return-value]
        ):
            out.append(ev)
        return out

    asyncio.run(_collect_sp())
    assert len(captured_calls[0]["prompt"]) == 1
    assert captured_calls[0]["prompt"][0].text == "继续讲解"


def test_replay_saved_session_config_restores_model_thinking_and_mode() -> None:
    calls: list[tuple[str, dict]] = []

    class FakeConnection:
        async def set_config_option(self, *, config_id: str, session_id: str, value: str):
            calls.append(("session/set_config_option", {"configId": config_id, "sessionId": session_id, "value": value}))
            return SimpleNamespace(
                config_options=[
                    {
                        "id": "model",
                        "currentValue": value if config_id == "model" else "gemini-helium",
                        "options": [
                            {"value": "gemini-neon"},
                            {"value": "gemini-helium"},
                        ],
                    },
                    {
                        "id": "thinking_level",
                        "currentValue": value if config_id == "thinking_level" else "high",
                        "options": [
                            {"value": "low"},
                            {"value": "high"},
                        ],
                    },
                ]
            )

        async def set_session_mode(self, *, session_id: str, mode_id: str):
            calls.append(("session/set_mode", {"sessionId": session_id, "modeId": mode_id}))
            return SimpleNamespace()

    conn = SimpleNamespace(connection=FakeConnection(), meta_buffers={})

    effective_mode, effective_options = asyncio.run(
        replay_saved_session_config(
            conn=conn,
            ext_sid="ext-replay",
            saved_mode="plan",
            saved_config_options=[
                {"id": "model", "currentValue": "gemini-helium"},
                {"id": "thinking_level", "currentValue": "low"},
                {"id": "deprecated", "currentValue": "gone"},
            ],
            current_mode="default",
            current_modes={"availableModes": [{"id": "default"}, {"id": "plan"}]},
            current_config_options=[
                {
                    "id": "model",
                    "currentValue": "gemini-neon",
                    "options": [{"value": "gemini-neon"}, {"value": "gemini-helium"}],
                },
                {
                    "id": "thinking_level",
                    "currentValue": "high",
                    "options": [{"value": "low"}, {"value": "high"}],
                },
            ],
        )
    )

    assert effective_mode == "plan"
    by_id = {opt["id"]: opt["currentValue"] for opt in effective_options}
    assert by_id == {"model": "gemini-helium", "thinking_level": "low"}
    assert [m for m, _ in calls] == [
        "session/set_config_option",
        "session/set_config_option",
        "session/set_mode",
    ]
    assert conn.meta_buffers["ext-replay"]["current_mode"] == "plan"
    assert conn.meta_buffers["ext-replay"]["config_options"] == effective_options
