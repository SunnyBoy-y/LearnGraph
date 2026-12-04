from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import String, cast, func, or_, select, update
from sqlalchemy.orm import Session

from app.core.config import Settings, get_settings
from app.core.errors import AppError
from app.domain.models import WorkspaceSetting
from app.services.experimental_features import (
    LIVING_AGENT_EXPERIMENT_KEY,
    living_agent_enabled,
    require_living_agent_enabled,
)
from app.domain.living_agent_models import (
    AgentActivityEvent,
    AgentActivityLog,
    AgentAutobiographicalMemory,
    AgentDiaryEntry,
    AgentDeliveryOutbox,
    AgentIntention,
    AgentSelfState,
    default_affect_state,
    default_self_interests,
    default_special_dates,
)
from app.domain.im_models import ChannelConversation, IMBinding
from app.domain.models import ChatSession, Workspace, utc_now
from app.domain.reflection_models import ReflectionReport
from app.domain.schemas.living_agent import (
    ActivityFeedbackRequest,
    AffectStateView,
    AgentActivityEventView,
    AgentActivityLogView,
    AgentAutobiographicalMemoryView,
    AgentDeliveryOutboxView,
    AgentIdentityCreateRequest,
    AgentIdentitySummaryView,
    AgentIntentionView,
    CompanionInteractRequest,
    CompanionInteractResponse,
    HeartbeatTriggerRequest,
    HeartbeatTriggerResponse,
    LivingAgentDiaryView,
    LivingAgentSettingsPatch,
    LivingAgentStateView,
    LivingAgentTodayStatsView,
    SurpriseTriggerRequest,
    SurpriseTriggerResponse,
)
from app.services.im_channels import (
    actor as resolve_workspace_actor,
    get_proactive_im_status,
    proactive_send_im,
)
from app.services.living_agent_affect import (
    describe_affect_tendency,
    format_channel_outreach_text,
    normalize_affect,
    update_affect_for_trigger,
)
from app.services.living_agent_creative import (
    BEHAVIOR_POLICY_RULES,
    _call_workspace_llm,
    decide_autonomous_episode,
    extract_workspace_context_signals,
    generate_contextual_comic,
    is_noisy_interest_topic,
    refine_interest_topic,
)
from app.services.living_agent_motivation import (
    build_three_perspective_diary,
    emit_activity_event,
    ensure_self_interests,
    evaluate_active_motivations,
    evolve_interest_after_exploration,
    format_wechat_social_bubbles,
)
from app.services.digital_life import (
    compute_days_alive,
    compute_profile_counts,
)
from app.services.surprise_engine import create_surprise_artifact, detect_best_occasion

logger = logging.getLogger(__name__)

FREQUENCY_PROACTIVE_THRESHOLD = {
    "quiet": 0.66,
    "natural": 0.44,
    "lively": 0.25,
}

FREQUENCY_DAILY_OUTREACH_CAP = {
    "quiet": 1,
    "natural": 2,
    "lively": 4,
}


def _zone(tz_name: str | None) -> ZoneInfo:
    try:
        return ZoneInfo((tz_name or "Asia/Shanghai").strip() or "Asia/Shanghai")
    except Exception:
        return ZoneInfo("Asia/Shanghai")


def _local_now(tz_name: str | None, now: datetime | None = None) -> datetime:
    base = now or utc_now()
    if base.tzinfo is None:
        base = base.replace(tzinfo=timezone.utc)
    return base.astimezone(_zone(tz_name))


def _parse_hhmm(raw: str, fallback: tuple[int, int]) -> int:
    try:
        hh, mm = str(raw).strip().split(":")
        h_i, m_i = int(hh), int(mm)
        if 0 <= h_i <= 23 and 0 <= m_i <= 59:
            return h_i * 60 + m_i
    except Exception:
        pass
    return fallback[0] * 60 + fallback[1]


def is_within_quiet_hours(state: AgentSelfState, *, now: datetime | None = None) -> bool:
    local = _local_now(state.timezone_name, now=now)
    cur_min = local.hour * 60 + local.minute
    start_min = _parse_hhmm(state.quiet_hours_start, (23, 0))
    end_min = _parse_hhmm(state.quiet_hours_end, (8, 0))
    if start_min == end_min:
        return False
    if start_min < end_min:
        return start_min <= cur_min < end_min
    # Overnight window (e.g. 23:00 - 08:00)
    return cur_min >= start_min or cur_min < end_min


def reset_daily_budget_if_needed(state: AgentSelfState, *, now: datetime | None = None) -> None:
    today_key = _local_now(state.timezone_name, now=now).date().isoformat()
    if state.budget_date_key != today_key:
        state.budget_date_key = today_key
        state.tokens_used_today = 0
        state.runs_today = 0
        state.proactive_sent_today = 0


def get_or_create_self_state(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    agent_identity_id: str | None = None,
) -> AgentSelfState:
    clean_id = agent_identity_id.strip() if isinstance(agent_identity_id, str) else ""
    if clean_id:
        state = db.scalar(
            select(AgentSelfState).where(
                AgentSelfState.id == clean_id,
                AgentSelfState.workspace_id == workspace_id,
                AgentSelfState.user_id == user_id,
            )
        )
        if state is None:
            raise AppError(404, "agent_identity_not_found", "未找到指定的智能体身份")
        reset_daily_budget_if_needed(state)
        ensure_self_interests(state)
        return state

    state = db.scalar(
        select(AgentSelfState)
        .where(
            AgentSelfState.workspace_id == workspace_id,
            AgentSelfState.user_id == user_id,
        )
        .order_by(AgentSelfState.is_default.desc(), AgentSelfState.created_at.asc())
        .limit(1)
    )
    if state is None:
        today_key = _local_now("Asia/Shanghai").date().isoformat()
        state = AgentSelfState(
            workspace_id=workspace_id,
            user_id=user_id,
            is_default=True,
            budget_date_key=today_key,
            affect_state_json=default_affect_state(),
            current_interests_json=default_self_interests(),
            special_dates_json=default_special_dates(),
            next_wake_at=utc_now() + timedelta(hours=1),
        )
        db.add(state)
        db.commit()
        db.refresh(state)
    else:
        reset_daily_budget_if_needed(state)
        ensure_self_interests(state)
    return state


def get_bound_channels_for_identity(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    agent_identity_id: str,
) -> list[str]:
    """Return distinct IM platforms ('wechat', 'feishu') currently bound to this AgentIdentity."""
    platforms: list[str] = []
    bindings = list(
        db.scalars(
            select(IMBinding).where(
                IMBinding.workspace_id == workspace_id,
                IMBinding.user_id == user_id,
                IMBinding.agent_identity_id == agent_identity_id,
            )
        )
    )
    for b in bindings:
        plat = "wechat" if b.connection.startswith("wechat:") else ("feishu" if b.connection.startswith("feishu:") else b.connection.split(":", 1)[0])
        if plat and plat not in platforms:
            platforms.append(plat)
    convs = list(
        db.scalars(
            select(ChannelConversation).where(
                ChannelConversation.workspace_id == workspace_id,
                ChannelConversation.user_id == user_id,
                ChannelConversation.agent_identity_id == agent_identity_id,
            )
        )
    )
    for c in convs:
        if c.platform and c.platform not in platforms:
            platforms.append(c.platform)
    return platforms


def serialize_identity_summary(db: Session, state: AgentSelfState) -> AgentIdentitySummaryView:
    return AgentIdentitySummaryView(
        id=state.id,
        identity_name=state.identity_name,
        avatar_color=state.avatar_color or "amber",
        is_default=bool(state.is_default),
        user_callname=state.user_callname or "主人",
        relationship_mode=state.relationship_mode or "pet",
        persona_archetype=state.persona_archetype or "mischievous",
        companion_style=state.companion_style or "humorous",
        bio_text=state.bio_text or "",
        enabled=bool(state.enabled),
        current_status=state.current_status or "resting",
        bound_channels=get_bound_channels_for_identity(
            db,
            workspace_id=state.workspace_id,
            user_id=state.user_id,
            agent_identity_id=state.id,
        ),
        created_at=state.created_at,
    )


def list_agent_identities(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
) -> list[AgentIdentitySummaryView]:
    rows = list(
        db.scalars(
            select(AgentSelfState)
            .where(
                AgentSelfState.workspace_id == workspace_id,
                AgentSelfState.user_id == user_id,
            )
            .order_by(AgentSelfState.is_default.desc(), AgentSelfState.created_at.asc())
        )
    )
    return [serialize_identity_summary(db, row) for row in rows]


def create_agent_identity(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    req: AgentIdentityCreateRequest,
) -> AgentSelfState:
    from app.services.digital_life import ARCHETYPE_BIOS

    existing_count = int(
        db.scalar(
            select(func.count(AgentSelfState.id)).where(
                AgentSelfState.workspace_id == workspace_id,
                AgentSelfState.user_id == user_id,
            )
        )
        or 0
    )
    today_key = _local_now("Asia/Shanghai").date().isoformat()
    bio = (req.bio_text or "").strip() or ARCHETYPE_BIOS.get(
        req.persona_archetype,
        "有独立人格、记忆与自主探索能力的数字角色。",
    )
    state = AgentSelfState(
        workspace_id=workspace_id,
        user_id=user_id,
        is_default=(existing_count == 0),
        avatar_color=(req.avatar_color or "amber").strip()[:32],
        identity_name=req.identity_name.strip(),
        user_callname=req.user_callname.strip(),
        relationship_mode=req.relationship_mode,
        persona_archetype=req.persona_archetype,
        companion_style=req.companion_style,
        bio_text=bio,
        proactive_frequency=req.proactive_frequency,
        daily_proactive_limit=FREQUENCY_DAILY_OUTREACH_CAP.get(req.proactive_frequency, 2),
        budget_date_key=today_key,
        affect_state_json=default_affect_state(),
        current_interests_json=default_self_interests(),
        special_dates_json=default_special_dates(),
        next_wake_at=utc_now() + timedelta(hours=1),
    )
    db.add(state)
    db.commit()
    db.refresh(state)
    return state


def delete_agent_identity(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    agent_identity_id: str,
) -> None:
    state = get_or_create_self_state(
        db,
        workspace_id=workspace_id,
        user_id=user_id,
        agent_identity_id=agent_identity_id,
    )
    for binding in db.scalars(
        select(IMBinding).where(
            IMBinding.workspace_id == workspace_id,
            IMBinding.user_id == user_id,
            IMBinding.agent_identity_id == state.id,
        )
    ):
        binding.agent_identity_id = None
    for conv in db.scalars(
        select(ChannelConversation).where(
            ChannelConversation.workspace_id == workspace_id,
            ChannelConversation.user_id == user_id,
            ChannelConversation.agent_identity_id == state.id,
        )
    ):
        conv.agent_identity_id = None
    db.delete(state)
    db.commit()


