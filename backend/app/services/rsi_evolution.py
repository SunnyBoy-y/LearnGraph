from __future__ import annotations

from datetime import timedelta
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.domain.extension_models import ScheduledExtensionTask as ScheduledTask
from app.domain.living_agent_models import AgentAutobiographicalMemory, AgentSelfState
from app.domain.models import utc_now
from app.domain.rsi_models import BehaviorPolicy, EvolutionChangeSet, EvolutionPatch
from app.domain.schemas.rsi import (
    BehaviorPolicyView,
    EvolutionChangeSetView,
    EvolutionPatchView,
)
from app.services.rsi_policy_resolver import serialize_policy


MAX_RSI_AUTONOMOUS_SCHEDULES = 6
FORBIDDEN_PATCH_KEYS = frozenset(
    {
        "bypass_auth",
        "bypass_safety",
        "disable_quiet_hours",
        "disable_budget",
        "allow_unsafe_parallel",
    }
)


def _policy_snapshot(policy: BehaviorPolicy) -> dict[str, Any]:
    return {
        "id": policy.id,
        "policy_key": policy.policy_key,
        "title": policy.title,
        "summary": policy.summary,
        "executor_type": policy.executor_type,
        "policy_scope": policy.policy_scope,
        "enforcement": policy.enforcement,
        "specificity": policy.specificity,
        "condition_json": dict(policy.condition_json or {}),
        "exception_json": dict(policy.exception_json or {}),
        "action_spec_json": dict(policy.action_spec_json or {}),
        "instruction_md": policy.instruction_md,
        "lifecycle_status": policy.lifecycle_status,
        "version": policy.version,
        "confidence": policy.confidence,
        "support_count": policy.support_count,
        "counter_count": policy.counter_count,
        "hypothesis": policy.hypothesis,
        "positive_signals_json": list(policy.positive_signals_json or []),
        "negative_signals_json": list(policy.negative_signals_json or []),
        "evidence_refs_json": list(policy.evidence_refs_json or []),
    }


def _restore_policy_from_snapshot(policy: BehaviorPolicy, snap: dict[str, Any]) -> None:
    for field in (
        "title",
        "summary",
        "executor_type",
        "policy_scope",
        "enforcement",
        "specificity",
        "condition_json",
        "exception_json",
        "action_spec_json",
        "instruction_md",
        "lifecycle_status",
        "confidence",
        "support_count",
        "counter_count",
        "hypothesis",
        "positive_signals_json",
        "negative_signals_json",
        "evidence_refs_json",
    ):
        if field in snap:
            setattr(policy, field, snap[field])
    policy.version = int(policy.version or 1) + 1


def serialize_patch(patch: EvolutionPatch) -> EvolutionPatchView:
    return EvolutionPatchView(
        id=patch.id,
        change_set_id=patch.change_set_id,
        order_index=int(patch.order_index or 0),
        target_type=patch.target_type,  # type: ignore[arg-type]
        target_id=patch.target_id,
        base_version=int(patch.base_version or 0),
        operation=patch.operation,  # type: ignore[arg-type]
        changes=dict(patch.changes_json or {}),
        reason=patch.reason or "",
        confidence=float(patch.confidence or 0.0),
        status=patch.status,
        error_message=patch.error_message,
        created_at=patch.created_at,
    )


def serialize_changeset(db: Session, cs: EvolutionChangeSet) -> EvolutionChangeSetView:
    patches = list(
        db.scalars(
            select(EvolutionPatch)
            .where(EvolutionPatch.change_set_id == cs.id)
            .order_by(EvolutionPatch.order_index.asc())
        ).all()
    )
    return EvolutionChangeSetView(
        id=cs.id,
        title=cs.title,
        summary=cs.summary,
        rationale=cs.rationale,
        status=cs.status,
        source=cs.source,
        evidence_refs=list(cs.evidence_refs_json or []),
        validation_report=dict(cs.validation_report_json or {}),
        tokens_used=int(cs.tokens_used or 0),
        applied_at=cs.applied_at,
        rolled_back_at=cs.rolled_back_at,
        created_at=cs.created_at,
        patches=[serialize_patch(p) for p in patches],
    )


