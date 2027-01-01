"""Persist ordinary-reply stop signals in the same transaction as the IM request."""
from __future__ import annotations

from datetime import timezone

from sqlalchemy import case, select, update
from sqlalchemy.orm import Session

from app.domain.channel_task_models import ChannelTask
from app.domain.im_models import ChannelMessage, IMBinding, IMCardAction, IMInbound, IMOutbound
from app.domain.models import DurableJob, MessageControl, MessageSubmission
from app.services.durable_queue import DurableQueue
from app.services.im_commands import is_deterministic_command


STOPPED_CARD_TEXT = "这条普通回答已停止。后台任务不受影响，可发送 /tasks 查看。"
NO_REPLY_TEXT = "当前没有可停止的普通回复。后台任务请用 /tasks 查看，再用 /stop 编号 取消。"
IN_FLIGHT_TEXT = "这条回复已进入回传，无法保证撤回。已发出的内容不会删除；后台任务可用 /tasks 查看。"


class IMReplyStopped(Exception):
    """Internal control flow; never send the cancelled answer as an error reply."""


def raise_if_stopped(db: Session, row_id: str) -> None:
    with db.no_autoflush:
        state = db.scalar(select(IMInbound.status).where(IMInbound.id == row_id))
    if state is None or state == "cancelled":
        raise IMReplyStopped()


def queue_stopped_card(db: Session, row: IMInbound, *, phase: str) -> None:
    if row.connection.startswith("feishu:"):
        DurableQueue(db).enqueue(
            workspace_id=row.workspace_id, kind="im.stop_card", payload={"id": row.id},
            dedupe_key=f"im.stop_card:{row.id}:{phase}", commit=False,
        )


def _buffered_burst(db: Session, row: IMInbound, binding: IMBinding, control_id: str) -> list[IMInbound]:
    """Use the processing pipeline's forward partition, including its hard cap and audience barriers."""
    from app.services import im_channel_task_adapter as adapter, im_channels as im
    from app.services.channel_task_runner import may_route

    batch, audience = [], None
    anchor = last = None
    has_text = has_task = False
    previous = db.scalars(select(IMInbound).where(
        IMInbound.binding_id == binding.id, IMInbound.workspace_id == binding.workspace_id,
        # On a coarse clock the stop command's random id can sort between
        # the two fragments. Only earlier commands are partition barriers.
        IMInbound.status == "queued", IMInbound.id != control_id,
        (IMInbound.created_at < row.created_at)
        | ((IMInbound.created_at == row.created_at) & (IMInbound.id <= row.id)),
    ).order_by(IMInbound.created_at.asc(), IMInbound.id.asc()))
    for entry in previous:
        if not im._can_batch_inbound(entry):
            batch, audience = [], None
            has_text = has_task = False
            continue
        created = entry.created_at.replace(tzinfo=timezone.utc)
        entry_audience = adapter.audience_key(adapter.row_route(db, entry, binding))
        entry_text = bool(entry.text.strip())
        entry_task = may_route(adapter.authored(entry))
        merge = (batch and len(batch) <= im._INBOUND_MAX_FOLLOWERS and entry_audience == audience
                 and created - last <= im._INBOUND_QUIET_WINDOW
                 and created - anchor <= im._INBOUND_MAX_WINDOW
                 and not (has_text and entry_text and (has_task or entry_task)))
        if not merge:
            batch, audience, anchor = [], entry_audience, created
            has_text = has_task = False
        batch.append(entry)
        has_text, has_task = has_text or entry_text, has_task or entry_task
        last = created
        if entry.id == row.id:
            return batch[:-1]
    return []


def _signal_generation(db: Session, row: IMInbound, binding: IMBinding, session_id: str | None) -> None:
    from app.services.im_channels import digest

    if not session_id:
        return
    submission = db.scalar(select(MessageSubmission).where(
        MessageSubmission.workspace_id == binding.workspace_id, MessageSubmission.session_id == session_id,
        MessageSubmission.idempotency_key_hash == digest(f"im:{row.id}"),
        MessageSubmission.status.in_(("pending", "streaming", "interrupted")),
    ))
    if submission is None:
        return
    version_control = db.get(MessageControl, submission.message_version_id)
    if version_control is None:
        db.add(MessageControl(workspace_id=binding.workspace_id,
            message_version_id=submission.message_version_id, cancel_requested=True))
    elif version_control.workspace_id == binding.workspace_id:
        version_control.cancel_requested = True


