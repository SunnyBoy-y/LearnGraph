"""Best-effort statistics. Domain writes and explicit user signals stay in the primary DB."""
from __future__ import annotations

import hashlib
import logging
from collections import defaultdict
import threading
from datetime import timedelta
from functools import lru_cache
from pathlib import Path
from queue import Empty, Full, Queue

from sqlalchemy import URL, create_engine, event, text
from sqlalchemy.orm import Session
from sqlalchemy.pool import NullPool

from app.core.database import database_url, engine, settings
from app.domain.models import utc_now
from app.domain.rsi_models import BehavioralSignal

logger = logging.getLogger(__name__)
_pending: Queue[BehavioralSignal] = Queue(maxsize=1024)
_worker_lock = threading.Lock()
_worker: threading.Thread | None = None
_KEY = "pending_sqlite_observations"


def enabled(db: Session) -> bool:
    return (settings.sqlite_telemetry_enabled and db.get_bind() is engine and engine.dialect.name == "sqlite"
            and database_url.database not in (None, "", ":memory:") and not settings.sqlite_read_only)


def _path(shard: int) -> Path:
    suffix = f".telemetry.{shard}.db" if shard else ".telemetry.db"
    return Path(database_url.database).resolve().with_suffix(suffix)


def _shard(workspace_id: str) -> int:
    digest = hashlib.sha256(workspace_id.encode()).digest()
    return int.from_bytes(digest[:8], "big") % settings.sqlite_telemetry_shards


@lru_cache(maxsize=32)
def _open_engine(path: Path):
    bind = create_engine(URL.create("sqlite", database=str(path)), connect_args={"timeout": 1.0},
                         poolclass=NullPool)

    @event.listens_for(bind, "connect")
    def configure(conn, _):
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")

    with bind.begin() as conn:
        BehavioralSignal.__table__.create(conn, checkfirst=True)
        conn.exec_driver_sql("""CREATE TABLE IF NOT EXISTS writer_metrics (
            sampled_at TEXT PRIMARY KEY, write_transactions INTEGER, gate_wait_ms REAL,
            write_ms REAL, locked_retries INTEGER, gate_timeouts INTEGER, wal_bytes INTEGER
        )""")
    return bind


_open_lock = threading.Lock()


def telemetry_engine(shard: int = 0):
    with _open_lock:
        return _open_engine(_path(shard))


def sample_metrics(metrics: dict) -> None:
    if not settings.sqlite_telemetry_enabled or settings.sqlite_read_only or engine.dialect.name != "sqlite":
        return
    if database_url.database in (None, "", ":memory:"):
        return
    now = utc_now()
    with telemetry_engine().begin() as conn:
        conn.execute(text("""INSERT INTO writer_metrics VALUES (
            :sampled_at, :write_transactions, :gate_wait_ms, :write_ms, :locked_retries,
            :gate_timeouts, :wal_bytes)"""), {**metrics, "sampled_at": now.isoformat()})
        conn.execute(text("DELETE FROM writer_metrics WHERE sampled_at < :cutoff"),
                     {"cutoff": (now - timedelta(days=7)).isoformat()})


def _write_batches() -> None:
    global _worker
    while True:
        try:
            batch = [_pending.get(timeout=1)]
        except Empty:
            with _worker_lock:
                if _pending.empty():
                    _worker = None
                    return
            continue
        while len(batch) < 64:
            try:
                batch.append(_pending.get_nowait())
            except Empty:
                break
        groups = defaultdict(list)
        for row in batch:
            groups[_shard(row.workspace_id)].append(row)
        for shard, rows in groups.items():
            try:
                with Session(telemetry_engine(shard)) as db:
                    db.add_all(rows)
                    db.commit()
            except Exception:
                logger.warning("Skipped %d optional observations", len(rows), exc_info=True)
            finally:
                for _ in rows:
                    _pending.task_done()


def stage_observation(db: Session, row: BehavioralSignal) -> None:
    if not db.in_transaction():
        db.begin()
    db.info.setdefault(_KEY, []).append(row)


@event.listens_for(Session, "after_commit")
def _publish(db: Session) -> None:
    global _worker
    if db.in_nested_transaction() or _KEY not in db.info:
        return
    rows = db.info.pop(_KEY)
    try:
        with _worker_lock:
            if _worker is None:
                worker = threading.Thread(target=_write_batches, name="sqlite-telemetry", daemon=True)
                worker.start()
                _worker = worker
            for row in rows:
                _pending.put_nowait(row)
    except (RuntimeError, Full):
        logger.warning("Optional observation queue unavailable")


@event.listens_for(Session, "after_transaction_end")
def _discard_uncommitted(db, transaction) -> None:
    if transaction.parent is None:
        db.info.pop(_KEY, None)


def drain_observations() -> None:
    _pending.join()


def read_signals(db: Session, query) -> list:
    if not enabled(db):
        return []
    # The shard count can change. Apply the original workspace/user filters
    # to all existing files, including the unnumbered pre-sharding store.
    primary = _path(0)
    prefix = primary.stem + "."
    shards = {0}
    try:
        paths = list(primary.parent.iterdir())
    except OSError:
        logger.warning("Could not enumerate telemetry shards", exc_info=True)
        paths = []
    for path in paths:
        if path.suffix == ".db" and path.stem.startswith(prefix):
            number = path.stem[len(prefix):]
            if len(number) <= 20 and number.isdecimal() and path == _path(int(number)):
                shards.add(int(number))
    rows = []
    for shard in sorted(shards):
        try:
            with Session(telemetry_engine(shard)) as reader:
                rows.extend(reader.scalars(query))
        except Exception:
            logger.warning("Optional signal history unavailable", exc_info=True)
    return rows