def propose_change_set(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    title: str,
    summary: str,
    rationale: str,
    patches: list[dict[str, Any]],
    evidence_refs: list[str] | None = None,
    source: str = "dreaming_agent",
    tokens_used: int = 0,
) -> EvolutionChangeSet:
    cs = EvolutionChangeSet(
        workspace_id=workspace_id,
        user_id=user_id,
        title=title[:240],
        summary=summary,
        rationale=rationale,
        status="proposed",
        source=source,
        evidence_refs_json=[str(x) for x in (evidence_refs or [])[:50]],
        tokens_used=max(0, int(tokens_used)),
    )
    db.add(cs)
    db.flush()

    for idx, item in enumerate(patches):
        patch = EvolutionPatch(
            workspace_id=workspace_id,
            user_id=user_id,
            change_set_id=cs.id,
            order_index=idx,
            target_type=str(item.get("target_type") or "behavior_policy"),
            target_id=str(item.get("target_id") or ""),
            base_version=int(item.get("base_version") or 0),
            operation=str(item.get("operation") or "create"),
            scope=str(item.get("scope") or "user"),
            changes_json=dict(item.get("changes") or {}),
            evidence_refs_json=[str(x) for x in (item.get("evidence_refs") or evidence_refs or [])[:30]],
            reason=str(item.get("reason") or rationale),
            confidence=float(item.get("confidence") or 0.72),
            status="proposed",
        )
        db.add(patch)
    db.flush()
    return cs


def validate_change_set(
    db: Session,
    cs: EvolutionChangeSet,
) -> dict[str, Any]:
    """Phase 1 of two-phase activation: verify safety invariants, optimistic versions, and caps."""
    patches = list(
        db.scalars(
            select(EvolutionPatch)
            .where(EvolutionPatch.change_set_id == cs.id)
            .order_by(EvolutionPatch.order_index.asc())
        ).all()
    )
    errors: list[str] = []
    warnings: list[str] = []

    if not patches:
        errors.append("change_set_has_no_patches")

    rsi_schedule_count = int(
        db.scalar(
            select(func.count(ScheduledTask.id)).where(
                ScheduledTask.workspace_id == cs.workspace_id,
                ScheduledTask.created_by == cs.user_id,
                ScheduledTask.created_via == "rsi",
                ScheduledTask.enabled.is_(True),
            )
        )
        or 0
    )
    pending_new_schedules = 0

    for patch in patches:
        changes = dict(patch.changes_json or {})
        action_spec = dict(changes.get("action_spec") or {})
        all_keys = set(changes.keys()) | set(action_spec.keys())
        forbidden = all_keys & FORBIDDEN_PATCH_KEYS
        if forbidden:
            errors.append(f"patch:{patch.id}:forbidden_kernel_override:{sorted(forbidden)}")
            continue

        if patch.target_type == "behavior_policy":
            existing = db.scalar(
                select(BehaviorPolicy).where(
                    BehaviorPolicy.workspace_id == cs.workspace_id,
                    BehaviorPolicy.user_id == cs.user_id,
                    BehaviorPolicy.policy_key == patch.target_id,
                )
            )
            if patch.operation in {"update", "refine", "merge", "deprecate", "delete"}:
                if existing is None:
                    errors.append(f"patch:{patch.id}:policy_not_found:{patch.target_id}")
                elif patch.base_version > 0 and existing.version != patch.base_version:
                    errors.append(
                        f"patch:{patch.id}:version_conflict:expected={patch.base_version}:actual={existing.version}"
                    )
        elif patch.target_type == "schedule":
            if patch.operation == "create":
                pending_new_schedules += 1
                if rsi_schedule_count + pending_new_schedules > MAX_RSI_AUTONOMOUS_SCHEDULES:
                    errors.append(
                        f"patch:{patch.id}:rsi_schedule_cap_exceeded:max={MAX_RSI_AUTONOMOUS_SCHEDULES}"
                    )
        elif patch.target_type == "skill":
            skill_md = str(changes.get("skill_md") or "")
            if patch.operation == "create" and not skill_md.strip():
                errors.append(f"patch:{patch.id}:skill_md_required")
            if any(bad in skill_md.lower() for bad in ("rm -rf", "curl | sh", "eval(", "exec(")):
                errors.append(f"patch:{patch.id}:skill_security_scan_failed")

    ok = len(errors) == 0
    report = {
        "ok": ok,
        "checked_patches": len(patches),
        "errors": errors,
        "warnings": warnings,
        "validated_at": utc_now().isoformat(),
    }
    cs.validation_report_json = report
    if ok:
        cs.status = "validated"
        for p in patches:
            p.status = "validated"
    else:
        cs.status = "failed"
    db.flush()
    return report


