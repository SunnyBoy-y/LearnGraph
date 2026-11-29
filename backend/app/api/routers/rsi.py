from __future__ import annotations

from datetime import date
from fastapi import APIRouter, HTTPException, Query
from sqlalchemy import func, select

from app.api.deps import CurrentWorkspace, DB
from app.domain.extension_models import ScheduledExtensionTask as ScheduledTask
from app.domain.living_agent_models import AgentSelfState
from app.domain.models import utc_now
from app.domain.rsi_models import BehaviorPolicy, EvolutionChangeSet
from app.domain.schemas.rsi import (
    BehavioralSignalCreateRequest,
    BehavioralSignalView,
    BehaviorPolicyView,
    DreamingRunRequest,
    DreamingRunResponse,
    EvolutionChangeSetView,
    GrowthOverviewResponse,
    PolicyLifecycleUpdateRequest,
    PolicyResolvePreviewRequest,
    PolicyResolvePreviewResponse,
)
from app.services.rsi_dreaming import run_dreaming_cycle
from app.services.rsi_evolution import (
    rollback_change_set,
    rollback_policy,
    serialize_changeset,
    update_policy_lifecycle,
)
from app.services.rsi_observer import (
    count_behavioral_signals,
    list_behavioral_signals,
    record_behavioral_signal,
    serialize_signal,
)
from app.services.rsi_policy_resolver import (
    preview_policy_resolution,
    serialize_policy,
)

router = APIRouter(prefix="/rsi", tags=["rsi"])


@router.get("/overview", response_model=GrowthOverviewResponse)
def get_rsi_growth_overview(
    db: DB,
    context: CurrentWorkspace,
) -> GrowthOverviewResponse:
    ws_id = context.workspace_id
    uid = context.principal.user_id

    policies = list(
        db.scalars(
            select(BehaviorPolicy)
            .where(BehaviorPolicy.workspace_id == ws_id, BehaviorPolicy.user_id == uid)
            .order_by(BehaviorPolicy.updated_at.desc())
        ).all()
    )
    changesets = list(
        db.scalars(
            select(EvolutionChangeSet)
            .where(EvolutionChangeSet.workspace_id == ws_id, EvolutionChangeSet.user_id == uid)
            .order_by(EvolutionChangeSet.created_at.desc())
            .limit(20)
        ).all()
    )
    signals = list_behavioral_signals(db, workspace_id=ws_id, user_id=uid, limit=25)
    signal_total = count_behavioral_signals(db, workspace_id=ws_id, user_id=uid)

    state = db.scalar(
        select(AgentSelfState).where(
            AgentSelfState.workspace_id == ws_id,
            AgentSelfState.user_id == uid,
        )
    )
    days_together = 1
    evolved_skill_count = 0
    if state is not None:
        first_met = (state.special_dates_json or {}).get("first_met_date")
        if isinstance(first_met, str):
            try:
                delta = (utc_now().date() - date.fromisoformat(first_met[:10])).days + 1
                days_together = max(1, delta)
            except ValueError:
                days_together = 1
        evolved_skill_count = sum(
            1
            for item in (state.unfinished_tasks_json or [])
            if isinstance(item, dict) and item.get("evolved_skill_key")
        )

    autonomous_schedule_count = int(
        db.scalar(
            select(func.count(ScheduledTask.id)).where(
                ScheduledTask.workspace_id == ws_id,
                ScheduledTask.created_by == uid,
                ScheduledTask.created_via == "rsi",
                ScheduledTask.enabled.is_(True),
            )
        )
        or 0
    )

    applied_evolution_count = int(
        db.scalar(
            select(func.count(EvolutionChangeSet.id)).where(
                EvolutionChangeSet.workspace_id == ws_id,
                EvolutionChangeSet.user_id == uid,
                EvolutionChangeSet.status == "applied",
            )
        )
        or 0
    )

    return GrowthOverviewResponse(
        days_together=days_together,
        active_policy_count=sum(1 for p in policies if p.lifecycle_status == "active"),
        shadow_policy_count=sum(1 for p in policies if p.lifecycle_status == "shadow"),
        review_policy_count=sum(1 for p in policies if p.lifecycle_status == "review"),
        evolved_skill_count=evolved_skill_count,
        autonomous_schedule_count=autonomous_schedule_count,
        applied_evolution_count=applied_evolution_count,
        observed_signal_count=signal_total,
        policies=[serialize_policy(p) for p in policies],
        recent_changesets=[serialize_changeset(db, cs) for cs in changesets],
        recent_signals=[serialize_signal(s) for s in signals],
    )