def request_reply_stop(db: Session, *, control: IMInbound | IMCardAction, binding: IMBinding, conversation,
                       target_row_id: str | None = None) -> str:
    """Cancel only this verified audience's ordinary reply, never a background task."""
    from app.services.channel_task_runner import may_route
    from app.services.im_channel_task_adapter import authored
    from app.services.im_channels import digest

    session_id = conversation.default_session_id if conversation.external_conversation_id.startswith("group:") else binding.session_id
    active = {
        submission.idempotency_key_hash: submission
        for submission in db.scalars(select(MessageSubmission).where(
            MessageSubmission.workspace_id == binding.workspace_id,
            MessageSubmission.session_id == session_id,
            MessageSubmission.status.in_(("pending", "streaming", "interrupted")),
        ))
    } if session_id else {}
    leased = DurableJob.status == "leased"
    candidates = db.execute(select(IMInbound, IMOutbound.status, DurableJob.status).join(
        ChannelMessage, (ChannelMessage.external_message_id == IMInbound.message_id)
        & (ChannelMessage.workspace_id == IMInbound.workspace_id)
        & (ChannelMessage.direction == "inbound"),
    ).outerjoin(IMOutbound, IMOutbound.id == IMInbound.id).outerjoin(
        DurableJob, (DurableJob.dedupe_key == "im.process:" + IMInbound.id)
        & (DurableJob.workspace_id == IMInbound.workspace_id),
    ).where(
        IMInbound.binding_id == binding.id, IMInbound.workspace_id == binding.workspace_id,
        IMInbound.connection == binding.connection, IMInbound.id != control.id,
        IMInbound.created_at <= control.created_at,
        IMInbound.id == target_row_id if target_row_id is not None else True,
        ChannelMessage.conversation_id == conversation.id,
        (IMInbound.status == "queued") | IMOutbound.status.in_(("queued", "sending")),
    ).order_by(case((leased, 0), else_=1), IMInbound.created_at.desc(), IMInbound.id.desc())).all()
    chosen, fallback, sending = None, None, None
    for candidate, outbound_state, job_state in candidates:
        if is_deterministic_command(authored(candidate)):
            continue
        submission = active.get(digest(f"im:{candidate.id}"))
        delegated = db.scalar(select(ChannelTask.id).where(
            ChannelTask.workspace_id == binding.workspace_id, ChannelTask.binding_id == binding.id,
            ChannelTask.conversation_id == conversation.id,
            ChannelTask.destination["inbound_id"].as_string() == candidate.id,
        ).limit(1))
        if delegated and submission is None:
            continue
        if outbound_state == "sending":
            sending = sending or candidate
            continue
        item = (candidate, outbound_state, submission)
        if submission is not None or job_state == "leased":
            chosen = item
            break
        if fallback is None and (outbound_state == "queued" or not may_route(authored(candidate))):
            fallback = item
    buffered = target_row_id is None and chosen is None and fallback is not None and fallback[1] is None
    chosen = chosen or fallback
    if chosen is None:
        return IN_FLIGHT_TEXT if sending is not None else NO_REPLY_TEXT
    candidate, outbound_state, submission = chosen
    burst = _buffered_burst(db, candidate, binding, control.id) if buffered else []
    if outbound_state == "queued":
        changed = db.execute(update(IMOutbound).where(
            IMOutbound.id == candidate.id, IMOutbound.status == "queued",
        ).values(status="cancelled", text="", media_json="").execution_options(synchronize_session=False)).rowcount
        if not changed:
            return IN_FLIGHT_TEXT
    changed = db.execute(update(IMInbound).where(
        IMInbound.id == candidate.id, IMInbound.status == candidate.status,
    ).values(status="cancelled", text="", authored_text="", media_json="")
        .execution_options(synchronize_session=False)).rowcount
    if not changed:
        return "这条回复的状态刚刚变化，本次尚未确认停止。请重发 /abort。"
    db.refresh(candidate)
    _signal_generation(db, candidate, binding, session_id)
    for entry in burst:
        changed = db.execute(update(IMInbound).where(IMInbound.id == entry.id, IMInbound.status == "queued")
            .values(status="cancelled", text="", authored_text="", media_json="")
            .execution_options(synchronize_session=False)).rowcount
        if changed:
            db.refresh(entry)
            _signal_generation(db, entry, binding, session_id)
            queue_stopped_card(db, entry, phase=f"request:{control.id}")
    if outbound_state == "queued":
        from app.services.channel_hub import update_outbound_delivery_status

        update_outbound_delivery_status(db, workspace_id=binding.workspace_id,
            external_message_id=f"im_outbound:{candidate.id}", status="failed",
            error_code="im_reply_stopped", error_message="用户已请求停止这条普通回复，未发送。")
    queue_stopped_card(db, candidate, phase=f"request:{control.id}")
    return "已请求停止当前普通回复，后续旧答案不会再排队发送。后台任务不受影响；已发出或正在回传的内容无法撤回。"


def finish_stopped_card(db: Session, row_id: str, settings) -> None:
    """Durably settle a waiting card without publishing any cancelled answer."""
    from app.core.errors import AppError
    from app.services import im_channels as im
    from app.services.im_feishu import update_card_message

    row = db.get(IMInbound, row_id, populate_existing=True)
    if not row or row.status != "cancelled" or not row.connection.startswith("feishu:"):
        return
    placeholder = im._get_feishu_placeholder(row.id, db=db)
    if not placeholder:
        return
    target = im._target(db, row)
    if target is None:
        im._pop_feishu_placeholder(row.id, db=db)
        return
    binding, _ = target
    cfg = im.feishu_config_for_user(db, user_id=binding.user_id, workspace_id=binding.workspace_id)
    if cfg is None or f"feishu:{cfg.app_id}" != row.connection:
        return
    secret, domain = im.decrypt_feishu_credentials(settings, cfg)
    if not update_card_message(placeholder, STOPPED_CARD_TEXT, app_id=cfg.app_id, app_secret=secret, domain=domain):
        raise AppError(503, "im_stopped_card_pending", "停止状态卡片暂未更新，将自动重试。")
    route = im.task_adapter.row_route(db, row, binding)
    conv = im.task_adapter.conversation_for_route(db, binding, route)
    im.cache_quote_message(db, connection=row.connection, message_id=placeholder,
        sender="assistant", text=STOPPED_CARD_TEXT, chat_id=conv.id)
    im._pop_feishu_placeholder(row.id, db=db)