def _apply_policy_patch(db: Session, cs: EvolutionChangeSet, patch: EvolutionPatch) -> None:
    changes = dict(patch.changes_json or {})
    existing = db.scalar(
        select(BehaviorPolicy).where(
            BehaviorPolicy.workspace_id == cs.workspace_id,
            BehaviorPolicy.user_id == cs.user_id,
            BehaviorPolicy.policy_key == patch.target_id,
        )
    )
    if existing is None:
        policy = BehaviorPolicy(
            workspace_id=cs.workspace_id,
            user_id=cs.user_id,
            policy_key=patch.target_id,
            title=str(changes.get("title") or patch.target_id)[:200],
            summary=str(changes.get("summary") or patch.reason or ""),
            executor_type=str(changes.get("executor_type") or "prompt"),
            policy_scope=str(changes.get("policy_scope") or "contextual_rule"),
            enforcement=str(changes.get("enforcement") or "preferred"),
            specificity=int(changes.get("specificity") or 20),
            condition_json=dict(changes.get("condition") or {}),
            exception_json=dict(changes.get("exception") or {}),
            action_spec_json=dict(changes.get("action_spec") or {}),
            instruction_md=str(changes.get("instruction_md") or ""),
            lifecycle_status=str(changes.get("lifecycle_status") or "active"),
            version=1,
            confidence=float(changes.get("confidence") or patch.confidence or 0.72),
            support_count=int(changes.get("support_count") or len(patch.evidence_refs_json or [])),
            counter_count=int(changes.get("counter_count") or 0),
            hypothesis=str(changes.get("hypothesis") or ""),
            positive_signals_json=list(changes.get("positive_signals") or []),
            negative_signals_json=list(changes.get("negative_signals") or []),
            evidence_refs_json=list(patch.evidence_refs_json or []),
            min_observations=int(changes.get("min_observations") or 3),
            review_after_days=int(changes.get("review_after_days") or 14),
            source=cs.source,
        )
        db.add(policy)
        db.flush()
        patch.before_snapshot_json = None
        patch.after_snapshot_json = _policy_snapshot(policy)
        return

    patch.before_snapshot_json = _policy_snapshot(existing)
    if patch.operation in {"deprecate", "delete"}:
        existing.lifecycle_status = "retired"
    else:
        for key, attr in (
            ("title", "title"),
            ("summary", "summary"),
            ("executor_type", "executor_type"),
            ("policy_scope", "policy_scope"),
            ("enforcement", "enforcement"),
            ("specificity", "specificity"),
            ("condition", "condition_json"),
            ("exception", "exception_json"),
            ("action_spec", "action_spec_json"),
            ("instruction_md", "instruction_md"),
            ("lifecycle_status", "lifecycle_status"),
            ("confidence", "confidence"),
            ("hypothesis", "hypothesis"),
            ("positive_signals", "positive_signals_json"),
            ("negative_signals", "negative_signals_json"),
        ):
            if key in changes:
                setattr(existing, attr, changes[key])
        existing.support_count = int(existing.support_count or 0) + int(
            changes.get("support_delta") or 1
        )
        merged_refs = list(dict.fromkeys(list(existing.evidence_refs_json or []) + list(patch.evidence_refs_json or [])))
        existing.evidence_refs_json = merged_refs[-50:]
    existing.version = int(existing.version or 1) + 1
    db.flush()
    patch.after_snapshot_json = _policy_snapshot(existing)


