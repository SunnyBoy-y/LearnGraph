from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.domain.models import utc_now
from app.domain.rsi_models import BehaviorPolicy
from app.domain.schemas.rsi import (
    BehaviorPolicyView,
    PolicyMatchItemView,
    PolicyResolvePreviewResponse,
)
from app.services.rsi_observer import classify_turn_context


ENFORCEMENT_WEIGHT = {
    "soft": 0.0,
    "preferred": 12.0,
    "strict": 25.0,
}

SCOPE_WEIGHT = {
    "global_preference": 0.0,
    "contextual_rule": 18.0,
    "exception_override": 34.0,
}


@dataclass
class PolicyResolutionResult:
    context: dict[str, Any]
    active_matches: list[tuple[BehaviorPolicy, float, str]] = field(default_factory=list)
    shadow_matches: list[tuple[BehaviorPolicy, float, str]] = field(default_factory=list)
    suppressed_conflicts: list[dict[str, Any]] = field(default_factory=list)


def serialize_policy(row: BehaviorPolicy) -> BehaviorPolicyView:
    return BehaviorPolicyView(
        id=row.id,
        policy_key=row.policy_key,
        title=row.title,
        summary=row.summary,
        executor_type=row.executor_type,  # type: ignore[arg-type]
        policy_scope=row.policy_scope,  # type: ignore[arg-type]
        enforcement=row.enforcement,  # type: ignore[arg-type]
        specificity=int(row.specificity or 0),
        condition=dict(row.condition_json or {}),
        exception=dict(row.exception_json or {}),
        action_spec=dict(row.action_spec_json or {}),
        instruction_md=row.instruction_md or "",
        lifecycle_status=row.lifecycle_status,  # type: ignore[arg-type]
        version=int(row.version or 1),
        confidence=float(row.confidence or 0.0),
        support_count=int(row.support_count or 0),
        counter_count=int(row.counter_count or 0),
        hypothesis=row.hypothesis or "",
        positive_signals=list(row.positive_signals_json or []),
        negative_signals=list(row.negative_signals_json or []),
        evidence_refs=list(row.evidence_refs_json or []),
        shadow_prediction_count=len(row.shadow_predictions_json or []),
        source=row.source or "rsi_dreaming",
        last_matched_at=row.last_matched_at,
        last_reviewed_at=row.last_reviewed_at,
        updated_at=row.updated_at,
    )


def _matches_clause(clause: dict[str, Any], ctx: dict[str, Any]) -> bool:
    if not clause:
        return True
    for key, expected in clause.items():
        if key == "hour_range" and isinstance(expected, (list, tuple)) and len(expected) == 2:
            hour = ctx.get("hour_of_day")
            if hour is None:
                return False
            start_h, end_h = int(expected[0]), int(expected[1])
            if start_h <= end_h:
                if not (start_h <= int(hour) <= end_h):
                    return False
            else:
                if not (int(hour) >= start_h or int(hour) <= end_h):
                    return False
            continue
        actual = ctx.get(key)
        if isinstance(expected, list):
            if actual not in expected:
                return False
        elif isinstance(expected, bool):
            if bool(actual) is not expected:
                return False
        else:
            if actual != expected:
                return False
    return True


def _compute_specificity(policy: BehaviorPolicy) -> int:
    base = int(policy.specificity or 0)
    cond_keys = len(policy.condition_json or {})
    return max(base, cond_keys * 10)


def _score_policy(policy: BehaviorPolicy, ctx: dict[str, Any]) -> tuple[float, str]:
    spec = _compute_specificity(policy)
    scope_bonus = SCOPE_WEIGHT.get(policy.policy_scope, 10.0)
    enforce_bonus = ENFORCEMENT_WEIGHT.get(policy.enforcement, 10.0)
    evidence_ratio = (
        (policy.support_count + 1.0) / (policy.support_count + policy.counter_count + 2.0)
    )
    score = (
        spec * 1.4
        + scope_bonus
        + enforce_bonus
        + float(policy.confidence or 0.5) * 20.0
        + evidence_ratio * 10.0
    )
    reasons = [
        f"scope={policy.policy_scope}",
        f"specificity={spec}",
        f"confidence={policy.confidence:.2f}",
    ]
    if ctx.get("explicit_detail_requested") and policy.action_spec_json.get("verbosity") == "concise":
        score -= 60.0
        reasons.append("yielded_to_explicit_detail_request")
    return round(score, 2), ", ".join(reasons)


