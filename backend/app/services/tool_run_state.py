"""Turn-local file observations shared by isolated tool runtimes.

Database sessions remain worker-owned. The editor still checks live digests,
so an old observation produces a conflict rather than permitting overwrite.
"""
from __future__ import annotations

from threading import RLock

_BIND_LOCK = RLock()


class ObservedFileVersions(dict):
    def __init__(self, initial=None):
        super().__init__(initial or {})
        self._lock = RLock()

    def get(self, key, default=None):
        with self._lock:
            return super().get(key, default)

    def __setitem__(self, key, value):
        with self._lock:
            super().__setitem__(key, value)

    def __iter__(self):
        with self._lock:
            return iter(tuple(super().keys()))

    def items(self):
        with self._lock:
            return tuple(super().items())


def share_file_observations(service, runtime):
    """Bind a fresh worker to its coordinator's scoped observation store."""
    coordinator = getattr(service, "agent_tool_runtime", None)
    if coordinator is None:
        return
    with _BIND_LOCK:
        state = getattr(coordinator, "_observed_file_versions", None)
        if not isinstance(state, ObservedFileVersions):
            state = ObservedFileVersions(state if isinstance(state, dict) else None)
            coordinator._observed_file_versions = state
    runtime._observed_file_versions = state
