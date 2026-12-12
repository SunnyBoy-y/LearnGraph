"""Scoped native card controls. A button never means 'stop whichever reply is latest'."""
from __future__ import annotations

from datetime import timedelta, timezone
import hashlib
import hmac
import json
import re

from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError

from app.domain.im_models import ChannelConversation, IMBinding, IMCardAction, IMInbound, IMMessageContext, IMOutbound
from app.domain.models import utc_now


STOP_ACTION = "stop_reply"
_TOKEN_RE = re.compile(r"^[0-9a-f]{64}$")


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _utc(value):
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


def prepare_stop_action(db, *, row: IMInbound, binding: IMBinding, conversation, app_secret: str) -> dict | None:
    from app.services import im_channel_task_adapter as adapter

    context = db.get(IMMessageContext, row.id)
    if not context or not app_secret or not row.connection.startswith("feishu:"):
        return None
    try:
        envelope = json.loads(context.context_token)
        chat_id = envelope.get("chat_id")
        route = adapter.row_route(db, row, binding)
    except (ValueError, AttributeError):
        return None
    expected = adapter.group_key(binding, route) if route["receive_id_type"] == "chat_id" else binding.sender
    if (not isinstance(chat_id, str) or not chat_id or len(chat_id) > 192
        or row.status != "queued" or row.binding_id != binding.id
        or row.workspace_id != binding.workspace_id or row.connection != binding.connection
        or conversation.workspace_id != binding.workspace_id or conversation.user_id != binding.user_id
        or conversation.connection != binding.connection or conversation.external_conversation_id != expected):
        return None
    raw_token = hmac.new(app_secret.encode("utf-8"),
        f"learngraph.card.stop.v1:{row.id}:{binding.id}".encode("utf-8"), hashlib.sha256).hexdigest()
    token_hash = _hash(raw_token)
    now = utc_now()
    db.execute(delete(IMCardAction).where(IMCardAction.expires_at < now - timedelta(days=7))
        .execution_options(synchronize_session=False))
    action = db.scalar(select(IMCardAction).where(IMCardAction.inbound_id == row.id, IMCardAction.action == STOP_ACTION))
    if action is None:
        try:
            with db.begin_nested():
                action = IMCardAction(workspace_id=row.workspace_id, inbound_id=row.id,
                    binding_id=binding.id, conversation_id=conversation.id, connection=row.connection,
                    operator_open_id=binding.sender, chat_id=chat_id, action=STOP_ACTION,
                    token_hash=token_hash, expires_at=now + timedelta(hours=1))
                db.add(action)
                db.flush()
        except IntegrityError:
            action = db.scalar(select(IMCardAction).where(IMCardAction.inbound_id == row.id, IMCardAction.action == STOP_ACTION))
    if (action is None or action.used_at is not None or _utc(action.expires_at) <= now
        or action.binding_id != binding.id or action.conversation_id != conversation.id
        or action.chat_id != chat_id or action.operator_open_id != binding.sender
        or not hmac.compare_digest(action.token_hash, token_hash)):
        return None
    return {"lg_action": STOP_ACTION, "lg_token": raw_token}


def bind_card_message(db, row_id: str, raw_token: str, message_id: str) -> None:
    action = db.scalar(select(IMCardAction).where(IMCardAction.inbound_id == row_id, IMCardAction.action == STOP_ACTION))
    if action is not None and (not raw_token or hmac.compare_digest(action.token_hash, _hash(raw_token))):
        if action.message_id is None:
            action.message_id = message_id


def _toast(kind: str, content: str) -> dict:
    return {"toast": {"type": kind, "content": content}}


