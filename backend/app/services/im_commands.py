"""Deterministic rule-based command dispatcher for IM channels (bypasses LLM inference)."""
from __future__ import annotations

from dataclasses import dataclass
import re
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.domain.im_models import (
    FeishuUserOAuthToken,
    IMBinding,
    IMChannelConfig,
    IMCommandAudit,
    IMInbound,
    IMOutbound,
)
from app.domain.models import ChatSession, utc_now

@dataclass(frozen=True)
class DispatchedCommand:
    name: str
    args: str
    reply: str


@dataclass(frozen=True)
class TaskCommand:
    name: str
    args: str


TASK_COMMAND_HELP = (
    "- 「/tasks」或「#任务」：列出本会话的后台任务\n"
    "- 「/task 编号」或「#进度 编号」：查看真实处理进度\n"
    "- 「/stop 编号」或「#取消任务 编号」：取消指定后台任务；多个任务时必须带编号\n"
    "编号可用任务列表中的前 8 位；/stop 不会中断普通聊天回复。"
)
REPLY_STOP_HELP = "- 「/abort」或「停止回答」：停止当前普通回复；不取消后台任务，也不撤回已发消息\n"
GROUP_COMMAND_HELP = (
    "LearnGraph 群聊帮助：\n"
    "@机器人 提问，或引用机器人在本群的回复继续聊；可发送文字、图片、语音和文件。\n"
    "例如：发完资料后说「后台整理这几份资料，好了发回这里」。\n"
    f"{TASK_COMMAND_HELP}\n"
    f"{REPLY_STOP_HELP}"
    "- 「/?」、「/help」或「#帮助」：立即查看本菜单\n"
    "任务只在当前群聊话题内查询和操作；账号设置请私聊机器人。"
)


COMMAND_HELP_TEXT = (
    "LearnGraph 快捷指令（支持 / 或 # 前缀）：\n"
    "- 「/status」或「#状态」：查看当前渠道、模型、会话与飞书授权状态\n"
    "- 「/model」或「#模型」：查看工作区可用模型列表\n"
    "- 「/model 模型名」或「#切换模型 模型名」：切换当前对话模型（发送 /model default 恢复默认）\n"
    "- 「/new」/「/reset」或「#新对话」/「#重置」：开启新对话，旧聊天记录仍保留\n"
    f"{TASK_COMMAND_HELP}\n"
    f"{REPLY_STOP_HELP}"
    "- 「/feishu」或「#飞书授权」：查看飞书办公生态（文档/日历/任务）授权状态\n"
    "- 「/tts 问题」或「用语音回复」：附带语音条播报回复\n"
    "- 「/?」、「/help」或「#帮助」：立即查看控制指令大全\n"
    "提示：支持直接发送文字、语音条、图片、文件、视频、链接以及引用历史消息；飞书群聊中 @机器人 即可触发。"
)

WELCOME_COMMAND_SUMMARY = (
    "已绑定 LearnGraph！直接发消息就能聊，也可以发送语音、图片或文件。\n"
    "连续发送的内容会先合并处理，引用历史消息可继续追问。\n"
    "发完资料后，可以说「后台整理这些资料，好了发回这里」。\n\n"
    "常用指令：/? 立即查看控制指令大全；/help 也可查看；/new 开始新对话；/tasks 查看后台任务；/task 编号 查进度。\n"
    "取消后台任务用 /stop 编号（不影响普通聊天回复）；也支持 #帮助、#新对话、#任务、#进度。"
    "停止普通回复可发送 /abort 或「停止回答」。"
)


_HELP_RE = re.compile(
    r"^\s*(?:[/#](?:help|帮助|指令|菜单|[?？])|[?？]|帮助|指令|菜单)\s*$",
    re.IGNORECASE,
)
_HELP_WIDTH_TRANSLATION = str.maketrans({code: code - 0xFEE0 for code in range(0xFF01, 0xFF5F)})
_STATUS_RE = re.compile(
    r"^\s*(?:[/#](?:status|状态|信息|详情)|查看状态|当前状态)\s*$",
    re.IGNORECASE,
)
_NEW_CHAT_RE = re.compile(
    r"^\s*(?:[/#](?:new|clear|reset|新对话|重置)|新对话|开启新对话|清空上下文|重置对话)\s*$",
    re.IGNORECASE,
)
_MODEL_LIST_RE = re.compile(
    r"^\s*(?:[/#](?:models?|模型|模型列表)|查看模型|有哪些模型|当前模型|模型列表)\s*$",
    re.IGNORECASE,
)
_MODEL_SWITCH_RE = re.compile(
    r"^\s*(?:[/#](?:model|switch|切换模型)\s+|(?:切换(?:模型|到|为)?|换(?:成|用)?(?:模型)?|使用模型)\s*[:：]?\s*)(.+?)\s*$",
    re.IGNORECASE,
)
_FEISHU_AUTH_RE = re.compile(
    r"^\s*(?:[/#](?:feishu|oauth|飞书授权)|飞书授权状态)\s*$",
    re.IGNORECASE,
)
_TASK_COMMAND_RE = re.compile(
    r"^[/#](tasks|task|stop|cancel|任务|进度|停止任务|取消任务)(?:[ \t]+([^\r\n]*))?$",
    re.IGNORECASE,
)
_SLASH_COMMAND_RE = re.compile(r"^/([a-z][a-z_-]*)(?:[ \t]+[^\r\n]*)?$", re.IGNORECASE)
_REPLY_STOP_RE = re.compile(r"^(?:[/#](?:abort|停止回答|停止回复)|停止回答|停止回复|stop answering|stop replying)$", re.IGNORECASE)


