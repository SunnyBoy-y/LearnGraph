from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.domain.living_agent_models import (
    AgentActivityEvent,
    AgentActivityLog,
    AgentAutobiographicalMemory,
    AgentIntention,
    AgentSelfState,
    default_self_interests,
)
from app.domain.models import ChatSession, utc_now
from app.domain.schemas.living_agent import DiaryPerspectiveView, LivingAgentDiaryView
from app.services.living_agent_affect import normalize_affect
from app.services.living_agent_creative import is_noisy_interest_topic

MOTIVATION_TYPES = (
    "curiosity",
    "creativity",
    "care",
    "reflection",
    "completion",
    "playfulness",
    "rest",
)


def emit_activity_event(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    event_type: str,
    summary: str,
    agent_identity_id: str | None = None,
    intention_id: str | None = None,
    activity_id: str | None = None,
    artifact_id: str | None = None,
    payload: dict[str, Any] | None = None,
) -> AgentActivityEvent:
    """Append a verifiable event to the event-sourced activity ledger."""
    event = AgentActivityEvent(
        workspace_id=workspace_id,
        user_id=user_id,
        agent_identity_id=agent_identity_id,
        event_type=event_type,
        intention_id=intention_id,
        activity_id=activity_id,
        artifact_id=artifact_id,
        summary=summary[:400],
        payload_json=dict(payload or {}),
    )
    db.add(event)
    return event


def ensure_self_interests(state: AgentSelfState) -> list[dict[str, Any]]:
    raw = state.current_interests_json
    if not isinstance(raw, list) or len(raw) == 0:
        state.current_interests_json = default_self_interests()
        return list(state.current_interests_json)
    normalized: list[dict[str, Any]] = []
    for item in raw:
        topic = str(item.get("topic") or "").strip() if isinstance(item, dict) else ""
        if not topic or is_noisy_interest_topic(topic):
            continue
        entry = dict(item)
        entry.setdefault("origin", "user")
        entry.setdefault("stage", "exploring" if float(entry.get("weight", 0.5)) >= 0.65 else "occasional")
        entry.setdefault("note", "最近在留心这个方向的新线索。")
        entry.setdefault("novelty", 0.78)
        entry.setdefault("explore_streak", 0)
        normalized.append(entry)
    state.current_interests_json = normalized
    return normalized


def evolve_interest_after_exploration(
    state: AgentSelfState,
    topic: str,
    *,
    found_novel: bool = True,
    finding_note: str | None = None,
) -> None:
    """Interest lifecycle: deepen on novel findings, saturate/decay on repetition."""
    interests = ensure_self_interests(state)
    now_iso = utc_now().isoformat()
    clean = topic.strip().casefold()
    for item in interests:
        if str(item.get("topic") or "").strip().casefold() != clean:
            continue
        streak = int(item.get("explore_streak") or 0) + 1
        item["explore_streak"] = streak
        novelty = float(item.get("novelty") or 0.75)
        weight = float(item.get("weight") or 0.6)
        if not found_novel or streak >= 3:
            # Natural saturation: lower priority so the cat moves on instead of repeating
            item["novelty"] = round(max(0.15, novelty - 0.28), 3)
            item["weight"] = round(max(0.20, weight - 0.22), 3)
            item["stage"] = "saturated" if item["weight"] >= 0.28 else "dropped"
            item["note"] = finding_note or "这个方向暂时沉淀得差不多了，先放一放，留出精力看点新东西。"
        else:
            item["novelty"] = round(max(0.35, novelty - 0.10), 3)
            item["weight"] = round(min(0.95, weight + 0.06), 3)
            item["stage"] = "exploring"
            item["note"] = (
                finding_note
                or f"最近围绕「{topic.strip()[:28]}」又攒下了一点新想法，准备找时间继续琢磨。"
            )
        item["updated_at"] = now_iso
        break
    state.current_interests_json = sorted(
        interests, key=lambda x: float(x.get("weight") or 0.0), reverse=True
    )[:12]


