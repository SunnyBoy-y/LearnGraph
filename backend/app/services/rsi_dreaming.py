from __future__ import annotations

from collections import Counter
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.domain.living_agent_models import AgentSelfState
from app.services.experimental_features import living_agent_enabled
from app.domain.models import utc_now
from app.domain.rsi_models import BehavioralSignal, BehaviorPolicy, EvolutionChangeSet
from app.domain.schemas.rsi import DreamingRunResponse
from app.services.rsi_evolution import (
    apply_change_set,
    consolidate_policies,
    propose_change_set,
    serialize_changeset,
)
from app.services.rsi_observer import list_behavioral_signals


RSI_DREAMING_TOOL_REGISTRY: tuple[dict[str, str], ...] = (
    {"name": "observe_events", "scope": "read_only", "purpose": "Query recent BehavioralSignal observations"},
    {"name": "inspect_asset", "scope": "read_only", "purpose": "Inspect current BehaviorPolicy / Schedule / Skill state"},
    {"name": "search_assets", "scope": "read_only", "purpose": "Search overlapping or conflicting active policies"},
    {"name": "propose_changeset", "scope": "proposal", "purpose": "Propose a coordinated multi-asset EvolutionChangeSet"},
    {"name": "validate_changeset", "scope": "validation", "purpose": "Run safety, version, and cap checks"},
    {"name": "apply_changeset", "scope": "controlled_write", "purpose": "Activate validated low-risk ChangeSet"},
    {"name": "rollback_changeset", "scope": "controlled_write", "purpose": "Revert an applied ChangeSet"},
    {"name": "consolidate_assets", "scope": "controlled_write", "purpose": "Promote shadow policies and flag stale ones"},
)


def _existing_policy(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    policy_key: str,
) -> BehaviorPolicy | None:
    return db.scalar(
        select(BehaviorPolicy).where(
            BehaviorPolicy.workspace_id == workspace_id,
            BehaviorPolicy.user_id == user_id,
            BehaviorPolicy.policy_key == policy_key,
        )
    )


