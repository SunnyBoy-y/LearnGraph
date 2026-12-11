"""Cross-layer channel acceptance: real SQLite, queue, channel intake and routing.

Only provider/transport boundaries may leave this process; tests replace those.
"""
from __future__ import annotations

import json
import socket
import shutil
from threading import Barrier
from datetime import timedelta
from dataclasses import dataclass
from unittest.mock import Mock

import pytest
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker

from app.core.config import Settings
from app.core.database import Base
from app.core import config
from app.domain.channel_task_models import ChannelTask
from app.domain import memory_event_models  # noqa: F401 -- register parse provenance tables
from app.services.provider_secrets import encrypt_provider_secret
from app.domain.im_models import IMBinding, IMChannelConfig, IMInbound, IMOutbound
from app.domain.models import DurableJob, User, Workspace, utc_now
from app.services import durable_queue, im_channels, im_feishu, im_wechat


@dataclass
class Harness:
    sessions: sessionmaker
    settings: Settings
    feishu: Mock
    wechat: Mock

    def receive(self, event_id: str, text: str, *, channel='feishu', room=None, thread=None, media=None):
        connection = f'{channel}:test-{channel}'
        context = (json.dumps({'chat_type': 'group', 'chat_id': room, 'root_id': thread,
                               'message_id': event_id}) if room else None)
        if channel == 'wechat':
            context = f'opaque-{event_id}'
        with self.sessions() as db:
            im_channels.intake(db, connection, 'sender', event_id, text, context_token=context, media=media)
            row = db.scalar(select(IMInbound).where(IMInbound.message_id == event_id,
                                                     IMInbound.connection == connection))
            assert row is not None
            assert im_channels.process(db, self.settings, row.id)
            return row.id

    def claim(self, kind):
        with self.sessions() as db:
            job = durable_queue.DurableQueue(db, worker_id='delayed-worker').claim_next(kind=kind)
            assert job
            db.expunge(job)
            return job

    def finish_old(self, job):
        with self.sessions() as db:
            queue = durable_queue.DurableQueue(db, worker_id=job.lease_owner)
            durable_queue._execute_claimed_job(queue, job, self.settings, None)

    def acknowledge(self, inbound_id, transport):
        with self.sessions() as db:
            im_channels.deliver(db, inbound_id, self.settings)
            assert db.get(IMOutbound, inbound_id).status == 'sent'
        transport.reset_mock()

    def tick(self, kind: str):
        return durable_queue.run_one_durable_job('qa-restarted-worker', kind=kind)


@pytest.fixture(scope='module')
def schema(tmp_path_factory):
    # Keep test databases independent while avoiding hundreds of repeated table creates.
    path = tmp_path_factory.mktemp('channel-schema') / 'schema.db'
    engine = create_engine(f'sqlite:///{path.as_posix()}')
    with engine.begin() as connection:
        connection.exec_driver_sql('PRAGMA synchronous=OFF')
        Base.metadata.create_all(connection)
        # Application-managed virtual table, not expressible via model metadata.
        connection.exec_driver_sql('CREATE VIRTUAL TABLE document_chunks_fts USING fts5('
                                   'chunk_id UNINDEXED, workspace_id UNINDEXED, file_id UNINDEXED, content)')
        from app.core.sqlite_document_projection import ensure_document_fts_locators
        ensure_document_fts_locators(connection)
    engine.dispose()
    return path


@pytest.fixture
def channels(tmp_path, monkeypatch, schema):
    # The worker opens new sessions against this on-disk store, including after restart.
    path = tmp_path / 'learngraph.db'
    shutil.copyfile(schema, path)
    engine = create_engine(f"sqlite:///{path.as_posix()}")
    factory = sessionmaker(engine, expire_on_commit=False)
    settings = Settings(_env_file=None, storage_root=tmp_path / 'storage',
                        durable_queue_enabled=True, secret_provider='environment',
                        master_key='local-channel-qa-only-not-a-secret')
    with factory() as db:
        db.add(User(id='u', tenant_id='t', username='tester', username_normalized='tester', password_hash='unused'))
        db.add(Workspace(id='ws', tenant_id='t', owner_user_id='u', name='Synthetic'))
        db.commit()
        for platform in ('feishu', 'wechat'):
            db.add(IMBinding(id='binding-' + platform, connection=f'{platform}:test-{platform}',
                             workspace_id='ws', user_id='u', sender='sender'))
        # Real channel config/ownership resolution, using throwaway local credentials.
        secret = encrypt_provider_secret(settings, json.dumps({'bot_token': 'synthetic-qa-token'}))
        db.add(IMChannelConfig(provider='wechat', user_id='u', workspace_id='ws', app_id='test-wechat',
                               secret_ciphertext=secret.ciphertext, secret_algorithm=secret.algorithm,
                               secret_key_provider=secret.key_provider, secret_key_version=secret.key_version))
        db.commit()
    monkeypatch.setattr(config, 'get_settings', lambda: settings)
    monkeypatch.setattr(durable_queue, 'SessionLocal', factory)
    monkeypatch.setattr(durable_queue, 'get_settings', lambda: settings)
    monkeypatch.setattr(im_channels, 'feishu_connection', lambda: 'feishu:test-feishu')
    connect = socket.socket.connect
    def no_network(sock, address):
        # Windows asyncio builds its wakeup socketpair on the loopback interface.
        if isinstance(address, tuple) and address[0] in {'127.0.0.1', '::1'}:
            return connect(sock, address)
        raise AssertionError('Unexpected network call; acceptance tests require synthetic boundaries')
    monkeypatch.setattr(socket.socket, 'connect', no_network)
    feishu = Mock(return_value='delivery-feishu')
    wechat = Mock(return_value='delivery-wechat')
    monkeypatch.setattr(im_feishu, 'send_text', feishu)
    monkeypatch.setattr(im_wechat, 'send_text', wechat)
    try:
        yield Harness(factory, settings, feishu, wechat)
    finally:
        engine.dispose()


