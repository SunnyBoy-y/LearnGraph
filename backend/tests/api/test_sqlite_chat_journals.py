"""Exercise the real stream and read endpoints, without a remote provider."""
from concurrent.futures import ThreadPoolExecutor
from threading import Event

import pytest
from sqlalchemy import select

from app.core.config import get_settings
from app.core.database import SessionLocal
from app.domain.models import Message, MessageStreamEvent, MessageVersion
from app.services import chat, stream_journal
from model_stub import StubModelProvider


@pytest.fixture()
def stream(client, register_user, auth_headers, stub_chat_service, monkeypatch):
    token, workspace, *_ = register_user('journal')
    headers = auth_headers(token, workspace)
    response = client.post('/api/v1/sessions', headers=headers, json={'title': 'journal'})
    assert response.status_code == 201
    sid = response.json()['id']
    monkeypatch.setattr(get_settings(), 'sqlite_stream_journals', True)
    monkeypatch.setattr(get_settings(), 'stream_delta_window_ms', 0)
    monkeypatch.setattr(chat, 'STREAM_EVENT_BATCH_COUNT', 2)
    monkeypatch.setattr(StubModelProvider, 'stream_answer', lambda *_: iter('abcdefghij'))
    return headers, workspace, sid, f'/api/v1/sessions/{sid}/messages'


def _send(client, stream):
    headers, _, _, url = stream
    result = client.post(url + '/stream', headers=headers, json={'content': 'go', 'agent_mode': False})
    assert result.status_code == 200, result.text
    return result


def test_answer_boundary_is_durable_while_catalogue_locked(stream, client, monkeypatch):
    from time import monotonic, sleep
    from app.core.database import source_engine

    headers, workspace, sid, url = stream
    ready, publish = Event(), Event()

    def provider(*_):
        ready.set()
        assert publish.wait(15)
        yield 'answer'

    monkeypatch.setattr(StubModelProvider, 'stream_answer', provider)
    with ThreadPoolExecutor(1) as pool:
        work = pool.submit(_send, client, stream)
        try:
            assert ready.wait(15)
            with SessionLocal() as reader:
                mid, vid = reader.execute(select(Message.id, MessageVersion.id).join(
                    MessageVersion, MessageVersion.message_id == Message.id).where(
                    Message.session_id == sid, Message.role == 'assistant')).one()
            with source_engine.begin() as writer:
                writer.exec_driver_sql('BEGIN IMMEDIATE')
                publish.set()
                with SessionLocal() as reader:
                    deadline = monotonic() + 4
                    while (tail := stream_journal.live_tail(reader, workspace, sid, mid, vid)) is None:
                        assert monotonic() < deadline, 'answer boundary still queued behind the catalogue writer'
                        sleep(.01)
                    assert tail.events[0]['event_type'] == 'answer.started'
                    assert reader.get(MessageStreamEvent, tail.events[0]['id']) is None
                response = client.get(f'{url}/{mid}/events', headers={**headers, 'Last-Event-ID': tail.anchor})
                assert response.json()[0]['event_id'] == tail.events[0]['id']
        finally:
            publish.set()
        assert 'message.completed' in work.result(timeout=20).text
    events = client.get(f'{url}/{mid}/events', headers=headers).json()
    assert [e['event_id'] for e in events if e['type'] == 'answer.started'] == [tail.events[0]['id']]
    assert [e['sequence'] for e in events] == list(range(1, len(events) + 1))


def test_short_turn_writes_shard_before_taking_shared_writer(stream, client, monkeypatch):
    from threading import get_ident
    from app.core.database import source_engine
    from app.core.sqlite_shards import PayloadStore

    monkeypatch.setattr(chat, 'STREAM_EVENT_BATCH_COUNT', 128)
    writes = []
    original = PayloadStore.write
    slot = stream_journal.shard_number(stream[1], stream[2])

    def observe(self, index, values):
        if index == slot:
            writes.append(source_engine._lg_sqlite_write_gate.owner_thread_id() == get_ident())
        return original(self, index, values)

    monkeypatch.setattr(PayloadStore, 'write', observe)
    assert 'message.completed' in _send(client, stream).text
    assert writes and not any(writes), writes


