"""Pure admission and compilation of time/condition partitions."""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta, timezone
from itertools import product
from math import prod
import re
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

DIMENSIONS = ("course", "node", "stage", "task_type", "audience", "mode")
NO_STORE = re.compile(r"(?:不要|请勿|别|禁止|不许)(?:再|把.{1,15})?(?:记住|记成|记下|记录|保存|存入|长期记|记到)|do not (?:remember|store)", re.I)
NOT_SELF = re.compile(r"(?:材料|文档|原文|示例|例子)(?:里|中)?(?:写着|说|如下|[:：])|(?:老师|别人|他|她|朋友)说|转发[:：]|如果|假如|假设|角色扮演|不是不|[?？]")
PREFERENCE = re.compile(r"(?:^|[，,。;；]|但(?:是)?|而)\s*(?:用户|我)?(?:更|最|很|一直|通常|平时)?(不|并不|没)?(?:喜欢|偏好)([^，,。;；！？!?\n]+)")
ORDER = re.compile(r"先(?:给|讲|看|用|举|来|列|说|从)?(?:一个|个|出)?(反例|例子|示例|举例|概念|理论|定义|图示|图解)")
_OBJECT = r"(?:课程|作业|笔记|练习册|项目|课题|专业|学期|学习目标|母语|昵称|名字|称呼)"
_ATTRIBUTE = r"(?:名称|代号|主题|方向|编号)"
PERSONAL_FIELD = re.compile(
    rf"^(?:(?:之前说错了|刚才说错了|更正(?:一下)?|纠正一下|从今天起|从现在起)\s*[，,:：]?\s*)?"
    rf"(?:我|用户)的({_OBJECT}{_ATTRIBUTE}?)\s*(?:是|叫|为|改成|改为|改用)\s*([^。；;！？?！\n]{{1,80}})[。.!！]?$"
)
SINGLE_ATTRIBUTE = re.compile(
    rf"(?:请问)?我(?:之前(?:说|提到)过)?的({_OBJECT})的?({_ATTRIBUTE})(?:是|叫)?(?:什么|啥|多少)[？?。]?"
)
ORDER_VALUES = {"反例": "counterexample_first", "例子": "example_first", "示例": "example_first", "举例": "example_first",
                "概念": "concept_first", "理论": "concept_first", "定义": "concept_first", "图示": "diagram_first", "图解": "diagram_first"}


def preference_atoms(text: str) -> list[tuple[str, bool, int, int]]:
    if NOT_SELF.search(text) or NO_STORE.search(text) or not re.search(r"(?:我|用户)(?:更|最|很|一直|通常|平时)?(?:不|并不|没)?(?:喜欢|偏好)", text):
        return []
    return [(m[2].strip(), not m[1], m.start(), m.end()) for m in PREFERENCE.finditer(text) if m[2].strip()]


def resolve_option(text: str, lists: list[tuple[str, str]], reply_to: str | None = None) -> str | None:
    match = re.search(r"第([一二三四五六七八九1-9])个", text)
    candidates = [body for key, body in lists if not reply_to or key == reply_to]
    if not match or len(candidates) != 1:
        return None
    index = int(match[1]) if match[1].isdigit() else "一二三四五六七八九".index(match[1])+1
    items = re.findall(rf"(?:^|[\n；;，, ])\s*{index}[.、:：)） ]*([^\n；;，,]+)", candidates[0])
    orders = ORDER.findall(items[0]) if len(items) == 1 else []
    return ORDER_VALUES.get(orders[0]) if len(orders) == 1 else None


@dataclass(frozen=True)
class Admission:
    decision: str
    reason: str
    uses: tuple[str, ...] = ()
    score: int = 0


def decide(text: str, *, source_error: str | None, permitted: bool, explicit: bool = False,
           usage: str = "fact", manual_only: bool = False, repeated=False, novel=True) -> Admission:
    if not permitted:
        return Admission("DROP", "DENY_SCOPE")
    if manual_only or NO_STORE.search(text):
        return Admission("LOCAL", "LOCAL_ONLY", ("turn",))
    if source_error:
        return Admission("DROP", source_error)
    if not explicit and NOT_SELF.search(text):
        return Admission("DROP", "NOT_ASSERTION")
    if usage == "task_episode":
        return Admission("HISTORY", "EVENT_ONLY", ("history",))
    if usage == "hypothesis":
        return Admission("HYPOTHESIS", "WAIT_EVIDENCE", ("research",))
    if not explicit and re.search(r"这次|这道题|仅本轮|本次|临时", text):
        return Admission("LOCAL", "LOCAL_ONLY", ("turn",))
    actionable = bool(PERSONAL_FIELD.fullmatch(text.strip()) or ORDER.search(text) or preference_atoms(text) or re.search(
        r"(?:我|用户)(?:现在|最近|以前)?(?:是|有|在|住|叫|不|每|正|会|能|学|复习|打算|计划|需要|希望|习惯|开发|做过|完成)|以后|今后|请记住|\bI\b", text, re.I))
    score = 2*actionable + int(repeated) + int(usage in {"fact", "preference", "instruction", "plan"}) + int(novel)
    if explicit or score >= 4:
        return Admission("ACCEPT", "VERIFIED_SOURCE", ("answer", "history", "display"), score)
    return Admission("LOCAL" if score >= 2 else "DROP", "NO_INCREMENT", (), score)


