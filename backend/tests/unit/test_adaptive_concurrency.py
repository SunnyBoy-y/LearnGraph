import asyncio
from threading import Event

import pytest
from sqlalchemy import text
from sqlalchemy.exc import OperationalError

from app.core import database
from app.core.admission import AgentStreamAdmissionGate
from app.services.tool_scheduler import ToolScheduler


async def connected():
    return False


def test_idle_users_get_a_turn_and_cancelled_waiters_free_capacity():
    async def exercise():
        gate = AgentStreamAdmissionGate(2, queue_seconds=3)
        first = await gate.wait_for_ticket(('A', 'a'), connected)
        second = await gate.wait_for_ticket(('A', 'a'), connected)
        busy = asyncio.create_task(gate.wait_for_ticket(('A', 'a'), connected))
        idle = asyncio.create_task(gate.wait_for_ticket(('B', 'b'), connected))
        await asyncio.sleep(0)
        assert gate.snapshot()['queued'] == 2
        first.release()
        newcomer = await asyncio.wait_for(idle, 1)
        assert not busy.done()
        busy.cancel()
        with pytest.raises(asyncio.CancelledError):
            await busy
        newcomer.release()
        second.release()
        assert gate.snapshot()['queued'] == gate.in_flight() == 0
    asyncio.run(exercise())


def test_expired_admission_never_runs_and_does_not_leak():
    async def exercise():
        gate = AgentStreamAdmissionGate(1, queue_seconds=.01)
        first = await gate.wait_for_ticket(('A', '1'), connected)
        assert await gate.wait_for_ticket(('A', '2'), connected) is None
        first.release()
        assert gate.snapshot()['queue_expired'] == 1
        assert gate.snapshot()['queued'] == gate.in_flight() == 0
    asyncio.run(exercise())


def test_read_pool_is_query_only_and_drains_with_primary():
    if database.engine.reader is None:
        pytest.skip('file-backed SQLite only')
    with database.engine.connect(read_only=True) as conn:
        assert conn.scalar(text('PRAGMA query_only')) == 1
        with pytest.raises(OperationalError):
            conn.execute(text('CREATE TABLE denied_test (i integer)'))
        with pytest.raises(TimeoutError):
            with database.engine.drain(timeout=.01):
                pytest.fail('active reader was ignored')
    with database.engine.connect() as conn:
        assert conn.scalar(text('PRAGMA query_only')) == 0


def test_waiting_tool_does_not_take_worker_and_deadline_prevents_late_side_effect(monkeypatch):
    from app.core.resource_capacity import Capacity
    monkeypatch.setattr('app.services.tool_scheduler.capacity', lambda: Capacity(4, 0, 2**30, 2**31, 0))
    scheduler = ToolScheduler(2)
    release = Event()
    unexpected = Event()

    def submit(key, run, timeout=2):
        return scheduler.submit(run, user='a', session='s', resource=('mcp', key), limit=1, timeout=timeout)

    try:
        first = submit('a', lambda: release.wait(3))
        expired = submit('a', unexpected.set, .001)
        other = submit('b', lambda: 'ready')
        assert other.result(timeout=1) == 'ready'
        assert not unexpected.wait(.02)
        release.set()
        assert first.result(timeout=1)
        with pytest.raises(TimeoutError):
            expired.result(timeout=1)
        assert not unexpected.is_set()
    finally:
        release.set()
        scheduler.pool.shutdown()


@pytest.mark.parametrize("queue_seconds", [0, 10])
def test_cancel_during_cluster_claim_releases_both_slots(queue_seconds):
    started, finish, released = Event(), Event(), Event()

    class Cluster:
        def claim(self):
            started.set()
            assert finish.wait(5)
            return "lease"

        def release(self, token):
            assert token == "lease"
            released.set()

    async def exercise():
        gate = AgentStreamAdmissionGate(1, queue_seconds=queue_seconds, cluster=Cluster())
        pending = asyncio.create_task(gate.wait_for_ticket(("user", "session"), connected))
        try:
            assert await asyncio.to_thread(started.wait, 2)
            pending.cancel()
            with pytest.raises(asyncio.CancelledError):
                await pending
        finally:
            finish.set()
        assert await asyncio.to_thread(released.wait, 2)
        assert gate.in_flight() == 0

    asyncio.run(exercise())


def test_pool_resize_preserves_resource_reservations(monkeypatch):
    from app.core.resource_capacity import Capacity

    monkeypatch.setattr('app.services.tool_scheduler.capacity', lambda: Capacity(4, 0, 2**30, 2**31, 0))
    scheduler = ToolScheduler(1)
    release = Event()

    def submit(resource, run):
        return scheduler.submit(run, user="user", session="s", resource=("mcp", resource), limit=1, timeout=5)

    try:
        first = submit("shared", lambda: release.wait(4))
        blocked = submit("shared", lambda: "after")
        independent = submit("other", lambda: "parallel")
        scheduler.resize(2)
        assert independent.result(timeout=2) == "parallel"
        scheduler.resize(1)
        assert not blocked.done()
        release.set()
        assert first.result(timeout=2)
        assert blocked.result(timeout=2) == "after"
    finally:
        release.set()
        scheduler.pool.shutdown()