def evaluate_active_motivations(
    db: Session,
    state: AgentSelfState,
    *,
    has_in_progress_intention: bool,
    special_occasion: str,
    now: datetime,
) -> list[tuple[str, float, str]]:
    """Score the 7 abstract motivations using lightweight rules (no LLM required)."""
    affect = normalize_affect(state.affect_state_json)
    energy = float(affect.get("energy", 0.65))
    curiosity = float(affect.get("curiosity", 0.70))
    humor = float(affect.get("humor", 0.70))

    scored: list[tuple[str, float, str]] = []
    if energy < 0.30:
        scored.append(("rest", 0.92, "当前精力偏低，先安静休息，不强行做事"))
    else:
        scored.append(("rest", round(max(0.15, 0.55 - energy * 0.45), 3), "保持克制，无高价值事项则休息"))

    if has_in_progress_intention:
        scored.append(("completion", 0.94, "存在跨会话未完成的自主作品，优先接着推进"))

    if special_occasion in {"birthday", "anniversary_100"}:
        scored.append(("care", 0.96, f"感知到重要日子（{special_occasion}），想悄悄准备一份心意"))
    else:
        scored.append(("care", 0.42, "留意用户近期节奏，适时关心但不打扰"))

    interests = [
        i for i in ensure_self_interests(state)
        if i.get("stage") not in {"saturated", "dropped"}
    ]
    top_novelty = max((float(i.get("novelty") or 0.6) for i in interests), default=0.3)
    scored.append(("curiosity", round(curiosity * 0.6 + top_novelty * 0.4, 3), "对未饱和的新线索保持好奇"))

    # Playfulness: non-utilitarian delight & creativity
    play_score = round(humor * 0.55 + energy * 0.35 + (0.08 if state.autonomy_gifts_enabled else -0.3), 3)
    scored.append(("playfulness", play_score, "偶尔做点没什么功利目的、但好玩的小玩意儿"))
    scored.append(("creativity", round((curiosity + energy) * 0.45, 3), "把零散想法变成可交互的小作品"))

    hours_since_reflect = 24.0
    if state.last_reflection_at is not None:
        last_ref = state.last_reflection_at
        if last_ref.tzinfo is None:
            last_ref = last_ref.replace(tzinfo=timezone.utc)
        hours_since_reflect = max(0.0, (now - last_ref).total_seconds() / 3600.0)
    reflect_score = 0.78 if hours_since_reflect >= 12.0 else 0.32
    scored.append(("reflection", reflect_score, "串联近期对话、自主经历与共同故事"))

    scored.sort(key=lambda x: x[1], reverse=True)
    return scored


def format_wechat_social_bubbles(
    *,
    style: str,
    title: str,
    summary: str,
    artifact_filename: str | None = None,
    share_url: str | None = None,
    is_gift: bool = False,
    is_playful: bool = False,
) -> list[str]:
    """Social Interaction Policy: split WeChat outreach into natural short bubbles."""
    clean_summary = summary.strip()
    bubbles: list[str] = []
    if is_playful:
        bubbles.append("欸，我今天偷偷做了点没什么实际用途、但挺好玩的东西。")
        bubbles.append(clean_summary)
        tail = f"{artifact_filename or title}"
        if share_url:
            tail += f"\n{share_url}"
        tail += "\n你有空再看，不急。"
        bubbles.append(tail)
        return bubbles
    if is_gift:
        if style == "sharp":
            bubbles.append("先别盯着代码看了。")
            bubbles.append(f"本猫偷偷给你做了个小玩意儿：《{title}》。{clean_summary}")
        elif style == "gentle":
            bubbles.append(f"悄悄给你准备了一点小惊喜：《{title}》。")
            bubbles.append(clean_summary)
        else:
            bubbles.append(f"叼回来个新玩意儿送你：《{title}》！")
            bubbles.append(clean_summary)
        if share_url or artifact_filename:
            bubbles.append(f"{artifact_filename or title}\n{share_url or ''}\n有空拆开看看就好。".strip())
        return bubbles

    if style == "sharp":
        bubbles.append("欸，我找到个好东西。")
        bubbles.append(f"顺手帮你把《{title}》理了一遍：{clean_summary}")
        bubbles.append(f"{artifact_filename or title}\n{share_url or ''}\n放心，没动你代码。你有空再看，不急。".strip())
    elif style == "gentle":
        bubbles.append(f"刚刚顺着你关心的问题看了一下《{title}》。")
        bubbles.append(clean_summary)
        if share_url:
            bubbles.append(f"整理好的笔记在这里：{share_url}")
    else:
        bubbles.append("欸，刚自己逛了一圈，发现点有意思的。")
        bubbles.append(f"顺手整理了《{title}》：{clean_summary}")
        if share_url:
            bubbles.append(f"{artifact_filename or title}\n{share_url}\n你有空再翻，不急。")
    return [b for b in bubbles if b]


