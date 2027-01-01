from __future__ import annotations

import hashlib
import logging
import re
import sqlite3
import threading
import time
from collections import deque
from collections.abc import Callable
from collections.abc import Generator
from contextlib import contextmanager, nullcontext
from contextvars import ContextVar
from enum import IntEnum
from functools import partial
from pathlib import Path
from typing import Any, TypeVar
from weakref import WeakValueDictionary

from sqlalchemy import create_engine, event, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from app.core.config import get_settings
from app.core.database_routing import PrimaryDatabaseEngine, RouteLease, startup_url, install_postgres_writer_order, state_root


class Base(DeclarativeBase):
    pass


# Register the queue ledger even for database-only entry points (backup/migration).
from app.domain import task_reliability_models as _task_reliability_models  # noqa: E402, F401
from app.domain import queued_turn_models as _queued_turn_models  # noqa: E402, F401
from app.domain import sandbox_checkpoint_models as _sandbox_checkpoint_models  # noqa: E402, F401
from app.domain import reflection_models as _reflection_models  # noqa: E402, F401
from app.domain import living_agent_models as _living_agent_models  # noqa: E402, F401
from app.domain import rsi_models as _rsi_models  # noqa: E402, F401


settings = get_settings()
logger = logging.getLogger(__name__)
# Busy timeout for the single SQLite write lock, sourced from settings
# (LEARNGRAPH_SQLITE_BUSY_TIMEOUT_MS). Default 2s acts as a fast-fail budget:
# normal multi-stream contention resolves in well under a second, so a write
# that is still locked after 2s means a pathological long-window owner and
# should fail fast into the retry helpers (exponential backoff) instead of
# blocking the stream for 10s.
SQLITE_BUSY_TIMEOUT_MS = settings.sqlite_busy_timeout_ms
SQLITE_BUSY_TIMEOUT_SECONDS = SQLITE_BUSY_TIMEOUT_MS / 1_000

settings.database_url = startup_url(settings)
database_url = make_url(settings.database_url)
is_sqlite = database_url.get_backend_name() == "sqlite"
if is_sqlite and database_url.database and database_url.database != ":memory:":
    Path(database_url.database).parent.mkdir(parents=True, exist_ok=True)

engine = create_engine(
    settings.database_url,
    connect_args={
        "check_same_thread": False,
        # pysqlite lock wait (seconds). Mirrors PRAGMA busy_timeout below;
        # both come from settings.sqlite_busy_timeout_ms.
        "timeout": SQLITE_BUSY_TIMEOUT_SECONDS,
    }
    if is_sqlite
    else {"connect_timeout": 5, **({"options": (str(database_url.query.get("options", "")) + " -c default_transaction_read_only=on").strip()} if settings.sqlite_read_only else {})},
    **(
        {
            "pool_size": settings.sqlite_pool_size,
            "max_overflow": settings.sqlite_pool_max_overflow,
            "pool_timeout": settings.sqlite_pool_timeout_seconds,
            "pool_pre_ping": True,
        }
    ),
)


def _configure_sqlite_connection(dbapi_connection: Any, _: Any) -> None:
    cursor = dbapi_connection.cursor()
    try:
        cursor.execute("PRAGMA foreign_keys=ON")
        if cursor.execute("PRAGMA foreign_keys").fetchone()[0] != 1:
            raise RuntimeError("SQLite foreign key enforcement could not be enabled")
        cursor.execute(f"PRAGMA busy_timeout={SQLITE_BUSY_TIMEOUT_MS}")
        cursor.execute("PRAGMA temp_store=MEMORY")
        cursor.execute(f"PRAGMA cache_size={-32000 if settings.sqlite_read_only else -65536}")

        database_path = cursor.execute("PRAGMA database_list").fetchone()[2]
        is_network_path = str(database_path).startswith(("\\\\", "//"))
        if database_path and not is_network_path and database_path != ":memory:":
            cursor.execute("PRAGMA mmap_size=268435456")

        # A read-only companion process (currently the standalone preview
        # origin) shares the database volume with the API.  It must not execute
        # the WAL-mode PRAGMA: changing journal mode is itself a write and can
        # contend with the API's single-writer gate from another process.
        if settings.sqlite_read_only:
            cursor.execute("PRAGMA query_only=ON")
            return
        # WAL is required for concurrent readers/writers on a local desktop DB.
        # Check current mode read-only first so pool warmup connections avoid
        # acquiring a write lock when the database is already in WAL mode.
        if database_path and not is_network_path and database_path != ":memory:":
            current_mode = str(cursor.execute("PRAGMA journal_mode").fetchone()[0]).casefold()
            if current_mode != "wal":
                journal_mode = str(cursor.execute("PRAGMA journal_mode=WAL").fetchone()[0]).casefold()
            else:
                journal_mode = current_mode
            if journal_mode != "wal":
                logger.warning(
                    "SQLite WAL mode requested but journal_mode=%s; concurrent writes may lock",
                    journal_mode,
                )
            else:
                cursor.execute(f"PRAGMA synchronous={settings.sqlite_synchronous}")
                # Cap persistent WAL file size at 64 MiB so checkpoints return
                # excess pages to the OS instead of growing unboundedly.
                cursor.execute("PRAGMA journal_size_limit=67108864")
        elif is_network_path:
            logger.warning(
                "SQLite database is on a network path; keeping rollback journal mode"
            )
    finally:
        cursor.close()


if is_sqlite:
    event.listen(engine, "connect", _configure_sqlite_connection)


# ── SQLite single-writer gate (P2-W1) ─────────────────────────────────────
#
# SQLite allows exactly one writer at a time. Without a gate, concurrent
# writers (N agent streams + scheduler sweeps) collide inside SQLite and fall
# into random busy-waits (up to sqlite_busy_timeout_ms) followed by
# "database is locked" recovery storms. The process-local lock per file turns
# that into a bounded, fair in-process queue: the lock is held from the FIRST
# write statement of a transaction until its commit/rollback, so a competing
# writer waits on the gate (typically milliseconds) instead of inside SQLite.
# Reads are never gated (WAL readers do not block writers). The engine-level
# events cover every session, including the ad-hoc sessionmakers used by
# stream workers, graph-proposal workers and scheduler sweeps. Non-SQLite
# engines skip the gate entirely.
#
# Gate ownership model (v2.0): the gate is a _CrossThreadRLock, i.e. a
# reentrant lock whose release() may legally run on a DIFFERENT thread than
# acquire(). The ownership marker lives on the connection (conn.info /
# record.info) while connections can be handed across threads (asyncio.to_thread
# workers, pool checkin from another thread), so a plain threading.RLock would
# leak permanently the moment a cross-thread commit/rollback/checkin releases
# it ("release failed (not owned by this thread)" → every later writer times
# out at 30s → service wedges). The reference-counted implementation below is
# thread-agnostic: any thread can fully release the gate; reentrancy is kept
# per-thread; a watchdog can force-reset a stranded hold without breaking
# stale per-thread state (epoch invalidation).
_SQLITE_WRITE_LOCK: _CrossThreadRLock | None = None  # instantiated below
# Fail through the ordinary lock retry path instead of bypassing scheduling.
_SQLITE_WRITE_GATE_TIMEOUT_SECONDS = 30.0
SQLITE_JOURNAL_TIMEOUT_SECONDS = 0.15
_WRITE_GATE_MARKER = "_lg_sqlite_write_gate"
_SQLITE_WRITE_STMT_PREFIXES = (
    "INSERT",
    "UPDATE",
    "DELETE",
    "REPLACE",
    "UPSERT",
    "CREATE",
    "DROP",
    "ALTER",
    "VACUUM",
    "REINDEX",
    "ANALYZE",
    "ATTACH",
    "DETACH",
)
# Case-insensitive first-character fast-path set covering every write prefix
# above plus WITH (writable CTE) and BEGIN (IMMEDIATE/EXCLUSIVE).
_WRITE_STMT_FIRST_CHARS = frozenset("IUDCRAVWBiudcravwb")
_SQL_LEADING_COMMENT_RE = re.compile(
    r"^(?:\s|--[^\n]*(?:\n|$)|/\*[\s\S]*?\*/)+"
)
_CTE_WRITE_VERB_RE = re.compile(r"\b(?:INSERT|UPDATE|DELETE|REPLACE)\b", re.IGNORECASE)
_BEGIN_WRITE_RE = re.compile(r"^BEGIN\s+(?:IMMEDIATE|EXCLUSIVE)\b", re.IGNORECASE)


def _strip_sql_lead(statement: str) -> str:
    stripped = statement.lstrip()
    if not stripped:
        return ""
    if stripped.startswith(("--", "/*")):
        match = _SQL_LEADING_COMMENT_RE.match(stripped)
        if match:
            stripped = stripped[match.end():]
    return stripped


def _is_write_statement(statement: str) -> bool:
    stripped = _strip_sql_lead(statement)
    if not stripped or stripped[0] not in _WRITE_STMT_FIRST_CHARS:
        return False
    head = stripped[:24].upper()
    if head.startswith(_SQLITE_WRITE_STMT_PREFIXES):
        return True
    if head.startswith("BEGIN"):
        return bool(_BEGIN_WRITE_RE.match(stripped[:40]))
    if head.startswith("WITH") and (len(head) == 4 or not head[4].isalnum()):
        return bool(_CTE_WRITE_VERB_RE.search(stripped))
    return False


# Module-level diagnostics (P4-L2). Updated under _METRICS_LOCK so concurrent
# stream threads cannot corrupt the counters; purely observational.
_sqlite_metrics: dict[str, float] = {
    "gate_contentions": 0.0,
    "write_transactions": 0.0,
    "gate_wait_ms": 0.0,
    "write_ms": 0.0,
    "locked_retries": 0.0,
    # P0-2/P0-3 observability: a 30s gate acquire timeout (leak or long
    # window) and a release attempted by a thread that does not own the gate
    # (cross-thread Session use). Both must stay ~0 in healthy operation.
    "gate_timeouts": 0.0,
    "release_failures": 0.0,
    # v2.0: watchdog force-resets of a stranded hold (possible leak). Must stay
    # ~0; >0 means the watchdog had to break a wedged gate (self-healed).
    "gate_watchdog_resets": 0.0,
}
_METRICS_LOCK = threading.Lock()


def _sqlite_metrics_bump(key: str, delta: float) -> None:
    with _METRICS_LOCK:
        _sqlite_metrics[key] = _sqlite_metrics.get(key, 0.0) + delta


def sqlite_pressure_counters() -> tuple[float, float, float]:
    with _METRICS_LOCK:
        return (_sqlite_metrics["write_transactions"], _sqlite_metrics["gate_wait_ms"],
                _sqlite_metrics["gate_timeouts"] + _sqlite_metrics["locked_retries"])


def snapshot_sqlite_metrics() -> dict[str, Any]:
    """Snapshot the SQLite contention/throughput counters plus WAL size.

    Consumed by the periodic maintenance loop so an operator can see commit
    pressure (``write_ms`` / ``gate_wait_ms`` growth) and lock-retry storms
    (``locked_retries``) without adding an external metrics dependency.
    """
    with _METRICS_LOCK:
        out: dict[str, Any] = dict(_sqlite_metrics)
    # v2.0: live gate state (instantaneous, not a counter).
    out["gate_held_seconds"] = _SQLITE_WRITE_LOCK.held_seconds()
    out["gate_owner_tid"] = _SQLITE_WRITE_LOCK.owner_thread_id()
    try:
        if is_sqlite and database_url.database and database_url.database != ":memory:":
            wal_path = Path(str(database_url.database) + "-wal")
            out["wal_bytes"] = float(wal_path.stat().st_size) if wal_path.exists() else 0.0
    except OSError:  # pragma: no cover - defensive
        out["wal_bytes"] = -1.0
    return out


def reset_sqlite_metrics() -> None:
    with _METRICS_LOCK:
        for key in _sqlite_metrics:
            _sqlite_metrics[key] = 0.0


# ── v3.0: token-owned cross-thread-safe reentrant gate lock ──────────────
#
# Ownership is tracked globally via monotonic generation tokens rather than
# per-thread TLS counters. A connection holding the write gate receives its
# token and may release it from any thread (including brand-new threads that
# never called acquire()). Clearing ownership on release immediately revokes
# reentrancy for the original thread, preventing mutual-exclusion bypasses.
# Watchdog resets record the evicted token so a late release (from any thread)
# is a safe no-op and can never unlock a subsequent holder.
class WritePriority(IntEnum):
    # Bounded head start in milliseconds. Older work eventually wins over new arrivals.
    CRITICAL = 0
    CHECKPOINT = 75
    BACKGROUND = 250


_write_priority = ContextVar("sqlite_write_priority", default=WritePriority.CRITICAL)


@contextmanager
def sqlite_write_priority(priority: WritePriority):
    token = _write_priority.set(priority)
    try:
        yield
    finally:
        _write_priority.reset(token)


