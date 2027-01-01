import logging
from dataclasses import dataclass, field

from sqlalchemy import func, select
from app.services import stream_journal

from app.domain.models import (
    Message,
    MessagePartRecord,
    MessageStreamEvent,
    MessageSubmission,
    MessageVersion,
    ProviderResponseState,
)

TERMINAL_SUBMISSION_STATUSES = {"completed", "failed", "cancelled"}


@dataclass
class InterruptedStreamRecovery:
    """Aggregate result of orphaned-stream terminalization on startup.

    ``recovered`` counts every assistant stream that was sitting in a
    ``pending``/``streaming`` state and was moved to a terminal-ish status.
    ``resumable`` lists the ``(message_id, message_version_id)`` pairs that
    reached a checkpoint before the crash and were parked as ``interrupted``
    rather than ``failed`` — the backend may resume them.
    """

    recovered: int = 0
    resumable: list[tuple[str, str]] = field(default_factory=list)
    deferred: int = 0


def _orphaned_stream_is_resumable(db, message, version) -> bool:
    """A crash is recoverable when at least one agent step was committed."""
    if version is None:
        return False
    state = db.scalar(
        select(ProviderResponseState).where(ProviderResponseState.message_version_id == version.id)
    )
    if state is not None:
        return True
    completed_part = db.scalar(
        select(MessagePartRecord)
        .where(
            MessagePartRecord.message_version_id == version.id,
            MessagePartRecord.status == "completed",
        )
        .limit(1)
    )
    return completed_part is not None


def _terminalize_orphaned_message(db, message, recovery: InterruptedStreamRecovery) -> stream_journal.Tail | None:
    """Move one orphaned in-flight assistant message to ``interrupted`` or ``failed``.

    Shared by the startup sweep (:func:`mark_interrupted_message_streams`) and
    the heartbeat-loss GC so the resumability rule stays in one place.
    """

    version = db.scalar(
        select(MessageVersion)
        .where(
            MessageVersion.message_id == message.id,
            MessageVersion.status.in_(("pending", "streaming")),
        )
        .order_by(MessageVersion.version.desc())
        .limit(1)
    )
    tail = stream_journal.restore(db, message, version) if version is not None else None
    resumable = _orphaned_stream_is_resumable(db, message, version)
    parked_status = "interrupted" if resumable else "failed"

    message.status = parked_status
    message.parts = [
        {
            **part,
            "status": (
                parked_status if part.get("status") in {"pending", "streaming"} else part.get("status")
            ),
        }
        for part in (message.parts or [])
    ]
    if version is None:
        recovery.recovered += 1
        return

    version.status = parked_status
    version.provider_trace = {
        **(version.provider_trace or {}),
        "interrupted_by_backend_restart": True,
    }
    for part in db.scalars(
        select(MessagePartRecord).where(
            MessagePartRecord.message_version_id == version.id,
            MessagePartRecord.status.in_(("pending", "streaming")),
        )
    ).all():
        part.status = parked_status
    orphaned_submissions = db.scalars(
        select(MessageSubmission).where(
            MessageSubmission.message_version_id == version.id,
            ~MessageSubmission.status.in_(TERMINAL_SUBMISSION_STATUSES),
        )
    ).all()
    for submission in orphaned_submissions:
        # ``interrupted`` is intentionally excluded from
        # TERMINAL_SUBMISSION_STATUSES so the replay window for the message
        # stays observable while it is parked awaiting resume/retry.
        submission.status = "interrupted" if resumable else "failed"

    last_sequence = (
        db.scalar(
            select(func.max(MessageStreamEvent.sequence)).where(
                MessageStreamEvent.message_version_id == version.id
            )
        )
        or 0
    )
    if resumable:
        event_type = "message.interrupted"
        error_code = "backend_process_restarted_resumable"
        error_message = (
            "The backend process restarted after this response had partially "
            "completed. The durable part is preserved and the task can be resumed."
        )
    else:
        event_type = "message.failed"
        error_code = "backend_process_restarted"
        error_message = (
            "The backend process restarted before generation completed. The partial response was preserved."
        )
    db.add(
        MessageStreamEvent(
            workspace_id=message.workspace_id,
            session_id=message.session_id,
            message_id=message.id,
            message_version_id=version.id,
            sequence=last_sequence + 1,
            event_type=event_type,
            payload={
                "status": parked_status,
                "error": {"code": error_code, "message": error_message},
            },
        )
    )
    recovery.recovered += 1
    if resumable:
        recovery.resumable.append((message.id, version.id))
    return tail


def mark_interrupted_message_streams() -> InterruptedStreamRecovery:
    """Terminalize streams orphaned by an actual backend process exit.

    A generation is *resumable* when at least one agent step had already been
    committed to the durable store before the crash — materialized either as a
    persisted ``ProviderResponseState`` or as a ``completed`` message part. Such
    a stream keeps its continuation state and is parked in the non-terminal
    ``interrupted`` status so the backend can resume it or the user
    can retry it. Streams that never reached a checkpoint are recorded as the
    ordinary terminal ``failed`` status so the UI does not offer a misleading
    "重试中断" affordance on an empty partial.
    """

    from app.core.database import SessionLocal

    recovery = InterruptedStreamRecovery()
    with SessionLocal() as db:
        messages = db.scalars(
            select(Message).where(
                Message.role == "assistant",
                Message.status.in_(("pending", "streaming")),
            )
        ).all()
        tails = []
        for message in messages:
            try:
                tail = _terminalize_orphaned_message(db, message, recovery)
            except stream_journal.UnreadableCheckpoint:
                # Keep the active version and its shard for the next startup;
                # do not silently truncate acknowledged progress or replay tools.
                logging.getLogger(__name__).error('Deferred unreadable checkpoint for message %s', message.id)
                recovery.deferred += 1
                continue
            if tail is not None:
                tails.append(tail)
        db.commit()
        for tail in tails:
            tail.remove()
        stream_journal.reap_finished(db)
    return recovery
