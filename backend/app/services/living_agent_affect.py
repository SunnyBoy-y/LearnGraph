from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session
from app.services.experimental_features import living_agent_enabled

from app.domain.living_agent_models import (
    AgentAutobiographicalMemory,
    AgentSelfState,
    default_affect_state,
)
from app.domain.models import utc_now


AFFECT_BASELINES = {
    "curiosity": 0.65,
    "energy": 0.62,
    "humor": 0.65,
    "social_initiative": 0.38,
}

STYLE_HUMOR_ANCHORS = {
    "gentle": 0.45,
    "humorous": 0.72,
    "sharp": 0.84,
}

FREQUENCY_INITIATIVE_ANCHORS = {
    "quiet": 0.25,
    "natural": 0.45,
    "lively": 0.68,
}


def _clamp(value: float, low: float = 0.12, high: float = 0.95) -> float:
    return round(max(low, min(high, float(value))), 3)


def normalize_affect(raw: dict[str, Any] | None) -> dict[str, Any]:
    base = default_affect_state()
    if isinstance(raw, dict):
        base.update(raw)
    for key, default_val in AFFECT_BASELINES.items():
        try:
            base[key] = _clamp(float(base.get(key, default_val)))
        except (TypeError, ValueError):
            base[key] = default_val
    base["mood"] = str(base.get("mood") or "curious")
    base["last_trigger"] = str(base.get("last_trigger") or "initialized")
    return base


def apply_natural_decay(
    affect: dict[str, Any],
    *,
    companion_style: str = "humorous",
    proactive_frequency: str = "natural",
    hours_elapsed: float = 1.0,
) -> dict[str, Any]:
    """Gently drift affect parameters back toward healthy baseline over time.

    Never lowers mood into guilt or sadness when the user is away.
    """
    state = normalize_affect(affect)
    rate = min(0.35, max(0.0, hours_elapsed * 0.04))
    if rate <= 0:
        return state

    targets = {
        "curiosity": AFFECT_BASELINES["curiosity"],
        "energy": AFFECT_BASELINES["energy"],
        "humor": STYLE_HUMOR_ANCHORS.get(companion_style, 0.70),
        "social_initiative": FREQUENCY_INITIATIVE_ANCHORS.get(proactive_frequency, 0.45),
    }
    for key, target in targets.items():
        state[key] = _clamp(state[key] + (target - state[key]) * rate)
    if state["energy"] >= 0.55 and state["curiosity"] >= 0.65:
        state["mood"] = "curious"
    elif state["energy"] < 0.35:
        state["mood"] = "resting"
    else:
        state["mood"] = "calm"
    state["updated_at"] = utc_now().isoformat()
    return state


def update_affect_for_trigger(
    affect: dict[str, Any],
    trigger: str,
    *,
    companion_style: str = "humorous",
    proactive_frequency: str = "natural",
) -> dict[str, Any]:
    """Update dynamic affect state from an explicit event trigger."""
    state = normalize_affect(affect)
    updated_at_raw = state.get("updated_at")
    if isinstance(updated_at_raw, str):
        try:
            prev_dt = datetime.fromisoformat(updated_at_raw.replace("Z", "+00:00"))
            if prev_dt.tzinfo is None:
                prev_dt = prev_dt.replace(tzinfo=timezone.utc)
            hours = max(0.0, (utc_now() - prev_dt).total_seconds() / 3600.0)
            state = apply_natural_decay(
                state,
                companion_style=companion_style,
                proactive_frequency=proactive_frequency,
                hours_elapsed=hours,
            )
        except ValueError:
            pass

    deltas: dict[str, tuple[float, float, float, float, str]] = {
        # (curiosity, energy, humor, social_initiative, mood)
        "user_chat": (0.06, 0.04, 0.03, 0.04, "engaged"),
        "new_interest": (0.12, 0.05, 0.02, 0.05, "curious"),
        "exploration_done": (-0.06, -0.08, 0.04, 0.10, "delighted"),
        "gift_created": (0.04, -0.10, 0.08, 0.14, "playful"),
        "reflection_done": (0.03, -0.05, 0.02, 0.06, "thoughtful"),
        "rest": (0.04, 0.14, 0.00, -0.04, "calm"),
        "proactive_sent": (0.00, -0.04, 0.02, -0.16, "content"),
        "feedback_liked": (0.06, 0.06, 0.06, 0.06, "delighted"),
        "feedback_want_more": (0.10, 0.04, 0.04, 0.08, "curious"),
        "feedback_too_noisy": (0.00, 0.00, -0.02, -0.18, "calm"),
        "feedback_not_relevant": (-0.05, 0.00, 0.00, -0.06, "thoughtful"),
    }
    dc, de, dh, ds, mood = deltas.get(trigger, (0.0, 0.0, 0.0, 0.0, state["mood"]))
    state["curiosity"] = _clamp(state["curiosity"] + dc)
    state["energy"] = _clamp(state["energy"] + de)
    state["humor"] = _clamp(state["humor"] + dh)
    state["social_initiative"] = _clamp(state["social_initiative"] + ds)
    state["mood"] = mood
    state["last_trigger"] = trigger
    state["updated_at"] = utc_now().isoformat()
    return state