def handle_card_action(db, settings, connection: str, data) -> dict:
    """Called only by the SDK dispatcher belonging to this verified app connection."""
    from app.services import im_channel_task_adapter as adapter, im_channels as im
    from app.services.im_reply_control import request_reply_stop

    header, event = getattr(data, "header", None), getattr(data, "event", None)
    action_data = getattr(event, "action", None)
    value = getattr(action_data, "value", None)
    operator = getattr(getattr(event, "operator", None), "open_id", None)
    context = getattr(event, "context", None)
    if (not isinstance(value, dict) or value.get("lg_action") != STOP_ACTION
        or not isinstance(value.get("lg_token"), str) or not _TOKEN_RE.fullmatch(value["lg_token"])):
        return _toast("error", "无法识别此卡片操作，未执行。")
    if (not connection.startswith("feishu:") or getattr(header, "event_type", None) != "card.action.trigger"
        or getattr(header, "app_id", None) != connection.removeprefix("feishu:")
        or not getattr(header, "event_id", None)):
        return _toast("error", "无法确认卡片回调来源，未执行。")
    action = db.scalar(select(IMCardAction).where(IMCardAction.token_hash == _hash(value["lg_token"])))
    if action is None or _utc(action.expires_at) <= utc_now():
        return _toast("info", "这张卡片的操作已过期，可发送“停止回答”。")
    binding = db.get(IMBinding, action.binding_id, populate_existing=True)
    row = db.get(IMInbound, action.inbound_id, populate_existing=True)
    conv = db.get(ChannelConversation, action.conversation_id, populate_existing=True)
    if (not binding or not row or not conv or not operator or operator != action.operator_open_id
        or binding.sender != operator or binding.connection != connection or action.connection != connection
        or row.binding_id != binding.id or row.connection != connection
        or not (row.workspace_id == binding.workspace_id == conv.workspace_id == action.workspace_id)
        or binding.user_id != conv.user_id or conv.hidden_from_hub):
        return _toast("error", "此卡片不属于当前账号或原会话，未执行。")
    if action.message_id is None:
        return _toast("info", "卡片尚在准备，请稍后再试。")
    if (getattr(context, "open_message_id", None) != action.message_id
        or getattr(context, "open_chat_id", None) != action.chat_id):
        return _toast("error", "不能在转发的卡片或其他会话中执行此操作。")
    target = im._target(db, row)
    if target is None:
        return _toast("info", "原消息连接已不可用，未执行。")
    route = adapter.row_route(db, row, binding)
    expected = adapter.group_key(binding, route) if route["receive_id_type"] == "chat_id" else binding.sender
    if conv.external_conversation_id != expected:
        return _toast("error", "原话题已变化，未执行。")
    cfg = im.feishu_config_for_user(db, user_id=binding.user_id, workspace_id=binding.workspace_id)
    if cfg is None or not im.decrypt_feishu_credentials_with_actions(settings, cfg)[2]:
        return _toast("info", "卡片操作已关闭，可发送“停止回答”。")
    if action.used_at is not None:
        return _toast("info", "这张卡片的操作已处理，不会影响其他回答。")
    now = utc_now()
    claimed = db.execute(update(IMCardAction).where(IMCardAction.id == action.id,
        IMCardAction.used_at.is_(None), IMCardAction.expires_at > now)
        .values(used_at=now, outcome="processing").execution_options(synchronize_session=False)).rowcount
    db.refresh(action)
    if not claimed:
        return _toast("info", "这张卡片的操作已处理，不会影响其他回答。")
    before = row.status
    request_reply_stop(db, control=action, binding=binding, conversation=conv, target_row_id=row.id)
    db.refresh(row)
    if row.status == "cancelled":
        action.outcome = "stopped"
        return _toast("success" if before != "cancelled" else "info", "已请求停止这条回答，后台任务不受影响。")
    outbound = db.get(IMOutbound, row.id, populate_existing=True)
    if row.status == "queued" or (outbound and outbound.status == "queued"):
        action.used_at, action.outcome = None, "pending"
        return _toast("info", "回答状态刚刚变化，请再点一次；尚未确认停止。")
    action.outcome = "finished"
    return _toast("info", "这条回答已结束或进入回传，未影响其他回答。")


def execute_card_callback(session_factory, settings, connection_name: str, data) -> dict:
    """Keep callback work local and restore the SQLite connection's original lock budget."""
    from sqlalchemy.orm import Session
    from app.core.errors import AppError

    try:
        with session_factory() as locator:
            engine = locator.get_bind()
        with engine.connect() as connection:
            sqlite = connection.dialect.name == "sqlite"
            old_timeout = None
            if sqlite:
                old_timeout = int(connection.exec_driver_sql("PRAGMA busy_timeout").scalar())
                connection.exec_driver_sql("PRAGMA busy_timeout=250")
                connection.commit()
            try:
                with Session(bind=connection, expire_on_commit=False) as db:
                    result = handle_card_action(db, settings, connection_name, data)
                    db.commit()
                    return result
            finally:
                connection.rollback()
                if old_timeout is not None:
                    connection.exec_driver_sql(f"PRAGMA busy_timeout={old_timeout}")
                    connection.commit()
    except AppError:
        return _toast("error", "原消息当前不可操作，尚未确认停止。可发送“停止回答”重试。")
    except Exception:
        return _toast("error", "操作暂未确认，请稍后再点一次或发送“停止回答”。")
