"""Server-backed per-session queued turns with atomic claim and durable drain."""
from __future__ import annotations

import hashlib
import json
import logging
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import uuid4

from sqlalchemy import func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, aliased

from app.core.admission import acquire_agent_stream_slot
from app.core.config import get_settings
from app.core.database import SessionLocal, enter_active_stream, exit_active_stream
from app.core.errors import AppError
from app.domain.models import ChatSession, DurableJob, Message, MessageSubmission
from app.domain.queued_turn_models import QueuedChatTurn
from app.domain.schemas.chat import MessageCreateRequest
from app.repositories.audit import AuditRepository
from app.repositories.domain import SessionRepository
from app.services.authorization import AuthorizationService
from app.services.durable_queue import DurableQueue

logger = logging.getLogger(__name__)

QUEUED_CHAT_TURN_JOB_KIND = "queued_chat_turn.dispatch"
MAX_QUEUED_TURNS_PER_SESSION = 20
BACKGROUND_DRAIN_DELAY_SECONDS = 2.5
CLIENT_LEASE_SECONDS = 120


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _fingerprint(content: str, payload: dict | None, mode: str) -> str:
    canonical = json.dumps([content, payload or {}, mode], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode()).hexdigest()


def _validate_replay(turn: QueuedChatTurn, fingerprint: str) -> QueuedChatTurn:
    original = turn.request_hash or _fingerprint(turn.content, turn.payload_json, "append")
    if original != fingerprint:
        raise AppError(409, "idempotency_key_reused", "该请求编号已经用于另一条待发消息。")
    return turn


def _submission_id(db: Session, turn: QueuedChatTurn) -> str | None:
    key = hashlib.sha256(f"queued-turn:{turn.id}".encode()).hexdigest()
    return db.scalar(select(MessageSubmission.user_message_id).where(
        MessageSubmission.workspace_id == turn.workspace_id,
        MessageSubmission.session_id == turn.session_id,
        MessageSubmission.idempotency_key_hash == key,
    ))


def _dispatched(message_id: str) -> dict:
    return dict(status="dispatched", dispatched_message_id=message_id,
                claim_token=None, claim_expires_at=None, updated_at=_utc_now())


def validate_queued_claim(db: Session, workspace_id: str, session_id: str, key: str | None,
                          payload: MessageCreateRequest) -> None:
    if not key or not key.startswith("queued-turn:"):
        return
    turn = db.get(QueuedChatTurn, key.removeprefix("queued-turn:"))
    if (not turn or turn.workspace_id != workspace_id or turn.session_id != session_id
            or turn.status != "dispatching" or not turn.claim_token
            or turn.claim_token != payload.queued_turn_token):
        raise AppError(409, "queued_claim_expired", "待发消息已取消或由其他任务接管。")
    if turn.claim_expires_at and turn.claim_expires_at.replace(tzinfo=timezone.utc) <= _utc_now():
        raise AppError(409, "queued_claim_expired", "待发消息领取时间已过期。")


def bind_queued_submission(db: Session, workspace_id: str, session_id: str, key: str,
                           token: str | None, user_message_id: str) -> None:
    """Fence stale senders in the same transaction as the message and submission."""
    if not key.startswith("queued-turn:"):
        return
    turn_id = key.removeprefix("queued-turn:")
    active_job = select(DurableJob.id).where(
        DurableJob.workspace_id == workspace_id, DurableJob.dedupe_key == f"queued-turn-drain:{turn_id}",
        DurableJob.status == "leased", DurableJob.lease_token == token,
        DurableJob.lease_expires_at > _utc_now(),
    ).exists()
    claimed = db.execute(update(QueuedChatTurn).where(
        QueuedChatTurn.id == turn_id, QueuedChatTurn.workspace_id == workspace_id,
        QueuedChatTurn.session_id == session_id, QueuedChatTurn.status == "dispatching",
        QueuedChatTurn.claim_token.is_not(None), QueuedChatTurn.claim_token == token,
        or_(QueuedChatTurn.claim_expires_at > _utc_now(), active_job),
    ).values(**_dispatched(user_message_id)).execution_options(synchronize_session=False))
    if claimed.rowcount != 1:
        db.rollback()
        raise AppError(409, "queued_claim_expired", "待发消息已取消或由其他任务接管。")


