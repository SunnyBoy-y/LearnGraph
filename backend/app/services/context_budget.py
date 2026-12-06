"""Unified, provider-agnostic Context Budget Manager for LearnGraph Harness.

Computes exact pre-request token budgets across system prompts, tool
definitions, conversation history, task state, output reserve, reasoning
reserve, and safety margin. Enforces tiered actions (normal -> offload ->
compact -> checkpoint -> hard block) before any LLM provider request is sent
and dynamically clamps document tool read budgets to the remaining window.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Sequence

from app.core.errors import AppError
from app.providers.ports.model import ProviderChatMessage
from app.services.context_compaction import (
    estimate_provider_messages_tokens,
    estimate_tool_definitions_tokens,
)


@dataclass(frozen=True, slots=True)
class ContextBudgetPolicy:
    """Configurable occupancy thresholds and default caps."""

    offload_ratio: float = 0.60
    compact_ratio: float = 0.75
    checkpoint_ratio: float = 0.85
    hard_limit_ratio: float = 1.00
    safety_margin_ratio: float = 0.10
    min_safety_margin_tokens: int = 512
    default_output_reserve_tokens: int = 4_000
    default_single_read_cap_tokens: int = 8_000
    reduced_retrieval_factor: float = 0.50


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
    tier: str  # normal | offload | compact | checkpoint | exceeded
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
        window = max(2_048, int(context_window_tokens or 32_000))
        tool_tokens = estimate_tool_definitions_tokens(tool_definitions)

        system_messages = [m for m in messages if m.role == "system"]
        non_system_messages = [m for m in messages if m.role != "system"]
        system_tokens = estimate_provider_messages_tokens(system_messages)
        history_tokens = estimate_provider_messages_tokens(non_system_messages)
        system_and_tools = system_tokens + tool_tokens
        task_tokens = max(0, int(task_state_tokens or 0))

        # Cap reserves so small-window models still retain usable input room.
        default_output = min(self.policy.default_output_reserve_tokens, max(512, window // 4))
        output_reserve = (
            min(max(256, int(max_output_tokens)), window // 2)
            if max_output_tokens is not None and max_output_tokens > 0
            else default_output
        )
        reasoning_reserve = min(max(0, int(reasoning_budget_tokens or 0)), window // 3)
        safety_margin = max(
            self.policy.min_safety_margin_tokens,
            int(window * self.policy.safety_margin_ratio),
        )
        # Ensure max_input_tokens stays positive even on tiny test windows.
        total_reserves = output_reserve + reasoning_reserve + safety_margin
        if total_reserves >= int(window * 0.75):
            scale = (window * 0.60) / max(1, total_reserves)
            output_reserve = max(256, int(output_reserve * scale))
            reasoning_reserve = int(reasoning_reserve * scale)
            safety_margin = max(128, int(safety_margin * scale))
            total_reserves = output_reserve + reasoning_reserve + safety_margin

        max_input_tokens = max(512, window - total_reserves)
        current_input_tokens = system_and_tools + history_tokens + task_tokens
        occupancy_ratio = current_input_tokens / float(max_input_tokens)
        available_document_tokens = max(0, max_input_tokens - current_input_tokens)

        if occupancy_ratio > self.policy.hard_limit_ratio:
            tier = "exceeded"
        elif occupancy_ratio >= self.policy.checkpoint_ratio:
            tier = "checkpoint"
        elif occupancy_ratio >= self.policy.compact_ratio:
            tier = "compact"
        elif occupancy_ratio >= self.policy.offload_ratio:
            tier = "offload"
        else:
            tier = "normal"

        recommended = min(self.policy.default_single_read_cap_tokens, available_document_tokens)
        if tier in {"compact", "checkpoint"}:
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
            safety_margin_tokens=safety_margin,
            current_input_tokens=current_input_tokens,
            max_input_tokens=max_input_tokens,
            available_document_tokens=available_document_tokens,
            recommended_read_tokens=max(0, recommended),
            occupancy_ratio=occupancy_ratio,
            tier=tier,
            allow_send=(occupancy_ratio <= self.policy.hard_limit_ratio),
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
            return min_tokens
        dynamic_cap = snapshot.available_document_tokens
        if snapshot.tier in {"compact", "checkpoint"}:
            dynamic_cap = max(min_tokens, int(dynamic_cap * self.policy.reduced_retrieval_factor))
        return max(min_tokens, min(target, dynamic_cap))

    @staticmethod
    def enforce_before_send(snapshot: ContextBudgetSnapshot) -> None:
        """Hard-block any LLM request projected to exceed the model's context budget."""
        if not snapshot.allow_send:
            raise AppError(
                409,
                "context_budget_exceeded",
                "当前请求上下文预计超过模型安全预算上限，已在发送前拦截。请先压缩上下文或缩小单次文档读取范围。",
                snapshot.to_dict(),
            )
