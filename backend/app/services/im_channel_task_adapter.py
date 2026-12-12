"""Translate verified IM events to scoped tasks. Never accept a destination from user text."""
from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.errors import AppError
from app.domain.im_models import ChannelConversation, ChannelDeliveryRecord, ChannelMessage, IMBinding, IMInbound, IMMessageContext, IMQuoteCache
from app.domain.models import ChatSession, utc_now

if TYPE_CHECKING:
    from app.services.channel_tasks import ChannelTaskScope


def authored(row: IMInbound) -> str:
    if row.authored_text is not None:
        return row.authored_text.strip()
    # A legacy row may only have combined quote/text markup. Never infer a
    # control verb from a quotation whose provenance cannot be reconstructed.
    from app.services.im_commands import is_deterministic_command
    raw = (row.text or "").strip()
    return raw if "[引用" not in raw and is_deterministic_command(raw) else ""


def audience(connection: str, sender: str, message_id: str, context_token: str | None) -> dict:
    if connection.startswith("wechat:"):
        return {"receive_id": sender, "receive_id_type": "peer", "thread_id": "", "reply_message_id": ""}
    if not connection.startswith("feishu:"):
        raise AppError(422, "unsupported_channel", "不支持的消息渠道。")
    # Older private listeners had no routing metadata. A malformed group envelope must never become a DM.
    raw = (context_token or "").strip()
    if not raw or raw.startswith("feishu_placeholder:"):
        ctx = {}
    else:
        try:
            ctx = json.loads(raw)
            if not isinstance(ctx, dict) or ctx.get("chat_type") not in {"p2p", "group"}:
                raise ValueError
        except (ValueError, TypeError):
            raise AppError(422, "invalid_channel_origin", "无法确认原会话，不会转发消息。") from None
    if ctx.get("chat_type") == "group":
        chat_id = str(ctx.get("chat_id") or "")
        if not chat_id or ctx.get("message_id") != message_id:
            raise AppError(422, "invalid_channel_origin", "缺少群聊的原消息信息。")
        return {"receive_id": chat_id, "receive_id_type": "chat_id",
                **({"scope_thread_id": ""} if ctx.get("scope_thread_id") == "" else {}),
                "thread_id": str(ctx.get("thread_id") or ctx.get("root_id") or ""),
                "reply_message_id": message_id}
    return {"receive_id": sender, "receive_id_type": "open_id", "thread_id": "", "reply_message_id": ""}


def audience_key(route: dict) -> tuple:
    return route["receive_id_type"], route["receive_id"], route.get("scope_thread_id", route["thread_id"])


def verify_group_parent(db, binding, route, envelope):
    """A reply addressed to another human must not start a task or expose our chat state."""
    parent = str(envelope.get("parent_id") or "")
    if not parent:
        return False
    conditions = [group_key(binding, route)]
    if not envelope.get("thread_id"):
        # A normal group reply can acquire root_id after the first (unthreaded) turn.
        conditions.append(group_key(binding, {**route, "thread_id": ""}))
    row = db.scalar(select(ChannelConversation.external_conversation_id)
        .join(ChannelMessage, ChannelMessage.conversation_id == ChannelConversation.id)
        .join(ChannelDeliveryRecord, ChannelDeliveryRecord.channel_message_id == ChannelMessage.id)
        .where(ChannelConversation.workspace_id == binding.workspace_id, ChannelConversation.user_id == binding.user_id,
               ChannelConversation.connection == binding.connection, ChannelConversation.external_conversation_id.in_(conditions),
               ChannelMessage.direction == "outbound", ChannelDeliveryRecord.platform_receipt == parent))
    if row is None:
        # A server-accepted fragment or waiting card is also one of our own messages.
        row = db.scalar(select(ChannelConversation.external_conversation_id)
            .join(IMQuoteCache, IMQuoteCache.chat_id == ChannelConversation.id)
            .where(ChannelConversation.workspace_id == binding.workspace_id,
                   ChannelConversation.user_id == binding.user_id,
                   ChannelConversation.connection == binding.connection,
                   ChannelConversation.external_conversation_id.in_(conditions),
                   IMQuoteCache.connection == binding.connection, IMQuoteCache.message_id == parent,
                   IMQuoteCache.sender == "assistant", IMQuoteCache.text_expires_at > utc_now()))
    if row and row != conditions[0]:
        envelope["scope_thread_id"] = ""
    return bool(row)