class _CrossThreadRLock:
    __slots__ = (
        "__weakref__",
        "journal",
        "_state_lock",
        "_waiters",
        "_held",
        "_owner_tid",
        "_held_since",
        "_generation",
        "_active_token",
        "_watchdog_reset_order",
        "_watchdog_reset_tokens",
        "_tls",
    )

    _MAX_TRACKED_RESETS = 256

    def __init__(self, *, journal: bool = False) -> None:
        self.journal = journal
        self._state_lock = threading.Condition(threading.Lock())
        self._waiters: list[tuple[float, int]] = []
        self._held = 0
        self._owner_tid: int | None = None
        self._held_since: float | None = None
        self._generation = 0
        self._active_token: int | None = None
        self._watchdog_reset_order: deque[int] = deque()
        self._watchdog_reset_tokens: set[int] = set()
        # Only stores the most recent token acquired on this thread as a hint
        # for legacy no-arg release() after a watchdog reset.
        self._tls = threading.local()

    @property
    def metrics_prefix(self) -> str:
        return 'journal_' if self.journal else ''

    def _record_watchdog_reset_token(self, token: int | None) -> None:
        if token is None or token in self._watchdog_reset_tokens:
            return
        self._watchdog_reset_tokens.add(token)
        self._watchdog_reset_order.append(token)
        while len(self._watchdog_reset_order) > self._MAX_TRACKED_RESETS:
            evicted = self._watchdog_reset_order.popleft()
            self._watchdog_reset_tokens.discard(evicted)

    def _mark_acquired(self, tid: int) -> int:
        # Called with the condition held and no current owner.
        self._generation += 1
        token = self._generation
        self._held = 1
        self._owner_tid = tid
        self._held_since = time.monotonic()
        self._active_token = token
        self._tls.last_token = token
        return token

    def acquire_token(self, blocking: bool = True, timeout: float = -1) -> int | None:
        tid = threading.get_ident()
        with self._state_lock:
            if self._held > 0 and self._owner_tid == tid and self._active_token is not None:
                self._held += 1
                self._tls.last_token = self._active_token
                return self._active_token
            if not self._held and not self._waiters:
                return self._mark_acquired(tid)
            if not blocking:
                return None
            order = (time.monotonic() + _write_priority.get() / 1000, tid)
            self._waiters.append(order)
            try:
                ready = self._state_lock.wait_for(
                    lambda: not self._held and min(self._waiters) == order,
                    timeout=None if timeout is None or timeout < 0 else timeout,
                )
                return self._mark_acquired(tid) if ready else None
            finally:
                self._waiters.remove(order)
                if not self._held:
                    self._state_lock.notify_all()

    def acquire(self, blocking: bool = True, timeout: float = -1) -> bool:
        return self.acquire_token(blocking=blocking, timeout=timeout) is not None

    def release_token(self, token: int) -> None:
        over_release = False
        with self._state_lock:
            if self._held > 0 and self._active_token == token:
                self._held -= 1
                if self._held == 0:
                    if threading.get_ident() == self._owner_tid:
                        self._tls.last_token = None
                    self._owner_tid = None
                    self._held_since = None
                    self._active_token = None
                    self._state_lock.notify_all()
            elif token in self._watchdog_reset_tokens:
                self._watchdog_reset_tokens.discard(token)
                if getattr(self._tls, "last_token", None) == token:
                    self._tls.last_token = None
                return
            else:
                over_release = True
                held_snapshot = self._held
                active_snapshot = self._active_token
        if over_release:
            _sqlite_metrics_bump("release_failures", 1.0)
            logger.error(
                "SQLite write gate token over-release by thread %s "
                "(token=%s, active=%s, held=%s)",
                threading.get_ident(),
                token,
                active_snapshot,
                held_snapshot,
            )

    def release(self) -> None:
        tid = threading.get_ident()
        over_release = False
        with self._state_lock:
            last_token = getattr(self._tls, "last_token", None)
            if (
                last_token is not None
                and last_token in self._watchdog_reset_tokens
                and (self._held <= 0 or self._owner_tid != tid)
            ):
                self._watchdog_reset_tokens.discard(last_token)
                self._tls.last_token = None
                return
            if self._held <= 0:
                over_release = True
                held_snapshot = self._held
                gen_snapshot = self._generation
            else:
                self._held -= 1
                if self._held == 0:
                    if tid == self._owner_tid:
                        self._tls.last_token = None
                    self._owner_tid = None
                    self._held_since = None
                    self._active_token = None
                    self._state_lock.notify_all()
        if over_release:
            _sqlite_metrics_bump("release_failures", 1.0)
            logger.error(
                "SQLite write gate over-release by thread %s "
                "(held=%s, generation=%s)",
                tid,
                held_snapshot,
                gen_snapshot,
            )

    def held_seconds(self) -> float:
        with self._state_lock:
            if self._held <= 0 or self._held_since is None:
                return 0.0
            return time.monotonic() - self._held_since

    def owner_thread_id(self) -> int | None:
        with self._state_lock:
            return self._owner_tid

    def watchdog_check(self, threshold_seconds: float) -> dict[str, Any]:
        """Force-reset the gate if a single hold exceeds the threshold.

        Returns ``{"reset": bool, "held_seconds": float}``. The evicted token
        is recorded so any late release (from the original thread or a handed-
        off thread) is ignored safely and cannot release a subsequent holder.
        """
        reset = False
        owner = None
        held_seconds = 0.0
        with self._state_lock:
            if self._held <= 0 or self._held_since is None:
                return {"reset": False, "held_seconds": 0.0}
            held_seconds = time.monotonic() - self._held_since
            if held_seconds < threshold_seconds:
                return {"reset": False, "held_seconds": held_seconds}
            reset = True
            owner = self._owner_tid
            self._record_watchdog_reset_token(self._active_token)
            self._held = 0
            self._held_since = None
            self._owner_tid = None
            self._active_token = None
            self._generation += 1
            self._state_lock.notify_all()
        if reset:
            _sqlite_metrics_bump("gate_watchdog_resets", 1.0)
            logger.error(
                "SQLite write gate held %.0fs by thread %s; watchdog force-"
                "released (possible leak, self-healed)",
                held_seconds,
                owner,
            )
        return {"reset": reset, "held_seconds": held_seconds}


_SQLITE_WRITE_LOCK = _CrossThreadRLock()
_file_gates: WeakValueDictionary[Path, _CrossThreadRLock] = WeakValueDictionary()
_file_gates_lock = threading.Lock()


def _gate_for_engine(target_engine: Any, *, journal: bool) -> _CrossThreadRLock:
    name = target_engine.url.database
    if not name or name == ':memory:' or name.startswith('file:'):
        return _SQLITE_WRITE_LOCK
    path = Path(name).resolve()
    with _file_gates_lock:
        gate = _file_gates.get(path)
        if gate is None:
            gate = _SQLITE_WRITE_LOCK if target_engine is engine else _CrossThreadRLock(journal=journal)
            _file_gates[path] = gate
        return gate


def record_sqlite_locked_retry() -> None:
    """Count one SQLite write-lock retry (used by the retry helpers)."""
    _sqlite_metrics_bump("locked_retries", 1.0)


def sqlite_write_gate_busy() -> bool:
    """Non-blocking check for whether another thread currently holds the SQLite write gate."""
    return is_sqlite and _SQLITE_WRITE_LOCK.owner_thread_id() is not None


def _sqlite_acquire_gate(gate: _CrossThreadRLock) -> int:
    timeout = SQLITE_JOURNAL_TIMEOUT_SECONDS if gate.journal else _SQLITE_WRITE_GATE_TIMEOUT_SECONDS
    token = gate.acquire_token(timeout=timeout)
    if token is None:
        _sqlite_metrics_bump(gate.metrics_prefix + "gate_timeouts", 1.0)
        raise OperationalError(None, None, sqlite3.OperationalError("database is locked: write gate timeout"))
    return token


def _sqlite_release_gate(conn: Any) -> None:
    try:
        info = conn.info
    except (AttributeError, NotImplementedError):
        # Dialect initialization rolls back a raw or ad-hoc connection before
        # the pool is ready. That connection cannot hold a gate token.
        return
    marker = info.pop(_WRITE_GATE_MARKER, None)
    if marker is None:
        return
    started_at, token, wait_ms = marker
    held_ms = (time.perf_counter() - started_at) * 1000.0
    gate = info.pop('_lg_held_gate')
    gate.release_token(token)
    if held_ms > 10_000:
        logger.warning(
            "SQLite write transaction held %.0f ms (long window; another writer "
            "may have been starved). Audit the caller for writes kept open "
            "across a slow model/provider call.",
            held_ms,
        )
    # Bump metrics only AFTER releasing the gate to keep lock ordering acyclic.
    _sqlite_metrics_bump(gate.metrics_prefix + "write_transactions", 1.0)
    _sqlite_metrics_bump(gate.metrics_prefix + "write_ms", held_ms)
    if wait_ms > 0.0:
        _sqlite_metrics_bump(gate.metrics_prefix + "gate_wait_ms", wait_ms)


def _sqlite_ensure_tx_before_savepoint(conn: Any, cursor: Any, statement: str) -> None:
    """Keep pysqlite SAVEPOINT nested inside an explicit outer transaction.

    Under pysqlite's default isolation_level='', plain SELECT does not open a
    SQLite transaction (preventing WAL snapshot pinning and SQLITE_BUSY_SNAPSHOT
    on read-then-write paths), but a SAVEPOINT executed outside a transaction
    acts as a top-level transaction that commits immediately on RELEASE
    SAVEPOINT even when the outer SQLAlchemy session rolls back. Emitting BEGIN
    right before SAVEPOINT preserves both non-transactional reads and atomic
    begin_nested() semantics.
    """
    stripped = _strip_sql_lead(statement)
    if len(stripped) < 10 or stripped[0] not in "Ss":
        return
    if not stripped[:10].upper().startswith("SAVEPOINT "):
        return
    try:
        driver_conn = conn.connection.driver_connection
    except Exception:
        return
    if driver_conn is not None and not getattr(driver_conn, "in_transaction", True):
        cursor.execute("BEGIN")


def _record_statement_time(conn, cursor, statement, parameters, context, executemany):
    started = getattr(context, '_lg_started_at', None)
    if started is None:
        return
    elapsed = (time.monotonic() - started) * 1000
    kind = context._lg_operation
    with _METRICS_LOCK:
        for key, amount in ((f'{kind}_count', 1), (f'{kind}_ms', elapsed)):
            _sqlite_metrics[key] = _sqlite_metrics.get(key, 0) + amount
        if elapsed >= 50:
            _sqlite_metrics['slow_statements'] = _sqlite_metrics.get('slow_statements', 0) + 1


def _start_statement(conn, cursor, statement, parameters, context, executemany):
    # Record duration by operation only. SQL strings and parameters stay local.
    operation = statement.lstrip().split(None, 1)[0].lower() if statement.strip() else ''
    context._lg_operation = operation if operation in ('select', 'insert', 'update', 'delete') else 'other'
    context._lg_started_at = time.monotonic()


def _sqlite_before_cursor_execute(
    conn: Any,
    cursor: Any,
    statement: str,
    parameters: Any,
    context: Any,
    executemany: bool,
    *, gate: _CrossThreadRLock,
) -> None:
    _sqlite_ensure_tx_before_savepoint(conn, cursor, statement)
    if not _is_write_statement(statement):
        return
    if conn.info.get(_WRITE_GATE_MARKER):
        return  # this connection already owns the gate for its transaction
    wait_ms = 0.0
    # Fair queue probe: a non-blocking attempt makes contention observable.
    token = gate.acquire_token(blocking=False)
    if token is None:
        _sqlite_metrics_bump(gate.metrics_prefix + "gate_contentions", 1.0)
        wait_started = time.perf_counter()
        token = _sqlite_acquire_gate(gate)
        wait_ms = (time.perf_counter() - wait_started) * 1000.0
    # Connection.info and its pooled DBAPI proxy share this dictionary. A
    # single pop also makes a later checkin/invalidation a no-op.
    conn.info['_lg_held_gate'] = gate
    conn.info[_WRITE_GATE_MARKER] = (time.perf_counter(), token, wait_ms)


def _finish_sqlite_write(finish: Callable[[Any], None]) -> Callable[[Any], None]:
    # ConnectionEvents.commit/rollback fire BEFORE SQLite executes COMMIT or
    # ROLLBACK. Handing off there sends the next writer into SQLite's busy
    # handler. Wrap only this engine's dialect, including pool reset rollbacks.
    def finish_and_release(dbapi_connection: Any) -> None:
        finish(dbapi_connection)
        # A failed COMMIT can leave SQLite in a transaction. Its rollback or
        # pool cleanup owns the release in that case.
        _sqlite_release_gate(dbapi_connection)

    return finish_and_release


def session_holds_write_gate(db: Session) -> bool:
    """True when ``db`` currently holds an uncommitted SQLite/PostgreSQL write lock."""
    tx = db.get_transaction()
    if tx is None:
        return False
    for entry in getattr(tx, "_connections", {}).values():
        connection = entry[0] if isinstance(entry, tuple) else entry
        info = getattr(connection, "info", None)
        if isinstance(info, dict) and (
            info.get(_WRITE_GATE_MARKER) or info.get("_lg_pg_writer")
        ):
            return True
    return False


def _sqlite_reset_failed_write(dbapi_conn: sqlite3.Connection, connection_record: Any, reset_state: Any) -> None:
    # After a failed COMMIT, Connection.close() can report the logical
    # transaction as reset even though SQLite still has an open transaction.
    # Clean it before checkin. A rollback error must invalidate the connection.
    if (connection_record is not None and _WRITE_GATE_MARKER in connection_record.info
            and dbapi_conn.in_transaction):
        dbapi_conn.rollback()


