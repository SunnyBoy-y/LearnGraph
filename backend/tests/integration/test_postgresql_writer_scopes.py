"""Real PostgreSQL lock boundaries, using only the owned integration fixture."""
from concurrent.futures import ThreadPoolExecutor
from queue import Queue
import time
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.core.database_routing import bind_workspace_writer_scope, install_postgres_writer_order, postgres_engine
from test_chat_goal_postgresql import owned_postgres  # noqa: F401 -- shared owned Docker fixture

pytestmark = pytest.mark.integration


@pytest.fixture
def writer_database(owned_postgres):
    admin = postgres_engine(owned_postgres)
    schema = 'writer_scopes_' + uuid4().hex
    with admin.begin() as connection:
        connection.exec_driver_sql(f'CREATE SCHEMA "{schema}"')
    url = admin.url.update_query_dict({'options': f'-csearch_path={schema},public -cstatement_timeout=10000'})
    engine = postgres_engine(url.render_as_string(hide_password=False))
    install_postgres_writer_order(engine)
    try:
        with engine.begin() as connection:
            connection.execute(text('CREATE TABLE writer_probe(id integer PRIMARY KEY, workspace text, position integer, UNIQUE(workspace, position))'))
        yield engine, admin
    finally:
        engine.dispose()
        with admin.begin() as connection:
            connection.exec_driver_sql(f'DROP SCHEMA "{schema}" CASCADE')
        admin.dispose()


def append(db, identifier, workspace):
    db.execute(text('INSERT INTO writer_probe(id, workspace, position) '
                    'SELECT :id, :workspace, COALESCE(MAX(position), 0) + 1 '
                    'FROM writer_probe WHERE workspace = :workspace'),
               {'id': identifier, 'workspace': workspace})


@pytest.mark.parametrize(('first_scope', 'second_scope', 'must_wait'), [
    ('workspace-a', 'workspace-b', False),
    ('workspace-a', 'workspace-a', True),
    (None, 'workspace-b', True),
    ('workspace-a', None, True),
    (None, None, True),
])
def test_workspace_writers_and_global_barrier(writer_database, first_scope, second_scope, must_wait):
    engine, admin = writer_database
    holder = Session(engine)
    pid_queue = Queue()

    def other_writer():
        with Session(engine) as db:
            if second_scope:
                bind_workspace_writer_scope(db, second_scope)
            pid_queue.put(db.execute(text('SELECT pg_backend_pid()')).scalar_one())
            append(db, 2, second_scope or 'global')
            db.commit()

    with ThreadPoolExecutor(max_workers=1) as executor:
        future = None
        try:
            if first_scope:
                bind_workspace_writer_scope(holder, first_scope)
            append(holder, 1, first_scope or 'global')
            future = executor.submit(other_writer)
            pid = pid_queue.get(timeout=10)
            if must_wait:
                # Observe the actual server lock wait rather than depending on
                # a scheduler sleep to infer that the other thread started.
                deadline = time.monotonic() + 5
                waiting = False
                while time.monotonic() < deadline and not future.done():
                    with admin.connect() as observer:
                        waiting = observer.execute(text("SELECT wait_event = 'advisory' FROM pg_stat_activity WHERE pid = :pid"), {'pid': pid}).scalar_one()
                    if waiting:
                        break
                    time.sleep(.02)
                assert waiting, 'The required transaction-order barrier was not held'
                assert not future.done()
            else:
                future.result(timeout=5)
            holder.commit()
            future.result(timeout=10)
            with engine.connect() as connection:
                rows = connection.execute(text('SELECT workspace, position FROM writer_probe ORDER BY id')).all()
            assert len(rows) == 2
            assert rows[0][1] == 1
            assert rows[1][1] == (2 if first_scope == second_scope else 1)
        finally:
            holder.rollback()
            holder.close()
            if future is not None:
                future.result(timeout=12)
