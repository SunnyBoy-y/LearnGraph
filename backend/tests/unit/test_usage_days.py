from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from threading import Barrier

import pytest
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import Session

from app.core.usage_days import install_usage_days, usage_days_installed
from app.domain.models import UsageEvent
from app.services.usage import UsageService


@pytest.fixture
def ledger(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'ledger.sqlite'}")
    UsageEvent.__table__.create(engine)
    with Session(engine) as db:
        db.add_all(UsageEvent(id=str(day), workspace_id="w", created_at=datetime(2026, 1, day),
            provider_id="local_mock", model_id="m", feature="chat", currency="USD",
            cost_status="priced", cost_amount=str(day), idempotency_key=f"key-{day}",
            pricing_snapshot={"cost_components": {"input": str(day)}}) for day in range(1, 4))
        db.commit()
    with engine.begin() as conn:
        install_usage_days(conn)
        assert usage_days_installed(conn)
        conn.exec_driver_sql("CREATE TABLE unrelated (n INTEGER)")
    queries = []

    @event.listens_for(engine, "before_cursor_execute")
    def capture(conn, cursor, statement, parameters, *args):
        if "lg_usage_rollup" in statement:
            queries.append(parameters)

    try:
        yield engine, queries
    finally:
        engine.dispose()


def test_concurrent_reads_share_only_committed_days(ledger):
    engine, queries = ledger
    barrier = Barrier(4)

    def read(_):
        with Session(engine) as db:
            db.connection()
            barrier.wait(timeout=10)
            return UsageService(db, "w").summary()

    with ThreadPoolExecutor(max_workers=4) as pool:
        assert [r.cost_components for r in pool.map(read, range(4))] == [{"input": "6"}] * 4
    assert len(queries) == 1
    with Session(engine) as db:
        service = UsageService(db, "w")
        with engine.begin() as conn:
            conn.exec_driver_sql("INSERT INTO unrelated VALUES (1)")
        assert service.summary().cost_amount == "6"
        assert len(queries) == 1
        with engine.begin() as conn:
            conn.exec_driver_sql("UPDATE usage_events SET cost_amount='20' WHERE id='2'")
        assert service.summary().cost_amount == "24"
        assert len(queries) == 2 and "2026-01-02" in queries[-1] and "2026-01-01" not in queries[-1]
        db.connection().exec_driver_sql("DELETE FROM usage_events WHERE id='2'")
        assert service.summary().cost_amount == "4"
        db.rollback()
        assert service.summary().cost_amount == "24"
        assert len(queries) == 3
        with engine.begin() as conn:
            conn.exec_driver_sql("UPDATE usage_events SET workspace_id='x', created_at='2026-02-01' WHERE id='2'")
        assert service.summary().cost_amount == "4"
        assert UsageService(db, "x").summary().cost_amount == "20"
        with engine.begin() as conn:
            conn.exec_driver_sql("DELETE FROM usage_events WHERE id='1'")
        assert service.summary().cost_components == {"input": "3"}


def test_incremental_rollup_uses_time_index_and_skips_unchanged_middle_day(ledger):
    from app.services.usage_aggregation import _changed_days

    engine, _ = ledger
    with engine.begin() as conn:
        conn.exec_driver_sql("CREATE INDEX ix_usage_native_scope ON usage_events(workspace_id,currency,record_stage,created_at)")
        conn.exec_driver_sql("UPDATE usage_events SET created_at='2026-01-01 00:00:00' WHERE id='1'")
        query = select(UsageEvent.id).where(UsageEvent.workspace_id == "w", UsageEvent.currency == "USD",
            UsageEvent.record_stage != "released", _changed_days({"2026-01-01", "2026-01-03"}))
        sql = str(query.compile(engine, compile_kwargs={"literal_binds": True}))
        plan = conn.exec_driver_sql("EXPLAIN QUERY PLAN " + sql).all()
        assert any("ix_usage_workspace_currency_time" in row[-1] and "created_at>" in row[-1] for row in plan)
        assert set(conn.scalars(query)) == {"1", "3"}


def test_replace_and_trigger_repair_invalidate_previous_days(ledger):
    engine, queries = ledger
    with Session(engine) as db:
        service = UsageService(db, "w")
        assert service.summary().cost_amount == "6"
        with engine.begin() as conn:
            conn.exec_driver_sql("CREATE TEMP TABLE replacement AS SELECT * FROM usage_events WHERE id='1'")
            conn.exec_driver_sql("UPDATE replacement SET workspace_id='other', id='new'")
            conn.exec_driver_sql("INSERT OR REPLACE INTO usage_events SELECT * FROM replacement")
        assert service.summary().cost_amount == "5"
        with engine.begin() as conn:
            conn.exec_driver_sql("DROP TRIGGER _lg_usage_update")
            conn.exec_driver_sql("UPDATE usage_events SET cost_amount='8' WHERE id='2'")
        assert service.summary().cost_amount == "11"
        with engine.begin() as conn:
            install_usage_days(conn)
            install_usage_days(conn)
        assert service.summary().cost_amount == "11"
        assert len(queries) == 4
