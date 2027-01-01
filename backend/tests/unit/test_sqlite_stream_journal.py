from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest
from sqlalchemy import URL, create_engine, select
from sqlalchemy.orm import sessionmaker

from app.core.database import install_sqlite_write_gate
from app.domain.models import (Message, MessagePartRecord, MessageStreamEvent, MessageSubmission,
                               MessageVersion, ProviderResponseState, utc_now)
from app.services import chat_stream_recovery as recovery, stream_journal as journal


@pytest.fixture()
def factory(tmp_path, monkeypatch):
    yield from _factory(tmp_path, monkeypatch, fixed=False)


@pytest.fixture()
def fixed_factory(tmp_path, monkeypatch):
    yield from _factory(tmp_path, monkeypatch, fixed=True)


def _factory(tmp_path, monkeypatch, *, fixed):
    path = tmp_path / 'primary.db'
    url = URL.create('sqlite', database=str(path))
    engine = create_engine(url)
    install_sqlite_write_gate(engine)
    for model in (Message, MessageVersion, MessageStreamEvent, MessagePartRecord, MessageSubmission, ProviderResponseState):
        model.__table__.create(engine)
    if fixed:
        from app.core.sqlite_layout import convert
        from app.core.sqlite_shards import configure_engine

        engine.dispose()
        configure_engine(engine, path, *convert(path, lambda *_: None))
    factory = sessionmaker(engine, autoflush=False, expire_on_commit=False)
    monkeypatch.setattr('app.core.database.SessionLocal', factory)
    with factory() as db:
        # The payload trigger resolves the part's shard through its persisted owner.
        db.add(Message(id='m', workspace_id='w', session_id='s', role='assistant', status='streaming', content='',
                       parts=[{'id': 'p', 'type': 'text', 'status': 'pending', 'content': ''}]))
        db.flush()
        db.add(MessageVersion(id='v', workspace_id='w', message_id='m', version=1, status='streaming'))
        db.flush()
        db.add_all([
            MessagePartRecord(id='ack', workspace_id='w', message_version_id='v', ordinal=0,
                              part_type='acknowledgement', status='completed'),
            MessagePartRecord(id='p', workspace_id='w', message_version_id='v', ordinal=1,
                              part_type='text', status='pending'),
            MessageStreamEvent(id='start', workspace_id='w', session_id='s', message_id='m', message_version_id='v',
                               part_id='p', sequence=1, event_type='part.started' if fixed else 'answer.started'),
        ])
        db.commit()
    yield factory
    engine.dispose()


def delta(sequence=2, session='s'):
    return dict(workspace_id='w', session_id=session, message_id='m', message_version_id='v',
                id=f'event-{sequence}', created_at=utc_now(), part_id='p', event_type='part.delta', sequence=sequence,
                payload={'part': {'id': 'p', 'type': 'text', 'content_delta': 'sample'}})


@pytest.mark.parametrize('include_delta', [False, True])
def test_crashed_answer_writer_recovers_once_from_fixed_shard(fixed_factory, include_delta):
    code = '''
import os,sys
from app.core.database import SessionLocal
from app.services.stream_journal import start_answer, stage
from app.domain.models import utc_now
db = SessionLocal()
boundary = dict(workspace_id='w', session_id='s', message_id='m', message_version_id='v',
                part_id='p', id='boundary', created_at=utc_now(), sequence=2, event_type='answer.started',
                payload={'data': {'kind': 'final_answer'}, 'final_part_id': 'p'})
assert start_answer(db, 'start', boundary, '')
if sys.argv[1] == 'True':
    delta = dict(boundary, id='delta', sequence=3, event_type='part.delta',
                 payload={'part': {'type': 'text', 'id': 'p', 'content_delta': 'abc'}})
    assert stage(db, 'start', [boundary, delta], 'abc')
os._exit(73)
'''
    result = subprocess.run([sys.executable, '-B', '-c', code, str(include_delta)],
                            env={**os.environ, 'LEARNGRAPH_DATABASE_URL': str(fixed_factory.kw['bind'].url)},
                            cwd=Path(__file__).resolve().parents[2], timeout=60)
    assert result.returncode == 73
    assert recovery.mark_interrupted_message_streams().resumable == [('m', 'v')]
    assert recovery.mark_interrupted_message_streams().recovered == 0
    with fixed_factory() as db:
        message, part = db.get(Message, 'm'), db.get(MessagePartRecord, 'p')
        assert message.content == part.content == ('abc' if include_delta else '')
        assert message.status == part.status == db.get(MessageVersion, 'v').status == 'interrupted'
        assert message.parts[0]['data']['kind'] == part.data['kind'] == 'final_answer'
        events = db.scalars(select(MessageStreamEvent).order_by(MessageStreamEvent.sequence)).all()
        assert [item.id for item in events[:-1]] == ['start', 'boundary'] + (['delta'] if include_delta else [])
        assert events[-1].event_type == 'message.interrupted'
        assert [item.sequence for item in events] == list(range(1, len(events) + 1))
        assert journal.read_tail(db, 'w', 's', 'm', 'v') is None


