"""Process-wide generation admission. Queue before opening the request transaction."""

from __future__ import annotations

import asyncio
import math
import logging
import threading
from collections import Counter, deque
from dataclasses import dataclass
import time
from typing import Any

from app.core.config import get_settings
from app.core.resource_capacity import capacity


@dataclass(eq=False)
class _Waiting:
    owner: tuple[str, str]
    loop: asyncio.AbstractEventLoop
    ready: asyncio.Event
    queued: float
    ticket: AdmissionTicket | None = None


class AdmissionTicket:
    """One admitted agent-stream slot.

    ``release()`` is idempotent and thread-agnostic on purpose. The slot is
    opened by the HTTP handler thread but closed by whichever of these
    observes the generation end first:

    * the detached worker thread (normal completion, provider error), or
    * the transport generator (the client disconnected before the worker ever
      started, so the worker's ``finally`` will never run).

    A double release must not free two slots, otherwise the gate would admit
    more streams than the pool can serve — the exact failure this module
    exists to prevent.
    """

    __slots__ = ("_gate", "_cluster_token", "_consumes_slot", "_released", "_claimed", "acquired_at", "owner")

    def __init__(self, gate: "AgentStreamAdmissionGate", *, consumes_slot: bool) -> None:
        self.owner = None
        self._cluster_token = None
        self._gate = gate
        self._consumes_slot = consumes_slot
        # Must be initialised here, not only in release(): these attributes are
        # __slots__, and reading an unassigned slot raises AttributeError.
        self._released = False
        self._claimed = False
        # Monotonic: a long-lived stream can be reported as such without
        # leaking wall-clock assumptions into metrics.
        self.acquired_at = time.monotonic()

    @property
    def released(self) -> bool:
        return self._released

    @property
    def claimed(self) -> bool:
        return self._claimed

    def claim(self) -> None:
        """Hand release ownership to the detached stream transport.

        The generation can legally outlive the HTTP request (the worker keeps
        persisting after a client disconnect), so once a transport owns the
        slot the request-lifecycle owner must stop touching it.
        """
        self._claimed = True

    def release_if_unclaimed(self) -> None:
        """Release only when no transport ever took ownership.

        Used by the request-lifecycle owner, i.e. the admission dependency's
        ``finally``. Ordering makes this race-free: ``claim()`` runs on the
        handler thread before the response starts, while this runs only after
        the response (or its failure) has finished.
        """
        if self._claimed:
            return
        self.release()

    def release(self) -> None:
        """Return the slot. Safe to call more than once, from any thread."""
        if not self._consumes_slot:
            self._released = True
            return
        self._gate._release(self)


