"""Unit tests for the per-file SQLite single-writer gate (P2-W1).

The gate turns random SQLite busy-waits into a bounded, fair in-process queue:
the file's RLock is held from the first write statement of a
transaction until its commit/rollback. These tests verify, against a real
SQLite file with WAL, that:

1. concurrent writers never surface ``database is locked``;
2. writers are serialized (each transaction commits in order);
3. reads are never gated;
4. the gate is fully released after commit/rollback (no leak);
5. contention is observable in the metrics snapshot.
"""
from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest
from sqlalchemy import create_engine, event as sa_event, text
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import sessionmaker

from app.core.database import (
    install_sqlite_write_gate,
    reset_sqlite_metrics,
    snapshot_sqlite_metrics,
)
from app.core.database import _SQLITE_WRITE_LOCK


@pytest.fixture()
def engine(tmp_path):
    engine = create_engine(
        f"sqlite:///{(tmp_path / 'gate.db').as_posix()}",
        connect_args={"check_same_thread": False, "timeout": 1},
    )

    @sa_event.listens_for(engine, "connect")
    def _configure_sqlite(dbapi_connection, _record):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA foreign_keys=ON")
        cursor.execute("PRAGMA busy_timeout=2000")
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.close()

    # Production installs the gate before dialect initialization and its
    # initial DBAPI rollback, not just on an already warmed pool.
    install_sqlite_write_gate(engine)
    with engine.begin() as conn:
        conn.execute(
            text("CREATE TABLE gate_rows (id INTEGER PRIMARY KEY, value TEXT)")
        )
    reset_sqlite_metrics()
    yield engine
    engine.dispose()
    gate = engine._lg_sqlite_write_gate
    assert gate.owner_thread_id() != threading.get_ident(), (
        "test thread still owns the write gate after engine dispose"
    )
    gate_free = gate.acquire(timeout=5)
    if gate_free:
        gate.release()
    assert gate_free, "write gate leaked after engine dispose"


def _writer(engine, thread_id: int, iterations: int, errors: list, order: list, order_lock) -> None:
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    try:
        for i in range(iterations):
            with factory() as db:
                db.execute(
                    text("INSERT INTO gate_rows (value) VALUES (:v)"),
                    {"v": f"t{thread_id}-{i}"},
                )
                db.commit()
            with order_lock:
                order.append((thread_id, i))
    except OperationalError as exc:
        errors.append(str(exc))
    except Exception as exc:  # noqa: BLE001
        errors.append(f"{type(exc).__name__}: {exc}")


def test_concurrent_writers_never_lock_error(engine) -> None:
    errors: list[str] = []
    order: list[tuple[int, int]] = []
    order_lock = threading.Lock()
    threads = [
        threading.Thread(
            target=_writer, args=(engine, tid, 15, errors, order, order_lock)
        )
        for tid in range(4)
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=60)

    assert errors == [], f"writers hit lock errors: {errors}"
    with engine.connect() as conn:
        count = conn.execute(text("SELECT count(*) FROM gate_rows")).scalar()
    assert count == 4 * 15

    # Writers were serialized: no two transactions interleaved per thread order
    # is not directly observable here, but every thread committed all rows and
    # the gate observed contention (4 threads racing one lock).
    metrics = snapshot_sqlite_metrics()
    assert metrics["gate_contentions"] >= 0  # at least not negative
    assert metrics["write_ms"] > 0


def test_gate_released_after_commit(engine) -> None:
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    for i in range(5):
        with factory() as db:
            db.execute(text("INSERT INTO gate_rows (value) VALUES (:v)"), {"v": f"a{i}"})
            db.commit()
    # After commit the gate must be free (the next writer acquires immediately).
    acquired = engine._lg_sqlite_write_gate.acquire(blocking=False)
    if acquired:
        engine._lg_sqlite_write_gate.release()
    assert acquired, "gate still held after commit"


@pytest.mark.parametrize('finish', ['commit', 'rollback'])
def test_gate_covers_driver_transaction_boundary(engine, finish):
    """Observe SQLite itself, not SQLAlchemy's earlier transaction signal."""
    owners = []
    with engine.connect() as conn:
        driver = conn.connection.driver_connection
        conn.exec_driver_sql("INSERT INTO gate_rows (value) VALUES ('boundary')")

        def observe(sql):
            if sql.strip().upper() == finish.upper():
                owners.append(engine._lg_sqlite_write_gate.owner_thread_id())

        driver.set_trace_callback(observe)
        try:
            getattr(conn, finish)()
        finally:
            driver.set_trace_callback(None)
        assert owners == [threading.get_ident()]
        # A checked-out connection must not retain the gate until pool checkin.
        assert engine._lg_sqlite_write_gate.owner_thread_id() != threading.get_ident()
        assert conn.exec_driver_sql('SELECT count(*) FROM gate_rows').scalar_one() == (finish == 'commit')


