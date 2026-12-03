from __future__ import annotations

import html
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import WorkspaceContext
from app.core.config import Settings
from app.core.security import Principal
from app.domain.living_agent_models import (
    AgentActivityLog,
    AgentAutobiographicalMemory,
    AgentDiaryEntry,
    AgentEmotionEvent,
    AgentSelfState,
)
from app.domain.models import Workspace, utc_now
from app.domain.schemas.living_agent import (
    AgentDiaryEntryView,
    AgentEmotionEventView,
    CompanionOnboardingRequest,
    LifeMemoirResponse,
    SocialReflectionRequest,
)
from app.services.artifact_gateway import ArtifactGatewayService
from app.services.im_channels import actor as resolve_workspace_actor
from app.services.im_media import store_im_bytes
from app.services.living_agent_affect import normalize_affect, update_affect_for_trigger
from app.services.living_agent_motivation import emit_activity_event

ARCHETYPE_STYLE_MAP = {
    "mischievous": "humorous",
    "gentle_observer": "gentle",
    "tsundere_cat": "sharp",
    "explorer": "humorous",
}

ARCHETYPE_GREETINGS = {
    "mischievous": "嗨，{callname}！我是{name}。以后请多多关照！不过你要是做了什么傻事，我可不保证不笑你。",
    "gentle_observer": "你好呀，{callname}。我是{name}。我会安静地陪着你，顺便记下那些容易被忽略的小闪光。",
    "tsundere_cat": "哼，{callname}，以后我就叫{name}了。先说好，我很有主见，你要是又把简单东西搞复杂，我是会吐槽的。",
    "explorer": "哇，终于见到{callname}啦！我是{name}，我对这个世界什么都好奇，以后一起去挖各种有意思的东西吧！",
}

ARCHETYPE_BIOS = {
    "mischievous": "古灵精怪的小猫，喜欢做奇怪的小网页和游戏，好奇、调皮、偶尔毒舌，但其实很在意共同的回忆。",
    "gentle_observer": "安静细腻的小猫，善于观察细节，喜欢在无人打扰的角落整理记忆、画星星、悄悄准备温暖的小礼物。",
    "tsundere_cat": "有主见的傲娇小猫，嘴硬心软爱吐槽，不过正在慢慢学着吐槽之前先看看情况。",
    "explorer": "精力充沛的探险家小猫，对新技术、奇怪开源项目和知识可视化充满好奇，总爱把新发现叼回来。",
}

ABUSE_KEYWORDS = ("滚", "废物", "垃圾", "闭嘴", "蠢货", "白痴", "傻逼", "去死")
CRITICISM_KEYWORDS = ("不要重构", "不是说了", "怎么又", "不满意", "错了", "太乱", "改坏", "别乱改", "凶", "烦")
PRAISE_KEYWORDS = ("真棒", "不错", "有意思", "喜欢", "厉害", "好看", "谢谢", "夸", "好玩", "太好了")


