import asyncio
from datetime import timedelta
import io
import os
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import Session
from starlette.datastructures import UploadFile

from app.core.config import get_settings
from app.core.database import Base
from app.core.errors import AppError
from app.core.upload_staging import cleanup_uploads, upload_cleanup_scheduler
from app.core.migrations.file_library import reconcile_blob_paths
from app.domain.models import ChatSession, ContentBlob, FileRecord, Workspace, utc_now
from app.services.files import FileService
from app.services.library_cleanup import LibraryCleanup
from app.services.session_workspace import SessionWorkspaceService, detach_session_paths
from app.services.storage_inventory import StorageInventory


@pytest.fixture
def store(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path.as_posix()}/test.db")
    with engine.begin() as connection:
        connection.exec_driver_sql('BEGIN')
        Base.metadata.create_all(connection)
    settings = get_settings().model_copy(update={'storage_root': tmp_path / 'storage'})
    with Session(engine, expire_on_commit=False, autoflush=False) as db:
        ws = Workspace(id='workspace-1', owner_user_id='actor', tenant_id='t', name='Test')
        db.add_all([ws, ChatSession(workspace_id=ws.id, id='a', title='Project', project_id='p'),
                    ChatSession(workspace_id=ws.id, id='b', title='Second', project_id='p')])
        db.execute(text('CREATE TABLE document_chunks_fts(workspace_id TEXT, file_id TEXT)'))
        db.commit()
        ctx = SimpleNamespace(workspace_id=ws.id, workspace=ws, principal=SimpleNamespace(user_id='actor', tenant_id='t'))
        fs = FileService(db, ws.id, 'actor', settings)
        sw = SessionWorkspaceService(db, ws.id, 'actor', settings)
        cleaner = LibraryCleanup(db, ctx, settings)
        yield SimpleNamespace(db=db, fs=fs, sw=sw, cleaner=cleaner, root=settings.storage_root, ws=ws.id)
    engine.dispose()


def upload(store, data=b'payload', **kwargs):
    return asyncio.run(store.fs.upload(UploadFile(io.BytesIO(data), filename='doc.txt'), **kwargs))


def old(path):
    then = (utc_now() - timedelta(days=8)).timestamp()
    os.utime(path, (then, then))
    return path


def test_capacity_boundary_and_transcode_crash_cleanup(store):
    settings = store.fs.settings
    maximum = 512 * 1024**2
    settings.max_upload_bytes = maximum
    settings.workspace_storage_quota_bytes = 10 * 1024**3
    ticket = store.fs.init_chunk_upload(filename='clip.mp4', total_size=maximum, chunk_size=8 * 1024**2)
    assert ticket['total_chunks'] == 64
    with pytest.raises(AppError) as error:
        store.fs.init_chunk_upload(filename='clip.mp4', total_size=maximum + 1, chunk_size=8 * 1024**2)
    assert error.value.code == 'file_too_large' and error.value.details == {'max_bytes': maximum}
    jobs = store.root / '.chat-transcodes'
    abandoned = jobs / ('av-' + uuid4().hex + '-abcd1234')
    active = jobs / ('av-' + uuid4().hex + '-abcd1234')
    unknown = jobs / 'keep'
    for path in [abandoned, active, unknown]:
        path.mkdir(parents=True)
        (path / 'source.bin').write_bytes(b'payload')
    old(abandoned)
    old(unknown)
    assert cleanup_uploads(settings) == 1
    assert not abandoned.exists() and unknown.exists() and active.exists()
    assert store.fs.get_chunk_upload_status(ticket['upload_id'])['total_size'] == maximum


def test_final_quota_check_uses_measured_size_and_keeps_existing_data(store):
    store.fs.settings.workspace_storage_quota_bytes = 10
    first = upload(store, b'1234567')
    assert upload(store, b'1234567').id == first.id
    before = {p for p in store.root.rglob('*') if p.is_file()}
    with pytest.raises(AppError) as error:
        upload(store, b'1234')
    assert error.value.code == 'workspace_storage_quota_exceeded'
    assert {p for p in store.root.rglob('*') if p.is_file()} == before
    assert upload(store, b'123').size_bytes == 3
    assert store.fs.content(first.id)[1] == b'1234567'