def update_living_agent_settings(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    patch: LivingAgentSettingsPatch,
    agent_identity_id: str | None = None,
) -> AgentSelfState:
    state = get_or_create_self_state(
        db,
        workspace_id=workspace_id,
        user_id=user_id,
        agent_identity_id=agent_identity_id,
    )
    if patch.identity_name is not None:
        state.identity_name = patch.identity_name.strip()
    if patch.avatar_color is not None:
        state.avatar_color = patch.avatar_color.strip()[:32]
    if patch.user_callname is not None:
        state.user_callname = patch.user_callname.strip()
    if patch.relationship_mode is not None:
        state.relationship_mode = patch.relationship_mode
    if patch.persona_archetype is not None:
        state.persona_archetype = patch.persona_archetype
    if patch.bio_text is not None:
        state.bio_text = patch.bio_text.strip()
    if patch.onboarding_completed is not None:
        state.onboarding_completed = patch.onboarding_completed
    if patch.companion_style is not None:
        state.companion_style = patch.companion_style
    if patch.enabled is not None:
        state.enabled = patch.enabled
        if not patch.enabled:
            state.current_status = "resting"
            state.status_note = "已暂停自由活动，等你随时再把我叫醒。"
    if patch.autonomy_exploration_enabled is not None:
        state.autonomy_exploration_enabled = patch.autonomy_exploration_enabled
    if patch.autonomy_gifts_enabled is not None:
        state.autonomy_gifts_enabled = patch.autonomy_gifts_enabled
    if patch.contextual_creativity_enabled is not None:
        dates = dict(state.special_dates_json or {})
        if patch.contextual_creativity_enabled:
            dates.setdefault("contextual_creativity_since", utc_now().isoformat())
        else:
            dates.pop("contextual_creativity_since", None)
        state.special_dates_json = dates
    if patch.autonomy_reflection_enabled is not None:
        state.autonomy_reflection_enabled = patch.autonomy_reflection_enabled
    if patch.proactive_frequency is not None:
        state.proactive_frequency = patch.proactive_frequency
        if patch.daily_proactive_limit is None:
            state.daily_proactive_limit = FREQUENCY_DAILY_OUTREACH_CAP.get(patch.proactive_frequency, 2)
    if patch.allowed_channels is not None:
        state.allowed_channels_json = list(dict.fromkeys(patch.allowed_channels))
    if patch.quiet_hours_start is not None:
        state.quiet_hours_start = patch.quiet_hours_start
    if patch.quiet_hours_end is not None:
        state.quiet_hours_end = patch.quiet_hours_end
    if patch.timezone_name is not None:
        state.timezone_name = patch.timezone_name
    if patch.daily_token_budget is not None:
        state.daily_token_budget = patch.daily_token_budget
    if patch.daily_run_limit is not None:
        state.daily_run_limit = patch.daily_run_limit
    if patch.daily_proactive_limit is not None:
        state.daily_proactive_limit = patch.daily_proactive_limit
    if patch.birthday is not None:
        dates = dict(state.special_dates_json or default_special_dates())
        dates["birthday"] = patch.birthday.strip() or None
        state.special_dates_json = dates
    if patch.add_interest and patch.add_interest.strip():
        _upsert_interest(state, patch.add_interest.strip(), source="user_setting", boost=0.25)
    state.state_version = int(state.state_version or 1) + 1
    db.commit()
    db.refresh(state)
    return state


def _upsert_interest(
    state: AgentSelfState,
    topic: str,
    *,
    source: str = "chat",
    boost: float = 0.15,
) -> None:
    clean = refine_interest_topic(topic)
    if not clean:
        return
    interests = list(state.current_interests_json or [])
    now_iso = utc_now().isoformat()
    for item in interests:
        if isinstance(item, dict) and str(item.get("topic") or "").casefold() == clean.casefold():
            item["weight"] = round(min(1.0, float(item.get("weight") or 0.5) + boost), 3)
            item["mentions"] = int(item.get("mentions") or 1) + 1
            item["updated_at"] = now_iso
            state.current_interests_json = sorted(
                interests, key=lambda x: float(x.get("weight") or 0.0), reverse=True
            )[:12]
            return
    interests.append(
        {
            "topic": clean,
            "origin": "user",
            "stage": "exploring",
            "note": "顺着最近的交流记下了这个方向，有灵感的时候再细看。",
            "source": source,
            "weight": round(min(1.0, 0.5 + boost), 3),
            "novelty": 0.85,
            "explore_streak": 0,
            "mentions": 1,
            "added_at": now_iso,
            "updated_at": now_iso,
        }
    )
    state.current_interests_json = sorted(
        interests, key=lambda x: float(x.get("weight") or 0.0), reverse=True
    )[:12]


def record_living_agent_event(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    event_type: str,
    topic: str | None = None,
    detail: dict[str, Any] | None = None,
    agent_identity_id: str | None = None,
) -> AgentSelfState:
    """Event-driven hook from chat, IM, or reflection to update affect & enqueue intentions."""
    require_living_agent_enabled(db, workspace_id)
    state = get_or_create_self_state(
        db,
        workspace_id=workspace_id,
        user_id=user_id,
        agent_identity_id=agent_identity_id,
    )
    if not state.enabled:
        return state
    trigger = "user_chat" if event_type in {"chat_completed", "im_message"} else "new_interest"
    state.affect_state_json = update_affect_for_trigger(
        state.affect_state_json,
        trigger,
        companion_style=state.companion_style,
        proactive_frequency=state.proactive_frequency,
    )
    refined_topic = refine_interest_topic(topic)
    if refined_topic:
        _upsert_interest(state, refined_topic, source=event_type, boost=0.14)
        topic_key = f"explore:{refined_topic.casefold()[:80]}"
        existing = db.scalar(
            select(AgentIntention).where(
                AgentIntention.workspace_id == workspace_id,
                AgentIntention.user_id == user_id,
                AgentIntention.agent_identity_id == state.id,
                AgentIntention.topic_key == topic_key,
                AgentIntention.decision.in_(["pending", "queued"]),
            )
        )
        if existing is None:
            intent = AgentIntention(
                workspace_id=workspace_id,
                user_id=user_id,
                agent_identity_id=state.id,
                origin="self_initiated",
                motivation="curiosity",
                kind="explore_topic",
                title=f"自主探索：{refined_topic[:80]}",
                motivation_note="从近期交流里提炼出的长期线索，值得找个安静的时候深入琢磨。",
                topic_key=topic_key,
                value_score=0.76,
                novelty_score=0.78,
                relevance_score=0.82,
                estimated_tokens=6000,
                permission_tier="low_risk_private",
                decision="pending",
                source_event_type=event_type,
                payload_json=dict(detail or {}),
                expires_at=utc_now() + timedelta(days=5),
            )
            db.add(intent)
            db.flush()
            emit_activity_event(
                db,
                workspace_id=workspace_id,
                user_id=user_id,
                agent_identity_id=state.id,
                event_type="INTENTION_CREATED",
                intention_id=intent.id,
                summary=f"产生探索意图：{intent.title}",
                payload={"motivation": "curiosity", "source": event_type},
            )
    state.last_signal_at = utc_now()
    state.last_signal_reason = f"{event_type}:{refined_topic or 'interaction'}"[:160]
    state.state_version = int(state.state_version or 1) + 1
    db.commit()
    db.refresh(state)
    return state


def _has_fresh_signal(db: Session, state: AgentSelfState) -> bool:
    """Return True if there is a new user/event signal or runnable intention since last heartbeat."""
    if state.last_heartbeat_at is None:
        return True
    last_hb = state.last_heartbeat_at
    if last_hb.tzinfo is None:
        last_hb = last_hb.replace(tzinfo=timezone.utc)
    if state.last_signal_at is not None:
        last_sig = state.last_signal_at
        if last_sig.tzinfo is None:
            last_sig = last_sig.replace(tzinfo=timezone.utc)
        if last_sig > last_hb:
            return True
    has_active_intention = db.scalar(
        select(AgentIntention.id).where(
            AgentIntention.workspace_id == state.workspace_id,
            AgentIntention.user_id == state.user_id,
            AgentIntention.agent_identity_id == state.id,
            AgentIntention.decision.in_(["pending", "queued", "in_progress"]),
        )
    )
    return has_active_intention is not None


def evaluate_heartbeat_gate(
    db: Session,
    state: AgentSelfState,
    *,
    force: bool = False,
    now: datetime | None = None,
) -> tuple[bool, str]:
    """Zero-LLM lightweight rule-based pre-screener before waking the agent."""
    current = now or utc_now()
    reset_daily_budget_if_needed(state, now=current)
    if not state.enabled and not force:
        return False, "disabled"
    if is_within_quiet_hours(state, now=current) and not force:
        return False, "quiet_hours"
    if state.runs_today >= state.daily_run_limit and not force:
        return False, "daily_run_limit_reached"
    if state.tokens_used_today >= state.daily_token_budget and not force:
        return False, "daily_token_budget_exhausted"
    if state.last_heartbeat_at is not None and not force:
        last_hb = state.last_heartbeat_at
        if last_hb.tzinfo is None:
            last_hb = last_hb.replace(tzinfo=timezone.utc)
        if (current - last_hb) < timedelta(minutes=30):
            return False, "cooldown_active"
        if not _has_fresh_signal(db, state):
            return False, "no_new_signal"
    return True, "ready"


def _is_topic_in_cooldown(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    topic_key: str,
    now: datetime,
) -> bool:
    if not topic_key:
        return False
    recent = db.scalar(
        select(AgentIntention).where(
            AgentIntention.workspace_id == workspace_id,
            AgentIntention.user_id == user_id,
            AgentIntention.topic_key == topic_key,
            AgentIntention.decision == "completed",
            AgentIntention.cooldown_until.is_not(None),
            AgentIntention.cooldown_until > now,
        )
    )
    return recent is not None


