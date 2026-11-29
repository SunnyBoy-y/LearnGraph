from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

ExecutionOrigin = Literal["app", "wechat", "feishu", "scheduler", "voice"]
ExecutionMode = Literal["assistant", "companion", "worker", "autonomous"]

COMPANION_CAPABLE_ORIGINS = frozenset({"wechat", "feishu", "scheduler"})
COMPANION_EXECUTION_MODES = frozenset({"companion", "autonomous"})


@dataclass(frozen=True)
class AgentExecutionContext:
    """Explicit runtime identity and execution context for dynamic prompt assembly.

    Platform normal chat defaults to ``origin="app", execution_mode="assistant",
    agent_identity_id=None`` so companion persona never leaks globally.
    Sub-agents default to ``execution_mode="worker", agent_identity_id=None``.
    """

    user_id: str
    workspace_id: str
    session_id: str | None = None
    agent_identity_id: str | None = None
    origin: ExecutionOrigin = "app"
    execution_mode: ExecutionMode = "assistant"
    channel_binding_id: str | None = None
    parent_run_id: str | None = None
    delegation_depth: int = 0


def should_load_companion_persona(ctx: AgentExecutionContext) -> bool:
    """Return True only when this execution should load a specific companion identity."""
    if ctx.execution_mode not in COMPANION_EXECUTION_MODES:
        return False
    if not (ctx.agent_identity_id or "").strip():
        return False
    if ctx.execution_mode == "autonomous":
        return True
    return ctx.origin in COMPANION_CAPABLE_ORIGINS


def build_worker_context(parent: AgentExecutionContext, *, parent_run_id: str | None = None) -> AgentExecutionContext:
    """Create a professional worker execution context for sub-agents (never inherits companion persona)."""
    return AgentExecutionContext(
        user_id=parent.user_id,
        workspace_id=parent.workspace_id,
        session_id=parent.session_id,
        agent_identity_id=None,
        origin="app",
        execution_mode="worker",
        channel_binding_id=None,
        parent_run_id=parent_run_id or parent.parent_run_id,
        delegation_depth=parent.delegation_depth,
    )