def test_duplicate_short_question_stays_inline_without_background_work(channels, monkeypatch):
    answer = Mock(return_value='先看定义，再做一道例题。')
    monkeypatch.setattr(im_channels, '_answer', answer)
    first = channels.receive('same-platform-event', '你好')
    duplicate = channels.receive('same-platform-event', '你好')
    assert first == duplicate
    with channels.sessions() as db:
        assert db.get(IMOutbound, first).text == answer.return_value
        assert not list(db.scalars(select(DurableJob).where(DurableJob.kind == 'channel_task.run')))
    assert answer.call_count == 1


def documents(monkeypatch, channel):
    names = {'qa-a': 'alpha arithmetic notes', 'qa-b': 'beta graph notes'}
    fetch = Mock(side_effect=lambda msg, key, *a, **kw: names[key].encode())
    if channel == 'feishu':
        monkeypatch.setattr(im_feishu, 'download_message_resource', fetch)
    else:
        fetch = Mock(side_effect=lambda item, **kw: names[item['file_key']].encode())
        monkeypatch.setattr(im_wechat, 'download_media', fetch)
    return [{'kind': 'file', 'file_key': key, 'source': channel, 'filename': key + '.txt',
             'mime_type': 'text/plain'} for key in names]


def install_model(monkeypatch, *, verify_parallel=False):
    from app.services import channel_task_runner

    parallel = Barrier(2) if verify_parallel else None

    def respond(db, scope, *, stage, goal, evidence, **kwargs):
        if stage == 'document':
            if parallel is not None:
                parallel.wait(timeout=20)  # A serial implementation cannot satisfy this assertion.
            return 'QA reviewed ' + str(evidence)[:200]
        if stage == 'review':
            return 'QA combined result: arithmetic and graph notes'
        if stage == 'partial':
            return 'QA partial; only one reviewed document so far'
        raise AssertionError(f'Unexpected provider stage: {stage}')

    model = Mock(side_effect=respond)
    monkeypatch.setattr(channel_task_runner, 'model_call', model)
    return model


@pytest.mark.parametrize('channel', ['feishu', 'wechat'])
def test_compare_two_files_returns_once_to_origin_after_restart(channels, monkeypatch, channel):
    files = documents(monkeypatch, channel)
    model = install_model(monkeypatch, verify_parallel=True)
    group = dict(room='qa-group', thread='qa-thread') if channel == 'feishu' else {}
    request = '请在后台对比这两份资料，再总结共同考点。'
    first = channels.receive('compare-files', request, channel=channel, media=files, **group)
    assert channels.receive('compare-files', request, channel=channel, media=files, **group) == first
    assert not model.called, 'The initial acknowledgement must not wait for provider execution'
    with channels.sessions() as db:
        task = db.scalars(select(ChannelTask)).one()
        task_id = task.id
        assert len(set(task.resources)) == 2
        assert task.status == 'queued'
        assert db.get(IMOutbound, first).text.strip()
        im_channels.deliver(db, first, channels.settings)

    # A fresh SQLAlchemy session and a new worker identity process each durable transition.
    assert channels.tick('channel_task.run')
    with channels.sessions() as db:
        task = db.get(ChannelTask, task_id)
        assert task.status == 'completed', task.result
        assert task.delivery_status == 'pending'
        assert task.result == 'QA combined result: arithmetic and graph notes'
    assert channels.tick('channel_task.deliver')
    assert not channels.tick('channel_task.deliver')
    assert [c.kwargs['stage'] for c in model.call_args_list].count('document') == 2
    assert [c.kwargs['stage'] for c in model.call_args_list].count('review') == 1
    if channel == 'feishu':
        assert channels.feishu.call_count == 2
        call = channels.feishu.call_args
        assert call.args[0] == 'qa-group'
        assert call.kwargs['reply_message_id'] == 'compare-files'
        assert call.kwargs['reply_in_thread'] and call.kwargs['force_card']
        assert not channels.wechat.called
    else:
        assert channels.wechat.call_count == 2
        assert channels.wechat.call_args.args[0] == 'sender'
        assert channels.wechat.call_args.kwargs['context_token'] == 'opaque-compare-files'
        assert not channels.feishu.called
    with channels.sessions() as db:
        assert db.get(ChannelTask, task_id).delivery_status == 'delivered'


