from __future__ import annotations

"""Agent tool batch execution policy and concurrency-safe scheduler.

Concurrency safety contract
---------------------------
* ``PARALLEL_SAFE_TOOL_NAMES`` lists tools proven free of any local side
  effect: no DB writes, no filesystem mutation, no sandbox mutation, and no
  provider-instance mutable state shared with sibling calls.  These are the
  only tools eligible for concurrent execution, and they must run on an
  isolated SQLAlchemy Session (see ``build_agent_tool_worker_runtime``).
* Every other tool keeps the legacy single-worker shared-executor path
  (serialized), preserving the current transaction/audit semantics exactly.
* Outcomes are always merged back in provider call order (position), never in
  completion order, so transcript replay matches the live SSE stream and
  tests are deterministic regardless of thread scheduling.
* A timed-out future is soft-cancelled only (Python threads cannot be killed);
  late work is discarded by the caller's attempt token, never replayed into
  the transcript.

This module deliberately contains no ChatService import: the scheduler is a
pure policy over ``(position, runner)`` pairs so it stays unit-testable.
"""

import time
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout, as_completed
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any, Callable, Protocol, Sequence

__all__ = [
    "AgentToolOutcome",
    "AgentToolRunEntry",
    "AgentToolRunner",
    "NATIVE_FILE_IO_PARALLEL_TOOLS",
    "PARALLEL_SAFE_TOOL_NAMES",
    "ToolExecutionClass",
    "execute_agent_tool_batch",
    "partition_parallel_tool_segments",
    "tool_execution_class",
]


class ToolExecutionClass(StrEnum):
    """Coarse concurrency class used for policy bookkeeping and auditing.

    The scheduler itself only parallelizes ``PARALLEL_SAFE_TOOL_NAMES``; the
    class taxonomy exists so future stages (resource-key scheduling, DB-read
    parallelism) have an explicit, auditable classification to extend.
    """

    PURE = "pure"  # host-local, side-effect-free computation
    EXTERNAL_READ = "external_read"  # outbound read-only I/O (search/fetch)
    DATABASE_READ = "database_read"  # DB reads on an isolated session
    DATABASE_WRITE = "database_write"  # DB writes, serialized by resource key
    WORKSPACE_WRITE = "workspace_write"  # sandbox/workspace/path mutations
    UNKNOWN = "unknown"  # extensions without a declared policy


# Tools proven free of any local side effect and safe to run concurrently on
# isolated sessions.  Keep this list small and review it on every addition:
# a tool becomes eligible only when a code audit confirms it performs no
# ``extensions.db`` write, no audit commit, no sandbox mutation, and no
# provider-instance state mutation shared across calls.
PARALLEL_SAFE_TOOL_NAMES: frozenset[str] = frozenset(
    {
        "get_current_time",
        "search_web",
        "search_images",
        # 只读且无 DB 写入的工具，可在隔离 Session 上并发执行，消除教学轮的
        # 串行往返。canvas_get_render_contract 是纯函数（无副作用）；
        # lg_goal_read 只做 select（_load_session_goal / _goal_tool_summary）。
        # 注意：lg_graph_read（builtin.graph.read）会写 ExtensionInvocation 与
        # audit 记录（invoke_builtin_tool 内有两次 commit），存在 DB 写入，故
        # 保持串行，避免 SQLite 写门闸的跨线程并发冲突。
        "canvas_get_render_contract",
        "lg_goal_read",
        "agent_runtime_snapshot",
        # M1（批量只读并行）：以下 builtin 只读查询已审计为执行路径零写——
        # 正常路径走 _success 返回，不写 ExtensionInvocation、不调 audit.record、
        # 不 commit，因此可在隔离 Session 上并发。添加新工具前必须逐个审计其
        # 完整执行路径零写（无 db.commit、无 audit.record、无 sandbox _touch、
        # 无 provider 实例可变状态跨调用共享），否则不要加入。
        "list_providers",
        "list_provider_models",
        "get_model_capabilities",
        "get_usage_summary",
        "list_usage_events",
        "get_memory_policy",
        # M2（第二批审计扩展）：同上，纯读（catalog/get/status/budget 查询）。
        # 架构决策：完整"记账异步化"（把 invoke_builtin_tool / invoke_mcp 的
        # commit 改为 outbox 批量 flush）不做——那些 commit 是工具功能本身的
        # DB 写（graph 落库、canvas 组件、skill 状态），不是纯记账，延后提交会
        # 改变工具语义与失败回滚；且扩展工具（MCP/Skill）有副作用，本就不该
        # 并行。并行白名单的策略就是"有记账的工具不并行"，已覆盖主要收益。
        "get_secret_store_status",
        "list_settings",
        "get_setting",
        "get_budget_status",
        # M4（桌面只读与进程状态并行）：以下 desktop_* 工具经审计无 DB 写入、
        # 无 audit.record、无文件系统修改、无跨调用可变状态共享，可在隔离
        # Session 上并发执行。其中涉及 desktop_file_io._slots（BoundedSemaphore(4)）
        # 的工具由调度层 _AGENT_NATIVE_FILE_IO_GATE 限制并发度，避免触发 429
        # native_file_busy 并为 UI 文件树预留槽位。
        "desktop_read_file",
        "desktop_list_files",
        "desktop_glob",
        "desktop_grep",
        "desktop_list_processes",
        "desktop_get_command",
        # M3（评估后不进白名单）：sandbox_read_file / sandbox_grep /
        # sandbox_list_files 即使 _touch_session 已降频（60s 窗口，
        # _touch_session_throttled），每次调用仍同步写 audit.record +
        # commit（安全审计要求逐次记录），不满足"执行路径零写"的并行
        # 准入门槛，保持串行。批量场景用 sandbox_read_file 的 paths 参数
        # 一次读多个文件（一次 audit+commit），效果等价于并行而无需放宽
        # 审计语义。
    }
)