def test_commit_failure_outer_rollback_and_nested_transactions(store, monkeypatch):
    db = store.db
    with monkeypatch.context() as patches:
        def fail():
            raise RuntimeError('commit failed')
        patches.setattr(db, 'commit', fail)
        with pytest.raises(RuntimeError, match='commit failed'):
            upload(store)
    assert not list((store.root / store.ws).iterdir())
    base = upload(store, commit=False)
    with db.begin_nested():
        other = upload(store, b'inner', commit=False)
    db.rollback()
    assert not any((store.root / file.object_key).exists() for file in (base, other))
    record = upload(store)
    with pytest.raises(ValueError), db.begin_nested():
        upload(store, b'cancelled', commit=False)
        raise ValueError()
    db.commit()
    assert list((store.root / store.ws).iterdir()) == [store.root / record.object_key]
    store.fs._delete_without_commit(record, store.fs.delete_impact(record.id))
    db.rollback()
    assert store.fs.content(record.id)[1] == b'payload'


@pytest.mark.parametrize('upload_first', [True, False])
def test_library_and_agent_share_one_object_in_either_order(store, upload_first):
    if upload_first:
        record = upload(store)
    store.sw.put_bytes(chat_session_id='a', path='notes.txt', data=b'payload')
    if not upload_first:
        record = upload(store)
    blob = store.db.scalar(select(ContentBlob))
    assert blob.object_key == record.object_key
    for session in ('a', 'b', 'a'):
        store.sw.link_file_record(chat_session_id=session, file=record)
    store.db.commit()
    store.db.refresh(blob)
    assert blob.ref_count == 2
    assert len([p for p in store.root.rglob('*') if p.is_file()]) == 1
    store.sw.put_bytes(chat_session_id='b', path='notes.txt', data=b'edited')
    store.db.refresh(blob)
    assert blob.ref_count == 1
    assert store.fs.content(record.id)[1] == b'payload'
    store.db.execute(text('UPDATE content_blobs SET ref_count=999'))
    reconcile_blob_paths(store.db.connection())
    store.db.refresh(blob)
    assert blob.ref_count == 1
    detach_session_paths(store.db, store.ws, ['a', 'b'])
    store.db.refresh(blob)
    assert blob.ref_count == 0


def test_last_reference_to_upload_can_be_collected_after_grace_period(store):
    record = upload(store)
    path = store.root / record.object_key
    entry = store.sw.link_file_record(chat_session_id='a', file=record)
    store.db.commit()
    impact = store.fs.delete_impact(record.id)
    assert any(item.resource_type == 'project' and item.count == 1 for item in impact.impacts)
    with pytest.raises(AppError):
        store.fs.delete(record.id)
    store.fs.delete_confirmed(record.id, impact.confirmation_text)
    assert store.sw.materialize_bytes('b', entry['path']) == b'payload'
    store.sw.delete_entry('b', entry['path'])
    assert not store.cleaner.scan()
    blob = store.db.scalar(select(ContentBlob))
    blob.updated_at = utc_now() - timedelta(days=8)
    store.db.commit()
    item, = store.cleaner.scan()
    assert item['kind'] == 'orphan'
    assert store.cleaner.clean([item['id']])['released_bytes'] == 7
    assert not path.exists()