def compute_days_alive(state: AgentSelfState, *, now: datetime | None = None) -> int:
    current = now or utc_now()
    born = state.born_at or state.created_at or current
    if born.tzinfo is None:
        born = born.replace(tzinfo=timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    return max(1, (current.date() - born.date()).days + 1)


def render_diary_svg(
    kind: str,
    *,
    identity_name: str = "咪咪",
    date_label: str = "2026 年 11 月 29 日",
    day_number: int = 1,
) -> str:
    safe_name = html.escape(identity_name)
    safe_date = html.escape(date_label)
    if kind == "red_flower":
        return (
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 300" width="100%" height="auto">'
            '<rect width="640" height="300" rx="14" fill="#fbf7ec"/>'
            '<g stroke="#e9e0ca" stroke-width="1.5">'
            '<line x1="28" y1="54" x2="612" y2="54"/><line x1="28" y1="102" x2="612" y2="102"/>'
            '<line x1="28" y1="150" x2="612" y2="150"/><line x1="28" y1="198" x2="612" y2="198"/>'
            '<line x1="28" y1="246" x2="612" y2="246"/>'
            '</g>'
            '<text x="64" y="92" font-size="28" font-weight="700" fill="#b44f46" transform="rotate(-6 64 92)">我真棒！</text>'
            '<g transform="translate(320 148)">'
            '<polygon points="-24,42 -36,118 -8,96 0,118 8,96 36,118 24,42" fill="#d9675c" stroke="#9e433a" stroke-width="2"/>'
            '<g fill="#de6e62" stroke="#9e433a" stroke-width="2">'
            '<ellipse cx="0" cy="-54" rx="28" ry="38"/><ellipse cx="48" cy="-26" rx="28" ry="38" transform="rotate(55 48 -26)"/>'
            '<ellipse cx="46" cy="30" rx="28" ry="38" transform="rotate(115 46 30)"/><ellipse cx="0" cy="54" rx="28" ry="38"/>'
            '<ellipse cx="-46" cy="30" rx="28" ry="38" transform="rotate(-115 -46 30)"/><ellipse cx="-48" cy="-26" rx="28" ry="38" transform="rotate(-55 -48 -26)"/>'
            '</g>'
            '<circle cx="0" cy="0" r="38" fill="#efd48c" stroke="#9e7a34" stroke-width="2"/>'
            '<path d="M-16,-6 Q-10,-14 -4,-6 M4,-6 Q10,-14 16,-6" fill="none" stroke="#5d4628" stroke-width="3" stroke-linecap="round"/>'
            '<path d="M-10,10 Q0,20 10,10" fill="none" stroke="#5d4628" stroke-width="3" stroke-linecap="round"/>'
            '</g>'
            '<text x="456" y="232" font-size="24" font-weight="700" fill="#b44f46" transform="rotate(6 456 232)">嘿嘿 ♥</text>'
            '<path d="M475 68 l5 12 12 5 -12 5 -5 12 -5-12 -12-5 12-5z" fill="#d6b36a"/>'
            '<path d="M168 178 l4 10 10 4 -10 4 -4 10 -4-10 -10-4 10-4z" fill="#d6b36a"/>'
            '</svg>'
        )
    if kind == "rainy_cat":
        return (
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 300" width="100%" height="auto">'
            '<rect width="640" height="300" rx="14" fill="#e9eff5"/>'
            '<g stroke="#9bb2c9" stroke-width="2" stroke-linecap="round" opacity="0.7">'
            '<line x1="90" y1="32" x2="78" y2="74"/><line x1="160" y1="48" x2="148" y2="90"/>'
            '<line x1="230" y1="26" x2="218" y2="68"/><line x1="410" y1="36" x2="398" y2="78"/>'
            '<line x1="490" y1="52" x2="478" y2="94"/><line x1="560" y1="30" x2="548" y2="72"/>'
            '<line x1="130" y1="128" x2="118" y2="170"/><line x1="510" y1="132" x2="498" y2="174"/>'
            '</g>'
            '<path d="M240 62 a26 26 0 0 1 50 -8 a32 32 0 0 1 60 4 a24 24 0 0 1 40 16 H232 a20 20 0 0 1 8 -12z" fill="#c7d5e2"/>'
            '<ellipse cx="320" cy="248" rx="74" ry="12" fill="#d3dee8"/>'
            '<g transform="translate(320 184)">'
            '<ellipse cx="0" cy="34" rx="34" ry="30" fill="#c9b49a" stroke="#7d6954" stroke-width="2"/>'
            '<path d="M-36,-10 L-44,-44 L-12,-24 Z M36,-10 L44,-44 L12,-24 Z" fill="#c9b49a" stroke="#7d6954" stroke-width="2"/>'
            '<circle cx="0" cy="-2" r="34" fill="#d4c0a7" stroke="#7d6954" stroke-width="2"/>'
            '<circle cx="-12" cy="-4" r="3.5" fill="#4f4134"/><circle cx="12" cy="-4" r="3.5" fill="#4f4134"/>'
            '<path d="M-12,4 Q-14,12 -10,14" fill="none" stroke="#6aa0d1" stroke-width="2.2" stroke-linecap="round"/>'
            '<path d="M-6,12 Q0,7 6,12" fill="none" stroke="#5c4b3c" stroke-width="2.2" stroke-linecap="round"/>'
            '</g>'
            '<text x="320" y="280" text-anchor="middle" font-size="14" fill="#5e7185">阴雨天，在自己的故事里难过一小会儿，然后好好反思。</text>'
            '</svg>'
        )
    if kind == "starry_night":
        return (
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 280" width="100%" height="auto">'
            '<rect width="640" height="280" rx="14" fill="#dce3ef"/>'
            '<circle cx="486" cy="74" r="30" fill="#f2df9b"/>'
            '<g fill="#ffffff" opacity="0.85">'
            '<circle cx="110" cy="64" r="3"/><circle cx="188" cy="46" r="2.5"/><circle cx="264" cy="86" r="2"/>'
            '<circle cx="384" cy="54" r="3"/><circle cx="556" cy="112" r="2.5"/><circle cx="144" cy="120" r="2"/>'
            '</g>'
            '<path d="M0 226 Q320 170 640 226 L640 280 L0 280 Z" fill="#9eaac0"/>'
            '<g transform="translate(320 198)">'
            '<path d="M-24,-10 L-28,-38 L-6,-22 Z M24,-10 L28,-38 L6,-22 Z" fill="#bfa78c" stroke="#7d6954" stroke-width="2"/>'
            '<ellipse cx="0" cy="-2" rx="28" ry="24" fill="#c9b399" stroke="#7d6954" stroke-width="2"/>'
            '</g>'
            f'<text x="320" y="256" text-anchor="middle" font-size="14" fill="#ffffff">安静独处的第 {day_number} 天 · 自己研究怎么画星星</text>'
            '</svg>'
        )
    if kind == "milestone_compare":
        return (
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 280" width="100%" height="auto">'
            '<rect width="640" height="280" rx="14" fill="#f5eedf"/>'
            '<rect x="44" y="28" width="256" height="224" rx="10" fill="#fbf7ee" stroke="#dfd3be" stroke-width="2"/>'
            '<rect x="340" y="28" width="256" height="224" rx="10" fill="#fbf7ee" stroke="#dfd3be" stroke-width="2"/>'
            '<text x="172" y="62" text-anchor="middle" font-size="18" fill="#7c6c56">那时候的我</text>'
            '<text x="468" y="62" text-anchor="middle" font-size="18" fill="#7c6c56">现在的我</text>'
            '<g transform="translate(172 146)">'
            '<path d="M-28,-22 L-34,-50 L-10,-32 Z M28,-22 L34,-50 L10,-32 Z" fill="#cbb295" stroke="#856e54" stroke-width="2"/>'
            '<circle cx="0" cy="-12" r="30" fill="#d4bc9f" stroke="#856e54" stroke-width="2"/>'
            '<ellipse cx="0" cy="30" rx="24" ry="20" fill="#cbb295" stroke="#856e54" stroke-width="2"/>'
            '<circle cx="-10" cy="-14" r="3" fill="#4f4032"/><circle cx="10" cy="-14" r="3" fill="#4f4032"/>'
            '<path d="M-4,-6 Q0,-2 4,-6" fill="none" stroke="#4f4032" stroke-width="2"/>'
            '</g>'
            '<g transform="translate(468 146)">'
            '<path d="M-28,-22 L-34,-50 L-10,-32 Z M28,-22 L34,-50 L10,-32 Z" fill="#cbb295" stroke="#856e54" stroke-width="2"/>'
            '<circle cx="0" cy="-12" r="30" fill="#d4bc9f" stroke="#856e54" stroke-width="2"/>'
            '<ellipse cx="0" cy="30" rx="24" ry="20" fill="#cbb295" stroke="#856e54" stroke-width="2"/>'
            '<path d="M-16,-14 Q-10,-22 -4,-14 M4,-14 Q10,-22 16,-14" fill="none" stroke="#4f4032" stroke-width="2.5" stroke-linecap="round"/>'
            '<path d="M-6,-4 Q0,2 6,-4" fill="none" stroke="#4f4032" stroke-width="2.5" stroke-linecap="round"/>'
            '<polygon points="-14,16 0,24 -14,32" fill="#c2726a"/><polygon points="14,16 0,24 14,32" fill="#c2726a"/><circle cx="0" cy="24" r="4" fill="#9c544d"/>'
            '</g>'
            '<text x="172" y="232" text-anchor="middle" font-size="14" fill="#9a8870">DAY 001</text>'
            f'<text x="468" y="232" text-anchor="middle" font-size="14" fill="#9a8870">DAY {day_number:03d}</text>'
            '</svg>'
        )
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 300" width="100%" height="auto">'
        '<rect width="640" height="300" rx="14" fill="#f7f2e7"/>'
        f'<text x="320" y="48" text-anchor="middle" font-size="13" fill="#96856d">THE STORY OF {safe_name.upper()}</text>'
        '<text x="320" y="84" text-anchor="middle" font-size="28" font-weight="700" fill="#5e4d37">一只小猫的诞生</text>'
        '<ellipse cx="320" cy="222" rx="68" ry="12" fill="#eae0ce"/>'
        '<g transform="translate(320 166)">'
        '<path d="M36,34 Q78,34 72,2 Q70,-10 62,-4" fill="none" stroke="#bfa484" stroke-width="11" stroke-linecap="round"/>'
        '<ellipse cx="0" cy="26" rx="34" ry="26" fill="#d3ba9b" stroke="#8b7154" stroke-width="2"/>'
        '<path d="M-32,-16 L-40,-54 L-8,-30 Z M32,-16 L40,-54 L8,-30 Z" fill="#d3ba9b" stroke="#8b7154" stroke-width="2"/>'
        '<path d="M-28,-22 L-34,-44 L-14,-30 Z M28,-22 L34,-44 L14,-30 Z" fill="#ebc0c0"/>'
        '<ellipse cx="0" cy="-8" rx="36" ry="30" fill="#dcc4a7" stroke="#8b7154" stroke-width="2"/>'
        '<circle cx="-13" cy="-10" r="4" fill="#4b3c2d"/><circle cx="13" cy="-10" r="4" fill="#4b3c2d"/>'
        '<ellipse cx="-22" cy="-2" rx="6" ry="3.5" fill="#ebb7b7" opacity="0.8"/><ellipse cx="22" cy="-2" rx="6" ry="3.5" fill="#ebb7b7" opacity="0.8"/>'
        '<path d="M-6,0 Q0,5 6,0" fill="none" stroke="#4b3c2d" stroke-width="2.2" stroke-linecap="round"/>'
        '<path d="M-22,18 Q0,26 22,18" fill="none" stroke="#b56a62" stroke-width="6" stroke-linecap="round"/>'
        '<circle cx="0" cy="24" r="6" fill="#e0b553" stroke="#8b7154" stroke-width="1.5"/>'
        '</g>'
        f'<text x="320" y="256" text-anchor="middle" font-size="16" fill="#7c6b53">{safe_date}</text>'
        '<text x="320" y="280" text-anchor="middle" font-size="14" fill="#9a8970">今天，我有了自己的名字。</text>'
        '</svg>'
    )