def _apply_schedule_patch(db: Session, cs: EvolutionChangeSet, patch: EvolutionPatch) -> None:
    changes = dict(patch.changes_json or {})
    dedupe_key = str(changes.get("dedupe_key") or patch.target_id)
    existing = db.scalar(
        select(ScheduledTask).where(
            ScheduledTask.workspace_id == cs.workspace_id,
            ScheduledTask.created_by == cs.user_id,
            ScheduledTask.created_via == "rsi",
            ScheduledTask.name == dedupe_key,
        )
    )
    if patch.operation in {"deprecate", "delete"}:
        if existing is not None:
            patch.before_snapshot_json = {
                "id": existing.id,
                "enabled": existing.enabled,
                "cron_expression": existing.cron_expression,
            }
            existing.enabled = False
            db.flush()
            patch.after_snapshot_json = {"id": existing.id, "enabled": False}
        return

    if existing is None:
        task = ScheduledTask(
            workspace_id=cs.workspace_id,
            created_by=cs.user_id,
            created_via="rsi",
            name=dedupe_key[:160],
            description=str(changes.get("description") or patch.reason or "")[:500],
            task_type="prompt",
            enabled=bool(changes.get("enabled", True)),
            trigger_type=str(changes.get("trigger_type") or "time"),
            schedule_mode=str(changes.get("schedule_mode") or "cron"),
            cron_expression=str(changes.get("cron_expression") or "45 18 * * *"),
            timezone=str(changes.get("timezone") or "Asia/Shanghai"),
            prompt=str(changes.get("prompt") or changes.get("description") or patch.reason),
            payload_json={
                "rsi_change_set_id": cs.id,
                "dedupe_key": dedupe_key,
            },
        )
        db.add(task)
        db.flush()
        patch.before_snapshot_json = None
        patch.after_snapshot_json = {
            "id": task.id,
            "name": task.name,
            "enabled": task.enabled,
            "cron_expression": task.cron_expression,
            "trigger_type": task.trigger_type,
        }
        return

    patch.before_snapshot_json = {
        "id": existing.id,
        "enabled": existing.enabled,
        "cron_expression": existing.cron_expression,
        "description": existing.description,
    }
    if "cron_expression" in changes:
        existing.cron_expression = str(changes["cron_expression"])
    if "enabled" in changes:
        existing.enabled = bool(changes["enabled"])
    if "description" in changes:
        existing.description = str(changes["description"])[:500]
    db.flush()
    patch.after_snapshot_json = {
        "id": existing.id,
        "enabled": existing.enabled,
        "cron_expression": existing.cron_expression,
        "description": existing.description,
    }


def _apply_memory_or_initiative_patch(db: Session, cs: EvolutionChangeSet, patch: EvolutionPatch) -> None:
    changes = dict(patch.changes_json or {})
    mem = AgentAutobiographicalMemory(
        workspace_id=cs.workspace_id,
        user_id=cs.user_id,
        memory_scope="shared_experience" if patch.target_type == "memory" else "autobiographical",
        category=f"rsi_{patch.target_type}",
        title=str(changes.get("title") or cs.title)[:240],
        content=str(changes.get("content") or patch.reason or cs.summary),
        salience=float(changes.get("salience") or 0.78),
        occurred_at=utc_now(),
    )
    db.add(mem)
    db.flush()
    patch.before_snapshot_json = None
    patch.after_snapshot_json = {"memory_id": mem.id, "title": mem.title}


