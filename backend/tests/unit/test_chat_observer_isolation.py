import sqlite3

import pytest
from sqlalchemy import create_engine, event, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.core.database import Base, install_sqlite_write_gate
from app.domain.models import Tenant
from app.domain.rsi_models import BehavioralSignal
from app.services.rsi_observer import observe_chat_turn_signal


@pytest.mark.parametrize("explicit_transaction", [False, True])
def test_observer_failure_preserves_caller_transaction(explicit_transaction):
    engine = create_engine("sqlite://")
    install_sqlite_write_gate(engine)
    Base.metadata.create_all(engine)

    def fail_observer(conn, cursor, statement, parameters, context, executemany):
        if statement.startswith("INSERT INTO rsi_behavioral_signals"):
            raise OperationalError(statement, parameters, Exception("database is locked"))

    event.listen(engine, "before_cursor_execute", fail_observer)
    try:
        with Session(engine) as db:
            def observe():
                db.add(Tenant(id="pending-turn", name="Pending user transaction"))
                observe_chat_turn_signal(
                    db, workspace_id="w1", user_id="u1", session_id="s1",
                    user_message="hello",
                )
                assert db.is_active
                assert db.scalar(select(Tenant.name)) == "Pending user transaction"
                assert db.scalar(select(BehavioralSignal)) is None

            if explicit_transaction:
                with db.begin():
                    observe()
            else:
                observe()
                db.commit()
        with Session(engine) as db:
            assert db.get(Tenant, "pending-turn") is not None
    finally:
        engine.dispose()


def test_real_sqlite_writer_lock_does_not_break_chat_reads(tmp_path):
    path = tmp_path / "chat.db"
    engine = create_engine(f"sqlite:///{path}", connect_args={"timeout": 0.01})
    install_sqlite_write_gate(engine)
    Base.metadata.create_all(engine)
    writer = sqlite3.connect(path)
    try:
        with Session(engine) as db:
            db.add(Tenant(id="history", name="Existing chat history"))
            db.commit()
            writer.execute("BEGIN IMMEDIATE")
            result = observe_chat_turn_signal(
                db, workspace_id="w1", user_id="u1", session_id="s1",
                user_message="hello",
            )
            assert result is None
            assert db.is_active
            assert db.scalar(select(Tenant.name)) == "Existing chat history"
            db.commit()
    finally:
        writer.rollback()
        writer.close()
        engine.dispose()


def test_successful_observation_remains_owned_by_caller_transaction():
    engine = create_engine("sqlite://")
    install_sqlite_write_gate(engine)
    Base.metadata.create_all(engine)
    try:
        with Session(engine) as db:
            result = observe_chat_turn_signal(
                db, workspace_id="w1", user_id="u1", session_id="s1",
                user_message="hello",
            )
            assert result is not None
            assert db.scalar(select(BehavioralSignal.id)) == result.id
            db.rollback()
        with Session(engine) as db:
            assert db.scalar(select(BehavioralSignal)) is None
    finally:
        engine.dispose()