def is_reply_stop_command(text: str) -> bool:
    return bool(_REPLY_STOP_RE.fullmatch((text or "").strip().rstrip("。.!！").strip()))


def parse_task_command(text: str) -> TaskCommand | None:
    match = _TASK_COMMAND_RE.fullmatch((text or "").strip())
    if not match:
        return None
    name = match[1].casefold()
    if name in {"tasks", "任务"}:
        action = "list"
    elif name in {"task", "进度"}:
        action = "status"
    else:
        action = "cancel"
    return TaskCommand(action, (match[2] or "").strip())


def is_help_command(text: str) -> bool:
    # Normalize only for recognition; keep the original message and command arguments intact.
    normalized = (text or "").translate(_HELP_WIDTH_TRANSLATION).strip()
    normalized = re.sub(r"[ \t\u3000]+", "", normalized)
    return bool(_HELP_RE.fullmatch(normalized))


def is_read_only_command(text: str) -> bool:
    stripped = (text or "").strip()
    task = parse_task_command(stripped)
    return bool(
        is_help_command(stripped) or _STATUS_RE.fullmatch(stripped)
        or _MODEL_LIST_RE.fullmatch(stripped) or _FEISHU_AUTH_RE.fullmatch(stripped)
        or (task and task.name in {"list", "status"})
    )


def _looks_like_command(text: str) -> bool:
    match = _SLASH_COMMAND_RE.fullmatch(text)
    # /tts is handled by the inbound media parser, not the local command menu.
    return bool(match and match[1].casefold() not in {"tts", "bind"})


def is_deterministic_command(text: str) -> bool:
    stripped = (text or "").strip()
    if not stripped:
        return False
    return bool(
        is_help_command(stripped)
        or _STATUS_RE.match(stripped)
        or _NEW_CHAT_RE.match(stripped)
        or _MODEL_LIST_RE.match(stripped)
        or _MODEL_SWITCH_RE.match(stripped)
        or _FEISHU_AUTH_RE.match(stripped)
        or parse_task_command(stripped)
        or is_reply_stop_command(stripped)
        or _looks_like_command(stripped)
        or stripped in {"恢复默认模型", "使用默认模型"}
    )


def list_workspace_chat_models(db: Session, workspace_id: str) -> list[tuple[str, str, str]]:
    from app.services.im_channels import _list_workspace_chat_models

    return _list_workspace_chat_models(db, workspace_id)


def _record_audit(
    db: Session,
    *,
    binding: IMBinding,
    command_name: str,
    raw_text: str,
    args_text: str,
    result_text: str,
    status: str = "executed",
) -> None:
    channel = "wechat" if binding.connection.startswith("wechat:") else "feishu"
    try:
        with db.begin_nested():
            db.add(
                IMCommandAudit(
                    workspace_id=binding.workspace_id,
                    user_id=binding.user_id,
                    binding_id=binding.id,
                    connection=binding.connection,
                    channel=channel,
                    sender=binding.sender,
                    command_name=command_name,
                    raw_text=raw_text[:1000],
                    args_text=args_text[:500],
                    result_text=result_text[:4000],
                    status=status,
                )
            )
            db.flush()
        db.commit()
    except Exception:
        pass