def test_blocked_shard_does_not_block_another_session_in_same_workspace(stream, client, monkeypatch):
    from app.core import admission
    from app.core.sqlite_shards import PayloadStore, shard_number

    # The adaptive process gate can shrink to one slot under host pressure.
    # Exercise two admitted streams, not a second request waiting for a slot.
    gate = admission.AgentStreamAdmissionGate(2, queue_seconds=20)
    monkeypatch.setattr(admission, '_gate', gate)
    headers, workspace, sid, first_url = stream
    blocked = shard_number(workspace, sid)
    for number in range(32):
        response = client.post('/api/v1/sessions', headers=headers, json={'title': f'other-{number}'})
        assert response.status_code == 201
        other = response.json()['id']
        if shard_number(workspace, other) != blocked:
            break
    else:
        pytest.fail('no session in another shard')
    other_url = f'/api/v1/sessions/{other}/messages'
    holding, release = Event(), Event()
    original = PayloadStore.write

    def pause_in_transaction(self, index, values):
        if index == blocked and not holding.is_set():
            with self.open(index) as shard:
                shard.execute('BEGIN IMMEDIATE')
                holding.set()
                assert release.wait(20)
        return original(self, index, values)

    monkeypatch.setattr(PayloadStore, 'write', pause_in_transaction)
    with ThreadPoolExecutor(2) as pool:
        first = pool.submit(_send, client, stream)
        try:
            assert holding.wait(15)
            second = pool.submit(_send, client, (headers, workspace, other, other_url))
            assert 'message.completed' in second.result(timeout=12).text
            assert gate.snapshot()['peak_in_flight'] == 2
            assert not first.done()
            assert client.get(other_url, headers=headers).json()['items'][-1]['content'] == 'abcdefghij'
        finally:
            release.set()
        assert 'message.completed' in first.result(timeout=15).text
    assert client.get(first_url, headers=headers).json()['items'][-1]['content'] == 'abcdefghij'


def test_fixed_layout_prepares_stream_payloads_before_catalogue_gate(stream, client, monkeypatch):
    from app.core import database
    from app.core.sqlite_shards import PayloadStore, folder, FILES
    from pathlib import Path

    monkeypatch.setattr(get_settings(), 'sqlite_stream_journals', False)
    slot = stream_journal.shard_number(stream[1], stream[2])
    paths, writes = [], []
    original, stage = PayloadStore.write, stream_journal.stage
    def observe(self, index, values):
        writes.append((index, bool(self.pending), len(values)))
        return original(self, index, values)
    def checkpoint(*args):
        tail = stage(*args)
        if tail:
            paths.append(tail.path)
        return tail
    monkeypatch.setattr(PayloadStore, 'write', observe)
    monkeypatch.setattr(stream_journal, 'stage', checkpoint)
    assert 'message.completed' in _send(client, stream).text
    assert set(paths) == {folder(Path(database.source_engine.url.database).resolve()) / FILES[slot]}
    assert any(index == slot and not pending for index, pending, _ in writes), writes


@pytest.mark.parametrize('cancel', [False, True])
def test_live_tail_snapshot_replay_and_cleanup(stream, client, monkeypatch, cancel):
    headers, workspace, sid, url = stream
    monkeypatch.setattr(StubModelProvider, 'stream_answer', lambda *_: iter('abcdefghij' * 2))
    ready, finish = Event(), Event()
    staged = []
    original = stream_journal.stage

    def pause(*args):
        tail = original(*args)
        if tail:
            staged.append(tail)
            ready.set()
            assert finish.wait(10)
        return tail

    monkeypatch.setattr(stream_journal, 'stage', pause)
    with ThreadPoolExecutor(1) as pool:
        work = pool.submit(_send, client, stream)
        work.add_done_callback(lambda _: ready.set())
        try:
            assert ready.wait(10)
            assert staged, work.result().text if work.done() else 'no checkpoint'
            tail = staged[0]
            _, _, mid, vid = tail.key
            assert tail.content == 'ab'
            with SessionLocal() as db:
                assert db.get(Message, mid).content == ''
                assert db.get(MessageStreamEvent, tail.last['id']) is None
                assert stream_journal.live_tail(db, workspace, sid, mid, vid) == tail
                assert stream_journal.live_tail(db, 'other', sid, mid, vid) is None
            detail = client.get(f'{url}/{mid}', headers=headers).json()
            assert detail['content'] == 'ab' and detail['last_event_id'] == tail.last['id']
            page = url + '?limit=50&compact=false'
            history = client.get(page, headers=headers)
            assert history.json()['items'][-1]['content'] == 'ab'
            assert client.get(page, headers={**headers, 'If-None-Match': history.headers['etag']}).status_code == 304
            reply = client.get(f'{url}/{mid}/events', headers={**headers, 'Last-Event-ID': tail.anchor})
            assert [e['event_id'] for e in reply.json()] == [e['id'] for e in tail.events]
            assert len(client.get(f'{url}/{mid}/events?limit=1', headers=headers).json()) == 1
            if cancel:
                assert client.post(f'{url}/{mid}/cancel', headers=headers).status_code == 200
        finally:
            finish.set()
        result = work.result(timeout=15)
    assert ('message.cancelled' if cancel else 'message.completed') in result.text
    events = client.get(f'{url}/{mid}/events', headers=headers).json()
    assert len({e['event_id'] for e in events}) == len(events)
    assert [e['sequence'] for e in events] == list(range(1, len(events) + 1))
    assert events[-1]['type'] == ('message.cancelled' if cancel else 'message.completed')
    with SessionLocal() as db:
        assert stream_journal.read_tail(db, *tail.key) is None
        assert db.get(MessageVersion, vid).status == ('cancelled' if cancel else 'completed')
        if not cancel:
            assert db.get(Message, mid).content == 'abcdefghij' * 2
            assert len(staged) == 9  # eight tails, one catalogue checkpoint, a final tail
            assert staged[-1].anchor != staged[-2].anchor