def resolve_policies(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    context: dict[str, Any],
    executor_type: str | None = None,
    record_shadow_predictions: bool = True,
    now: datetime | None = None,
) -> PolicyResolutionResult:
    """Zero-LLM-latency policy matcher with specificity/override conflict resolution."""
    current = now or utc_now()
    stmt = select(BehaviorPolicy).where(
        BehaviorPolicy.workspace_id == workspace_id,
        BehaviorPolicy.user_id == user_id,
        BehaviorPolicy.lifecycle_status.in_(["active", "shadow"]),
    )
    if executor_type:
        stmt = stmt.where(BehaviorPolicy.executor_type == executor_type)
    rows = list(db.scalars(stmt).all())

    result = PolicyResolutionResult(context=dict(context))
    active_candidates: list[tuple[BehaviorPolicy, float, str]] = []

    for policy in rows:
        if not _matches_clause(dict(policy.condition_json or {}), context):
            continue
        exc = dict(policy.exception_json or {})
        if exc and _matches_clause(exc, context):
            result.suppressed_conflicts.append(
                {
                    "policy_key": policy.policy_key,
                    "title": policy.title,
                    "reason": "matched_exception_guard",
                }
            )
            continue

        score, reason = _score_policy(policy, context)
        if policy.lifecycle_status == "shadow":
            result.shadow_matches.append((policy, score, reason))
            if record_shadow_predictions:
                preds = list(policy.shadow_predictions_json or [])
                preds.append(
                    {
                        "at": current.isoformat(),
                        "task_type": context.get("task_type"),
                        "urgency": context.get("urgency"),
                        "channel": context.get("channel"),
                        "score": score,
                    }
                )
                policy.shadow_predictions_json = preds[-30:]
            continue

        active_candidates.append((policy, score, reason))

    # Resolve conflicts per conflict_group (higher specificity + override wins over broad global preference)
    active_candidates.sort(key=lambda item: item[1], reverse=True)
    winning_groups: dict[str, BehaviorPolicy] = {}
    for policy, score, reason in active_candidates:
        if score < 0:
            result.suppressed_conflicts.append(
                {
                    "policy_key": policy.policy_key,
                    "title": policy.title,
                    "reason": reason,
                }
            )
            continue
        group = str((policy.action_spec_json or {}).get("conflict_group") or "").strip()
        if group and group in winning_groups:
            winner = winning_groups[group]
            result.suppressed_conflicts.append(
                {
                    "policy_key": policy.policy_key,
                    "title": policy.title,
                    "reason": f"superseded_by:{winner.policy_key} (group={group})",
                }
            )
            continue
        if group:
            winning_groups[group] = policy
        policy.last_matched_at = current
        result.active_matches.append((policy, score, reason))

    if rows:
        db.flush()
    return result


def build_prompt_policy_block(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    user_message: str = "",
    channel: str = "chat",
    hour_of_day: int | None = None,
    agent_mode_enabled: bool = True,
) -> str:
    """Executor #1 (Prompt Policy): transient per-turn behavioral instructions."""
    ctx = classify_turn_context(
        user_message,
        channel=channel,
        hour_of_day=hour_of_day,
    )
    res = resolve_policies(
        db,
        workspace_id=workspace_id,
        user_id=user_id,
        context=ctx,
        executor_type="prompt",
    )
    if not res.active_matches:
        return ""

    lines = [
        "[Behavioral RSI · 本轮情境行为策略（仅本轮生效，优先级低于系统安全与用户本轮明确指令）]"
    ]
    for policy, _score, _reason in res.active_matches[:4]:
        body = (policy.instruction_md or policy.summary or "").strip()
        if not body:
            continue
        # Keep fast/non-agent turns free of tool-calling suggestions
        if not agent_mode_enabled and any(tok in body.lower() for tok in ("tool", "工具调用", "并行调用")):
            continue
        lines.append(f"- {policy.title}: {body}")
    if len(lines) == 1:
        return ""
    return "\n".join(lines)


def evaluate_action_policies(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    context: dict[str, Any],
) -> dict[str, Any]:
    """Executor #2 (Action Policy): can suppress/defer proactive outreach, never bypass hard gates."""
    res = resolve_policies(
        db,
        workspace_id=workspace_id,
        user_id=user_id,
        context=context,
        executor_type="action",
    )
    suppress_proactive = False
    suppress_reason = ""
    intention_boosts: dict[str, float] = {}
    matched_keys: list[str] = []
    for policy, _score, _reason in res.active_matches:
        matched_keys.append(policy.policy_key)
        spec = dict(policy.action_spec_json or {})
        if spec.get("suppress_proactive") is True:
            suppress_proactive = True
            suppress_reason = str(spec.get("suppress_reason") or policy.title)
        if isinstance(spec.get("kind_score_delta"), dict):
            for kind, delta in spec["kind_score_delta"].items():
                try:
                    intention_boosts[str(kind)] = intention_boosts.get(str(kind), 0.0) + max(
                        -0.25, min(0.25, float(delta))
                    )
                except (TypeError, ValueError):
                    continue
    return {
        "suppress_proactive": suppress_proactive,
        "suppress_reason": suppress_reason,
        "kind_score_delta": intention_boosts,
        "matched_policy_keys": matched_keys,
    }