def _has_inflight_assistant_message(db: Session, workspace_id: str, session_id: str) -> bool:
    from app.services.chat_attachment_progress import waiting_for_attachments

    if waiting_for_attachments(workspace_id, session_id):
        return True
    return (
        db.scalar(
            select(Message.id)
            .where(
                Message.workspace_id == workspace_id,
                Message.session_id == session_id,
                Message.role == "assistant",
                Message.status.in_(("pending", "streaming")),
            )
            .limit(1)
        )
        is not None
    )


class QueuedTurnService:
    """Manage durable queued turns for a chat session."""

    def __init__(self, db: Session, workspace_id: str, actor_id: str) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id
        self.sessions = SessionRepository(db, workspace_id)
        self.audit = AuditRepository(db, workspace_id)

    def _require_session(self, session_id: str, *, allow_closed: bool = False) -> ChatSession:
        session = self.sessions.require(session_id, "session")
        if not allow_closed and session.status != "active":
            raise AppError(409, "session_closed", "当前会话已关闭，无法排队发送消息。")
        return session

    def _lock_queue(self, session_id: str) -> None:
        """Serialize capacity, ordering and ownership checks for this session."""
        if self.db.get_bind().dialect.name == "sqlite":
            conn = self.db.connection()
            if not conn.connection.driver_connection.in_transaction:
                conn.exec_driver_sql("BEGIN IMMEDIATE")
        else:
            self.db.execute(select(ChatSession.id).where(
                ChatSession.id == session_id, ChatSession.workspace_id == self.workspace_id,
            ).with_for_update())

    def list_turns(self, session_id: str) -> list[QueuedChatTurn]:
        self._require_session(session_id, allow_closed=True)
        return list(
            self.db.scalars(
                select(QueuedChatTurn)
                .where(
                    QueuedChatTurn.workspace_id == self.workspace_id,
                    QueuedChatTurn.session_id == session_id,
                    QueuedChatTurn.status.in_(("queued", "dispatching")),
                )
                .order_by(QueuedChatTurn.position.asc(), QueuedChatTurn.created_at.asc())
            ).all()
        )

    def enqueue_turn(
        self,
        session_id: str,
        *,
        client_request_id: str,
        content: str,
        payload: dict[str, Any] | None = None,
        mode: str = "append",
    ) -> QueuedChatTurn:
        self._require_session(session_id)
        normalized_key = client_request_id.strip()
        fingerprint = _fingerprint(content, payload, mode)
        if not normalized_key:
            raise AppError(422, "invalid_client_request_id", "client_request_id is required")

        self._lock_queue(session_id)
        existing = self.db.scalar(
            select(QueuedChatTurn).where(
                QueuedChatTurn.workspace_id == self.workspace_id,
                QueuedChatTurn.session_id == session_id,
                QueuedChatTurn.client_request_id == normalized_key,
            )
        )
        if existing is not None:
            self.db.commit()
            return _validate_replay(existing, fingerprint)

        active_count = (
            self.db.scalar(
                select(func.count())
                .select_from(QueuedChatTurn)
                .where(
                    QueuedChatTurn.workspace_id == self.workspace_id,
                    QueuedChatTurn.session_id == session_id,
                    QueuedChatTurn.status.in_(("queued", "dispatching")),
                )
            )
            or 0
        )
        if active_count >= MAX_QUEUED_TURNS_PER_SESSION:
            self.db.rollback()
            raise AppError(
                429,
                "queued_turn_limit_reached",
                f"当前会话最多排队 {MAX_QUEUED_TURNS_PER_SESSION} 条待发消息。",
            )

        if mode == "interrupt":
            min_pos = self.db.scalar(
                select(func.min(QueuedChatTurn.position)).where(
                    QueuedChatTurn.workspace_id == self.workspace_id,
                    QueuedChatTurn.session_id == session_id,
                    QueuedChatTurn.status == "queued",
                )
            )
            position = (min_pos - 1) if min_pos is not None else 0
        else:
            max_pos = self.db.scalar(
                select(func.max(QueuedChatTurn.position)).where(
                    QueuedChatTurn.workspace_id == self.workspace_id,
                    QueuedChatTurn.session_id == session_id,
                )
            )
            position = (max_pos + 1) if max_pos is not None else 0

        now = _utc_now()
        turn = QueuedChatTurn(
            id=str(uuid4()),
            workspace_id=self.workspace_id,
            session_id=session_id,
            created_by=self.actor_id,
            client_request_id=normalized_key,
            request_hash=fingerprint,
            position=position,
            status="queued",
            content=content,
            payload_json=dict(payload or {}),
            created_at=now,
            updated_at=now,
        )
        self.db.add(turn)
        try:
            self.db.flush()
        except IntegrityError:
            self.db.rollback()
            replayed = self.db.scalar(
                select(QueuedChatTurn).where(
                    QueuedChatTurn.workspace_id == self.workspace_id,
                    QueuedChatTurn.session_id == session_id,
                    QueuedChatTurn.client_request_id == normalized_key,
                )
            )
            if replayed is not None:
                return _validate_replay(replayed, fingerprint)
            raise
        self.audit.record(
            actor_id=self.actor_id,
            action="chat.queued_turn.enqueued",
            resource_type="chat_session",
            resource_id=session_id,
            details={"turn_id": turn.id, "mode": mode},
        )
        _enqueue_dispatch(self.db, turn, BACKGROUND_DRAIN_DELAY_SECONDS)
        self.db.commit()
        self.db.refresh(turn)
        return turn

    def update_turn(
        self,
        session_id: str,
        turn_id: str,
        *,
        content: str | None = None,
        payload: dict[str, Any] | None = None,
    ) -> QueuedChatTurn:
        self._require_session(session_id)
        turn = self._require_turn(session_id, turn_id)
        if turn.status != "queued":
            raise AppError(409, "queued_turn_not_editable", "该待发消息已在发送中或已结束，无法编辑。")
        values = {"updated_at": _utc_now()}
        if content is not None:
            values["content"] = content
        if payload is not None:
            values["payload_json"] = dict(payload)
        changed = self.db.execute(update(QueuedChatTurn).where(
            QueuedChatTurn.id == turn_id, QueuedChatTurn.status == "queued",
        ).values(**values))
        if changed.rowcount != 1:
            self.db.rollback()
            raise AppError(409, "queued_turn_not_editable", "该待发消息已在发送中或已结束，无法编辑。")
        self.db.commit()
        self.db.refresh(turn)
        return turn

    def cancel_turn(self, session_id: str, turn_id: str) -> QueuedChatTurn:
        self._require_session(session_id, allow_closed=True)
        turn = self._require_turn(session_id, turn_id)
        if turn.status in {"cancelled", "dispatched"}:
            return turn
        changed = self.db.execute(update(QueuedChatTurn).where(
            QueuedChatTurn.id == turn_id, QueuedChatTurn.status.in_(("queued", "dispatching")),
        ).values(status="cancelled", claim_token=None, claim_expires_at=None, updated_at=_utc_now()))
        if changed.rowcount != 1:
            self.db.rollback()
            raise AppError(409, "queued_turn_sent", "消息已发送。")
        self.audit.record(
            actor_id=self.actor_id,
            action="chat.queued_turn.cancelled",
            resource_type="chat_session",
            resource_id=session_id,
            details={"turn_id": turn.id},
        )
        self.db.commit()
        self.db.refresh(turn)
        return turn

    def promote_turn(
        self,
        session_id: str,
        turn_id: str,
        *,
        cancel_active_fn: Any | None = None,
    ) -> tuple[QueuedChatTurn, str | None]:
        self._require_session(session_id)
        turn = self._require_turn(session_id, turn_id)
        if turn.status != "queued":
            raise AppError(409, "queued_turn_not_promotable", "该待发消息不在排队状态。")
        min_pos = self.db.scalar(
            select(func.min(QueuedChatTurn.position)).where(
                QueuedChatTurn.workspace_id == self.workspace_id,
                QueuedChatTurn.session_id == session_id,
                QueuedChatTurn.status == "queued",
            )
        )
        turn.position = (min_pos - 1) if min_pos is not None else 0
        turn.updated_at = _utc_now()
        self.db.commit()
        self.db.refresh(turn)

        cancelled_message_id: str | None = None
        if callable(cancel_active_fn):
            active_msg_id = self.db.scalar(
                select(Message.id)
                .where(
                    Message.workspace_id == self.workspace_id,
                    Message.session_id == session_id,
                    Message.role == "assistant",
                    Message.status.in_(("pending", "streaming")),
                )
                .order_by(Message.created_at.desc())
                .limit(1)
            )
            if active_msg_id:
                cancel_active_fn(session_id, active_msg_id)
                cancelled_message_id = active_msg_id
        return turn, cancelled_message_id

    def claim_turn(
        self,
        session_id: str,
        turn_id: str | None = None,
        *,
        job: DurableJob | None = None,
    ) -> QueuedChatTurn | None:
        """Atomically transition one queued turn to ``dispatching`` (CAS)."""
        self._require_session(session_id)
        self._lock_queue(session_id)
        if turn_id is None:
            candidate = self.db.scalar(
                select(QueuedChatTurn)
                .where(
                    QueuedChatTurn.workspace_id == self.workspace_id,
                    QueuedChatTurn.session_id == session_id,
                    QueuedChatTurn.status == "queued",
                )
                .order_by(QueuedChatTurn.position.asc(), QueuedChatTurn.created_at.asc())
                .limit(1)
            )
            if candidate is None:
                self.db.rollback()
                return None
            turn_id = candidate.id

        now = _utc_now()
        eligible = QueuedChatTurn.status == "queued"
        if job is not None:
            # A renewed worker lease supersedes its crashed predecessor immediately.
            eligible = or_(eligible, (QueuedChatTurn.status == "dispatching") & or_(
                QueuedChatTurn.claim_expires_at.is_(None), QueuedChatTurn.claim_expires_at <= now,
            ))
            eligible &= select(DurableJob.id).where(
                DurableJob.id == job.id, DurableJob.status == "leased",
                DurableJob.lease_token == job.lease_token, DurableJob.lease_expires_at > now,
            ).exists()
        token = job.lease_token if job is not None else str(uuid4())
        other = aliased(QueuedChatTurn)
        busy = select(other.id).where(
            other.workspace_id == self.workspace_id, other.session_id == session_id,
            other.status == "dispatching", other.id != turn_id,
        ).exists()
        if job is not None:
            # A legacy session can have several stale claims. Only its head may recover.
            head = self.db.scalar(_head(self.workspace_id, session_id))
            if head is None or head.id != turn_id or _has_inflight_assistant_message(
                self.db, self.workspace_id, session_id
            ):
                self.db.rollback()
                return None
        else:
            eligible &= ~busy
        updated = self.db.execute(
            update(QueuedChatTurn)
            .where(
                QueuedChatTurn.id == turn_id,
                QueuedChatTurn.workspace_id == self.workspace_id,
                QueuedChatTurn.session_id == session_id,
                eligible,
            )
            .values(status="dispatching", updated_at=now, claim_token=token,
                    claim_expires_at=None if job else now + timedelta(seconds=CLIENT_LEASE_SECONDS))
            .execution_options(synchronize_session=False)
        )
        if updated.rowcount != 1:
            self.db.rollback()
            return None
        self.db.commit()
        return self.db.get(QueuedChatTurn, turn_id, populate_existing=True)

    def settle_claim(self, session_id: str, turn_id: str, token: str | None, *,
                     requeue: bool = False, dispatched_message_id: str | None = None) -> QueuedChatTurn:
        self._require_session(session_id, allow_closed=True)
        turn = self._require_turn(session_id, turn_id)
        if turn.status == "dispatched":
            return turn
        message_id = _submission_id(self.db, turn)
        if not requeue and (not message_id or (dispatched_message_id and message_id != dispatched_message_id)):
            raise AppError(409, "queued_submission_missing", "消息尚未确认保存。")
        values = _dispatched(message_id) if message_id else dict(
            status="queued", claim_token=None, claim_expires_at=None, updated_at=_utc_now(),
        )
        updated = self.db.execute(update(QueuedChatTurn).where(
            QueuedChatTurn.id == turn.id, QueuedChatTurn.status == "dispatching",
            QueuedChatTurn.claim_token == token,
        ).values(**values))
        if updated.rowcount != 1:
            self.db.rollback()
            raise AppError(409, "queued_claim_expired", "待发消息已取消或由其他任务接管。")
        self.db.commit()
        self.db.refresh(turn)
        return turn

    def _require_turn(self, session_id: str, turn_id: str) -> QueuedChatTurn:
        turn = self.db.scalar(
            select(QueuedChatTurn).where(
                QueuedChatTurn.id == turn_id,
                QueuedChatTurn.workspace_id == self.workspace_id,
                QueuedChatTurn.session_id == session_id,
            )
        )
        if turn is None:
            raise AppError(404, "queued_turn_not_found", "Queued turn was not found")
        return turn