def test_journal_io_failure_uses_primary(stream, client, monkeypatch):
    failures = []

    def unavailable(path):
        failures.append(path)
        raise OSError('simulated unwritable shard')

    monkeypatch.setattr(stream_journal, '_engine', unavailable)
    assert 'message.completed' in _send(client, stream).text
    assert failures
    with SessionLocal() as db:
        message = db.scalar(select(Message).where(Message.session_id == stream[2], Message.role == 'assistant'))
        assert message.content == 'abcdefghij'
        assert len(db.scalars(select(MessageStreamEvent).where(
            MessageStreamEvent.message_id == message.id, MessageStreamEvent.event_type == 'part.delta')).all()) == 10


def test_auto_routes_only_during_primary_contention(stream, client, monkeypatch):
    from app.core.database import source_engine

    assert type(get_settings()).model_fields['sqlite_stream_journals'].default == 'auto'
    monkeypatch.setattr(get_settings(), 'sqlite_stream_journals', 'auto')
    assert not stream_journal.should_stage('auto')
    ready, publish, done = Event(), Event(), Event()
    staged = []
    original = stream_journal.stage

    def provider(*_):
        yield 'a'
        ready.set()
        assert publish.wait(15)
        yield 'b'
        yield 'cd'

    def stage(*args):
        tail = original(*args)
        if tail:
            staged.append(tail)
            done.set()
        return tail

    monkeypatch.setattr(StubModelProvider, 'stream_answer', provider)
    monkeypatch.setattr(stream_journal, 'stage', stage)
    with ThreadPoolExecutor(1) as pool:
        work = pool.submit(_send, client, stream)
        try:
            assert ready.wait(15)
            with source_engine.begin() as conn:
                conn.exec_driver_sql('BEGIN IMMEDIATE')
                assert stream_journal.should_stage('auto') and not stream_journal.should_stage(False)
                publish.set()
                assert done.wait(10)
        finally:
            publish.set()
        assert 'message.completed' in work.result(timeout=15).text
    assert staged[0].content == 'ab'
    assert not stream_journal.should_stage('auto')


@pytest.mark.parametrize('boundary', ['ack', 'checkpoint', 'terminal'])
def test_retry_rebuilds_checkpoint_and_settles_only_once(stream, client, monkeypatch, boundary):
    import sqlite3
    from sqlalchemy.exc import OperationalError
    from sqlalchemy.orm import Session
    from app.domain.models import MessagePartRecord, MessageSubmission, UsageEvent

    headers, workspace, sid, url = stream
    headers = {**headers, 'Idempotency-Key': 'checkpoint-lock-retry'}
    monkeypatch.setattr(chat, 'STREAM_EVENT_BATCH_COUNT', 8)
    monkeypatch.setattr(StubModelProvider, 'stream_answer', lambda *_: iter('abcdefghij' * 8))
    failed_ids = []
    original = Session.commit

    def commit(db):
        pending = [obj for obj in db.new if isinstance(obj, MessageStreamEvent) and obj.session_id == sid]
        types = [obj.event_type for obj in pending]
        if not failed_ids and pending and (
                (boundary == 'ack' and 'message.accepted' in types and 'part.completed' in types)
                or (boundary == 'checkpoint' and types.count('part.delta') >= 64 and 'message.completed' not in types)
                or (boundary == 'terminal' and 'message.completed' in types)):
            failed_ids.extend(obj.id for obj in pending)
            db.flush()
            raise OperationalError('COMMIT', {}, sqlite3.OperationalError('database is locked'))
        return original(db)

    monkeypatch.setattr(Session, 'commit', commit)
    for _ in range(2):
        response = client.post(url + '/stream', headers=headers, json={'content': 'go', 'agent_mode': False})
        assert response.status_code == 200 and 'message.completed' in response.text, response.text[-300:]
    assert failed_ids
    with SessionLocal() as db:
        submission, = db.scalars(select(MessageSubmission).where(MessageSubmission.session_id == sid)).all()
        assert submission.status == 'completed'
        message = db.get(Message, submission.assistant_message_id)
        assert message.status == 'completed' and message.content == 'abcdefghij' * 8
        assert db.get(MessageVersion, submission.message_version_id).status == 'completed'
        parts = db.scalars(select(MessagePartRecord).where(
            MessagePartRecord.message_version_id == submission.message_version_id)).all()
        assert len(parts) >= 2 and all(part.status == 'completed' for part in parts)
        events = db.scalars(select(MessageStreamEvent).where(MessageStreamEvent.session_id == sid)
                            .order_by(MessageStreamEvent.sequence)).all()
        assert set(failed_ids).issubset({event.id for event in events})
        assert [event.sequence for event in events] == list(range(1, len(events) + 1))
        assert sum(event.event_type == 'part.delta' for event in events) == 80
        assert sum(event.event_type == 'message.completed' for event in events) == 1
        usages = db.scalars(select(UsageEvent).where(UsageEvent.workspace_id == workspace)).all()
        assert len(usages) == 1 and usages[0].record_stage == 'settled'
        assert stream_journal.read_tail(db, workspace, sid, message.id, submission.message_version_id) is None
