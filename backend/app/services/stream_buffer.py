"""Bounded provider read-ahead and cursor lookup between two durable checkpoints."""
from __future__ import annotations

import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Iterable, Iterator
from contextvars import copy_context
from dataclasses import dataclass, replace
from queue import Empty, Full, Queue

from sqlalchemy import event
from sqlalchemy.orm import Session, object_session

from app.domain.models import MessageControl
from app.core import turn_latency
from app.providers.ports.model import ProviderStreamEvent


class StreamCancellation:
    """Reuse only a recent negative check between consecutive content deltas."""

    _generation = object()
    _poll_seconds = 0.05

    def __init__(self, check: Callable[[], bool]) -> None:
        self._check = check
        self._seen = None
        self._expires = 0.0

    def __call__(self) -> bool:
        # Idle, tool, retry and completion boundaries always consult the DB.
        generation = self._generation
        now = time.monotonic()
        self._seen = None
        if self._check():
            return True
        self._seen = generation
        self._expires = now + self._poll_seconds
        return False

    def on_event(self, item: ProviderStreamEvent) -> bool:
        if (item.type in ("text_delta", "reasoning_delta") and self._seen is self._generation
                and time.monotonic() < self._expires):
            return False
        return self()


# A committed local cancellation invalidates all short-lived negative checks.
# No registry of message IDs or cross-request cancellation state is retained.
_CONTROL_CHANGED = "stream_control_changed"


@event.listens_for(MessageControl, "after_insert")
@event.listens_for(MessageControl, "after_update")
@event.listens_for(MessageControl, "after_delete")
def _control_changed(mapper, connection, control):
    session = object_session(control)
    if session is not None and (control.cancel_requested or control in session.deleted):
        session.info[_CONTROL_CHANGED] = True


@event.listens_for(Session, "after_commit")
def _invalidate_control_checks(session):
    if not session.in_nested_transaction() and session.info.pop(_CONTROL_CHANGED, False):
        StreamCancellation._generation = object()


@event.listens_for(Session, "after_transaction_end")
def _discard_control_change(session, transaction):
    if transaction.parent is None:
        session.info.pop(_CONTROL_CHANGED, None)


@dataclass(frozen=True, slots=True)
class PendingCursor:
    session_id: str
    message_id: str
    message_version_id: str
    sequence: int


class PendingCursors:
    """Only cursor metadata lives here. Event content stays in the owning transaction."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._items: OrderedDict[tuple[str, str], PendingCursor] = OrderedDict()

    def add(self, event) -> None:
        with self._lock:
            self._items[event.workspace_id, event.id] = PendingCursor(
                event.session_id, event.message_id, event.message_version_id, event.sequence,
            )
            if len(self._items) > 4096:
                self._items.popitem(last=False)

    def get(self, workspace_id: str, event_id: str) -> PendingCursor | None:
        with self._lock:
            return self._items.get((workspace_id, event_id))

    def discard(self, snapshots: list[dict]) -> None:
        with self._lock:
            for snapshot in snapshots:
                if "workspace_id" in snapshot and "id" in snapshot:
                    self._items.pop((snapshot["workspace_id"], snapshot["id"]), None)


pending_cursors = PendingCursors()


def coalesce_deltas(events: Iterable[ProviderStreamEvent], *, window_ms: int, count: int,
                    on_idle: Callable[[], None], cancel_read: Callable[[], None] | None = None) -> Iterator[ProviderStreamEvent]:
    """Read provider IO separately. Parsing, tools, checkpoints and DB stay on the caller thread."""
    trace = turn_latency.current.get()
    if trace is not None:
        trace.mark("provider_start")
        source = events

        def observe():
            try:
                for item in source:
                    if item.type in ("text_delta", "reasoning_delta") and turn_latency.has_body_text(item.content):
                        trace.mark("first_" + item.type)
                    yield item
            finally:
                if callable(close := getattr(source, "close", None)):
                    close()

        events = observe()
    if not window_ms or count <= 1:
        yield from events
        return

    inbox: Queue[ProviderStreamEvent | BaseException | None] = Queue(maxsize=8)
    stopped = threading.Event()
    finished = threading.Event()

    def send(item) -> bool:
        while not stopped.is_set():
            try:
                inbox.put(item, timeout=0.05)
                return True
            except Full:
                continue
        return False

    def read() -> None:
        try:
            for item in events:
                if not send(item):
                    return
        except BaseException as error:
            send(error)
        finally:
            finished.set()
            send(None)
            close = getattr(events, "close", None)
            if callable(close):
                close()

    reader = threading.Thread(target=copy_context().run, args=(read,), name="chat-provider-io", daemon=True)
    reader.start()
    previous = None
    body_started = False
    batch: list[str] = []
    size = 0
    deadline = 0.0
    try:
        while True:
            try:
                item = inbox.get(timeout=max(0, deadline - time.monotonic()) if batch else 0.25)
            except Empty:
                if batch:
                    yield replace(previous, content="".join(batch))
                    batch.clear()
                on_idle()
                continue
            if item is None or isinstance(item, BaseException):
                if batch:
                    yield replace(previous, content="".join(batch))
                if item is not None:
                    raise item
                return
            delta = (isinstance(item, ProviderStreamEvent) and item.type in ("text_delta", "reasoning_delta")
                     and isinstance(item.content, str) and item.content)
            same = (delta and previous is not None and item.type == previous.type
                    and item.reasoning_kind == previous.reasoning_kind)
            if delta and item.type == "text_delta" and not body_started and turn_latency.has_body_text(item.content):
                # An initial markdown newline must not spend the first-text bypass.
                body_started = True
                same = False
            length = len(item.content.encode(errors="surrogatepass")) if delta else 0
            if batch and (not same or size + length > 65536 or time.monotonic() >= deadline):
                yield replace(previous, content="".join(batch))
                batch.clear()
            if not same or length >= 65536:
                yield item  # First text, reasoning transitions and control frames bypass the timer.
            else:
                if not batch:
                    deadline = time.monotonic() + window_ms / 1000
                    size = 0
                batch.append(item.content)
                size += length
                if len(batch) >= count or size >= 65536:
                    yield replace(item, content="".join(batch))
                    batch.clear()
            previous = item if delta else None
    finally:
        stopped.set()
        if cancel_read is not None and not finished.is_set():
            cancel_read()
        reader.join(timeout=0.25)
