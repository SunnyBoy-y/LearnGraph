from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import pytest

from sqlalchemy import select

from app.core.database import SessionLocal
from app.domain.models import ChatGoalRun, ChatSession, ContextSummary, Message
from app.prompts.turn import evidence_block
from app.providers.ports.model import ProviderStreamEvent
from app.providers.remote.openai import ProviderHTTPError
from app.services.chat import ChatService
from app.services.context_compaction import (
    IN_LOOP_SUMMARY_PREFIX,
    MICROCOMPACT_MARKER,
    REHYDRATION_PREFIX,
)


def _events(body: str) -> list[dict]:
    return [json.loads(line[5:]) for line in body.splitlines() if line.startswith("data:")]


def _start_session(client, register_user, auth_headers):
    token, ws, _, _ = register_user(prefix="cmp")
    headers = auth_headers(token, ws)
    resp = client.post("/api/v1/sessions", headers=headers, json={"title": "compaction suite"})
    assert resp.status_code in (200, 201), resp.text
    return headers, resp.json()["id"]


class CompactionTestProvider:
    available = True
    remote_capability = True
    provider_type = "openai"
    provider_id = "stub-provider"
    model_id = "stub-model"
    supports_structured_chat = True
    supports_agent_tools = True
    supports_sync_compaction = True
    thinking_mode = "off"
    actual_reasoning_effort = None
    search_route = "disabled"
    last_usage: dict = {}

    def __init__(
        self,
        *,
        context_window_tokens: int = 256_000,
        capabilities: dict | None = None,
        tool_rounds: int = 0,
        overflow_on_round: int | None = None,
    ):
        self.context_window_tokens = context_window_tokens
        self.capabilities = capabilities or {}
        self.tool_rounds = tool_rounds
        self.overflow_on_round = overflow_on_round
        self.calls = 0
        self.histories: list[list[dict]] = []
        self.summary_prompts: list[str] = []
        self.output_limits: list[int] = []
        self._overflow_raised = False

    def stream_chat(self, messages, **kwargs):
        # Synchronous compaction helper calls stream_chat with a single user prompt
        if (
            len(messages) == 1
            and messages[0].role == "user"
            and (
                "execution handoff summary" in (messages[0].content or "")
                or "会话摘要器" in (messages[0].content or "")
                or "PRIORITY FOCUS FROM USER" in (messages[0].content or "")
            )
        ):
            self.summary_prompts.append(messages[0].content or "")
            yield ProviderStreamEvent(
                "text_delta",
                content="1. Primary Goal: compacted test summary\n2. Pending Work: continue",
            )
            yield ProviderStreamEvent("completed", finish_reason="stop")
            return

        self.calls += 1
        self.output_limits.append(self.max_output_tokens)
        self.histories.append([m.as_payload() for m in messages])

        if self.overflow_on_round is not None and self.calls == self.overflow_on_round and not self._overflow_raised:
            self._overflow_raised = True
            raise ProviderHTTPError(
                "This model's maximum context length is exceeded (context_length_exceeded)",
                status_code=400,
            )

        if self.calls <= self.tool_rounds:
            yield ProviderStreamEvent(
                "tool_calls",
                tool_calls=[
                    {
                        "id": f"call_{self.calls}",
                        "type": "function",
                        "function": {
                            "name": "sandbox_read_file",
                            "arguments": json.dumps({"path": f"notes_{self.calls}.md"}),
                        },
                    }
                ],
            )
            yield ProviderStreamEvent("completed", finish_reason="tool_calls")
            return

        yield ProviderStreamEvent("text_delta", content="Compaction verified and task finished.")
        yield ProviderStreamEvent("completed", finish_reason="stop")


def _install_provider(monkeypatch, provider: CompactionTestProvider, *, tool_output_chars: int = 1200, durable_goal: bool = False):
    from app.api.routers import chat as router

    executed: list[str] = []

    def factory(db, context, settings, **kwargs):
        svc = ChatService(
            db,
            context.workspace_id,
            context.principal.user_id,
            provider,
            settings=settings,
            retry_delays=(0,),
            retry_jitter_ratio=0,
        )
        svc._build_fast_preface_provider = lambda: None
        if durable_goal:
            goal = db.scalar(select(ChatGoalRun).where(ChatGoalRun.workspace_id == context.workspace_id))
            if goal is not None:
                svc._durable_goal_round = True
                svc.turn_origin = {"kind": "goal_start", "goal_id": goal.id, "round": 1}
        svc._agent_skill_package_instructions = lambda **kwargs: "test-route"
        svc._agent_tool_definitions = lambda *args, **kwargs: [
            {
                "type": "function",
                "function": {
                    "name": "sandbox_read_file",
                    "description": "Read a file inside the session sandbox.",
                    "parameters": {
                        "type": "object",
                        "properties": {"path": {"type": "string"}},
                        "required": ["path"],
                    },
                },
            }
        ]

        def execute(call, domains, session_id, **kwargs):
            executed.append(call["id"])
            payload = {
                "status": "completed",
                "path": f"notes_{len(executed)}.md",
                "content": f"RESULT_{len(executed)}_" + ("Z" * tool_output_chars),
            }
            return json.dumps(payload), {"status": "completed"}, []

        svc._execute_agent_tool = execute
        return svc

    monkeypatch.setattr(router, "service", factory)
    return executed


