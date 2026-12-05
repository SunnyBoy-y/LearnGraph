"""Select the shipped LearnGraph UI references for a product help turn."""

from __future__ import annotations

import re
import unicodedata

from app.services.skill_package import (
    FRONTEND_UI_GUIDE_KEY,
    official_skill_package_files,
    official_skill_spec,
)

_UI_INTENT = re.compile(
    r"在哪|怎么(?:用|找|开|关|进|切换|设置|操作|配置|调)|"
    r"如何(?:找|开|关|进|切换|设置|操作|配置)|找不到|长什么样|看不到|没(?:有|看到|找到)|"
    r"什么(?:意思|作用)|是什么|干什么|做什么|有什么用|(?:是|有什么)(?:什么)?功能|"
    r"哪里|哪个|哪儿|[左右]边|[左右][上下]角|入口|"
    r"where|how (?:do|can|to)|what (?:is|does)|look like|missing"
)
_PRODUCT_UI = re.compile(r"learngraph|学习工作台|主聊天|用量与预算|回顾页面|图谱书架|^.{0,5}设置(?:在|从|入口)")
_UI_ANCHOR = re.compile(r"页面|界面|输入框|按钮|控件|图标|菜单|侧栏|导航|开关|工作台|选项卡|弹窗|button|sidebar|composer|menu|toolbar")
_CHAT_STYLE = re.compile(r"精致(?:解答|回答)|图文回答")
_REFLECTIONS = re.compile(r"成长时间线|ai\s*回顾|回顾(?:页|偏好)|(?:日|周|月)度回顾|(?:每日|每周|每月)回顾")
_TOPICS = (
    ("chat", re.compile(r"精致|图文回答|对话|聊天|输入|麦克风|联网|绘图|推理|生成配置|表情|颜文字|划词|右侧栏|右栏|长程任务|chat|composer|dictation")),
    ("reflections", re.compile(r"回顾|日记|成长时间线|点评风格|候选记忆|线下记录|reflection")),
    ("settings", re.compile(r"设置页|设置入口|设置在哪|怎么进设置|设置菜单|个性化|模型与服务|语音与音频|工具与扩展|技能管理|服务连接|用量与预算|任务模型|记忆与检索|模型配置|配置(?:模型|语音|渠道)|权限管理|mcp|settings|provider")),
    ("pages", re.compile(r"导航|侧栏|图谱|资料|文件|练习|做题|错题|产物|定时|渠道|记忆|工作台|工作区|首页|头像|ta的|pdf|sidebar|graph|library|schedule")),
)
_REFERENCE_BUDGET = 9_000


def frontend_ui_guide_context(text: str, *, origin: str) -> str:
    """Load a read-only built-in Skill without requiring Agent tools or workspace state."""
    if origin != "app":
        return ""
    query = unicodedata.normalize("NFKC", text).casefold()
    topics = [name for name, pattern in _TOPICS if pattern.search(query)]
    chat_style = _CHAT_STYLE.search(query)
    distinctive = chat_style or _REFLECTIONS.search(query) or FRONTEND_UI_GUIDE_KEY in query
    if not distinctive and not (
        _UI_INTENT.search(query)
        and (_UI_ANCHOR.search(query) or _PRODUCT_UI.search(query) or topics)
    ):
        return ""
    files = official_skill_package_files(official_skill_spec(FRONTEND_UI_GUIDE_KEY))
    guide = files["SKILL.md"].decode("utf-8").strip()
    sections = ["LearnGraph built-in UI help (use only for the product interface):\n" + guide]
    remaining = _REFERENCE_BUDGET - len(sections[0])
    if chat_style:
        topics = ["chat", *(topic for topic in topics if topic != "chat")]
    for topic in topics or ["pages"]:
        path = f"references/{topic}.md"
        if path not in files:
            continue
        section = f"### {path}\n" + files[path].decode("utf-8").strip()
        if len(section) + 2 <= remaining:
            sections.append(section)
            remaining -= len(section) + 2
    return "\n\n".join(sections)
