"""Estimate input first, then fit a single generation into the remaining window."""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass, replace
from typing import Any, Sequence

from app.core.errors import AppError
from app.providers.model_options import ModelCallOptions
from app.providers.ports.model import ProviderChatMessage
from app.services.context_compaction import (
    estimate_provider_messages_tokens,
    estimate_tool_definitions_tokens,
)


def chat_output_limit(provider) -> int:
    capabilities = getattr(provider, "capabilities", None)
    declared = capabilities.get("chat_max_output_tokens") if isinstance(capabilities, dict) else None
    limit = int(declared or getattr(provider, "max_output_tokens", None) or 4_000)
    options = getattr(provider, "call_options", None)
    if isinstance(options, ModelCallOptions):
        for name in ("max_tokens", "max_completion_tokens", "max_output_tokens"):
            value = options.provider_options.get(name)
            if isinstance(value, int) and value > 0:
                limit = min(limit, value)
    return max(1, limit)


@contextmanager
def request_output_limit(provider, limit: int):
    """Scope the wire cap to one invocation of the turn-local adapter, including lazy streams."""
    previous = getattr(provider, "max_output_tokens", None)
    options = getattr(provider, "call_options", None)
    if isinstance(options, ModelCallOptions):
        overrides = dict(options.provider_options)
        for key in ("max_tokens", "max_completion_tokens", "max_output_tokens"):
            if key in overrides:
                overrides[key] = limit
        if overrides != options.provider_options:
            provider.call_options = replace(options, provider_options=overrides)
    provider.max_output_tokens = limit
    try:
        yield
    finally:
        if previous is None:
            del provider.max_output_tokens
        else:
            provider.max_output_tokens = previous
        if isinstance(options, ModelCallOptions):
            provider.call_options = options


@dataclass(frozen=True, slots=True)
class ContextBudgetPolicy:
    """Configurable occupancy thresholds and default caps."""

    compact_ratio: float = 0.90
    default_output_reserve_tokens: int = 4_000
    default_single_read_cap_tokens: int = 8_000
    reduced_retrieval_factor: float = 0.50

    def threshold(self, window: int) -> int:
        return max(1, int(round(window * self.compact_ratio, 8)))


@dataclass(frozen=True, slots=True)
class ContextBudgetSnapshot:
    """Point-in-time token accounting for a single model invocation."""

    context_window_tokens: int
    system_and_tools_tokens: int
    system_message_tokens: int
    tool_definition_tokens: int
    history_tokens: int
    task_state_tokens: int
    output_reserve_tokens: int
    reasoning_reserve_tokens: int
    safety_margin_tokens: int
    current_input_tokens: int
    max_input_tokens: int
    available_document_tokens: int
    recommended_read_tokens: int
    occupancy_ratio: float
    tier: str  # normal | compact | exceeded
    allow_send: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "context_window_tokens": self.context_window_tokens,
            "system_and_tools_tokens": self.system_and_tools_tokens,
            "system_message_tokens": self.system_message_tokens,
            "tool_definition_tokens": self.tool_definition_tokens,
            "history_tokens": self.history_tokens,
            "task_state_tokens": self.task_state_tokens,
            "output_reserve_tokens": self.output_reserve_tokens,
            "max_output_tokens": self.output_reserve_tokens,
            "reasoning_reserve_tokens": self.reasoning_reserve_tokens,
            "safety_margin_tokens": self.safety_margin_tokens,
            "current_input_tokens": self.current_input_tokens,
            "max_input_tokens": self.max_input_tokens,
            "available_document_tokens": self.available_document_tokens,
            "recommended_read_tokens": self.recommended_read_tokens,
            "occupancy_ratio": round(self.occupancy_ratio, 4),
            "tier": self.tier,
            "allow_send": self.allow_send,
        }