# Subset of PARALLEL_SAFE_TOOL_NAMES that acquire desktop_file_io._slots
# (BoundedSemaphore(4), non-blocking).  The chat coordinator gates concurrent
# worker execution of these tools so batches > 3 queue cleanly instead of
# failing with 429 native_file_busy.
NATIVE_FILE_IO_PARALLEL_TOOLS: frozenset[str] = frozenset(
    {
        "desktop_read_file",
        "desktop_list_files",
        "desktop_glob",
        "desktop_grep",
    }
)

# Deterministic classification for every built-in Agent tool.  Extensions
# (MCP/Skill) default to UNKNOWN and are never parallelized by this module.
_DATABASE_READ_TOOLS: frozenset[str] = frozenset(
    {
        "search_session_fragments",
        "search_conversation_history",
        "query_memory_timeline",
        "read_conversation_segment",
        "create_conversation_link",
        "get_memory_evidence",
        "subapp_observe",
        "list_providers",
        "list_provider_models",
        "get_model_capabilities",
        "get_secret_store_status",
        "list_settings",
        "get_setting",
        "get_provider_balance",
        "get_provider_balance_query_config",
        "get_alert_email_config",
        "get_functional_model_defaults",
        "list_secret_labels",
        "get_budget_status",
        "list_budget_alerts",
        "get_exchange_rate",
        "list_manual_prices",
        "get_usage_summary",
        "list_usage_events",
        "get_memory_policy",
        "list_plugins",
        "get_local_probe_policy",
        "read_chart",
        "lg_goal_read",
        "component_list",
        "list_session_files",
        "agent_runtime_snapshot",
    }
)

_PURE_TOOLS: frozenset[str] = frozenset(
    {
        "get_current_time",
        "canvas_get_render_contract",
        "create_chart",
    }
)

_EXTERNAL_READ_TOOLS: frozenset[str] = frozenset(
    {
        "search_web",
        "search_images",
        # fetch_web_page may consume a one-time authorization grant (a DB
        # write) or create an authorization challenge, so it is *not*
        # parallel-safe even though its hot path is read-only I/O.
        "parallel_web_research",
        "desktop_read_file",
        "desktop_list_files",
        "desktop_glob",
        "desktop_grep",
        "desktop_list_processes",
        "desktop_get_command",
    }
)

# Everything not listed above and not sandbox_*/unknown falls into
# DATABASE_WRITE (management writes, Goal/Graph writes, memory writes,
# provider writes, canvas/artifact writes, image/file persistence, etc.).
_DATABASE_WRITE_TOOLS: frozenset[str] = frozenset(
    {
        "propose_memory_draft",
        "canvas_emit_trusted_component",
        "ui_stream",
        "canvas_emit_magic_card",
        "artifact_publish_card",
        "component_register_manifest",
        "component_authorize",
        "lg_graph_create",
        "lg_graph_propose_change",
        "lg_goal_create",
        "lg_goal_confirm",
        "lg_goal_ask",
        "lg_goal_ask_batch",
        "lg_goal_edit_draft",
        "subapp_patch_state",
        "create_provider",
        "update_provider",
        "rotate_provider_secret",
        "delete_provider",
        "put_model_capabilities",
        "refresh_provider_models",
        "probe_provider",
        "verify_provider_declaration",
        "validate_provider_default_models",
        "configure_dashscope_balance",
        "update_setting",
        "rename_conversation",
        "update_provider_balance_query_config",
        "set_model_enabled",
        "set_models_enabled",
        "update_alert_email_config",
        "test_alert_email",
        "set_functional_model_default",
        "list_budget_policies",
        "delete_budget_policy",
        "acknowledge_budget_alert",
        "set_exchange_rate",
        "refresh_exchange_rate",
        "upsert_manual_price",
        "remove_manual_price",
        "refresh_models_dev_snapshot",
        "update_memory_policy",
        "reindex_memory_embeddings",
        "toggle_plugin",
        "update_local_probe_policy",
        "refresh_mcp_server",
        "update_skill_manifest",
        "transcribe_audio",
        "analyze_image",
        "download_external_image",
        "download_github_source",
        "fetch_web_page",
        "read_session_file",
        "generate_image",
    }
)