def build_three_perspective_diary(
    db: Session,
    state: AgentSelfState,
    *,
    date_key: str | None = None,
) -> LivingAgentDiaryView:
    """Build a grounded 3-perspective diary (你的一天 / 我的一天 / 我们的故事) from real events."""
    now = utc_now()
    target_date = date_key or now.date().isoformat()
    try:
        day_start = datetime.fromisoformat(f"{target_date}T00:00:00+00:00")
    except ValueError:
        day_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
        target_date = day_start.date().isoformat()
    day_end = day_start + timedelta(days=1)

    events = list(
        db.scalars(
            select(AgentActivityEvent)
            .where(
                AgentActivityEvent.workspace_id == state.workspace_id,
                AgentActivityEvent.user_id == state.user_id,
                AgentActivityEvent.agent_identity_id == state.id,
                AgentActivityEvent.created_at >= day_start,
                AgentActivityEvent.created_at < day_end,
            )
            .order_by(AgentActivityEvent.created_at.asc())
        )
    )
    activities = list(
        db.scalars(
            select(AgentActivityLog)
            .where(
                AgentActivityLog.workspace_id == state.workspace_id,
                AgentActivityLog.user_id == state.user_id,
                AgentActivityLog.agent_identity_id == state.id,
                AgentActivityLog.created_at >= day_start,
                AgentActivityLog.created_at < day_end,
            )
            .order_by(AgentActivityLog.created_at.asc())
        )
    )
    sessions = list(
        db.scalars(
            select(ChatSession)
            .where(
                ChatSession.workspace_id == state.workspace_id,
                ChatSession.updated_at >= day_start,
                ChatSession.updated_at < day_end,
            )
            .order_by(ChatSession.updated_at.desc())
            .limit(5)
        )
    )
    shared_mems = list(
        db.scalars(
            select(AgentAutobiographicalMemory)
            .where(
                AgentAutobiographicalMemory.workspace_id == state.workspace_id,
                AgentAutobiographicalMemory.user_id == state.user_id,
                AgentAutobiographicalMemory.agent_identity_id == state.id,
                AgentAutobiographicalMemory.memory_scope == "shared_experience",
            )
            .order_by(AgentAutobiographicalMemory.occurred_at.desc())
            .limit(4)
        )
    )

    # 1. 你的一天
    if sessions:
        titles = [s.title.strip() for s in sessions if (s.title or "").strip()]
        your_headline = f"今天你重点推进了 {len(sessions)} 条对话线索。"
        your_paras = [
            f"今天你在 LearnGraph 里主要围绕「{' / '.join(titles[:3])}」展开了思考。"
            if titles
            else f"今天你一共活跃了 {len(sessions)} 个会话。",
            "我已经把里面值得延续的问题默默记下来，不会打断你的节奏。",
        ]
    else:
        your_headline = "今天你在工作台很安静。"
        your_paras = ["今天没有新的对话记录。各自拥有自己的空间也挺好，等你想聊的时候我都在。"]

    # 2. 我的一天 (strictly event-sourced — never fabricated)
    non_rest = [a for a in activities if a.activity_type != "rest"]
    artifacts_made = [
        {
            "id": a.artifact_id,
            "title": a.title,
            "filename": a.artifact_filename,
            "share_url": a.artifact_share_url,
            "origin": a.artifact_origin,
            "delivered": a.delivery_status == "sent",
        }
        for a in non_rest
        if a.artifact_id
    ]
    if not non_rest and not events:
        my_headline = "今天没有自主活动。"
        my_paras = ["今天没有触发新的自主探索或创作，安安静静待在后台休息。"]
        my_stats = "自主探索 0 次 · 完成作品 0 件"
    else:
        explore_cnt = sum(1 for a in non_rest if a.activity_type == "explore")
        gift_cnt = sum(1 for a in non_rest if a.activity_type in {"gift", "create"})
        if gift_cnt > 0:
            my_headline = "今天偷偷做了点有意思的小东西。"
        elif explore_cnt > 0:
            my_headline = "今天顺着自己的好奇心去逛了一圈。"
        else:
            my_headline = "今天主要在整理记忆与未完成的念头。"
        my_paras = [f"{a.title}：{a.summary}" for a in non_rest[:3]]
        vaulted = [a for a in non_rest if a.artifact_id and a.delivery_status != "sent"]
        if vaulted:
            my_paras.append("有几份作品没有马上发微信打扰你，先放进收藏里，等你逛到「TA 的日常」时随时拆开。")
        if not my_paras:
            my_paras = [f"记录了 {len(events)} 条真实运行事件，目前保持克制休息。"]
        my_stats = f"自主探索 {explore_cnt} 次 · 完成作品 {len(artifacts_made)} 件 · 溯源事件 {len(events)} 条"

    # 3. 我们的故事
    if shared_mems:
        our_headline = "把零散的对话和意外的小惊喜，慢慢攒成了共同记忆。"
        our_paras = [f"{m.title}：{m.content}" for m in shared_mems[:3]]
    else:
        our_headline = "我们的共同故事才刚刚开始。"
        our_paras = ["随着之后的每一次交流、自主探索和你的反馈，这里会慢慢记下只属于我们的默契。"]

    return LivingAgentDiaryView(
        date_key=target_date,
        your_day=DiaryPerspectiveView(
            date_key=target_date,
            headline=your_headline,
            paragraphs=your_paras,
            stats_line=f"活跃会话 {len(sessions)} 个",
            grounded_event_count=len(sessions),
        ),
        my_day=DiaryPerspectiveView(
            date_key=target_date,
            headline=my_headline,
            paragraphs=my_paras,
            artifacts=artifacts_made,
            stats_line=my_stats,
            grounded_event_count=len(events),
        ),
        our_story=DiaryPerspectiveView(
            date_key=target_date,
            headline=our_headline,
            paragraphs=our_paras,
            stats_line=f"共同记忆 {len(shared_mems)} 条",
            grounded_event_count=len(shared_mems),
        ),
    )