def group_key(binding: IMBinding, route: dict) -> str:
    values = [binding.id, binding.connection, *audience_key(route)]
    return "group:" + hashlib.sha256(json.dumps(values).encode()).hexdigest()


def conversation_for_route(db: Session, binding: IMBinding, route: dict) -> ChannelConversation:
    from app.services.channel_hub import ensure_channel_conversation, ensure_conversation_for_binding

    if route["receive_id_type"] != "chat_id":
        return ensure_conversation_for_binding(db, binding)
    return ensure_channel_conversation(db, workspace_id=binding.workspace_id, user_id=binding.user_id,
        platform="feishu", connection=binding.connection, external_conversation_id=group_key(binding, route),
        title="飞书 · 群话题" if route["thread_id"] else "飞书 · 群聊")


def row_route(db, row, binding):
    entry = db.get(IMMessageContext, row.id)
    return audience(row.connection, binding.sender, row.message_id, entry.context_token if entry else None)


def make_scope(db: Session, row: IMInbound, binding: IMBinding, conv: ChannelConversation, route: dict) -> ChannelTaskScope:
    from app.services.channel_tasks import ChannelTaskScope

    group = route["receive_id_type"] == "chat_id"
    session_id = conv.default_session_id if group else binding.session_id
    chat = db.get(ChatSession, session_id) if session_id else None
    if not chat or chat.status != "active" or chat.workspace_id != binding.workspace_id:
        chat = ChatSession(workspace_id=binding.workspace_id, title=conv.title, session_kind="standalone",
            memory_enabled=False, context_capsule={"im_channel":conv.platform, "im_binding_id":binding.id,
            "channel_conversation_id":conv.id})
        db.add(chat)
        db.flush()
        conv.default_session_id = chat.id
        if not group:
            binding.session_id = chat.id
        db.flush()
    # The first inbound arrives before a session exists. Bind only the row from this
    # exact platform event so a later "the three files I sent" can find its own files.
    message = db.scalar(select(ChannelMessage).where(ChannelMessage.conversation_id == conv.id,
        ChannelMessage.direction == "inbound", ChannelMessage.external_message_id == row.message_id))
    if message is not None and not message.source_session_id:
        message.source_session_id = chat.id
        db.flush()
    return ChannelTaskScope(workspace_id=binding.workspace_id, owner_id=binding.user_id, channel=conv.platform,
        binding_id=binding.id, conversation_id=conv.id, session_id=chat.id, project_id=chat.project_id,
        destination={"inbound_id":row.id, "connection":row.connection, **route})


