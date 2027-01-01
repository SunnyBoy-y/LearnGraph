"""Request-scoped memory applicability. Importance never substitutes for relevance.

No provider calls: this gate deliberately abstains when historical context would
invent a new requirement. Task evidence and user preferences remain distinct.
"""
from __future__ import annotations

from dataclasses import dataclass
from collections import OrderedDict
from hashlib import sha256
import math
import re
import threading
import unicodedata

from app.services.memory_decisions import PERSONAL_FIELD, SINGLE_ATTRIBUTE


_PREFERENCE = re.compile(r"喜欢|偏好|习惯|更愿意|总是|热衷|钟爱|爱好|最爱|喜爱|感兴趣|\b(?:prefers?|likes?|enjoys?|favorite|favourite)\b", re.I)
_STYLE = re.compile(
    r"图文并茂|图文|配图|图片|图表|图解|图示|插图|可视化|流式\s*svg|svg|html|markdown|交互卡片|卡片|"
    r"竖屏|横屏|手机|移动端|桌面端|清晰|可读|易读|排版|格式|布局|尺寸|字号|字幕|无障碍|减少动态|减少动画|"
    r"简洁|简短|精炼|详细|深入|通俗|大白话|分步|步骤|讲解|解释|多举例|举例|例子|示例|案例|类比|对比|总结|要点|列表|结构化|"
    r"丰富|充实|快速|高效|冗长|拖沓|纯文字|文字|表格|代码|公式|中文|英文|双语|"
    r"\b(?:concise|brief|detailed|step-by-step|explanations?|examples?|subtitles|accessible|"
    r"visual|diagrams?|charts?|illustrations?|cards?|interactive|svg|html|markdown|tables?|mobile|readable|clear|format|layout|fast|rich)\b",
    re.I,
)
_DURABLE_PRESENTATION = re.compile(
    r"^(?:(?:我|用户)?(?:希望|要求)\s*)?(?:以后|今后|往后|从现在起|长期|每次)\s*[,，:：]?\s*"
    r"(?:请\s*)?(?:你|助手)?\s*(?:在|给我)?\s*(?:(?:回答|回复|讲解|解释|输出)(?:时)?|使用|用)"
    r"|^(?:from now on|in future)\s*[:,]?\s*(?:please\s+)?(?:reply|respond|explain|answer)\b",
    re.I,
)
_TASK = re.compile(r"做过|完成过|开发过|制作过|正在|这次|本次|当前任务|项目|任务|客户|作业|帮朋友|替别人|\b(?:project|assignment|client|working on|built|created)\b", re.I)
_THIRD_PARTY_BIO = re.compile(r"(?:儿子|女儿|父亲|母亲|爸爸|妈妈|妻子|丈夫|配偶|同事|家人)", re.I)
_FOR_OTHERS_TASK = re.compile(r"帮朋友|替别人|客户|作业", re.I)
_RECALL = re.compile(r"继续|接着|上次|之前.{0,8}(?:做|聊|说|项目|任务)|做过什么|回顾|\b(?:resume|continue|previous|last time|recall)\b", re.I)
_SELF_RECALL = re.compile(
    r"(?:我是谁|我叫(?:什么|啥)|我的名字|你记得我|你知道我是谁|关于我|你了解我|"
    r"我有(?:什么|啥)(?:事情|事|背景|信息|记录|记忆|偏好|喜好)|我有哪些(?:记忆|偏好|喜好|事情)|"
    r"你记得(?:我|什么|啥)|"
    r"\b(?:who\s+am\s+i|what\s+is\s+my\s+name|what\s+do\s+you\s+(?:know|remember)\s+about\s+me)\b)",
    re.I,
)
_PERSONALIZE = re.compile(r"(?:按|根据|结合|参考).{0,12}(?:我的|我).{0,8}(?:喜好|偏好|口味|喜欢)|(?:我喜欢|我的偏好).{0,8}(?:题材|主题|风格)|\b(?:my preferences|my taste|personaliz\w*)\b", re.I)
_NO_PERSONALIZE = re.compile(r"(?:不要|不用|别|无需).{0,16}(?:偏好|喜好|个性化)|\b(?:don't|do not|without)\b.{0,20}(?:personaliz|preferences)", re.I)
_NEW_TASK = re.compile(r"换个(?:任务|主题|话题)|另一个(?:任务|主题)|重新开始|从头开始|(?:这次|现在|今天)(?:做|制作|改做|换)|(?:不要|别|不再).{0,4}继续|\b(?:new task|new topic|start over|don't continue|do not continue)\b", re.I)
_STOP = {"用户", "喜欢", "偏好", "请你", "帮我", "做个", "一个", "制作", "生成", "实现", "需要", "希望", "之前", "上次", "继续", "记忆", "内容", "the", "and", "for", "user", "likes", "prefer", "please", "make", "create", "want"}


