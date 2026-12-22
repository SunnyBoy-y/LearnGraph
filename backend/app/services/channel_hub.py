"""Channel Hub service: independent external channel ledger, unified outbound attribution, and dual-mode send."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

from app.api.deps import WorkspaceContext
from app.core.config import Settings
from app.core.errors import AppError
from app.services.experimental_features import living_agent_enabled, require_living_agent_enabled
from app.domain.im_models import (
    ChannelConversation,
    ChannelDeliveryRecord,
    ChannelMessage,
    ChannelMessagePart,
    IMBinding,
    IMOutbound,
)
from app.domain.living_agent_models import AgentSelfState
from app.domain.models import ChatSession, DurableJob, Message, MessageSubmission, Workspace, utc_now
from app.services.channel_rich_content import INTERNAL_PART_TYPES, SNAPSHOT_PART_TYPE, completed_reply_text, display_parts, legacy_source_parts, source_parts


PLATFORM_TITLES = {
    "wechat": "微信 · 学习助手",
    "feishu": "飞书 · 学习助手",
}

RETRYABLE_STATUSES = frozenset({"failed", "partial_failed", "pending"})


def platform_from_connection(connection: str) -> str:
    if connection.startswith("wechat:"):
        return "wechat"
    if connection.startswith("feishu:"):
        return "feishu"
    return connection.split(":", 1)[0] or "unknown"


def default_channel_title(platform: str) -> str:
    return PLATFORM_TITLES.get(platform, f"{platform} · 渠道")


def format_message_preview(text: str | None, media_parts: list[dict[str, Any]] | None = None) -> str:
    clean = (text or "").strip()
    if clean:
        first_line = clean.splitlines()[0].strip()
        if len(first_line) > 120:
            return first_line[:119] + "…"
        return first_line
    parts = list(media_parts or [])
    if not parts:
        return ""
    if len(parts) == 1:
        kind = str(parts[0].get("kind") or parts[0].get("part_type") or "file")
        filename = str(parts[0].get("filename") or "").strip()
        labels = {"image": "[图片]", "audio": "[语音]", "video": "[视频]", "card": "[卡片]", "file": "[文件]"}
        prefix = labels.get(kind, "[附件]")
        return f"{prefix} {filename}".strip() if filename else prefix
    return f"已发送 {len(parts)} 个附件"


def ensure_channel_conversation(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    platform: str,
    connection: str,
    external_conversation_id: str,
    default_session_id: str | None = None,
    title: str | None = None,
) -> ChannelConversation:
    conv = db.scalar(
        select(ChannelConversation).where(
            ChannelConversation.workspace_id == workspace_id,
            ChannelConversation.user_id == user_id,
            ChannelConversation.platform == platform,
            ChannelConversation.external_conversation_id == external_conversation_id,
        )
    )
    if conv is None:
        conv = ChannelConversation(
            workspace_id=workspace_id,
            user_id=user_id,
            platform=platform,
            connection=connection,
            external_conversation_id=external_conversation_id,
            title=title or default_channel_title(platform),
            default_session_id=default_session_id,
        )
        db.add(conv)
        db.flush()
    else:
        if connection and conv.connection != connection:
            conv.connection = connection
        if default_session_id and conv.default_session_id != default_session_id:
            conv.default_session_id = default_session_id
        if title and not conv.title:
            conv.title = title
    return conv


def ensure_conversation_for_binding(db: Session, binding: IMBinding) -> ChannelConversation:
    platform = platform_from_connection(binding.connection)
    conv = ensure_channel_conversation(
        db,
        workspace_id=binding.workspace_id,
        user_id=binding.user_id,
        platform=platform,
        connection=binding.connection,
        external_conversation_id=binding.sender,
        default_session_id=binding.session_id,
    )
    if conv.agent_identity_id != binding.agent_identity_id:
        conv.agent_identity_id = binding.agent_identity_id
    return conv


def _touch_conversation(
    conv: ChannelConversation,
    *,
    text: str | None,
    media_parts: list[dict[str, Any]] | None,
    at: datetime | None = None,
) -> None:
    conv.last_message_at = at or utc_now()
    conv.hidden_from_hub = False
    # Persist visibility even when the conversation was loaded before a concurrent deletion.
    flag_modified(conv, "hidden_from_hub")
    preview = format_message_preview(text, media_parts)
    if preview:
        conv.last_message_preview = preview


def record_inbound_channel_message(
    db: Session,
    *,
    binding: IMBinding,
    conversation: ChannelConversation | None = None,
    external_message_id: str | None,
    text: str,
    media_parts: list[dict[str, Any]] | None = None,
    reply_to_preview: dict[str, Any] | None = None,
    reply_to_message_id: str | None = None,
) -> ChannelMessage:
    conv = conversation if conversation is not None else ensure_conversation_for_binding(db, binding)
    if external_message_id:
        existing = db.scalar(
            select(ChannelMessage).where(
                ChannelMessage.conversation_id == conv.id,
                ChannelMessage.direction == "inbound",
                ChannelMessage.external_message_id == external_message_id,
            )
        )
        if existing is not None:
            return existing

    msg = ChannelMessage(
        workspace_id=binding.workspace_id,
        conversation_id=conv.id,
        direction="inbound",
        sender_role="user",
        external_message_id=external_message_id,
        source_kind="channel_chat",
        source_session_id=conv.default_session_id,
        source_title=conv.title,
        text=(text or "").strip(),
        reply_to_preview=reply_to_preview,
        reply_to_message_id=reply_to_message_id,
        delivery_status="delivered",
    )
    db.add(msg)
    db.flush()

    for idx, item in enumerate(media_parts or []):
        if not isinstance(item, dict):
            continue
        db.add(
            ChannelMessagePart(
                workspace_id=binding.workspace_id,
                channel_message_id=msg.id,
                ordinal=idx,
                part_type=str(item.get("kind") or item.get("part_type") or "file"),
                file_id=str(item.get("file_id") or "").strip() or None,
                filename=str(item.get("filename") or "").strip() or None,
                mime_type=str(item.get("mime_type") or "").strip() or None,
                payload={
                    k: v
                    for k, v in item.items()
                    if k not in {"kind", "part_type", "file_id", "filename", "mime_type"}
                }
                or None,
                delivery_status="delivered",
            )
        )

    _touch_conversation(conv, text=msg.text, media_parts=media_parts)
    db.flush()
    return msg


def sync_inbound_message_parts(
    db: Session,
    *,
    binding: IMBinding,
    conversation: ChannelConversation | None = None,
    external_message_id: str,
    resolved_files: list[dict[str, Any]],
    transcript_text: str | None = None,
) -> None:
    """Attach stored workspace file_ids and ASR transcript to a previously recorded inbound ChannelMessage."""
    if not external_message_id:
        return
    conv = conversation if conversation is not None else ensure_conversation_for_binding(db, binding)
    msg = db.scalar(
        select(ChannelMessage).where(
            ChannelMessage.conversation_id == conv.id,
            ChannelMessage.direction == "inbound",
            ChannelMessage.external_message_id == external_message_id,
        )
    )
    if msg is None:
        return
    if conv.default_session_id and not msg.source_session_id:
        msg.source_session_id = conv.default_session_id
    if transcript_text and not msg.text:
        msg.text = transcript_text.strip()
        _touch_conversation(conv, text=msg.text, media_parts=resolved_files)

    existing_parts = list(
        db.scalars(
            select(ChannelMessagePart)
            .where(ChannelMessagePart.channel_message_id == msg.id)
            .order_by(ChannelMessagePart.ordinal.asc())
        )
    )
    if existing_parts and resolved_files:
        for idx, file_info in enumerate(resolved_files):
            if idx < len(existing_parts):
                existing_parts[idx].file_id = file_info.get("file_id") or existing_parts[idx].file_id
                existing_parts[idx].filename = file_info.get("filename") or existing_parts[idx].filename
                existing_parts[idx].mime_type = file_info.get("mime_type") or existing_parts[idx].mime_type
    elif resolved_files:
        for idx, file_info in enumerate(resolved_files):
            db.add(
                ChannelMessagePart(
                    workspace_id=binding.workspace_id,
                    channel_message_id=msg.id,
                    ordinal=idx,
                    part_type=str(file_info.get("kind") or "file"),
                    file_id=file_info.get("file_id"),
                    filename=file_info.get("filename"),
                    mime_type=file_info.get("mime_type"),
                    delivery_status="delivered",
                )
            )
    db.flush()


def create_outbound_channel_message(
    db: Session,
    *,
    binding: IMBinding,
    conversation: ChannelConversation | None = None,
    text: str | None,
    media_parts: list[dict[str, Any]] | None = None,
    external_message_id: str | None = None,
    source_kind: str = "channel_chat",
    source_session_id: str | None = None,
    source_message_id: str | None = None,
    source_message_version_id: str | None = None,
    source_title: str | None = None,
    sender_role: str = "assistant",
    sender_agent_identity_id: str | None = None,
    delivery_mode: str = "relay",
    idempotency_key: str | None = None,
    initial_status: str = "pending",
) -> tuple[ChannelMessage, ChannelDeliveryRecord]:
    conv = conversation if conversation is not None else ensure_conversation_for_binding(db, binding)
    resolved_title = source_title
    if not resolved_title and source_session_id:
        chat = db.get(ChatSession, source_session_id)
        if chat is not None and chat.title:
            resolved_title = chat.title
    if not resolved_title:
        if source_kind == "direct_send":
            resolved_title = "渠道中心 · 直接发送"
        elif source_kind == "scheduled_task":
            resolved_title = "定时任务"
        else:
            resolved_title = conv.title

    msg = ChannelMessage(
        workspace_id=binding.workspace_id,
        conversation_id=conv.id,
        direction="outbound",
        sender_role=sender_role,
        external_message_id=external_message_id,
        source_kind=source_kind,
        sender_agent_identity_id=sender_agent_identity_id,
        delivery_mode=delivery_mode or "relay",
        source_session_id=source_session_id,
        source_message_id=source_message_id,
        source_title=resolved_title,
        text=(text or "").strip(),
        delivery_status=initial_status,
    )
    db.add(msg)
    db.flush()

    for idx, item in enumerate(media_parts or []):
        if not isinstance(item, dict):
            continue
        db.add(
            ChannelMessagePart(
                workspace_id=binding.workspace_id,
                channel_message_id=msg.id,
                ordinal=idx,
                part_type=str(item.get("kind") or item.get("part_type") or "file"),
                file_id=str(item.get("file_id") or "").strip() or None,
                filename=str(item.get("filename") or "").strip() or None,
                mime_type=str(item.get("mime_type") or "").strip() or None,
                payload={
                    k: v
                    for k, v in item.items()
                    if k not in {"kind", "part_type", "file_id", "filename", "mime_type", "_part_ordinal"}
                }
                or None,
                delivery_status=initial_status,
            )
        )

    rich_parts = source_parts(db, workspace_id=binding.workspace_id,
        session_id=source_session_id, message_id=source_message_id, message_version_id=source_message_version_id)
    if rich_parts:
        db.add(ChannelMessagePart(workspace_id=binding.workspace_id, channel_message_id=msg.id,
            ordinal=len(media_parts or []), part_type=SNAPSHOT_PART_TYPE,
            payload={"parts": rich_parts}, delivery_status="not_applicable"))

    record = ChannelDeliveryRecord(
        workspace_id=binding.workspace_id,
        channel_message_id=msg.id,
        idempotency_key=idempotency_key,
        status=initial_status,
        retry_count=0,
        last_attempt_at=utc_now() if initial_status == "sending" else None,
    )
    db.add(record)
    _touch_conversation(conv, text=msg.text, media_parts=media_parts)
    db.flush()
    return msg, record


def update_outbound_delivery_status(
    db: Session,
    *,
    channel_message_id: str | None = None,
    external_message_id: str | None = None,
    workspace_id: str | None = None,
    status: str,
    receipt: str | None = None,
    error_code: str | None = None,
    error_message: str | None = None,
    increment_retry: bool = False,
    part_outcomes: list[tuple[int, str, str | None, str | None]] | None = None,
) -> ChannelMessage | None:
    msg: ChannelMessage | None = None
    if channel_message_id:
        msg = db.get(ChannelMessage, channel_message_id)
    elif external_message_id and workspace_id:
        msg = db.scalar(
            select(ChannelMessage).where(
                ChannelMessage.workspace_id == workspace_id,
                ChannelMessage.direction == "outbound",
                ChannelMessage.external_message_id == external_message_id,
            )
        )
    if msg is None:
        return None

    msg.delivery_status = status
    if status in {"accepted", "delivered"}:
        msg.error_code = None
        msg.error_message = None
    else:
        if error_code is not None:
            msg.error_code = error_code
        if error_message is not None:
            msg.error_message = error_message

    record = db.scalar(
        select(ChannelDeliveryRecord).where(ChannelDeliveryRecord.channel_message_id == msg.id)
    )
    if record is None:
        record = ChannelDeliveryRecord(
            workspace_id=msg.workspace_id,
            channel_message_id=msg.id,
            status=status,
            retry_count=0,
        )
        db.add(record)
    record.status = status
    if receipt:
        record.platform_receipt = receipt
    if status in {"sending", "accepted", "delivered", "partial_failed", "failed"}:
        record.last_attempt_at = utc_now()
    if increment_retry:
        record.retry_count = (record.retry_count or 0) + 1
    if status in {"accepted", "delivered"}:
        record.error_code = None
        record.error_message = None
    else:
        if error_code is not None:
            record.error_code = error_code
        if error_message is not None:
            record.error_message = error_message

    parts = list(
        db.scalars(
            select(ChannelMessagePart)
            .where(ChannelMessagePart.channel_message_id == msg.id)
            .order_by(ChannelMessagePart.ordinal.asc())
        )
    )
    if part_outcomes:
        outcome_map = {ord_idx: (st, ext_id, err) for ord_idx, st, ext_id, err in part_outcomes}
        for part in parts:
            if part.part_type in INTERNAL_PART_TYPES:
                continue
            if part.ordinal in outcome_map:
                st, ext_id, err = outcome_map[part.ordinal]
                part.delivery_status = st
                if ext_id:
                    part.external_item_id = ext_id
                part.error_message = err
            elif status in {'accepted', 'delivered', 'failed'} and part.delivery_status not in {'accepted', 'delivered'}:
                part.delivery_status = status
                part.error_message = error_message if status == 'failed' else None
    elif status in {"sending", "accepted", "delivered", "failed"}:
        for part in parts:
            if part.part_type in INTERNAL_PART_TYPES:
                continue
            if part.delivery_status not in {"accepted", "delivered"}:
                part.delivery_status = status
                if status == "failed" and error_message:
                    part.error_message = error_message
                elif status in {"accepted", "delivered"}:
                    part.error_message = None

    db.flush()
    return msg


def _serialize_dt(dt: datetime | None) -> str | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.isoformat()


def _serialize_message(
    msg: ChannelMessage,
    parts: list[ChannelMessagePart],
    record: ChannelDeliveryRecord | None,
    *,
    existing_session_ids: set[str],
    legacy_rich_parts: list[dict] | None = None,
) -> dict[str, Any]:
    snapshot = next((part for part in parts if part.part_type == SNAPSHOT_PART_TYPE), None)
    rich_parts = display_parts((snapshot.payload or {}).get("parts", [])) if snapshot else (legacy_rich_parts or [])
    return {
        "id": msg.id,
        "conversation_id": msg.conversation_id,
        "direction": msg.direction,
        "sender_role": msg.sender_role,
        "external_message_id": msg.external_message_id,
        "source_kind": msg.source_kind,
        "sender_agent_identity_id": msg.sender_agent_identity_id,
        "delivery_mode": msg.delivery_mode or "relay",
        "source_session_id": msg.source_session_id,
        "source_session_exists": bool(msg.source_session_id and msg.source_session_id in existing_session_ids),
        "source_message_id": msg.source_message_id,
        "source_title": msg.source_title,
        "text": msg.text,
        "rich_parts": rich_parts,
        "reply_to_message_id": msg.reply_to_message_id,
        "reply_to_preview": ({key: value for key, value in msg.reply_to_preview.items() if not key.startswith("_lg_")} or None)
            if isinstance(msg.reply_to_preview, dict) else msg.reply_to_preview,
        "delivery_status": msg.delivery_status,
        "error_code": msg.error_code,
        "error_message": msg.error_message,
        "retry_count": record.retry_count if record else 0,
        "platform_receipt": record.platform_receipt if record else None,
        "can_retry": msg.direction == "outbound" and msg.delivery_status in RETRYABLE_STATUSES,
        "created_at": _serialize_dt(msg.created_at),
        "updated_at": _serialize_dt(msg.updated_at),
        "parts": [
            {
                "id": part.id,
                "ordinal": part.ordinal,
                "part_type": part.part_type,
                "file_id": part.file_id,
                "filename": part.filename,
                "mime_type": part.mime_type,
                "payload": part.payload,
                "delivery_status": part.delivery_status,
                "external_item_id": part.external_item_id,
                "error_message": part.error_message,
            }
            for part in parts
            if part.part_type not in INTERNAL_PART_TYPES
        ],
    }


def list_hub_conversations(
    db: Session,
    settings: Settings,
    *,
    workspace_id: str,
    user_id: str,
) -> dict[str, Any]:
    from app.api.routers.im import _feishu_status, _wechat_status
    from app.services.im_channels import _resolve_proactive_target

    workspace = db.get(Workspace, workspace_id)
    is_personal = bool(
        workspace is not None
        and workspace.workspace_kind == "personal"
        and workspace.owner_user_id == user_id
    )
    if not is_personal:
        return {
            "personal_workspace": False,
            "durable_queue_enabled": settings.durable_queue_enabled,
            "conversations": [],
            "platforms": {},
        }

    feishu_stat = _feishu_status(db, settings, workspace_id, user_id, True)
    wechat_stat = _wechat_status(db, settings, workspace_id, user_id, True)
    proactive_map = {
        "wechat": _resolve_proactive_target(db, settings, provider="wechat", workspace_id=workspace_id, user_id=user_id),
        "feishu": _resolve_proactive_target(db, settings, provider="feishu", workspace_id=workspace_id, user_id=user_id),
    }

    # Ensure active bindings have a ChannelConversation row.
    created_any = False
    for provider in ("wechat", "feishu"):
        binding: IMBinding | None = proactive_map[provider].get("_binding")
        if binding is not None:
            before = db.scalar(
                select(ChannelConversation.id).where(
                    ChannelConversation.workspace_id == workspace_id,
                    ChannelConversation.user_id == user_id,
                    ChannelConversation.platform == provider,
                    ChannelConversation.external_conversation_id == binding.sender,
                )
            )
            ensure_conversation_for_binding(db, binding)
            if before is None:
                created_any = True
    if created_any:
        db.commit()

    convs = list(
        db.scalars(
            select(ChannelConversation)
            .where(
                ChannelConversation.workspace_id == workspace_id,
                ChannelConversation.user_id == user_id,
                ChannelConversation.hidden_from_hub.is_(False),
            )
            .order_by(ChannelConversation.last_message_at.desc(), ChannelConversation.created_at.desc())
        )
    )

    counts_rows = db.execute(
        select(ChannelMessage.conversation_id, func.count(ChannelMessage.id))
        .where(ChannelMessage.workspace_id == workspace_id)
        .group_by(ChannelMessage.conversation_id)
    ).all()
    count_map = {row[0]: int(row[1]) for row in counts_rows}

    status_by_platform = {"feishu": feishu_stat, "wechat": wechat_stat}
    identities = list(
        db.scalars(
            select(AgentSelfState).where(
                AgentSelfState.workspace_id == workspace_id,
                AgentSelfState.user_id == user_id,
            )
        )
    ) if living_agent_enabled(db, workspace_id) else []
    identity_map = {row.id: row for row in identities}
    items: list[dict[str, Any]] = []
    for conv in convs:
        stat = status_by_platform.get(conv.platform, {})
        pro = proactive_map.get(conv.platform, {})
        active_binding: IMBinding | None = pro.get("_binding")
        is_active_binding = bool(
            active_binding is not None
            and active_binding.sender == conv.external_conversation_id
        )
        conn_status = stat.get("connection_status", "disconnected") if is_active_binding else "disconnected"
        resolved_agent_id = (
            active_binding.agent_identity_id
            if is_active_binding and active_binding is not None
            else conv.agent_identity_id
        )
        agent_row = identity_map.get(resolved_agent_id) if resolved_agent_id else None
        items.append({
            "id": conv.id,
            "platform": conv.platform,
            "title": conv.title,
            "connection": conv.connection,
            "external_conversation_id": conv.external_conversation_id,
            "agent_identity_id": agent_row.id if agent_row is not None else None,
            "agent_identity": (
                {
                    "id": agent_row.id,
                    "identity_name": agent_row.identity_name,
                    "avatar_color": agent_row.avatar_color or "amber",
                    "persona_archetype": agent_row.persona_archetype,
                    "companion_style": agent_row.companion_style,
                    "bio_text": agent_row.bio_text or "",
                    "enabled": bool(agent_row.enabled),
                }
                if agent_row is not None
                else None
            ),
            "configured": bool(stat.get("configured")) if is_active_binding else False,
            "bound": is_active_binding,
            "connected": is_active_binding and conn_status == "connected",
            "connection_status": conn_status,
            "session_expired": bool(stat.get("session_expired")) if is_active_binding else False,
            "can_send": bool(pro.get("can_send")) if is_active_binding else False,
            "can_send_reason": pro.get("reason") if is_active_binding else "not_bound",
            "has_context_token": bool(pro.get("has_context_token")) if is_active_binding else False,
            "last_error": stat.get("last_error") if is_active_binding else None,
            "default_session_id": conv.default_session_id or (active_binding.session_id if is_active_binding and active_binding else None),
            "preferred_provider_id": stat.get("preferred_provider_id") if is_active_binding else None,
            "preferred_model_id": stat.get("preferred_model_id") if is_active_binding else None,
            "active_reply_in_progress": bool(stat.get("active_reply_in_progress")) if is_active_binding else False,
            "last_message_at": _serialize_dt(conv.last_message_at),
            "last_message_preview": conv.last_message_preview or "",
            "message_count": count_map.get(conv.id, 0),
        })

    return {
        "personal_workspace": True,
        "durable_queue_enabled": settings.durable_queue_enabled,
        "conversations": items,
        "platforms": {
            "wechat": wechat_stat,
            "feishu": feishu_stat,
        },
    }


def set_channel_agent_binding(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    conversation_id: str | None = None,
    platform: str | None = None,
    agent_identity_id: str | None = None,
) -> dict[str, Any]:
    """Bind or unbind a channel (WeChat/Feishu) to a specific AgentIdentity without touching normal chats."""
    clean_agent_id = (agent_identity_id or "").strip() or None
    agent_row: AgentSelfState | None = None
    if clean_agent_id is not None:
        require_living_agent_enabled(db, workspace_id)
        agent_row = db.scalar(
            select(AgentSelfState).where(
                AgentSelfState.id == clean_agent_id,
                AgentSelfState.workspace_id == workspace_id,
                AgentSelfState.user_id == user_id,
            )
        )
        if agent_row is None:
            raise AppError(404, "agent_identity_not_found", "指定的智能体不存在")

    conv: ChannelConversation | None = None
    if conversation_id:
        conv = db.scalar(
            select(ChannelConversation).where(
                ChannelConversation.id == conversation_id,
                ChannelConversation.workspace_id == workspace_id,
                ChannelConversation.user_id == user_id,
            )
        )
        if conv is None:
            raise AppError(404, "channel_conversation_not_found", "未找到对应的渠道会话")
        resolved_platform = conv.platform
    else:
        resolved_platform = (platform or "").strip().casefold()
        if resolved_platform not in {"wechat", "feishu"}:
            raise AppError(422, "channel_platform_invalid", "渠道仅支持 wechat 或 feishu")
        conv = db.scalar(
            select(ChannelConversation).where(
                ChannelConversation.workspace_id == workspace_id,
                ChannelConversation.user_id == user_id,
                ChannelConversation.platform == resolved_platform,
            )
        )

    bindings = list(
        db.scalars(
            select(IMBinding).where(
                IMBinding.workspace_id == workspace_id,
                IMBinding.user_id == user_id,
                IMBinding.connection.like(f"{resolved_platform}:%"),
            )
        )
    )
    if conv is None and not bindings:
        raise AppError(404, "channel_not_bound", f"{resolved_platform} 尚未绑定，请先连接渠道")

    for b in bindings:
        b.agent_identity_id = clean_agent_id
    if conv is not None:
        conv.agent_identity_id = clean_agent_id
    db.commit()

    return {
        "platform": resolved_platform,
        "conversation_id": conv.id if conv is not None else None,
        "agent_identity_id": clean_agent_id,
        "agent_identity": (
            {
                "id": agent_row.id,
                "identity_name": agent_row.identity_name,
                "avatar_color": agent_row.avatar_color or "amber",
                "persona_archetype": agent_row.persona_archetype,
                "companion_style": agent_row.companion_style,
                "bio_text": agent_row.bio_text or "",
                "enabled": bool(agent_row.enabled),
            }
            if agent_row is not None
            else None
        ),
    }


def delete_hub_conversation(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    conversation_id: str,
) -> None:
    # Keep the conversation identity so polling cannot recreate a deleted row
    # from the still-active binding. Recording a new message shows it again.
    deleted_id = db.scalar(
        update(ChannelConversation)
        .where(
            ChannelConversation.id == conversation_id,
            ChannelConversation.workspace_id == workspace_id,
            ChannelConversation.user_id == user_id,
        )
        .values(hidden_from_hub=True, last_message_at=None, last_message_preview="")
        .returning(ChannelConversation.id)
    )
    if deleted_id is None:
        raise AppError(404, "channel_conversation_not_found", "未找到对应的渠道会话")
    db.execute(delete(ChannelMessage).where(ChannelMessage.conversation_id == deleted_id))
    db.commit()


def list_hub_messages(
    db: Session,
    *,
    workspace_id: str,
    user_id: str,
    conversation_id: str,
    q: str | None = None,
    limit: int = 80,
) -> dict[str, Any]:
    conv = db.get(ChannelConversation, conversation_id)
    if conv is None or conv.workspace_id != workspace_id or conv.user_id != user_id or conv.hidden_from_hub:
        raise AppError(404, "channel_conversation_not_found", "Channel conversation not found")

    clamped_limit = max(1, min(limit, 200))
    stmt = select(ChannelMessage).where(ChannelMessage.conversation_id == conv.id)
    clean_q = (q or "").strip()
    if clean_q:
        pattern = f"%{clean_q}%"
        part_match_ids = select(ChannelMessagePart.channel_message_id).where(
            ChannelMessagePart.workspace_id == workspace_id,
            ChannelMessagePart.filename.ilike(pattern),
        )
        stmt = stmt.where(
            or_(
                ChannelMessage.text.ilike(pattern),
                ChannelMessage.source_title.ilike(pattern),
                ChannelMessage.id.in_(part_match_ids),
            )
        )

    rows = list(
        db.scalars(
            stmt.order_by(ChannelMessage.created_at.desc(), ChannelMessage.id.desc()).limit(clamped_limit)
        )
    )
    rows.reverse()

    # A worker can finish (or exhaust retries) after the ledger's sending commit.
    # Reconcile from durable evidence, never from elapsed time or a receipt alone.
    changed = False
    for row in rows:
        if row.direction != 'outbound' or row.delivery_status not in {'pending', 'sending'}:
            continue
        external_id = row.external_message_id or ''
        if not external_id.startswith('im_outbound:'):
            continue
        outbound_id = external_id.removeprefix('im_outbound:')
        outbound = db.get(IMOutbound, outbound_id)
        if outbound is None or outbound.workspace_id != workspace_id:
            continue
        status = {'sent': 'accepted', 'failed': 'failed', 'cancelled': 'failed'}.get(outbound.status)
        if status is None:
            job = db.scalar(select(DurableJob).where(
                DurableJob.workspace_id == workspace_id, DurableJob.kind == 'im.send',
                DurableJob.dedupe_key == f'im.send:{outbound_id}',
                DurableJob.status.in_(['failed', 'cancelled']),
            ))
            if job is not None:
                status = 'failed'
        if status:
            update_outbound_delivery_status(db, channel_message_id=row.id, status=status,
                receipt=outbound.receipt,
                error_code='im_delivery_failed' if status == 'failed' else None,
                error_message='渠道投递已结束但未成功，请确认平台记录后重试。' if status == 'failed' else None)
            changed = True
    if changed:
        db.commit()

    msg_ids = [row.id for row in rows]
    parts_map: dict[str, list[ChannelMessagePart]] = {mid: [] for mid in msg_ids}
    records_map: dict[str, ChannelDeliveryRecord] = {}
    if msg_ids:
        for part in db.scalars(
            select(ChannelMessagePart)
            .where(ChannelMessagePart.channel_message_id.in_(msg_ids))
            .order_by(ChannelMessagePart.ordinal.asc())
        ):
            parts_map.setdefault(part.channel_message_id, []).append(part)
        for rec in db.scalars(
            select(ChannelDeliveryRecord).where(ChannelDeliveryRecord.channel_message_id.in_(msg_ids))
        ):
            records_map[rec.channel_message_id] = rec

    session_ids = {row.source_session_id for row in rows if row.source_session_id}
    existing_session_ids: set[str] = set()
    if session_ids:
        existing_session_ids = set(
            db.scalars(
                select(ChatSession.id).where(
                    ChatSession.workspace_id == workspace_id,
                    ChatSession.id.in_(session_ids),
                )
            )
        )

    return {
        "conversation_id": conv.id,
        "platform": conv.platform,
        "title": conv.title,
        "default_session_id": conv.default_session_id,
        "messages": [
            _serialize_message(
                row,
                parts_map.get(row.id, []),
                records_map.get(row.id),
                existing_session_ids=existing_session_ids,
                legacy_rich_parts=legacy_source_parts(db, row)
                if row.source_session_id in existing_session_ids and not any(
                    p.part_type == SNAPSHOT_PART_TYPE for p in parts_map.get(row.id, [])) else [],
            )
            for row in rows
        ],
    }


def _serialize_single_message(db: Session, msg_id: str) -> dict[str, Any] | None:
    msg = db.get(ChannelMessage, msg_id)
    if msg is None:
        return None
    parts = list(
        db.scalars(
            select(ChannelMessagePart)
            .where(ChannelMessagePart.channel_message_id == msg.id)
            .order_by(ChannelMessagePart.ordinal.asc())
        )
    )
    record = db.scalar(
        select(ChannelDeliveryRecord).where(ChannelDeliveryRecord.channel_message_id == msg.id)
    )
    existing_sessions: set[str] = set()
    if msg.source_session_id:
        if db.get(ChatSession, msg.source_session_id) is not None:
            existing_sessions.add(msg.source_session_id)
    return _serialize_message(msg, parts, record, existing_session_ids=existing_sessions,
        legacy_rich_parts=legacy_source_parts(db, msg)
        if existing_sessions and not any(p.part_type == SNAPSHOT_PART_TYPE for p in parts) else [])


def send_hub_message(
    db: Session,
    settings: Settings,
    ctx: WorkspaceContext,
    *,
    conversation_id: str,
    mode: str,
    intelligent_ui: bool = False,
    text: str | None = None,
    attachments: list[dict[str, Any]] | None = None,
    provider_id: str | None = None,
    model_id: str | None = None,
    idempotency_key: str | None = None,
) -> dict[str, Any]:
    from app.domain.schemas.chat import MessageCreateRequest, SessionCreateRequest
    from app.prompts.channel_ui import channel_card_plaintext
    from app.services.chat_service_factory import build_chat_service
    from app.services.im_channels import (
        _collect_assistant_part_media,
        _prepare_im_media,
        _resolve_proactive_target,
        digest,
        proactive_send_im,
    )

    conv = db.get(ChannelConversation, conversation_id)
    if conv is None or conv.workspace_id != ctx.workspace_id or conv.user_id != ctx.principal.user_id or conv.hidden_from_hub:
        raise AppError(404, "channel_conversation_not_found", "Channel conversation not found")

    normalized_mode = (mode or "direct").strip().casefold()
    if normalized_mode not in {"direct", "agent"}:
        raise AppError(422, "invalid_send_mode", "mode must be 'direct' or 'agent'")

    clean_text = (text or "").strip()
    clean_attachments = list(attachments or [])
    if not clean_text and not clean_attachments:
        raise AppError(422, "im_empty_payload", "请输入消息内容或添加至少一个附件")

    target_info = _resolve_proactive_target(
        db,
        settings,
        provider=conv.platform,
        workspace_id=ctx.workspace_id,
        user_id=ctx.principal.user_id,
    )
    binding: IMBinding | None = target_info.get("_binding")
    if binding is None or binding.sender != conv.external_conversation_id:
        raise AppError(422, "im_channel_not_bound", "该渠道当前未绑定活跃账号，请先在渠道设置中重新连接")

    if normalized_mode == "direct":
        delivery = proactive_send_im(
            db,
            settings,
            ctx,
            channel=conv.platform,
            text=clean_text or None,
            attachments=clean_attachments,
            idempotency_key=idempotency_key,
            source_kind="direct_send",
            source_title="渠道中心 · 直接发送",
            sender_role="operator",
        )
        ch_result = (delivery.get("channels") or {}).get(conv.platform) or {}
        msg_id = ch_result.get("channel_message_id")
        return {
            "mode": "direct",
            "ok": bool(delivery.get("ok")),
            "partial": bool(delivery.get("partial")),
            "channel_result": ch_result,
            "message": _serialize_single_message(db, msg_id) if msg_id else None,
        }

    # mode == "agent": run Agent in the channel's associated AgentSession, then deliver adapted output.
    effective_provider_id = (provider_id or "").strip() or binding.preferred_provider_id
    effective_model_id = (model_id or "").strip() or binding.preferred_model_id
    service = build_chat_service(
        db,
        workspace_context=ctx,
        settings=settings,
        model_id=effective_model_id,
        provider_id=effective_provider_id,
        agent_mode=True,
        search_route="auto",
    )
    session_id = binding.session_id or conv.default_session_id
    # This preference lives on this service instance, never on the shared IM session.
    service._channel_intelligent_ui = intelligent_ui
    chat_row = db.get(ChatSession, session_id) if session_id else None
    if chat_row is None or chat_row.status == "closed":
        created = service.create_session(
            SessionCreateRequest(
                title=conv.title,
                session_kind="standalone",
                memory_enabled=False,
            ),
            idempotency_key=f"channel-hub-session:{binding.id}:{conv.id}",
        )
        chat_row = db.get(ChatSession, created.id)
        if chat_row is not None:
            capsule = dict(chat_row.context_capsule or {})
            capsule["im_channel"] = conv.platform
            capsule["im_binding_id"] = binding.id
            chat_row.context_capsule = capsule
        session_id = created.id
        binding.session_id = session_id
        conv.default_session_id = session_id
        db.commit()
    elif conv.default_session_id != session_id:
        conv.default_session_id = session_id
        db.commit()

    from app.services.prompt_context import AgentExecutionContext

    service.set_execution_context(AgentExecutionContext(
        user_id=ctx.principal.user_id,
        workspace_id=ctx.workspace_id,
        session_id=session_id,
        origin=conv.platform,
        channel_binding_id=binding.id,
    ))

    file_ids = [
        str(item.get("file_id") or "").strip()
        for item in clean_attachments
        if isinstance(item, dict) and str(item.get("file_id") or "").strip()
    ]
    run_key = f"channel-hub-agent:{idempotency_key or utc_now().isoformat()}"
    req_kwargs: dict[str, Any] = {
        "content": clean_text or "请结合我发送的文件内容生成要发送给渠道的回复。",
        "file_ids": file_ids,
        "agent_mode": True,
        "web_search": True,
        "search_route": "auto",
    }
    if effective_model_id:
        req_kwargs["model_id"] = effective_model_id
    if effective_provider_id:
        req_kwargs["provider_id"] = effective_provider_id

    for _ in service.create_stream(
        session_id,
        MessageCreateRequest(**req_kwargs),
        idempotency_key=run_key,
    ):
        pass

    submission = db.scalar(
        select(MessageSubmission).where(
            MessageSubmission.workspace_id == ctx.workspace_id,
            MessageSubmission.session_id == session_id,
            MessageSubmission.idempotency_key_hash == digest(run_key),
        )
    )
    assistant_text = ""
    assistant_msg_id: str | None = None
    if submission and submission.assistant_message_id:
        assistant_msg_id = submission.assistant_message_id
        if submission.status == "completed":
            assistant_text = completed_reply_text(db, submission).strip()
        else:
            ans = db.get(Message, assistant_msg_id)
            if ans and ans.content:
                assistant_text = ans.content.strip()

    generated_media = _collect_assistant_part_media(db, submission)
    prepared_media = []
    for item in generated_media:
        try:
            _prepare_im_media(db, settings, ctx, [item])
            prepared_media.append(item)
        except Exception:
            assistant_text += "\n[图片或文件准备失败，请在 LearnGraph 网页端查看原始产物]"
    generated_media = prepared_media
    if not assistant_text and not generated_media:
        raise AppError(502, "channel_agent_empty_reply", "Agent 未生成可投递的回复内容")

    delivery = proactive_send_im(
        db,
        settings,
        ctx,
        channel=conv.platform,
        text=(channel_card_plaintext(assistant_text) if intelligent_ui else assistant_text) or None,
        attachments=generated_media,
        idempotency_key=f"hub-deliver:{run_key}",
        source_kind="channel_chat",
        source_session_id=session_id,
        source_message_id=assistant_msg_id,
        source_message_version_id=submission.message_version_id if submission else None,
        source_title=chat_row.title if chat_row else conv.title,
        sender_role="assistant",
    )
    ch_result = (delivery.get("channels") or {}).get(conv.platform) or {}
    msg_id = ch_result.get("channel_message_id")
    return {
        "mode": "agent",
        "ok": bool(delivery.get("ok")),
        "partial": bool(delivery.get("partial")),
        "session_id": session_id,
        "channel_result": ch_result,
        "message": _serialize_single_message(db, msg_id) if msg_id else None,
    }


def retry_hub_message(
    db: Session,
    settings: Settings,
    ctx: WorkspaceContext,
    *,
    message_id: str,
) -> dict[str, Any]:
    from app.services.im_channels import proactive_send_im

    msg = db.get(ChannelMessage, message_id)
    if msg is None or msg.workspace_id != ctx.workspace_id:
        raise AppError(404, "channel_message_not_found", "Channel message not found")
    conv = db.get(ChannelConversation, msg.conversation_id)
    if conv is None or conv.user_id != ctx.principal.user_id:
        raise AppError(404, "channel_message_not_found", "Channel message not found")
    if msg.direction != "outbound" or msg.delivery_status not in RETRYABLE_STATUSES:
        raise AppError(409, "channel_message_not_retryable", "当前消息状态不支持重试")

    parts = list(
        db.scalars(
            select(ChannelMessagePart)
            .where(ChannelMessagePart.channel_message_id == msg.id)
            .order_by(ChannelMessagePart.ordinal.asc())
        )
    )
    retry_attachments: list[dict[str, Any]] = []
    for part in parts:
        if part.file_id and part.delivery_status not in {"accepted", "delivered"}:
            part_mime = (part.mime_type or "").split(";", 1)[0].strip().casefold()
            part_name = (part.filename or "").strip().casefold()
            is_svg = part_mime == "image/svg+xml" or part_name.endswith(".svg")
            retry_attachments.append({
                "file_id": part.file_id,
                "kind": "auto"
                if is_svg
                else (part.part_type if part.part_type in {"image", "file", "audio", "video"} else "auto"),
                "filename": part.filename,
                "_part_ordinal": part.ordinal,
            })

    send_text = msg.text if (msg.text and (msg.delivery_status != "partial_failed" or not retry_attachments)) else None
    if not send_text and not retry_attachments:
        for part in parts:
            if part.file_id:
                retry_attachments.append({
                    "file_id": part.file_id,
                    "kind": part.part_type if part.part_type in {"image", "file", "audio", "video"} else "auto",
                    "filename": part.filename,
                    "_part_ordinal": part.ordinal,
                })
        send_text = msg.text or None

    delivery = proactive_send_im(
        db,
        settings,
        ctx,
        channel=conv.platform,
        text=send_text,
        attachments=retry_attachments,
        idempotency_key=f"retry-{msg.id}-{int(utc_now().timestamp())}",
        source_kind=msg.source_kind,
        source_session_id=msg.source_session_id,
        source_message_id=msg.source_message_id,
        source_title=msg.source_title,
        sender_role=msg.sender_role,
        existing_channel_message_id=msg.id,
    )
    ch_result = (delivery.get("channels") or {}).get(conv.platform) or {}
    return {
        "ok": bool(delivery.get("ok")),
        "partial": bool(delivery.get("partial")),
        "channel_result": ch_result,
        "message": _serialize_single_message(db, msg.id),
    }
