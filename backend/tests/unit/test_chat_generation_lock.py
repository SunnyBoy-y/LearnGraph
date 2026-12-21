from concurrent.futures import ThreadPoolExecutor
from threading import Event
from unittest.mock import Mock, call

import pytest

from app.services.chat_generation_lock import generation_lock


class Service:
    def __init__(self, workspace_id):
        self.workspace_id = workspace_id
        self.db = Mock()

    @generation_lock()
    def generate(self, session_id, callback):
        return callback()

    @generation_lock()
    def summarize(self, session_id, callback):
        return callback()


def test_only_same_workspace_session_and_operation_waits():
    first, second = Service("w"), Service("w")
    entered, release, queued = Event(), Event(), Event()

    def hold():
        entered.set()
        assert release.wait(5)

    def waiter():
        queued.set()
        return second.generate("s", lambda: "done")

    with ThreadPoolExecutor(max_workers=3) as pool:
        active = pool.submit(first.generate, "s", hold)
        try:
            assert entered.wait(2)
            pending = pool.submit(waiter)
            assert queued.wait(2)
            for method, session in [
                (first.generate, "other"),
                (Service("other").generate, "s"),
                (first.summarize, "s"),
            ]:
                assert pool.submit(method, session, lambda: True).result(timeout=2)
            assert not pending.done()
            assert not second.db.mock_calls
        finally:
            release.set()
        active.result(timeout=2)
        assert pending.result(timeout=2) == "done"
    assert second.db.mock_calls == [call.rollback(), call.expire_all()]


def test_lock_releases_when_callback_fails():
    service = Service("w")
    with pytest.raises(ValueError):
        service.generate("s", lambda: int("bad"))
    assert service.generate("s", lambda: 42) == 42