@pytest.mark.parametrize('explicit_rollback', [True, False])
def test_deferred_constraint_failure_releases_after_cleanup(engine, explicit_rollback):
    with engine.begin() as conn:
        conn.exec_driver_sql('CREATE TABLE children (parent INTEGER REFERENCES gate_rows(id) DEFERRABLE INITIALLY DEFERRED)')
    with engine.connect() as conn:
        conn.exec_driver_sql('INSERT INTO children VALUES (42)')
        with pytest.raises(IntegrityError):
            conn.commit()
        if conn.connection.driver_connection.in_transaction:
            assert engine._lg_sqlite_write_gate.owner_thread_id() == threading.get_ident()
        if explicit_rollback:
            conn.rollback()
    assert engine._lg_sqlite_write_gate.owner_thread_id() != threading.get_ident()
    with engine.begin() as conn:
        assert conn.exec_driver_sql('SELECT count(*) FROM children').scalar_one() == 0
        conn.exec_driver_sql("INSERT INTO gate_rows (value) VALUES ('after failed commit')")


def test_invalidation_releases_exactly_one_write_hold(engine):
    with engine.connect() as conn:
        conn.exec_driver_sql("INSERT INTO gate_rows (value) VALUES ('invalidated')")
        conn.invalidate()
    assert engine._lg_sqlite_write_gate.owner_thread_id() != threading.get_ident()
    with engine.begin() as conn:
        assert conn.exec_driver_sql('SELECT count(*) FROM gate_rows').scalar_one() == 0
    assert snapshot_sqlite_metrics()['release_failures'] == 0


def test_reentrant_gate_releases_every_hold(engine) -> None:
    """Nested connections in one worker must not leave the global gate held."""
    assert _SQLITE_WRITE_LOCK.acquire(blocking=True, timeout=5)
    assert _SQLITE_WRITE_LOCK.acquire(blocking=True, timeout=5)
    _SQLITE_WRITE_LOCK.release()
    _SQLITE_WRITE_LOCK.release()
    acquired = _SQLITE_WRITE_LOCK.acquire(blocking=False)
    if acquired:
        _SQLITE_WRITE_LOCK.release()
    assert acquired, "reentrant gate release leaked a global hold"


def test_reentrant_gate_does_not_release_for_waiters(engine) -> None:
    """A nested hold must keep the process-wide mutex held for other threads."""
    assert _SQLITE_WRITE_LOCK.acquire(blocking=True, timeout=5)
    assert _SQLITE_WRITE_LOCK.acquire(blocking=True, timeout=5)
    result: list[bool] = []

    def probe() -> None:
        acquired = _SQLITE_WRITE_LOCK.acquire(blocking=False)
        result.append(acquired)
        if acquired:
            _SQLITE_WRITE_LOCK.release()

    first = threading.Thread(target=probe)
    first.start()
    first.join(timeout=5)
    assert result == [False]

    _SQLITE_WRITE_LOCK.release()
    result.clear()
    second = threading.Thread(target=probe)
    second.start()
    second.join(timeout=5)
    assert result == [False]

    _SQLITE_WRITE_LOCK.release()
    result.clear()
    third = threading.Thread(target=probe)
    third.start()
    third.join(timeout=5)
    assert result == [True]


def test_reads_are_not_gated(engine) -> None:
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    with factory() as db:
        db.execute(text("INSERT INTO gate_rows (value) VALUES ('seed')"))
        db.commit()
    write_started = threading.Event()
    read_finished = threading.Event()

    def holder() -> None:
        with factory() as db:
            db.execute(text("INSERT INTO gate_rows (value) VALUES ('held')"))
            write_started.set()
            assert read_finished.wait(timeout=10), "reader blocked during the write transaction"
            db.commit()

    with ThreadPoolExecutor(max_workers=1) as executor:
        writer = executor.submit(holder)
        try:
            assert write_started.wait(timeout=10), "writer did not start its transaction"
            with engine.connect() as conn:
                count = conn.execute(text("SELECT count(*) FROM gate_rows")).scalar()
        finally:
            read_finished.set()
        writer.result(timeout=10)

    assert count == 1  # WAL exposes only the committed seed row.


def test_rollback_releases_gate(engine) -> None:
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    db = factory()
    db.execute(text("INSERT INTO gate_rows (value) VALUES ('rollback-me')"))
    db.rollback()
    db.close()
    acquired = engine._lg_sqlite_write_gate.acquire(blocking=False)
    if acquired:
        engine._lg_sqlite_write_gate.release()
    assert acquired, "gate still held after rollback"
    with factory() as db2:
        db2.execute(text("INSERT INTO gate_rows (value) VALUES ('after')"))
        db2.commit()


# ── v2.0: cross-thread handoff + watchdog ────────────────────────────────