def _build_status_reply(db: Session, binding: IMBinding, *, current_inbound_id: str | None = None) -> str:
    channel_label = "个人微信 (iLink)" if binding.connection.startswith("wechat:") else "飞书 (OpenAPI)"
    model_label = binding.preferred_model_id or "工作区默认模型"
    session_title = "未开启（下一条消息将自动创建）"
    if binding.session_id:
        chat = db.get(ChatSession, binding.session_id)
        session_title = f"{chat.title} ({binding.session_id[:8]})" if chat else binding.session_id[:8]
    pending = select(func.count()).select_from(IMInbound).where(
        IMInbound.binding_id == binding.id, IMInbound.status == "queued"
    )
    if current_inbound_id:
        pending = pending.where(IMInbound.id != current_inbound_id)
    queued_in = db.scalar(pending) or 0
    queued_out = db.scalar(
        select(func.count()).select_from(IMOutbound)
        .join(IMInbound, IMOutbound.id == IMInbound.id)
        .where(IMInbound.binding_id == binding.id, IMOutbound.status.in_(("queued", "sending")))
    ) or 0
    queue_state = f"处理中或排队 {queued_in} 条，待发送 {queued_out} 条" if (queued_in or queued_out) else "空闲"

    provider = "wechat" if binding.connection.startswith("wechat:") else "feishu"
    cfg = db.scalar(
        select(IMChannelConfig).where(
            IMChannelConfig.provider == provider,
            IMChannelConfig.workspace_id == binding.workspace_id,
            IMChannelConfig.user_id == binding.user_id,
        )
    )
    conn_state = "已启用" if (cfg and cfg.enabled) else "环境变量/未配置"

    try:
        oauth = db.scalar(
            select(FeishuUserOAuthToken).where(
                FeishuUserOAuthToken.workspace_id == binding.workspace_id,
                FeishuUserOAuthToken.user_id == binding.user_id,
            )
        )
    except Exception:
        oauth = None
    if oauth:
        who = oauth.name or oauth.open_id or "已授权用户"
        oauth_state = f"已授权 ({who})"
    else:
        oauth_state = "未授权（仅应用身份，个人文档/日历需在网页端授权）"

    return (
        "LearnGraph 通道运行状态：\n"
        f"- 当前渠道：{channel_label}\n"
        f"- 通道状态：{conn_state}（队列：{queue_state}）\n"
        f"- 当前模型：{model_label}\n"
        f"- 绑定会话：{session_title}\n"
        f"- 飞书个人生态授权：{oauth_state}"
    )


