from sqlalchemy import create_engine, inspect, text
from datetime import timedelta, timezone
from types import SimpleNamespace
from unittest.mock import Mock

from app.core.migrations import _sandbox_job_worker_leases


def test_worker_lease_migration_is_additive_and_idempotent():
    engine = create_engine("sqlite:///:memory:")
    try:
        with engine.begin() as connection:
            connection.exec_driver_sql("CREATE TABLE sandbox_jobs (id VARCHAR(36) PRIMARY KEY, status VARCHAR(32))")
            connection.exec_driver_sql("INSERT INTO sandbox_jobs VALUES ('old-job', 'RUNNING')")
            _sandbox_job_worker_leases(connection)
            _sandbox_job_worker_leases(connection)
            columns = {column["name"] for column in inspect(connection).get_columns("sandbox_jobs")}
            assert {"claim_token", "worker_lease_until"} <= columns
            row = connection.execute(text("SELECT * FROM sandbox_jobs")).mappings().one()
            assert row["id"] == "old-job" and row["status"] == "RUNNING"
            assert row["claim_token"] is None and row["worker_lease_until"] is None
    finally:
        engine.dispose()


def test_live_worker_lease_keeps_its_database_timezone_offset():
    from app.domain.models import utc_now
    from app.services.managed_agent_session import SessionControl

    control = SessionControl.__new__(SessionControl)
    control.db, control.last_poll, control.halted = Mock(), 0, None
    control.claim_token, control.version, control.interactive = "worker", 1, False
    control.task = SimpleNamespace(status="RUNNING", spec_json={})
    control.job = SimpleNamespace(claim_token="worker", cancel_requested=False,
        worker_lease_until=(utc_now() + timedelta(minutes=1)).astimezone(timezone(timedelta(hours=-8))))
    control.check(force=True)
    assert control.halted is None