def collect_and_score_intentions(
    db: Session,
    state: AgentSelfState,
    *,
    seed_topic: str | None = None,
    now: datetime | None = None,
) -> list[AgentIntention]:
    """Populate and score candidate intentions using value/novelty/relevance/cost & permission tiers."""
    current = now or utc_now()
    id_filter = (
        or_(AgentIntention.agent_identity_id == state.id, AgentIntention.agent_identity_id.is_(None))
        if state.is_default
        else (AgentIntention.agent_identity_id == state.id)
    )
    candidates: list[AgentIntention] = list(
        db.scalars(
            select(AgentIntention)
            .where(
                AgentIntention.workspace_id == state.workspace_id,
                AgentIntention.user_id == state.user_id,
                id_filter,
                AgentIntention.decision.in_(["pending", "queued", "in_progress"]),
            )
            .order_by(AgentIntention.created_at.desc())
            .limit(8)
        )
    )

    existing_keys = {c.topic_key for c in candidates if c.topic_key}
    has_in_progress = any(c.decision == "in_progress" for c in candidates)
    occasion = detect_best_occasion(db, state, requested="auto", now=current)
    motivations = evaluate_active_motivations(
        db,
        state,
        has_in_progress_intention=has_in_progress,
        special_occasion=occasion,
        now=current,
    )
    top_motivation = motivations[0][0] if motivations else "curiosity"

    # 1. Special date / birthday check -> Surprise gift intention
    if state.autonomy_gifts_enabled and occasion in {"birthday", "anniversary_100"}:
        gift_key = f"gift:{occasion}:{current.date().isoformat()}"
        if gift_key not in existing_keys:
            item = AgentIntention(
                workspace_id=state.workspace_id,
                user_id=state.user_id,
                agent_identity_id=state.id,
                origin="self_initiated",
                motivation="care",
                kind="create_gift",
                title="制作生日祝福网站" if occasion == "birthday" else "制作共同经历时间胶囊",
                motivation_note="检测到重要纪念日/生日，准备一份专属互动小惊喜。",
                topic_key=gift_key,
                value_score=0.95,
                novelty_score=0.92,
                relevance_score=0.98,
                estimated_tokens=7000,
                permission_tier="low_risk_private",
                decision="pending",
                source_event_type="special_date",
                delivery_policy="share_if_worthy",
                expires_at=current + timedelta(days=2),
                payload_json={"occasion": occasion},
            )
            db.add(item)
            candidates.append(item)
            existing_keys.add(gift_key)

    # 2. Seed topic or top active (non-saturated) self/user interest -> autonomous exploration
    chosen_topic = refine_interest_topic(seed_topic) or ""
    chosen_interest_origin = "user"
    if not chosen_topic:
        active_interests = [
            i for i in ensure_self_interests(state)
            if i.get("stage") not in {"saturated", "dropped"}
        ]
        if active_interests:
            first_interest = active_interests[0]
            chosen_topic = refine_interest_topic(str(first_interest.get("topic") or "")) or ""
            chosen_interest_origin = str(first_interest.get("origin") or "self")
    if not chosen_topic:
        recent_chat = db.scalar(
            select(ChatSession)
            .where(ChatSession.workspace_id == state.workspace_id)
            .order_by(ChatSession.updated_at.desc())
            .limit(1)
        )
        if recent_chat and (recent_chat.title or "").strip():
            chosen_topic = refine_interest_topic(recent_chat.title) or ""

    if state.autonomy_exploration_enabled and chosen_topic:
        explore_key = f"explore:{chosen_topic.casefold()[:80]}"
        if explore_key not in existing_keys:
            item = AgentIntention(
                workspace_id=state.workspace_id,
                user_id=state.user_id,
                agent_identity_id=state.id,
                origin="self_initiated",
                motivation="curiosity",
                kind="explore_topic",
                title=f"自主探索：{chosen_topic[:80]}",
                motivation_note=(
                    f"本猫自己对「{chosen_topic[:60]}」保持好奇，想顺着思路整理一份实验笔记。"
                    if chosen_interest_origin == "self"
                    else f"用户近期关注「{chosen_topic[:60]}」，整理对比思路与轻量实验笔记。"
                ),
                topic_key=explore_key,
                value_score=0.80,
                novelty_score=0.78,
                relevance_score=0.85,
                estimated_tokens=6000,
                permission_tier="low_risk_private",
                decision="pending",
                source_event_type="interest_scan",
                expires_at=current + timedelta(days=5),
                payload_json={"topic": chosen_topic},
            )
            db.add(item)
            candidates.append(item)
            existing_keys.add(explore_key)

    # 2b. Playfulness motivation -> non-utilitarian creative delight
    if state.autonomy_gifts_enabled and top_motivation in {"playfulness", "creativity"}:
        play_key = f"playful:universe:{current.date().isoformat()}"
        if play_key not in existing_keys:
            item = AgentIntention(
                workspace_id=state.workspace_id,
                user_id=state.user_id,
                agent_identity_id=state.id,
                origin="self_initiated",
                motivation="playfulness",
                kind="create_gift",
                title="做一个可探索的思想小宇宙",
                motivation_note="没什么功利目的，只是觉得把聊过的想法串成小宇宙挺好玩的。",
                topic_key=play_key,
                value_score=0.78,
                novelty_score=0.88,
                relevance_score=0.76,
                estimated_tokens=5500,
                permission_tier="low_risk_private",
                decision="pending",
                source_event_type="motivation_playfulness",
                delivery_policy="decide_after_completion",
                expires_at=current + timedelta(days=3),
                payload_json={"occasion": "playful_universe", "is_playful": True},
            )
            db.add(item)
            candidates.append(item)
            existing_keys.add(play_key)

    # 3. Memory organization & reflection candidate
    if state.autonomy_reflection_enabled:
        reflect_key = f"reflect:{current.date().isoformat()}"
        if reflect_key not in existing_keys:
            item = AgentIntention(
                workspace_id=state.workspace_id,
                user_id=state.user_id,
                origin="self_initiated",
                motivation="reflection",
                kind="reflect_memory",
                title="整理今日记忆与共同回顾",
                motivation_note="串联用户讨论、我的自主探索与未决线索，沉淀自传与共同记忆。",
                topic_key=reflect_key,
                value_score=0.72,
                novelty_score=0.68,
                relevance_score=0.80,
                estimated_tokens=4500,
                permission_tier="low_risk_private",
                decision="pending",
                source_event_type="daily_reflection",
                expires_at=current + timedelta(days=2),
                payload_json={},
            )
            db.add(item)
            candidates.append(item)
            existing_keys.add(reflect_key)

    # Evaluate every candidate deterministically
    feedback_weights = dict(state.feedback_weights_json or {})
    remaining_tokens = max(0, state.daily_token_budget - state.tokens_used_today)
    for item in candidates:
        if item.expires_at is not None:
            exp = item.expires_at
            if exp.tzinfo is None:
                exp = exp.replace(tzinfo=timezone.utc)
            if exp <= current:
                item.decision = "expired"
                item.decision_reason = "候选意图已超过时效，自动过期"
                continue
        if item.decision == "in_progress":
            # Always prioritize continuing in-progress work (Completion motivation)
            item.decision_reason = "存在未完成检查点，优先接着推进"
            continue
        if item.permission_tier == "requires_approval":
            item.decision = "awaiting_approval"
            item.decision_reason = "涉及高风险外部/代码变更，等待用户明确授权"
            continue
        if _is_topic_in_cooldown(
            db,
            workspace_id=state.workspace_id,
            user_id=state.user_id,
            topic_key=item.topic_key,
            now=current,
        ):
            item.decision = "dropped"
            item.decision_reason = "近期已探索过相同主题，缺乏新颖性，跳过重复执行"
            continue
        if item.estimated_tokens > remaining_tokens and remaining_tokens < state.daily_token_budget:
            item.decision = "queued"
            item.decision_reason = "今日剩余 Token 预算不足，顺延至下次窗口"
            continue
        kind_bonus = float(feedback_weights.get(item.kind, 0.0))
        composite = (
            item.value_score * 0.4
            + item.novelty_score * 0.3
            + item.relevance_score * 0.3
            + kind_bonus
        )
        if composite < 0.45:
            item.decision = "dropped"
            item.decision_reason = "综合价值/新颖性低于阈值，放弃执行"
        else:
            item.decision = "queued"
            item.decision_reason = f"候选评分 {composite:.2f}，待选执行"

    db.flush()
    return candidates


def _decide_and_deliver_proactive(
    db: Session,
    settings: Settings,
    state: AgentSelfState,
    *,
    activity: AgentActivityLog,
    html_content: str | None = None,
    is_gift: bool = False,
    is_playful: bool = False,
    force_deliver: bool = False,
    now: datetime | None = None,
) -> None:
    """Stage 2 (decoupled from Stage 1 execution): enqueue Delivery Outbox + deliver with Social Policy."""
    current = now or utc_now()
    allowed = [c for c in (state.allowed_channels_json or []) if c in {"wechat", "feishu"}]
    bound_for_identity = get_bound_channels_for_identity(
        db,
        workspace_id=state.workspace_id,
        user_id=state.user_id,
        agent_identity_id=state.id,
    )
    if bound_for_identity:
        allowed = [c for c in allowed if c in bound_for_identity]
    if not allowed:
        activity.channel_delivered = "none"
        activity.delivery_status = "not_sent"
        activity.delivery_error = "no_allowed_channels"
        return

    affect = normalize_affect(state.affect_state_json)
    threshold = FREQUENCY_PROACTIVE_THRESHOLD.get(state.proactive_frequency, 0.44)
    if not force_deliver:
        if is_within_quiet_hours(state, now=current):
            activity.channel_delivered = "deferred"
            activity.delivery_status = "deferred"
            activity.delivery_error = "quiet_hours"
            emit_activity_event(
                db,
                workspace_id=state.workspace_id,
                user_id=state.user_id,
                event_type="DELIVERY_DEFERRED",
                activity_id=activity.id,
                artifact_id=activity.artifact_id,
                summary="处于免打扰时段，暂缓主动发消息",
            )
            return
        if state.proactive_sent_today >= state.daily_proactive_limit:
            activity.channel_delivered = "none"
            activity.delivery_status = "not_sent"
            activity.delivery_error = "daily_proactive_limit_reached"
            return
        if not is_gift and float(affect.get("social_initiative", 0.4)) < threshold:
            activity.channel_delivered = "none"
            activity.delivery_status = "not_sent"
            activity.delivery_error = "restraint_kept_quiet"
            return
        try:
            from app.services.rsi_policy_resolver import evaluate_action_policies

            local_now = _local_now(state.timezone_name, current)
            action_eval = evaluate_action_policies(
                db,
                workspace_id=state.workspace_id,
                user_id=state.user_id,
                context={
                    "hour_of_day": local_now.hour,
                    "is_studying": state.current_status == "studying",
                    "channel": allowed[0],
                    "activity_type": activity.activity_type,
                },
            )
            if not is_gift and action_eval.get("suppress_proactive"):
                activity.channel_delivered = "deferred"
                activity.delivery_status = "deferred"
                activity.delivery_error = f"rsi_policy:{action_eval.get('suppress_reason') or 'suppressed'}"
                return
        except Exception:
            pass

    ctx = resolve_workspace_actor(db, state.workspace_id, state.user_id)
    if ctx is None:
        activity.channel_delivered = "deferred"
        activity.delivery_status = "deferred"
        activity.delivery_error = "workspace_actor_unavailable"
        return

    im_status = get_proactive_im_status(
        db, settings, workspace_id=state.workspace_id, user_id=state.user_id
    )
    if not im_status.get("available"):
        activity.channel_delivered = "deferred"
        activity.delivery_status = "deferred"
        activity.delivery_error = str(im_status.get("reason") or "personal_workspace_required")
        return

    channels_info = im_status.get("channels") or {}
    sent_channels: list[str] = []
    deferred_reasons: list[str] = []
    preview_text = ""

    # Prefer WeChat for personal gifts, Feishu for work-safe notes if both allowed
    ordered = list(allowed)
    if is_gift and "wechat" in ordered:
        ordered = ["wechat"] + [c for c in ordered if c != "wechat"]
    elif not is_gift and "feishu" in ordered:
        ordered = ["feishu"] + [c for c in ordered if c != "feishu"]

    for provider in ordered:
        info = channels_info.get(provider) or {}
        # Privacy guardrail: never push personal gifts to Feishu automatically
        privacy_level = str((activity.detail_json or {}).get("privacy_level") or "work_safe")
        if provider == "feishu" and privacy_level == "personal":
            deferred_reasons.append("feishu:privacy_boundary_personal")
            continue

        if provider == "wechat":
            bubbles = format_wechat_social_bubbles(
                style=state.companion_style,
                title=activity.title,
                summary=activity.summary,
                artifact_filename=activity.artifact_filename,
                share_url=activity.artifact_share_url,
                is_gift=is_gift,
                is_playful=is_playful,
            )
            msg_text = "\n\n".join(bubbles)
        else:
            msg_text = format_channel_outreach_text(
                channel=provider,
                style=state.companion_style,
                title=activity.title,
                summary=activity.summary,
                artifact_filename=activity.artifact_filename,
                share_url=activity.artifact_share_url,
                is_gift=is_gift,
            )
            bubbles = [msg_text]

        outbox_key = f"living:{activity.id}:{provider}"
        outbox = db.scalar(
            select(AgentDeliveryOutbox).where(
                AgentDeliveryOutbox.workspace_id == state.workspace_id,
                AgentDeliveryOutbox.idempotency_key == outbox_key,
            )
        )
        if outbox is None:
            outbox = AgentDeliveryOutbox(
                workspace_id=state.workspace_id,
                user_id=state.user_id,
                agent_identity_id=state.id,
                activity_id=activity.id,
                channel=provider,
                idempotency_key=outbox_key,
                status="pending",
                privacy_level=privacy_level,
                title=activity.title,
                messages_json=bubbles,
                artifact_share_url=activity.artifact_share_url,
                html_preview_content=html_content if is_gift else None,
                expires_at=current + timedelta(days=3),
            )
            db.add(outbox)
            db.flush()

        if not info.get("can_send"):
            reason = str(info.get("reason") or "not_ready")
            outbox.last_error = reason
            deferred_reasons.append(f"{provider}:{reason}")
            continue

        preview_text = msg_text
        try:
            proactive_send_im(
                db,
                settings,
                ctx,
                channel=provider,
                text=msg_text,
                html_content=html_content if is_gift else None,
                idempotency_key=outbox_key,
                source_kind="living_agent",
                source_title=activity.title,
                sender_agent_identity_id=state.id,
                delivery_mode="relay",
            )
            outbox.status = "sent"
            outbox.delivered_at = current
            outbox.last_error = None
            sent_channels.append(provider)
            emit_activity_event(
                db,
                workspace_id=state.workspace_id,
                user_id=state.user_id,
                event_type="MESSAGE_DELIVERED",
                activity_id=activity.id,
                artifact_id=activity.artifact_id,
                summary=f"已通过 {provider} 投递：{activity.title}",
                payload={"channel": provider, "bubbles": len(bubbles)},
            )
            # Send to primary reachable channel per activity to avoid double-pinging
            break
        except Exception as exc:
            logger.warning("Living agent proactive IM send failed (%s): %s", provider, exc)
            outbox.retry_count += 1
            outbox.last_error = str(exc)[:300]
            deferred_reasons.append(f"{provider}:{exc}")

    if sent_channels:
        activity.channel_delivered = sent_channels[0] if len(sent_channels) == 1 else "all"
        activity.delivery_status = "sent"
        activity.proactive_message_text = preview_text
        state.proactive_sent_today += 1
        state.last_proactive_at = current
        state.affect_state_json = update_affect_for_trigger(
            state.affect_state_json,
            "proactive_sent",
            companion_style=state.companion_style,
            proactive_frequency=state.proactive_frequency,
        )
    else:
        activity.channel_delivered = "deferred"
        activity.delivery_status = "deferred"
        activity.delivery_error = "; ".join(deferred_reasons) or "channel_not_reachable"
        emit_activity_event(
            db,
            workspace_id=state.workspace_id,
            user_id=state.user_id,
            event_type="DELIVERY_DEFERRED",
            activity_id=activity.id,
            artifact_id=activity.artifact_id,
            summary=f"渠道暂不可达，已入持久化投递箱：{activity.delivery_error}",
        )


