from sqlalchemy import create_engine, event, text
from sqlalchemy.orm import Session
import pytest

from app.core.database_routing import bind_workspace_writer_scope, install_postgres_writer_order


@pytest.fixture
def scoped_engine():
    engine = create_engine('sqlite://')
    calls = []

    @event.listens_for(engine, 'connect')
    def configure(connection, _record):
        connection.create_function('pg_advisory_xact_lock', 1,
                                   lambda key: calls.append(('exclusive', key)) or 0)
        connection.create_function('pg_advisory_xact_lock_shared', 1,
                                   lambda key: calls.append(('shared', key)) or 0)

    install_postgres_writer_order(engine)
    with engine.begin() as connection:
        connection.execute(text('CREATE TABLE items(id INTEGER PRIMARY KEY)'))
    try:
        yield engine, calls
    finally:
        engine.dispose()


def test_scope_does_not_checkout_early_or_gate_reads(scoped_engine):
    engine, calls = scoped_engine
    with Session(engine) as db:
        bind_workspace_writer_scope(db, 'workspace-a')
        assert not db.in_transaction()
        db.execute(text('SELECT 1'))
        assert calls == []
        db.execute(text('INSERT INTO items VALUES(1)'))
        db.execute(text('UPDATE items SET id=2 WHERE id=1'))
        assert [mode for mode, _ in calls] == ['shared', 'exclusive']
        assert calls[0][1] > 0 and calls[1][1] < 0


def test_scope_survives_commit_but_does_not_leak_to_another_session(scoped_engine):
    engine, calls = scoped_engine
    with Session(engine) as db:
        bind_workspace_writer_scope(db, 'workspace-a')
        db.execute(text('INSERT INTO items VALUES(1)'))
        db.commit()
        db.execute(text('INSERT INTO items VALUES(2)'))
        db.commit()
        assert calls[:2] == calls[2:4]
    with Session(engine) as db:
        db.execute(text('INSERT INTO items VALUES(3)'))
        assert calls[-1] == ('exclusive', 684728190123)
        assert len(calls) == 5


def test_a_read_started_before_authorization_can_be_scoped(scoped_engine):
    engine, calls = scoped_engine
    with Session(engine) as db:
        db.execute(text('SELECT 1'))
        bind_workspace_writer_scope(db, 'workspace-a')
        db.execute(text('INSERT INTO items VALUES(1)'))
        assert calls[0][0] == 'shared'


def test_savepoint_rollback_reacquires_scope_without_allowing_scope_switch(scoped_engine):
    engine, calls = scoped_engine
    with Session(engine) as db:
        bind_workspace_writer_scope(db, 'workspace-a')
        savepoint = db.begin_nested()
        db.execute(text('INSERT INTO items VALUES(1)'))
        savepoint.rollback()
        with pytest.raises(RuntimeError, match='changing workspaces'):
            bind_workspace_writer_scope(db, 'workspace-b')
        db.execute(text('INSERT INTO items VALUES(2)'))
        assert calls[:2] == calls[2:4]
        db.commit()
        bind_workspace_writer_scope(db, 'workspace-b')
        db.execute(text('INSERT INTO items VALUES(3)'))
        assert calls[-1][1] != calls[1][1]


def test_already_global_transaction_remains_global_until_commit(scoped_engine):
    engine, calls = scoped_engine
    with Session(engine) as db:
        db.execute(text('INSERT INTO items VALUES(1)'))
        bind_workspace_writer_scope(db, 'workspace-a')
        db.execute(text('INSERT INTO items VALUES(2)'))
        assert calls == [('exclusive', 684728190123)]
        db.commit()
        db.execute(text('INSERT INTO items VALUES(3)'))
        assert calls[-2][0] == 'shared'