def _attach_scope_goal(sid: str, objective: str) -> None:
    with SessionLocal() as db:
        session = db.get(ChatSession, sid)
        db.add(ChatGoalRun(session_id=sid, workspace_id=session.workspace_id, actor_id="scope-actor",
                           objective=objective, job_id="scope-fixture", status="running", summary="Prior progress"))
        db.commit()


# Allow the initial goal and tool schema to fit. The provider simulates overflow on call six.
@pytest.mark.parametrize("window,output_chars", [(20_000, 4000), (10_000, 1800)],
                         ids=["recoverable-overflow", "small-window-recovery"])
def test_complete_goal_scope_reaches_every_execution_request_after_overflow(
    client, register_user, auth_headers, monkeypatch, window, output_chars
):
    objective = "Inspect the five notes. " + "a" * 1000 + " NEVER_PUBLISH_PRIVATE_FILES " + "b" * 1000 + " REQUIRE_OWNER_APPROVAL"
    provider = CompactionTestProvider(context_window_tokens=window, tool_rounds=5, overflow_on_round=6)
    executed = _install_provider(monkeypatch, provider, tool_output_chars=output_chars, durable_goal=True)
    headers, sid = _start_session(client, register_user, auth_headers)
    _attach_scope_goal(sid, objective)
    response = client.post(f"/api/v1/sessions/{sid}/messages/stream", headers=headers,
                           json={"content": objective, "agent_mode": True})
    assert response.status_code == 200, response.text
    events = _events(response.text)
    assert any(event["type"] == "message.completed" for event in events), response.text[-2000:]
    assert provider.calls == 7
    assert any(event["type"] == "context.compaction.completed" for event in events)
    assert executed == ["call_1", "call_2", "call_3", "call_4", "call_5"]
    assert provider.summary_prompts
    for request in provider.histories:
        assert any(objective in (message.get("content") or "") for message in request)
        declared = {call["id"] for message in request if message.get("role") == "assistant"
                    for call in message.get("tool_calls", [])}
        assert all(message["tool_call_id"] in declared for message in request if message.get("role") == "tool")
    states = [message for request in provider.histories for message in request
              if isinstance(message.get("content"), str) and message["content"].startswith(f"[{REHYDRATION_PREFIX}]")]
    assert states and all(message["role"] == "user" and objective in message["content"] for message in states)


def test_irreducible_goal_scope_blocks_execution_instead_of_losing_constraints(
    client, register_user, auth_headers, monkeypatch
):
    objective = "核验资料，未经我确认不得发布。" + "资料" * 1700 + "必须保留全部来源，不得删除原始文件。"
    provider = CompactionTestProvider(context_window_tokens=4500, tool_rounds=1)
    executed = _install_provider(monkeypatch, provider, durable_goal=True)
    headers, sid = _start_session(client, register_user, auth_headers)
    _attach_scope_goal(sid, objective)
    response = client.post(f"/api/v1/sessions/{sid}/messages/stream", headers=headers,
                           json={"content": objective, "agent_mode": True})
    assert response.status_code == 200, response.text
    events = _events(response.text)
    assert any(event["type"] == "message.failed" for event in events), response.text
    assert "context_budget_exceeded" in response.text
    assert provider.calls == 0 and executed == []
    assert not provider.summary_prompts
    failed = next(e for e in events if e["type"] == "message.failed")
    with SessionLocal() as db:
        saved = db.get(Message, failed["message_id"])
        assert saved.provider_trace["last_error"]["code"] == "context_budget_exceeded"
        assert saved.provider_trace["last_error"]["kind"] == "context_limit"