def _sqlite_pool_safety_release(dbapi_conn: Any, connection_record: Any, exception: Any = None) -> None:
    """Pool-side safety net: release a gate hold stranded on a connection record."""
    _sqlite_release_gate(connection_record)


def install_sqlite_write_gate(target_engine: Any, *, journal: bool = False) -> None:
    """Attach the single-writer gate and savepoint-atomicity events to ``target_engine``."""
    if getattr(target_engine, "_lg_sqlite_write_gate_installed", False):
        return
    target_engine._lg_sqlite_write_gate = _gate_for_engine(target_engine, journal=journal)
    target_engine._lg_sqlite_write_gate_installed = True
    # Router connections replace conn.engine; bind the physical gate here.
    event.listen(target_engine, "before_cursor_execute",
                 partial(_sqlite_before_cursor_execute, gate=target_engine._lg_sqlite_write_gate))
    dialect = target_engine.dialect
    dialect.do_commit = _finish_sqlite_write(dialect.do_commit)
    dialect.do_rollback = _finish_sqlite_write(dialect.do_rollback)
    event.listen(target_engine.pool, "reset", _sqlite_reset_failed_write)
    event.listen(target_engine.pool, "checkin", _sqlite_pool_safety_release)
    event.listen(target_engine.pool, "invalidate", _sqlite_pool_safety_release)


if is_sqlite:
    install_sqlite_write_gate(engine)
    if settings.sqlite_telemetry_enabled:
        event.listen(engine, 'before_cursor_execute', _start_statement)
        event.listen(engine, 'after_cursor_execute', _record_statement_time)

# Keep the public Engine identity stable for every captured bind, including
# ad-hoc Session(bind), telemetry, heartbeats and long-lived service objects.
source_engine = engine
if is_sqlite:
    from app.core.sqlite_capture import SQLiteCapture
    sqlite_capture = SQLiteCapture(source_engine)
else:
    sqlite_capture = None
    install_postgres_writer_order(source_engine)
engine = PrimaryDatabaseEngine(source_engine, settings)