def tool_execution_class(name: str) -> ToolExecutionClass:
    """Return the auditable concurrency class for a built-in tool name."""
    if name in _PURE_TOOLS:
        return ToolExecutionClass.PURE
    if name in _EXTERNAL_READ_TOOLS:
        return ToolExecutionClass.EXTERNAL_READ
    if name in _DATABASE_READ_TOOLS:
        return ToolExecutionClass.DATABASE_READ
    if name in _DATABASE_WRITE_TOOLS:
        return ToolExecutionClass.DATABASE_WRITE
    if name.startswith("sandbox_"):
        return ToolExecutionClass.WORKSPACE_WRITE
    return ToolExecutionClass.UNKNOWN


@dataclass(frozen=True, slots=True)
class AgentToolRunEntry:
    """One tool call scheduled in a batch.

    ``position`` is the provider call index (0-based, stable order); outcomes
    are merged back into the transcript in this order, never in completion
    order.  ``run_id`` is the per-tool audit run id (may be shared by multiple
    tools of one assistant turn, mirroring the legacy call site).
    """

    position: int
    tool_call: dict[str, Any]
    tool_name: str
    run_id: str


@dataclass(frozen=True, slots=True)
class AgentToolOutcome:
    """Immutable result of one tool execution, safe to hand across threads."""

    position: int
    tool_call_id: str
    tool_name: str
    content: str
    meta: dict[str, Any]
    sources: tuple[dict[str, Any], ...]
    timed_out: bool = False
    elapsed_ms: int = 0
    error: str | None = None


class AgentToolRunner(Protocol):
    """A runner executes one entry and returns its immutable outcome.

    Implementations must not touch the caller's SQLAlchemy Session, SSE
    sequence, MessagePart ordinal, or transcript state from a worker thread.
    """

    def __call__(self, entry: AgentToolRunEntry) -> AgentToolOutcome: ...


def execute_agent_tool_batch(
    entries: Sequence[AgentToolRunEntry],
    runner: AgentToolRunner,
    *,
    max_workers: int,
    timeout_seconds: float | None,
    parallel_safe: bool,
    is_cancelled: Callable[[], bool] | None = None,
) -> list[AgentToolOutcome]:
    """Run a batch of tool calls and return outcomes in provider order.

    * ``parallel_safe=True`` and more than one entry: execute concurrently on
      ``ThreadPoolExecutor`` with ``max_workers`` bounded; every future gets an
      independent deadline (``timeout_seconds``); a timed-out future is
      soft-cancelled and replaced with a timeout outcome.
    * Otherwise: run serially in provider order via the same runner, so the
      legacy path keeps its exact semantics.
    * ``is_cancelled`` (when provided) is honored between serial executions
      only; concurrent batches start all workers up front and rely on the
      caller's attempt token to discard late results.
    """
    outcomes: list[AgentToolOutcome | None] = [None] * len(entries)
    if parallel_safe and len(entries) > 1 and max_workers > 1:
        worker_count = min(len(entries), max(1, int(max_workers)))
        with ThreadPoolExecutor(max_workers=worker_count) as executor:
            future_to_position = {
                executor.submit(runner, entry): entry.position for entry in entries
            }
            pending = set(future_to_position)
            completed_positions: set[int] = set()
            try:
                iterator = (
                    as_completed(future_to_position)
                    if timeout_seconds is None
                    else as_completed(future_to_position, timeout=timeout_seconds)
                )
                for future in iterator:
                    pending.discard(future)
                    position = future_to_position[future]
                    completed_positions.add(position)
                    try:
                        outcomes[position] = future.result()
                    except Exception:
                        entry = _entry_at(entries, position)
                        outcomes[position] = _failure_outcome(
                            entry, "agent_tool_failed", "The authorized tool failed"
                        )
            except FutureTimeout:
                # Every still-pending worker shares the batch deadline (soft
                # only; Python threads cannot be killed). The caller's attempt
                # token discards any late result.
                for future in pending:
                    future.cancel()
                    position = future_to_position[future]
                    entry = _entry_at(entries, position)
                    outcomes[position] = AgentToolOutcome(
                        position=position,
                        tool_call_id=str(entry.tool_call.get("id") or ""),
                        tool_name=entry.tool_name,
                        content=_timeout_content(timeout_seconds, entry.tool_name),
                        meta={
                            "status": "failed",
                            "reason": "agent_tool_timeout",
                            "timeout_seconds": timeout_seconds,
                        },
                        sources=(),
                        timed_out=True,
                    )
    else:
        for entry in entries:
            if is_cancelled is not None and is_cancelled():
                outcomes[entry.position] = _failure_outcome(
                    entry, "agent_tool_cancelled", "Tool batch was cancelled"
                )
                continue
            try:
                outcomes[entry.position] = runner(entry)
            except Exception:
                outcomes[entry.position] = _failure_outcome(
                    entry, "agent_tool_failed", "The authorized tool failed"
                )
    assert all(item is not None for item in outcomes)
    return [item for item in outcomes if item is not None]  # type: ignore[misc]