def send_task_update(db: Session, *, origin: ChannelTaskScope, text: str, nonce: str) -> str:
    """Send only to the original audience. No global latest token, fallback DM, or cross-topic retry."""
    from app.core.config import get_settings
    from app.services import im_channels as im
    from app.services.authorization import AuthorizationService
    from app.services.im_receipts import send_text_with_quote_cache

    destination = origin.destination or {}
    row = db.get(IMInbound, destination.get("inbound_id") or "")
    conv = db.get(ChannelConversation, origin.conversation_id)
    if (not row or not conv or row.binding_id != origin.binding_id or row.workspace_id != origin.workspace_id
        or conv.workspace_id != origin.workspace_id or conv.user_id != origin.owner_id or conv.hidden_from_hub
        or conv.platform != origin.channel or conv.connection != row.connection or destination.get("connection") != row.connection):
        raise AppError(409, "channel_task_origin_changed", "原消息渠道已不可用。")
    resolved = im._target(db, row)
    if not resolved or resolved[0].user_id != origin.owner_id:
        raise AppError(409, "channel_task_unbound", "原消息绑定已失效。")
    binding, ctx = resolved
    route = row_route(db, row, binding)
    if any(destination.get(k) != v for k,v in route.items()):
        raise AppError(409, "channel_task_origin_changed", "原会话已变更。")
    expected_id = group_key(binding, route) if route["receive_id_type"] == "chat_id" else binding.sender
    chat = db.get(ChatSession, origin.session_id)
    if (expected_id != conv.external_conversation_id or not chat or chat.status != "active"
        or chat.workspace_id != origin.workspace_id or chat.project_id != origin.project_id
        or not AuthorizationService(db, ctx.principal).can_access_resource(ctx.workspace, "session", chat.id, "write")):
        raise AppError(409, "channel_task_origin_changed", "原会话不再可用。")
    settings = get_settings()
    # Feishu UUID is length-limited; hash versioned nonce to one stable platform key.
    key = hashlib.sha256(nonce.encode()).hexdigest()[:32]
    existing = db.scalar(select(ChannelDeliveryRecord).join(ChannelMessage).where(
        ChannelMessage.conversation_id == conv.id, ChannelDeliveryRecord.idempotency_key == key,
        ChannelDeliveryRecord.status == "accepted"))
    if existing and existing.platform_receipt:
        return existing.platform_receipt
    if origin.channel == "wechat":
        from app.services.im_wechat import send_text
        cfg = im.wechat_config_for_user(db, user_id=origin.owner_id, workspace_id=origin.workspace_id)
        token = db.get(IMMessageContext, row.id)
        if cfg is None or not token or not token.context_token:
            raise AppError(409, "wechat_context_missing", "原微信消息缺少回复凭据。")
        bot, base, _ = im.decrypt_wechat_credentials(settings, cfg)
        receipt = send_text_with_quote_cache(db, binding=binding, conversation=conv, route=route,
            text=text, nonce=key, transport=send_text,
            transport_kwargs={"bot_token": bot, "base_url": base, "context_token": token.context_token})
    else:
        from app.services.im_feishu import send_text
        cfg = im.feishu_config_for_user(db, user_id=origin.owner_id, workspace_id=origin.workspace_id)
        kwargs = {}
        if cfg is not None:
            secret, domain = im.decrypt_feishu_credentials(settings, cfg)
            kwargs = {"app_id": cfg.app_id, "app_secret": secret, "domain": domain}
        receipt = send_text_with_quote_cache(db, binding=binding, conversation=conv, route=route,
            text=text, nonce=key, transport=send_text, transport_kwargs={
                "receive_id_type": route["receive_id_type"], "reply_message_id": route["reply_message_id"] or None,
                "reply_in_thread": bool(route["thread_id"]), "force_card": True, **kwargs,
            })
    if not receipt:
        raise AppError(503, "channel_task_receipt_missing", "平台尚未确认接收结果。")
    from app.services.channel_hub import create_outbound_channel_message
    _, record = create_outbound_channel_message(db, binding=binding, conversation=conv, text=text,
        external_message_id="channel_task:" + key, source_kind="channel_task", source_session_id=origin.session_id,
        idempotency_key=key, initial_status="accepted")
    record.platform_receipt = receipt
    db.flush()
    return receipt


def partial_delivery_allowed(db, inbound, target, guard) -> bool:
    """Never publish partial conclusions from retired revisions or revoked sources."""
    from app.domain.channel_task_models import ChannelTask
    from app.services.channel_tasks import scope_for_task
    from app.services.channel_task_runner import _granted_file
    from app.services.authorization import AuthorizationService
    if not target or not isinstance(guard, dict):
        return False
    binding, ctx = target
    task = db.get(ChannelTask, str(guard.get("task_id") or ""), populate_existing=True)
    if (not task or task.version != guard.get("version") or task.status == "cancelled" or
            (task.binding_id, task.owner_id, task.workspace_id) != (inbound.binding_id, binding.user_id, inbound.workspace_id)):
        return False
    conversation = db.get(ChannelConversation, task.conversation_id)
    route = row_route(db, inbound, binding)
    expected = group_key(binding, route) if route["receive_id_type"] == "chat_id" else binding.sender
    if not conversation or conversation.external_conversation_id != expected or conversation.hidden_from_hub:
        return False
    session = db.get(ChatSession, task.session_id)
    auth = AuthorizationService(db, ctx.principal)
    if (not session or session.status != "active" or session.project_id != task.project_id or
            not auth.can_access_resource(ctx.workspace, "session", session.id, "read")):
        return False
    ids = set(task.resources or []) | set((task.checkpoint or {}).get("notes") or {})
    try:
        for file_id in ids:
            _granted_file(db, scope_for_task(task), file_id)
    except AppError:
        return False
    return True