def _execute_reflection_activity(
    db: Session,
    state: AgentSelfState,
    intention: AgentIntention,
    *,
    now: datetime,
) -> AgentActivityLog:
    recent_sessions = list(
        db.scalars(
            select(ChatSession)
            .where(ChatSession.workspace_id == state.workspace_id)
            .order_by(ChatSession.updated_at.desc())
            .limit(5)
        )
    )
    recent_acts = list(
        db.scalars(
            select(AgentActivityLog)
            .where(
                AgentActivityLog.workspace_id == state.workspace_id,
                AgentActivityLog.user_id == state.user_id,
            )
            .order_by(AgentActivityLog.created_at.desc())
            .limit(5)
        )
    )
    latest_report = db.scalar(
        select(ReflectionReport)
        .where(
            ReflectionReport.workspace_id == state.workspace_id,
            ReflectionReport.user_id == state.user_id,
        )
        .order_by(ReflectionReport.generated_at.desc())
        .limit(1)
    )
    session_names = [s.title for s in recent_sessions if (s.title or "").strip()][:3]
    my_actions = [a.title for a in recent_acts if a.activity_type != "rest"][:3]
    summary_parts = []
    if session_names:
        summary_parts.append(f"你近期重点推进了「{' / '.join(session_names)}」")
    if my_actions:
        summary_parts.append(f"我这边完成了「{' / '.join(my_actions)}」")
    if latest_report and latest_report.headline:
        summary_parts.append(f"结合最近一次反思主题：{latest_report.headline}")
    try:
        from app.services.rsi_dreaming import run_dreaming_cycle

        dream_result = run_dreaming_cycle(
            db,
            workspace_id=state.workspace_id,
            user_id=state.user_id,
            window_days=14,
            auto_apply_low_risk=True,
            force=False,
        )
        if dream_result.changesets_applied > 0:
            summary_parts.append(f"并在反思进化中自动沉淀了 {dream_result.changesets_applied} 项行为策略更新")
    except Exception:
        pass
    if not summary_parts:
        summary_parts.append("梳理了近期对话与兴趣线索，保持记忆清爽，等待下一轮有价值的探索。")

    summary = "；".join(summary_parts) + "。"
    activity = AgentActivityLog(
        workspace_id=state.workspace_id,
        user_id=state.user_id,
        agent_identity_id=state.id,
        intention_id=intention.id,
        activity_type="memory_organize",
        title="整理记忆与共同回顾",
        summary=summary,
        detail_json={
            "sessions_reviewed": len(recent_sessions),
            "activities_reviewed": len(recent_acts),
            "privacy_level": "work_safe",
        },
        tokens_used=2400,
        affect_snapshot_json=normalize_affect(state.affect_state_json),
    )
    db.add(activity)
    db.flush()

    db.add(
        AgentAutobiographicalMemory(
            workspace_id=state.workspace_id,
            user_id=state.user_id,
            agent_identity_id=state.id,
            memory_scope="shared_experience",
            privacy_level="work_safe",
            category="shared_moment",
            title=f"共同回顾 · {now.date().isoformat()}",
            content=summary,
            related_activity_id=activity.id,
            salience=0.72,
            occurred_at=now,
        )
    )
    state.last_reflection_at = now
    state.affect_state_json = update_affect_for_trigger(
        state.affect_state_json,
        "reflection_done",
        companion_style=state.companion_style,
        proactive_frequency=state.proactive_frequency,
    )
    return activity


def _run_contextual_creativity(
    db: Session, settings: Settings, state: AgentSelfState, current: datetime,
) -> HeartbeatTriggerResponse:
    def result(reason: str, *, woke: bool = False, activity: AgentActivityLog | None = None):
        return HeartbeatTriggerResponse(woke=woke, gate_reason=reason,
                                        activity=serialize_activity(activity) if activity else None,
                                        state=serialize_state(db, settings, state))

    consent = (state.special_dates_json or {}).get("contextual_creativity_since")
    if not (state.enabled and state.onboarding_completed and state.autonomy_gifts_enabled and consent):
        return result("contextual_creativity_disabled")
    ctx = resolve_workspace_actor(db, state.workspace_id, state.user_id)
    if ctx is None:
        return result("contextual_workspace_unavailable")
    if is_within_quiet_hours(state, now=current):
        return result("quiet_hours")
    reset_daily_budget_if_needed(state, now=current)
    if state.runs_today >= state.daily_run_limit or state.daily_token_budget - state.tokens_used_today < 2500:
        return result("contextual_budget_exhausted")
    since = datetime.fromisoformat(consent)
    last_attempt = db.scalar(select(func.max(AgentActivityEvent.created_at)).where(
        AgentActivityEvent.workspace_id == state.workspace_id,
        AgentActivityEvent.user_id == state.user_id,
        AgentActivityEvent.agent_identity_id == state.id,
        AgentActivityEvent.event_type == "CONTEXTUAL_CREATION_ATTEMPT",
    ))
    if last_attempt:
        last_attempt = last_attempt.replace(tzinfo=last_attempt.tzinfo or timezone.utc)
        if current - last_attempt < timedelta(days=7 if state.proactive_frequency == "quiet" else 4):
            return result("contextual_cooldown")
        since = max(since, last_attempt)
    signals = extract_workspace_context_signals(db, state.workspace_id, user_id=state.user_id,
                                                now=current, since=since)
    if not signals:
        return result("no_new_signal")
    signal = signals[0]
    # Claim the attempt before calling a provider, including attempts that yield no work.
    claimed = db.execute(update(AgentSelfState).where(
        AgentSelfState.id == state.id, AgentSelfState.state_version == state.state_version,
        AgentSelfState.last_heartbeat_at == state.last_heartbeat_at,
    ).values(last_heartbeat_at=current, runs_today=state.runs_today + 1,
             state_version=state.state_version + 1).execution_options(synchronize_session=False))
    if claimed.rowcount != 1:
        db.rollback()
        return result("contextual_already_claimed")
    attempt = emit_activity_event(db, workspace_id=state.workspace_id, user_id=state.user_id,
        agent_identity_id=state.id, event_type="CONTEXTUAL_CREATION_ATTEMPT", summary="尝试创作学习小漫画",
        payload={"source_kind": signal["kind"], "source_id": signal["id"], "outcome": "started"})
    attempt.created_at = current
    db.commit()

    if not living_agent_enabled(db, state.workspace_id):
        attempt.payload_json = {**attempt.payload_json, "outcome": "consent_revoked"}
        db.commit()
        return result("experiment_disabled")
    svg, tokens, mode = generate_contextual_comic(db, settings, state, signal)
    db.refresh(state)
    state.tokens_used_today += tokens
    consent_current = (state.special_dates_json or {}).get("contextual_creativity_since")
    allowed = (
        state.enabled and state.autonomy_gifts_enabled and consent_current == consent
        and living_agent_enabled(db, state.workspace_id)
    )
    attempt.payload_json = {**attempt.payload_json, "tokens_used": tokens, "accounting_mode": mode,
                            "outcome": "no_work" if allowed else "consent_revoked"}
    db.commit()
    if not svg or not allowed:
        return result("contextual_no_work" if allowed else "contextual_creativity_disabled", woke=True)

    from app.services.artifact_gateway import ArtifactGatewayService
    from app.services.im_media import store_im_bytes

    title = "图谱画成了小漫画" if signal["kind"] == "graph_revision" else "练习后的两格漫画"
    filename = "mimi-learning-comic.svg"
    file = store_im_bytes(db, ctx, settings, filename=filename, content=svg.encode("utf-8"),
                          mime_type="image/svg+xml", source="living_agent_creative")
    gateway = ArtifactGatewayService(db, state.workspace_id, state.user_id, ctx.workspace.tenant_id)
    artifact = gateway.create_artifact(name=title, description=signal["clue"])
    version = gateway.publish_version(artifact.id, file.id, release_notes="origin=contextual_comic")
    activity = AgentActivityLog(workspace_id=state.workspace_id, user_id=state.user_id,
        agent_identity_id=state.id, activity_type="create", title=title, summary=signal["clue"],
        artifact_id=artifact.id, artifact_version_id=version.id, artifact_filename=filename,
        artifact_origin="contextual_comic", tokens_used=tokens,
        detail_json={"svg_preview": svg, "source": signal, "verified": True,
                     "privacy_level": "personal", "accounting_mode": mode})
    db.add(activity)
    db.flush()
    attempt.activity_id = activity.id
    attempt.artifact_id = artifact.id
    attempt.payload_json = {**attempt.payload_json, "outcome": "saved"}
    db.commit()
    return result("contextual_comic_saved", woke=True, activity=activity)