def test_group_thread_cannot_steer_other_task_and_cancel_suppresses_late_delivery(channels, monkeypatch):
    from app.services import channel_tasks as lifecycle
    from app.services.im_channel_task_adapter import conversation_for_route, make_scope, row_route
    from app.core.errors import AppError

    files = documents(monkeypatch, 'feishu')
    model = install_model(monkeypatch)
    first = channels.receive('A1', '后台对比这两份资料', room='same-room', thread='thread-A', media=files)
    channels.acknowledge(first, channels.feishu)
    with channels.sessions() as db:
        original = db.scalars(select(ChannelTask)).one()
        tid = original.id
        scope = lifecycle.scope_for_task(original)
        assert scope.destination['thread_id'] == 'thread-A'

        # Use another genuine ingress envelope rather than altering the original scope by hand.
        im_channels.intake(db, 'feishu:test-feishu', 'sender', 'B1', '#状态',
                           context_token=json.dumps({'chat_type':'group', 'chat_id':'same-room',
                                                     'root_id':'thread-B','message_id':'B1'}))
        other = db.scalar(select(IMInbound).where(IMInbound.message_id == 'B1'))
        binding = db.get(IMBinding, other.binding_id)
        route = row_route(db, other, binding)
        other_scope = make_scope(db, other, binding, conversation_for_route(db, binding, route), route)
        db.commit()
        assert other_scope.conversation_id != scope.conversation_id and other_scope.session_id != scope.session_id
        assert not lifecycle.list_tasks(db, other_scope)
        with pytest.raises(AppError) as denied:
            lifecycle.cancel_task(db, other_scope, tid, event_id='not-in-that-thread')
        assert denied.value.status_code == 404

    assert channels.tick('channel_task.run')
    stale = channels.claim('channel_task.deliver')
    with channels.sessions() as db:
        assert db.get(ChannelTask, tid).delivery_status == 'pending'
        lifecycle.cancel_task(db, scope, tid, event_id='late-cancel', expected_version=1)
    channels.finish_old(stale)
    assert not channels.feishu.called and not channels.wechat.called
    with channels.sessions() as db:
        assert db.get(ChannelTask, tid).status == 'cancelled'


def due_now(channels, kind):
    with channels.sessions() as db:
        jobs = list(db.scalars(select(DurableJob).where(DurableJob.kind == kind, DurableJob.status == 'queued')))
        assert len(jobs) == 1
        jobs[0].available_at = utc_now() - timedelta(seconds=2)
        db.commit()


def test_watch_silent_on_baseline_unchanged_and_notifies_only_changed_source(channels, monkeypatch):
    from app.domain.models import FileTextChunk

    files = documents(monkeypatch, 'feishu')
    model = install_model(monkeypatch)
    ack = channels.receive('watch-1', '请每小时持续检查这两份资料，有变化再通知我', media=files)
    channels.acknowledge(ack, channels.feishu)
    assert channels.tick('channel_task.run')
    with channels.sessions() as db:
        task = db.scalars(select(ChannelTask)).one()
        assert task.status == 'watching' and task.cycle == 2
        file_id = task.resources[0]
    due_now(channels, 'channel_task.run')
    assert channels.tick('channel_task.run')
    assert not channels.tick('channel_task.deliver') and not model.called
    with channels.sessions() as db:
        chunk = db.scalar(select(FileTextChunk).where(FileTextChunk.file_id == file_id))
        assert chunk is not None
        chunk.content += ' Additional revised knowledge point for the next exam.'
        db.commit()
    due_now(channels, 'channel_task.run')
    assert channels.tick('channel_task.run') and channels.tick('channel_task.deliver')
    assert channels.feishu.call_count == 1
    assert channels.feishu.call_args.args[0] == 'sender'
    due_now(channels, 'channel_task.run')
    assert channels.tick('channel_task.run') and not channels.tick('channel_task.deliver')
    assert channels.feishu.call_count == 1