class ContextBudgetManager:
    """Provider-agnostic token budget evaluator and pre-send gate."""

    def __init__(self, policy: ContextBudgetPolicy | None = None) -> None:
        self.policy = policy or ContextBudgetPolicy()

    def evaluate(
        self,
        messages: Sequence[ProviderChatMessage],
        *,
        context_window_tokens: int,
        tool_definitions: Sequence[dict[str, Any]] | None = None,
        max_output_tokens: int | None = None,
        reasoning_budget_tokens: int = 0,
        task_state_tokens: int = 0,
    ) -> ContextBudgetSnapshot:
        window = max(1, int(context_window_tokens or 32_000))
        tool_tokens = estimate_tool_definitions_tokens(tool_definitions)

        system_messages = [m for m in messages if m.role == "system"]
        non_system_messages = [m for m in messages if m.role != "system"]
        system_tokens = estimate_provider_messages_tokens(system_messages) if system_messages else 0
        history_tokens = estimate_provider_messages_tokens(non_system_messages) if non_system_messages else 0
        system_and_tools = system_tokens + tool_tokens
        task_tokens = max(0, int(task_state_tokens or 0))

        # The configured output ceiling is not a reservation. Recompute this
        # allowance after each tool result and each successful compaction.
        reasoning_reserve = max(0, int(reasoning_budget_tokens or 0))
        max_input_tokens = max(0, window - reasoning_reserve)
        current_input_tokens = system_and_tools + history_tokens + task_tokens
        occupancy_ratio = current_input_tokens / float(max(1, max_input_tokens))
        room = max(0, max_input_tokens - current_input_tokens)
        output_reserve = min(room, int(max_output_tokens or self.policy.default_output_reserve_tokens))
        available_document_tokens = max(0, room - 1)

        if output_reserve <= 0:
            tier = "exceeded"
        elif current_input_tokens >= self.policy.threshold(max_input_tokens):
            tier = "compact"
        else:
            tier = "normal"

        recommended = min(self.policy.default_single_read_cap_tokens, available_document_tokens)
        if tier == "compact":
            recommended = int(recommended * self.policy.reduced_retrieval_factor)
        if tier == "exceeded":
            recommended = 0

        return ContextBudgetSnapshot(
            context_window_tokens=window,
            system_and_tools_tokens=system_and_tools,
            system_message_tokens=system_tokens,
            tool_definition_tokens=tool_tokens,
            history_tokens=history_tokens,
            task_state_tokens=task_tokens,
            output_reserve_tokens=output_reserve,
            reasoning_reserve_tokens=reasoning_reserve,
            safety_margin_tokens=0,
            current_input_tokens=current_input_tokens,
            max_input_tokens=max_input_tokens,
            available_document_tokens=available_document_tokens,
            recommended_read_tokens=max(0, recommended),
            occupancy_ratio=occupancy_ratio,
            tier=tier,
            allow_send=output_reserve > 0,
        )

    def clamp_tool_budget(
        self,
        requested_tokens: int | None,
        *,
        default_cap: int,
        snapshot: ContextBudgetSnapshot | None = None,
        min_tokens: int = 200,
    ) -> int:
        """Bound a document tool's max_tokens by both its cap and live remaining budget."""
        target = default_cap if requested_tokens is None else max(min_tokens, min(int(requested_tokens), default_cap * 2))
        if snapshot is None:
            return target
        if snapshot.available_document_tokens <= 0:
            return 0
        dynamic_cap = snapshot.available_document_tokens
        if snapshot.tier == "compact":
            dynamic_cap = max(1, int(dynamic_cap * self.policy.reduced_retrieval_factor))
        return min(target, dynamic_cap)

    @staticmethod
    def enforce_before_send(snapshot: ContextBudgetSnapshot) -> None:
        """Hard-block any LLM request projected to exceed the model's context budget."""
        if not snapshot.allow_send:
            raise AppError(
                409,
                "context_budget_exceeded",
                f"预计输入 {snapshot.current_input_tokens:,} tokens，窗口 {snapshot.context_window_tokens:,}，"
                f"其中工具定义占 {snapshot.tool_definition_tokens:,}。已无回答空间，请缩短输入或切换更大窗口。",
                snapshot.to_dict(),
            )
