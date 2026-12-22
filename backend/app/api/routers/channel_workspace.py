"""Personal channel workbench: an independent assistant and durable expense book."""
from __future__ import annotations

from datetime import date as CalendarDate
from decimal import Decimal
import json
from typing import Any
from typing import Literal
from uuid import NAMESPACE_URL, uuid5

from fastapi import APIRouter
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError

from app.api.deps import AppSettings, CurrentWorkspace, DB
from app.api.routers.im import _require_personal_workspace
from app.core.errors import AppError
from app.domain.models import ChatSession, Message, WorkspaceSetting, utc_now
from app.prompts.channel_ui import COMPANION_NAME

router = APIRouter(prefix="/im/hub/workbench", tags=["IM"])
LEDGER_PREFIX = "channels.ledger."


class StoredCardState(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: Literal["open", "done"] = "open"
    values: dict[str, Any] = Field(default_factory=dict, max_length=100)
    result: dict[str, Any] | None = None


def _card_key(message_id, slot, db, context):
    _require_personal_workspace(context)
    from app.domain.im_models import ChannelConversation, ChannelMessage

    message = db.get(Message, message_id)
    session = db.get(ChatSession, message.session_id) if message and message.workspace_id == context.workspace_id else None
    valid = bool(session and session.workspace_id == context.workspace_id and session.status == "active"
                 and session.archived_at is None and (session.context_capsule or {}).get("channel_workspace") and message.role == "assistant")
    if not valid:
        channel = db.get(ChannelMessage, message_id)
        conv = db.get(ChannelConversation, channel.conversation_id) if channel else None
        valid = bool(channel and channel.workspace_id == context.workspace_id and channel.direction == "outbound"
                     and channel.sender_role == "assistant" and conv and conv.workspace_id == context.workspace_id
                     and conv.user_id == context.principal.user_id and not conv.hidden_from_hub)
    if not valid or len(slot) > 160:
        raise AppError(404, "channel_card_not_found", "卡片来源已不可用")
    return "channels.card." + str(uuid5(NAMESPACE_URL, message_id + ":" + slot))


@router.get("/cards/{message_id}/{slot}")
def get_card_state(message_id: str, slot: str, db: DB, context: CurrentWorkspace):
    key = _card_key(message_id, slot, db, context)
    row = db.scalar(select(WorkspaceSetting).where(WorkspaceSetting.workspace_id == context.workspace_id, WorkspaceSetting.key == key))
    return row.value if row else {"version": 0, "records": {}}


class CardRecordsInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_version: int = Field(ge=0)
    records: dict[str, StoredCardState] = Field(max_length=40)


@router.put("/cards/{message_id}/{slot}")
def save_card_state(message_id: str, slot: str, payload: CardRecordsInput, db: DB, context: CurrentWorkspace):
    key = _card_key(message_id, slot, db, context)
    records = {key: value.model_dump(mode="json") for key, value in payload.records.items()}
    if len(json.dumps(records, ensure_ascii=False)) > 32768:
        raise AppError(422, "channel_card_too_large", "卡片内容过长")
    state = {"version": payload.expected_version + 1, "records": records}
    query = select(WorkspaceSetting).where(WorkspaceSetting.workspace_id == context.workspace_id, WorkspaceSetting.key == key)
    row = db.scalar(query)
    if row is not None:
        if row.value.get("records") == records:
            return row.value
        # A submitted card cannot be reopened by a late draft save or another device.
        for index, old in row.value.get("records", {}).items():
            if old.get("status") == "done" and records.get(index) != old:
                raise AppError(409, "channel_card_submitted", "卡片已提交，请刷新后继续")
        changed = db.execute(update(WorkspaceSetting).where(WorkspaceSetting.id == row.id,
                             WorkspaceSetting.value["version"].as_integer() == payload.expected_version).values(value=state))
        if changed.rowcount != 1:
            db.rollback()
            raise AppError(409, "channel_card_conflict", "卡片已被更新，请刷新后继续")
    elif payload.expected_version != 0:
        raise AppError(409, "channel_card_conflict", "请重新加载卡片")
    else:
        db.add(WorkspaceSetting(workspace_id=context.workspace_id, key=key, value=state))
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise AppError(409, "channel_card_conflict", "卡片已被更新，请刷新后继续")
    return state


class LedgerInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: str = Field(min_length=1, max_length=160)
    amount: Decimal = Field(gt=0, le=999999999, max_digits=11, decimal_places=2, allow_inf_nan=False)
    kind: Literal["expense", "income"] = "expense"
    category: str = Field(min_length=1, max_length=40)
    note: str = Field(default="", max_length=500)
    date: CalendarDate


def _entries(db, context):
    _require_personal_workspace(context)
    return select(WorkspaceSetting).where(
        WorkspaceSetting.workspace_id == context.workspace_id,
        WorkspaceSetting.key.startswith(LEDGER_PREFIX),
    )


@router.get("/ledger")
def list_ledger(db: DB, context: CurrentWorkspace):
    rows = db.scalars(_entries(db, context).order_by(WorkspaceSetting.created_at.desc(), WorkspaceSetting.id.desc()))
    return {"entries": [row.value for row in rows]}


@router.put("/ledger")
def save_ledger(payload: LedgerInput, db: DB, context: CurrentWorkspace):
    _require_personal_workspace(context)
    if not payload.category.strip():
        raise AppError(422, "empty_category", "请选择收支分类")
    entry_id = str(uuid5(NAMESPACE_URL, f"{context.workspace_id}:ledger:{payload.request_id}"))
    key = LEDGER_PREFIX + entry_id
    value = {"id": entry_id, "amount": format(payload.amount, '.2f'), "kind": payload.kind,
             "category": payload.category.strip(), "note": payload.note.strip(), "date": payload.date.isoformat()}
    row = db.scalar(select(WorkspaceSetting).where(WorkspaceSetting.workspace_id == context.workspace_id, WorkspaceSetting.key == key))
    if row is not None:
        if any(row.value.get(k) != v for k, v in value.items()):
            raise AppError(409, "ledger_request_conflict", "这次记账请求已保存，请刷新后检查账本")
        return row.value
    value["created_at"] = utc_now().isoformat()
    db.add(WorkspaceSetting(workspace_id=context.workspace_id, key=key, value=value))
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        row = db.scalar(select(WorkspaceSetting).where(WorkspaceSetting.workspace_id == context.workspace_id, WorkspaceSetting.key == key))
        if row is None or any(row.value.get(k) != v for k, v in value.items() if k != "created_at"):
            raise AppError(409, "ledger_request_conflict", "记账请求冲突，请刷新后检查账本")
        return row.value
    return value


@router.delete("/ledger/{entry_id}")
def delete_ledger(entry_id: str, db: DB, context: CurrentWorkspace):
    row = db.scalar(_entries(db, context).where(WorkspaceSetting.key == LEDGER_PREFIX + entry_id))
    if row is None:
        raise AppError(404, "ledger_entry_not_found", "记录不存在")
    db.delete(row)
    db.commit()
    return {"deleted": True}


@router.post("/assistant")
def open_assistant(db: DB, context: CurrentWorkspace, settings: AppSettings):
    _require_personal_workspace(context)
    from app.api.routers.chat import service
    from app.domain.schemas.chat import SessionCreateRequest

    key = "channels.assistant.session"
    pointer = db.scalar(select(WorkspaceSetting).where(WorkspaceSetting.workspace_id == context.workspace_id, WorkspaceSetting.key == key))
    session = db.get(ChatSession, pointer.value) if pointer and isinstance(pointer.value, str) else None
    if session and session.workspace_id == context.workspace_id and session.status == "active" and session.archived_at is None:
        # Update only the previous default, keeping the session and user-edited titles.
        if session.title == "Muse · 渠道助手" and (session.context_capsule or {}).get("channel_workspace"):
            session.title = COMPANION_NAME
            db.commit()
        return {"session_id": session.id}
    assistant = service(db, context, settings)
    session = assistant.create_session(
        SessionCreateRequest(title=COMPANION_NAME, session_kind="standalone"),
        idempotency_key=f"channel-assistant:{context.workspace_id}:{pointer.value if pointer else 'first'}",
    )
    stored = db.get(ChatSession, session.id)
    stored.context_capsule = {**(stored.context_capsule or {}), "channel_workspace": True}
    if pointer:
        pointer.value = stored.id
    else:
        db.add(WorkspaceSetting(workspace_id=context.workspace_id, key=key, value=stored.id))
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        pointer = db.scalar(select(WorkspaceSetting).where(WorkspaceSetting.workspace_id == context.workspace_id, WorkspaceSetting.key == key))
        if pointer is None:
            raise
        return {"session_id": pointer.value}
    return {"session_id": stored.id}