def test_context_usage_includes_tool_definitions_and_090_default_ratio(
    client, register_user, auth_headers, monkeypatch
):
    provider = CompactionTestProvider(context_window_tokens=128_000)
    _install_provider(monkeypatch, provider)
    headers, sid = _start_session(client, register_user, auth_headers)

    chat_usage = client.get(
        f"/api/v1/sessions/{sid}/context-usage?agent_mode=false", headers=headers
    )
    assert chat_usage.status_code == 200, chat_usage.text
    chat_body = chat_usage.json()

    agent_usage = client.get(
        f"/api/v1/sessions/{sid}/context-usage?agent_mode=true", headers=headers
    )
    assert agent_usage.status_code == 200, agent_usage.text
    agent_body = agent_usage.json()

    assert chat_body["compaction_ratio"] == 0.9
    assert agent_body["compaction_ratio"] == 0.9
    assert agent_body["estimated_tokens"] > chat_body["estimated_tokens"]


def test_manual_compact_endpoint_supports_focus_and_force(
    client, register_user, auth_headers, monkeypatch
):
    provider = CompactionTestProvider(context_window_tokens=128_000)
    _install_provider(monkeypatch, provider)
    headers, sid = _start_session(client, register_user, auth_headers)

    # Create a few completed turns so there is history to compact
    for idx in range(3):
        resp = client.post(
            f"/api/v1/sessions/{sid}/messages/stream",
            headers=headers,
            json={"content": f"Turn {idx}: inspect SQLite lock tracebacks and Redis cache"},
        )
        assert resp.status_code == 200, resp.text
        assert any(e["type"] == "message.completed" for e in _events(resp.text))

    # Without force or focus on a small conversation, manual compact skips cleanly
    skipped_resp = client.post(f"/api/v1/sessions/{sid}/compact", headers=headers)
    assert skipped_resp.status_code == 200, skipped_resp.text
    skipped_body = skipped_resp.json()
    assert skipped_body["skipped"] is True
    assert skipped_body["reason"] == "context_too_small"
    assert client.get(f"/api/v1/sessions/{sid}/context-summary", headers=headers).json() is None

    # With focus + force, manual compact runs synchronous structured handoff summary
    focus_text = "保留 SQLite 锁报错堆栈与 Redis 缓存键名"
    forced_resp = client.post(
        f"/api/v1/sessions/{sid}/compact",
        headers=headers,
        json={"focus": focus_text, "force": True},
    )
    assert forced_resp.status_code == 200, forced_resp.text
    forced_body = forced_resp.json()
    assert forced_body["skipped"] is False
    assert forced_body["kind"] == "model"
    assert forced_body["source_message_count"] >= 1
    assert any(focus_text in p for p in provider.summary_prompts)

    with SessionLocal() as db:
        summaries = list(
            db.scalars(select(ContextSummary).where(ContextSummary.session_id == sid))
        )
        assert len(summaries) == 1
        assert summaries[0].kind == "model"
        view = client.get(f"/api/v1/sessions/{sid}/context-summary", headers=headers).json()
        assert view["summary"] == summaries[0].summary
        assert view["last_message_id"] == summaries[0].source_message_ids[-1]
        assert view["turn_count"] == 1


def test_compaction_view_matches_active_prefix_and_counts_only_user_turns(client, register_user, auth_headers):
    headers, sid = _start_session(client, register_user, auth_headers)
    other, _ = _start_session(client, register_user, auth_headers)
    path = f"/api/v1/sessions/{sid}"
    with SessionLocal() as db:
        workspace_id = db.get(ChatSession, sid).workspace_id
        rows = []
        for i, role in enumerate(("user", "assistant", "user", "assistant", "user", "assistant")):
            row = Message(workspace_id=workspace_id, session_id=sid, role=role, content=f"text {i}",
                          created_at=datetime(2026, 1, 1, tzinfo=timezone.utc) + timedelta(seconds=i),
                          provider_trace={"turn_origin": {"kind": "goal_continuation"}} if i == 2 else {})
            db.add(row)
            db.flush()
            rows.append(row)
        covered = rows[:4]
        ids = [m.id for m in covered]
        for version, kind in enumerate(("model", "mechanical", "background"), 1):
            record = ContextSummary(workspace_id=workspace_id, session_id=sid, version=version, kind=kind,
                                    source_message_ids=ids, summary=kind * 80,
                                    source_hash=ChatService._hash("\n".join(f"{m.id}:{m.content}" for m in covered)),
                                    estimated_tokens_before=2000, estimated_tokens_after=400)
            db.add(record)
            db.flush()
            if kind == "mechanical":
                expected = {"id": record.id, "session_id": sid, "last_message_id": ids[-1], "turn_count": 1,
                            "message_count": 4, "summary": record.summary}
        db.commit()

    for route in ("context-usage", "context-summary"):
        assert client.get(f"{path}/{route}", headers=other).status_code == 404
    assert client.get(f"{path}/context-summary", headers=headers).json() == expected
    assert client.get(f"{path}/context-usage", headers=headers).json()["compaction"] == expected
    with SessionLocal() as db:
        db.get(Message, ids[0]).content = "edited"
        db.commit()
    assert client.get(f"{path}/context-summary", headers=headers).json() is None
    assert client.get(f"{path}/context-usage", headers=headers).json()["compaction"] is None