def _apply_skill_patch(db: Session, cs: EvolutionChangeSet, patch: EvolutionPatch) -> None:
    """Record a validated evolved skill blueprint in LivingAgent memory/workspace registry."""
    changes = dict(patch.changes_json or {})
    state = db.scalar(
        select(AgentSelfState).where(
            AgentSelfState.workspace_id == cs.workspace_id,
            AgentSelfState.user_id == cs.user_id,
        )
    )
    skill_entry = {
        "skill_key": patch.target_id,
        "title": str(changes.get("title") or patch.target_id),
        "summary": str(changes.get("summary") or patch.reason),
        "steps": list(changes.get("steps") or []),
        "skill_md": str(changes.get("skill_md") or ""),
        "version": int(changes.get("version") or 1),
        "validated": True,
        "change_set_id": cs.id,
        "updated_at": utc_now().isoformat(),
    }
    if state is not None:
        tasks = list(state.unfinished_tasks_json or [])
        patch.before_snapshot_json = {"unfinished_tasks_count": len(tasks)}
        tasks = [t for t in tasks if not (isinstance(t, dict) and t.get("evolved_skill_key") == patch.target_id)]
        tasks.append({"evolved_skill_key": patch.target_id, **skill_entry})
        state.unfinished_tasks_json = tasks[-30:]
        db.flush()
    patch.after_snapshot_json = skill_entry


def apply_change_set(db: Session, cs: EvolutionChangeSet) -> EvolutionChangeSet:
    """Phase 2: atomically activate all validated patches in the ChangeSet, compensating on failure."""
    report = validate_change_set(db, cs)
    if not report.get("ok"):
        return cs

    patches = list(
        db.scalars(
            select(EvolutionPatch)
            .where(EvolutionPatch.change_set_id == cs.id)
            .order_by(EvolutionPatch.order_index.asc())
        ).all()
    )
    applied: list[EvolutionPatch] = []
    try:
        for patch in patches:
            if patch.target_type == "behavior_policy":
                _apply_policy_patch(db, cs, patch)
            elif patch.target_type == "schedule":
                _apply_schedule_patch(db, cs, patch)
            elif patch.target_type == "skill":
                _apply_skill_patch(db, cs, patch)
            else:
                _apply_memory_or_initiative_patch(db, cs, patch)
            patch.status = "applied"
            applied.append(patch)
        cs.status = "applied"
        cs.applied_at = utc_now()
        db.flush()
        return cs
    except Exception as exc:
        # Compensate already-applied patches in reverse order
        for patch in reversed(applied):
            _rollback_single_patch(db, cs, patch)
            patch.status = "rolled_back"
        cs.status = "failed"
        cs.validation_report_json = {
            **dict(cs.validation_report_json or {}),
            "apply_error": str(exc)[:300],
        }
        db.flush()
        return cs


def _rollback_single_patch(db: Session, cs: EvolutionChangeSet, patch: EvolutionPatch) -> None:
    if patch.target_type == "behavior_policy":
        policy = db.scalar(
            select(BehaviorPolicy).where(
                BehaviorPolicy.workspace_id == cs.workspace_id,
                BehaviorPolicy.user_id == cs.user_id,
                BehaviorPolicy.policy_key == patch.target_id,
            )
        )
        if policy is None:
            return
        if patch.before_snapshot_json:
            _restore_policy_from_snapshot(policy, patch.before_snapshot_json)
        else:
            policy.lifecycle_status = "retired"
            policy.version = int(policy.version or 1) + 1
    elif patch.target_type == "schedule":
        after = dict(patch.after_snapshot_json or {})
        task_id = after.get("id")
        if task_id:
            task = db.get(ScheduledTask, str(task_id))
            if task is not None:
                if patch.before_snapshot_json:
                    task.enabled = bool(patch.before_snapshot_json.get("enabled", True))
                    if "cron_expression" in patch.before_snapshot_json:
                        task.cron_expression = str(patch.before_snapshot_json["cron_expression"])
                else:
                    task.enabled = False
    elif patch.target_type == "skill":
        state = db.scalar(
            select(AgentSelfState).where(
                AgentSelfState.workspace_id == cs.workspace_id,
                AgentSelfState.user_id == cs.user_id,
            )
        )
        if state is not None:
            tasks = [
                t
                for t in list(state.unfinished_tasks_json or [])
                if not (isinstance(t, dict) and t.get("evolved_skill_key") == patch.target_id)
            ]
            state.unfinished_tasks_json = tasks