if is_sqlite and database_url.database not in (None, "", ":memory:") and not settings.sqlite_read_only:
    # Only explicitly read-only operations can use this pool. PRAGMA query_only
    # enforces that contract even for raw SQL and implicit ORM flushes.
    _reader = create_engine(
        settings.database_url, connect_args={"check_same_thread": False, "timeout": SQLITE_BUSY_TIMEOUT_SECONDS},
        pool_size=max(1, settings.sqlite_pool_size // 2), max_overflow=settings.sqlite_pool_max_overflow,
        pool_timeout=settings.sqlite_pool_timeout_seconds,
    )

    @event.listens_for(_reader, "connect")
    def _configure_reader(connection, _record):
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute("PRAGMA query_only=ON")
        connection.execute("PRAGMA cache_size=-4096")

    if settings.sqlite_telemetry_enabled:
        event.listen(_reader, 'before_cursor_execute', _start_statement)
        event.listen(_reader, 'after_cursor_execute', _record_statement_time)
    engine.set_reader(_reader)



def run_sqlite_gate_watchdog(threshold_seconds: float | None = None) -> dict[str, Any]:
    """Periodic watchdog: force-release a write gate stranded beyond the
    threshold so a (future) leak path can never wedge the service beyond the
    watchdog window. Threshold 0 disables. Consumed by the maintenance loop
    (``scheduler.wal_checkpoint_scheduler``); the underlying mutex release is
    thread-agnostic and epoch-invalidated, so this is always safe to run.
    """
    settings = get_settings()
    if threshold_seconds is None:
        threshold_seconds = float(settings.sqlite_gate_watchdog_threshold_seconds)
    if threshold_seconds <= 0:
        return {"reset": False, "held_seconds": 0.0, "disabled": True}
    return _SQLITE_WRITE_LOCK.watchdog_check(threshold_seconds)


# ── Active-stream counter (P3-S1/C3b) ─────────────────────────────────────
#
# The number of agent SSE generations currently running in this process.
# Non-urgent scheduler sweeps and the WAL TRUNCATE checkpoint defer while any
# stream is active so the single SQLite writer serves interactive traffic
# first. Counter lives here (not in chat.py) to keep scheduler/database free
# of circular imports.
_ACTIVE_STREAMS_LOCK = threading.Lock()
_active_stream_count = 0


def enter_active_stream() -> None:
    global _active_stream_count
    with _ACTIVE_STREAMS_LOCK:
        _active_stream_count += 1


def exit_active_stream() -> None:
    global _active_stream_count
    with _ACTIVE_STREAMS_LOCK:
        _active_stream_count = max(0, _active_stream_count - 1)


def active_stream_count() -> int:
    with _ACTIVE_STREAMS_LOCK:
        return _active_stream_count


class BillingSession(Session):
    def close(self) -> None:
        try:
            if self.info.get("native_pending_quotes"):
                from app.services.billing import BillingService
                BillingService.reconcile_session(self)
        finally:
            super().close()


SessionLocal = sessionmaker(bind=engine, class_=BillingSession, autoflush=False, expire_on_commit=False)


@event.listens_for(Session, 'before_commit')
def prewrite_payloads(session, *, chat=None, rows=None):
    """Prepare a complete batch before an early repository flush or the first write."""
    if (session.bind is not engine or not getattr(engine.dialect, 'layout_id', None)
            or session.in_nested_transaction() or session_holds_write_gate(session)):
        return
    from app.core.sqlite_shards import FIELDS, shard_number
    if rows is None:
        rows = [obj for group in (session.new, session.dirty)
                for obj in group if getattr(obj, '__tablename__', None) in FIELDS]
    if not rows:
        return
    connection = session.connection()
    try:
        connection.info['lg_store'].prewrite(rows, connection.dialect, chat_slot=shard_number(*chat) if chat else None)
    except sqlite3.OperationalError as exc:
        raise OperationalError('prewrite SQLite shard', (), exc) from exc


@event.listens_for(Session, "before_flush")
def _fence_goal_input_publication(session, _flush_context, _instances):
    from app.core.goal_input_fencing import fence_pending_goal_inputs

    fence_pending_goal_inputs(session, _instances)


def _is_sqlite_locked_error(exc: OperationalError) -> bool:
    """True when the OperationalError is SQLite write-lock contention."""

    message = str(getattr(exc, "orig", exc))
    return "database is locked" in message or "database table is locked" in message


def run_wal_checkpoint(*, truncate: bool = True) -> dict[str, Any]:
    """Best-effort SQLite WAL checkpoint; never blocks on a busy database.

    A huge un-checkpointed WAL turns the first write commit past the
    autocheckpoint threshold into a long-lived holder of the single SQLite
    write lock (it copies many MB back into the main file), which can starve
    concurrent message streams with ``database is locked``.  The periodic
    maintenance loop (``scheduler.wal_checkpoint_scheduler``) keeps the WAL
    small so autocheckpoint stays cheap.  When another writer is active SQLite
    returns ``busy=1`` immediately instead of waiting, and we simply skip the
    round.  ``TRUNCATE`` also returns the checkpointed frames to the OS; a
    never-shrinking WAL is exactly the failure mode we are preventing.
    """

    if not is_sqlite:
        return {"ok": False, "skipped": True, "reason": "not_sqlite"}
    # C3b: while any agent stream is generating, TRUNCATE would copy many WAL
    # frames back into the main file while holding the single write lock and
    # stall token delivery. PASSIVE checkpoints only the frames no writer is
    # using (never blocks, never holds the lock long); TRUNCATE is reserved for
    # idle moments.
    if active_stream_count() > 0:
        truncate = False
    try:
        with engine.connect() as conn:
            mode = "TRUNCATE" if truncate else "PASSIVE"
            busy, log_frames, checkpointed_frames = conn.execute(
                text(f"PRAGMA wal_checkpoint({mode})")
            ).fetchone()
            if truncate and busy == 0:
                conn.execute(text("PRAGMA optimize"))
            return {
                "ok": bool(busy == 0),
                "busy": int(busy),
                "log_frames": int(log_frames),
                "checkpointed_frames": int(checkpointed_frames),
            }
    except Exception as exc:  # defensive: maintenance must never crash
        return {
            "ok": False,
            "busy": 1,
            "log_frames": 0,
            "checkpointed_frames": 0,
            "error": str(exc)[:160],
        }


T = TypeVar("T")


def retry_sqlite_locked(
    db: Session,
    fn: Callable[[], T],
    *,
    attempts: int = 4,
    base_delay_seconds: float = 0.15,
) -> T:
    """Re-run ``fn`` when SQLite write-lock contention interrupted it.

    The engine's busy timeout already waits ``SQLITE_BUSY_TIMEOUT_MS`` before
    raising; a lock error therefore means another writer (a parallel request or
    an embedded scheduler sweep) held the single SQLite write lock for the
    whole wait. ``fn`` must be idempotent and start from a fresh transaction:
    the session is rolled back before every retry so the retried callable
    re-reads its inputs and re-applies its writes.
    """

    last_error: OperationalError | None = None
    for attempt in range(1, attempts + 1):
        try:
            return fn()
        except OperationalError as exc:
            if not _is_sqlite_locked_error(exc):
                raise
            last_error = exc
            record_sqlite_locked_retry()
            try:
                db.rollback()
            except Exception:  # pragma: no cover - defensive
                pass
            if attempt >= attempts:
                break
            time.sleep(base_delay_seconds * (2 ** (attempt - 1)))
    assert last_error is not None
    logger.warning(
        "SQLite write still locked after %d attempts: %s",
        attempts,
        str(getattr(last_error, "orig", last_error))[:200],
    )
    raise last_error


def commit_with_locked_retry(
    db: Session,
    *,
    redo: Callable[[], None] | None = None,
    attempts: int = 5,
    base_delay_seconds: float = 0.2,
) -> None:
    """Commit, retrying transient SQLite ``database is locked`` contention.

    The engine already waits ``SQLITE_BUSY_TIMEOUT`` before raising; a lock
    error therefore means another writer held the single SQLite write lock for
    the whole wait (for example a background sweep that kept a dirty ORM
    session across a long model call). Background sweeps should retry briefly
    instead of dropping a sweep.  ``redo`` re-applies the pending ORM changes
    after the mandatory rollback so the retried commit writes the same values.
    ``redo`` performs writes itself and can hit the same lock window; that is
    treated as a transient failure too — the whole commit is retried on the
    next attempt instead of burning the budget on a raise.
    """

    last_error: OperationalError | None = None
    for attempt in range(1, attempts + 1):
        try:
            db.commit()
            return
        except OperationalError as exc:
            if not _is_sqlite_locked_error(exc):
                raise
            record_sqlite_locked_retry()
            last_error = exc
            try:
                db.rollback()
            except Exception:  # pragma: no cover - defensive
                pass
            if attempt >= attempts:
                break
            if redo is not None:
                try:
                    redo()
                except OperationalError as exc:
                    # The redo write hit the same lock window; roll back and
                    # let the next attempt re-apply it rather than raising.
                    if not _is_sqlite_locked_error(exc):
                        raise
                    record_sqlite_locked_retry()
                    last_error = exc
                    try:
                        db.rollback()
                    except Exception:  # pragma: no cover - defensive
                        pass
                    time.sleep(base_delay_seconds * (2 ** (attempt - 1)))
                    continue
                except Exception:  # pragma: no cover - non-lock redo failure
                    logger.warning("redo of a locked SQLite write failed", exc_info=True)
                    raise
            time.sleep(base_delay_seconds * (2 ** (attempt - 1)))
    assert last_error is not None
    logger.warning(
        "SQLite write still locked after %d attempts: %s",
        attempts,
        str(getattr(last_error, "orig", last_error))[:200],
    )
    raise last_error


def release_idle_connection(db: Session) -> None:
    """End a clean read transaction before an external wait, keeping loaded ORM data."""
    if (isinstance(db, Session) and not db.expire_on_commit and db.is_active and db.in_transaction()
            and not db.in_nested_transaction() and not db.new and not db.dirty and not db.deleted
            and not session_holds_write_gate(db) and not db.info.get("native_pending_quotes")):
        db.commit()


def get_db() -> Generator[Session, None, None]:
    with SessionLocal() as session:
        try:
            yield session
        finally:
            from app.services.billing import BillingService
            BillingService.reconcile_session(session)


# Startup schema work is idempotent by construction (``create_all`` plus additive
# ``IF NOT EXISTS`` migrations), but it is the one moment when two LearnGraph
# processes touch the same SQLite file: ``docker compose`` starts the preview
# origin the instant the app reports healthy, which is also the instant every
# embedded scheduler fires its first sweep. A sweep holds the single SQLite write
# lock for as long as its transaction lives (it may keep its Session dirty across
# a model call), so the 2s busy timeout is not enough for a DDL statement: it
# raises "database is locked", uvicorn exits with code 3 and the container
# restart-loops. Retry the initialization instead of dying on it.
SQLITE_STARTUP_LOCK_RETRY_SECONDS = 120.0


def _run_startup_step_retrying_locked(
    label: str,
    fn: Callable[[], None],
    *,
    budget_seconds: float = SQLITE_STARTUP_LOCK_RETRY_SECONDS,
) -> None:
    """Run one idempotent startup step, retrying SQLite write-lock contention.

    ``fn`` must be safe to re-run: the steps guarded by this helper are
    ``checkfirst`` creates and additive ``IF NOT EXISTS`` migrations, and SQLite
    rolls back the failed transaction before the retry. Anything that is not
    write-lock contention (a schema/checksum mismatch, a missing column) still
    raises immediately.
    """

    deadline = time.monotonic() + max(0.0, budget_seconds)
    attempt = 0
    while True:
        attempt += 1
        try:
            fn()
            return
        except OperationalError as exc:
            if not _is_sqlite_locked_error(exc):
                raise
            if time.monotonic() >= deadline:
                logger.error(
                    "SQLite stayed locked for %.0fs during %s; giving up after %d attempt(s)",
                    budget_seconds,
                    label,
                    attempt,
                )
                raise
            record_sqlite_locked_retry()
            delay = min(0.25 * (2 ** (attempt - 1)), 5.0)
            logger.warning(
                "SQLite database is locked during %s (attempt %d); retrying in %.2fs",
                label,
                attempt,
                delay,
            )
            time.sleep(delay)


# 迁移前自动备份的等待预算。备份走 SQLite 在线备份 API（分页读取，不拿写锁），
# 只在"库正被别的进程长时间写"时才可能变慢；超预算就放弃备份继续启动。
SQLITE_MIGRATION_BACKUP_TIMEOUT_SECONDS = 30.0


def _sqlite_database_file() -> Path | None:
    """Path of the SQLite database file, or ``None`` for memory/non-SQLite."""

    if not is_sqlite:
        return None
    database = database_url.database
    if not database or database == ":memory:":
        return None
    return Path(str(database))


def _sqlite_indexes(table):
    return (index for index in table.indexes if "sqlite" in index.info.get("ddl_dialects", ("sqlite",)))


def describe_pending_sqlite_migrations() -> list[str]:
    """Read-only dry run of the SQLite startup migrations.

    One human-readable entry per change ``init_database`` would apply; an empty
    list means the next startup is read-only — it needs neither the single
    SQLite write lock (a sibling process's sweep may hold it) nor a
    pre-migration backup. Also used as the operator-facing upgrade check:

        docker compose exec -T app python -c \\
          "from app.core.database import describe_pending_sqlite_migrations as d; print(d() or 'up to date')"

    Every write performed by the startup path is represented here: ORM
    tables/columns (which cover the whole additive-column ledger, asserted by
    ``_verify_sqlite_metadata_shape``), pending versioned migrations, stale FTS
    trigger definitions, and the legacy backfills. Building a *missing index* is
    deliberately not reported — it rewrites no row, so it needs no backup.
    """

    if not is_sqlite:
        return []
    from app.domain import (  # noqa: F401
        acp_models,
        extension_models,
        graph_cover_models,
        im_models,
        channel_task_models,
        memory_event_models,
        migration_models,
        models,
        learning_package_models,
        provider_balance_models,
        provider_import_models,
        queued_turn_models,
        sandbox_checkpoint_models,
    )
    from app.core.migrations import MIGRATIONS
    from app.core.migrations.native_billing import native_billing_shape_needs_repair
    from app.core.usage_days import usage_days_installed
    from app.core.timeline_tokens import tokens_installed

    pending: list[str] = []
    with engine.connect() as connection:
        existing_tables = {
            str(row[0])
            for row in connection.exec_driver_sql(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            ).fetchall()
        }
        existing_indexes = {str(row[0]) for row in connection.exec_driver_sql("SELECT name FROM sqlite_master WHERE type='index'")}
        if getattr(connection.dialect, 'layout_id', None):
            from app.core.sqlite_shards import missing_triggers
            pending.extend(f'repair payload trigger {name}' for name in missing_triggers(
                connection.connection.driver_connection))

        for table in Base.metadata.sorted_tables:
            if table.name not in existing_tables:
                pending.append(f"create table {table.name}")
                continue
            existing = {
                str(row[1])
                for row in connection.exec_driver_sql(
                    f'PRAGMA table_info("{table.name}")'
                )
            }
            missing = [column.name for column in table.columns if column.name not in existing]
            if missing:
                pending.append(f"add column(s) {table.name}.{', '.join(missing)}")
            pending.extend(f"create index {index.name}" for index in _sqlite_indexes(table) if index.name not in existing_indexes)

        if "schema_revisions" in existing_tables:
            applied = {
                str(row[0])
                for row in connection.exec_driver_sql(
                    "SELECT revision FROM schema_revisions"
                ).fetchall()
            }
            pending.extend(
                f"apply migration {migration.revision} ({migration.description})"
                for migration in MIGRATIONS
                if migration.revision not in applied
            )

        if "_lg_document_fts_locators" not in existing_tables:
            pending.append("create document FTS row locators")
        for name in _FTS_TRIGGER_NAMES:
            stored = _sqlite_object_sql(connection, "trigger", name)
            if stored is None:
                pending.append(f"create trigger {name}")
            elif not _sqlite_object_matches_definition(
                connection, "trigger", name, _fts_trigger_definition(name, connection)
            ):
                pending.append(f"rewrite trigger {name}")

        # Projection probes need their tables to exist; a missing table is
        # already reported as "create table" above.
        if {"session_messages_fts", "messages", "chat_sessions"} <= existing_tables:
            if _fts_projection_needs_prune(connection):
                pending.append("prune rows from session_messages_fts")
            if _fts_projection_needs_backfill(connection):
                pending.append("backfill session_messages_fts")
        if native_billing_shape_needs_repair(connection):
            pending.append("repair native billing columns and currency constraints")
        if not usage_days_installed(connection):
            pending.append("install usage report day tokens")
        if not tokens_installed(connection):
            pending.append("install SQLite timeline invalidation tokens")
    return pending


def _sqlite_migration_backup_directory() -> Path | None:
    """Directory for pre-migration snapshots (default: next to the database)."""

    configured = str(settings.sqlite_migration_backup_dir or "").strip()
    if configured:
        return Path(configured)
    database_file = _sqlite_database_file()
    if database_file is None:
        return None
    return database_file.parent / "migration-backups"


def _copy_sqlite_database(source: Path, destination: Path) -> None:
    """Copy a live SQLite database with the backup API (WAL-safe, no write lock)."""

    source_connection = sqlite3.connect(str(source), timeout=SQLITE_BUSY_TIMEOUT_SECONDS)
    try:
        destination_connection = sqlite3.connect(str(destination))
        try:
            # Copy in bounded page batches so concurrent writers can interleave.
            from app.core.sqlite_shards import backup_into
            backup_into(source_connection, destination_connection, source, pages=256, sleep=0.02)
        finally:
            destination_connection.close()
    finally:
        source_connection.close()


def _prune_sqlite_migration_backups(directory: Path) -> None:
    """Keep the newest ``sqlite_migration_backup_keep`` snapshots in ``directory``."""

    keep = int(settings.sqlite_migration_backup_keep)
    if keep <= 0:
        return
    try:
        snapshots = sorted(
            directory.glob("learngraph-*.db"),
            key=lambda path: path.stat().st_mtime,
            reverse=True,
        )
    except OSError:  # pragma: no cover - defensive
        return
    for stale in snapshots[keep:]:
        try:
            stale.unlink()
            logger.info("Pruned old pre-migration backup %s", stale)
        except OSError:  # pragma: no cover - defensive
            logger.warning("Could not prune old pre-migration backup %s", stale)


def _sqlite_database_has_content(database_file: Path) -> bool:
    """True when the file already holds at least one object (not a fresh install)."""

    try:
        if database_file.stat().st_size == 0:
            return False
        connection = sqlite3.connect(f"file:{database_file.as_posix()}?mode=ro", uri=True)
        try:
            row = connection.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone()
        finally:
            connection.close()
    except (OSError, sqlite3.Error):  # pragma: no cover - defensive
        # Unsure → treat as "has data" so an upgrade never runs unprotected.
        return True
    return row is not None


def backup_sqlite_before_migration(pending: list[str]) -> Path | None:
    """Snapshot the database before a startup migration that will actually write.

    Returns the snapshot path, or ``None`` when no snapshot was taken (not
    SQLite, disabled by settings, in-memory database, an empty/fresh database, or
    a failed copy). A failed copy is logged loudly but never blocks startup: every
    statement in the migration set is additive and idempotent, so refusing to
    start would be the worse failure mode — the snapshot only exists to give an
    operator a one-command rollback point.
    """

    if not is_sqlite or not settings.sqlite_migration_backup_enabled:
        return None
    database_file = _sqlite_database_file()
    directory = _sqlite_migration_backup_directory()
    if database_file is None or directory is None:
        return None
    if not _sqlite_database_has_content(database_file):
        logger.info(
            "Database at %s is still empty (fresh install); skipping pre-migration "
            "backup — there is nothing to roll back to",
            database_file,
        )
        return None
    base_name = (
        f"learngraph-{CURRENT_SCHEMA_REVISION}-"
        f"{time.strftime('%Y%m%d-%H%M%S', time.gmtime())}"
    )
    destination = directory / f"{base_name}.db"
    # Two migrations can land inside the same second (a fresh install plus an
    # immediate upgrade, or app and preview starting together); never overwrite an
    # existing snapshot.
    suffix = 2
    while destination.exists():  # pragma: no cover - rare same-second collision
        destination = directory / f"{base_name}-{suffix}.db"
        suffix += 1
    try:
        directory.mkdir(parents=True, exist_ok=True)
        _run_startup_step_retrying_locked(
            "pre-migration database backup",
            lambda: _copy_sqlite_database(database_file, destination),
            budget_seconds=SQLITE_MIGRATION_BACKUP_TIMEOUT_SECONDS,
        )
    except Exception:
        logger.exception(
            "Could not back up %s before migrating; continuing without a rollback "
            "point (all startup migrations are additive and idempotent)",
            database_file,
        )
        return None
    logger.info(
        "Pre-migration backup: %s (pending: %s)",
        destination,
        "; ".join(pending) or "none",
    )
    _prune_sqlite_migration_backups(directory)
    return destination


def _bind_layout(path, layout):
    from app.core.sqlite_shards import configure_engine, PayloadStore, FILES
    from contextlib import closing
    generation, tables = layout
    if getattr(source_engine.dialect, 'layout_id', None) == generation:
        return
    with closing(PayloadStore(path, generation, True)) as store:
        for index in range(len(FILES)):
            store.open(index)
    engine.dispose()
    configure_engine(source_engine, path, generation, tables, readonly=settings.sqlite_read_only,
                     metrics=_sqlite_metrics_bump)
    if engine.reader is not None:
        configure_engine(engine.reader, path, generation, tables, readonly=True)
    engine.clear_compiled_cache()


def _prepare_layout(staged, path, generation):
    from app.core.sqlite_shards import configure_engine
    target = create_engine(database_url.set(database=str(staged)))
    try:
        configure_engine(target, path, generation, ())
        _init_database_under_route_lease(staging=target)
    finally:
        target.dispose()


def _local_path():
    file = _sqlite_database_file()
    if file is not None and not str(file).startswith(('file:', '//', '\\\\')):
        return file.parent.resolve() / file.name


def initialize_layout(*, reset=False, discard=False):
    from app.core.sqlite_layout import convert, inspect_layout
    path = _local_path()
    if path is None or engine.dialect.name != 'sqlite':
        return
    if settings.sqlite_read_only:
        layout = inspect_layout(path)
        if not layout:
            raise RuntimeError('SQLite layout is not ready; start the primary API first')
    else:
        if not getattr(source_engine.dialect, 'layout_id', None):
            engine.dispose()
        for delay in (.1, .3, 1, 2, None):
            try:
                layout = convert(path, _prepare_layout, reset=reset, discard=discard)
                break
            except (BlockingIOError, PermissionError, sqlite3.OperationalError) as exc:
                if delay is None or (isinstance(exc, sqlite3.Error) and
                        getattr(exc, 'sqlite_errorcode', 0) & 255 not in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED)):
                    raise
                time.sleep(delay)
    if layout:
        _bind_layout(path, layout)


def reclaim_layout(*, healthy=False, collect=False):
    if not settings.sqlite_read_only and getattr(engine.dialect, 'layout_id', None):
        from app.core.sqlite_layout import ready, collect_unused
        try:
            ready(_local_path(), days=settings.sqlite_rollback_days, healthy=healthy)
            if collect:
                collect_unused(_local_path())
        except BlockingIOError:
            return
        except (OSError, sqlite3.Error, RuntimeError):
            logger.warning('SQLite rollback cleanup deferred', exc_info=True)


def init_database() -> None:
    # A concurrently starting API/preview participant must finish all SQLite
    # schema checks before a different process can seal the source.
    with RouteLease(state_root(settings), exclusive=False):
        initialize_layout()
        with engine.connect() as conn:
            if conn.dialect.name == "sqlite":
                logger.info("SQLite version=%s journal_mode=%s synchronous=%s busy_timeout_ms=%s",
                            sqlite3.sqlite_version, conn.exec_driver_sql("PRAGMA journal_mode").scalar(),
                            conn.exec_driver_sql("PRAGMA synchronous").scalar(),
                            conn.exec_driver_sql("PRAGMA busy_timeout").scalar())
        _init_database_under_route_lease()