def run_dreaming_cycle(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    window_days: int = 14,
    auto_apply_low_risk: bool = True,
    force: bool = False,
) -> DreamingRunResponse:
    """Background Dreaming evolution cycle over real BehavioralSignal evidence.

    Respects AgentSelfState daily token budget and never modifies kernel safety/auth rules.
    """
    if not living_agent_enabled(db, workspace_id):
        return DreamingRunResponse(ran=False, reason="experiment_disabled")
    state = db.scalar(
        select(AgentSelfState).where(
            AgentSelfState.workspace_id == workspace_id,
            AgentSelfState.user_id == user_id,
        )
    )
    if state is not None and not force:
        if state.tokens_used_today >= state.daily_token_budget:
            return DreamingRunResponse(
                ran=False,
                reason="daily_token_budget_exhausted",
            )

    signals = list_behavioral_signals(
        db,
        workspace_id=workspace_id,
        user_id=user_id,
        window_days=window_days,
        limit=300,
    )
    consolidated = consolidate_policies(db, workspace_id=workspace_id, user_id=user_id)
    if not signals:
        return DreamingRunResponse(
            ran=True,
            reason="no_new_signals_observed",
            signals_analyzed=0,
            policies_consolidated=consolidated,
        )

    by_type: dict[str, list[BehavioralSignal]] = {}
    evening_study_signals: list[BehavioralSignal] = []
    for sig in signals:
        by_type.setdefault(sig.event_type, []).append(sig)
        ctx = dict(sig.context_json or {})
        hour = ctx.get("hour_of_day")
        if sig.event_type == "study_activity_observed" or (
            isinstance(hour, int) and 19 <= hour <= 23
        ):
            evening_study_signals.append(sig)

    created_sets: list[EvolutionChangeSet] = []
    applied_count = 0

    # Pattern 1: Urgent requests -> concise direct delivery (Prompt + Tool parallel-safe policy)
    urgent_sigs = by_type.get("turn_urgent_request", [])
    if len(urgent_sigs) >= 2:
        existing = _existing_policy(
            db, workspace_id=workspace_id, user_id=user_id, policy_key="prompt.urgent_delivery"
        )
        if existing is None or existing.support_count < len(urgent_sigs):
            refs = [s.id for s in urgent_sigs[:10]]
            patches: list[dict[str, Any]] = [
                {
                    "target_type": "behavior_policy",
                    "target_id": "prompt.urgent_delivery",
                    "base_version": existing.version if existing else 0,
                    "operation": "refine" if existing else "create",
                    "changes": {
                        "title": "紧急任务精简直达交付",
                        "summary": "当用户表达紧迫性时优先给出可直接使用的结论，减少铺垫与非必要图表。",
                        "executor_type": "prompt",
                        "policy_scope": "exception_override",
                        "enforcement": "preferred",
                        "specificity": 40,
                        "condition": {"urgency": "urgent"},
                        "exception": {"explicit_detail_requested": True},
                        "action_spec": {
                            "conflict_group": "response_verbosity",
                            "verbosity": "concise",
                            "answer_first": True,
                            "visualization": "when_necessary",
                        },
                        "instruction_md": "用户当前表达紧迫性：优先直接交付可用结果，减少背景铺垫和非必要图表；不得省略关键准确性验证。",
                        "lifecycle_status": "active",
                        "confidence": min(0.95, 0.72 + len(urgent_sigs) * 0.05),
                        "support_count": len(urgent_sigs),
                        "hypothesis": "在紧急情境下直接交付结果比长篇图文更符合用户期待。",
                        "positive_signals": ["turn_completed_without_retry", "user_saved_output"],
                        "negative_signals": ["user_requested_more_detail", "message_regenerated"],
                    },
                    "evidence_refs": refs,
                    "reason": f"观察到 {len(urgent_sigs)} 次紧迫表达情境，建立情境化精简例外策略。",
                    "confidence": 0.86,
                },
                {
                    "target_type": "behavior_policy",
                    "target_id": "tool.urgent_parallel_safe",
                    "base_version": 0,
                    "operation": "create",
                    "changes": {
                        "title": "紧急任务优先并行安全工具",
                        "summary": "在安全白名单内优先并行执行无数据依赖的只读工具以降低响应耗时。",
                        "executor_type": "tool",
                        "policy_scope": "contextual_rule",
                        "enforcement": "preferred",
                        "specificity": 35,
                        "condition": {"urgency": "urgent"},
                        "action_spec": {
                            "prefer_parallel_safe_tools": True,
                            "max_parallel_workers": 4,
                        },
                        "instruction_md": "紧急任务时优先在安全白名单内并行调用无依赖只读工具。",
                        "lifecycle_status": "active",
                        "confidence": 0.82,
                        "support_count": len(urgent_sigs),
                    },
                    "evidence_refs": refs,
                    "reason": "配合紧急交付策略缩短工具链路耗时。",
                    "confidence": 0.82,
                },
            ]
            cs = propose_change_set(
                db,
                workspace_id=workspace_id,
                user_id=user_id,
                title="学会在紧急情境下精简直达并加速交付",
                summary="归纳紧迫表达例外规则，并同步优化工具并行偏好。",
                rationale=f"基于最近 {window_days} 天内 {len(urgent_sigs)} 条紧急请求信号。",
                patches=patches,
                evidence_refs=refs,
                tokens_used=600,
            )
            if auto_apply_low_risk:
                apply_change_set(db, cs)
                if cs.status == "applied":
                    applied_count += 1
            created_sets.append(cs)

    # Pattern 2: Paper research -> visual depth + contextual memory boost + evolved research skill
    paper_sigs = by_type.get("turn_paper_visual_request", [])
    if len(paper_sigs) >= 2:
        existing = _existing_policy(
            db, workspace_id=workspace_id, user_id=user_id, policy_key="prompt.paper_visual_depth"
        )
        if existing is None:
            refs = [s.id for s in paper_sigs[:10]]
            patches = [
                {
                    "target_type": "behavior_policy",
                    "target_id": "prompt.paper_visual_depth",
                    "base_version": 0,
                    "operation": "create",
                    "changes": {
                        "title": "论文研读图文并茂深度分析",
                        "summary": "论文研读情境下主动结合原理图/架构图、实验证据与工程借鉴。",
                        "executor_type": "prompt",
                        "policy_scope": "contextual_rule",
                        "enforcement": "preferred",
                        "specificity": 30,
                        "condition": {"task_type": "paper_research"},
                        "exception": {"urgency": "urgent", "explicit_detail_requested": False},
                        "action_spec": {
                            "conflict_group": "response_verbosity",
                            "verbosity": "detailed",
                            "visualization": "preferred",
                        },
                        "instruction_md": "当前为论文研读场景：优先结合结构化原理拆解、架构图/对比表与实验证据，并说明可借鉴的工程思路。",
                        "lifecycle_status": "active",
                        "confidence": 0.85,
                        "support_count": len(paper_sigs),
                        "hypothesis": "论文研读场景中图文并茂和证据链显著提升理解效率。",
                    },
                    "evidence_refs": refs,
                    "reason": f"观察到 {len(paper_sigs)} 次论文深度研读请求。",
                    "confidence": 0.85,
                },
                {
                    "target_type": "behavior_policy",
                    "target_id": "context.paper_research_recall",
                    "base_version": 0,
                    "operation": "create",
                    "changes": {
                        "title": "论文场景扩展策略记忆检索",
                        "summary": "在论文研读时适度提高相关研究策略与经历的上下文召回上限。",
                        "executor_type": "context",
                        "policy_scope": "contextual_rule",
                        "enforcement": "soft",
                        "specificity": 25,
                        "condition": {"task_type": "paper_research"},
                        "action_spec": {
                            "strategy_limit": 4,
                            "boost_tags": ["paper", "research", "architecture"],
                        },
                        "lifecycle_status": "active",
                        "confidence": 0.8,
                        "support_count": len(paper_sigs),
                    },
                    "evidence_refs": refs,
                    "reason": "让论文研读自动关联近期研究脉络。",
                    "confidence": 0.8,
                },
            ]
            if len(paper_sigs) >= 3:
                patches.append(
                    {
                        "target_type": "skill",
                        "target_id": "evolved_paper_research_analyst",
                        "base_version": 0,
                        "operation": "create",
                        "changes": {
                            "title": "论文研读与工程借鉴 Skill",
                            "summary": "自主归纳的论文分析流程：核心动机 -> 机制拆解 -> 实验证据 -> 工程映射。",
                            "steps": [
                                "定位论文核心问题与基线局限",
                                "拆解架构与关键机制并生成结构图示",
                                "核对关键实验指标与消融结论",
                                "映射到本地项目的可复用改造点",
                            ],
                            "skill_md": "# Evolved Paper Research Analyst\n\n1. 核心动机\n2. 机制与架构图\n3. 证据与消融\n4. 工程借鉴\n",
                            "version": 1,
                        },
                        "evidence_refs": refs,
                        "reason": "多次重复论文研读模式，自动沉淀为可复用 Skill。",
                        "confidence": 0.82,
                    }
                )
            cs = propose_change_set(
                db,
                workspace_id=workspace_id,
                user_id=user_id,
                title="沉淀论文研读情境策略与研究流",
                summary="为论文研读场景配置图文深度策略与上下文召回增强。",
                rationale=f"基于 {len(paper_sigs)} 条论文研读相关信号。",
                patches=patches,
                evidence_refs=refs,
                tokens_used=750,
            )
            if auto_apply_low_risk:
                apply_change_set(db, cs)
                if cs.status == "applied":
                    applied_count += 1
            created_sets.append(cs)

    # Pattern 3: Evening study window -> Action policy (don't nag while studying) + Schedule policy (prep at 18:45)
    if len(evening_study_signals) >= 3:
        existing = _existing_policy(
            db, workspace_id=workspace_id, user_id=user_id, policy_key="action.evening_study_quiet"
        )
        if existing is None:
            refs = [s.id for s in evening_study_signals[:12]]
            patches = [
                {
                    "target_type": "behavior_policy",
                    "target_id": "action.evening_study_quiet",
                    "base_version": 0,
                    "operation": "create",
                    "changes": {
                        "title": "晚间深度学习时段减少无关打扰",
                        "summary": "发现用户常在 19:00-23:00 专注学习；学习中抑制无关主动消息，转为静默准备资料。",
                        "executor_type": "action",
                        "policy_scope": "contextual_rule",
                        "enforcement": "preferred",
                        "specificity": 35,
                        "condition": {"hour_range": [19, 23], "is_studying": True},
                        "action_spec": {
                            "suppress_proactive": True,
                            "suppress_reason": "evening_study_focus_protection",
                            "kind_score_delta": {"explore": -0.1, "reflect": 0.08},
                        },
                        "instruction_md": "晚间专注学习时段不发送无关提醒。",
                        "lifecycle_status": "shadow" if len(evening_study_signals) < 5 else "active",
                        "confidence": min(0.9, 0.68 + len(evening_study_signals) * 0.04),
                        "support_count": len(evening_study_signals),
                        "min_observations": 4,
                        "hypothesis": "晚间学习中保持安静并提前准备资料，比重复催促更有帮助。",
                        "positive_signals": ["user_used_prepared_materials"],
                        "negative_signals": ["reminder_postponed", "notification_muted"],
                    },
                    "evidence_refs": refs,
                    "reason": f"观察到 {len(evening_study_signals)} 次晚间学习活动，建立专注保护策略。",
                    "confidence": 0.8,
                },
                {
                    "target_type": "schedule",
                    "target_id": "rsi_evening_study_prep",
                    "base_version": 0,
                    "operation": "create",
                    "changes": {
                        "dedupe_key": "rsi_evening_study_prep",
                        "description": "18:45 静默整理晚间待学习资料，不主动打扰用户",
                        "trigger_type": "time",
                        "schedule_mode": "cron",
                        "cron_expression": "45 18 * * *",
                        "enabled": True,
                        "prompt": "静默整理用户近期关注的学习主题和未完成任务，准备晚间学习清单。",
                    },
                    "evidence_refs": refs,
                    "reason": "在晚间高频学习窗口前 15 分钟提前整理资料。",
                    "confidence": 0.78,
                },
                {
                    "target_type": "memory",
                    "target_id": "evening_study_rhythm",
                    "base_version": 0,
                    "operation": "create",
                    "changes": {
                        "title": "归纳出用户的晚间学习节律",
                        "content": f"近期有 {len(evening_study_signals)} 次活跃学习记录集中在 19:00-23:00，已调整为 18:45 静默准备资料并在学习期间减少无关打扰。",
                        "salience": 0.82,
                    },
                    "evidence_refs": refs,
                    "reason": "将发现的作息节律同步写入成长记忆。",
                    "confidence": 0.8,
                },
            ]
            cs = propose_change_set(
                db,
                workspace_id=workspace_id,
                user_id=user_id,
                title="优化晚间学习辅助与静默资料准备",
                summary="发现晚间专注学习规律，联动新增专注保护策略、18:45 静默准备日程与成长记录。",
                rationale=f"基于 {len(evening_study_signals)} 条晚间活动观测信号。",
                patches=patches,
                evidence_refs=refs,
                tokens_used=900,
            )
            if auto_apply_low_risk:
                apply_change_set(db, cs)
                if cs.status == "applied":
                    applied_count += 1
            created_sets.append(cs)

    # Account dreaming token usage into LivingAgent daily budget
    if state is not None and created_sets:
        spent = sum(int(cs.tokens_used or 0) for cs in created_sets)
        state.tokens_used_today = int(state.tokens_used_today or 0) + spent
        state.last_reflection_at = utc_now()
        db.flush()

    return DreamingRunResponse(
        ran=True,
        reason="dreaming_completed" if created_sets or consolidated else "no_actionable_pattern_yet",
        signals_analyzed=len(signals),
        changesets_created=len(created_sets),
        changesets_applied=applied_count,
        policies_consolidated=consolidated,
        changesets=[serialize_changeset(db, cs) for cs in created_sets],
    )