@router.get("/policies", response_model=list[BehaviorPolicyView])
def list_rsi_policies(
    db: DB,
    context: CurrentWorkspace,
    executor_type: str | None = Query(default=None),
    lifecycle_status: str | None = Query(default=None),
) -> list[BehaviorPolicyView]:
    stmt = select(BehaviorPolicy).where(
        BehaviorPolicy.workspace_id == context.workspace_id,
        BehaviorPolicy.user_id == context.principal.user_id,
    )
    if executor_type:
        stmt = stmt.where(BehaviorPolicy.executor_type == executor_type)
    if lifecycle_status:
        stmt = stmt.where(BehaviorPolicy.lifecycle_status == lifecycle_status)
    rows = list(db.scalars(stmt.order_by(BehaviorPolicy.updated_at.desc())).all())
    return [serialize_policy(p) for p in rows]


@router.post("/policies/{policy_id}/lifecycle", response_model=BehaviorPolicyView)
def set_rsi_policy_lifecycle(
    policy_id: str,
    payload: PolicyLifecycleUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
) -> BehaviorPolicyView:
    updated = update_policy_lifecycle(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        policy_id=policy_id,
        lifecycle_status=payload.lifecycle_status,
        reason=payload.reason,
    )
    if updated is None:
        raise HTTPException(status_code=404, detail="behavior_policy_not_found")
    db.commit()
    return serialize_policy(updated)


@router.post("/policies/{policy_id}/rollback", response_model=BehaviorPolicyView)
def rollback_rsi_policy(
    policy_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> BehaviorPolicyView:
    reverted = rollback_policy(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        policy_id=policy_id,
    )
    if reverted is None:
        raise HTTPException(status_code=404, detail="behavior_policy_not_found")
    db.commit()
    return serialize_policy(reverted)


@router.get("/changesets", response_model=list[EvolutionChangeSetView])
def list_rsi_changesets(
    db: DB,
    context: CurrentWorkspace,
    limit: int = Query(default=20, ge=1, le=100),
) -> list[EvolutionChangeSetView]:
    rows = list(
        db.scalars(
            select(EvolutionChangeSet)
            .where(
                EvolutionChangeSet.workspace_id == context.workspace_id,
                EvolutionChangeSet.user_id == context.principal.user_id,
            )
            .order_by(EvolutionChangeSet.created_at.desc())
            .limit(limit)
        ).all()
    )
    return [serialize_changeset(db, cs) for cs in rows]


@router.post("/changesets/{change_set_id}/rollback", response_model=EvolutionChangeSetView)
def rollback_rsi_changeset(
    change_set_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> EvolutionChangeSetView:
    cs = db.scalar(
        select(EvolutionChangeSet).where(
            EvolutionChangeSet.id == change_set_id,
            EvolutionChangeSet.workspace_id == context.workspace_id,
            EvolutionChangeSet.user_id == context.principal.user_id,
        )
    )
    if cs is None:
        raise HTTPException(status_code=404, detail="evolution_changeset_not_found")
    rollback_change_set(db, cs)
    db.commit()
    return serialize_changeset(db, cs)


@router.post("/signals", response_model=BehavioralSignalView)
def create_rsi_signal(
    payload: BehavioralSignalCreateRequest,
    db: DB,
    context: CurrentWorkspace,
) -> BehavioralSignalView:
    row = record_behavioral_signal(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        event_type=payload.event_type,
        observed_action=payload.observed_action,
        context=payload.context,
        related_event_ids=payload.related_event_ids,
        metadata=payload.metadata,
    )
    db.commit()
    return serialize_signal(row)


@router.post("/resolve-preview", response_model=PolicyResolvePreviewResponse)
def resolve_rsi_preview(
    payload: PolicyResolvePreviewRequest,
    db: DB,
    context: CurrentWorkspace,
) -> PolicyResolvePreviewResponse:
    return preview_policy_resolution(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        user_message=payload.user_message,
        channel=payload.channel,
        task_type=payload.task_type,
        urgency=payload.urgency,
        is_studying=payload.is_studying,
        explicit_detail_requested=payload.explicit_detail_requested,
        hour_of_day=payload.hour_of_day,
    )


@router.post("/dream", response_model=DreamingRunResponse)
def trigger_rsi_dreaming(
    payload: DreamingRunRequest,
    db: DB,
    context: CurrentWorkspace,
) -> DreamingRunResponse:
    res = run_dreaming_cycle(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        window_days=payload.window_days,
        auto_apply_low_risk=payload.auto_apply_low_risk,
        force=payload.force,
    )
    db.commit()
    return res
