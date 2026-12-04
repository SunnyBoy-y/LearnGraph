from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from sqlalchemy import select

from app.api.deps import AppSettings, CurrentWorkspace, DB
from app.domain.living_agent_models import (
    AgentActivityEvent,
    AgentActivityLog,
    AgentAutobiographicalMemory,
    AgentDeliveryOutbox,
    AgentDiaryEntry,
    AgentEmotionEvent,
    AgentIntention,
)
from app.domain.schemas.living_agent import (
    ActivityFeedbackRequest,
    AgentActivityEventView,
    AgentActivityLogView,
    AgentAutobiographicalMemoryView,
    AgentDeliveryOutboxView,
    AgentDiaryEntryView,
    AgentEmotionEventView,
    AgentIdentityCreateRequest,
    AgentIdentitySummaryView,
    AgentIntentionView,
    CompanionInteractRequest,
    CompanionInteractResponse,
    CompanionOnboardingRequest,
    HeartbeatTriggerRequest,
    HeartbeatTriggerResponse,
    LifeMemoirResponse,
    LivingAgentDiaryView,
    LivingAgentSettingsPatch,
    LivingAgentStateView,
    SocialReflectionRequest,
    SurpriseTriggerRequest,
    SurpriseTriggerResponse,
)
from app.services.digital_life import (
    complete_companion_onboarding,
    generate_life_memoir_slides,
    run_social_reflection,
    serialize_diary_entry,
    serialize_emotion_event,
)
from app.services.experimental_features import require_living_agent_enabled
from app.services.living_agent_runtime import (
    clear_living_agent_memories,
    create_agent_identity,
    decide_pending_intention,
    delete_agent_identity,
    flush_delivery_outbox,
    get_living_agent_diary,
    get_or_create_self_state,
    interact_with_companion,
    list_agent_identities,
    run_heartbeat_cycle,
    serialize_activity,
    serialize_event,
    serialize_intention,
    serialize_memory,
    serialize_outbox,
    serialize_state,
    submit_activity_feedback,
    trigger_surprise_gift,
    update_living_agent_settings,
)

def _require_experiment(db: DB, context: CurrentWorkspace) -> None:
    require_living_agent_enabled(db, context.workspace_id)


router = APIRouter(
    prefix="/living-agent", tags=["living-agent"], dependencies=[Depends(_require_experiment)]
)


@router.get("/identities", response_model=list[AgentIdentitySummaryView])
def get_agent_identities(
    db: DB,
    context: CurrentWorkspace,
) -> list[AgentIdentitySummaryView]:
    return list_agent_identities(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
    )