def _init_database_under_route_lease(*, staging=None) -> None:
    from app.domain import (  # noqa: F401
        acp_models,
        extension_models,
        graph_cover_models,
        im_models,
        channel_task_models,
        memory_event_models,
        migration_models,
        models,
        learning_package_models,
        provider_balance_models,
        provider_import_models,
        queued_turn_models,
        sandbox_checkpoint_models,
    )
    from app.core.migrations import apply_schema_migrations

    def _run_phases() -> None:
        if is_sqlite:
            # One cross-process write lock protects schema discovery, legacy
            # baselines, native ledger upgrade and the final revision commit.
            # FK enforcement is restored before this connection re-enters the pool.
            with (staging or engine).connect() as connection:
                connection.exec_driver_sql("PRAGMA foreign_keys=OFF")
                connection.commit()
                try:
                    connection.exec_driver_sql("BEGIN IMMEDIATE")
                    ensure_voice_event_type_column(connection)
                    Base.metadata.create_all(bind=connection)
                    _ensure_sqlite_skill_package_columns(connection)
                    _apply_sqlite_additive_migrations(connection)
                    apply_schema_migrations(connection)
                    from app.core.migrations.native_billing import apply_native_billing_migration, native_billing_shape_needs_repair
                    if native_billing_shape_needs_repair(connection):
                        apply_native_billing_migration(connection)
                    from app.core.usage_days import install_usage_days
                    install_usage_days(connection)
                    from app.core.timeline_tokens import install_tokens
                    install_tokens(connection)
                    if getattr(connection.dialect, 'layout_id', None):
                        from app.core.sqlite_shards import install_triggers
                        install_triggers(connection.connection.driver_connection, repair=True)
                    for table in Base.metadata.sorted_tables:
                        for index in _sqlite_indexes(table):
                            index.create(bind=connection, checkfirst=True)
                    # Validate using this transaction's uncommitted schema. A
                    # failed validation must roll back DDL and data together.
                    _verify_sqlite_metadata_shape(connection)
                    violations = connection.exec_driver_sql("PRAGMA foreign_key_check").fetchall()
                    if violations:
                        raise RuntimeError(f"Database migration foreign key validation failed: {violations[:5]}")
                    connection.commit()
                except BaseException:
                    connection.rollback()
                    raise
                finally:
                    connection.exec_driver_sql("PRAGMA foreign_keys=ON")
                    connection.commit()
        else:
            with engine.begin() as connection:
                if connection.dialect.name == "postgresql":
                    # Serialize schema initialization across starting workers,
                    # using the same lock order as search installation/writes.
                    connection.exec_driver_sql("SELECT pg_advisory_xact_lock(684728190123)")
                Base.metadata.create_all(bind=connection)
                apply_schema_migrations(connection)
            if engine.dialect.name == "postgresql":
                from app.core.postgresql_search import install_search
                install_search(engine)
        if staging is None:
            _verify_schema_revisions()

    if staging is not None:
        _run_phases()
        return

    if not is_sqlite:
        # A secondary/preview participant must never become a schema migrator
        # after following the primary route from SQLite to PostgreSQL.
        if not settings.sqlite_read_only:
            _run_phases()
        return

    # 1) Read-only precheck: what (if anything) would this startup change?
    # 2) If nothing, the phases are pure reads — no write lock, no snapshot.
    # 3) Otherwise snapshot first (skipping full DB copy for index-only repairs),
    #    then migrate under the lock-contention retry.
    pending = describe_pending_sqlite_migrations()
    if not pending:
        _verify_sqlite_metadata_shape()
        _verify_schema_revisions()
        return
    backup: Path | None = None
    needs_backup = any(not item.startswith("create index ") for item in pending)
    if pending:
        logger.info(
            "SQLite schema migration pending (%d change(s)): %s",
            len(pending),
            "; ".join(pending),
        )
        if needs_backup:
            backup = backup_sqlite_before_migration(pending)
    _run_startup_step_retrying_locked("database initialization", _run_phases)
    if getattr(source_engine.dialect, 'layout_id', None):
        from app.core.sqlite_shards import FIELDS
        # New projections and columns must be visible on every pooled connection.
        engine.dispose()
        for bind in (source_engine, engine.reader):
            if bind is not None:
                bind.dialect.layout_tables = set(FIELDS)
                bind.clear_compiled_cache()
    if pending:
        logger.info(
            "SQLite schema migration applied%s",
            f"; rollback snapshot: {backup}"
            if backup is not None
            else " (no rollback snapshot was taken)",
        )


def ensure_voice_event_type_column(connection: Any) -> None:
    """Rename a legacy ``voice_events.type`` column to ``event_type``.

    An earlier revision of ``VoiceEventRecord`` aliased the attribute to a
    physically named ``type`` column. Any database that already created that
    table (Docker data volumes) must be brought back to the canonical name,
    because ``uq_voice_event_request`` and every ORM filter address the column
    as ``event_type``. Idempotent: a missing table or an already-correct table
    is a no-op.
    """

    from sqlalchemy import inspect

    inspector = inspect(connection)
    if not inspector.has_table("voice_events"):
        return
    columns = {str(column["name"]) for column in inspector.get_columns("voice_events")}
    if "event_type" in columns or "type" not in columns:
        return
    connection.exec_driver_sql(
        'ALTER TABLE voice_events RENAME COLUMN "type" TO event_type'
    )


def _apply_sqlite_subapp_persistence_migration() -> None:
    """T2.3 additive tables; never rebuild existing SQLite tables or foreign keys."""

    if not is_sqlite:
        return

    # ``create(checkfirst=True)`` makes this safe for already-initialized local
    # databases while keeping this migration independent from the legacy
    # additive-column ledger below.  In particular, do not rebuild the existing
    # ``subapp_interaction_events`` table merely to add a foreign key.
    with engine.begin() as connection:
        ensure_voice_event_type_column(connection)
        for table_name in (
            "subapp_sessions",
            "subapp_states",
            "subapp_bundle_validations",
            "subapp_bundles",
            "subapp_bundle_files",
            "subapp_bundle_preview_grants",
            "subapp_agent_runs",
            "subapp_agent_consent_requests",
            "sandbox_instances",
            "sandbox_workspaces",
            "sandbox_jobs",
            "sandbox_reservations",
            "voice_sessions",
            "voice_turns",
            "voice_events",
            "voice_task_links",
        ):
            Base.metadata.tables[table_name].create(connection, checkfirst=True)


# Current schema revision identifier.  Bump this whenever an additive or
# destructive migration is applied (via apply_schema_migrations) so the startup
# check catches stale databases before they cause data integrity issues.
CURRENT_SCHEMA_REVISION = "v1.39.0"
CURRENT_SCHEMA_DESCRIPTION = "Preserve excluded memory learning intervals"


def _compute_schema_checksum() -> str:
    """Hash of all table/schema metadata for drift detection."""
    from app.domain import acp_models, extension_models, graph_cover_models, im_models, channel_task_models, migration_models, models, learning_package_models, queued_turn_models, sandbox_checkpoint_models  # noqa: F401

    h = hashlib.sha256()
    for table_name in sorted(Base.metadata.tables):
        table = Base.metadata.tables[table_name]
        h.update(table_name.encode())
        for column in table.columns:
            h.update(f"{column.name}:{column.type!s}".encode())
    return h.hexdigest()[:32]


def _verify_schema_revisions() -> None:
    """Verify the database schema revision matches the code's expected revision.

    On a fresh database the initial revision is inserted automatically.  On an
    existing database the expected revision must already be applied (a row with
    ``revision == CURRENT_SCHEMA_REVISION`` exists), otherwise the application
    warns so the operator knows a migration is needed.

    Checking for the expected row directly (instead of taking the latest
    ``applied_at`` row) is deliberate: batch initialization inserts every
    migration row in one transaction, so several revisions share an identical
    timestamp and ``ORDER BY applied_at DESC LIMIT 1`` would return an
    arbitrary one of them, producing a spurious warning on a fully migrated
    database.
    """
    from app.domain.migration_models import SchemaRevision

    with SessionLocal() as session:
        expected = (
            session.query(SchemaRevision)
            .filter(SchemaRevision.revision == CURRENT_SCHEMA_REVISION)
            .first()
        )
        if expected is not None:
            return
        any_row = session.query(SchemaRevision).first()
        if any_row is None:
            # Fresh database — insert the initial revision.
            info = SchemaRevision(
                revision=CURRENT_SCHEMA_REVISION,
                description=CURRENT_SCHEMA_DESCRIPTION,
                checksum=_compute_schema_checksum(),
                applied_by="init_database",
                duration_ms=0,
            )
            session.add(info)
            session.commit()
            logger.info(
                "Schema revision initialized: %s — %s",
                CURRENT_SCHEMA_REVISION,
                CURRENT_SCHEMA_DESCRIPTION,
            )
        else:
            latest = (
                session.query(SchemaRevision)
                .order_by(
                    SchemaRevision.applied_at.desc(),
                    SchemaRevision.revision.desc(),
                )
                .first()
            )
            logger.warning(
                "Database schema revision is %s but code expects %s (%s). "
                "Run the required migration before starting the application.",
                latest.revision if latest is not None else "<empty>",
                CURRENT_SCHEMA_REVISION,
                CURRENT_SCHEMA_DESCRIPTION,
            )


def _sqlite_object_sql(connection: Any, object_type: str, name: str) -> str | None:
    """Return the stored DDL of a SQLite schema object, or ``None`` when absent."""

    # ``object_type``/``name`` are module-local constants, never user input.
    row = connection.exec_driver_sql(
        f"SELECT sql FROM sqlite_master WHERE type = '{object_type}' AND name = '{name}'"
    ).fetchone()
    if row is None or row[0] is None:
        return None
    return str(row[0])


def _normalize_sql(definition: str) -> str:
    """Whitespace- and case-insensitive fingerprint of a DDL statement.

    ``sqlite_master.sql`` keeps the statement text exactly as it was parsed —
    including the indentation of the triple-quoted literal that created it — so
    a definition comparison has to ignore whitespace (SQL is whitespace
    insensitive anyway).
    """

    return "".join(str(definition).split()).casefold()


def _sqlite_object_matches_definition(
    connection: Any, object_type: str, name: str, definition: str
) -> bool:
    """True when ``name`` already exists with exactly this definition."""

    sql = _sqlite_object_sql(connection, object_type, name)
    return sql is not None and _normalize_sql(sql) == _normalize_sql(definition)


# Definitions of the FTS projection triggers, keyed by trigger name. This table
# is the single source of truth for their shape: ``CREATE TRIGGER IF NOT EXISTS``
# never replaces an existing trigger, so ``_ensure_fts_trigger`` compares the
# stored definition against the text below and rewrites the trigger only when it
# differs. Editing a definition is therefore all it takes to ship a trigger
# upgrade to every existing database — and because an identical trigger is never
# rewritten, an up-to-date database performs no schema write (and needs no SQLite
# write lock) at startup.
#
# Values hold the trigger *body* (everything after ``CREATE TRIGGER <name>``).
# SQLite stores exactly that form in ``sqlite_master`` — it drops the
# ``IF NOT EXISTS`` clause even when it was used to create the trigger — so the
# comparison uses the same text that a fresh create would produce.
_FTS_TRIGGER_BODIES: dict[str, str] = {
    "session_messages_fts_insert": """
        AFTER INSERT ON messages
        WHEN new.status = 'completed'
        BEGIN
          INSERT INTO session_messages_fts(
            message_id, workspace_id, session_id, title, search_terms, raw_content
          )
          SELECT new.id, new.workspace_id, new.session_id, s.title,
                 coalesce(s.title, '') || ' ' || coalesce(new.role, '') || ' ' ||
                 coalesce(s.goal_id, '') || ' ' || coalesce(s.graph_id, '') || ' ' ||
                 coalesce(new.content, ''),
                 coalesce(new.content, '')
            FROM chat_sessions AS s
           WHERE s.id = new.session_id AND s.workspace_id = new.workspace_id;
        END
        """,
    # B1-9-opt: the update trigger must NOT fire on intermediate streaming
    # content flushes. The stream commits message.content every ~0.5s while
    # status stays 'streaming'; the old unconditional DELETE rewrote the FTS
    # index on every flush (pure write amplification, ~2 FTS DELETEs/sec per
    # active stream). Skip when BOTH old and new status are 'streaming' —
    # finalization (streaming→completed/failed/cancelled), post-completion
    # edits, and role/session moves still sync the projection.
    "session_messages_fts_update": """
        AFTER UPDATE OF content, status, role, session_id, workspace_id ON messages
        WHEN old.status <> 'streaming' OR new.status <> 'streaming'
        BEGIN
          DELETE FROM session_messages_fts WHERE message_id = old.id;
          INSERT INTO session_messages_fts(
            message_id, workspace_id, session_id, title, search_terms, raw_content
          )
          SELECT new.id, new.workspace_id, new.session_id, s.title,
                 coalesce(s.title, '') || ' ' || coalesce(new.role, '') || ' ' ||
                 coalesce(s.goal_id, '') || ' ' || coalesce(s.graph_id, '') || ' ' ||
                 coalesce(new.content, ''),
                 coalesce(new.content, '')
            FROM chat_sessions AS s
           WHERE new.status = 'completed'
             AND s.id = new.session_id
             AND s.workspace_id = new.workspace_id;
        END
        """,
    "session_messages_fts_delete": """
        AFTER DELETE ON messages
        BEGIN
          DELETE FROM session_messages_fts WHERE message_id = old.id;
        END
        """,
    # B1-9: update only the title-derived columns of the session's existing FTS
    # rows instead of deleting and re-inserting the whole session (write
    # amplification on every auto-title change). The WHEN clause additionally
    # skips no-op updates (SQLite fires AFTER UPDATE even when the values did
    # not change), so repeated auto-title writes to the same title do not
    # rewrite every FTS row of a long session.
    "session_messages_fts_session_update": """
        AFTER UPDATE OF title, goal_id, graph_id ON chat_sessions
        WHEN old.title IS NOT new.title
          OR old.goal_id IS NOT new.goal_id
          OR old.graph_id IS NOT new.graph_id
        BEGIN
          UPDATE session_messages_fts
             SET title = new.title,
                 search_terms = coalesce(new.title, '') || ' ' ||
                                coalesce(m.role, '') || ' ' ||
                                coalesce(new.goal_id, '') || ' ' ||
                                coalesce(new.graph_id, '') || ' ' ||
                                coalesce(m.content, ''),
                 raw_content = coalesce(m.content, '')
            FROM messages AS m
           WHERE session_messages_fts.session_id = new.id
             AND session_messages_fts.workspace_id = new.workspace_id
             AND session_messages_fts.message_id = m.id
             AND m.status = 'completed';
        END
        """,
}