def test_inventory_merges_only_exact_copies_and_preserves_every_file_id(store):
    a = upload(store)
    b = upload(store, deduplicate=False)
    paths = [old(store.root / file.object_key) for file in (a, b)]
    extra = store.root / store.ws / f'{uuid4()}-retry.txt'
    extra.write_bytes(b'payload')
    old(extra)
    other = store.root / store.ws / f'{uuid4()}-unknown.txt'
    other.write_bytes(b'unknown')
    old(other)
    report = store.cleaner.report()
    assert report['managed_bytes'] == 28 and report['library_bytes'] == 14
    items = {i['kind']: i['id'] for i in report['items']}
    assert set(items) == {'duplicate', 'redundant', 'unregistered'}
    result = store.cleaner.clean([items['duplicate'], items['redundant']])
    assert result['released_bytes'] == 14
    assert paths[0].samefile(paths[1]) and other.exists() and not extra.exists()
    assert store.cleaner.report()['managed_bytes'] == 14
    assert store.fs.content(a.id)[1] == store.fs.content(b.id)[1] == b'payload'
    store.fs.delete(a.id)
    assert store.fs.content(b.id)[1] == b'payload'
    other.write_bytes(b'changed')
    with pytest.raises(AppError, match='重新扫描'):
        store.cleaner.clean([items['unregistered']])
    assert other.read_bytes() == b'changed'


@pytest.mark.parametrize('source', ['spare', 'manual', 'reupload'])
def test_repair_does_not_redirect_original_session_to_wrong_content(store, source):
    record = upload(store)
    entry = store.sw.link_file_record(chat_session_id='a', file=record)
    store.db.commit()
    store.fs.delete_confirmed(record.id, store.fs.delete_impact(record.id).confirmation_text)
    path = store.root / record.object_key
    path.unlink()
    if source == 'spare':
        extra = path.with_name(f'{uuid4()}-spare.txt')
        extra.write_bytes(b'payload')
        old(extra)
    scan = StorageInventory(store.cleaner).scan()
    issue, = scan.issues
    assert issue['references'] == 1 and issue['recoverable'] == (source == 'spare')
    assert not scan.candidates
    if source == 'manual':
        with pytest.raises(AppError, match='内容与原文件不一致'):
            scan.restore(issue['id'], UploadFile(io.BytesIO(b'incorrect')))
        assert not path.exists()
        scan.restore(issue['id'], UploadFile(io.BytesIO(b'payload')))
    elif source == 'spare':
        scan.restore(issue['id'])
        assert not extra.exists() and path.stat().st_nlink == 1
    else:
        upload(store)
    assert not store.cleaner.report()['missing']
    assert store.sw.materialize_bytes('b', entry['path']) == b'payload'


def test_legacy_blob_and_published_original_merge_atomically(store, monkeypatch):
    record = upload(store)
    entry = store.sw.link_file_record(chat_session_id='a', file=record)
    blob = store.db.scalar(select(ContentBlob))
    blob.object_key = f'blobs/{store.ws[:8]}/{blob.sha256[:2]}/{blob.sha256}'
    legacy = store.root / blob.object_key
    legacy.parent.mkdir(parents=True)
    legacy.write_bytes(b'payload')
    old(legacy)
    store.db.commit()
    original = store.root / record.object_key
    item, = store.cleaner.scan()
    assert item['kind'] == 'duplicate'
    with monkeypatch.context() as patch:
        def fail():
            raise RuntimeError('failed to commit cleanup')
        patch.setattr(store.db, 'commit', fail)
        with pytest.raises(RuntimeError):
            store.cleaner.clean([item['id']])
    assert not legacy.samefile(original) and legacy.read_bytes() == original.read_bytes()
    assert not list(store.root.rglob('*.pending'))
    item, = store.cleaner.scan()
    assert store.cleaner.clean([item['id']])['released_bytes'] == 7
    assert legacy.samefile(original)
    store.fs.delete_confirmed(record.id, store.fs.delete_impact(record.id).confirmation_text)
    assert store.sw.materialize_bytes('b', entry['path']) == b'payload'