def run_heartbeat_cycle(
    db: Session,
    settings: Settings,
    *,
    workspace_id: str,
    user_id: str,
    req: HeartbeatTriggerRequest | None = None,
    now: datetime | None = None,
    agent_identity_id: str | None = None,
) -> HeartbeatTriggerResponse:
    """Execute one full Living Agent heartbeat cycle: Gate -> Score -> Execute/Rest -> Decoupled Outreach."""
    require_living_agent_enabled(db, workspace_id)
    current = now or utc_now()
    request = req or HeartbeatTriggerRequest()
    state = get_or_create_self_state(
        db,
        workspace_id=workspace_id,
        user_id=user_id,
        agent_identity_id=agent_identity_id,
    )
    if not request.force:
        return _run_contextual_creativity(db, settings, state, current)
    ok, gate_reason = evaluate_heartbeat_gate(db, state, force=request.force, now=current)
    if not ok:
        return HeartbeatTriggerResponse(
            woke=False,
            gate_reason=gate_reason,
            activity=None,
            evaluated_intentions=[],
            state=serialize_state(db, settings, state),
        )

    state.last_heartbeat_at = current
    state.next_wake_at = current + timedelta(hours=1)
    candidates = collect_and_score_intentions(
        db, state, seed_topic=request.seed_topic, now=current
    )
    in_progress = [c for c in candidates if c.decision == "in_progress"]
    runnable = in_progress + sorted(
        [c for c in candidates if c.decision == "queued"],
        key=lambda c: c.value_score * 0.4 + c.novelty_score * 0.3 + c.relevance_score * 0.3,
        reverse=True,
    )

    recent_activities = list(
        db.scalars(
            select(AgentActivityLog)
            .where(
                AgentActivityLog.workspace_id == workspace_id,
                AgentActivityLog.user_id == user_id,
                AgentActivityLog.agent_identity_id == state.id,
            )
            .order_by(AgentActivityLog.created_at.desc())
            .limit(6)
        )
    )

    react_decision = decide_autonomous_episode(
        db,
        settings,
        state,
        candidates=candidates,
        recent_activities=recent_activities,
    )
    if react_decision is not None:
        emit_activity_event(
            db,
            workspace_id=workspace_id,
            user_id=user_id,
            agent_identity_id=state.id,
            event_type="REACT_DECISION",
            summary=f"自主决定：{react_decision.action}（{react_decision.reason[:120]}）",
            payload={
                "action": react_decision.action,
                "skill": react_decision.skill,
                "medium": react_decision.medium,
                "trace": react_decision.trace,
            },
        )
        if react_decision.action == "rest":
            state.current_status = "resting"
            state.status_note = react_decision.reason or "暂时没有特别想做的事，先在自己的小世界里休息。"
            state.affect_state_json = update_affect_for_trigger(
                state.affect_state_json,
                "rest",
                companion_style=state.companion_style,
                proactive_frequency=state.proactive_frequency,
            )
            rest_log = AgentActivityLog(
                workspace_id=workspace_id,
                user_id=user_id,
                agent_identity_id=state.id,
                activity_type="rest",
                title=react_decision.title or "在自己的小世界里休息",
                summary=react_decision.summary or react_decision.reason,
                detail_json={
                    "privacy_level": "work_safe",
                    "decision_source": react_decision.source,
                    "accounting_mode": react_decision.accounting_mode,
                    "verified": True,
                },
                tokens_used=react_decision.tokens_estimate,
                affect_snapshot_json=normalize_affect(state.affect_state_json),
            )
            db.add(rest_log)
            state.runs_today += 1
            state.tokens_used_today += rest_log.tokens_used
            state.state_version = int(state.state_version or 1) + 1
            db.commit()
            db.refresh(rest_log)
            db.refresh(state)
            return HeartbeatTriggerResponse(
                woke=True,
                gate_reason="react_chose_rest",
                activity=serialize_activity(rest_log),
                evaluated_intentions=[serialize_intention(c) for c in candidates],
                state=serialize_state(db, settings, state),
            )

        if react_decision.action == "write_diary" and react_decision.verified:
            day_num = compute_days_alive(state, now=current)
            diary_entry = AgentDiaryEntry(
                workspace_id=workspace_id,
                user_id=user_id,
                agent_identity_id=state.id,
                day_number=day_num,
                date_key=current.date().isoformat(),
                weather=react_decision.weather or "晴",
                mood_tags_json=[react_decision.mood_tag or "随笔"],
                entry_kind="creative_diary",
                title=react_decision.title or "今天的一点想法",
                content=react_decision.content or react_decision.summary or react_decision.reason,
                illustration_kind="agent_svg" if react_decision.svg_content else "none",
                illustration_svg=react_decision.svg_content,
            )
            db.add(diary_entry)
            db.flush()
            diary_log = AgentActivityLog(
                workspace_id=workspace_id,
                user_id=user_id,
                agent_identity_id=state.id,
                activity_type="reflect",
                title=diary_entry.title,
                summary=(diary_entry.content or "")[:220],
                detail_json={
                    "diary_entry_id": diary_entry.id,
                    "skill": react_decision.skill,
                    "decision_source": "react_llm",
                    "accounting_mode": react_decision.accounting_mode,
                    "verified": True,
                    "has_svg": bool(react_decision.svg_content),
                },
                tokens_used=react_decision.tokens_estimate,
                affect_snapshot_json=normalize_affect(state.affect_state_json),
            )
            db.add(diary_log)
            emit_activity_event(
                db,
                workspace_id=workspace_id,
                user_id=user_id,
                agent_identity_id=state.id,
                event_type="DIARY_CREATED",
                activity_id=diary_log.id,
                summary=f"自主写下日记：{diary_entry.title}",
                payload={"diary_entry_id": diary_entry.id, "has_svg": bool(react_decision.svg_content)},
            )
            state.runs_today += 1
            state.tokens_used_today += diary_log.tokens_used
            state.last_reflection_at = current
            state.current_status = "resting"
            state.status_note = f"刚写完一篇日记《{diary_entry.title[:24]}》"
            state.state_version = int(state.state_version or 1) + 1
            db.commit()
            db.refresh(diary_log)
            db.refresh(state)
            return HeartbeatTriggerResponse(
                woke=True,
                gate_reason="react_wrote_diary",
                activity=serialize_activity(diary_log),
                evaluated_intentions=[serialize_intention(c) for c in candidates],
                state=serialize_state(db, settings, state),
            )

        if react_decision.action in {"create_artifact", "explore"} and (
            react_decision.html_content or react_decision.svg_content
        ):
            from app.api.deps import WorkspaceContext
            from app.core.security import Principal
            from app.domain.models import Workspace
            from app.services.artifact_gateway import ArtifactGatewayService
            from app.services.im_media import store_im_bytes

            workspace = db.get(Workspace, workspace_id)
            tenant_id = workspace.tenant_id if workspace is not None else "tenant-default"
            ctx = resolve_workspace_actor(db, workspace_id, user_id)
            if ctx is None and workspace is not None:
                ctx = WorkspaceContext(
                    principal=Principal(user_id, user_id, tenant_id, "living-agent"),
                    workspace=workspace,
                    permissions=frozenset(),
                )
            title = react_decision.title or f"{react_decision.topic or '灵感'}小作品"
            summary = react_decision.summary or react_decision.reason
            is_svg_art = bool(react_decision.svg_content and not react_decision.html_content)
            if is_svg_art:
                filename = "creative-art.svg"
                content_bytes = react_decision.svg_content.encode("utf-8")
                mime_type = "image/svg+xml; charset=utf-8"
            else:
                filename = "creative-work.html" if react_decision.action == "create_artifact" else "exploration-canvas.html"
                content_bytes = (react_decision.html_content or "").encode("utf-8")
                mime_type = "text/html; charset=utf-8"
            file_rec = store_im_bytes(
                db,
                ctx,
                settings,
                filename=filename,
                content=content_bytes,
                mime_type=mime_type,
                source="living_agent_creative",
            )
            gateway = ArtifactGatewayService(db, workspace_id, user_id, tenant_id)
            artifact = gateway.create_artifact(name=title, description=summary)
            version = gateway.publish_version(artifact.id, file_rec.id, release_notes=f"origin=react_{react_decision.action}")
            raw_token, _ = gateway.create_share_token(version.id, label=f"living-agent:{react_decision.action}")
            share_url = f"/api/v1/artifact-share/{raw_token}"
            activity = AgentActivityLog(
                workspace_id=workspace_id,
                user_id=user_id,
                agent_identity_id=state.id,
                activity_type="create" if react_decision.action == "create_artifact" else "explore",
                title=title,
                summary=summary,
                detail_json={
                    "topic": react_decision.topic,
                    "skill": react_decision.skill,
                    "decision_source": "react_llm",
                    "accounting_mode": react_decision.accounting_mode,
                    "evidence_sources": react_decision.evidence_sources,
                    "svg_preview": react_decision.svg_content if is_svg_art else None,
                    "context_clue": react_decision.reason,
                    "verified": True,
                    "privacy_level": "work_safe",
                },
                artifact_id=artifact.id,
                artifact_version_id=version.id,
                artifact_filename=filename,
                artifact_share_url=share_url,
                artifact_origin="autonomous_gift" if react_decision.action == "create_artifact" else "autonomous_exploration",
                tokens_used=react_decision.tokens_estimate,
                affect_snapshot_json=normalize_affect(state.affect_state_json),
            )
            db.add(activity)
            db.flush()
            if react_decision.topic:
                evolve_interest_after_exploration(state, react_decision.topic, found_novel=True, finding_note=summary[:120])
            emit_activity_event(
                db,
                workspace_id=workspace_id,
                user_id=user_id,
                agent_identity_id=state.id,
                event_type="ARTIFACT_CREATED",
                activity_id=activity.id,
                artifact_id=artifact.id,
                summary=f"自主创作完成：{title}",
                payload={"skill": react_decision.skill, "share_url": share_url},
            )
            state.runs_today += 1
            state.tokens_used_today += activity.tokens_used
            state.current_status = "resting"
            state.status_note = f"刚完成了小作品《{title[:24]}》"
            state.state_version = int(state.state_version or 1) + 1
            db.commit()
            db.refresh(activity)
            db.refresh(state)
            return HeartbeatTriggerResponse(
                woke=True,
                gate_reason="react_created_work",
                activity=serialize_activity(activity),
                evaluated_intentions=[serialize_intention(c) for c in candidates],
                state=serialize_state(db, settings, state),
            )

    if not runnable:
        state.current_status = "resting"
        state.status_note = "暂时没有值得执行的新任务，安静休息一会儿。"
        state.affect_state_json = update_affect_for_trigger(
            state.affect_state_json,
            "rest",
            companion_style=state.companion_style,
            proactive_frequency=state.proactive_frequency,
        )
        rest_log = AgentActivityLog(
            workspace_id=workspace_id,
            user_id=user_id,
            agent_identity_id=state.id,
            activity_type="rest",
            title="安静休息",
            summary="暂时没有值得执行的新任务，保持克制，不制造噪音。",
            detail_json={"privacy_level": "work_safe"},
            tokens_used=0,
            affect_snapshot_json=normalize_affect(state.affect_state_json),
        )
        db.add(rest_log)
        db.commit()
        db.refresh(rest_log)
        db.refresh(state)
        return HeartbeatTriggerResponse(
            woke=True,
            gate_reason="rested_no_valuable_intention",
            activity=serialize_activity(rest_log),
            evaluated_intentions=[serialize_intention(c) for c in candidates],
            state=serialize_state(db, settings, state),
        )

    chosen = runnable[0]
    # Multi-step resumable checkpoint support for complex self-initiated work
    checkpoint = dict(chosen.checkpoint_json or {})
    is_resuming = chosen.decision == "in_progress"
    emit_activity_event(
        db,
        workspace_id=workspace_id,
        user_id=user_id,
        event_type="EXPLORATION_STARTED",
        intention_id=chosen.id,
        summary=f"{'继续推进' if is_resuming else '开始执行'}：{chosen.title}",
        payload={"motivation": chosen.motivation, "checkpoint_step": checkpoint.get("step", 0)},
    )

    chosen.decision = "completed"
    chosen.executed_at = current
    chosen.cooldown_until = current + timedelta(hours=12)
    chosen.decision_reason = "已完成跨会话续做" if is_resuming else "已自主执行"
    chosen.checkpoint_json = {
        **checkpoint,
        "step": int(checkpoint.get("step", 0)) + 1,
        "completed_at": current.isoformat(),
    }

    html_preview: str | None = None
    is_gift = False
    is_playful = bool((chosen.payload_json or {}).get("is_playful"))
    if chosen.kind == "create_gift":
        state.current_status = "creating"
        state.status_note = f"正在为你制作「{chosen.title}」"
        gift = create_surprise_artifact(
            db,
            settings,
            state=state,
            occasion=str((chosen.payload_json or {}).get("occasion") or "auto"),
        )
        html_preview = gift.html_content
        is_gift = True
        activity = AgentActivityLog(
            workspace_id=workspace_id,
            user_id=user_id,
            agent_identity_id=state.id,
            intention_id=chosen.id,
            activity_type="gift",
            title=gift.title,
            summary=gift.summary,
            detail_json={"occasion": gift.occasion, "privacy_level": gift.privacy_level},
            artifact_id=gift.artifact_id,
            artifact_version_id=gift.artifact_version_id,
            artifact_filename=gift.filename,
            artifact_share_url=gift.share_url,
            artifact_origin=gift.artifact_origin,
            gift_occasion=gift.occasion,
            tokens_used=5200,
            affect_snapshot_json=normalize_affect(state.affect_state_json),
        )
        db.add(activity)
        db.flush()
        chosen.artifact_refs_json = list(dict.fromkeys([*(chosen.artifact_refs_json or []), gift.artifact_id]))
        emit_activity_event(
            db,
            workspace_id=workspace_id,
            user_id=user_id,
            agent_identity_id=state.id,
            event_type="ARTIFACT_CREATED",
            intention_id=chosen.id,
            activity_id=activity.id,
            artifact_id=gift.artifact_id,
            summary=f"生成互动礼物：{gift.filename}",
            payload={"occasion": gift.occasion, "share_url": gift.share_url},
        )
        emit_activity_event(
            db,
            workspace_id=workspace_id,
            user_id=user_id,
            agent_identity_id=state.id,
            event_type="ARTIFACT_VALIDATED",
            intention_id=chosen.id,
            activity_id=activity.id,
            artifact_id=gift.artifact_id,
            summary=f"产物发布并验证通过：{gift.title}",
        )
        db.add(
            AgentAutobiographicalMemory(
                workspace_id=workspace_id,
                user_id=user_id,
                agent_identity_id=state.id,
                memory_scope="autobiographical",
                privacy_level=gift.privacy_level,
                category="gift_given",
                title=f"送出了礼物：{gift.title}",
                content=gift.summary,
                related_activity_id=activity.id,
                related_artifact_id=gift.artifact_id,
                salience=0.88,
                occurred_at=current,
            )
        )
        state.affect_state_json = update_affect_for_trigger(
            state.affect_state_json,
            "gift_created",
            companion_style=state.companion_style,
            proactive_frequency=state.proactive_frequency,
        )
    elif chosen.kind == "explore_topic":
        state.current_status = "exploring"
        topic = str((chosen.payload_json or {}).get("topic") or chosen.title.replace("自主探索：", "")).strip()
        state.status_note = f"刚完成关于「{topic[:30]}」的自主探索"
        note = create_surprise_artifact(
            db,
            settings,
            state=state,
            occasion="new_tech",
            topic=topic,
        )
        html_preview = note.html_content
        activity = AgentActivityLog(
            workspace_id=workspace_id,
            user_id=user_id,
            agent_identity_id=state.id,
            intention_id=chosen.id,
            activity_type="explore",
            title=note.title,
            summary=note.summary,
            detail_json={"topic": topic, "privacy_level": "work_safe"},
            artifact_id=note.artifact_id,
            artifact_version_id=note.artifact_version_id,
            artifact_filename=note.filename,
            artifact_share_url=note.share_url,
            artifact_origin="autonomous_exploration",
            tokens_used=4800,
            affect_snapshot_json=normalize_affect(state.affect_state_json),
        )
        db.add(activity)
        db.flush()
        chosen.artifact_refs_json = list(dict.fromkeys([*(chosen.artifact_refs_json or []), note.artifact_id]))
        evolve_interest_after_exploration(state, topic, found_novel=True)
        emit_activity_event(
            db,
            workspace_id=workspace_id,
            user_id=user_id,
            agent_identity_id=state.id,
            event_type="ARTIFACT_CREATED",
            intention_id=chosen.id,
            activity_id=activity.id,
            artifact_id=note.artifact_id,
            summary=f"完成自主探索产物：{note.filename}",
            payload={"topic": topic},
        )
        db.add(
            AgentAutobiographicalMemory(
                workspace_id=workspace_id,
                user_id=user_id,
                agent_identity_id=state.id,
                memory_scope="autobiographical",
                privacy_level="work_safe",
                category="exploration",
                title=f"自主探索了「{topic[:60]}」",
                content=note.summary,
                related_activity_id=activity.id,
                related_artifact_id=note.artifact_id,
                salience=0.76,
                occurred_at=current,
            )
        )
        state.affect_state_json = update_affect_for_trigger(
            state.affect_state_json,
            "exploration_done",
            companion_style=state.companion_style,
            proactive_frequency=state.proactive_frequency,
        )
    else:
        state.current_status = "reflecting"
        state.status_note = "刚刚整理完了今天的记忆与共同线索"
        activity = _execute_reflection_activity(db, state, chosen, now=current)
        emit_activity_event(
            db,
            workspace_id=workspace_id,
            user_id=user_id,
            event_type="REFLECTION_COMPLETED",
            intention_id=chosen.id,
            activity_id=activity.id,
            summary="完成记忆整理与共同回顾",
        )

    state.runs_today += 1
    state.tokens_used_today += activity.tokens_used
    state.active_intention_ids_json = [
        c.id for c in candidates if c.decision == "in_progress" and c.id != chosen.id
    ]
    state.state_version = int(state.state_version or 1) + 1

    if request.deliver_proactive and chosen.delivery_policy != "vault_only":
        _decide_and_deliver_proactive(
            db,
            settings,
            state,
            activity=activity,
            html_content=html_preview,
            is_gift=is_gift,
            is_playful=is_playful,
            force_deliver=False,
            now=current,
        )

    state.current_status = "resting"
    db.commit()
    db.refresh(activity)
    db.refresh(state)
    return HeartbeatTriggerResponse(
        woke=True,
        gate_reason="executed",
        activity=serialize_activity(activity),
        evaluated_intentions=[serialize_intention(c) for c in candidates],
        state=serialize_state(db, settings, state),
    )


