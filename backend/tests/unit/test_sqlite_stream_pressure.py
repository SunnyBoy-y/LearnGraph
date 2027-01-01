from concurrent.futures import ThreadPoolExecutor
import threading
import time

import pytest
from sqlalchemy import JSON, create_engine, event, select

from app.core import database
from app.core.admission import AgentStreamAdmissionGate
from app.core.migrations import _queued_turn_leases
from app.domain.models import MessageStreamEvent, StreamReplayJSON
from app.domain.queued_turn_models import QueuedChatTurn
from app.providers.ports.model import ProviderStreamEvent
from app.services.stream_buffer import coalesce_deltas


def test_first_visible_text_arrives_while_provider_is_still_waiting():
    received = threading.Event()

    def events():
        yield ProviderStreamEvent("text_delta", content="\n")
        yield ProviderStreamEvent("text_delta", content="\u200b")
        yield ProviderStreamEvent("text_delta", content="answer")
        assert received.wait(3), "first text waited for a later provider frame"
        yield ProviderStreamEvent("done")

    buffered = coalesce_deltas(events(), window_ms=10000, count=32, on_idle=lambda: None)
    assert [next(buffered).content for _ in range(3)] == ["\n", "\u200b", "answer"]
    received.set()
    assert [item.type for item in buffered] == ["done"]


def test_provider_batch_preserves_failure_boundaries_and_deadline():
    release = threading.Event()

    def events():
        for text in ("first", "a", "b"):
            yield ProviderStreamEvent("text_delta", content=text)
        assert release.wait(3)
        yield ProviderStreamEvent("reasoning_delta", content="summary", reasoning_kind="summary")
        yield ProviderStreamEvent("tool_calls", tool_calls=[{"id": "t"}])
        for text in ("c", "d", "e"):
            yield ProviderStreamEvent("text_delta", content=text)
        raise RuntimeError("provider closed")

    buffered = coalesce_deltas(events(), window_ms=25, count=32, on_idle=lambda: None)
    assert next(buffered).content == "first"
    assert next(buffered).content == "ab"
    release.set()
    assert next(buffered).reasoning_kind == "summary"
    assert next(buffered).tool_calls == [{"id": "t"}]
    assert next(buffered).content == "c"
    assert next(buffered).content == "de"
    with pytest.raises(RuntimeError, match="provider closed"):
        next(buffered)


def test_legacy_schema_upgrades_twice_and_preserves_pending_claim(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'legacy.db'}")
    with engine.begin() as conn:
        conn.exec_driver_sql("CREATE TABLE queued_chat_turns (id TEXT PRIMARY KEY, status TEXT)")
        conn.exec_driver_sql("INSERT INTO queued_chat_turns VALUES ('old', 'dispatching')")
        _queued_turn_leases(conn)
        _queued_turn_leases(conn)
        assert conn.execute(select(QueuedChatTurn.status, QueuedChatTurn.claim_token,
                                   QueuedChatTurn.claim_expires_at, QueuedChatTurn.request_hash)).one() == (
            'dispatching', None, None, None,
        )
    engine.dispose()


@pytest.mark.parametrize("mode,level", [("FULL", 2), ("NORMAL", 1)])
def test_checkpoint_storage_and_per_connection_sync(tmp_path, monkeypatch, mode, level):
    monkeypatch.setattr(database.settings, "sqlite_synchronous", mode)
    engine = create_engine(f"sqlite:///{tmp_path / 'chat.db'}")
    event.listen(engine, "connect", database._configure_sqlite_connection)
    with engine.connect() as one, engine.connect() as two:
        for conn in (one, two):
            assert conn.exec_driver_sql("PRAGMA synchronous").scalar() == level
            assert conn.exec_driver_sql("PRAGMA journal_mode").scalar() == "wal"
    payload = {"answer_parts": [{"content": "图谱" * 8192}]}
    codec = StreamReplayJSON()
    column = MessageStreamEvent.__table__.c.payload
    assert isinstance(column.type, JSON)
    assert isinstance(column.type.dialect_impl(engine.dialect), StreamReplayJSON)
    packed = codec.process_bind_param(payload, engine.dialect)
    assert len(str(packed)) < 1000
    for row in (payload, packed):
        assert codec.process_result_value(row, engine.dialect) == payload
    engine.dispose()


def test_adaptive_gate_does_not_revoke_active_tickets(monkeypatch):
    gate = AgentStreamAdmissionGate(8, adaptive=True)
    samples = iter([(0, 0, 0), (10, 2000, 0), (20, 2005, 0), (30, 2010, 0)])
    monkeypatch.setattr(database, 'sqlite_pressure_counters', lambda: next(samples))
    tickets = [gate.try_acquire() for _ in range(8)]
    gate._sample_at = 0
    assert gate.try_acquire() is None
    assert gate.limit == 6 and gate.in_flight() == 8
    for ticket in tickets:
        ticket.release()
    for expected in [7, 8]:
        gate._sample_at = 0
        assert gate.snapshot()['limit'] == expected


def test_priority_and_waiter_timeout():
    lock = database._CrossThreadRLock()
    order = []

    def run(priority):
        with database.sqlite_write_priority(priority):
            token = lock.acquire_token(timeout=2)
            assert token is not None
            order.append(priority)
            lock.release_token(token)

    with ThreadPoolExecutor(3) as pool:
        token = lock.acquire_token()
        tasks = []
        try:
            assert pool.submit(lock.acquire_token, True, 0.001).result() is None
            for priority in reversed(list(database.WritePriority)):
                tasks.append(pool.submit(run, priority))
                deadline = time.monotonic() + 1
                while len(lock._waiters) != len(tasks) and time.monotonic() < deadline:
                    time.sleep(0.001)
        finally:
            lock.release_token(token)
        for task in tasks:
            task.result()
    assert order == list(database.WritePriority)
