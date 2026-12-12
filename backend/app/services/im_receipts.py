"""Collect accepted text fragments without changing the transports' string return contract."""
from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
import logging


logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class TextReceipt:
    message_id: str
    text: str
    reference_kind: str = "platform_receipt"
    replace_existing: bool = False


@dataclass
class TextReceiptCapture:
    provider: str
    destination: str
    nonce: str
    on_accept: Callable[[TextReceipt], None] | None = None
    native_used: bool = False
    receipts: list[TextReceipt] = field(default_factory=list)


_ACTIVE_CAPTURE: ContextVar[TextReceiptCapture | None] = ContextVar("im_text_receipts", default=None)


@contextmanager
def capture_text_receipts(provider: str, destination: str, nonce: str, *,
                          on_accept: Callable[[TextReceipt], None] | None = None) -> Iterator[TextReceiptCapture]:
    capture = TextReceiptCapture(provider, destination, nonce, on_accept)
    token = _ACTIVE_CAPTURE.set(capture)
    try:
        yield capture
    finally:
        _ACTIVE_CAPTURE.reset(token)


def _matching_capture(provider: str, destination: str, nonce: str) -> TextReceiptCapture | None:
    capture = _ACTIVE_CAPTURE.get()
    if capture and (capture.provider, capture.destination, capture.nonce) == (provider, destination, nonce):
        return capture
    return None


def start_text_delivery(provider: str, destination: str, nonce: str) -> None:
    capture = _matching_capture(provider, destination, nonce)
    if capture is not None:
        capture.native_used = True


def record_text_receipt(provider: str, destination: str, nonce: str, message_id: str, text: str, *,
                        reference_kind: str = "platform_receipt", replace_existing: bool = False) -> None:
    capture = _matching_capture(provider, destination, nonce)
    if capture is None or not isinstance(message_id, str) or not message_id.strip():
        return
    capture.native_used = True
    receipt = TextReceipt(message_id, text, reference_kind, replace_existing)
    capture.receipts.append(receipt)
    if capture.on_accept is not None:
        capture.on_accept(receipt)


def send_text_with_quote_cache(db, *, binding, conversation, route: dict, text: str, nonce: str,
                               transport: Callable, transport_kwargs: dict, channel_message_id: str | None = None) -> str:
    """Persist each accepted fragment immediately, including those preceding a later failure."""
    from app.core.errors import AppError
    from sqlalchemy import select
    from app.domain.im_models import IMQuoteCache
    from app.services import im_channel_task_adapter as adapter, im_channels as im

    provider = "wechat" if binding.connection.startswith("wechat:") else "feishu"
    expected_id = adapter.group_key(binding, route) if route["receive_id_type"] == "chat_id" else binding.sender
    if (conversation is None or conversation.workspace_id != binding.workspace_id or conversation.user_id != binding.user_id
        or conversation.connection != binding.connection or conversation.platform != provider
        or conversation.external_conversation_id != expected_id
        or (provider == "feishu" and transport_kwargs.get("receive_id_type", "open_id") != route["receive_id_type"])):
        raise AppError(409, "im_quote_origin_changed", "无法确认原消息会话，未发送。")
    connection, conversation_id = binding.connection, conversation.id

    def accepted(receipt: TextReceipt) -> None:
        try:
            if not receipt.replace_existing and db.scalar(select(IMQuoteCache.id).where(
                IMQuoteCache.connection == connection, IMQuoteCache.message_id == receipt.message_id,
            )):
                # A repeated create UUID can acknowledge the old message without changing its body.
                return
            cached = im.cache_quote_message(db, connection=connection, message_id=receipt.message_id,
                sender="assistant", text=receipt.text, chat_id=conversation_id,
                create_only=not receipt.replace_existing)
            if channel_message_id and cached:
                try:
                    from app.services.im_quote_context import remember_quote_anchor

                    with db.begin_nested():
                        remember_quote_anchor(db, binding=binding, conversation=conversation,
                            channel_message_id=channel_message_id, native_id=receipt.message_id,
                            text=receipt.text, reference_kind=receipt.reference_kind)
                except Exception:
                    logger.warning("An accepted receipt could not be linked to its rich output")
            # Receipt metadata must survive a later fragment failure and the queue's rollback.
            db.commit()
        except Exception:
            db.rollback()
            logger.warning("An accepted IM text receipt could not be cached")

    with capture_text_receipts(provider, route["receive_id"], nonce, on_accept=accepted) as capture:
        result = transport(route["receive_id"], text, nonce, **transport_kwargs)
        # Existing injected transports still return only a receipt; native no-op sends are not receipts.
        if not capture.native_used and isinstance(result, str) and result.strip():
            accepted(TextReceipt(result, text))
    return result