def test_mismatched_answer_boundary_preserved_until_repaired(fixed_factory):
    import json
    import sqlite3
    from contextlib import closing

    with fixed_factory() as db:
        boundary = dict(delta(), event_type='answer.started', payload={'data': {'kind': 'final_answer'}, 'final_part_id': 'p'})
        tail = journal.start_answer(db, 'start', boundary, '')
        with closing(sqlite3.connect(tail.path)) as shard:
            original = shard.execute('SELECT body FROM live_text').fetchone()[0]
            frame = json.loads(original)
            frame[1][0]['payload']['final_part_id'] = 'another-part'
            shard.execute('UPDATE live_text SET body=?', (json.dumps(frame).encode(),))
            shard.commit()
            assert journal.live_tail(db, *tail.key) is None
            result = recovery.mark_interrupted_message_streams()
            assert (result.deferred, result.recovered) == (1, 0)
            assert db.get(MessageVersion, 'v').status == 'streaming'
            assert shard.execute('UPDATE live_text SET body=?', (original,)).rowcount == 1
            shard.commit()
    assert recovery.mark_interrupted_message_streams().resumable == [('m', 'v')]


def test_process_exit_between_shard_and_primary_commit(factory, monkeypatch):
    # The worker never touches the application DB. Terminate without stack
    # unwinding so no final flush, atexit handler or fallback can help it.
    url = str(factory.kw['bind'].url)
    code = '''
import os,sys
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from app.services.stream_journal import stage
from app.domain.models import utc_now
db = Session(create_engine(sys.argv[1]))
item = dict(id='event-2', workspace_id='w', session_id='s', message_id='m', message_version_id='v',
            sequence=2, created_at=utc_now(), event_type='part.delta', part_id='p',
            payload={'part': {'id': 'p', 'type': 'text', 'content_delta': 'sample'}})
assert stage(db, 'start', [item], 'sample') is not None
os._exit(73)
'''
    result = subprocess.run([sys.executable, '-B', '-c', code, url], cwd=Path(__file__).resolve().parents[2],
                            env={**os.environ, 'LEARNGRAPH_DATABASE_URL': url}, timeout=60)
    assert result.returncode == 73
    with factory() as db:
        assert db.get(Message, 'm').content == ''
        orphan = db.get(Message, 'm')
        recovery._terminalize_orphaned_message(db, orphan, recovery.InterruptedStreamRecovery())
        db.rollback()
        assert db.get(Message, 'm').content == ''
        assert journal.read_tail(db, 'w', 's', 'm', 'v') is not None
    monkeypatch.setattr(journal.get_settings(), 'sqlite_stream_journals', False)
    assert recovery.mark_interrupted_message_streams().resumable == [('m', 'v')]
    assert recovery.mark_interrupted_message_streams().recovered == 0
    with factory() as db:
        assert db.get(Message, 'm').content == db.get(MessagePartRecord, 'p').content == 'sample'
        assert db.get(Message, 'm').parts[0]['status'] == 'interrupted'
        assert journal.read_tail(db, 'w', 's', 'm', 'v') is None
        events = db.scalars(select(MessageStreamEvent).order_by(MessageStreamEvent.sequence)).all()
        assert [(e.sequence, e.event_type) for e in events] == [(1, 'answer.started'), (2, 'part.delta'),
                                                               (3, 'message.interrupted')]


def test_stale_primary_and_cleanup_generation_fence(factory):
    with factory() as db:
        old = journal.stage(db, 'start', [delta()], 'sample')
        new = journal.stage(db, 'start', [delta(), delta(3)], 'samplesample')
        old.remove()
        assert journal.live_tail(db, *new.key) == new
        assert journal.stage(db, 'start', [delta()], 'stale') is None
        assert journal.stage(db, 'start', [delta(4)], 'x' * (journal.MAX_BYTES + 1)) is None
        db.add(MessageStreamEvent(**delta()))
        db.get(Message, 'm').content = 'committed'
        db.commit()
        assert journal.live_tail(db, *new.key) is None
        journal.reap_finished(db)
        assert journal.read_tail(db, *new.key) == new
    recovery.mark_interrupted_message_streams()
    with factory() as db:
        assert db.get(Message, 'm').content == 'committed'
        assert journal.read_tail(db, *new.key) is None