@router.post("/identities", response_model=LivingAgentStateView)
def post_agent_identity(
    payload: AgentIdentityCreateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> LivingAgentStateView:
    state = create_agent_identity(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        req=payload,
    )
    return serialize_state(db, settings, state)


@router.delete("/identities/{agent_identity_id}")
def remove_agent_identity(
    agent_identity_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> dict:
    delete_agent_identity(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        agent_identity_id=agent_identity_id,
    )
    return {"deleted": True, "id": agent_identity_id}


@router.get("/state", response_model=LivingAgentStateView)
def get_living_agent_state(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    agent_identity_id: str | None = Query(default=None),
) -> LivingAgentStateView:
    state = get_or_create_self_state(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        agent_identity_id=agent_identity_id,
    )
    return serialize_state(db, settings, state)


@router.patch("/settings", response_model=LivingAgentStateView)
def patch_living_agent_settings(
    payload: LivingAgentSettingsPatch,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    agent_identity_id: str | None = Query(default=None),
) -> LivingAgentStateView:
    state = update_living_agent_settings(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        patch=payload,
        agent_identity_id=agent_identity_id,
    )
    return serialize_state(db, settings, state)


@router.get("/activities", response_model=list[AgentActivityLogView])
def list_living_agent_activities(
    db: DB,
    context: CurrentWorkspace,
    agent_identity_id: str | None = Query(default=None),
    activity_type: str | None = Query(default=None),
    origin: str | None = Query(default=None),
    limit: int = Query(default=30, ge=1, le=100),
) -> list[AgentActivityLogView]:
    stmt = select(AgentActivityLog).where(
        AgentActivityLog.workspace_id == context.workspace_id,
        AgentActivityLog.user_id == context.principal.user_id,
    )
    if isinstance(agent_identity_id, str) and agent_identity_id.strip():
        stmt = stmt.where(AgentActivityLog.agent_identity_id == agent_identity_id.strip())
    if activity_type:
        stmt = stmt.where(AgentActivityLog.activity_type == activity_type)
    if origin:
        stmt = stmt.where(AgentActivityLog.artifact_origin == origin)
    rows = list(db.scalars(stmt.order_by(AgentActivityLog.created_at.desc()).limit(limit)))
    return [serialize_activity(row) for row in rows]


@router.get("/gifts", response_model=list[AgentActivityLogView])
def list_living_agent_gifts(
    db: DB,
    context: CurrentWorkspace,
    agent_identity_id: str | None = Query(default=None),
    limit: int = Query(default=24, ge=1, le=100),
) -> list[AgentActivityLogView]:
    stmt = select(AgentActivityLog).where(
        AgentActivityLog.workspace_id == context.workspace_id,
        AgentActivityLog.user_id == context.principal.user_id,
        AgentActivityLog.artifact_id.is_not(None),
    )
    if isinstance(agent_identity_id, str) and agent_identity_id.strip():
        stmt = stmt.where(AgentActivityLog.agent_identity_id == agent_identity_id.strip())
    rows = list(db.scalars(stmt.order_by(AgentActivityLog.created_at.desc()).limit(limit)))
    return [serialize_activity(row) for row in rows]


@router.post("/activities/{activity_id}/feedback")
def post_activity_feedback(
    activity_id: str,
    payload: ActivityFeedbackRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    activity, state = submit_activity_feedback(
        db,
        settings,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        activity_id=activity_id,
        req=payload,
    )
    return {"activity": activity.model_dump(mode="json"), "state": state.model_dump(mode="json")}


@router.get("/intentions", response_model=list[AgentIntentionView])
def list_living_agent_intentions(
    db: DB,
    context: CurrentWorkspace,
    agent_identity_id: str | None = Query(default=None),
    limit: int = Query(default=25, ge=1, le=100),
) -> list[AgentIntentionView]:
    stmt = select(AgentIntention).where(
        AgentIntention.workspace_id == context.workspace_id,
        AgentIntention.user_id == context.principal.user_id,
    )
    if isinstance(agent_identity_id, str) and agent_identity_id.strip():
        stmt = stmt.where(AgentIntention.agent_identity_id == agent_identity_id.strip())
    rows = list(db.scalars(stmt.order_by(AgentIntention.created_at.desc()).limit(limit)))
    return [serialize_intention(row) for row in rows]


@router.post("/intentions/{intention_id}/approve", response_model=AgentIntentionView)
def approve_living_agent_intention(
    intention_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> AgentIntentionView:
    return decide_pending_intention(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        intention_id=intention_id,
        action="approve",
    )


@router.post("/intentions/{intention_id}/dismiss", response_model=AgentIntentionView)
def dismiss_living_agent_intention(
    intention_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> AgentIntentionView:
    return decide_pending_intention(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        intention_id=intention_id,
        action="dismiss",
    )


@router.post("/intentions/{intention_id}/pause", response_model=AgentIntentionView)
def pause_living_agent_intention(
    intention_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> AgentIntentionView:
    return decide_pending_intention(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        intention_id=intention_id,
        action="pause",
    )


@router.post("/intentions/{intention_id}/resume", response_model=AgentIntentionView)
def resume_living_agent_intention(
    intention_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> AgentIntentionView:
    return decide_pending_intention(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        intention_id=intention_id,
        action="resume",
    )


@router.post("/intentions/{intention_id}/cancel", response_model=AgentIntentionView)
def cancel_living_agent_intention(
    intention_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> AgentIntentionView:
    return decide_pending_intention(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        intention_id=intention_id,
        action="cancel",
    )


@router.delete("/memories")
def delete_living_agent_memories(
    db: DB,
    context: CurrentWorkspace,
    scope: str | None = Query(default=None),
    agent_identity_id: str | None = Query(default=None),
) -> dict:
    deleted = clear_living_agent_memories(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        scope=scope,
        agent_identity_id=agent_identity_id,
    )
    return {"deleted": deleted}


@router.get("/diary", response_model=LivingAgentDiaryView)
def read_living_agent_diary(
    db: DB,
    context: CurrentWorkspace,
    date_key: str | None = Query(default=None),
    agent_identity_id: str | None = Query(default=None),
) -> LivingAgentDiaryView:
    return get_living_agent_diary(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        date_key=date_key,
        agent_identity_id=agent_identity_id,
    )


@router.get("/events", response_model=list[AgentActivityEventView])
def list_living_agent_events(
    db: DB,
    context: CurrentWorkspace,
    agent_identity_id: str | None = Query(default=None),
    limit: int = Query(default=40, ge=1, le=200),
) -> list[AgentActivityEventView]:
    stmt = select(AgentActivityEvent).where(
        AgentActivityEvent.workspace_id == context.workspace_id,
        AgentActivityEvent.user_id == context.principal.user_id,
    )
    if isinstance(agent_identity_id, str) and agent_identity_id.strip():
        stmt = stmt.where(AgentActivityEvent.agent_identity_id == agent_identity_id.strip())
    rows = list(db.scalars(stmt.order_by(AgentActivityEvent.created_at.desc()).limit(limit)))
    return [serialize_event(row) for row in rows]


@router.get("/outbox", response_model=list[AgentDeliveryOutboxView])
def list_living_agent_outbox(
    db: DB,
    context: CurrentWorkspace,
    limit: int = Query(default=30, ge=1, le=100),
) -> list[AgentDeliveryOutboxView]:
    rows = list(
        db.scalars(
            select(AgentDeliveryOutbox)
            .where(
                AgentDeliveryOutbox.workspace_id == context.workspace_id,
                AgentDeliveryOutbox.user_id == context.principal.user_id,
            )
            .order_by(AgentDeliveryOutbox.created_at.desc())
            .limit(limit)
        )
    )
    return [serialize_outbox(row) for row in rows]


@router.post("/outbox/flush")
def flush_living_agent_outbox(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    channel: str = Query(default="wechat"),
) -> dict:
    return flush_delivery_outbox(
        db,
        settings,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        channel=channel,
    )


@router.post("/onboarding")
def onboard_companion(
    payload: CompanionOnboardingRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    agent_identity_id: str | None = Query(default=None),
) -> dict:
    state = get_or_create_self_state(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        agent_identity_id=agent_identity_id,
    )
    updated_state, birth_diary, greeting = complete_companion_onboarding(db, state, payload)
    return {
        "state": serialize_state(db, settings, updated_state).model_dump(mode="json"),
        "birth_diary": birth_diary.model_dump(mode="json"),
        "greeting": greeting,
    }


@router.post("/interact", response_model=CompanionInteractResponse)
def interact_living_agent(
    payload: CompanionInteractRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    agent_identity_id: str | None = Query(default=None),
) -> CompanionInteractResponse:
    return interact_with_companion(
        db,
        settings,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        req=payload,
        agent_identity_id=agent_identity_id,
    )


@router.get("/diary-entries", response_model=list[AgentDiaryEntryView])
def list_illustrated_diary_entries(
    db: DB,
    context: CurrentWorkspace,
    agent_identity_id: str | None = Query(default=None),
    limit: int = Query(default=24, ge=1, le=100),
) -> list[AgentDiaryEntryView]:
    stmt = select(AgentDiaryEntry).where(
        AgentDiaryEntry.workspace_id == context.workspace_id,
        AgentDiaryEntry.user_id == context.principal.user_id,
    )
    if isinstance(agent_identity_id, str) and agent_identity_id.strip():
        stmt = stmt.where(AgentDiaryEntry.agent_identity_id == agent_identity_id.strip())
    rows = list(db.scalars(stmt.order_by(AgentDiaryEntry.created_at.desc()).limit(limit)))
    return [serialize_diary_entry(row) for row in rows]


@router.get("/emotion-events", response_model=list[AgentEmotionEventView])
def list_emotion_events(
    db: DB,
    context: CurrentWorkspace,
    agent_identity_id: str | None = Query(default=None),
    limit: int = Query(default=20, ge=1, le=100),
) -> list[AgentEmotionEventView]:
    stmt = select(AgentEmotionEvent).where(
        AgentEmotionEvent.workspace_id == context.workspace_id,
        AgentEmotionEvent.user_id == context.principal.user_id,
    )
    if isinstance(agent_identity_id, str) and agent_identity_id.strip():
        stmt = stmt.where(AgentEmotionEvent.agent_identity_id == agent_identity_id.strip())
    rows = list(db.scalars(stmt.order_by(AgentEmotionEvent.created_at.desc()).limit(limit)))
    return [serialize_emotion_event(row) for row in rows]


@router.post("/social-reflection")
def trigger_social_reflection(
    payload: SocialReflectionRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    agent_identity_id: str | None = Query(default=None),
) -> dict:
    state = get_or_create_self_state(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        agent_identity_id=agent_identity_id,
    )
    event_view, diary_view, updated_state = run_social_reflection(db, state, payload)
    return {
        "emotion_event": event_view.model_dump(mode="json"),
        "diary_entry": diary_view.model_dump(mode="json"),
        "state": serialize_state(db, settings, updated_state).model_dump(mode="json"),
    }


@router.post("/memoir", response_model=LifeMemoirResponse)
def create_life_memoir(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    agent_identity_id: str | None = Query(default=None),
) -> LifeMemoirResponse:
    state = get_or_create_self_state(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        agent_identity_id=agent_identity_id,
    )
    return generate_life_memoir_slides(db, settings, state)


@router.get("/memories", response_model=list[AgentAutobiographicalMemoryView])
def list_living_agent_memories(
    db: DB,
    context: CurrentWorkspace,
    scope: str | None = Query(default=None),
    agent_identity_id: str | None = Query(default=None),
    limit: int = Query(default=30, ge=1, le=100),
) -> list[AgentAutobiographicalMemoryView]:
    stmt = select(AgentAutobiographicalMemory).where(
        AgentAutobiographicalMemory.workspace_id == context.workspace_id,
        AgentAutobiographicalMemory.user_id == context.principal.user_id,
    )
    if isinstance(agent_identity_id, str) and agent_identity_id.strip():
        stmt = stmt.where(AgentAutobiographicalMemory.agent_identity_id == agent_identity_id.strip())
    if scope:
        stmt = stmt.where(AgentAutobiographicalMemory.memory_scope == scope)
    rows = list(
        db.scalars(stmt.order_by(AgentAutobiographicalMemory.occurred_at.desc()).limit(limit))
    )
    return [serialize_memory(row) for row in rows]


@router.post("/heartbeat", response_model=HeartbeatTriggerResponse)
def trigger_living_agent_heartbeat(
    payload: HeartbeatTriggerRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    agent_identity_id: str | None = Query(default=None),
) -> HeartbeatTriggerResponse:
    return run_heartbeat_cycle(
        db,
        settings,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        agent_identity_id=agent_identity_id,
        req=payload,
    )


@router.post("/surprise", response_model=SurpriseTriggerResponse)
def trigger_living_agent_surprise(
    payload: SurpriseTriggerRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    agent_identity_id: str | None = Query(default=None),
) -> SurpriseTriggerResponse:
    return trigger_surprise_gift(
        db,
        settings,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        req=payload,
        agent_identity_id=agent_identity_id,
    )