_FTS_TRIGGER_NAMES: tuple[str, ...] = tuple(_FTS_TRIGGER_BODIES)


def _fts_trigger_definition(name: str, connection=None) -> str:
    """The DDL a fresh ``CREATE`` of ``name`` produces (and SQLite would store)."""

    sql = f"CREATE TRIGGER {name}{_FTS_TRIGGER_BODIES[name]}"
    if connection is not None and getattr(connection.dialect, 'layout_id', None):
        sql = sql.replace('new.content', 'lg_value(new.content)').replace('m.content', 'lg_value(m.content)')
        if name == 'session_messages_fts_update':
            sql = sql.replace("WHEN old.status <> 'streaming' OR new.status <> 'streaming'",
                              "WHEN (old.status <> 'streaming' OR new.status <> 'streaming') "
                              "AND NOT (typeof(old.content)<>'blob' AND typeof(new.content)='blob' "
                              "AND old.status IS new.status AND old.role IS new.role "
                              "AND old.session_id IS new.session_id AND old.workspace_id IS new.workspace_id)")
    return sql

# Projection predicates shared by the read-only probes and the statements they
# gate, so a probe can never drift away from what it guards.
_FTS_PRUNE_CONDITION = (
    "message_id NOT IN (SELECT id FROM messages WHERE status = 'completed')"
)
_FTS_BACKFILL_CONDITION = (
    "m.status = 'completed' AND NOT EXISTS ("
    "SELECT 1 FROM session_messages_fts AS f WHERE f.message_id = m.id)"
)
_FTS_BACKFILL_FROM = (
    "FROM messages AS m "
    "JOIN chat_sessions AS s "
    "ON s.id = m.session_id AND s.workspace_id = m.workspace_id "
    f"WHERE {_FTS_BACKFILL_CONDITION}"
)


def _ensure_fts_trigger(connection: Any, name: str) -> None:
    """Create the FTS trigger, or rewrite it when its stored shape is stale.

    The rewrite is a schema write (it needs the single SQLite write lock and it
    invalidates every other connection's compiled statements), so it happens only
    for a database that is genuinely on an older definition.
    """

    definition = _fts_trigger_definition(name, connection)
    if _sqlite_object_matches_definition(connection, "trigger", name, definition):
        return
    connection.exec_driver_sql(f"DROP TRIGGER IF EXISTS {name}")
    connection.exec_driver_sql(definition)


def _fts_projection_needs_prune(connection: Any) -> bool:
    """True when the projection holds rows for messages that are not completed."""

    return connection.exec_driver_sql(
        f"SELECT 1 FROM session_messages_fts WHERE {_FTS_PRUNE_CONDITION} LIMIT 1"
    ).fetchone() is not None


def _fts_projection_needs_backfill(connection: Any) -> bool:
    """True when a completed message is missing from the projection."""

    return connection.exec_driver_sql(
        f"SELECT 1 {_FTS_BACKFILL_FROM} LIMIT 1"
    ).fetchone() is not None


def ensure_sqlite_session_search_projection(connection: Any) -> None:
    """Create and repair the SQLite FTS5 projection for persisted chat messages.

    ``messages`` and ``chat_sessions`` remain the business fact source.  The
    virtual table is an application-managed projection maintained by triggers;
    startup also backfills rows written before the projection existed.
    """

    try:
        connection.exec_driver_sql(
            "CREATE VIRTUAL TABLE IF NOT EXISTS session_messages_fts USING fts5("
            "message_id UNINDEXED, workspace_id UNINDEXED, session_id UNINDEXED, "
            "title, search_terms, raw_content, tokenize='trigram')"
        )
    except Exception:
        connection.exec_driver_sql(
            "CREATE VIRTUAL TABLE IF NOT EXISTS session_messages_fts USING fts5("
            "message_id UNINDEXED, workspace_id UNINDEXED, session_id UNINDEXED, "
            "title, search_terms, raw_content)"
        )

    _ensure_fts_trigger(connection, "session_messages_fts_insert")
    _ensure_fts_trigger(connection, "session_messages_fts_update")
    _ensure_fts_trigger(connection, "session_messages_fts_delete")
    _ensure_fts_trigger(connection, "session_messages_fts_session_update")
    # Backfill and repair write to the projection, and a write statement takes
    # the single SQLite write lock even when it matches no row. Probe read-only
    # first (same predicate, see the constants above) so a database whose
    # projection is already consistent — the normal startup path — never steals
    # the lock from a sibling process's sweep.
    if _fts_projection_needs_prune(connection):
        connection.exec_driver_sql(
            f"DELETE FROM session_messages_fts WHERE {_FTS_PRUNE_CONDITION}"
        )
    if _fts_projection_needs_backfill(connection):
        sql = (
            "INSERT INTO session_messages_fts("
            "message_id, workspace_id, session_id, title, search_terms, raw_content"
            ") "
            "SELECT m.id, m.workspace_id, m.session_id, s.title, "
            "coalesce(s.title, '') || ' ' || coalesce(m.role, '') || ' ' || "
            "coalesce(s.goal_id, '') || ' ' || coalesce(s.graph_id, '') || ' ' || "
            "coalesce(m.content, ''), coalesce(m.content, '') "
            f"{_FTS_BACKFILL_FROM}"
        )
        if getattr(connection.dialect, 'layout_id', None):
            sql = sql.replace('m.content', 'lg_value(m.content)')
        connection.exec_driver_sql(sql)


def _ensure_sqlite_skill_package_columns(connection: Any = None) -> None:
    """Additive columns for D-077 skill packages on existing SQLite databases."""

    if not is_sqlite:
        return
    columns = {
        "kind": "VARCHAR(40) DEFAULT 'declarative_review'",
        "package_format": "VARCHAR(40) DEFAULT 'declarative_json'",
        "content_hash": "VARCHAR(64) DEFAULT ''",
        "origin_type": "VARCHAR(40) DEFAULT 'user_import'",
        "origin_ref": "VARCHAR(500) DEFAULT ''",
        "origin_hash": "VARCHAR(64) DEFAULT ''",
        "has_scripts": "BOOLEAN DEFAULT 0",
        "locale_source": "VARCHAR(32) DEFAULT ''",
        "is_official": "BOOLEAN DEFAULT 0",
        "last_used_at": "DATETIME",
    }

    def _apply(conn: Any) -> None:
        existing = {
            row[1]
            for row in conn.exec_driver_sql("PRAGMA table_info(skills)").fetchall()
        }
        if not existing:
            return
        for name, ddl in columns.items():
            if name not in existing:
                conn.exec_driver_sql(f"ALTER TABLE skills ADD COLUMN {name} {ddl}")

    if connection is not None:
        _apply(connection)
        return
    with engine.begin() as conn:
        _apply(conn)
    _apply_sqlite_additive_migrations()
    _verify_sqlite_metadata_shape()