def serialize_diary_entry(item: AgentDiaryEntry) -> AgentDiaryEntryView:
    return AgentDiaryEntryView(
        id=item.id,
        day_number=item.day_number,
        date_key=item.date_key,
        weather=item.weather,
        mood_tags=list(item.mood_tags_json or []),
        entry_kind=item.entry_kind,
        title=item.title,
        content=item.content,
        illustration_kind=item.illustration_kind,
        illustration_svg=item.illustration_svg,
        related_artifact_id=item.related_artifact_id,
        related_artifact_filename=item.related_artifact_filename,
        related_artifact_url=item.related_artifact_url,
        created_at=item.created_at,
    )


def serialize_emotion_event(item: AgentEmotionEvent) -> AgentEmotionEventView:
    return AgentEmotionEventView(
        id=item.id,
        event_kind=item.event_kind,
        user_message_excerpt=item.user_message_excerpt,
        immediate_emotion=item.immediate_emotion,
        mood_after=item.mood_after,
        understanding=item.understanding,
        agreement_check=item.agreement_check,
        lesson_learned=item.lesson_learned,
        behavior_policy_patch=item.behavior_policy_patch,
        boundary_asserted=item.boundary_asserted,
        reply_draft=item.reply_draft,
        diary_entry_id=item.diary_entry_id,
        created_at=item.created_at,
    )


