"""Serialize paid requests within a workspace, session and operation."""

from functools import wraps
from threading import Lock


class _Entry:
    def __init__(self) -> None:
        self.lock = Lock()
        self.users = 0


def generation_lock():
    """Each decorator owns a separate key space, shared across service instances."""
    guard = Lock()
    entries: dict[tuple[str, str], _Entry] = {}

    def decorate(method):
        @wraps(method)
        def wrapped(self, session_id: str, *args, **kwargs):
            key = (self.workspace_id, session_id)
            with guard:
                entry = entries.get(key)
                if entry is None:
                    entry = entries[key] = _Entry()
                # Count waiters too so a third caller cannot acquire a fresh lock.
                entry.users += 1
            try:
                with entry.lock:
                    # Provider discovery may have opened a snapshot before the
                    # wait. Re-read the previous request's committed result.
                    self.db.rollback()
                    self.db.expire_all()
                    return method(self, session_id, *args, **kwargs)
            finally:
                with guard:
                    entry.users -= 1
                    if entry.users == 0:
                        del entries[key]

        return wrapped

    return decorate


serialize_suggested_prompt_generation = generation_lock()
serialize_auto_title_generation = generation_lock()
serialize_activity_summary_generation = generation_lock()