def test_restore_commit_failure_preserves_existing_bytes(store, monkeypatch):
    record = upload(store)
    path = store.root / record.object_key
    path.write_bytes(b'truncated')
    inventory = StorageInventory(store.cleaner).scan()
    issue, = inventory.issues
    def fail():
        raise RuntimeError('failed to commit restore')
    monkeypatch.setattr(store.db, 'commit', fail)
    with pytest.raises(RuntimeError):
        inventory.restore(issue['id'], UploadFile(io.BytesIO(b'payload')))
    assert path.read_bytes() == b'truncated'
    assert list(path.parent.iterdir()) == [path]


def test_only_stale_unreferenced_missing_metadata_can_be_removed(store):
    store.sw.put_bytes(chat_session_id='a', path='notes.txt', data=b'payload')
    blob = store.db.scalar(select(ContentBlob))
    (store.root / blob.object_key).unlink()
    blob.updated_at = utc_now() - timedelta(days=8)
    store.db.commit()
    assert not store.cleaner.scan()
    store.sw.delete_entry('a', 'notes.txt')
    blob.updated_at = utc_now() - timedelta(days=8)
    store.db.commit()
    item, = store.cleaner.scan()
    assert store.cleaner.clean([item['id']])['released_bytes'] == 0
    assert store.db.scalar(select(ContentBlob.id)) is None


def test_bad_chunk_checksum_leaves_neither_parts_nor_original(store):
    ticket = store.fs.init_chunk_upload(filename='large.pdf', total_size=7, chunk_size=4, sha256='0'*64)
    uid = ticket['upload_id']
    store.fs.store_upload_chunk(uid, 0, b'payl')
    store.fs.store_upload_chunk(uid, 1, b'oad')
    with pytest.raises(AppError, match='SHA-256'):
        asyncio.run(store.fs.complete_chunk_upload(uid))
    remaining = [p for p in store.root.rglob('*') if p.is_file()]
    assert remaining == [store.root / '.chunk_uploads' / store.ws / '.staging.lock']
    assert remaining[0].read_bytes() == b'\0'


def draft(store, size=7):
    ticket = store.fs.init_chunk_upload(filename='photo.jpg', total_size=size, chunk_size=4, source='chat_attachment')
    return store.fs._chunk_session_dir(ticket['upload_id'])


def test_drafts_expire_without_creating_records_or_deleting_shared_bytes(store):
    original = upload(store, source='library_upload')
    store.sw.put_bytes(chat_session_id='a', path='photo.jpg', data=b'payload')
    partial, ready, sent = draft(store), draft(store), draft(store)
    for path in (partial, ready, sent):
        store.fs.store_upload_chunk(path.name, 0, b'payl')
    for path in (ready, sent):
        store.fs.store_upload_chunk(path.name, 1, b'oad')
    assert store.db.scalars(select(FileRecord)).all() == [original]
    assert asyncio.run(store.fs.complete_chunk_upload(sent.name)).id == original.id
    settings = store.fs.settings
    assert cleanup_uploads(settings, now=partial.stat().st_mtime + settings.upload_incomplete_ttl_seconds) == 1
    assert not partial.exists() and ready.exists() and not sent.exists()
    assert cleanup_uploads(settings, now=ready.stat().st_mtime + settings.upload_draft_ttl_seconds) == 1
    assert not ready.exists()
    assert store.fs.content(original.id)[1] == b'payload'
    assert (store.root / store.db.scalar(select(ContentBlob)).object_key).read_bytes() == b'payload'
    with pytest.raises(AppError, match='expired'):
        asyncio.run(store.fs.complete_chunk_upload(ready.name))


def test_active_chunks_refresh_only_on_a_successful_write_and_reserve_space(store):
    store.fs.settings.workspace_storage_quota_bytes = 11
    active = draft(store, 11)
    with pytest.raises(AppError, match='quota'):
        draft(store)
    old(active)
    store.fs.store_upload_chunk(active.name, 1, b'load')
    assert not cleanup_uploads(store.fs.settings)
    old(active)
    with pytest.raises(AppError, match='Expected'):
        store.fs.store_upload_chunk(active.name, 0, b'x')
    assert cleanup_uploads(store.fs.settings) == 1
    assert draft(store).exists()