class AgentStreamAdmissionGate:
    """Bounded gate admitting at most ``limit`` concurrent agent streams.

    ``limit=None`` means unbounded: every acquisition succeeds and nothing is
    counted. That is the explicit "admission control disabled" mode, kept
    distinct from a large numeric limit so metrics can never be misread.
    """

    def __init__(
        self,
        limit: int | None,
        *,
        connections_per_stream: int = 2,
        enabled: bool = True,
        adaptive: bool = False,
        queue_seconds: float = 0,
        cluster=None,
    ) -> None:
        self.enabled = enabled
        self.cluster = cluster
        self.limit = max(1, limit) if limit is not None else None
        self.ceiling = self.limit
        self.adaptive = adaptive
        self.queue_seconds = queue_seconds
        self._pending: deque[_Waiting] = deque()
        self._users = Counter()
        self._sessions = Counter()
        self._last_served = {}
        self._last_session = {}
        self._queue_peak = self._expired = 0
        self._wait_seconds = 0.0
        self._pool_sample = None
        self._sample_started = time.monotonic()
        self._last_finished = 0
        self._duration_sum = 0.0
        self._latency = 0.0
        self._throughput = 0.0
        if adaptive and queue_seconds and self.limit:
            self.limit = min(self.limit, math.ceil(math.sqrt(capacity().cores)))
        self._sample_at = 0.0
        self._previous: tuple[float, float, float] | None = None
        self.connections_per_stream = max(1, connections_per_stream)
        self._lock = threading.Lock()
        self._in_flight = 0
        # Cumulative counters, only ever reset by reset_metrics().
        self._acquired = 0
        self._rejected = 0
        self._released = 0
        self._peak_in_flight = 0

    # ── admission ─────────────────────────────────────────────────────────

    def _adjust_capacity(self) -> None:
        if not self.adaptive or self.ceiling is None or self.limit is None:
            return
        now = time.monotonic()
        if now < self._sample_at:
            return
        from app.core.database import engine, sqlite_pressure_counters

        # One sample per window, regardless of burst size. Existing tickets run to completion.
        self._sample_at = now + (1 if self.queue_seconds else 5)
        previous = self._previous
        self._previous = sqlite_pressure_counters() if engine.dialect.name == "sqlite" else (0, 0, 0)
        interval = max(.001, now - self._sample_started)
        self._sample_started = now
        completed = self._released - self._last_finished
        self._last_finished = self._released
        previous_latency = self._latency
        previous_throughput = self._throughput
        if completed > 0:
            mean = self._duration_sum / completed
            self._latency = .75 * self._latency + .25 * mean if self._latency else mean
            self._throughput = .75 * self._throughput + .25 * completed / interval
        self._duration_sum = 0.0
        old_pool = self._pool_sample
        self._pool_sample = engine.pool_metrics()
        if previous is None or old_pool is None:
            return
        writes, wait_ms, failures = (current - last for current, last in zip(self._previous, previous))
        if min(writes, wait_ms, failures) < 0:
            return
        pool = self._pool_sample
        elapsed = pool['checkout_seconds'] - old_pool['checkout_seconds']
        count = pool['checkouts'] - old_pool['checkouts']
        mean_wait = wait_ms / max(1, writes)
        overloaded = failures or (writes >= 5 and mean_wait > 100)
        if self.queue_seconds:
            host = capacity()
            settings = get_settings()
            budget = settings.sqlite_pool_size + settings.sqlite_pool_max_overflow
            self.ceiling = max(1, (budget - settings.agent_stream_pool_reserve) // self.connections_per_stream)
            self.limit = min(self.ceiling, self.limit)
            latency_regressed = (completed > 0 and previous_latency > 0 and self._latency > previous_latency * 1.15
                                 and self._throughput <= previous_throughput)
            primary_demand = pool['borrowed'] - pool['readers'] + pool['connecting']
            pool_full = primary_demand >= max(1, budget - settings.agent_stream_pool_reserve)
            # Measure the fraction of available generation time spent waiting
            # for a writer. Brief concurrent checkouts are normal during fan-out.
            writer_fraction = wait_ms / (1000 * self.limit * interval)
            overloaded = (overloaded or host.pressure or elapsed / max(1, count) > .02
                          or pool['checkout_timeouts'] > old_pool['checkout_timeouts']
                          or pool_full or (writes >= 5 and writer_fraction > .25)
                          or (latency_regressed and writer_fraction > .1))
        if overloaded:
            self.limit = max(1, self.limit - max(1, self.limit // 4))
        elif mean_wait < 20 and (not self.queue_seconds or (
            completed > 0 and not latency_regressed and writer_fraction < .12
            and (self._pending or self._in_flight >= self.limit)
        )):
            self.limit = min(self.ceiling, self.limit + 1)

    def _take(self, owner=None):
        self._in_flight += 1
        self._acquired += 1
        self._peak_in_flight = max(self._peak_in_flight, self._in_flight)
        ticket = AdmissionTicket(self, consumes_slot=True)
        ticket.owner = owner
        if owner:
            self._users[owner[0]] += 1
            self._sessions[owner] += 1
            self._last_served[owner[0]] = self._acquired
            self._last_session[owner] = self._acquired
        return ticket

    def _dispatch(self):
        while self._pending and self._in_flight < self.limit:
            # Idle users first, then the least-loaded session. Equal loads rotate.
            def priority(entry):
                user = entry.owner[0]
                return (self._users[user], self._last_served.get(user, 0),
                        self._sessions[entry.owner], self._last_session.get(entry.owner, 0))

            entry = min(self._pending, key=priority)
            self._pending.remove(entry)
            if entry.loop.is_closed():
                self._forget(entry.owner)
                continue
            try:
                entry.loop.call_soon_threadsafe(entry.ready.set)
            except RuntimeError:
                # The originating event loop was closed between the check and wakeup.
                self._forget(entry.owner)
                continue
            entry.ticket = self._take(entry.owner)
            self._wait_seconds += time.monotonic() - entry.queued

    def _claim_shared(self, ticket):
        if self.cluster is None or ticket is None:
            return ticket
        try:
            ticket._cluster_token = self.cluster.claim()
            if ticket._cluster_token:
                return ticket
        except Exception:
            logging.getLogger(__name__).exception("Cluster admission unavailable")
        ticket.release()
        return None

    async def _async_claim(self, acquire, *args):
        # Shield the worker through cancellation so every successful claim has
        # a matching release, including cancellation while PostgreSQL is busy.
        task = asyncio.create_task(asyncio.to_thread(acquire, *args))
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            def cleanup(done):
                ticket = done.result()
                if ticket:
                    done.get_loop().run_in_executor(None, ticket.release)
            task.add_done_callback(cleanup)
            raise

    async def wait_for_ticket(self, owner, disconnected):
        if not self.queue_seconds:
            if self.cluster:
                return await self._async_claim(self.try_acquire)
            return self.try_acquire()
        deadline = time.monotonic() + self.queue_seconds
        while True:
            ticket = await self._wait_local(owner, disconnected, deadline)
            if self.cluster is None or ticket is None:
                return ticket
            shared = await self._async_claim(self._claim_shared, ticket)
            if shared:
                try:
                    if time.monotonic() < deadline and not await disconnected():
                        return shared
                except BaseException:
                    await asyncio.to_thread(shared.release)
                    raise
                await asyncio.to_thread(shared.release)
                return None
            if time.monotonic() >= deadline or await disconnected():
                with self._lock:
                    self._rejected += 1
                    self._expired += 1
                return None
            await asyncio.sleep(min(1, max(0, deadline - time.monotonic())))

    async def _wait_local(self, owner, disconnected, deadline):
        """Waiting uses neither a database connection nor an AnyIO worker thread."""
        if time.monotonic() >= deadline:
            with self._lock:
                self._expired += 1
                self._rejected += 1
            return None
        item = _Waiting(owner, asyncio.get_running_loop(), asyncio.Event(), time.monotonic())
        accepted = False
        with self._lock:
            self._adjust_capacity()
            if not self._pending and self._in_flight < self.limit:
                return self._take(owner)
            # Bound retained request bodies independently of runnable jobs.
            if len(self._pending) >= max(self.limit, capacity().available // (8 * 1024 ** 2)):
                self._rejected += 1
                return None
            self._pending.append(item)
            self._queue_peak = max(self._queue_peak, len(self._pending))
        try:
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or await disconnected():
                    with self._lock:
                        self._expired += 1
                        self._rejected += 1
                    return None
                with self._lock:
                    # One waiter samples per interval. Releases also dispatch immediately.
                    if self._pending and self._pending[0] is item:
                        self._adjust_capacity()
                        self._dispatch()
                    if item.ticket:
                        accepted = True
                        return item.ticket
                try:
                    # Release wakes the next owner immediately. Spread connection
                    # checks for the rest of a burst across a service window.
                    interval = max(1, min(5, self._latency))
                    await asyncio.wait_for(item.ready.wait(), min(interval, remaining))
                except asyncio.TimeoutError:
                    pass
        finally:
            if not accepted:
                with self._lock:
                    if item in self._pending:
                        self._pending.remove(item)
                    self._forget(owner)
                if item.ticket:
                    item.ticket.release()

    def _forget(self, owner):
        user = owner[0]
        if not self._sessions[owner] and not any(entry.owner == owner for entry in self._pending):
            self._last_session.pop(owner, None)
        if not self._users[user] and not any(entry.owner[0] == user for entry in self._pending):
            self._last_served.pop(user, None)

    def try_acquire(self) -> AdmissionTicket | None:
        """Take a slot, or return None immediately when the gate is full.

        Never blocks: blocking is what produced the 10s stall followed by an
        unreadable pool error. Callers turn None into an explicit busy
        response so the client can retry with a clear reason.
        """
        if not self.enabled or self.limit is None:
            return AdmissionTicket(self, consumes_slot=False)
        with self._lock:
            self._adjust_capacity()
            if self._pending or self._in_flight >= self.limit:
                self._rejected += 1
                return None
            ticket = self._take()
        return self._claim_shared(ticket)

    def _release(self, ticket: AdmissionTicket) -> None:
        with self._lock:
            # Check-and-set under the gate lock so two threads racing on the
            # same ticket cannot each decrement.
            if ticket._released:
                return
            ticket._released = True
            self._in_flight = max(0, self._in_flight - 1)
            if self.cluster is None or ticket._cluster_token:
                self._released += 1
                self._duration_sum += time.monotonic() - ticket.acquired_at
            else:
                self._acquired -= 1
            if ticket.owner:
                for counters, key in ((self._users, ticket.owner[0]), (self._sessions, ticket.owner)):
                    counters[key] -= 1
                    if counters[key] == 0:
                        del counters[key]
                self._forget(ticket.owner)
            if self._pending:
                self._adjust_capacity()
                self._dispatch()

        if ticket._cluster_token:
            self.cluster.release(ticket._cluster_token)

    # ── introspection ─────────────────────────────────────────────────────

    def in_flight(self) -> int:
        with self._lock:
            return self._in_flight

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            self._adjust_capacity()
            out: dict[str, Any] = {
                "enabled": self.enabled,
                "cluster_budget": self.cluster.budget if self.cluster else None,
                "adaptive": self.adaptive,
                "queued": len(self._pending),
                "queue_peak": self._queue_peak,
                "queue_wait_seconds": round(self._wait_seconds, 3),
                "queue_expired": self._expired,
                "active_users": len(self._users),
                "mean_service_seconds": round(self._latency, 3),
                "completions_per_second": round(self._throughput, 3),
                "ceiling": self.ceiling,
                "limit": self.limit,
                "in_flight": self._in_flight,
                "available": (
                    None if self.limit is None else max(0, self.limit - self._in_flight)
                ),
                "peak_in_flight": self._peak_in_flight,
                "acquired": self._acquired,
                "released": self._released,
                "rejected": self._rejected,
                "connections_per_stream": self.connections_per_stream,
            }
        return out

    def reset_metrics(self) -> None:
        """Reset cumulative counters only; never touches live occupancy."""
        with self._lock:
            self._acquired = 0
            self._released = 0
            self._rejected = 0
            self._peak_in_flight = self._in_flight
            self._last_finished = 0
            self._duration_sum = 0.0
            self._queue_peak = len(self._pending)
            self._expired = 0
            self._wait_seconds = 0.0


def resolve_agent_stream_limit() -> int | None:
    """Resolve the configured admission limit, deriving it when unset.

    Derivation keeps the gate honest against the pool instead of hardcoding a
    number that silently drifts when an operator tunes
    ``LEARNGRAPH_SQLITE_POOL_SIZE`` / ``LEARNGRAPH_SQLITE_POOL_MAX_OVERFLOW``:
    the pool is what actually runs out, so the ceiling is
    ``(capacity - reserve) // connections_per_stream``.
    """
    settings = get_settings()
    explicit = settings.agent_stream_max_concurrent
    if explicit > 0:
        return explicit
    capacity = settings.sqlite_pool_size + settings.sqlite_pool_max_overflow
    reserve = max(0, settings.agent_stream_pool_reserve)
    usable = max(1, capacity - reserve)
    per_stream = max(1, settings.agent_stream_connections_per_stream)
    return max(1, usable // per_stream)


def build_agent_stream_gate() -> AgentStreamAdmissionGate:
    settings = get_settings()
    enabled = settings.agent_stream_admission_enabled
    automatic = enabled and settings.agent_stream_adaptive and not settings.agent_stream_max_concurrent
    cluster = None
    if enabled and settings.agent_stream_cluster_enabled:
        from app.core.database import engine
        from app.core.cluster_admission import ClusterAdmission
        if engine.dialect.name != "postgresql":
            raise ValueError("Cluster admission requires a shared PostgreSQL database")
        cluster = ClusterAdmission(engine, settings)
    return AgentStreamAdmissionGate(
        resolve_agent_stream_limit() if enabled else None,
        connections_per_stream=settings.agent_stream_connections_per_stream,
        enabled=enabled,
        cluster=cluster,
        adaptive=automatic,
        queue_seconds=settings.agent_stream_queue_seconds if automatic else 0,
    )


_gate_lock = threading.Lock()
_gate = build_agent_stream_gate()


def agent_stream_gate() -> AgentStreamAdmissionGate:
    return _gate


def configure_agent_stream_gate(gate: AgentStreamAdmissionGate) -> None:
    """Swap the process gate. For tests that need a deterministic ceiling."""
    global _gate
    with _gate_lock:
        _gate = gate


def acquire_agent_stream_slot() -> AdmissionTicket | None:
    """Admit one agent stream, or return None when the deployment is busy."""
    return _gate.try_acquire()


def snapshot_admission_metrics() -> dict[str, Any]:
    out = _gate.snapshot()
    capacity = 0
    try:
        settings = get_settings()
        capacity = settings.sqlite_pool_size + settings.sqlite_pool_max_overflow
    except Exception:  # pragma: no cover - settings are required at import
        capacity = 0
    from app.core.database import engine
    from app.core.resource_capacity import capacity as host_capacity
    host = host_capacity()
    out["pool_capacity"] = capacity
    from app.services.tool_scheduler import tool_metrics
    out["tools"] = tool_metrics()
    out["pool"] = engine.pool_metrics()
    out["resources"] = dict(cpu_quota=host.cores, cpu_fraction=round(host.cpu, 3),
                            available_bytes=host.available, memory_bytes=host.memory,
                            throttled=round(host.throttled, 3))
    return out
