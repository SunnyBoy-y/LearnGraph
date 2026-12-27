"""Exercise startup rollback against real SQLite files without full snapshots."""
from __future__ import annotations

import os
from pathlib import Path
import sqlite3
import subprocess
import sys

import pytest

from app.core import database


def schema(connection):
    return connection.execute(
        "SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name"
    ).fetchall()


@pytest.fixture
def pending_database(monkeypatch, tmp_path):
    monkeypatch.setattr(database.settings, "sqlite_migration_backup_enabled", False)
    monkeypatch.setattr(database.settings, "sqlite_migration_backup_dir", str(tmp_path / "migration-backups"))
    database.init_database()
    path = Path(str(database.engine.url.database))
    with sqlite3.connect(path) as connection:
        connection.execute("CREATE TABLE migration_atomicity_data(id INTEGER PRIMARY KEY,value TEXT)")
        connection.execute("INSERT INTO migration_atomicity_data VALUES(1,'original')")
        connection.execute("DROP TABLE advisory_locks")
        connection.execute("DELETE FROM schema_revisions WHERE revision='v1.8.0'")
    with sqlite3.connect(path) as connection:
        before = schema(connection)
    try:
        yield path, before
    finally:
        with sqlite3.connect(path) as connection:
            connection.execute("DROP TABLE IF EXISTS migration_atomicity_data")
            connection.execute("DROP TABLE IF EXISTS migration_atomicity_partial")
        database.init_database()


def assert_original_database(path, before):
    with sqlite3.connect(path) as connection:
        assert schema(connection) == before
        assert connection.execute("SELECT value FROM migration_atomicity_data").fetchall() == [("original",)]
        assert connection.execute("SELECT revision FROM schema_revisions WHERE revision='v1.8.0'").fetchone() is None
        assert connection.execute("PRAGMA quick_check").fetchall() == [("ok",)]
    assert not list(database._sqlite_migration_backup_directory().glob("learngraph-*.db"))
    with database.engine.connect() as connection:
        assert connection.exec_driver_sql("PRAGMA foreign_keys").scalar_one() == 1


@pytest.mark.parametrize("failure", ["statement", "validation", "foreign_key", "interrupt"])
def test_failed_startup_rolls_back_schema_rows_and_revision_ledger(pending_database, monkeypatch, failure):
    path, before = pending_database
    original_apply = database._apply_sqlite_additive_migrations
    original_verify = database._verify_sqlite_metadata_shape

    def apply_and_fail(connection):
        original_apply(connection)
        connection.exec_driver_sql("CREATE TABLE migration_atomicity_partial(value INTEGER REFERENCES migration_atomicity_data(id))")
        connection.exec_driver_sql("UPDATE migration_atomicity_data SET value='uncommitted'")
        if failure == "foreign_key":
            connection.exec_driver_sql("INSERT INTO migration_atomicity_partial VALUES(999)")
        if failure == "statement":
            connection.exec_driver_sql("INSERT INTO migration_atomicity_missing_table VALUES(1)")
        if failure == "interrupt":
            raise KeyboardInterrupt("injected migration interruption")

    def verify_and_fail(connection=None):
        original_verify(connection)
        if failure == "validation":
            raise RuntimeError("injected metadata validation failure")

    # Restore hooks before fixture teardown retries the migration.
    with monkeypatch.context() as patch:
        patch.setattr(database, "_apply_sqlite_additive_migrations", apply_and_fail)
        patch.setattr(database, "_verify_sqlite_metadata_shape", verify_and_fail)
        message = {"statement": "migration_atomicity_missing_table",
                   "validation": "injected metadata validation failure",
                   "foreign_key": "foreign key validation failed",
                   "interrupt": "injected migration interruption"}[failure]
        with pytest.raises((Exception, KeyboardInterrupt), match=message):
            database.init_database()
    assert_original_database(path, before)
    database.init_database()
    assert database.describe_pending_sqlite_migrations() == []


def test_process_exit_during_migration_preserves_original_database(pending_database):
    path, before = pending_database
    script = """
import os
from app.core import database
original = database._apply_sqlite_additive_migrations
def crash(connection):
    original(connection)
    connection.exec_driver_sql('CREATE TABLE migration_atomicity_partial(value TEXT)')
    connection.exec_driver_sql("UPDATE migration_atomicity_data SET value='uncommitted'")
    os._exit(73)
database._apply_sqlite_additive_migrations = crash
database.init_database()
"""
    result = subprocess.run(
        [sys.executable, "-c", script],
        cwd=Path(__file__).resolve().parents[2],
        env={**os.environ, "LEARNGRAPH_DATABASE_URL": f"sqlite:///{path.as_posix()}",
             "LEARNGRAPH_SQLITE_MIGRATION_BACKUP_ENABLED": "false"},
        capture_output=True, text=True, timeout=60,
    )
    assert result.returncode == 73, result.stderr
    assert_original_database(path, before)
    database.init_database()
    assert database.describe_pending_sqlite_migrations() == []
