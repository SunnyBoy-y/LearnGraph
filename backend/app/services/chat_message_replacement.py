"""Discard replaced answer bodies while preserving historical and billing links."""

from sqlalchemy import delete
from sqlalchemy.orm import Session

from app.domain.models import (
    MessageControl,
    MessagePartRecord,
    MessageStreamEvent,
    MessageVersion,
    ProviderResponseState,
)


def discard_replaced_answer(
    db: Session, previous: MessageVersion, replacement: MessageVersion
) -> None:
    # Keep a content-free tombstone for existing billing, artifact and submission
    # foreign keys. Earlier historical versions are deliberately untouched.
    for model in (MessageStreamEvent, ProviderResponseState, MessagePartRecord):
        db.execute(
            delete(model).where(
                model.workspace_id == previous.workspace_id,
                model.message_version_id == previous.id,
            )
        )
    control = db.get(MessageControl, previous.id)
    if control is not None:
        control.cancel_requested = True
    previous.status = "replaced"
    previous.provider_trace = {"replaced_by_version_id": replacement.id}