def test_reactive_overflow_compact_recovers_without_reexecuting_tools(
    client, register_user, auth_headers, monkeypatch
):
    # 5 tool rounds with bulky outputs, then overflow raised on the 6th provider call
    provider = CompactionTestProvider(
        context_window_tokens=128_000,
        tool_rounds=5,
        overflow_on_round=6,
    )
    executed = _install_provider(monkeypatch, provider, tool_output_chars=1200)
    headers, sid = _start_session(client, register_user, auth_headers)

    # Attach an active /goal (ChatGoalRun) to verify rehydration preserves goal state across compaction
    with SessionLocal() as db:
        session = db.get(ChatSession, sid)
        goal = ChatGoalRun(
            session_id=sid,
            workspace_id=session.workspace_id,
            actor_id="test-actor",
            objective="Inspect notes_1..5 and summarize",
            job_id="job-compact-1",
            status="active",
            rounds_used=2,
            max_rounds=8,
            summary="First notes collected",
        )
        db.add(goal)
        db.commit()

    resp = client.post(
        f"/api/v1/sessions/{sid}/messages/stream",
        headers=headers,
        json={"content": "Inspect all five files and summarize.", "agent_mode": True},
    )
    assert resp.status_code == 200, resp.text
    events = _events(resp.text)
    event_types = [e["type"] for e in events]
    assert "context.compaction.completed" in event_types
    assert "message.completed" in event_types

    compaction_events = [e for e in events if e["type"] == "context.compaction.completed"]
    assert any(e["payload"]["reason"] == "reactive_context_overflow" for e in compaction_events)

    # Tools were executed exactly once each (no duplicate re-execution on overflow retry)
    assert executed == ["call_1", "call_2", "call_3", "call_4", "call_5"]

    # Retry history after overflow must be compacted/microcompacted and include rehydration
    retry_history = provider.histories[-1]
    serialized_retry = json.dumps(retry_history, ensure_ascii=False)
    assert (
        MICROCOMPACT_MARKER in serialized_retry
        or IN_LOOP_SUMMARY_PREFIX in serialized_retry
    )
    if IN_LOOP_SUMMARY_PREFIX in serialized_retry:
        assert REHYDRATION_PREFIX in serialized_retry
        assert "Inspect notes_1..5 and summarize" in serialized_retry

    # Verify protocol validity of retry history: every tool message matches a kept assistant tool_call
    declared_ids = {
        tc["id"]
        for m in retry_history
        if m.get("role") == "assistant" and m.get("tool_calls")
        for tc in m["tool_calls"]
    }
    for m in retry_history:
        if m.get("role") == "tool":
            assert m["tool_call_id"] in declared_ids

    completed_id = [e for e in events if e["type"] == "message.completed"][-1]["message_id"]
    with SessionLocal() as db:
        msg = db.get(Message, completed_id)
        assert msg.provider_trace.get("reactive_overflow_compactions") == 1


def test_proactive_in_loop_microcompact_and_split_turn_on_tight_budget(
    client, register_user, auth_headers, monkeypatch
):
    # The effective threshold is 90% of the 6,000-token window.
    provider = CompactionTestProvider(
        context_window_tokens=6_000,
        tool_rounds=8,
    )
    executed = _install_provider(monkeypatch, provider, tool_output_chars=1_800)
    headers, sid = _start_session(client, register_user, auth_headers)

    resp = client.post(
        f"/api/v1/sessions/{sid}/messages/stream",
        headers=headers,
        json={"content": "Run 8 inspection steps.", "agent_mode": True},
    )
    assert resp.status_code == 200, resp.text
    events = _events(resp.text)
    assert any(e["type"] == "message.completed" for e in events)
    assert len(executed) == 8

    completed_id = [e for e in events if e["type"] == "message.completed"][-1]["message_id"]
    with SessionLocal() as db:
        msg = db.get(Message, completed_id)
        trace = msg.provider_trace or {}
        assert (trace.get("microcompact_cleared") or 0) > 0 or (trace.get("in_loop_compactions") or 0) > 0
        assert all(any(item["role"] == "system" for item in request) for request in provider.histories)
        assert all(item["role"] == "user" for request in provider.histories for item in request
                   if (item.get("content") or "").startswith(IN_LOOP_SUMMARY_PREFIX))