def calendar_interval(day: date, zone: str | None, clock: time | None = None, *, fold: int | None = None):
    if not zone:
        return None
    try:
        tz = ZoneInfo(zone)
    except (ValueError, ZoneInfoNotFoundError):
        return None
    naive = datetime.combine(day, clock or time.min)
    if fold is None and naive.replace(tzinfo=tz, fold=0).utcoffset() != naive.replace(tzinfo=tz, fold=1).utcoffset():
        return None
    start = naive.replace(tzinfo=tz, fold=fold or 0).astimezone(timezone.utc)
    if start.astimezone(tz).replace(tzinfo=None) != naive:
        return None
    end = (naive + timedelta(days=1)).replace(tzinfo=tz).astimezone(timezone.utc) if clock is None else None
    return start, end


def plan_result(status: str | None) -> str:
    return status if status in {"completed", "cancelled"} else "unknown"


def relative_day(text: str, asserted_at: datetime, zone: str | None):
    if not zone or asserted_at.tzinfo is None:
        return None
    try:
        local = asserted_at.astimezone(ZoneInfo(zone)).date()
    except (ValueError, ZoneInfoNotFoundError):
        return None
    match = re.search(r"今天|明天|后天|下周[一二三四五六日]|\d{1,3}天后", text)
    if not match:
        return None
    expr = match[0]
    if expr.startswith("下周"):
        days = 7 - local.weekday() + "一二三四五六日".index(expr[-1])
    elif expr.endswith("天后"):
        days = int(expr[:-2])
    else:
        days = {"今天": 0, "明天": 1, "后天": 2}[expr]
    return calendar_interval(local + timedelta(days=days), zone)


@dataclass(frozen=True)
class Claim:
    key: str
    value: str
    start: str
    end: str | None = None
    condition: dict[str, str] = field(default_factory=dict)
    transition: str = "ASSERT"
    target: str = ""
    temporary: bool = False


def compile_cells(claims: list[Claim], *, conflicts=None) -> list[dict]:
    """Compile disjoint leaves once; later reads only select a precomputed leaf."""
    corrected = {c.target for c in claims if c.transition == "CORRECTS"}
    claims = [c for c in claims if c.key not in corrected]
    axes = {d: sorted({c.condition[d] for c in claims if d in c.condition}) for d in DIMENSIONS}
    axes = {k: [*v, None] for k, v in axes.items() if v}
    # Preserve unrelated leaves on overflow. A truncated value must never fall
    # through to the wildcard leaf (including queries missing that dimension).
    omitted = {}
    while prod(map(len, axes.values())) > 32:
        key = max(axes, key=lambda k: len(axes[k]))
        omitted.setdefault(key, []).append(axes[key].pop(-2))
    cells = []
    for values in product(*axes.values()):
        leaf = dict(zip(axes, values))
        subset = [c for c in claims if all(leaf.get(k) == v for k, v in c.condition.items())]
        points = sorted({p for c in subset for p in (c.start, c.end) if p is not None})
        for i, start in enumerate(points):
            end = points[i+1] if i+1 < len(points) else None
            applicable = [c for c in subset if c.start <= start and (c.end is None or start < c.end)]
            winners = []
            for c in applicable:
                if any(c.condition.items() < other.condition.items() for other in applicable):
                    continue
                if any(other.condition == c.condition and (
                    (other.temporary and not c.temporary) or
                    (other.transition == "SUPERSEDES" and c.start < other.start and not c.temporary
                     and not other.temporary and (not other.target or c.key == other.target))) for other in applicable):
                    continue
                winners.append(c)
            unique = len({c.value for c in winners}) == 1
            if conflicts is not None and winners and not unique:
                # Never expose contested IDs in the answer partition.
                for i, left in enumerate(winners):
                    for right in winners[i+1:]:
                        if left.value != right.value:
                            conflicts.add(tuple(sorted((left.key, right.key))))
            ids = sorted(c.key for c in winners) if unique else []
            state = "unique" if unique else "blocked" if winners else "empty"
            if cells and cells[-1]["end"] == start and (cells[-1]["condition"], cells[-1]["ids"], cells[-1]["state"]) == (leaf, ids, state):
                cells[-1]["end"] = end
            else:
                cells.append({"condition": leaf, "start": start, "end": end, "state": state, "ids": ids})
    if omitted:
        cells.append({"condition": {}, "start": "", "end": None, "state": "blocked", "ids": [],
                      "reason": "partition_limit", "omitted": omitted})
    return cells


def select_cell(cells: list[dict], at: str, condition: dict) -> dict | None:
    if cells and (omitted := cells[-1].get("omitted")):
        if any(k not in condition or condition[k] in values for k, values in omitted.items()):
            return cells[-1]
        cells = cells[:-1]
    axes = defaultdict_sets(cells)
    matches = [cell for cell in cells if cell["start"] <= at and (not cell["end"] or at < cell["end"])
               and all(k not in condition or v == (condition[k] if condition[k] in axes[k] else None)
                       for k, v in cell["condition"].items())]
    if not matches or any((item["state"], item["ids"]) != (matches[0]["state"], matches[0]["ids"]) for item in matches):
        return None
    if any(k not in condition for k in matches[0]["condition"]) and len(matches) < prod(
            len(v) for k, v in axes.items() if k not in condition):
        return None
    return matches[0]


def defaultdict_sets(cells):
    axes = {}
    for cell in cells:
        for k, v in cell["condition"].items():
            # A conditional-only rule has no materialized wildcard row. It
            # still has an implicit empty leaf when the caller omits the axis.
            axes.setdefault(k, {None}).add(v)
    return axes