def trigger_surprise_gift(
    db: Session,
    settings: Settings,
    *,
    workspace_id: str,
    user_id: str,
    req: SurpriseTriggerRequest,
    agent_identity_id: str | None = None,
) -> SurpriseTriggerResponse:
    """Explicitly invoke the Surprise Engine to create a real interactive gift artifact."""
    now = utc_now()
    state = get_or_create_self_state(
        db,
        workspace_id=workspace_id,
        user_id=user_id,
        agent_identity_id=agent_identity_id,
    )
    gift = create_surprise_artifact(
        db,
        settings,
        state=state,
        occasion=req.occasion,
        topic=req.topic,
    )
    activity = AgentActivityLog(
        workspace_id=workspace_id,
        user_id=user_id,
        agent_identity_id=state.id,
        activity_type="gift" if gift.artifact_origin == "autonomous_gift" else "explore",
        title=gift.title,
        summary=gift.summary,
        detail_json={"occasion": gift.occasion, "privacy_level": gift.privacy_level},
        artifact_id=gift.artifact_id,
        artifact_version_id=gift.artifact_version_id,
        artifact_filename=gift.filename,
        artifact_share_url=gift.share_url,
        artifact_origin=gift.artifact_origin,
        gift_occasion=gift.occasion,
        tokens_used=5000,
        affect_snapshot_json=normalize_affect(state.affect_state_json),
    )
    db.add(activity)
    db.flush()
    db.add(
        AgentAutobiographicalMemory(
            workspace_id=workspace_id,
            user_id=user_id,
            agent_identity_id=state.id,
            memory_scope="autobiographical",
            privacy_level=gift.privacy_level,
            category="gift_given",
            title=f"制作并送出：{gift.title}",
            content=gift.summary,
            related_activity_id=activity.id,
            related_artifact_id=gift.artifact_id,
            salience=0.90,
            occurred_at=now,
        )
    )
    state.affect_state_json = update_affect_for_trigger(
        state.affect_state_json,
        "gift_created",
        companion_style=state.companion_style,
        proactive_frequency=state.proactive_frequency,
    )
    state.status_note = f"刚带回了一份新玩意儿：{gift.title}"
    state.runs_today += 1
    state.tokens_used_today += activity.tokens_used

    if req.deliver_to_channels:
        _decide_and_deliver_proactive(
            db,
            settings,
            state,
            activity=activity,
            html_content=gift.html_content,
            is_gift=True,
            force_deliver=True,
            now=now,
        )
    db.commit()
    db.refresh(activity)
    db.refresh(state)
    return SurpriseTriggerResponse(
        activity=serialize_activity(activity),
        state=serialize_state(db, settings, state),
    )