_TONE = re.compile(r"温暖|温和|友善|自然|口语化|正式|语气|\b(?:warm(?:er)?|friendly|natural|tone)\b", re.I)
_RESPONSE_WORD = re.compile(r"回答|回复|讲解|解释|输出|表达|语气|\b(?:reply|respond|explain|answer|responses?|answers?|explanations?|tone)\b", re.I)


def _presentation_only(content: str) -> bool:
    remaining = _DURABLE_PRESENTATION.sub("", content.strip())
    if _RESPONSE_WORD.search(content):
        remaining = _TONE.sub("", remaining)
    remaining = _STYLE.sub("", remaining)
    for filler in (
        "用户", "明确", "表示", "喜欢", "偏好", "习惯", "希望", "要求", "倾向", "总是", "每次", "必须",
        "尽可能", "尽量", "应该", "保持", "采用", "使用", "通过", "具体", "先", "再", "理解", "抽象概念", "概念",
        "学习", "介绍", "方式", "形式", "风格", "教学", "进行", "提供", "生成", "制作", "设计", "配合",
        "辅助", "组成", "配有", "适配", "保证", "避免", "导致", "看不清", "过小", "观感", "复合", "助手",
        "回答", "回复", "输出", "呈现", "展示", "表达", "内容", "语言", "不要", "不要太", "不要用",
        "100%", "既", "又", "或者", "或", "并", "并且", "而且", "来", "由", "按", "以", "中", "内",
        "请", "用", "做", "要", "都", "能", "会", "我", "更", "很", "太", "不", "的", "地", "得", "和", "与", "一点",
    ):
        remaining = remaining.replace(filler, "")
    remaining = re.sub(r"\b(?:user|i|prefer|prefers|like|likes|use|keep|responses?|answers?|explanations?|and|with|a|the)\b", "", remaining, flags=re.I)
    return not re.search(r"[\w\u3400-\u9fff]", remaining)


def is_durable_presentation_request(text: str) -> bool:
    text = unicodedata.normalize("NFKC", text).strip()
    if re.fullmatch(r"(?:以后|今后|我希望|用户希望)(?:讲|解释|学习)?(?:[\w]{1,15}时?)?先(?:给|讲|看|用|举)?(?:反例|例子|示例|举例|概念|理论|定义|图示|图解)[。.!！]?", text):
        return not re.search(r"假设|如果|不要|不能|别|不先|说过|他说|她说|转发", text)
    prefix = _DURABLE_PRESENTATION.match(text)
    if not prefix or _TASK.search(text):
        return False
    style = text[prefix.end():]
    return bool((_STYLE.search(style) or _TONE.search(style)) and _presentation_only(text))


def terms(text: str) -> set[str]:
    value = unicodedata.normalize("NFKC", text).casefold()
    tokens = set(re.findall(r"[a-z0-9_]{2,}", value))
    for part in re.findall(r"[\u3400-\u9fff]+", value):
        tokens.update(part[index:index + 2] for index in range(len(part) - 1))
    return tokens - _STOP


def lexical_relevance(query: str, content: str) -> float:
    left, right = terms(query), terms(content)
    return len(left & right) / math.sqrt(len(left) * len(right)) if left and right else 0.0


_classifications = OrderedDict()
_classification_lock = threading.Lock()


def classify_memory(content: str, memory_type: str = "semantic_memory") -> dict[str, str | int]:
    # Only the code-versioned text classification is stable. Never cache the
    # text, a user's policy, evidence verification or applicability decision.
    key = (memory_type, sha256(content.encode("utf-8")).digest())
    with _classification_lock:
        cached = _classifications.get(key)
        if cached is not None:
            _classifications.move_to_end(key)
            return cached.copy()
    result = _classify_memory(content, memory_type)
    with _classification_lock:
        _classifications[key] = result.copy()
        if len(_classifications) > 4096:
            _classifications.popitem(last=False)
    return result


def broad_recall(query: str) -> bool:
    return bool(_SELF_RECALL.search(query) or _PERSONALIZE.search(query) or _RECALL.search(query)
                or re.search(r"偏好|喜好|喜欢什么|喜欢啥|口味是什么|what.{0,12}(?:like|prefer)", query, re.I))


def possible_presentation_preference(content: str, memory_type: str) -> bool:
    """Cheap superset of presentation preferences, including pre-projection records."""
    return (memory_type == "learning_preference" or bool(_PREFERENCE.search(content))
            or bool(_DURABLE_PRESENTATION.match(unicodedata.normalize("NFKC", content).strip())))