def _enqueue_dispatch(db: Session, turn: QueuedChatTurn, delay_seconds: float) -> None:
    DurableQueue(db).enqueue(
        workspace_id=turn.workspace_id, kind=QUEUED_CHAT_TURN_JOB_KIND,
        payload={"session_id": turn.session_id, "turn_id": turn.id},
        dedupe_key=f"queued-turn-drain:{turn.id}",
        available_at=_utc_now() + timedelta(seconds=max(0.0, delay_seconds)),
        max_attempts=3, commit=False,
    )


def _head(workspace_id: str, session_id: str):
    return select(QueuedChatTurn).where(
        QueuedChatTurn.workspace_id == workspace_id, QueuedChatTurn.session_id == session_id,
        QueuedChatTurn.status.in_(("queued", "dispatching")),
    ).order_by(QueuedChatTurn.status.asc(), QueuedChatTurn.position.asc(),
               QueuedChatTurn.created_at.asc(), QueuedChatTurn.id.asc()).limit(1)


def schedule_queued_turn_drain(db: Session, workspace_id: str, session_id: str, *,
                               delay_seconds: float = BACKGROUND_DRAIN_DELAY_SECONDS) -> bool:
    turn = db.scalar(_head(workspace_id, session_id))
    if turn is None:
        return False
    _enqueue_dispatch(db, turn, delay_seconds)
    db.commit()
    return True


