"""Schedule ready work only. A queued resource must never pin a worker or DB session."""
from __future__ import annotations

from collections import Counter
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from functools import partial
import json
import os
import threading
import time
from typing import Callable

from app.core.resource_capacity import capacity
from app.services.agent_tool_batch import PARALLEL_SAFE_TOOL_NAMES, NATIVE_FILE_IO_PARALLEL_TOOLS


SANDBOX_READS = frozenset({'sandbox_read_file', 'sandbox_list_files', 'sandbox_grep'})


@dataclass(eq=False)
class Job:
    user: str
    session: str
    resource: tuple
    limit: int
    run: Callable
    future: Future
    queued: float
    deadline: float | None


class ToolScheduler:
    def __init__(self, workers: int):
        self.workers = workers
        self._pool_size = workers
        self.pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix='agent-parallel-tool')
        self.lock = threading.RLock()
        self.pending: list[Job] = []
        self.users = Counter()
        self.sessions = Counter()
        self.busy = Counter()
        self.running = 0
        self.completed = 0
        self.peak = 0
        self.wait = 0.0
        self.last_served = {}
        self.dispatched = 0
        self.backoff = {}

    def resize(self, workers: int):
        with self.lock:
            if workers == self.workers:
                return
            self.workers = workers
            # Shrinking only changes dispatch. Running calls retain their jobs
            # and resource reservations until completion, even on the old pool.
            if workers > self._pool_size:
                previous = self.pool
                self.pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix='agent-parallel-tool')
                self._pool_size = workers
                previous.shutdown(wait=False)
            self._dispatch()

    def submit(self, run, *, user, session, resource, limit, timeout):
        future = Future()
        now = time.monotonic()
        deadline = now + timeout if timeout and timeout > 0 else None
        future.tool_deadline = deadline
        job = Job(user, session, resource, limit, run, future, now, deadline)
        with self.lock:
            if len(self.pending) >= capacity().available // (1024 ** 2) + self.workers:
                future.set_exception(TimeoutError('tool backlog exceeded the available memory budget'))
                return future
            self.pending.append(job)
            self._dispatch()
        return future

    def _eligible(self, job, blocked):
        key = job.resource
        limit = job.limit
        if key in self.backoff:
            reduced, expires = self.backoff[key]
            if expires <= time.monotonic():
                del self.backoff[key]
            else:
                limit = min(limit, reduced)
        if key[0] == 'mcp':
            # An unreviewed operation occupies the entire server, including
            # sibling sessions. Never overlap it with reviewed reads.
            if key[-1] == 'exclusive':
                if self.busy[key[:-1]] or key[:-1] in blocked:
                    return False
            elif self.busy[key + ('exclusive',)] or key + ('exclusive',) in blocked:
                return False
        if key in blocked or self.busy[key] >= limit:
            return False
        # Whole-project operations (patch, shell and tree searches) fence
        # individual file edits, even across overlapping chat sessions.
        if key[0] == 'desktop':
            from app.services.desktop_file_io import native_file_capacity
            if sum(n for k, n in self.busy.items() if k[0] == 'desktop') >= native_file_capacity() - 1:
                return False
            if key == ('desktop', 'tree') and any(k[0] == 'desktop' and len(k) > 1 and k[1] == 'file'
                                                 for k in self.busy.keys() | blocked):
                return False
            if len(key) > 1 and key[1] == 'file' and (self.busy[('desktop', 'tree')] or ('desktop', 'tree') in blocked):
                return False
            if len(key) == 1:
                return not any(k[0] == 'desktop' for k in self.busy.keys() | blocked)
            if self.busy[('desktop',)] or ('desktop',) in blocked:
                return False
        return True

    def _dispatch(self):
        host = capacity()
        slots = min(self.workers, host.io_slots)
        if host.pressure:
            slots = max(1, slots // 2)
        while self.pending and self.running < slots:
            ready = []
            blocked = set()
            for job in self.pending[:]:
                if job.future.cancelled():
                    self.pending.remove(job)
                elif job.deadline is not None and time.monotonic() >= job.deadline:
                    self.pending.remove(job)
                    if job.future.set_running_or_notify_cancel():
                        job.future.set_exception(TimeoutError('tool queue deadline exceeded'))
                elif self._eligible(job, blocked):
                    ready.append(job)
                    if job.limit == 1:
                        blocked.add(job.resource)
                else:
                    blocked.add(job.resource)
            if not ready:
                break
            job = min(ready, key=lambda j: (self.users[j.user], self.last_served.get(j.user, 0), self.sessions[j.session]))
            self.pending.remove(job)
            if not job.future.set_running_or_notify_cancel():
                continue
            self.dispatched += 1
            self.last_served[job.user] = self.dispatched
            self.running += 1
            self.peak = max(self.peak, self.running)
            self.users[job.user] += 1
            self.sessions[job.session] += 1
            self.busy[job.resource] += 1
            try:
                self.pool.submit(self._execute, job)
            except RuntimeError as error:
                self._release(job)
                job.future.set_exception(error)

    def _release(self, job):
        self.running -= 1
        for counters, key in ((self.users, job.user), (self.sessions, job.session), (self.busy, job.resource)):
            counters[key] -= 1
            if not counters[key]:
                del counters[key]

        if not self.users[job.user] and not any(other.user == job.user for other in self.pending):
            self.last_served.pop(job.user, None)

    def _execute(self, job):
        waited = time.monotonic() - job.queued
        try:
            if job.deadline is not None and time.monotonic() >= job.deadline:
                raise TimeoutError('tool queue deadline exceeded')
            result = job.run()
            if isinstance(result, tuple) and len(result) == 3 and isinstance(result[1], dict):
                meta = result[1]
                meta['queue_wait_ms'] = int(waited * 1000)
                if meta.get('reason') in {'mcp_concurrency_limit', 'mcp_rate_limited', 'agent_tool_timeout'}:
                    with self.lock:
                        previous = self.backoff.get(job.resource, (min(job.limit, self.workers), 0))[0]
                        self.backoff[job.resource] = (max(1, previous // 2), time.monotonic() + 30)
            job.future.set_result(result)
        except BaseException as error:
            job.future.set_exception(error)
        finally:
            with self.lock:
                self._release(job)
                self.completed += 1
                self.wait += waited
                self._dispatch()


_lock = threading.Lock()
_scheduler = None


def tool_metrics():
    current = _scheduler
    if current is None:
        return {'running': 0, 'queued': 0}
    with current.lock:
        return dict(running=current.running, queued=len(current.pending), peak=current.peak,
                    completed=current.completed, queue_wait_seconds=round(current.wait, 3),
                    capacity=current.workers)


def _resource(workspace, name, args, batch, slots):
    if batch:
        key = ('mcp', workspace, batch.server_id)
        if not batch.authorization_hash:
            return (*key, 'exclusive'), 1
        return key, batch.limit
    if name in {'desktop_read_file', 'desktop_write_file', 'desktop_edit_file'}:
        try:
            from app.services.desktop_file_io import normalize
            parsed = json.loads(args) if isinstance(args, str) else args
            path = normalize(parsed['path'])
            return ('desktop', 'file', os.path.normcase(path).casefold()), 1
        except Exception:
            return ('desktop',), 1
    if name in NATIVE_FILE_IO_PARALLEL_TOOLS:
        return ('desktop', 'tree'), slots
    if name.startswith('desktop_') and name not in PARALLEL_SAFE_TOOL_NAMES:
        return ('desktop',), 1
    if name in SANDBOX_READS:
        return ('sandbox-read', workspace), slots
    if name in PARALLEL_SAFE_TOOL_NAMES:
        return ('read', name), slots
    # Unknown extensions and side effects keep ordering within the workspace.
    return ('workspace', workspace), 1


def submit_tool(service, call, session, *, batch=None, **kwargs):
    global _scheduler
    from app.core.config import get_settings
    settings = get_settings()
    slots = settings.agent_parallel_tools_max_workers or capacity().io_slots
    with _lock:
        if _scheduler is None:
            _scheduler = ToolScheduler(slots)
        scheduler = _scheduler
    scheduler.resize(slots)
    function = call.get('function') or {}
    name = str(function.get('name') or '')
    key, limit = _resource(getattr(service, 'workspace_id', ''), name, function.get('arguments'), batch, slots)
    timeout = service._agent_tool_time_budget(call) if hasattr(service.settings, 'agent_tool_timeout_seconds') else None
    reviewed = batch if batch and batch.authorization_hash else None
    run = partial(service._run_agent_tool_isolated, call, chat_session_id=session, parallel_batch=reviewed, **kwargs)
    return scheduler.submit(run, user=getattr(service, 'actor_id', ''), session=session,
                            resource=key, limit=limit, timeout=timeout)