def _classify_memory(content: str, memory_type: str) -> dict[str, str | int]:
    if memory_type == "external_reference":
        return {"version": 1, "role": "fact", "status": "observed", "allowed_effect": "context"}
    if memory_type in {"event_summary", "decision", "strategy_effectiveness"}:
        return {"version": 1, "role": "task_episode", "status": "observed", "allowed_effect": "task_context"}
    durable = is_durable_presentation_request(content)
    presentation = durable or (
        bool(_STYLE.search(content) or (_RESPONSE_WORD.search(content) and _TONE.search(content)))
        and _presentation_only(content)
    )
    if (_PREFERENCE.search(content) or durable
        or (memory_type == "learning_preference" and presentation)) and not _TASK.search(content):
        effect = "presentation" if presentation else "theme_suggestion"
        return {"version": 1, "role": "preference", "status": "explicit", "allowed_effect": effect}
    if memory_type == "learning_preference":
        return {"version": 1, "role": "hypothesis", "status": "candidate", "allowed_effect": "none"}
    if _TASK.search(content) and not (
        memory_type == "semantic_memory"
        and _THIRD_PARTY_BIO.search(content)
        and not _FOR_OTHERS_TASK.search(content)
    ):
        return {"version": 1, "role": "task_episode", "status": "observed", "allowed_effect": "task_context"}
    return {"version": 1, "role": "fact", "status": "observed", "allowed_effect": "context"}


def _explicit_theme(query: str) -> set[str]:
    match = re.search(r"(?:做|制作|生成|设计)(?:一个|一段|一部|个)?([^，。！？\n]{1,18}?)(?:动画|游戏|视频|故事|海报|网站)", query)
    if not match:
        return set()
    text = match.group(1)
    for filler in ("一个", "一段", "个", "简单", "基础", "好看", "我的", "喜欢", "主题", "题材", "按", "根据", "偏好", "喜好", "的"):
        text = text.replace(filler, "")
    return terms(text)


@dataclass(frozen=True)
class UsageDecision:
    allowed: bool
    reason: str
    relevance: float
    allowed_effect: str = "none"