def test_old_turns_are_summarized_only_at_threshold_and_reused_after_reload(
    client, register_user, auth_headers, monkeypatch
):
    provider = CompactionTestProvider(context_window_tokens=100_000, capabilities={"chat_compaction_ratio": 0.9})
    provider.max_output_tokens = 100_000
    _install_provider(monkeypatch, provider)
    headers, sid = _start_session(client, register_user, auth_headers)

    def ask(content):
        response = client.post(f"/api/v1/sessions/{sid}/messages/stream", headers=headers,
                               json={"content": content, "agent_mode": False})
        events = _events(response.text)
        assert any(event["type"] == "message.completed" for event in events), response.text[-800:]
        return events

    ask("ORIGINAL " + "天" * 15000 + " KEEP_THIS_TAIL")
    with SessionLocal() as db:
        first = db.scalar(select(Message).where(Message.session_id == sid, Message.role == "user"))
        db.add(ContextSummary(workspace_id=first.workspace_id, session_id=sid, version=1, kind="background",
               source_message_ids=[first.id], source_hash=ChatService._hash(f"{first.id}:{first.content}"),
               summary="BACKGROUND_ONLY", estimated_tokens_before=15000, estimated_tokens_after=5))
        db.commit()
    ask("recent original")
    assert not provider.summary_prompts
    assert "KEEP_THIS_TAIL" in str(provider.histories[-1]) and "BACKGROUND_ONLY" not in str(provider.histories[-1])
    status = client.get(f"/api/v1/sessions/{sid}/context-usage?agent_mode=false", headers=headers).json()
    assert status["compaction_threshold_tokens"] == status["pre_turn_threshold_tokens"] == 90000
    assert status["compacted_message_count"] == 0
    assert status["compaction"] is None
    provider.capabilities["chat_compaction_ratio"] = 0.12
    # Retry the database transaction without repeating the summary API call.
    import sqlite3
    from sqlalchemy.exc import OperationalError

    original = ChatService._apply_first_message_title_fallback
    attempts = []

    def transient_lock(service, session, content):
        attempts.append(content)
        if len(attempts) == 1:
            raise OperationalError(None, None, sqlite3.OperationalError("database is locked"))
        return original(service, session, content)

    monkeypatch.setattr(ChatService, "_apply_first_message_title_fallback", transient_lock)
    ask("current original")
    assert attempts == ["current original", "current original"]
    assert len(provider.summary_prompts) == 1
    assert "KEEP_THIS_TAIL" in provider.summary_prompts[0] and "recent original" not in provider.summary_prompts[0]
    ask("after reload")
    assert len(provider.summary_prompts) == 1
    replay = str(provider.histories[-1])
    assert "compacted test summary" in replay and "KEEP_THIS_TAIL" not in replay
    assert "recent original" in replay and "current original" in replay
    with SessionLocal() as db:
        assert len(db.scalars(select(Message).where(Message.session_id == sid)).all()) == 8
        summary = db.scalar(select(ContextSummary).where(ContextSummary.session_id == sid, ContextSummary.kind == "model"))
        assert len(summary.source_message_ids) == 2
        view = client.get(f"/api/v1/sessions/{sid}/context-usage", headers=headers).json()["compaction"]
        assert view["last_message_id"] == summary.source_message_ids[-1]
        assert view["summary"] == summary.summary
        assert evidence_block("history_summary", view["summary"]) in [m["content"] for m in provider.histories[-1]]
        assert len(provider.summary_prompts) == 1


def test_first_turn_reduces_output_if_upstream_tokenizer_overflows(client, register_user, auth_headers, monkeypatch):
    provider = CompactionTestProvider(context_window_tokens=100_000, overflow_on_round=1)
    provider.max_output_tokens = 100_000
    _install_provider(monkeypatch, provider)
    headers, sid = _start_session(client, register_user, auth_headers)
    response = client.post(f"/api/v1/sessions/{sid}/messages/stream", headers=headers,
                           json={"content": "请解释晚霞", "agent_mode": True})
    assert any(e["type"] == "message.completed" for e in _events(response.text))
    assert not provider.summary_prompts
    assert provider.calls == 2
    assert provider.histories[0] == provider.histories[1]
    assert provider.output_limits[1] < provider.output_limits[0]
    assert provider.max_output_tokens == 100_000
