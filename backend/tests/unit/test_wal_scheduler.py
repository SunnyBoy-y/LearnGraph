import asyncio
from unittest.mock import Mock

from app.core import scheduler


def test_checkpoint_runs_when_enabled_and_stops_when_disabled(monkeypatch):
    stop = asyncio.Event()
    checkpoint = Mock()
    monkeypatch.setattr(scheduler, "run_wal_checkpoint", checkpoint)
    monkeypatch.setattr(scheduler, "run_sqlite_gate_watchdog", lambda: None)

    async def one_round(function):
        function()
        stop.set()

    monkeypatch.setattr(asyncio, "to_thread", one_round)
    asyncio.run(scheduler.wal_checkpoint_scheduler(stop, interval_seconds=0))
    checkpoint.assert_not_called()
    assert not stop.is_set()
    asyncio.run(scheduler.wal_checkpoint_scheduler(stop, interval_seconds=5))
    checkpoint.assert_called_once_with()