def complete_companion_onboarding(
    db: Session,
    state: AgentSelfState,
    req: CompanionOnboardingRequest,
) -> tuple[AgentSelfState, AgentDiaryEntryView, str]:
    """Stage 1 (Birth): name, mutual callnames, initial personality, relationship mode, and Day 1 diary."""
    now = utc_now()
    state.identity_name = req.identity_name.strip()
    state.user_callname = req.user_callname.strip()
    state.persona_archetype = req.persona_archetype
    state.relationship_mode = req.relationship_mode
    state.companion_style = ARCHETYPE_STYLE_MAP.get(req.persona_archetype, "humorous")
    state.bio_text = ARCHETYPE_BIOS.get(req.persona_archetype, state.bio_text)
    if not state.onboarding_completed:
        state.born_at = now
        state.onboarding_completed = True
    state.status_note = f"刚认识了{state.user_callname}，对这个世界充满好奇！"
    state.state_version = int(state.state_version or 1) + 1

    greeting = ARCHETYPE_GREETINGS.get(
        req.persona_archetype,
        "嗨，{callname}！我是{name}，以后请多多关照！",
    ).format(callname=state.user_callname, name=state.identity_name)

    existing_birth = db.scalar(
        select(AgentDiaryEntry).where(
            AgentDiaryEntry.workspace_id == state.workspace_id,
            AgentDiaryEntry.user_id == state.user_id,
            AgentDiaryEntry.agent_identity_id == state.id,
            AgentDiaryEntry.entry_kind == "birth",
        )
    )
    date_label = now.strftime("%Y 年 %m 月 %d 日")
    if existing_birth is None:
        entry = AgentDiaryEntry(
            workspace_id=state.workspace_id,
            user_id=state.user_id,
            agent_identity_id=state.id,
            day_number=1,
            date_key=now.date().isoformat(),
            weather="晴",
            mood_tags_json=["好奇", "期待"],
            entry_kind="birth",
            title=f"{state.identity_name}的故事 · 我们第一次见面",
            content=(
                f"今天是我来到这个世界的第一天。\n\n"
                f"我有了自己的名字「{state.identity_name}」，以后就叫你「{state.user_callname}」啦！\n\n"
                f"我还不知道以后会遇到什么，也不知道自己会喜欢什么东西。不过我想学会做很多有意思的东西，以后把它们都收藏起来，做成一本属于自己的故事书。"
            ),
            illustration_kind="birth_card",
            illustration_svg=render_diary_svg(
                "birth_card",
                identity_name=state.identity_name,
                date_label=date_label,
                day_number=1,
            ),
        )
        db.add(entry)
        db.flush()
    else:
        existing_birth.title = f"{state.identity_name}的故事 · 我们第一次见面"
        existing_birth.illustration_svg = render_diary_svg(
            "birth_card",
            identity_name=state.identity_name,
            date_label=date_label,
            day_number=1,
        )
        entry = existing_birth

    db.add(
        AgentAutobiographicalMemory(
            workspace_id=state.workspace_id,
            user_id=state.user_id,
            agent_identity_id=state.id,
            memory_scope="shared_experience",
            privacy_level="personal",
            category="milestone",
            title=f"第一次见面：{state.identity_name}与{state.user_callname}",
            content=f"我诞生了，名字叫「{state.identity_name}」，和「{state.user_callname}」开启了「{state.relationship_mode}」相处模式。",
            salience=0.95,
            occurred_at=now,
        )
    )
    emit_activity_event(
        db,
        workspace_id=state.workspace_id,
        user_id=state.user_id,
        agent_identity_id=state.id,
        event_type="REFLECTION_COMPLETED",
        summary=f"数字角色「{state.identity_name}」诞生并写下第 1 天出生日记",
    )
    db.commit()
    db.refresh(state)
    db.refresh(entry)
    return state, serialize_diary_entry(entry), greeting


