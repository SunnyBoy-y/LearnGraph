"""Deterministic rule-based command dispatcher for IM channels (bypasses LLM inference)."""
from __future__ import annotations

from dataclasses import dataclass
import re
from sqlalchemy import select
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


COMMAND_HELP_TEXT = (
    "LearnGraph 快捷指令（支持 / 或 # 前缀，本地规则直出、不消耗 AI）：\n"
    "- 「/status」或「#状态」：查看当前渠道、模型、会话与飞书授权状态\n"
    "- 「/model」或「#模型」：查看工作区可用模型列表\n"
    "- 「/model 模型名」或「#切换模型 模型名」：切换当前对话模型（发送 /model default 恢复默认）\n"
    "- 「/new」/「/reset」或「#新对话」/「#重置」：开启新对话并清空上下文\n"
    "- 「/feishu」或「#飞书授权」：查看飞书办公生态（文档/日历/任务）授权状态\n"
    "- 「/tts 问题」或「用语音回复」：附带语音条播报回复\n"
    "- 「/help」或「#帮助」：随时查看本指令菜单\n"
    "提示：支持直接发送文字、语音条、图片、文件、视频、链接以及引用历史消息；飞书群聊中 @机器人 即可触发。"
)

WELCOME_COMMAND_SUMMARY = (
    "已绑定 LearnGraph！现在可以直接发送文字、语音、图片、文件、视频或链接开始对话。\n\n"
    f"{COMMAND_HELP_TEXT}"
)


_HELP_RE = re.compile(
    r"^\s*(?:[/#](?:help|帮助|指令|菜单)|\?|帮助|指令|菜单)\s*$",
    re.IGNORECASE,
)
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


def is_deterministic_command(text: str) -> bool:
    stripped = (text or "").strip()
    if not stripped:
        return False
    return bool(
        _HELP_RE.match(stripped)
        or _STATUS_RE.match(stripped)
        or _NEW_CHAT_RE.match(stripped)
        or _MODEL_LIST_RE.match(stripped)
        or _MODEL_SWITCH_RE.match(stripped)
        or _FEISHU_AUTH_RE.match(stripped)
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


def _build_status_reply(db: Session, binding: IMBinding) -> str:
    channel_label = "个人微信 (iLink)" if binding.connection.startswith("wechat:") else "飞书 (OpenAPI)"
    model_label = binding.preferred_model_id or "工作区默认模型"
    session_title = "未开启（下一条消息将自动创建）"
    if binding.session_id:
        chat = db.get(ChatSession, binding.session_id)
        session_title = f"{chat.title} ({binding.session_id[:8]})" if chat else binding.session_id[:8]
    queued_in = db.scalar(
        select(IMInbound.id).where(IMInbound.binding_id == binding.id, IMInbound.status == "queued").limit(1)
    )
    queued_out = db.scalar(
        select(IMOutbound.id)
        .join(IMInbound, IMOutbound.id == IMInbound.id)
        .where(IMInbound.binding_id == binding.id, IMOutbound.status.in_(("queued", "sending")))
        .limit(1)
    )
    queue_state = "有任务处理中" if (queued_in or queued_out) else "空闲"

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
        "LearnGraph 通道运行状态（规则直出，未经过 AI）：\n"
        f"- 当前渠道：{channel_label}\n"
        f"- 通道状态：{conn_state}（队列：{queue_state}）\n"
        f"- 当前模型：{model_label}\n"
        f"- 绑定会话：{session_title}\n"
        f"- 飞书个人生态授权：{oauth_state}"
    )


def dispatch_im_command(db: Session, binding: IMBinding, text: str) -> DispatchedCommand | None:
    """Match and execute deterministic IM commands with `/` or `#` prefixes without invoking LLM."""
    stripped = (text or "").strip()
    if not stripped:
        return None

    if _HELP_RE.match(stripped):
        reply = COMMAND_HELP_TEXT
        _record_audit(db, binding=binding, command_name="help", raw_text=stripped, args_text="", result_text=reply)
        return DispatchedCommand(name="help", args="", reply=reply)

    if _STATUS_RE.match(stripped):
        reply = _build_status_reply(db, binding)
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
        reply = "已开启新对话，当前上下文已重置。请直接发送你的新问题。"
        _record_audit(db, binding=binding, command_name="new_chat", raw_text=stripped, args_text="", result_text=reply)
        return DispatchedCommand(name="new_chat", args="", reply=reply)

    if _MODEL_LIST_RE.match(stripped):
        candidates = list_workspace_chat_models(db, binding.workspace_id)
        current = binding.preferred_model_id or "工作区默认模型"
        if not candidates:
            reply = f"当前模型：{current}\n工作区暂未配置可用的对话模型。"
        else:
            lines = [f"当前模型：{current}", "可用模型列表："]
            for _pid, pname, mid in candidates[:20]:
                mark = "（当前）" if binding.preferred_model_id == mid else ""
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
    chosen = next((c for c in candidates if c[2].casefold() == needle), None)
    if chosen is None:
        chosen = next((c for c in candidates if needle in c[2].casefold() or needle in c[1].casefold()), None)
    if chosen is None:
        preview = "、".join(c[2] for c in candidates[:10])
        reply = f"未找到匹配的模型「{target}」。\n当前可用模型：{preview}"
        _record_audit(db, binding=binding, command_name="model_switch", raw_text=stripped, args_text=target, result_text=reply, status="not_found")
        return DispatchedCommand(name="model_switch", args=target, reply=reply)

    pid, pname, mid = chosen
    binding.preferred_provider_id = pid
    binding.preferred_model_id = mid
    db.commit()
    reply = f"已切换模型为：{mid}（{pname}）。后续消息将使用该模型回答。"
    _record_audit(db, binding=binding, command_name="model_switch", raw_text=stripped, args_text=target, result_text=reply)
    return DispatchedCommand(name="model_switch", args=target, reply=reply)