def resolve_tool_policy_preferences(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    context: dict[str, Any],
    parallel_safe_whitelist: set[str] | frozenset[str],
) -> dict[str, Any]:
    """Executor #3 (Tool Policy): adjusts tool guidance & bounded parallelism inside safe whitelist only."""
    res = resolve_policies(
        db,
        workspace_id=workspace_id,
        user_id=user_id,
        context=context,
        executor_type="tool",
    )
    prefer_parallel = False
    max_workers = 4
    preferred_tools: list[str] = []
    matched_keys: list[str] = []
    for policy, _score, _reason in res.active_matches:
        matched_keys.append(policy.policy_key)
        spec = dict(policy.action_spec_json or {})
        if spec.get("prefer_parallel_safe_tools") is True:
            prefer_parallel = True
        if spec.get("max_parallel_workers") is not None:
            try:
                max_workers = max(1, min(6, int(spec["max_parallel_workers"])))
            except (TypeError, ValueError):
                pass
        for tool_name in spec.get("preferred_tools") or []:
            t = str(tool_name)
            if t in parallel_safe_whitelist and t not in preferred_tools:
                preferred_tools.append(t)
    return {
        "prefer_parallel_safe_tools": prefer_parallel,
        "max_parallel_workers": max_workers,
        "preferred_safe_tools": preferred_tools,
        "matched_policy_keys": matched_keys,
    }


def resolve_context_policy_directives(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    query: str,
) -> dict[str, Any]:
    """Executor #4 (Context Policy): adjusts strategy/context retrieval while keeping memory_usage gates."""
    ctx = classify_turn_context(query)
    res = resolve_policies(
        db,
        workspace_id=workspace_id,
        user_id=user_id,
        context=ctx,
        executor_type="context",
    )
    strategy_limit = 2
    boost_tags: list[str] = []
    matched_keys: list[str] = []
    for policy, _score, _reason in res.active_matches:
        matched_keys.append(policy.policy_key)
        spec = dict(policy.action_spec_json or {})
        if spec.get("strategy_limit") is not None:
            try:
                strategy_limit = max(1, min(5, int(spec["strategy_limit"])))
            except (TypeError, ValueError):
                pass
        for tag in spec.get("boost_tags") or []:
            s = str(tag).strip()
            if s and s not in boost_tags:
                boost_tags.append(s)
    return {
        "strategy_limit": strategy_limit,
        "boost_tags": boost_tags,
        "matched_policy_keys": matched_keys,
    }


def preview_policy_resolution(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    user_message: str = "",
    channel: str = "chat",
    task_type: str | None = None,
    urgency: str | None = None,
    is_studying: bool = False,
    explicit_detail_requested: bool = False,
    hour_of_day: int | None = None,
) -> PolicyResolvePreviewResponse:
    ctx = classify_turn_context(
        user_message,
        channel=channel,
        hour_of_day=hour_of_day,
        is_studying=is_studying,
    )
    if task_type:
        ctx["task_type"] = task_type
    if urgency:
        ctx["urgency"] = urgency
    if explicit_detail_requested:
        ctx["explicit_detail_requested"] = True

    res = resolve_policies(
        db,
        workspace_id=workspace_id,
        user_id=user_id,
        context=ctx,
        record_shadow_predictions=False,
    )

    def _to_item(pair: tuple[BehaviorPolicy, float, str]) -> PolicyMatchItemView:
        p, sc, rsn = pair
        return PolicyMatchItemView(
            policy_id=p.id,
            policy_key=p.policy_key,
            title=p.title,
            executor_type=p.executor_type,  # type: ignore[arg-type]
            lifecycle_status=p.lifecycle_status,  # type: ignore[arg-type]
            score=sc,
            specificity=_compute_specificity(p),
            enforcement=p.enforcement,  # type: ignore[arg-type]
            reason=rsn,
            action_spec=dict(p.action_spec_json or {}),
            instruction_md=p.instruction_md or "",
        )

    prompt_lines = [
        f"- {p.title}: {(p.instruction_md or p.summary).strip()}"
        for p, _, _ in res.active_matches
        if p.executor_type == "prompt" and (p.instruction_md or p.summary).strip()
    ]
    return PolicyResolvePreviewResponse(
        detected_context=ctx,
        active_matches=[_to_item(x) for x in res.active_matches],
        shadow_matches=[_to_item(x) for x in res.shadow_matches],
        suppressed_conflicts=res.suppressed_conflicts,
        prompt_block="\n".join(prompt_lines),
    )