def reconcile_queued_turns() -> None:
    """Repair pre-upgrade orphans, including jobs settled before their message was saved."""
    with SessionLocal() as db:
        rows = db.execute(select(QueuedChatTurn, DurableJob).outerjoin(DurableJob, (
            (DurableJob.workspace_id == QueuedChatTurn.workspace_id) &
            (DurableJob.dedupe_key == 'queued-turn-drain:' + QueuedChatTurn.id)
        )).join(ChatSession, ChatSession.id == QueuedChatTurn.session_id).where(
            ChatSession.status == "active", QueuedChatTurn.status.in_(("queued", "dispatching")),
            or_(DurableJob.id.is_(None), DurableJob.status == "completed",
                (QueuedChatTurn.status == "dispatching") & (DurableJob.status == "failed")),
        ).limit(100)).all()
        for turn, job in rows:
            if job is None:
                _enqueue_dispatch(db, turn, 0)
            else:
                db.execute(update(DurableJob).where(
                    DurableJob.id == job.id, DurableJob.status == job.status,
                ).values(status="queued", attempt_count=0, available_at=_utc_now(), completed_at=None))
        db.commit()


def _dispatch_stream(db: Session, turn: QueuedChatTurn):
    from app.services.chat_service_factory import build_background_workspace_context, build_chat_service

    settings = get_settings()
    context = build_background_workspace_context(db, workspace_id=turn.workspace_id, actor_id=turn.created_by)
    auth = AuthorizationService(db, context.principal)
    if context.principal.must_change_password or not auth.can_access_resource(
        context.workspace, "session", turn.session_id, "write"
    ):
        raise AppError(403, "queued_turn_access_revoked", "待发消息的发起人已失去会话写权限。")
    raw = turn.payload_json or {}
    fields = {name: raw[name] for name in (
        "provider_id", "model_id", "thinking_mode", "agent_mode", "require_stream_svg", "search_route",
        "web_search", "allowed_domains", "file_ids", "sticker_ids", "generation_mode", "goal_mode",
    ) if raw.get(name) is not None}
    if fields.get("generation_mode") == "image":
        from app.providers.factory import image_provider_for_workspace
        from app.services.image_chat import ImageChatService

        fields.update(image_size=raw.get("image_size") or "auto", source_file_ids=fields.pop("file_ids", []),
                      agent_mode=False, web_search=False, search_route="disabled", thinking_mode="off")
        service = ImageChatService(db, context.workspace_id, turn.created_by, settings,
            image_provider_for_workspace(db, turn.workspace_id, settings,
                                         model_id=fields.get("model_id"), provider_id=fields.get("provider_id")))
    else:
        service = build_chat_service(db, workspace_context=context, settings=settings,
            model_id=fields.get("model_id"), provider_id=fields.get("provider_id"),
            thinking_mode=fields.get("thinking_mode"), search_route=fields.get("search_route"),
            agent_mode=bool(fields.get("agent_mode")))
    content = turn.content.strip() or ("[表情]" if fields.get("sticker_ids") else "")
    request = MessageCreateRequest(content=content, queued_turn_token=turn.claim_token, **fields)
    key = f"queued-turn:{turn.id}"
    service.preflight_create_stream(turn.session_id, request, idempotency_key=key, last_event_id=None)
    yield from service.create_stream(turn.session_id, request, idempotency_key=key)