def test_four_real_journals_make_progress_while_primary_writer_held(factory):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    from app.core.database import snapshot_sqlite_metrics, sqlite_pressure_counters

    with factory() as db:
        sessions = {journal.shard_path(db, 'w', str(i)): str(i) for i in range(100)}
        assert len(sessions) == journal.SHARDS
        ready = Barrier(journal.SHARDS, timeout=10)

        def write(sid):
            with factory() as session:
                tail = journal.stage(session, 'start', [delta(session=sid)], 'sample')
                with journal._engine(tail.path).begin() as other:
                    other.exec_driver_sql('BEGIN IMMEDIATE')
                    ready.wait()
                    assert other.exec_driver_sql('PRAGMA synchronous').scalar_one() == 2
                    assert other.exec_driver_sql('PRAGMA journal_mode').scalar_one() == 'wal'
                return tail.path

        with ThreadPoolExecutor(max_workers=journal.SHARDS) as pool:
            db.connection().exec_driver_sql('BEGIN IMMEDIATE')
            try:
                pressure = sqlite_pressure_counters()
                writes = snapshot_sqlite_metrics().get('journal_write_transactions', 0)
                assert set(pool.map(write, sessions.values(), timeout=20)) == set(sessions)
                assert sqlite_pressure_counters() == pressure
                assert snapshot_sqlite_metrics()['journal_write_transactions'] - writes == 2 * journal.SHARDS
            finally:
                db.rollback()


def test_unreadable_checkpoint_is_not_terminalized_or_reaped(factory):
    import sqlite3
    from contextlib import closing

    with factory() as db:
        tail = journal.stage(db, 'start', [delta()], 'sample')
        with closing(sqlite3.connect(tail.path)) as shard:
            body = shard.execute('SELECT body FROM live_text').fetchone()[0]
            shard.execute('UPDATE live_text SET body=?', (b'broken',))
            shard.commit()
            assert journal.live_tail(db, *tail.key) is None
            result = recovery.mark_interrupted_message_streams()
            assert (result.recovered, result.deferred, result.resumable) == (0, 1, [])
            assert db.get(MessageVersion, 'v').status == 'streaming'
            assert shard.execute('UPDATE live_text SET body=?', (body,)).rowcount == 1
            shard.commit()
    assert recovery.mark_interrupted_message_streams().recovered == 1
    with factory() as db:
        assert db.get(Message, 'm').content == 'sample'
        assert journal.read_tail(db, *tail.key) is None


@pytest.mark.parametrize('intervening', ['commit', 'rollback', 'flush'])
def test_intervening_unit_of_work_never_loses_or_duplicates_a_published_cursor(factory, intervening):
    from app.services.chat import ChatService

    with factory() as db:
        service = ChatService(db, 'w', 'actor', None)
        first, second = delta(), delta(3)
        tail = journal.stage(db, 'start', [first], 'sample')
        service._live_tail = tail
        db.add(MessageStreamEvent(**first))
        getattr(db, intervening)()
        db.add(MessageStreamEvent(**second))
        service._pending_event_snapshots = [first, second]
        service._commit_pending_stream_events()
    with factory() as db:
        assert journal.read_tail(db, *tail.key) is None
        assert db.scalars(select(MessageStreamEvent.id).order_by(MessageStreamEvent.sequence)).all() == [
            'start', 'event-2', 'event-3',
        ]


def test_busy_shard_has_a_bounded_fallback_and_keeps_the_last_good_frame(factory):
    from concurrent.futures import ThreadPoolExecutor
    from app.core.database import snapshot_sqlite_metrics, sqlite_pressure_counters

    with factory() as db, ThreadPoolExecutor(1) as pool:
        first = journal.stage(db, 'start', [delta()], 'sample')

        def secondary():
            with factory() as other:
                return journal.stage(other, 'start', [delta(), delta(3)], 'samplesample')

        pressure = sqlite_pressure_counters()
        before = snapshot_sqlite_metrics().get('journal_gate_timeouts', 0)
        with journal._engine(first.path).begin() as conn:
            conn.exec_driver_sql('BEGIN IMMEDIATE')
            assert pool.submit(secondary).result(timeout=5) is None
            assert journal.read_tail(db, *first.key) == first
        assert snapshot_sqlite_metrics()['journal_gate_timeouts'] == before + 1
        assert sqlite_pressure_counters() == pressure
        assert pool.submit(secondary).result(timeout=5).last['sequence'] == 3