def dispatch_im_command(
    db: Session, binding: IMBinding, text: str, *, current_inbound_id: str | None = None, group: bool = False
) -> DispatchedCommand | None:
    """Match and execute deterministic IM commands with `/` or `#` prefixes without invoking LLM."""
    stripped = (text or "").strip()
    if not stripped:
        return None

    if is_help_command(stripped):
        reply = GROUP_COMMAND_HELP if group else COMMAND_HELP_TEXT
        _record_audit(db, binding=binding, command_name="help", raw_text=stripped, args_text="", result_text=reply)
        return DispatchedCommand(name="help", args="", reply=reply)

    if parse_task_command(stripped) or is_reply_stop_command(stripped):
        # Task controls require the verified conversation scope, not just the account binding.
        return None
    if group and is_deterministic_command(stripped):
        return DispatchedCommand(
            name="private_only", args="",
            reply="这条指令在群聊中不可用。账号、模型和私聊会话设置仅可在私聊中操作。\n发送 /help 查看群聊菜单，/tasks 查看本话题后台任务。",
        )

    if _STATUS_RE.match(stripped):
        reply = _build_status_reply(db, binding, current_inbound_id=current_inbound_id)
        _record_audit(db, binding=binding, command_name="status", raw_text=stripped, args_text="", result_text=reply)
        return DispatchedCommand(name="status", args="", reply=reply)

    if _FEISHU_AUTH_RE.match(stripped):
        oauth = db.scalar(
            select(FeishuUserOAuthToken).where(
                FeishuUserOAuthToken.workspace_id == binding.workspace_id,
                FeishuUserOAuthToken.user_id == binding.user_id,
            )
        )
        if oauth:
            who = oauth.name or oauth.open_id or "飞书用户"
            reply = f"飞书办公生态已授权：{who}\n当前可直接通过对话操作云文档、知识库、多维表格、日历与任务。"
        else:
            reply = (
                "当前尚未完成飞书个人 OAuth 授权。\n"
                "请打开 LearnGraph 网页端「设置 → 工具与扩展 → 消息渠道 → 飞书 → 飞书个人生态授权」完成授权，"
                "授权后即可在微信、飞书或网页端直接读写您的个人云文档、日历和任务。"
            )
        _record_audit(db, binding=binding, command_name="feishu_auth", raw_text=stripped, args_text="", result_text=reply)
        return DispatchedCommand(name="feishu_auth", args="", reply=reply)

    if _NEW_CHAT_RE.match(stripped):
        if binding.session_id:
            old_chat = db.get(ChatSession, binding.session_id)
            if old_chat and old_chat.title in {"微信 · 学习助手", "飞书 · 学习助手"}:
                stamp = utc_now().strftime("%m-%d %H:%M")
                old_chat.title = f"{old_chat.title}（{stamp}）"
        binding.session_id = None
        db.commit()
        reply = "已开启新对话，旧聊天记录仍保留。请直接发送你的新问题。"
        _record_audit(db, binding=binding, command_name="new_chat", raw_text=stripped, args_text="", result_text=reply)
        return DispatchedCommand(name="new_chat", args="", reply=reply)

    if _MODEL_LIST_RE.match(stripped):
        candidates = list_workspace_chat_models(db, binding.workspace_id)
        current = binding.preferred_model_id or "工作区默认模型"
        if not candidates:
            reply = f"当前模型：{current}\n工作区暂未配置可用的对话模型。"
        else:
            lines = [f"当前模型：{current}", "可用模型列表："]
            for pid, pname, mid in candidates[:20]:
                mark = "（当前）" if (binding.preferred_provider_id, binding.preferred_model_id) == (pid, mid) else ""
                lines.append(f"- {mid}（{pname}）{mark}")
            lines.append("发送「#切换模型 模型名」或「/model 模型名」即可切换，发送「/model default」恢复默认。")
            reply = "\n".join(lines)
        _record_audit(db, binding=binding, command_name="model_list", raw_text=stripped, args_text="", result_text=reply)
        return DispatchedCommand(name="model_list", args="", reply=reply)

    match = _MODEL_SWITCH_RE.match(stripped)
    if not match:
        if stripped in {"恢复默认模型", "使用默认模型"}:
            binding.preferred_provider_id = None
            binding.preferred_model_id = None
            db.commit()
            reply = "已恢复使用工作区默认模型。"
            _record_audit(db, binding=binding, command_name="model_switch", raw_text=stripped, args_text="default", result_text=reply)
            return DispatchedCommand(name="model_switch", args="default", reply=reply)
        if _looks_like_command(stripped):
            reply = "没有识别这条指令。发送 /help 查看菜单；查看后台任务用 /tasks，开始新对话用 /new。"
            return DispatchedCommand(name="unknown", args="", reply=reply)
        return None

    target = match.group(1).strip()
    target = re.sub(r"\s*模型\s*$", "", target).strip()
    if not target:
        return None
    if target.casefold() in {"default", "reset", "默认", "默认模型"}:
        binding.preferred_provider_id = None
        binding.preferred_model_id = None
        db.commit()
        reply = "已恢复使用工作区默认模型。"
        _record_audit(db, binding=binding, command_name="model_switch", raw_text=stripped, args_text=target, result_text=reply)
        return DispatchedCommand(name="model_switch", args=target, reply=reply)

    candidates = list_workspace_chat_models(db, binding.workspace_id)
    if not candidates:
        reply = "工作区暂未配置可用的对话模型，请先在 LearnGraph 网页端启用模型 Provider。"
        _record_audit(db, binding=binding, command_name="model_switch", raw_text=stripped, args_text=target, result_text=reply, status="not_found")
        return DispatchedCommand(name="model_switch", args=target, reply=reply)

    needle = target.casefold()
    matches = [c for c in candidates if f"{c[0]}:{c[2]}" == target]
    if not matches:
        matches = [c for c in candidates if c[2] == target]
    if not matches:
        matches = [c for c in candidates if c[2].casefold() == needle]
    if not matches:
        matches = [c for c in candidates if needle in c[2].casefold() or needle in c[1].casefold()]
    if len(matches) > 1:
        choices = "\n".join(f"{name}：/model {pid}:{mid}" for pid, name, mid in matches[:20])
        reply = f"匹配到多个模型，请指定供应商和模型：\n{choices}"
        _record_audit(db, binding=binding, command_name="model_switch", raw_text=stripped, args_text=target, result_text=reply, status="ambiguous")
        return DispatchedCommand(name="model_switch", args=target, reply=reply)
    if not matches:
        preview = "、".join(c[2] for c in candidates[:10])
        reply = f"未找到匹配的模型「{target}」。\n当前可用模型：{preview}"
        _record_audit(db, binding=binding, command_name="model_switch", raw_text=stripped, args_text=target, result_text=reply, status="not_found")
        return DispatchedCommand(name="model_switch", args=target, reply=reply)

    pid, pname, mid = matches[0]
    binding.preferred_provider_id = pid
    binding.preferred_model_id = mid
    db.commit()
    reply = f"已切换模型为：{mid}（{pname}）。后续消息将使用该模型回答。"
    _record_audit(db, binding=binding, command_name="model_switch", raw_text=stripped, args_text=target, result_text=reply)
    return DispatchedCommand(name="model_switch", args=target, reply=reply)