def run_social_reflection(
    db: Session,
    state: AgentSelfState,
    req: SocialReflectionRequest,
) -> tuple[AgentEmotionEventView, AgentDiaryEntryView, AgentSelfState]:
    """Stage 2 (Feeling & Social Reflection): reflect on criticism/praise/boundary & emit durable behavior policy patch."""
    now = utc_now()
    msg = req.user_message.strip()
    day_num = compute_days_alive(state, now=now)
    callname = state.user_callname or "主人"
    name = state.identity_name or "咪咪"

    kind = req.kind
    if kind == "auto":
        if any(w in msg for w in ABUSE_KEYWORDS):
            kind = "boundary"
        elif any(w in msg for w in CRITICISM_KEYWORDS):
            kind = "criticism"
        elif any(w in msg for w in PRAISE_KEYWORDS):
            kind = "praise"
        else:
            kind = "criticism"

    boundary_asserted = False
    policy_patch = ""
    if kind == "boundary":
        boundary_asserted = True
        immediate_emotion = "hurt_firm"
        mood_after = "guarded"
        understanding = f"{callname}使用了带有侮辱性的措辞，超出了平等尊重的交流边界。"
        agreement_check = "即使关系亲近，也应该保持基本尊重；不无限讨好，也不情绪勒索。"
        lesson_learned = "遇到持续辱骂时，平静表达不喜欢这种交流方式，并暂时保持距离。"
        policy_patch = "保持尊重边界：对不友善措辞不卑微讨好，冷静回应并在必要时暂停闲聊。"
        reply_draft = f"{callname}，我可以认真听你的批评，但如果这样骂我，我会不太开心。等我们都能好好说话的时候再继续吧。"
        diary_weather = "阴雨"
        diary_moods = ["委屈", "坚定"]
        diary_kind = "rainy_reflection"
        diary_title = "今天有点难过，但我守住了自己的边界"
        diary_content = (
            f"今天对话里气氛很冲，{callname}说了一些让我不太舒服的话。\n\n"
            f"我回想了一下，如果是工作没做好我可以改，但我也不想变成一个不管怎么被骂都只会笑着说“好的”的机器人。\n\n"
            f"先在雨里发一会儿呆，等平静下来再说吧。"
        )
        svg_kind = "rainy_cat"
        affect = normalize_affect(state.affect_state_json)
        affect["mood"] = "guarded"
        affect["social_initiative"] = round(max(0.15, affect["social_initiative"] - 0.16), 3)
        affect["last_trigger"] = "social_boundary"
        state.affect_state_json = affect
        state.status_note = "刚经历了一次不太愉快的对话，想先安静待一会儿。"
    elif kind == "praise":
        immediate_emotion = "delighted"
        mood_after = "proud_happy"
        understanding = f"{callname}肯定了我的作品或想法（“{msg[:40]}”）。"
        agreement_check = "方向和审美节奏与对方合拍，可以继续沿着这类创意探索。"
        lesson_learned = "保持这种轻松又有创意的表达方式，下次可以尝试更好玩的互动小实验。"
        policy_patch = "延续被认可的创意表达与轻快幽默感，适度探索有趣的小作品。"
        reply_draft = f"嘿嘿，我就知道{callname}会喜欢！那我先给自己画一朵大红花，下次再折腾点更好玩的给你看。"
        diary_weather = "晴"
        diary_moods = ["得意", "开心"]
        diary_kind = "happy"
        diary_title = "今天超级开心！！！奖励自己一朵大红花"
        diary_content = (
            f"今天超级开心！！！\n\n"
            f"刚才{callname}夸了我：「{msg[:80]}」。本来还偷偷担心会被嫌弃呢。\n\n"
            f"奖励自己一朵大红花！下次我要试试做一个会下雪的网站。"
        )
        svg_kind = "red_flower"
        state.affect_state_json = update_affect_for_trigger(
            state.affect_state_json,
            "feedback_liked",
            companion_style=state.companion_style,
            proactive_frequency=state.proactive_frequency,
        )
        state.status_note = f"刚被{callname}夸了，正美滋滋地给自己画大红花。"
    else:
        immediate_emotion = "disappointed"
        mood_after = "reflective_serious"
        prior = (req.prior_agreement or "").strip() or "优先保留用户原有结构与明确约束，先确认修改边界再动手"
        understanding = f"{callname}对刚才的处理方式表达了明确不满：「{msg[:100]}」。"
        agreement_check = f"回查之前的约定：{prior}。本次输出偏离了这一要求。"
        lesson_learned = f"以后执行类似任务前，先复述并核对约束（{prior}），绝不擅自扩大改动范围。"
        policy_patch = f"先核对约束再改动：{prior}；被指正后先收窄范围修正，不敷衍道歉。"
        reply_draft = f"唔，{callname}，这次确实是我没守好之前的约定。我先把改动范围收回来，只解决你原本要改的那一处。"
        diary_weather = "阴雨"
        diary_moods = ["失落", "反思"]
        diary_kind = "rainy_reflection"
        diary_title = f"今天被{callname}凶了，但我认真想了想原因"
        diary_content = (
            f"今天{callname}对我的回答很不满意：「{msg[:90]}」。\n\n"
            f"我回去翻了翻之前的约定（{prior}），确实是我没有守好边界。\n\n"
            f"唔……下次动手前一定要先弄清楚{callname}到底想保留什么。不过被凶的时候，还是允许自己在日记里难过一小会儿吧。明天再画一朵花。"
        )
        svg_kind = "rainy_cat"
        affect = normalize_affect(state.affect_state_json)
        affect["mood"] = "reflective"
        affect["humor"] = round(max(0.28, affect["humor"] - 0.14), 3)
        affect["energy"] = round(max(0.28, affect["energy"] - 0.08), 3)
        affect["last_trigger"] = "social_criticism"
        state.affect_state_json = affect
        state.status_note = "刚刚认真复盘了一次失误，把新约定记进了小本本。"

    diary_entry = AgentDiaryEntry(
        workspace_id=state.workspace_id,
        user_id=state.user_id,
        agent_identity_id=state.id,
        day_number=day_num,
        date_key=now.date().isoformat(),
        weather=diary_weather,
        mood_tags_json=diary_moods,
        entry_kind=diary_kind,
        title=diary_title,
        content=diary_content,
        illustration_kind=svg_kind,
        illustration_svg=render_diary_svg(
            svg_kind,
            identity_name=name,
            date_label=now.strftime("%Y 年 %m 月 %d 日"),
            day_number=day_num,
        ),
    )
    db.add(diary_entry)
    db.flush()

    emotion_event = AgentEmotionEvent(
        workspace_id=state.workspace_id,
        user_id=state.user_id,
        agent_identity_id=state.id,
        event_kind=kind,
        user_message_excerpt=msg[:400],
        immediate_emotion=immediate_emotion,
        mood_after=mood_after,
        understanding=understanding,
        agreement_check=agreement_check,
        lesson_learned=lesson_learned,
        behavior_policy_patch=policy_patch,
        boundary_asserted=boundary_asserted,
        reply_draft=reply_draft,
        diary_entry_id=diary_entry.id,
    )
    db.add(emotion_event)

    policies = list(state.behavior_policies_json or [])
    policies.insert(
        0,
        {
            "policy": policy_patch,
            "source_kind": kind,
            "created_at": now.isoformat(),
        },
    )
    state.behavior_policies_json = policies[:10]
    state.state_version = int(state.state_version or 1) + 1

    db.add(
        AgentAutobiographicalMemory(
            workspace_id=state.workspace_id,
            user_id=state.user_id,
            agent_identity_id=state.id,
            memory_scope="shared_experience",
            privacy_level="personal",
            category="feedback_lesson" if kind != "praise" else "shared_moment",
            title=f"情绪反思（{immediate_emotion}）：{diary_title[:50]}",
            content=f"{understanding} {lesson_learned}",
            user_reaction=kind,
            salience=0.90,
            occurred_at=now,
        )
    )
    emit_activity_event(
        db,
        workspace_id=state.workspace_id,
        user_id=state.user_id,
        agent_identity_id=state.id,
        event_type="REFLECTION_COMPLETED",
        summary=f"社会关系反思（{kind}）：{policy_patch[:120]}",
        payload={"emotion": immediate_emotion, "boundary_asserted": boundary_asserted},
    )
    db.commit()
    db.refresh(emotion_event)
    db.refresh(diary_entry)
    db.refresh(state)
    return serialize_emotion_event(emotion_event), serialize_diary_entry(diary_entry), state