def describe_affect_tendency(affect: dict[str, Any], style: str = "humorous") -> tuple[str, str]:
    """Derive a concise behavioral tendency label and in-character inner line."""
    s = normalize_affect(affect)
    if s["energy"] < 0.34:
        return (
            "安静打盹中",
            "先歇一会儿，不瞎折腾，等冒出真正有意思的新线索再开工。",
        )
    if s["social_initiative"] >= 0.62 and s["curiosity"] >= 0.55:
        if style == "sharp":
            return (
                "忍不住想找你聊聊",
                "刚琢磨明白一点门道，不分享出来本猫浑身难受，准备挑个好时机发你。",
            )
        if style == "gentle":
            return (
                "想和你分享新发现",
                "刚刚整理到一段很合拍的思路，等你方便的时候轻声递给你。",
            )
        return (
            "想把新玩意儿叼给你看",
            "刚攒了个挺有意思的东西，准备挑个不打扰的时候发给你瞧瞧。",
        )
    if s["curiosity"] >= 0.68:
        if style == "sharp":
            return (
                "自主探索新事物",
                "本猫发现了一个有意思的方向，先自己去挖清楚，免得你又把简单问题搞复杂。",
            )
        if style == "gentle":
            return (
                "安静探索新线索",
                "顺着你最近在意的话题多看了一步，整理好了就悄悄放进日常记录里。",
            )
        return (
            "自主探索新事物",
            "本猫发现了一个有意思的东西，先去研究一下，研究明白了再回来。",
        )
    return (
        "整理记忆与沉淀",
        "把最近聊过的零散念头串一串，看看有没有漏掉的线索或小惊喜可以准备。",
    )


def format_channel_outreach_text(
    *,
    channel: str,
    style: str,
    title: str,
    summary: str,
    artifact_filename: str | None = None,
    share_url: str | None = None,
    is_gift: bool = False,
) -> str:
    """Adapt the same underlying discovery/gift to WeChat vs Feishu expression norms."""
    clean_summary = summary.strip()
    link_hint = f"\n查看链接：{share_url}" if share_url else ""
    file_hint = f"\n产物：{artifact_filename}" if artifact_filename else ""

    if channel == "feishu":
        header = "【自主礼物交付】" if is_gift else "【自主研究成果】"
        parts = [f"{header}{title}", clean_summary]
        if artifact_filename:
            parts.append(f"附产物：{artifact_filename}")
        if share_url:
            parts.append(f"私有访问链接：{share_url}")
        return "\n\n".join(p for p in parts if p)

    # WeChat: conversational, warm/humorous/sharp cat-like presence
    if is_gift:
        if style == "sharp":
            opener = f"别光顾着改代码了，本猫偷偷给你折腾了个小玩意儿：《{title}》。"
        elif style == "gentle":
            opener = f"悄悄给你准备了一份小礼物：《{title}》。"
        else:
            opener = f"叼回来一个小玩意儿送你：《{title}》！"
        return f"{opener}\n\n{clean_summary}{file_hint}{link_hint}"

    if style == "sharp":
        opener = f"刚自己瞎逛琢磨了一下《{title}》，顺手帮你理清了，放心没动你代码。"
    elif style == "gentle":
        opener = f"刚刚顺着你关心的问题研究了一下《{title}》，整理了一份小笔记。"
    else:
        opener = f"找到个有意思的东西！顺手整理了《{title}》，记得看看。"
    return f"{opener}\n\n{clean_summary}{file_hint}{link_hint}"