def _apply_sqlite_additive_migrations(connection: Any = None) -> None:
    """Keep local MVP databases readable when additive fields are introduced.

    This is intentionally limited to nullable/defaulted columns. Destructive
    schema changes stay behind the documented maintenance-window migration API.
    """

    additions = {
        "users": {
            "avatar_url": "TEXT",
        },
        "auth_sessions": {
            "device_id": "VARCHAR(128) NOT NULL DEFAULT ''",
        },
        "workspaces": {
            "organization_id": "VARCHAR(64)",
            "workspace_kind": "VARCHAR(32) NOT NULL DEFAULT 'personal'",
            "subapp_agent_consent": "VARCHAR(16) NOT NULL DEFAULT 'ask'",
        },
        "chat_sessions": {
            "idempotency_key_hash": "VARCHAR(64)",
            "status": "VARCHAR(32) NOT NULL DEFAULT 'active'",
            "closed_at": "DATETIME",
            "project_id": "VARCHAR(36)",
            "archived_at": "DATETIME",
            "pinned": "BOOLEAN NOT NULL DEFAULT 0",
            "session_kind": "VARCHAR(32) NOT NULL DEFAULT 'main'",
            "writeback_policy": "VARCHAR(32) NOT NULL DEFAULT 'normal'",
            "context_capsule": "JSON NOT NULL DEFAULT '{}'",
            "activity_summary": "VARCHAR(240)",
            "memory_recall_enabled": "BOOLEAN NOT NULL DEFAULT 1",
            "memory_learning_enabled": "BOOLEAN NOT NULL DEFAULT 1",
        },
        "graph_nodes": {
            "external_concept_id": "VARCHAR(255)",
            "target_weight": "INTEGER NOT NULL DEFAULT 50",
            "teaching_strategy": "TEXT NOT NULL DEFAULT ''",
        },
        "goals": {
            "target_weight": "INTEGER NOT NULL DEFAULT 50",
            "deadline_at": "DATETIME",
            "availability": "JSON NOT NULL DEFAULT '{}'",
            "preferences": "JSON NOT NULL DEFAULT '{}'",
        },
        "graph_change_sets": {
            "component_part_id": "VARCHAR(36)",
            "confirmed_revision": "INTEGER",
            "result": "JSON NOT NULL DEFAULT '{}'",
            "provider_trace": "JSON NOT NULL DEFAULT '{}'",
            "reviewed_by": "VARCHAR(64)",
            "reviewed_at": "DATETIME",
            "rejection_reason": "TEXT NOT NULL DEFAULT ''",
        },
        "file_text_chunks": {
            "document_revision_id": "VARCHAR(36)",
            "locator_json": "JSON NOT NULL DEFAULT '{}'",
            "section_path": "JSON NOT NULL DEFAULT '[]'",
            "token_count": "INTEGER NOT NULL DEFAULT 0",
            "lifecycle_status": "VARCHAR(24) NOT NULL DEFAULT 'active'",
        },
        "image_description_cache": {
            "image_sha256": "VARCHAR(64) NOT NULL DEFAULT ''",
            "provider_id": "VARCHAR(36) NOT NULL DEFAULT ''",
            "model_id": "VARCHAR(160) NOT NULL DEFAULT ''",
            "media_kind": "VARCHAR(16) NOT NULL DEFAULT 'image'",
            "prompt_version": "VARCHAR(40) NOT NULL DEFAULT 'v1'",
            "status": "VARCHAR(24) NOT NULL DEFAULT 'completed'",
            "description": "TEXT NOT NULL DEFAULT ''",
            "error_message": "VARCHAR(500) NOT NULL DEFAULT ''",
        },
        "files": {
            "logical_version": "INTEGER NOT NULL DEFAULT 0",
            "source": "VARCHAR(40) NOT NULL DEFAULT 'upload'",
            "created_by": "VARCHAR(64)",
            "updated_by": "VARCHAR(64)",
            "lifecycle_status": "VARCHAR(24) NOT NULL DEFAULT 'active'",
        },
        "document_revisions": {
            "supersedes_revision_id": "VARCHAR(36)",
            "activated_at": "DATETIME",
            "index_status": "VARCHAR(24) NOT NULL DEFAULT 'pending'",
            "embedding_status": "VARCHAR(24) NOT NULL DEFAULT 'pending'",
            "lifecycle_status": "VARCHAR(24) NOT NULL DEFAULT 'active'",
        },
        "evidence": {
            "result": "VARCHAR(32) NOT NULL DEFAULT 'observed'",
            "difficulty": "FLOAT NOT NULL DEFAULT 0.5",
            "assistance_level": "FLOAT NOT NULL DEFAULT 0.0",
            "score": "FLOAT",
            "source_ref": "VARCHAR(200) NOT NULL DEFAULT ''",
            "source_version_id": "VARCHAR(64)",
            "source_content_hash": "VARCHAR(64) NOT NULL DEFAULT ''",
            "validity_status": "VARCHAR(24) NOT NULL DEFAULT 'active'",
            "invalidated_at": "DATETIME",
            "invalidation_event_id": "VARCHAR(64)",
        },
        "retrieval_traces": {
            "query_text": "TEXT NOT NULL DEFAULT ''",
        },
        "research_jobs": {
            "created_by": "VARCHAR(64)",
            "estimated_cost_cny": "FLOAT NOT NULL DEFAULT 0.0",
            "actual_cost_cny": "FLOAT NOT NULL DEFAULT 0.0",
            "provider_task_id": "VARCHAR(160)",
            "approval_status": "VARCHAR(40) NOT NULL DEFAULT 'not_required'",
            "source_scope": "JSON NOT NULL DEFAULT '[]'",
            "allowed_domains": "JSON NOT NULL DEFAULT '[]'",
            "error_message": "TEXT",
            "billing_snapshot": "JSON NOT NULL DEFAULT '{}'",
        },
        "action_items": {
            "roadmap_id": "VARCHAR(36)",
            "day_index": "INTEGER NOT NULL DEFAULT 1",
            "duration_minutes": "INTEGER NOT NULL DEFAULT 30",
        },
        "roadmaps": {
            "graph_revision": "INTEGER",
            "planning_snapshot": "JSON NOT NULL DEFAULT '{}'",
        },
        "document_jobs": {
            "execution_token": "VARCHAR(36) NOT NULL DEFAULT ''",
        },
        "projects": {
            "is_pinned": "BOOLEAN NOT NULL DEFAULT 0",
            "last_activity_at": "DATETIME",
        },
        "mastery_review_jobs": {
            "dedupe_key": "VARCHAR(160)",
            "attempt_count": "INTEGER NOT NULL DEFAULT 0",
            "started_at": "DATETIME",
            "completed_at": "DATETIME",
            "last_error": "TEXT NOT NULL DEFAULT ''",
        },
        "mastery_session_states": {
            "pending_node_counts": "JSON NOT NULL DEFAULT '{}'",
            "enqueued_version": "INTEGER NOT NULL DEFAULT 0",
        },
        "mastery_message_activities": {
            "activity_version": "INTEGER NOT NULL DEFAULT 0",
        },
        "context_summaries": {
            "kind": "VARCHAR(24) NOT NULL DEFAULT 'mechanical'",
        },
        "memory_records": {
            "session_id": "VARCHAR(36)",
            "scope_type": "VARCHAR(24) NOT NULL DEFAULT 'workspace'",
            "scope_id": "VARCHAR(64)",
            "goal_id": "VARCHAR(36)",
            "node_id": "VARCHAR(36)",
            "record_kind": "VARCHAR(64) NOT NULL DEFAULT 'semantic_memory'",
            "merge_strategy": "VARCHAR(40) NOT NULL DEFAULT 'UNION'",
            "zone": "VARCHAR(24) NOT NULL DEFAULT 'topics'",
            "state": "VARCHAR(24) NOT NULL DEFAULT 'active'",
            "source_ids": "JSON NOT NULL DEFAULT '[]'",
            "structured_payload": "JSON NOT NULL DEFAULT '{}'",
            # Existing rows predate atomic provenance and remain excluded from
            # the new profile until a migration/review promotes them.
            "atom_schema_version": "INTEGER NOT NULL DEFAULT 0",
            "canonical_key": "VARCHAR(240) NOT NULL DEFAULT ''",
            "atom_kind": "VARCHAR(64) NOT NULL DEFAULT 'fact'",
            "ledger_status": "VARCHAR(32) NOT NULL DEFAULT 'active'",
            "temporal_status": "VARCHAR(32) NOT NULL DEFAULT 'timeless'",
            "summary_eligibility": "VARCHAR(32) NOT NULL DEFAULT 'legacy_review'",
            "valid_from": "DATETIME",
            "valid_until": "DATETIME",
            "event_at": "DATETIME",
            "next_review_at": "DATETIME",
            "last_verified_at": "DATETIME",
            "timezone_name": "VARCHAR(80) NOT NULL DEFAULT 'Asia/Shanghai'",
            "evidence_ids": "JSON NOT NULL DEFAULT '[]'",
            "confidence": "FLOAT NOT NULL DEFAULT 0.7",
            "importance": "FLOAT NOT NULL DEFAULT 0.5",
            "strength": "FLOAT NOT NULL DEFAULT 0.5",
            "access_count": "INTEGER NOT NULL DEFAULT 0",
            "confirmation_count": "INTEGER NOT NULL DEFAULT 0",
            "successful_use_count": "INTEGER NOT NULL DEFAULT 0",
            "last_accessed_at": "DATETIME",
            "resolution_status": "VARCHAR(40) NOT NULL DEFAULT 'none'",
            "decay_policy": "VARCHAR(40) NOT NULL DEFAULT 'SLOW'",
            "supersedes_id": "VARCHAR(64)",
            "provider_id": "VARCHAR(80) NOT NULL DEFAULT 'local_workspace_markdown'",
            "provider_binding_id": "VARCHAR(160)",
            "deleted_at": "DATETIME",
            "recoverable_until": "DATETIME",
            "content_destroyed_at": "DATETIME",
            "tenant_id": "VARCHAR(64) NOT NULL DEFAULT 'local-tenant'",
            "subject_user_id": "VARCHAR(64)",
            "audience_type": "VARCHAR(24) NOT NULL DEFAULT 'workspace'",
            "task_id": "VARCHAR(64)",
            "project_id": "VARCHAR(64)",
            "conversation_id": "VARCHAR(64)",
            "file_id": "VARCHAR(64)",
            "memory_layer": "VARCHAR(16) NOT NULL DEFAULT 'L4'",
            "assertion_type": "VARCHAR(32) NOT NULL DEFAULT 'explicit'",
            "sensitivity": "VARCHAR(24) NOT NULL DEFAULT 'normal'",
            "lifecycle_status": "VARCHAR(32) NOT NULL DEFAULT 'active'",
            "superseded_by_id": "VARCHAR(64)",
            "head_event_id": "VARCHAR(64)",
            "projection_version": "INTEGER NOT NULL DEFAULT 1",
            "auto_recall_suppressed": "BOOLEAN NOT NULL DEFAULT 0",
            "child_agent_denied": "BOOLEAN NOT NULL DEFAULT 0",
        },
        "provider_secrets": {
            "algorithm": "VARCHAR(40) NOT NULL DEFAULT 'fernet_sha256_v1'",
            "key_provider": "VARCHAR(32) NOT NULL DEFAULT 'environment'",
            "key_version": "INTEGER NOT NULL DEFAULT 1",
            "secret_version": "INTEGER NOT NULL DEFAULT 1",
            "rotated_at": "DATETIME",
            "revoked_at": "DATETIME",
            "revoked_by": "VARCHAR(64)",
        },
        "usage_events": {
            "cost_cny": "FLOAT NOT NULL DEFAULT 0.0",
            "cost_status": "VARCHAR(32) NOT NULL DEFAULT 'unpriced'",
            "price_version_id": "VARCHAR(36)",
            "exchange_rate_version_id": "VARCHAR(36)",
            "input_usd_per_million": "FLOAT NOT NULL DEFAULT 0.0",
            "output_usd_per_million": "FLOAT NOT NULL DEFAULT 0.0",
            "fixed_usd_per_call": "FLOAT NOT NULL DEFAULT 0.0",
            "usd_cny_rate": "FLOAT NOT NULL DEFAULT 0.0",
            "cached_input_tokens": "INTEGER NOT NULL DEFAULT 0",
            "cache_creation_input_tokens": "INTEGER NOT NULL DEFAULT 0",
            "reasoning_tokens": "INTEGER NOT NULL DEFAULT 0",
            "total_tokens": "INTEGER NOT NULL DEFAULT 0",
            "cached_input_usd_per_million": "FLOAT NOT NULL DEFAULT 0.0",
            "cache_write_usd_per_million": "FLOAT NOT NULL DEFAULT 0.0",
            "price_multiplier": "FLOAT NOT NULL DEFAULT 1.0",
        },
        "budget_policies": {
            "limit_currency": "VARCHAR(8) NOT NULL DEFAULT 'CNY'",
        },
        "price_versions": {
            "cached_input_usd_per_million": "FLOAT",
            "cache_write_usd_per_million": "FLOAT",
            "conditions": "JSON NOT NULL DEFAULT '{}'",
        },
        "exercises": {
            "difficulty": "VARCHAR(20) NOT NULL DEFAULT 'medium'",
            "generation_batch_id": "VARCHAR(36)",
            "source_refs": "JSON NOT NULL DEFAULT '[]'",
            "rubric_json": "JSON NOT NULL DEFAULT '{}'",
            "metadata_json": "JSON NOT NULL DEFAULT '{}'",
        },
        "voice_turns": {
            # A terminal voice turn that produced no answer records *why*, so the
            # client can render a retry affordance instead of an empty bubble.
            # Additive: existing rows stay NULL and keep reading as finalized or
            # interrupted turns.
            "failure_reason": "VARCHAR(120)",
        },
        "answer_records": {
            "actor_id": "VARCHAR(64)",
            # Practice Session 绑定与逐次作答评价（旧行保持默认值，仍可正常读取）。
            "practice_session_id": "VARCHAR(36)",
            "attempt_index": "INTEGER NOT NULL DEFAULT 1",
            "duration_ms": "INTEGER NOT NULL DEFAULT 0",
            "hint_count": "INTEGER NOT NULL DEFAULT 0",
            "score_ratio": "FLOAT",
            "evaluation_json": "JSON NOT NULL DEFAULT '{}'",
        },
        "sandbox_destructive_grants": {
            "command_intent_digest": "VARCHAR(64)",
        },
        "sandbox_sessions": {
            "policy_revision": "VARCHAR(40) NOT NULL DEFAULT 'sandbox-policy-v1'",
            "runtime_kind": "VARCHAR(40) NOT NULL DEFAULT 'python-node'",
            "lifecycle_state": "VARCHAR(32) NOT NULL DEFAULT 'CREATED'",
            "workspace_relative_path": "VARCHAR(255) NOT NULL DEFAULT ''",
            "runtime_started_at": "DATETIME",
            "runtime_last_used_at": "DATETIME",
            "workspace_expires_at": "DATETIME NOT NULL DEFAULT '1970-01-01 00:00:00'",
            "absolute_expires_at": "DATETIME NOT NULL DEFAULT '1970-01-01 00:00:00'",
            "lease_token_hash": "VARCHAR(64)",
            "lease_expires_at": "DATETIME",
            "heartbeat_at": "DATETIME",
            "active_command_id": "VARCHAR(36)",
            "command_generation": "INTEGER NOT NULL DEFAULT 0",
        },
        # P2-A trusted component chain: issuer binding and trust eligibility.
        "component_manifest_versions": {
            "issuer_id": "VARCHAR(36)",
            "trusted_bundle_eligible": "BOOLEAN NOT NULL DEFAULT 0",
            # T2.2 optional subapp interaction contract (event/state schemas).
            "interaction_contract": "JSON",
        },
        # P2-B reviewed stdio launch specification on existing MCP servers.
        "mcp_servers": {
            "headers_ciphertext": "TEXT",
            "connection_json": "JSON",
            "runner_image_digest": "VARCHAR(100)",
            "launch_command": "JSON NOT NULL DEFAULT '[]'",
            "launch_spec_hash": "VARCHAR(64)",
            "launch_status": "VARCHAR(40) NOT NULL DEFAULT 'unapproved'",
            "launch_approved_by": "VARCHAR(64)",
            "launch_approved_at": "DATETIME",
        },
        # P2-B OAuth authorization-code lifecycle on existing credential rows.
        # All columns are additive/nullable so legacy static-bearer rows stay
        # valid; ``auth_kind`` defaults preserve the original encrypted-secret flow.
        "mcp_server_credentials": {
            "auth_kind": "VARCHAR(32) NOT NULL DEFAULT 'static_bearer'",
            "token_type": "VARCHAR(40)",
            "scope": "VARCHAR(500)",
            "issuer": "VARCHAR(500)",
            "client_id": "VARCHAR(200)",
            "expires_at": "DATETIME",
            "refresh_token_ciphertext": "TEXT",
            "status": "VARCHAR(24) NOT NULL DEFAULT 'active'",
            "revoked_at": "DATETIME",
            "revoked_reason": "VARCHAR(500)",
            "pending_state": "VARCHAR(80)",
            "pending_code_verifier_ciphertext": "TEXT",
            "pending_scope": "VARCHAR(500)",
            "pending_redirect_uri": "VARCHAR(1000)",
            "pending_created_at": "DATETIME",
        },
        # Schema revision ledger audit fields.
        "schema_revisions": {
            "applied_by": "VARCHAR(64) NOT NULL DEFAULT ''",
            "duration_ms": "INTEGER NOT NULL DEFAULT 0",
        },
        # Non-agent (极速/思考) fetch authorization pause: the serialized original
        # request needed to resume generation after approval.
        "fetch_authorization_requests": {
            "resume_payload": "JSON",
            "assistant_message_id": "VARCHAR(36)",
            "user_message_id": "VARCHAR(36)",
        },
        # D2.1 generic Agent egress approval: card correlation with the assistant
        # message that carries the durable ``egress_authorization`` card part,
        # the optional originating tool call id, and the serialized resume
        # checkpoint so a decision can resume the exact suspended tool call.
        "egress_authorization_requests": {
            "assistant_message_id": "VARCHAR(36)",
            "user_message_id": "VARCHAR(36)",
            "tool_call_id": "VARCHAR(160)",
            "resume_payload": "JSON",
            "claimed_by": "VARCHAR(64)",
        },
        # Agent-published bidirectional sub-application: optional interaction
        # contract snapshot and the linked lightweight ComponentManifestVersion.
        "external_acquisition_files": {},
        "subapp_bundles": {
            "interaction_contract": "JSON",
            "component_manifest_id": "VARCHAR(36)",
            "agent_consent_allowlisted": "BOOLEAN NOT NULL DEFAULT 0",
        },
        "subapp_sessions": {
            "agent_triggers": "JSON NOT NULL DEFAULT '[]'",
            "agent_status": "VARCHAR(16) NOT NULL DEFAULT 'idle'",
            "agent_job_id": "VARCHAR(36)",
            "agent_error": "TEXT",
            "agent_updated_at": "DATETIME",
            "last_processed_event_id": "VARCHAR(36)",
            "agent_consent": "VARCHAR(16) NOT NULL DEFAULT 'ask'",
        },
        # Event-sourced memory context packages: correlation ids (conversation /
        # message) and the full retrieval-exclusion ledger added to the v2
        # package shape after the table shipped.
        "memory_context_packages": {
            "retrieved_ids_json": "JSON NOT NULL DEFAULT '[]'",
            "injected_ids_json": "JSON NOT NULL DEFAULT '[]'",
            "excluded_ids_json": "JSON NOT NULL DEFAULT '[]'",
            "truncated_ids_json": "JSON NOT NULL DEFAULT '[]'",
            "reason_codes_json": "JSON NOT NULL DEFAULT '{}'",
            "conversation_id": "VARCHAR(64)",
            "message_id": "VARCHAR(64)",
        },
        # Memory cold/hot zones on the v2 search projection so event-sourced
        # memories participate in the same visible layering as v1 records.
        "memory_search_documents": {
            "zone": "VARCHAR(16) NOT NULL DEFAULT 'recent'",
            "metadata_json": "JSON NOT NULL DEFAULT '{}'",
            "event_at": "DATETIME",
        },
        "graphs": {
            "cover_svg": "TEXT",
        },
        # 「已分享页面」管理视图需要能再次复制既有分享链接：原始令牌以
        # master-key 加密形式随行保存（旧行保持 NULL，只能重新生成链接）。
        "artifact_card_share_tokens": {
            "token_ciphertext": "TEXT",
            "token_algorithm": "VARCHAR(40)",
            "token_key_provider": "VARCHAR(32)",
            "token_key_version": "INTEGER",
        },
        "im_inbound": {
            "media_json": "TEXT NOT NULL DEFAULT ''",
            "tts_requested": "BOOLEAN NOT NULL DEFAULT 0",
        },
        "im_outbound": {
            "media_json": "TEXT NOT NULL DEFAULT ''",
        },
        "im_bindings": {
            "preferred_provider_id": "VARCHAR(36)",
            "preferred_model_id": "VARCHAR(160)",
            "agent_identity_id": "VARCHAR(64)",
        },
        "channel_conversations": {
            "agent_identity_id": "VARCHAR(64)",
        },
        "channel_messages": {
            "sender_agent_identity_id": "VARCHAR(64)",
            "delivery_mode": "VARCHAR(24) NOT NULL DEFAULT 'relay'",
        },
        "agent_self_states": {
            "is_default": "BOOLEAN NOT NULL DEFAULT 0",
            "avatar_color": "VARCHAR(32) NOT NULL DEFAULT 'amber'",
            "user_callname": "VARCHAR(64) NOT NULL DEFAULT '主人'",
            "relationship_mode": "VARCHAR(32) NOT NULL DEFAULT 'pet'",
            "born_at": "DATETIME",
            "onboarding_completed": "BOOLEAN NOT NULL DEFAULT 0",
            "bio_text": "TEXT NOT NULL DEFAULT ''",
            "active_intention_ids_json": "JSON NOT NULL DEFAULT '[]'",
            "behavior_policies_json": "JSON NOT NULL DEFAULT '[]'",
            "state_version": "INTEGER NOT NULL DEFAULT 1",
            "last_signal_at": "DATETIME",
            "last_signal_reason": "VARCHAR(160) NOT NULL DEFAULT ''",
        },
        "agent_intentions": {
            "agent_identity_id": "VARCHAR(64)",
            "origin": "VARCHAR(32) NOT NULL DEFAULT 'self_initiated'",
            "motivation_note": "TEXT NOT NULL DEFAULT ''",
            "evidence_refs_json": "JSON NOT NULL DEFAULT '[]'",
            "checkpoint_json": "JSON NOT NULL DEFAULT '{}'",
            "artifact_refs_json": "JSON NOT NULL DEFAULT '[]'",
            "delivery_policy": "VARCHAR(32) NOT NULL DEFAULT 'decide_after_completion'",
            "expires_at": "DATETIME",
        },
        "agent_activity_logs": {
            "agent_identity_id": "VARCHAR(64)",
        },
        "agent_autobiographical_memories": {
            "agent_identity_id": "VARCHAR(64)",
        },
        "agent_activity_events": {
            "agent_identity_id": "VARCHAR(64)",
        },
        "agent_delivery_outbox": {
            "agent_identity_id": "VARCHAR(64)",
        },
        "agent_diary_entries": {
            "agent_identity_id": "VARCHAR(64)",
        },
        "agent_emotion_events": {
            "agent_identity_id": "VARCHAR(64)",
        },
    }
    with (nullcontext(connection) if connection is not None else engine.begin()) as connection:
        for table_name, columns in additions.items():
            existing = {
                str(row[1])
                for row in connection.exec_driver_sql(f"PRAGMA table_info({table_name})")
            }
            for column_name, definition in columns.items():
                if column_name not in existing:
                    connection.exec_driver_sql(
                        f"ALTER TABLE {table_name} ADD COLUMN {column_name} {definition}"
                    )
        state_sql = connection.exec_driver_sql(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='agent_self_states'"
        ).scalar()
        if isinstance(state_sql, str) and "uq_agent_self_state_workspace_user" in state_sql:
            cols = [
                str(row[1])
                for row in connection.exec_driver_sql("PRAGMA table_info(agent_self_states)")
            ]
            col_list = ", ".join(f'"{c}"' for c in cols)
            rebuilt_sql = re.sub(
                r",\s*CONSTRAINT\s+uq_agent_self_state_workspace_user\s+UNIQUE\s*\([^)]+\)",
                "",
                state_sql,
                flags=re.IGNORECASE,
            )
            rebuilt_sql = rebuilt_sql.replace(
                "CREATE TABLE agent_self_states",
                "CREATE TABLE agent_self_states__multi_tmp",
                1,
            )
            connection.exec_driver_sql("DROP TABLE IF EXISTS agent_self_states__multi_tmp")
            connection.exec_driver_sql(rebuilt_sql)
            connection.exec_driver_sql(
                f"INSERT INTO agent_self_states__multi_tmp ({col_list}) "
                f"SELECT {col_list} FROM agent_self_states"
            )
            connection.exec_driver_sql("DROP TABLE agent_self_states")
            connection.exec_driver_sql(
                "ALTER TABLE agent_self_states__multi_tmp RENAME TO agent_self_states"
            )
            connection.exec_driver_sql(
                "CREATE INDEX IF NOT EXISTS ix_agent_self_states_ws_user "
                "ON agent_self_states(workspace_id, user_id)"
            )
        for child_table in (
            "agent_intentions",
            "agent_activity_logs",
            "agent_autobiographical_memories",
            "agent_activity_events",
            "agent_delivery_outbox",
            "agent_diary_entries",
            "agent_emotion_events",
        ):
            connection.exec_driver_sql(
                f"UPDATE {child_table} SET agent_identity_id = ("
                "SELECT s.id FROM agent_self_states s "
                f"WHERE s.workspace_id = {child_table}.workspace_id "
                f"AND s.user_id = {child_table}.user_id "
                "ORDER BY s.is_default DESC, s.created_at ASC LIMIT 1"
                ") WHERE agent_identity_id IS NULL"
            )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_sandbox_destructive_grant_intent "
            "ON sandbox_destructive_grants(command_intent_digest)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_sandbox_sessions_active_command_id "
            "ON sandbox_sessions(active_command_id)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_sandbox_sessions_lease_expires_at "
            "ON sandbox_sessions(lease_expires_at)"
        )
        connection.exec_driver_sql(
            "CREATE UNIQUE INDEX IF NOT EXISTS uq_mastery_review_job_dedupe "
            "ON mastery_review_jobs(workspace_id, dedupe_key) "
            "WHERE dedupe_key IS NOT NULL"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_usage_events_price_version_id "
            "ON usage_events(price_version_id)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_usage_events_exchange_rate_version_id "
            "ON usage_events(exchange_rate_version_id)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_provider_secrets_key_version "
            "ON provider_secrets(key_version)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_provider_secrets_revoked_at "
            "ON provider_secrets(revoked_at)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_memory_records_state "
            "ON memory_records(workspace_id, state)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_memory_records_session_id "
            "ON memory_records(workspace_id, session_id)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_memory_records_scope "
            "ON memory_records(workspace_id, scope_type, scope_id)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_memory_records_goal_id "
            "ON memory_records(workspace_id, goal_id)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_memory_records_node_id "
            "ON memory_records(workspace_id, node_id)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_memory_records_profile_effective "
            "ON memory_records(workspace_id, state, ledger_status, "
            "summary_eligibility, temporal_status)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_memory_records_next_review "
            "ON memory_records(workspace_id, next_review_at)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_memory_evidence_source "
            "ON memory_evidence(workspace_id, source_kind, source_id)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_memory_profile_current "
            "ON memory_profile_snapshots(workspace_id, owner_subject_id, status, version)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_memory_drafts_status "
            "ON memory_drafts(workspace_id, status)"
        )
        connection.exec_driver_sql(
            "CREATE UNIQUE INDEX IF NOT EXISTS uq_chat_sessions_idempotency_key_hash "
            "ON chat_sessions(idempotency_key_hash) "
            "WHERE idempotency_key_hash IS NOT NULL"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_file_text_chunks_document_revision_id "
            "ON file_text_chunks(document_revision_id)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_egress_authorization_requests_assistant_message_id "
            "ON egress_authorization_requests(assistant_message_id)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_egress_authorization_requests_user_message_id "
            "ON egress_authorization_requests(user_message_id)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_memory_context_packages_conversation_id "
            "ON memory_context_packages(conversation_id)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_memory_context_packages_message_id "
            "ON memory_context_packages(message_id)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_memory_search_event_at "
            "ON memory_search_documents(workspace_id, event_at)"
        )
        # B1-2: session-history reads filter by workspace+session and sort by
        # created_at; the composite index serves both the filter and the sort.
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_messages_workspace_session_created "
            "ON messages(workspace_id, session_id, created_at)"
        )
        # Stream-event retention/archive filters by age before deleting or
        # moving rows.  Without this index a multi-million-row projection is
        # scanned under a write transaction, creating a long SQLite lock window.
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_message_stream_events_created_at "
            "ON message_stream_events(created_at)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_sandbox_agent_events_created_at "
            "ON sandbox_agent_events(created_at)"
        )
        # Session deletion and FK cascade/check paths filter by these columns.
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_chat_sessions_parent_session_id "
            "ON chat_sessions(workspace_id, parent_session_id)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_message_submissions_user_message_id "
            "ON message_submissions(user_message_id)"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_im_bindings_session_id "
            "ON im_bindings(session_id)"
        )
        # B1-7: TTL lease table for cross-process sweep mutual exclusion.
        connection.exec_driver_sql(
            "CREATE TABLE IF NOT EXISTS advisory_locks ("
            "name VARCHAR(120) NOT NULL PRIMARY KEY, "
            "token VARCHAR(64) NOT NULL, "
            "expires_at DATETIME, "
            "created_at DATETIME NOT NULL, "
            "updated_at DATETIME NOT NULL"
            ")"
        )
        connection.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_advisory_locks_expires_at "
            "ON advisory_locks(expires_at)"
        )
        # This is an application-managed projection rather than a second fact
        # source. Trigram tokenization supports both CJK substring search and
        # identifiers; old SQLite builds fall back to unicode tokenization.
        try:
            connection.exec_driver_sql(
                "CREATE VIRTUAL TABLE IF NOT EXISTS document_chunks_fts USING fts5("
                "chunk_id UNINDEXED, workspace_id UNINDEXED, file_id UNINDEXED, "
                "content, tokenize='trigram')"
            )
        except Exception:
            connection.exec_driver_sql(
                "CREATE VIRTUAL TABLE IF NOT EXISTS document_chunks_fts USING fts5("
                "chunk_id UNINDEXED, workspace_id UNINDEXED, file_id UNINDEXED, content)"
            )
        from app.core.sqlite_document_projection import ensure_document_fts_locators
        ensure_document_fts_locators(connection)
        ensure_sqlite_session_search_projection(connection)


def _verify_sqlite_metadata_shape(connection: Any | None = None) -> None:
    """Fail startup when ORM columns are absent from a persisted SQLite schema."""

    missing: list[str] = []
    with nullcontext(connection) if connection is not None else engine.connect() as connection:
        for table in Base.metadata.sorted_tables:
            actual = {
                str(row[1])
                for row in connection.exec_driver_sql(
                    f'PRAGMA table_info("{table.name}")'
                )
            }
            for column in table.columns:
                if column.name not in actual:
                    missing.append(f"{table.name}.{column.name}")
    if missing:
        raise RuntimeError(
            "SQLite schema is missing mapped columns after additive migrations: "
            + ", ".join(sorted(missing))
        )


if is_sqlite and _local_path():
    # CLI and preview users can connect without running FastAPI lifespan.
    from app.core.sqlite_layout import inspect_layout
    if _layout := inspect_layout(_local_path()):
        _bind_layout(_local_path(), _layout)