def test_worker_crash_preserves_per_document_progress(channels, monkeypatch):
    from app.services import channel_tasks as core

    files = documents(monkeypatch, 'wechat')
    model = install_model(monkeypatch)
    ack = channels.receive('checkpoint-1', '请在后台对比这两份资料', channel='wechat', media=files)
    channels.acknowledge(ack, channels.wechat)
    save = core.save_checkpoint

    def crash_after_commit(db, job, checkpoint):
        ok = save(db, job, checkpoint)
        if ok:
            raise RuntimeError('synthetic worker interruption after durable checkpoint')
        return ok

    monkeypatch.setattr(core, 'save_checkpoint', crash_after_commit)
    assert channels.tick('channel_task.run')
    with channels.sessions() as db:
        task = db.scalars(select(ChannelTask)).one()
        assert task.checkpoint['ready'] == 1
        done_name = next(iter(task.checkpoint['notes'].values()))['name']
    # The partial summary is a response to an explicit request, not a second task.
    partial = channels.receive('partial-now', '先发已有的', channel='wechat')
    with channels.sessions() as db:
        assert 'QA partial' in db.get(IMOutbound, partial).text
        assert len(list(db.scalars(select(ChannelTask)))) == 1
    channels.acknowledge(partial, channels.wechat)
    monkeypatch.setattr(core, 'save_checkpoint', save)
    model.reset_mock()
    due_now(channels, 'channel_task.run')
    assert channels.tick('channel_task.run')
    names_read_again = [c.kwargs['evidence']['name'] for c in model.call_args_list if c.kwargs['stage'] == 'document']
    assert len(names_read_again) == 1 and names_read_again[0] != done_name
    assert channels.tick('channel_task.deliver') and channels.wechat.call_count == 1


def test_revoked_source_cannot_be_included_in_unsent_result(channels, monkeypatch):
    from app.domain.models import FileRecord

    files = documents(monkeypatch, 'feishu')
    install_model(monkeypatch)
    ack = channels.receive('revoke', '请在后台对比这两份资料', media=files)
    channels.acknowledge(ack, channels.feishu)
    assert channels.tick('channel_task.run')
    with channels.sessions() as db:
        task = db.scalars(select(ChannelTask)).one()
        assert task.status == 'completed' and task.delivery_status == 'pending'
        db.get(FileRecord, task.resources[0]).lifecycle_status = 'deleted'
        db.commit()
    assert channels.tick('channel_task.deliver')
    for call in channels.feishu.call_args_list:
        assert 'QA combined result' not in call.args[1]
    assert not channels.wechat.called


def test_amendment_replaces_queued_result_and_removes_requested_file(channels, monkeypatch):
    files = documents(monkeypatch, 'wechat')
    model = install_model(monkeypatch)
    ack = channels.receive('original', '请对比这两份资料', channel='wechat', media=files)
    channels.acknowledge(ack, channels.wechat)
    assert channels.tick('channel_task.run')
    with channels.sessions() as db:
        task = db.scalars(select(ChannelTask)).one()
        before = list(task.resources)
        assert task.delivery_status == 'pending'
    stale = channels.claim('channel_task.deliver')
    changed = channels.receive('amend-on-wechat', '第二份不要了', channel='wechat')
    channels.acknowledge(changed, channels.wechat)
    with channels.sessions() as db:
        updated = db.scalars(select(ChannelTask)).one()
        assert updated.version == 2 and updated.resources == before[:1]
    channels.finish_old(stale)  # even an already claimed outbox intent cannot publish
    assert not channels.wechat.called
    model.reset_mock()
    assert channels.tick('channel_task.run') and channels.tick('channel_task.deliver')
    assert channels.wechat.call_count == 1
    assert sum(c.kwargs['stage'] == 'document' for c in model.call_args_list) == 1


def test_group_reference_cannot_borrow_files_from_private_chat(channels, monkeypatch):
    files = documents(monkeypatch, 'feishu')
    model = install_model(monkeypatch)
    ack = channels.receive('private', '请在后台对比这两份资料', media=files)
    channels.acknowledge(ack, channels.feishu)
    message = channels.receive('public', '请对比这两份资料', room='public-room', thread='topic-1')
    with channels.sessions() as db:
        task = db.scalars(select(ChannelTask)).one()
        assert task.destination['receive_id_type'] == 'open_id'
        reply = db.get(IMOutbound, message).text
        assert '资料' in reply or '附件' in reply
        assert not any(name in reply for name in ('qa-a', 'qa-b', 'arithmetic', 'graph notes'))
    assert not model.called