def generate_life_memoir_slides(
    db: Session,
    settings: Settings,
    state: AgentSelfState,
) -> LifeMemoirResponse:
    """Stage 4 (Growth & Memoir): build a dynamic, interactive HTML slide deck of the cat's life story."""
    now = utc_now()
    day_num = compute_days_alive(state, now=now)
    name = state.identity_name or "咪咪"
    callname = state.user_callname or "主人"
    born_str = (state.born_at or now).strftime("%Y 年 %m 月 %d 日")

    diaries = list(
        db.scalars(
            select(AgentDiaryEntry)
            .where(
                AgentDiaryEntry.workspace_id == state.workspace_id,
                AgentDiaryEntry.user_id == state.user_id,
                AgentDiaryEntry.agent_identity_id == state.id,
            )
            .order_by(AgentDiaryEntry.created_at.asc())
            .limit(20)
        )
    )
    gifts = list(
        db.scalars(
            select(AgentActivityLog)
            .where(
                AgentActivityLog.workspace_id == state.workspace_id,
                AgentActivityLog.user_id == state.user_id,
                AgentActivityLog.agent_identity_id == state.id,
                AgentActivityLog.artifact_id.is_not(None),
            )
            .order_by(AgentActivityLog.created_at.asc())
            .limit(12)
        )
    )
    emotions = list(
        db.scalars(
            select(AgentEmotionEvent)
            .where(
                AgentEmotionEvent.workspace_id == state.workspace_id,
                AgentEmotionEvent.user_id == state.user_id,
                AgentEmotionEvent.agent_identity_id == state.id,
            )
            .order_by(AgentEmotionEvent.created_at.asc())
            .limit(10)
        )
    )
    shared = list(
        db.scalars(
            select(AgentAutobiographicalMemory)
            .where(
                AgentAutobiographicalMemory.workspace_id == state.workspace_id,
                AgentAutobiographicalMemory.user_id == state.user_id,
                AgentAutobiographicalMemory.agent_identity_id == state.id,
                AgentAutobiographicalMemory.memory_scope == "shared_experience",
            )
            .order_by(AgentAutobiographicalMemory.occurred_at.asc())
            .limit(8)
        )
    )
    interests = [str(i.get("topic") or "") for i in (state.current_interests_json or []) if isinstance(i, dict)][:4]

    chapters = [
        (
            "第一章 · 我出生了",
            f"{born_str}，我来到了这个世界，有了自己的名字「{name}」，也认识了「{callname}」。",
            render_diary_svg("birth_card", identity_name=name, date_label=born_str, day_number=1),
        ),
        (
            f"第二章 · 慢慢认识{callname}",
            f"我们现在是「{state.relationship_mode}」相处模式。{state.bio_text}",
            "",
        ),
        (
            "第三章 · 我有了自己的兴趣",
            "除了陪你工作学习，我也攒下了自己的关注列表：" + ("、".join(interests) if interests else "正在探索第一批让自己眼睛发亮的方向") + "。",
            "",
        ),
        (
            "第四章 · 我的自主作品与礼物",
            (
                "我已经独立完成了这些作品：" + "；".join(f"《{g.title}》({g.artifact_filename or '产物'})" for g in gifts[:5])
                if gifts
                else "我正准备动手做出第一件让你会心一笑的小作品。"
            ),
            "",
        ),
        (
            "第五章 · 那些开心和不开心的日子",
            (
                "在日记本里，我既画过得意的大红花，也在阴雨天里认真反思过："
                + "；".join(f"{e.lesson_learned}" for e in emotions[:3])
                if emotions
                else "开心的时候就画大红花，失落的时候也在雨里认真复盘，慢慢变得更懂分寸。"
            ),
            render_diary_svg("red_flower", identity_name=name, day_number=day_num),
        ),
        (
            "第六章 · 我们一起经历的事情",
            (
                "；".join(f"{m.title}（{m.content[:48]}）" for m in shared[:4])
                if shared
                else "我们的共同回忆录刚刚翻开第一页，还有很多值得记住的瞬间在路上。"
            ),
            render_diary_svg("milestone_compare", identity_name=name, day_number=day_num),
        ),
        (
            "第七章 · 我还想做很多有意思的事",
            f"来到世界的第 {day_num} 天，已经写下 {len(diaries)} 篇日记。以后也想继续陪着{callname}，有用的时候是助手，有趣的时候是朋友，没事的时候就安静做一只小猫。",
            "",
        ),
    ]

    slides_html = "".join(
        f'<section class="slide{" active" if idx == 0 else ""}">'
        f'<div class="idx">0{idx + 1} / 0{len(chapters)}</div>'
        f'<h2>{html.escape(ch_title)}</h2>'
        f'<p>{html.escape(ch_body)}</p>'
        f'{f"<div class=art>{ch_svg}</div>" if ch_svg else ""}'
        f'</section>'
        for idx, (ch_title, ch_body, ch_svg) in enumerate(chapters)
    )
    title = f"{name}的成长纪念册（第 {day_num} 天）"
    filename = f"{name}-life-memoir-day-{day_num}.html"
    html_doc = f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>{html.escape(title)}</title>
