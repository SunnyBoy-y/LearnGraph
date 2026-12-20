"""Bounded provider read-ahead and cursor lookup between two durable checkpoints."""
from __future__ import annotations

import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Iterable, Iterator
from contextvars import copy_context
from dataclasses import dataclass, replace
from queue import Empty, Full, Queue

from app.providers.ports.model import ProviderStreamEvent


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