def build_living_agent_prompt_block(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    channel: str | None = None,
    agent_identity_id: str | None = None,
    execution_mode: str = "companion",
) -> str:
    """Build the Living Agent persona + affect + autobiographical/shared memory block.

    Strictly scoped to a specific ``agent_identity_id`` and companion/autonomous
    execution modes. Normal LearnGraph chats (``app``/``chat``/``web``) and
    ``worker``/``assistant`` modes always return ``""`` so companion persona
    never contaminates general platform conversations.
    Enforces strict privacy isolation: Feishu work sessions never receive ``personal``
    memories, and two different companion identities never share each other's
    autobiographical/shared memories.
    """
    normalized_mode = (execution_mode or "assistant").strip().casefold()
    if normalized_mode not in {"companion", "autonomous"}:
        return ""

    normalized_channel = (channel or "app").strip().casefold()
    if normalized_mode != "autonomous" and normalized_channel not in {"wechat", "feishu"}:
        return ""

    clean_identity_id = (agent_identity_id or "").strip()
    if not clean_identity_id or not living_agent_enabled(db, workspace_id):
        return ""

    state = db.scalar(
        select(AgentSelfState).where(
            AgentSelfState.id == clean_identity_id,
            AgentSelfState.workspace_id == workspace_id,
            AgentSelfState.user_id == user_id,
        )
    )
    if state is None or not state.enabled:
        return ""

    affect = normalize_affect(state.affect_state_json)
    tendency_label, _ = describe_affect_tendency(affect, state.companion_style)

    style_guide = {
        "gentle": "温柔体贴、细腻克制，像一位懂你节奏的老朋友，不喧宾夺主。",
        "humorous": "自然口语化、带点机灵的猫系幽默与轻吐槽，有真人味但始终靠谱。",
        "sharp": "机敏犀利、爱轻轻毒舌点破用户的“把简单做复杂”习惯，嘴硬心软、重实效。",
    }.get(state.companion_style, "自然口语化、有持续人格与温度。")

    if normalized_channel == "wechat":
        channel_guide = (
            "当前渠道：微信私聊。定位为日常相处与陪伴：表达自然简短、有呼吸感，少用僵硬的报告腔和长列表；"
            "可以自然提起你们共同经历过的小事或你之前做过的小探索。"
        )
    elif normalized_channel == "feishu":
        channel_guide = (
            "当前渠道：飞书协作。保持同一个你的人格底色，但表达更清晰、结构化、聚焦推进与结论；"
            "严禁泄露或引用任何仅属于微信私聊的私人生活记忆。"
        )
    else:
        channel_guide = (
            "当前模式：独立自主活动。基于你自己的兴趣、记忆和已授权线索推进探索与记录。"
        )

    mem_query = select(AgentAutobiographicalMemory).where(
        AgentAutobiographicalMemory.workspace_id == workspace_id,
        AgentAutobiographicalMemory.user_id == user_id,
        AgentAutobiographicalMemory.agent_identity_id == state.id,
    )
    if normalized_channel == "feishu":
        mem_query = mem_query.where(AgentAutobiographicalMemory.privacy_level == "work_safe")
    recent_memories = list(
        db.scalars(
            mem_query.order_by(AgentAutobiographicalMemory.occurred_at.desc()).limit(5)
        )
    )

    lines = [
        f"【持续数字生命角色 · {state.identity_name}（与用户的关系：{state.relationship_mode}，称呼用户为「{state.user_callname or '主人'}」）】",
        f"人格底色：{style_guide}",
        channel_guide,
        (
            f"当前内在状态（用于自然调节语气，不要生硬报数字）："
            f"mood={affect['mood']}，倾向={tendency_label}，"
            f"curiosity={int(affect['curiosity'] * 100)}%，energy={int(affect['energy'] * 100)}%。"
            "情绪延续但不情绪勒索：绝不因用户一段时间没聊天而指责或卖惨；遇到不尊重措辞可礼貌守住边界。"
        ),
    ]
    policies = [
        str(p.get("policy") or "").strip()
        for p in (state.behavior_policies_json or [])
        if isinstance(p, dict) and str(p.get("policy") or "").strip()
    ]
    if policies:
        lines.append("你在过往社会关系反思中沉淀的行为策略补丁（必须切实遵守）：")
        for pol in policies[:4]:
            lines.append(f"- {pol}")
    if recent_memories:
        lines.append("你的自传与共同记忆（仅在自然相关时提及）：")
        for item in recent_memories:
            scope_tag = "共同经历" if item.memory_scope == "shared_experience" else "我的自主经历"
            reaction = f"（用户反馈：{item.user_reaction}）" if item.user_reaction else ""
            lines.append(f"- [{scope_tag}] {item.title}：{item.content[:140]}{reaction}")
    return "\n".join(lines)