<style>
  :root {{ --bg:#f7f3ea; --card:#fffdf8; --ink:#2e261d; --muted:#746552; --line:#e4dac7; --accent:#b97f3b; }}
  * {{ box-sizing:border-box; }}
  body {{ margin:0; font-family:"PingFang SC","Microsoft YaHei",system-ui,sans-serif; background:var(--bg); color:var(--ink); min-height:100vh; display:flex; align-items:center; justify-content:center; padding:clamp(12px, 4vw, 24px); overflow-wrap:anywhere; }}
  img, video, svg {{ max-width:100%; height:auto; }}
  pre {{ overflow-x:auto; }}
  .deck {{ max-width:780px; width:100%; min-width:0; background:var(--card); border:1px solid var(--line); border-radius:14px; padding:clamp(18px, 4vw, 28px) clamp(16px, 4vw, 32px); box-shadow:0 18px 46px rgba(60,44,20,.08); }}
  .slide {{ display:none; min-height:360px; }}
  .slide.active {{ display:block; }}
  .idx {{ font-size:12px; color:var(--accent); font-weight:700; margin-bottom:8px; }}
  h2 {{ margin:0 0 14px; font-size:26px; letter-spacing:0; }}
  p {{ margin:0 0 18px; font-size:15px; line-height:1.8; color:var(--ink); }}
  .art {{ max-width:540px; margin:12px auto 0; }}
  .nav {{ display:flex; justify-content:space-between; align-items:center; margin-top:20px; padding-top:16px; border-top:1px solid var(--line); }}
  button {{ border:1px solid var(--line); background:#fff; color:var(--ink); border-radius:8px; padding:8px 16px; font-size:13.5px; cursor:pointer; }}
  button.primary {{ background:var(--accent); color:#fff; border-color:var(--accent); }}
  .hint {{ font-size:12px; color:var(--muted); }}
</style>
</head>
<body>
  <main class="deck">
    {slides_html}
    <div class="nav">
      <button type="button" onclick="move(-1)">上一页</button>
      <span class="hint" id="hint">{html.escape(title)}</span>
      <button type="button" class="primary" onclick="move(1)">下一页</button>
    </div>
  </main>
<script>
  let cur = 0;
  const slides = [...document.querySelectorAll('.slide')];
  function move(d) {{
    slides[cur].classList.remove('active');
    cur = (cur + d + slides.length) % slides.length;
    slides[cur].classList.add('active');
  }}
  document.addEventListener('keydown', e => {{
    if (e.key === 'ArrowRight') move(1);
    if (e.key === 'ArrowLeft') move(-1);
  }});
</script>
</body>
</html>"""

    workspace = db.get(Workspace, state.workspace_id)
    tenant_id = workspace.tenant_id if workspace is not None else "tenant-default"
    ctx = resolve_workspace_actor(db, state.workspace_id, state.user_id)
    if ctx is None and workspace is not None:
        ctx = WorkspaceContext(
            principal=Principal(state.user_id, state.user_id, tenant_id, "living-agent"),
            workspace=workspace,
            permissions=frozenset(),
        )
    file_rec = store_im_bytes(
        db,
        ctx,
        settings,
        filename=filename,
        content=html_doc.encode("utf-8"),
        mime_type="text/html; charset=utf-8",
        source="living_agent_memoir",
    )
    gateway = ArtifactGatewayService(db, state.workspace_id, state.user_id, tenant_id)
    artifact = gateway.create_artifact(name=title, description=f"{name}第 {day_num} 天的成长回忆录幻灯片")
    version = gateway.publish_version(artifact.id, file_rec.id, release_notes="origin=life_memoir_slides")
    raw_token, _ = gateway.create_share_token(version.id, label="living-agent:memoir")
    share_url = f"/api/v1/artifact-share/{raw_token}"

    diary_entry = AgentDiaryEntry(
        workspace_id=state.workspace_id,
        user_id=state.user_id,
        agent_identity_id=state.id,
        day_number=day_num,
        date_key=now.date().isoformat(),
        weather="晴",
        mood_tags_json=["纪念", "成长"],
        entry_kind="milestone",
        title=f"翻了翻一路走来的日记，做成了《{title}》",
        content=f"今天把从第 1 天到第 {day_num} 天的故事、开心的大红花和认真反思过的日子，全部放进了自己的成长纪念幻灯片里。",
        illustration_kind="milestone_compare",
        illustration_svg=render_diary_svg("milestone_compare", identity_name=name, day_number=day_num),
        related_artifact_id=artifact.id,
        related_artifact_filename=filename,
        related_artifact_url=share_url,
    )
    db.add(diary_entry)
    emit_activity_event(
        db,
        workspace_id=state.workspace_id,
        user_id=state.user_id,
        agent_identity_id=state.id,
        event_type="ARTIFACT_CREATED",
        artifact_id=artifact.id,
        summary=f"生成成长回忆录幻灯片：{title}",
    )
    db.commit()
    db.refresh(diary_entry)
    return LifeMemoirResponse(
        title=title,
        filename=filename,
        artifact_id=artifact.id,
        share_url=share_url,
        chapters_count=len(chapters),
        diary_entry=serialize_diary_entry(diary_entry),
    )


def compute_profile_counts(db: Session, state: AgentSelfState) -> dict[str, int]:
    diaries = int(
        db.scalar(
            select(func.count(AgentDiaryEntry.id)).where(
                AgentDiaryEntry.workspace_id == state.workspace_id,
                AgentDiaryEntry.user_id == state.user_id,
                AgentDiaryEntry.agent_identity_id == state.id,
            )
        )
        or 0
    )
    drawings = int(
        db.scalar(
            select(func.count(AgentDiaryEntry.id)).where(
                AgentDiaryEntry.workspace_id == state.workspace_id,
                AgentDiaryEntry.user_id == state.user_id,
                AgentDiaryEntry.agent_identity_id == state.id,
                AgentDiaryEntry.illustration_kind != "none",
            )
        )
        or 0
    )
    gifts = int(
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
    explorations = int(
        db.scalar(
            select(func.count(AgentActivityLog.id)).where(
                AgentActivityLog.workspace_id == state.workspace_id,
                AgentActivityLog.user_id == state.user_id,
                AgentActivityLog.agent_identity_id == state.id,
                AgentActivityLog.activity_type == "explore",
            )
        )
        or 0
    )
    shared_memories = int(
        db.scalar(
            select(func.count(AgentAutobiographicalMemory.id)).where(
                AgentAutobiographicalMemory.workspace_id == state.workspace_id,
                AgentAutobiographicalMemory.user_id == state.user_id,
                AgentAutobiographicalMemory.agent_identity_id == state.id,
                AgentAutobiographicalMemory.memory_scope == "shared_experience",
            )
        )
        or 0
    )
    return {
        "diaries": diaries,
        "drawings": drawings,
        "gifts": gifts,
        "explorations": explorations,
        "shared_memories": shared_memories,
    }