def _entry_at(entries: Sequence[AgentToolRunEntry], position: int) -> AgentToolRunEntry:
    for entry in entries:
        if entry.position == position:
            return entry
    raise LookupError(f"No batch entry at position {position}")


def _failure_outcome(entry: AgentToolRunEntry, reason: str, message: str) -> AgentToolOutcome:
    import json as _json
    from app.services.agent_runtime import _classify_tool_failure

    classification = _classify_tool_failure(reason, message, {})
    payload: dict[str, Any] = {
        "ok": False,
        "error": reason,
        "category": classification["category"],
        "message": message,
        "retryable": classification["retryable"],
        "side_effects": classification["side_effects"],
    }
    if classification.get("recovery"):
        payload["recovery"] = classification["recovery"]
    meta = {
        "status": "failed",
        "reason": reason,
        "error_code": reason,
        "error_category": classification["category"],
        "retryable": classification["retryable"],
        "side_effects": classification["side_effects"],
        "error_message": message,
    }
    return AgentToolOutcome(
        position=entry.position,
        tool_call_id=str(entry.tool_call.get("id") or ""),
        tool_name=entry.tool_name,
        content=_json.dumps(payload, ensure_ascii=False),
        meta=meta,
        sources=(),
        error=reason,
    )


def _timeout_content(timeout_seconds: float | None, tool_name: str) -> str:
    import json as _json

    return _json.dumps(
        {
            "error": "agent_tool_timeout",
            "tool": tool_name,
            "timeout_seconds": timeout_seconds,
        },
        ensure_ascii=False,
    )


@dataclass(frozen=True, slots=True)
class _BatchContext:
    """Reserved for a future resource-key scheduler stage (DAG + locks)."""

    resource_keys: tuple[str, ...] = field(default_factory=tuple)


def partition_parallel_tool_segments(
    tool_calls: Sequence[dict[str, Any]],
    *,
    allowlist: frozenset[str] = PARALLEL_SAFE_TOOL_NAMES,
) -> dict[int, list[int]]:
    """Split a tool_calls round into contiguous parallel-safe segments.

    Returns ``{start_index: [indices...]}`` for every contiguous run of >= 2
    calls whose tool names are all in ``allowlist``.  Non-allowlisted tools
    act as serial barriers so read-after-write ordering is preserved without
    forcing the whole round back to serial execution.
    """
    segments: dict[int, list[int]] = {}
    current: list[int] = []
    for index, tool_call in enumerate(tool_calls):
        function = tool_call.get("function") if isinstance(tool_call, dict) else None
        name = (
            function.get("name")
            if isinstance(function, dict) and isinstance(function.get("name"), str)
            else ""
        )
        if name in allowlist:
            current.append(index)
        else:
            if len(current) >= 2:
                segments[current[0]] = list(current)
            current.clear()
    if len(current) >= 2:
        segments[current[0]] = list(current)
    return segments


def resolve_rsi_parallel_workers(
    db: Any,
    *,
    workspace_id: str,
    user_id: str,
    context: dict[str, Any],
    default_workers: int = 4,
) -> int:
    """Tool Policy executor helper: tunes worker count strictly inside PARALLEL_SAFE_TOOL_NAMES."""
    try:
        from app.services.rsi_policy_resolver import resolve_tool_policy_preferences

        prefs = resolve_tool_policy_preferences(
            db,
            workspace_id=workspace_id,
            user_id=user_id,
            context=context,
            parallel_safe_whitelist=PARALLEL_SAFE_TOOL_NAMES,
        )
        if prefs.get("prefer_parallel_safe_tools"):
            return max(1, min(6, int(prefs.get("max_parallel_workers") or default_workers)))
    except Exception:
        pass
    return default_workers