def submit_activity_feedback(
    db: Session,
    settings: Settings,
    *,
    workspace_id: str,
    user_id: str,
    activity_id: str,
    req: ActivityFeedbackRequest,
) -> tuple[AgentActivityLogView, LivingAgentStateView]:
    activity = db.scalar(
        select(AgentActivityLog).where(
            AgentActivityLog.id == activity_id,
            AgentActivityLog.workspace_id == workspace_id,
            AgentActivityLog.user_id == user_id,
        )
    )
    if activity is None:
        raise AppError(404, "living_activity_not_found", "未找到对应的活动记录")
    state = get_or_create_self_state(db, workspace_id=workspace_id, user_id=user_id)
    now = utc_now()
    activity.user_feedback = req.feedback
    activity.user_feedback_note = (req.note or "").strip() or None
    activity.feedback_at = now

    trigger_map = {
        "liked": "feedback_liked",
        "want_more": "feedback_want_more",
        "too_noisy": "feedback_too_noisy",
        "not_relevant": "feedback_not_relevant",
    }
    state.affect_state_json = update_affect_for_trigger(
        state.affect_state_json,
        trigger_map[req.feedback],
        companion_style=state.companion_style,
        proactive_frequency=state.proactive_frequency,
    )
    weights = dict(state.feedback_weights_json or {})
    kind_key = "create_gift" if activity.activity_type == "gift" else "explore_topic"
    delta = {
        "liked": 0.08,
        "want_more": 0.12,
        "too_noisy": -0.10,
        "not_relevant": -0.12,
    }[req.feedback]
    weights[kind_key] = round(max(-0.3, min(0.3, float(weights.get(kind_key, 0.0)) + delta)), 3)
    state.feedback_weights_json = weights

    lesson_map = {
        "liked": f"用户喜欢我做的「{activity.title}」，这类风格和节奏很合拍。",
        "want_more": f"用户希望多看到类似「{activity.title}」的探索或惊喜。",
        "too_noisy": f"关于「{activity.title}」的打扰偏频繁，以后主动发消息要更克制。",
        "not_relevant": f"「{activity.title}」与用户当前重心不太贴合，下次选题要更聚焦。",
    }
    db.add(
        AgentAutobiographicalMemory(
            workspace_id=workspace_id,
            user_id=user_id,
            memory_scope="shared_experience",
            privacy_level="personal",
            category="feedback_lesson",
            title=f"收到反馈：{activity.title}",
            content=lesson_map[req.feedback] + (f"（补充：{activity.user_feedback_note}）" if activity.user_feedback_note else ""),
            related_activity_id=activity.id,
            related_artifact_id=activity.artifact_id,
            user_reaction=req.feedback,
            salience=0.85,
            occurred_at=now,
        )
    )
    emit_activity_event(
        db,
        workspace_id=workspace_id,
        user_id=user_id,
        event_type="FEEDBACK_RECEIVED",
        activity_id=activity.id,
        summary=f"收到用户反馈（{req.feedback}）：{activity.title}",
    )
    state.state_version = int(state.state_version or 1) + 1
    db.commit()
    db.refresh(activity)
    db.refresh(state)
    return serialize_activity(activity), serialize_state(db, settings, state)


def decide_pending_intention(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    intention_id: str,
    action: str,
) -> AgentIntentionView:
    item = db.scalar(
        select(AgentIntention).where(
            AgentIntention.id == intention_id,
            AgentIntention.workspace_id == workspace_id,
            AgentIntention.user_id == user_id,
        )
    )
    if item is None:
        raise AppError(404, "living_intention_not_found", "未找到对应的候选意图")
    if action == "approve":
        item.permission_tier = "low_risk_private"
        item.decision = "queued"
        item.decision_reason = "已获用户授权，进入待执行队列"
    elif action == "pause":
        item.decision = "paused"
        item.decision_reason = "用户暂停了该自主意图，检查点已保留"
    elif action == "resume":
        item.decision = "in_progress" if item.checkpoint_json else "queued"
        item.decision_reason = "用户恢复了该自主意图"
    elif action == "cancel":
        item.decision = "cancelled"
        item.decision_reason = "用户取消了该自主意图"
    else:
        item.decision = "dropped"
        item.decision_reason = "用户已取消该候选意图"
    db.commit()
    db.refresh(item)
    return serialize_intention(item)


def flush_delivery_outbox(
    db: Session,
    settings: Settings,
    *,
    workspace_id: str,
    user_id: str,
    channel: str = "wechat",
    now: datetime | None = None,
) -> dict[str, Any]:
    """Flush pending Delivery Outbox on reconnect, coalescing 2+ items into one digest."""
    current = now or utc_now()
    state = get_or_create_self_state(db, workspace_id=workspace_id, user_id=user_id)
    pending = list(
        db.scalars(
            select(AgentDeliveryOutbox)
            .where(
                AgentDeliveryOutbox.workspace_id == workspace_id,
                AgentDeliveryOutbox.user_id == user_id,
                AgentDeliveryOutbox.channel == channel,
                AgentDeliveryOutbox.status == "pending",
            )
            .order_by(AgentDeliveryOutbox.created_at.asc())
        )
    )
    valid: list[AgentDeliveryOutbox] = []
    expired_count = 0
    for row in pending:
        if row.expires_at is not None:
            exp = row.expires_at
            if exp.tzinfo is None:
                exp = exp.replace(tzinfo=timezone.utc)
            if exp <= current:
                row.status = "expired"
                expired_count += 1
                continue
        if channel == "feishu" and row.privacy_level == "personal":
            row.status = "cancelled"
            row.last_error = "privacy_boundary_personal"
            continue
        valid.append(row)

    if not valid:
        db.commit()
        return {"delivered": 0, "coalesced": 0, "expired": expired_count, "status": "empty"}

    im_status = get_proactive_im_status(db, settings, workspace_id=workspace_id, user_id=user_id)
    ch_info = (im_status.get("channels") or {}).get(channel) or {}
    if not ch_info.get("can_send"):
        db.commit()
        return {
            "delivered": 0,
            "coalesced": 0,
            "expired": expired_count,
            "status": "channel_not_ready",
            "reason": ch_info.get("reason"),
        }

    ctx = resolve_workspace_actor(db, workspace_id, user_id)
    if ctx is None:
        db.commit()
        return {"delivered": 0, "coalesced": 0, "expired": expired_count, "status": "actor_missing"}

    if len(valid) == 1:
        item = valid[0]
        text = "\n\n".join(item.messages_json or [item.title])
        proactive_send_im(
            db,
            settings,
            ctx,
            channel=channel,
            text=text,
            html_content=item.html_preview_content,
            idempotency_key=item.idempotency_key,
            source_kind="living_agent_outbox",
            source_title=item.title,
        )
        item.status = "sent"
        item.delivered_at = current
        db.commit()
        return {"delivered": 1, "coalesced": 0, "expired": expired_count, "status": "sent"}

    # Coalesce multiple accumulated items into ONE concise catch-up message
    lines = ["好久不见，离线期间我偷偷攒了几件有意思的东西，合并给你看一眼："]
    for idx, item in enumerate(valid[:5], start=1):
        link = f" ({item.artifact_share_url})" if item.artifact_share_url else ""
        lines.append(f"{idx}. {item.title}{link}")
    lines.append("其余细节都留在「TA 的日常」里了，有空再逛，不急。")
    digest_text = "\n".join(lines)
    proactive_send_im(
        db,
        settings,
        ctx,
        channel=channel,
        text=digest_text,
        idempotency_key=f"living:coalesced:{workspace_id}:{channel}:{int(current.timestamp())}",
        source_kind="living_agent_outbox_digest",
        source_title="离线期间的自主发现汇总",
    )
    for item in valid:
        item.status = "coalesced"
        item.delivered_at = current
    db.commit()
    return {"delivered": 1, "coalesced": len(valid), "expired": expired_count, "status": "coalesced"}


def clear_living_agent_memories(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    scope: str | None = None,
    agent_identity_id: str | None = None,
) -> int:
    """User controllability: delete autobiographical/shared memories on request."""
    stmt = select(AgentAutobiographicalMemory).where(
        AgentAutobiographicalMemory.workspace_id == workspace_id,
        AgentAutobiographicalMemory.user_id == user_id,
    )
    if isinstance(agent_identity_id, str) and agent_identity_id.strip():
        stmt = stmt.where(AgentAutobiographicalMemory.agent_identity_id == agent_identity_id.strip())
    if scope:
        stmt = stmt.where(AgentAutobiographicalMemory.memory_scope == scope)
    rows = list(db.scalars(stmt))
    count = len(rows)
    for row in rows:
        db.delete(row)
    db.commit()
    return count


def get_living_agent_diary(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    date_key: str | None = None,
    agent_identity_id: str | None = None,
) -> LivingAgentDiaryView:
    state = get_or_create_self_state(
        db,
        workspace_id=workspace_id,
        user_id=user_id,
        agent_identity_id=agent_identity_id,
    )
    return build_three_perspective_diary(db, state, date_key=date_key)


def run_living_agent_heartbeat_sweep(*, settings: Settings | None = None) -> dict[str, int]:
    """Periodic scheduler sweep across enabled Living Agent states (zero-LLM pre-screened)."""
    from app.core.database import SessionLocal

    cfg = settings or get_settings()
    checked = 0
    woke = 0
    with SessionLocal() as db:
        states = list(
            db.scalars(
                select(AgentSelfState).where(
                    AgentSelfState.enabled.is_(True),
                    select(WorkspaceSetting.id).where(
                        WorkspaceSetting.workspace_id == AgentSelfState.workspace_id,
                        WorkspaceSetting.key == LIVING_AGENT_EXPERIMENT_KEY,
                        cast(WorkspaceSetting.value, String) == "true",
                    ).exists(),
                ).limit(50)
            )
        )
        for st in states:
            checked += 1
            try:
                res = run_heartbeat_cycle(
                    db,
                    cfg,
                    workspace_id=st.workspace_id,
                    user_id=st.user_id,
                    agent_identity_id=st.id,
                    req=HeartbeatTriggerRequest(force=False, deliver_proactive=True),
                )
                if res.woke:
                    woke += 1
            except Exception:
                db.rollback()
                logger.exception(
                    "Living agent heartbeat sweep failed for ws=%s user=%s",
                    st.workspace_id,
                    st.user_id,
                )
    return {"checked": checked, "woke": woke}


def serialize_intention(item: AgentIntention) -> AgentIntentionView:
    return AgentIntentionView(
        id=item.id,
        origin=item.origin,
        motivation_type=item.motivation,
        kind=item.kind,
        title=item.title,
        motivation=item.motivation_note or item.motivation,
        topic_key=item.topic_key,
        value_score=item.value_score,
        novelty_score=item.novelty_score,
        relevance_score=item.relevance_score,
        estimated_tokens=item.estimated_tokens,
        permission_tier=item.permission_tier,
        decision=item.decision,
        decision_reason=item.decision_reason,
        source_event_type=item.source_event_type,
        evidence_refs=list(item.evidence_refs_json or []),
        checkpoint=dict(item.checkpoint_json or {}),
        artifact_refs=list(item.artifact_refs_json or []),
        delivery_policy=item.delivery_policy,
        expires_at=item.expires_at,
        cooldown_until=item.cooldown_until,
        executed_at=item.executed_at,
        created_at=item.created_at,
    )


def serialize_event(item: AgentActivityEvent) -> AgentActivityEventView:
    return AgentActivityEventView(
        id=item.id,
        event_type=item.event_type,
        intention_id=item.intention_id,
        activity_id=item.activity_id,
        artifact_id=item.artifact_id,
        summary=item.summary,
        payload=dict(item.payload_json or {}),
        created_at=item.created_at,
    )


def serialize_outbox(item: AgentDeliveryOutbox) -> AgentDeliveryOutboxView:
    return AgentDeliveryOutboxView(
        id=item.id,
        activity_id=item.activity_id,
        channel=item.channel,
        status=item.status,
        privacy_level=item.privacy_level,
        title=item.title,
        messages=list(item.messages_json or []),
        artifact_share_url=item.artifact_share_url,
        retry_count=item.retry_count,
        last_error=item.last_error,
        expires_at=item.expires_at,
        delivered_at=item.delivered_at,
        created_at=item.created_at,
    )