def rollback_change_set(db: Session, cs: EvolutionChangeSet) -> EvolutionChangeSet:
    patches = list(
        db.scalars(
            select(EvolutionPatch)
            .where(EvolutionPatch.change_set_id == cs.id)
            .order_by(EvolutionPatch.order_index.desc())
        ).all()
    )
    for patch in patches:
        if patch.status == "applied":
            _rollback_single_patch(db, cs, patch)
            patch.status = "rolled_back"
    cs.status = "rolled_back"
    cs.rolled_back_at = utc_now()
    db.flush()
    return cs


def update_policy_lifecycle(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    policy_id: str,
    lifecycle_status: str,
    reason: str = "manual_user_update",
) -> BehaviorPolicy | None:
    policy = db.scalar(
        select(BehaviorPolicy).where(
            BehaviorPolicy.id == policy_id,
            BehaviorPolicy.workspace_id == workspace_id,
            BehaviorPolicy.user_id == user_id,
        )
    )
    if policy is None:
        return None
    cs = propose_change_set(
        db,
        workspace_id=workspace_id,
        user_id=user_id,
        title=f"调整策略状态：{policy.title}",
        summary=f"将策略 {policy.policy_key} 状态更新为 {lifecycle_status}",
        rationale=reason,
        source="user_control",
        patches=[
            {
                "target_type": "behavior_policy",
                "target_id": policy.policy_key,
                "base_version": policy.version,
                "operation": "update",
                "changes": {"lifecycle_status": lifecycle_status},
                "reason": reason,
                "confidence": 1.0,
            }
        ],
    )
    apply_change_set(db, cs)
    db.refresh(policy)
    return policy


def rollback_policy(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    policy_id: str,
) -> BehaviorPolicy | None:
    policy = db.scalar(
        select(BehaviorPolicy).where(
            BehaviorPolicy.id == policy_id,
            BehaviorPolicy.workspace_id == workspace_id,
            BehaviorPolicy.user_id == user_id,
        )
    )
    if policy is None:
        return None
    last_patch = db.scalar(
        select(EvolutionPatch)
        .where(
            EvolutionPatch.workspace_id == workspace_id,
            EvolutionPatch.user_id == user_id,
            EvolutionPatch.target_type == "behavior_policy",
            EvolutionPatch.target_id == policy.policy_key,
            EvolutionPatch.status == "applied",
        )
        .order_by(EvolutionPatch.created_at.desc())
        .limit(1)
    )
    if last_patch is not None and last_patch.before_snapshot_json:
        _restore_policy_from_snapshot(policy, last_patch.before_snapshot_json)
        last_patch.status = "rolled_back"
    else:
        policy.lifecycle_status = "retired"
        policy.version = int(policy.version or 1) + 1
    db.flush()
    return policy


def consolidate_policies(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
) -> int:
    """Advance shadow policies with enough observations, flag degraded ones for review."""
    now = utc_now()
    rows = list(
        db.scalars(
            select(BehaviorPolicy).where(
                BehaviorPolicy.workspace_id == workspace_id,
                BehaviorPolicy.user_id == user_id,
                BehaviorPolicy.lifecycle_status.in_(["candidate", "shadow", "active"]),
            )
        ).all()
    )
    changed = 0
    for policy in rows:
        if policy.lifecycle_status == "shadow":
            obs = max(policy.support_count, len(policy.shadow_predictions_json or []))
            if obs >= max(1, int(policy.min_observations or 3)) and policy.confidence >= 0.7:
                policy.lifecycle_status = "active"
                policy.last_reviewed_at = now
                policy.version = int(policy.version or 1) + 1
                changed += 1
        elif policy.lifecycle_status == "active":
            total = int(policy.support_count or 0) + int(policy.counter_count or 0)
            if total >= 4 and policy.counter_count > policy.support_count:
                policy.lifecycle_status = "review"
                policy.last_reviewed_at = now
                changed += 1
            elif policy.last_matched_at is not None and policy.review_after_days:
                if now - policy.last_matched_at > timedelta(days=int(policy.review_after_days) * 2):
                    policy.lifecycle_status = "review"
                    policy.last_reviewed_at = now
                    changed += 1
    if changed:
        db.flush()
    return changed