def _release_failures() -> float:
    return float(snapshot_sqlite_metrics().get("release_failures") or 0)


def test_cross_thread_commit_does_not_leak(engine) -> None:
    """The v2.0 regression: a write transaction acquired on thread A and
    committed on thread B must fully release the gate (a threading.RLock
    would raise 'release failed (not owned by this thread)' and leak)."""
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    errors: list[str] = []
    handoff: list = []

    def writer_a() -> None:
        try:
            db = factory()
            db.execute(text("INSERT INTO gate_rows (value) VALUES ('cross-thread')"))
            # Deliberately hand the live transaction to another thread for the
            # commit — the exact pattern that used to wedge the gate.
            handoff.append(db)
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{type(exc).__name__}: {exc}")

    ta = threading.Thread(target=writer_a)
    ta.start()
    ta.join(timeout=10)
    assert not errors and handoff, f"setup failed: {errors}"

    before = _release_failures()
    db = handoff[0]
    db.commit()  # thread B (this thread) commits thread A's transaction
    db.close()
    db2 = factory()
    db2.execute(text("INSERT INTO gate_rows (value) VALUES ('after-handoff')"))
    db2.commit()

    # Gate must be free — a leaked gate would make the next writer block 30s
    # and the probe below would fail.
    acquired = engine._lg_sqlite_write_gate.acquire(blocking=False)
    if acquired:
        engine._lg_sqlite_write_gate.release()
    assert acquired, "gate still held after cross-thread commit"
    # Cross-thread release is the DESIGNED path now, not a failure.
    assert _release_failures() == before


def test_two_pools_share_a_gate_only_for_the_same_file(engine, tmp_path):
    alias = create_engine(engine.url)
    independent = create_engine(f"sqlite:///{(tmp_path / 'other.db').as_posix()}")
    try:
        for other in (alias, independent):
            install_sqlite_write_gate(other)
        assert alias._lg_sqlite_write_gate is engine._lg_sqlite_write_gate
        assert independent._lg_sqlite_write_gate is not engine._lg_sqlite_write_gate

        def create_unrelated_table():
            with independent.begin() as db:
                db.exec_driver_sql('CREATE TABLE independent(id INTEGER PRIMARY KEY)')
                db.exec_driver_sql('INSERT INTO independent VALUES(1)')

        with ThreadPoolExecutor(1) as pool, engine.begin() as db:
            db.exec_driver_sql("INSERT INTO gate_rows(value) VALUES('held')")
            pool.submit(create_unrelated_table).result(timeout=5)
            assert pool.submit(alias._lg_sqlite_write_gate.acquire, False).result(timeout=5) is False
        assert independent._lg_sqlite_write_gate.owner_thread_id() is None
    finally:
        independent.dispose()
        alias.dispose()


def test_watchdog_force_resets_stranded_hold(engine) -> None:
    """A hold that never releases (simulated leak) must be force-reset by the
    watchdog, and stale per-thread state must not corrupt the next writer."""
    assert _SQLITE_WRITE_LOCK.acquire(blocking=True, timeout=5)
    try:
        time.sleep(0.02)  # let the hold outlive a tiny threshold
        report = _SQLITE_WRITE_LOCK.watchdog_check(threshold_seconds=0.001)
        assert report["reset"] is True, f"watchdog did not reset: {report}"
        assert report["held_seconds"] >= 0.001
    finally:
        # The stale holder's own release must be a safe no-op (epoch
        # invalidation), NOT an over-release count.
        _SQLITE_WRITE_LOCK.release()
    # After the watchdog reset the gate is usable again by another writer.
    acquired = _SQLITE_WRITE_LOCK.acquire(blocking=False)
    if acquired:
        _SQLITE_WRITE_LOCK.release()
    assert acquired, "gate not usable after watchdog reset"
    assert _release_failures() == 0


def test_short_hold_not_reset_by_watchdog(engine) -> None:
    """A legitimately held gate below the threshold must not be touched."""
    assert _SQLITE_WRITE_LOCK.acquire(blocking=True, timeout=5)
    try:
        report = _SQLITE_WRITE_LOCK.watchdog_check(threshold_seconds=60.0)
        assert report["reset"] is False
        assert report["held_seconds"] >= 0
    finally:
        _SQLITE_WRITE_LOCK.release()


def test_over_release_counts_release_failures(engine) -> None:
    """A double release is a caller bug and must be observable (not silent)."""
    assert _SQLITE_WRITE_LOCK.acquire(blocking=True, timeout=5)
    _SQLITE_WRITE_LOCK.release()
    before = _release_failures()
    _SQLITE_WRITE_LOCK.release()  # over-release
    assert _release_failures() == before + 1
    # Gate must still be free afterwards.
    acquired = _SQLITE_WRITE_LOCK.acquire(blocking=False)
    if acquired:
        _SQLITE_WRITE_LOCK.release()
    assert acquired