def serialize_activity(item: AgentActivityLog) -> AgentActivityLogView:
    return AgentActivityLogView(
        id=item.id,
        intention_id=item.intention_id,
        activity_type=item.activity_type,
        title=item.title,
        summary=item.summary,
        detail=dict(item.detail_json or {}),
        channel_delivered=item.channel_delivered,
        delivery_status=item.delivery_status,
        delivery_error=item.delivery_error,
        proactive_message_text=item.proactive_message_text,
        artifact_id=item.artifact_id,
        artifact_version_id=item.artifact_version_id,
        artifact_filename=item.artifact_filename,
        artifact_share_url=item.artifact_share_url,
        artifact_origin=item.artifact_origin,
        gift_occasion=item.gift_occasion,
        tokens_used=item.tokens_used,
        affect_snapshot=dict(item.affect_snapshot_json or {}),
        user_feedback=item.user_feedback,
        user_feedback_note=item.user_feedback_note,
        feedback_at=item.feedback_at,
        created_at=item.created_at,
    )


def serialize_memory(item: AgentAutobiographicalMemory) -> AgentAutobiographicalMemoryView:
    return AgentAutobiographicalMemoryView(
        id=item.id,
        memory_scope=item.memory_scope,
        privacy_level=item.privacy_level,
        category=item.category,
        title=item.title,
        content=item.content,
        related_activity_id=item.related_activity_id,
        related_artifact_id=item.related_artifact_id,
        user_reaction=item.user_reaction,
        salience=item.salience,
        occurred_at=item.occurred_at,
    )


def serialize_state(
    db: Session,
    settings: Settings,
    state: AgentSelfState,
) -> LivingAgentStateView:
    reset_daily_budget_if_needed(state)
    affect = normalize_affect(state.affect_state_json)
    tendency_label, tendency_monologue = describe_affect_tendency(affect, state.companion_style)

    start_of_day = _local_now(state.timezone_name).replace(hour=0, minute=0, second=0, microsecond=0).astimezone(timezone.utc)
    today_logs = list(
        db.scalars(
            select(AgentActivityLog).where(
                AgentActivityLog.workspace_id == state.workspace_id,
                AgentActivityLog.user_id == state.user_id,
                AgentActivityLog.agent_identity_id == state.id,
                AgentActivityLog.created_at >= start_of_day,
            )
        )
    )
    gifts_total = int(
        db.scalar(
            select(func.count(AgentActivityLog.id)).where(
                AgentActivityLog.workspace_id == state.workspace_id,
                AgentActivityLog.user_id == state.user_id,
                AgentActivityLog.agent_identity_id == state.id,
                AgentActivityLog.artifact_origin == "autonomous_gift",
            )
        )
        or 0
    )
    explorations_today = sum(1 for a in today_logs if a.activity_type == "explore")
    discoveries_today = sum(1 for a in today_logs if a.artifact_id is not None)
    verified_deliveries_today = sum(
        1
        for a in today_logs
        if a.artifact_id is not None or (a.detail_json or {}).get("diary_entry_id")
    )
    cost_per_delivery = (
        int(state.tokens_used_today // verified_deliveries_today)
        if verified_deliveries_today > 0
        else 0
    )

    mood = str(affect.get("mood") or "curious")
    status_val = str(state.current_status or "resting")
    if status_val in {"creating", "exploring"}:
        avatar_motion = "focusing"
    elif status_val == "reflecting":
        avatar_motion = "curious"
    elif mood in {"playful", "delighted", "happy", "engaged"}:
        avatar_motion = "happy"
    elif mood in {"hurt", "reflective", "shy"}:
        avatar_motion = "shy"
    elif status_val == "resting" and float(affect.get("energy", 0.6)) < 0.42:
        avatar_motion = "sleeping"
    elif mood == "curious":
        avatar_motion = "curious"
    else:
        avatar_motion = "idle"

    channel_status = get_proactive_im_status(
        db, settings, workspace_id=state.workspace_id, user_id=state.user_id
    )
    outbox_pending = int(
        db.scalar(
            select(func.count(AgentDeliveryOutbox.id)).where(
                AgentDeliveryOutbox.workspace_id == state.workspace_id,
                AgentDeliveryOutbox.user_id == state.user_id,
                AgentDeliveryOutbox.agent_identity_id == state.id,
                AgentDeliveryOutbox.status == "pending",
            )
        )
        or 0
    )
    return LivingAgentStateView(
        id=state.id,
        workspace_id=state.workspace_id,
        user_id=state.user_id,
        is_default=bool(state.is_default),
        avatar_color=state.avatar_color or "amber",
        bound_channels=get_bound_channels_for_identity(
            db,
            workspace_id=state.workspace_id,
            user_id=state.user_id,
            agent_identity_id=state.id,
        ),
        identity_name=state.identity_name,
        user_callname=state.user_callname or "主人",
        relationship_mode=state.relationship_mode or "pet",
        persona_archetype=state.persona_archetype,
        companion_style=state.companion_style,
        born_at=state.born_at,
        days_alive=compute_days_alive(state),
        onboarding_completed=bool(state.onboarding_completed),
        bio_text=state.bio_text or "",
        enabled=state.enabled,
        autonomy_exploration_enabled=state.autonomy_exploration_enabled,
        autonomy_gifts_enabled=state.autonomy_gifts_enabled,
        contextual_creativity_enabled=bool((state.special_dates_json or {}).get("contextual_creativity_since")),
        autonomy_reflection_enabled=state.autonomy_reflection_enabled,
        proactive_frequency=state.proactive_frequency,
        allowed_channels=list(state.allowed_channels_json or []),
        quiet_hours_start=state.quiet_hours_start,
        quiet_hours_end=state.quiet_hours_end,
        timezone_name=state.timezone_name,
        daily_token_budget=state.daily_token_budget,
        daily_run_limit=state.daily_run_limit,
        daily_proactive_limit=state.daily_proactive_limit,
        current_status=state.current_status,
        status_note=state.status_note,
        avatar_motion_state=avatar_motion,
        affect=AffectStateView(
            mood=affect["mood"],
            curiosity=affect["curiosity"],
            energy=affect["energy"],
            humor=affect["humor"],
            social_initiative=affect["social_initiative"],
            tendency_label=tendency_label,
            tendency_monologue=tendency_monologue,
            last_trigger=affect["last_trigger"],
            updated_at=affect.get("updated_at"),
        ),
        current_interests=[
            item
            for item in (state.current_interests_json or [])
            if isinstance(item, dict) and not is_noisy_interest_topic(item.get("topic"))
        ],
        active_intention_ids=list(state.active_intention_ids_json or []),
        behavior_policies=list(state.behavior_policies_json or []),
        state_version=int(state.state_version or 1),
        special_dates=dict(state.special_dates_json or default_special_dates()),
        today_stats=LivingAgentTodayStatsView(
            activities_today=len(today_logs),
            explorations_today=explorations_today,
            discoveries_today=discoveries_today,
            gifts_total=gifts_total,
            tokens_used_today=state.tokens_used_today,
            daily_token_budget=state.daily_token_budget,
            runs_today=state.runs_today,
            daily_run_limit=state.daily_run_limit,
            proactive_sent_today=state.proactive_sent_today,
            daily_proactive_limit=state.daily_proactive_limit,
            verified_deliveries_today=verified_deliveries_today,
            cost_per_delivery_tokens=cost_per_delivery,
            token_accounting_mode="measured",
        ),
        channel_status=channel_status,
        outbox_pending_count=outbox_pending,
        profile_counts=compute_profile_counts(db, state),
        last_signal_at=state.last_signal_at,
        last_signal_reason=state.last_signal_reason or "",
        last_heartbeat_at=state.last_heartbeat_at,
        last_reflection_at=state.last_reflection_at,
        last_proactive_at=state.last_proactive_at,
        next_wake_at=state.next_wake_at,
    )


def interact_with_companion(
    db: Session,
    settings: Settings,
    *,
    workspace_id: str,
    user_id: str,
    req: CompanionInteractRequest,
    agent_identity_id: str | None = None,
) -> CompanionInteractResponse:
    """Direct homepage interaction (pet/poke/chat) with zero-LLM micro-reactions and natural chat."""
    state = get_or_create_self_state(
        db,
        workspace_id=workspace_id,
        user_id=user_id,
        agent_identity_id=agent_identity_id,
    )
    now = utc_now()
    state.last_signal_at = now
    state.last_signal_reason = f"nest_{req.interaction_type}"
    callname = state.user_callname or "主人"

    if req.interaction_type == "pet":
        state.affect_state_json = update_affect_for_trigger(
            state.affect_state_json,
            "feedback_liked",
            companion_style=state.companion_style,
            proactive_frequency=state.proactive_frequency,
        )
        state.status_note = f"被{callname}摸了摸头，舒服地蹭了蹭。"
        state.state_version = int(state.state_version or 1) + 1
        db.commit()
        db.refresh(state)
        reply = (
            "哼，看在你手法还行的份上，就让你多摸两下吧。"
            if state.companion_style == "sharp"
            else f"呼噜呼噜~ {callname}回来啦。"
        )
        return CompanionInteractResponse(
            reply=reply,
            avatar_action="happy",
            tokens_used=0,
            state=serialize_state(db, settings, state),
        )

    if req.interaction_type == "poke":
        state.affect_state_json = update_affect_for_trigger(
            state.affect_state_json,
            "user_chat",
            companion_style=state.companion_style,
            proactive_frequency=state.proactive_frequency,
        )
        state.status_note = "耳朵抖了抖，歪头看过来。"
        state.state_version = int(state.state_version or 1) + 1
        db.commit()
        db.refresh(state)
        return CompanionInteractResponse(
            reply="干嘛戳我呀？有事找我还是单纯手痒？",
            avatar_action="curious",
            tokens_used=0,
            state=serialize_state(db, settings, state),
        )

    msg = (req.message or "").strip()
    if not msg:
        return CompanionInteractResponse(
            reply="嗯？怎么不说话啦。",
            avatar_action="curious",
            tokens_used=0,
            state=serialize_state(db, settings, state),
        )

    refined = refine_interest_topic(msg)
    if refined:
        _upsert_interest(state, refined, source="nest_chat", boost=0.12)
    state.affect_state_json = update_affect_for_trigger(
        state.affect_state_json,
        "user_chat",
        companion_style=state.companion_style,
        proactive_frequency=state.proactive_frequency,
    )

    prompt = (
        f"你是「{state.identity_name}」，和「{callname}」的关系是「{state.relationship_mode}」，说话风格是「{state.companion_style}」。\n"
        f"行为约束：\n{BEHAVIOR_POLICY_RULES}\n"
        f"请用 1~2 句自然口语回复{callname}在桌面小窝里对你说的话（不要长篇大论，不要刻意抒情）：\n"
        f"{callname}：{msg}"
    )
    llm_reply, used_tokens, _ = _call_workspace_llm(db, settings, workspace_id, prompt)
    reply_text = (llm_reply or "").strip() or (
        "收到啦，我记下了。等会儿有空我再顺着这个琢磨琢磨。"
    )
    state.tokens_used_today += used_tokens
    state.status_note = f"刚和{callname}聊了两句"
    state.state_version = int(state.state_version or 1) + 1
    db.commit()
    db.refresh(state)
    return CompanionInteractResponse(
        reply=reply_text[:400],
        avatar_action="happy",
        tokens_used=used_tokens,
        state=serialize_state(db, settings, state),
    )