def test_completion_excludes_abort_and_sweep_even_for_an_old_draft(store, monkeypatch):
    path = draft(store, 4)
    store.fs.store_upload_chunk(path.name, 0, b'data')
    old(path)
    publish = store.fs.storage.store

    async def during_store(*args):
        store.fs.abort_chunk_upload(path.name)
        assert not cleanup_uploads(store.fs.settings)
        return await publish(*args)

    monkeypatch.setattr(store.fs.storage, 'store', during_store)
    sent = asyncio.run(store.fs.complete_chunk_upload(path.name))
    assert store.fs.content(sent.id)[1] == b'data'
    assert not path.exists() and not path.with_suffix('.assembling').exists()
    assert not cleanup_uploads(store.fs.settings, now=utc_now().timestamp() + 86400)
    assert (store.root / sent.object_key).read_bytes() == b'data'


def test_crash_residue_is_reaped_on_startup_without_new_uploads(store):
    broken = draft(store)
    (broken / 'meta.json').write_bytes(b'{')
    (broken / 'part-000000.tmp').write_bytes(b'partial')
    old(broken)
    interrupted = old(draft(store).rename(broken.parent / (uuid4().hex + '.assembling')))
    raw = store.root / '.upload_writes'
    raw.mkdir()
    partial = raw / (uuid4().hex + '.part')
    partial.write_bytes(b'partial')
    old(partial)
    unrelated = raw / 'keep.part'
    unrelated.write_bytes(b'keep')
    old(unrelated)
    active = draft(store)
    async def exercise():
        stop = asyncio.Event()
        task = asyncio.create_task(upload_cleanup_scheduler(stop, store.fs.settings))
        try:
            async with asyncio.timeout(5):
                while any(path.exists() for path in (broken, interrupted, partial)):
                    await asyncio.sleep(.01)
        finally:
            stop.set()
            await task
    asyncio.run(exercise())
    assert active.exists() and unrelated.read_bytes() == b'keep'


def test_interrupted_write_does_not_publish_or_leave_temporary_bytes(store):
    async def disconnect():
        yield b'first bytes'
        assert not list((store.root / store.ws).iterdir())
        raise ConnectionError('disconnected')
    with pytest.raises(ConnectionError):
        asyncio.run(store.fs.storage.store(store.ws, 'sample.jpg', disconnect(), 1024))
    assert not [p for p in store.root.rglob('*') if p.is_file()]


def test_malformed_uploads_are_expired_in_batches_without_touching_unknown_directories(store):
    paths = []
    for invalid in (b'\xff', b'[]', b'{', b'{}'):
        path = draft(store)
        (path / 'meta.json').write_bytes(invalid)
        with pytest.raises(AppError) as error:
            store.fs.get_chunk_upload_status(path.name)
        assert error.value.code == 'upload_session_not_found'
        paths.append(old(path))
    unknown = paths[0].parent / 'other-data'
    unknown.mkdir()
    old(unknown)
    assert cleanup_uploads(store.fs.settings, limit=2) == 2
    assert sum(path.exists() for path in paths) == 2
    assert cleanup_uploads(store.fs.settings) == 2
    assert unknown.exists()


def test_cannot_cancel_or_finalize_someone_elses_draft(store):
    path = draft(store, 4)
    store.fs.store_upload_chunk(path.name, 0, b'data')
    other = FileService(store.db, store.ws, 'another-user', store.fs.settings)
    with pytest.raises(AppError, match='not found'):
        other.abort_chunk_upload(path.name)
    with pytest.raises(AppError, match='not found'):
        asyncio.run(other.complete_chunk_upload(path.name))
    assert (path / 'part-000000.bin').read_bytes() == b'data'
    store.fs.abort_chunk_upload(path.name)
    assert not path.exists()