def run_queued_turn_dispatch(job: DurableJob, worker_id: str) -> None:
    session_id = str(job.payload["session_id"])
    turn_id = str(job.payload["turn_id"])
    with SessionLocal() as db:
        queue = DurableQueue(db, worker_id=worker_id)
        session = db.get(ChatSession, session_id)
        turn = db.get(QueuedChatTurn, turn_id)
        if (session is None or session.workspace_id != job.workspace_id or session.status != "active"
                or turn is None or turn.session_id != session_id or turn.workspace_id != job.workspace_id
                or turn.status not in {"queued", "dispatching"}):
            queue.complete(job)
            return
        message_id = _submission_id(db, turn)
        if message_id:
            db.execute(update(QueuedChatTurn).where(
                QueuedChatTurn.id == turn_id, QueuedChatTurn.status.in_(("queued", "dispatching")),
            ).values(**_dispatched(message_id)))
            queue.complete(job)
            return
        if db.scalar(_head(job.workspace_id, session_id)) is not turn or _has_inflight_assistant_message(
            db, job.workspace_id, session_id
        ):
            queue.rearm(job, delay_seconds=3)
            return
        svc = QueuedTurnService(db, job.workspace_id, turn.created_by)
        ticket = acquire_agent_stream_slot()
        if ticket is None:
            queue.rearm(job, delay_seconds=3)
            return
        enter_active_stream()
        try:
            turn = svc.claim_turn(session_id, turn_id, job=job)
            if turn is None:
                queue.rearm(job, delay_seconds=3)
                return
            for _ in _dispatch_stream(db, turn):
                pass
            db.refresh(turn)
            if turn.status != "dispatched":
                raise RuntimeError("Queued stream ended before submission")
            queue.complete(job)
        except Exception as exc:
            db.rollback()
            logger.exception("Queued turn dispatch failed for %s", turn_id)
            # Only the current lease can rewind the turn. A committed submission
            # owns its own recovery even if generation fails after acceptance.
            changed = db.execute(update(QueuedChatTurn).where(
                QueuedChatTurn.id == turn_id, QueuedChatTurn.claim_token == job.lease_token,
                QueuedChatTurn.status == "dispatching",
            ).values(status="queued", claim_token=None, claim_expires_at=None, updated_at=_utc_now()))
            current = db.get(QueuedChatTurn, turn_id)
            if not changed.rowcount and current is not None and current.status == "dispatched":
                queue.complete(job)
            else:
                queue.fail(job, type(exc).__name__, error_code="queued_turn_dispatch_failed")
        finally:
            exit_active_stream()
            ticket.release()