def memory_usage(
    query: str, content: str, *, memory_type: str = "semantic_memory",
    policy: dict | None = None, same_task: bool = False,
    same_conversation: bool = False, semantic: float = 0.0,
    preference_verified: bool = True,
    lexical_override: float = 0.0,
    temporal_match: bool = False,
) -> UsageDecision:
    # Classify the text too: metadata may only narrow permissions, never turn
    # an obvious subject preference into a universal presentation rule.
    inferred = classify_memory(content, memory_type)
    stored = policy if isinstance(policy, dict) else {}
    role = str(stored.get("role") or inferred["role"])
    effect = str(inferred["allowed_effect"])
    stale_hypothesis = (
        preference_verified
        and stored.get("role") == "hypothesis"
        and inferred["role"] == "preference"
        and inferred["allowed_effect"] == "presentation"
    )
    if not stale_hypothesis and (stored.get("allowed_effect") == "none" or role == "hypothesis"):
        return UsageDecision(False, "unconfirmed_preference", 0.0)
    if stale_hypothesis:
        role = str(inferred["role"])
    if stored.get("role") == "task_episode":
        effect = "task_context"
    lexical = max(lexical_relevance(query, content), max(0.0, min(1.0, lexical_override)))
    relevance = max(lexical, max(0.0, min(1.0, semantic)))
    for denied in re.findall(r"(?:不要|不用|别用|排除|不想要|\bwithout\b)\s*([^，。！？\n]{1,18})", query, re.I):
        if terms(denied) & terms(content):
            return UsageDecision(False, "current_request_excludes_memory", relevance)
    recalling = bool(_RECALL.search(query)) and not _NEW_TASK.search(query)
    personalized = bool(_PERSONALIZE.search(query)) and not _NO_PERSONALIZE.search(query)
    self_recall = bool(_SELF_RECALL.search(query))
    if inferred["role"] == "preference" or role == "preference":
        if _NO_PERSONALIZE.search(query):
            return UsageDecision(False, "personalization_disabled_by_current_request", relevance)
        if not preference_verified:
            return UsageDecision(False, "unconfirmed_preference", relevance)
        if temporal_match:
            return UsageDecision(True, "temporal_recall", max(relevance, 0.65), "context")
        if effect == "presentation":
            topic = re.search(r"(?:以后|今后)(?:讲|解释|学习)([\w]{1,15}?)先", content)
            if topic and topic[1].removesuffix("时") not in query and not (self_recall or recalling):
                return UsageDecision(False, "other_teaching_topic", relevance)
            return UsageDecision(True, "presentation_only", max(relevance, 0.35), effect)
        # A request to use established tastes explicitly authorizes suggestions,
        # not a claim that the chosen subject was specified by the user.
        if personalized:
            theme = _explicit_theme(query)
            if theme and not theme.intersection(terms(content)):
                return UsageDecision(False, "current_topic_overrides_preference", relevance)
            return UsageDecision(True, "personalized_suggestion", max(relevance, 0.35), "theme_suggestion")
        preference_recall = re.search(
            r"(?:我|我的).{0,8}(?:喜欢什么|喜欢啥|偏好是什么|偏好是啥|喜好是什么|喜好是啥|口味是什么|有(?:什么|啥)?(?:偏好|喜好)|偏好|喜好)|"
            r"(?:回顾|列出).{0,8}(?:偏好|喜好)|what.{0,12}(?:like|prefer)",
            query,
            re.I,
        )
        if preference_recall or self_recall or (recalling and lexical_relevance(query, content) >= 0.12):
            return UsageDecision(True, "explicit_preference_recall", max(relevance, 0.35), "context")
        return UsageDecision(False, "theme_requires_current_authorization", relevance)
    if temporal_match:
        return UsageDecision(True, "temporal_recall", max(relevance, 0.65), "context")
    field = PERSONAL_FIELD.fullmatch(content.strip())
    if (field and re.search(r'(?:我|自己).{0,12}(?:喜欢|偏好|爱好|喜好).{0,24}(?:[?？]|吗|什么|哪些)', query)
            and not self_recall and not personalized and not same_task
            and not (terms(query) & (terms(field[1]) | terms(field[2])))
            and not re.search(r'[,，、：:]|和|以及',field[2])):
        # Embedding similarity alone cannot turn an unrelated identifier into a taste.
        return UsageDecision(False, 'unrelated_personal_attribute', relevance)
    if field and (asked := SINGLE_ATTRIBUTE.fullmatch(query.strip())):
        # Keep compound assertions and open-ended questions on the normal path.
        if (field[1].startswith(asked[1]) and field[1] not in (asked[1], asked[1] + asked[2])
                and not re.search(r"[,，、：:]|和|以及|编号|代号|名称|方向|主题", field[2])):
            return UsageDecision(False, "other_personal_attribute", relevance)
    if role == "task_episode" or effect == "task_context":
        if (field and field[1] in query.replace("的", "") and re.search(r"我的|我(?:之前|曾经)?(?:说|提到)过", query)
                and re.search(r"什么|哪[个些]|叫啥|是啥|回顾|查一下", query) and not _NEW_TASK.search(query)):
            return UsageDecision(True, "explicit_task_attribute_recall", max(relevance, .35), "task_context")
        if not recalling and not (same_task and relevance >= 0.2 and not _NEW_TASK.search(query)):
            return UsageDecision(False, "episode_requires_task_continuation", relevance)
        if same_task or (same_conversation and recalling):
            return UsageDecision(True, "task_continuation", max(relevance, 0.35), "task_context")
    if self_recall:
        return UsageDecision(True, "self_profile_recall", max(relevance, 0.45), effect)
    if recalling and (same_task or same_conversation):
        return UsageDecision(True, "scoped_recall", max(relevance, 0.35), effect)
    if lexical < 0.12 and semantic < 0.38:
        return UsageDecision(False, "irrelevant_to_current_request", relevance)
    return UsageDecision(True, "relevant_context", relevance, effect)


def evidence_has_preference(text: str, statement: str) -> bool:
    """Do not promote task frequency, silence or assistant output to taste."""
    from app.services.memory_decisions import NOT_SELF, preference_atoms
    if NOT_SELF.search(text):
        return False
    actual = {(obj, sign) for obj, sign, *_ in preference_atoms(text)}
    proposed = {(obj, sign) for obj, sign, *_ in preference_atoms(statement)}
    if proposed and actual:
        return proposed <= actual and not _TASK.search(text)
    if re.search(r"不喜欢|不偏好|不爱|不习惯|don.t like", text, re.I):
        return False
    substance = terms(statement) - terms("用户喜欢用户偏好")
    return any(_PREFERENCE.search(clause) and not _TASK.search(clause) and bool(substance & terms(clause))
               for clause in re.split(r"[，,。.!?；;\n]", text))


def usage_instruction(effect: str) -> str:
    if effect == "presentation":
        return "仅可调整表达、解释或无障碍呈现，不得据此改变主题、功能和当前需求。"
    if effect == "theme_suggestion":
        return "只可作为用户已授权的个性化建议，不得声称用户本次指定了该主题。"
    if effect == "task_context":
        return "仅用于恢复被明确继续的任务，不得推断成用户长期偏好。"
    return "仅作与当前请求相关的事实背景，不得增加用户未提出的需求。"
