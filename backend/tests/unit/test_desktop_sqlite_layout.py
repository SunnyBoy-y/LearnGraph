"""Real disk and subprocess tests for the shared desktop/container migration."""
from __future__ import annotations

import errno
import json
import os
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy import create_engine, select, table, column

from app.core import sqlite_layout as layout
from app.core.sqlite_shards import (FILES, LIVE_TABLE, PayloadStore, configure_engine, folder,
                                    is_ref, shard_number, unpack_snapshot, backup_into, key_for)


def _prepare(*args):
    pass


def seed(path, size=1200, width=90):
    with closing(sqlite3.connect(path)) as db, db:
        db.execute('PRAGMA journal_mode=WAL')
        db.executescript('''
            CREATE TABLE messages(id TEXT PRIMARY KEY,workspace_id TEXT,session_id TEXT,content TEXT,parts JSON);
            CREATE TABLE message_versions(id TEXT PRIMARY KEY,workspace_id TEXT,message_id TEXT REFERENCES messages(id),provider_trace JSON);
            CREATE TABLE message_parts(id TEXT PRIMARY KEY,workspace_id TEXT,message_version_id TEXT REFERENCES message_versions(id),content TEXT,data JSON);
            CREATE TABLE exercises(id TEXT PRIMARY KEY,prompt TEXT,answer_key TEXT);
            CREATE INDEX history ON messages(session_id,id);
            CREATE TABLE opaque(id INTEGER PRIMARY KEY AUTOINCREMENT, body BLOB);
            CREATE TABLE composite(a TEXT,b TEXT, body BLOB, PRIMARY KEY(a,b)) WITHOUT ROWID;
            CREATE VIRTUAL TABLE archive_fts USING fts5(content);
            INSERT INTO archive_fts(rowid,content) VALUES(99,'archive text');
            INSERT INTO opaque VALUES(234,X'0012fe');
            INSERT INTO composite VALUES('a','b',X'0044');
            INSERT INTO exercises VALUES('x','test question','response');
            PRAGMA user_version=123;
        ''')
        db.executemany('INSERT INTO messages VALUES(?,?,?,?,?)',
                       ((str(i), 'w', f's{i%11}', f'{i}:' + 'X' * width, '[]') for i in range(size)))
        db.execute("INSERT INTO message_versions VALUES('v','w','1','{}')")
        db.execute("INSERT INTO message_parts VALUES('p','w','v','part','{}')")


@pytest.fixture
def legacy(tmp_path):
    path = tmp_path / 'learngraph.db'
    seed(path)
    return path


def _interrupt(path, label):
    script = '''
import os, sys
from pathlib import Path
from app.core.sqlite_layout import convert
def stop(step, count):
    if step == sys.argv[2]:
        os._exit(71)
convert(Path(sys.argv[1]), lambda *_: None, notify=stop)
'''
    proc = subprocess.run([sys.executable, '-B', '-c', script, str(path), label],
                          cwd=Path(__file__).resolve().parents[2], timeout=60)
    assert proc.returncode == 71


def check(path, expected=1200):
    generation, tables = layout.inspect_layout(path)
    assert 'messages' in tables
    with closing(sqlite3.connect(path)) as db, closing(PayloadStore(path, generation, True)) as store:
        assert db.execute('PRAGMA foreign_key_check').fetchone() is None
        assert db.execute('PRAGMA quick_check').fetchall() == [('ok',)]
        assert db.execute('PRAGMA user_version').fetchone() == (123,)
        assert db.execute('SELECT * FROM opaque').fetchall() == [(234, b'\x00\x12\xfe')]
        assert db.execute('SELECT * FROM composite').fetchall() == [('a', 'b', b'\0D')]
        assert db.execute("SELECT rowid FROM archive_fts WHERE archive_fts MATCH 'archive'").fetchone() == (99,)
        assert db.execute('SELECT count(*) FROM messages').fetchone() == (expected,)
        for i, s, value in db.execute('SELECT id,session_id,content FROM messages'):
            assert is_ref(value) and value[6] == shard_number('w', s)
            assert store.read(value) == f'{i}:' + 'X' * 90
        assert store.read(db.execute('SELECT prompt FROM exercises').fetchone()[0]) == 'test question'
        assert store.read(db.execute('SELECT content FROM message_parts').fetchone()[0]) == 'part'
        for i in range(5):
            assert store.open(i).execute('PRAGMA quick_check').fetchall() == [('ok',)]
            assert not store.open(i).execute("SELECT name FROM sqlite_master WHERE name='_lg_copy_progress'").fetchone()
    assert not (folder(path) / layout.CATALOG).exists()


@pytest.mark.parametrize('label', ['messages', FILES[0], 'verified', 'switch', 'source-retired', 'published'])
def test_kill_and_restart_preserves_exact_contents(legacy, label):
    before = layout._hash(legacy)
    _interrupt(legacy, label)
    events = []
    layout.convert(legacy, _prepare, notify=lambda name, rows: events.append((name, rows)))
    if label == 'messages':
        assert ('messages', 512) not in events and ('messages', 1024) in events
    if label == FILES[0]:
        assert (FILES[0], 512) not in events
    check(legacy)
    assert layout._hash(folder(legacy) / layout.ORIGINAL) == before
    layout.convert(legacy, lambda *_: pytest.fail('must not prepare twice'))
    with pytest.raises(layout.LayoutError):
        layout.convert(legacy, _prepare, reset=True)


def test_one_workspace_across_repeated_failures_and_reset(legacy, monkeypatch):
    root = folder(legacy)
    def fail(name, rows):
        if name == 'messages':
            raise OSError(errno.EIO, 'injected disk failure')
    sizes = []
    for _ in range(10):
        with pytest.raises(OSError, match='injected'):
            layout.convert(legacy, _prepare, reset=True, notify=fail)
        sizes.append(sum(p.stat().st_size for p in root.iterdir()))
        assert not (root / layout.ORIGINAL).exists()
        assert not layout.inspect_layout(legacy)
    assert max(sizes) - min(sizes) < 128
    keep = root / 'personal.db'
    keep.write_bytes(b'not a migration output')
    remove = layout._remove
    def denied(directory, name):
        if name == FILES[1]:
            raise PermissionError('locked')
        remove(directory, name)
    monkeypatch.setattr(layout, '_remove', denied)
    with pytest.raises(PermissionError):
        layout.convert(legacy, _prepare, reset=True)
    assert not (root / layout.CATALOG).exists()
    monkeypatch.setattr(layout, '_remove', remove)
    layout.convert(legacy, _prepare, discard=True)
    assert keep.read_bytes() == b'not a migration output'
    assert not any((root / n).exists() for n in FILES)
    layout.convert(legacy, _prepare)
    check(legacy)


def test_disk_pause_and_resume_without_copy(legacy, monkeypatch):
    root = folder(legacy)
    before = layout._hash(legacy)
    low = lambda _: SimpleNamespace(free=1024)
    with monkeypatch.context() as m:
        m.setattr(layout.shutil, 'disk_usage', low)
        with pytest.raises(OSError, match='paused'):
            layout.convert(legacy, _prepare)
        assert not (root / layout.CATALOG).exists()
    with monkeypatch.context() as m:
        def fill(name, _):
            if name == 'messages':
                m.setattr(layout.shutil, 'disk_usage', low)
        with pytest.raises(OSError, match='paused'):
            layout.convert(legacy, _prepare, notify=fill)
    assert layout._hash(legacy) == before
    layout.convert(legacy, _prepare)
    check(legacy)
    with monkeypatch.context() as m:
        m.setattr(layout.shutil, 'disk_usage', low)
        layout.ready(legacy)
    assert not (root / layout.ORIGINAL).exists()


def test_source_changed_discards_stale_checkpoints(legacy):
    _interrupt(legacy, 'messages')
    previous = layout._state(folder(legacy))['generation']
    with closing(sqlite3.connect(legacy)) as db, db:
        db.execute("DELETE FROM messages WHERE id='10'")
    generation, _ = layout.convert(legacy, _prepare)
    assert generation != previous
    check(legacy, 1199)


def test_target_corruption_and_cleanup(legacy):
    _interrupt(legacy, 'messages')
    root = folder(legacy)
    (root / FILES[1]).write_bytes(b'corrupt')
    events = []
    layout.convert(legacy, _prepare, notify=lambda n, c: events.append((n, c)))
    assert (FILES[1], 512) in events and (FILES[0], 512) not in events
    check(legacy)
    layout.ready(legacy, now=1)
    layout.ready(legacy, now=86400 * 7)
    assert (root / layout.ORIGINAL).is_file()
    layout.ready(legacy, now=86400 * 7 + 1)
    assert not (root / layout.ORIGINAL).exists()
    check(legacy)


def _damage_history_index(path):
    with closing(sqlite3.connect(path)) as db, db:
        db.execute('DROP INDEX history')
        db.execute("CREATE INDEX history ON messages(session_id,id||'damaged')")
        db.execute('PRAGMA writable_schema=ON')
        db.execute("UPDATE sqlite_master SET sql='CREATE INDEX history ON messages(session_id,id)' WHERE name='history'")
    with closing(sqlite3.connect(path)) as db:
        assert db.execute('PRAGMA quick_check(1)').fetchone() == ('ok',)
        assert db.execute('PRAGMA integrity_check(1)').fetchone() != ('ok',)


@pytest.mark.parametrize('damage', ['data', 'checkpoint', 'index'])
def test_catalogue_corruption_is_rebuilt(legacy, damage):
    before = layout._hash(legacy)
    _interrupt(legacy, 'messages')
    root = folder(legacy)
    staged = root / layout.CATALOG
    with closing(sqlite3.connect(staged)) as db, db:
        # Keep the staging identity and progress readable, but damage a data
        # b-tree. Merely selecting the checkpoints cannot detect this.
        if damage == 'data':
            db.execute('PRAGMA writable_schema=ON')
            db.execute("UPDATE sqlite_master SET rootpage=(SELECT rootpage FROM sqlite_master WHERE name='opaque') WHERE name='messages'")
        elif damage == 'checkpoint':
            db.execute(f'DROP TABLE {layout.CHECKPOINT}')
    if damage == 'index':
        _damage_history_index(staged)
    with closing(sqlite3.connect(staged)) as db:
        assert db.execute('SELECT generation FROM _lg_copy_identity').fetchone()
        if damage == 'data':
            assert layout._checkpoint(db, 'messages')[1] == 512
            assert db.execute('PRAGMA quick_check(1)').fetchone() != ('ok',)
    events = []
    layout.convert(legacy, _prepare, notify=lambda n, c: events.append((n, c)))
    assert ('messages', 512) in events
    assert (FILES[0], 512) not in events
    assert layout._hash(root / layout.ORIGINAL) == before
    check(legacy)


@pytest.mark.parametrize('phase', ['prepare', 'switch'])
@pytest.mark.parametrize('damage', ['index', 'missing-shard', 'missing-object'])
def test_prepared_corruption_restarts_automatically_without_touching_source(legacy, phase, damage):
    before = layout._hash(legacy)
    if phase == 'prepare':
        def interrupted(*_):
            raise KeyboardInterrupt
        with pytest.raises(KeyboardInterrupt):
            layout.convert(legacy, interrupted)
    else:
        _interrupt(legacy, 'switch')
    root = folder(legacy)
    generation = layout._state(root)['generation']
    if damage == 'index':
        _damage_history_index(root / layout.CATALOG)
    elif damage == 'missing-shard':
        (root / FILES[1]).unlink()
    else:
        slot = shard_number('w', 's1')
        with closing(sqlite3.connect(root / FILES[slot])) as db, db:
            db.execute('DELETE FROM objects WHERE key=?', (key_for(slot, '1:' + 'X' * 90),))
    assert layout._hash(legacy) == before
    layout.convert(legacy, _prepare)
    assert layout.inspect_layout(legacy)[0] != generation
    assert layout._hash(root / layout.ORIGINAL) == before
    check(legacy)


def test_corrupt_index_never_reclaims_rollback_source(legacy):
    before = layout._hash(legacy)
    layout.convert(legacy, _prepare)
    layout.ready(legacy, now=1)
    _damage_history_index(legacy)
    with pytest.raises(layout.LayoutError, match='integrity check failed'):
        layout.ready(legacy, days=0, now=2)
    assert layout._hash(folder(legacy) / layout.ORIGINAL) == before


def test_partial_catalogue_foreign_keys_do_not_reset_progress(legacy):
    with closing(sqlite3.connect(legacy)) as db, db:
        db.executescript('''
            CREATE TABLE children(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parents(id));
            CREATE TABLE parents(id INTEGER PRIMARY KEY);
            INSERT INTO parents VALUES(1);
            INSERT INTO children VALUES(2,1);
        ''')
    _interrupt(legacy, 'children')
    with closing(sqlite3.connect(folder(legacy) / layout.CATALOG)) as db:
        assert db.execute('PRAGMA quick_check(1)').fetchone() == ('ok',)
        assert db.execute('PRAGMA foreign_key_check').fetchone() is not None
    events = []
    layout.convert(legacy, _prepare, notify=lambda n, c: events.append((n, c)))
    assert ('children', 1) not in events
    with closing(sqlite3.connect(legacy)) as db:
        assert db.execute('SELECT * FROM children').fetchall() == [(2, 1)]
        assert db.execute('SELECT * FROM parents').fetchall() == [(1,)]
    check(legacy)


def test_writer_and_migration_lease_exclusion(legacy):
    with layout._lease(folder(legacy)), pytest.raises(BlockingIOError):
        layout.convert(legacy, _prepare)
    with closing(sqlite3.connect(legacy)) as db:
        db.execute('BEGIN IMMEDIATE')
        with pytest.raises((sqlite3.OperationalError, layout.LayoutError)):
            layout.convert(legacy, _prepare)
    assert layout.inspect_layout(legacy) is None


@pytest.mark.skipif(os.name == 'nt', reason='POSIX process-wide inode lock semantics')
@pytest.mark.parametrize('participant', ['source', 'legacy-tail'])
def test_hashing_never_releases_another_participants_writer_lock(legacy, monkeypatch, participant):
    with closing(sqlite3.connect(legacy)) as db:
        assert db.execute('PRAGMA journal_mode=DELETE').fetchone() == ('delete',)
    locked = legacy
    if participant == 'legacy-tail':
        locked = layout._legacy(legacy, shard_number('w', 's1'))
        event = dict(id='b', workspace_id='w', session_id='s1', message_id='1', message_version_id='v', sequence=2)
        with closing(sqlite3.connect(locked)) as db, db:
            db.execute(LIVE_TABLE)
            db.execute('INSERT INTO live_text VALUES(?,?,?,?,?,?,?,?)',
                       ('w', 's1', '1', 'v', 'a', 'b', 2, json.dumps(['hi', [event]]).encode()))
    original_hash = layout._hash
    before = original_hash(legacy)
    checked = False

    def verify(path, *args, **kwargs):
        nonlocal checked
        digest = original_hash(path, *args, **kwargs)
        if path == locked and not checked:
            checked = True
            script = '''
import sqlite3, sys
with sqlite3.connect(sys.argv[1], timeout=0) as db:
    try:
        db.execute('BEGIN IMMEDIATE')
    except sqlite3.OperationalError as exc:
        sys.exit(75 if exc.sqlite_errorcode & 255 in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED) else 1)
    db.rollback()
'''
            writer = subprocess.run([sys.executable, '-B', '-c', script, str(locked)],
                                    timeout=10, capture_output=True)
            assert writer.returncode == 75, writer.stderr.decode(errors='replace')
        return digest

    monkeypatch.setattr(layout, '_hash', verify)
    layout.convert(legacy, _prepare)
    assert checked
    assert original_hash(folder(legacy) / layout.ORIGINAL) == before
    check(legacy)


def test_current_layout_read_write_snapshot_and_rollback(legacy, tmp_path):
    generation, tables = layout.convert(legacy, _prepare)
    engine = create_engine('sqlite:///' + legacy.as_posix())
    configure_engine(engine, legacy, generation, tables)
    messages = table('messages', column('id'), column('content'))
    try:
        with engine.begin() as conn:
            conn.execute(messages.update().where(messages.c.id == '1').values(content='new'))
            assert conn.scalar(select(messages.c.content).where(messages.c.id == '1')) == 'new'
        with engine.connect() as conn:
            conn.execute(messages.update().where(messages.c.id == '1').values(content='not committed'))
            conn.rollback()
            assert conn.scalar(select(messages.c.content).where(messages.c.id == '1')) == 'new'
            assert is_ref(conn.exec_driver_sql("SELECT content FROM messages WHERE id='1'").scalar())
    finally:
        engine.dispose()
    copy = tmp_path / 'site.db'
    with closing(sqlite3.connect(legacy)) as src, closing(sqlite3.connect(copy)) as dst:
        src.backup(dst)
    unpack_snapshot(copy, legacy)
    assert not layout.inspect_layout(copy)
    with closing(sqlite3.connect(copy)) as db:
        assert db.execute("SELECT content FROM messages WHERE id='1'").fetchone() == ('new',)
    layout.convert(copy, _prepare)
    assert layout.inspect_layout(copy)[0] != generation


def test_bad_source_never_publishes_or_removes_unknown_data(legacy):
    root = folder(legacy)
    root.mkdir()
    protected = root / FILES[1]
    protected.write_bytes(b'unowned')
    with pytest.raises(layout.LayoutError, match='Unowned'):
        layout.convert(legacy, _prepare)
    assert protected.read_bytes() == b'unowned'
    legacy.write_bytes(b'bad database')
    with pytest.raises(sqlite3.DatabaseError):
        layout.convert(legacy, _prepare)
    assert legacy.read_bytes() == b'bad database'


def test_legacy_live_payload_moves_once(legacy):
    slot = shard_number('w', 's1')
    live = layout._legacy(legacy, slot)
    event = dict(id='b', workspace_id='w', session_id='s1', message_id='1', message_version_id='v', sequence=2)
    body = json.dumps(['hi', [event]]).encode()
    with closing(sqlite3.connect(live)) as db, db:
        db.execute(LIVE_TABLE)
        db.execute('INSERT INTO live_text VALUES(?,?,?,?,?,?,?,?)', ('w', 's1', '1', 'v', 'a', 'b', 2, body))
    layout.convert(legacy, _prepare)
    with closing(sqlite3.connect(folder(legacy) / FILES[slot])) as db:
        assert db.execute('SELECT body FROM live_text').fetchone() == (body,)
    assert live.exists()
    layout.ready(legacy, healthy=False)
    assert live.exists()
    with closing(sqlite3.connect(legacy)) as src, closing(sqlite3.connect(':memory:')) as dst:
        with pytest.raises(RuntimeError, match='still being settled'):
            backup_into(src, dst, legacy)
    layout.ready(legacy)
    assert not live.exists()


def test_damaged_progress_journal_recovers_without_recopied_batches(legacy):
    _interrupt(legacy, 'messages')
    root = folder(legacy)
    (root / layout.STATE).write_text('{')
    assert layout.status(legacy)['files'][layout.CATALOG]['rows']['messages'] == 512
    events = []
    layout.convert(legacy, _prepare, notify=lambda *event: events.append(event))
    assert ('messages', 512) not in events
    check(legacy)


def test_replaced_staging_file_is_never_discarded(legacy):
    _interrupt(legacy, 'messages')
    root = folder(legacy)
    item = root / FILES[2]
    item.rename(root / 'pinned.db')
    item.write_bytes(b'unrelated')
    for args in ({}, {'reset': True}, {'discard': True}):
        with pytest.raises(layout.LayoutError, match='Unowned'):
            layout.convert(legacy, _prepare, **args)
        assert item.read_bytes() == b'unrelated'
        assert (root / layout.CATALOG).exists()


def test_discard_under_space_pressure_and_broken_source(legacy, monkeypatch):
    _interrupt(legacy, 'messages')
    with monkeypatch.context() as m:
        m.setattr(layout.shutil, 'disk_usage', lambda _: SimpleNamespace(free=1))
        layout.convert(legacy, _prepare, discard=True)
    assert layout.status(legacy)['files'] == {}
    _interrupt(legacy, 'messages')
    legacy.write_bytes(b'invalid')
    with pytest.raises(sqlite3.DatabaseError):
        layout.convert(legacy, _prepare, discard=True)
    assert (folder(legacy) / layout.CATALOG).is_file()


def test_shard_error_cannot_commit_dangling_references(legacy, monkeypatch):
    from sqlalchemy.exc import OperationalError
    generation, tables = layout.convert(legacy, _prepare)
    engine = create_engine('sqlite:///' + legacy.as_posix())
    configure_engine(engine, legacy, generation, tables)
    try:
        def fail(self):
            if self.pending:
                raise sqlite3.OperationalError('database or disk is full')
        with monkeypatch.context() as m:
            m.setattr(PayloadStore, 'flush', fail)
            with pytest.raises(OperationalError, match='disk is full'), engine.begin() as conn:
                conn.exec_driver_sql("UPDATE messages SET content='failed' WHERE id='1'")
        with engine.begin() as conn:
            assert conn.exec_driver_sql("SELECT content FROM _lg_read_messages WHERE id='1'").scalar() == '1:' + 'X' * 90
            conn.exec_driver_sql("UPDATE messages SET content='success' WHERE id='1'")
        raw = engine.raw_connection()
        try:
            raw.driver_connection.execute("UPDATE messages SET content='raw' WHERE id='1'")
            raw.commit()
        finally:
            raw.close()
        with engine.begin() as conn:
            assert conn.exec_driver_sql("SELECT content FROM _lg_read_messages WHERE id='1'").scalar() == 'raw'
    finally:
        engine.dispose()


def test_reclamation_respects_previous_snapshot_and_shared_payload(legacy):
    generation, tables = layout.convert(legacy, _prepare)
    layout.ready(legacy)
    engine = create_engine('sqlite:///' + legacy.as_posix())
    configure_engine(engine, legacy, generation, tables)
    try:
        with engine.begin() as conn:
            conn.exec_driver_sql("UPDATE messages SET content='shared' WHERE id IN ('1','12')")
        with engine.connect() as reader:
            reader.exec_driver_sql('BEGIN')
            previous = reader.exec_driver_sql("SELECT content FROM messages WHERE id='23'").scalar()
            with engine.begin() as writer:
                writer.exec_driver_sql("DELETE FROM messages WHERE id IN ('12','23')")
            assert layout.collect_unused(legacy) == 0
            assert reader.info['lg_store'].read(previous) == '23:' + 'X' * 90
        assert layout.collect_unused(legacy) == 3
        with engine.connect() as conn:
            with pytest.raises(RuntimeError, match='Missing'):
                conn.info['lg_store'].read(previous)
            assert conn.info['lg_store'].read(key_for(shard_number('w', 's1'), 'shared')) == 'shared'
        assert layout.collect_unused(legacy) == 0
    finally:
        engine.dispose()


@pytest.mark.parametrize('discard', [False, True])
def test_portable_filesystem_without_links_can_recover_rename_gap(legacy, monkeypatch, discard):
    before = layout._hash(legacy)
    def unsupported(*args):
        raise OSError(errno.ENOTSUP, 'no hardlinks')
    def crash(name, rows):
        if name == 'source-retired':
            raise KeyboardInterrupt
    monkeypatch.setattr(Path, 'hardlink_to', unsupported)
    with pytest.raises(KeyboardInterrupt):
        layout.convert(legacy, _prepare, notify=crash)
    assert not legacy.exists()
    assert layout._hash(folder(legacy) / layout.ORIGINAL) == before
    layout.convert(legacy, _prepare, discard=discard)
    if discard:
        assert layout._hash(legacy) == before
        assert layout.status(legacy)['files'] == {}
    else:
        check(legacy)


def test_kill_between_shard_commit_and_catalogue_commit(legacy):
    generation, _ = layout.convert(legacy, _prepare)
    layout.ready(legacy)
    script = '''
import os, sys
from pathlib import Path
from sqlalchemy import create_engine, event
from app.core.sqlite_layout import inspect_layout
from app.core.sqlite_shards import configure_engine
path = Path(sys.argv[1])
engine = create_engine('sqlite:///' + path.as_posix())
configure_engine(engine, path, *inspect_layout(path))
event.listen(engine, 'commit', lambda conn: os._exit(72))
with engine.begin() as conn:
    conn.exec_driver_sql("UPDATE messages SET content='never visible' WHERE id='1'")
'''
    proc = subprocess.run([sys.executable, '-B', '-c', script, str(legacy)],
                          cwd=Path(__file__).resolve().parents[2], timeout=60)
    assert proc.returncode == 72
    with closing(PayloadStore(legacy, generation, True)) as store:
        key = key_for(shard_number('w', 's1'), 'never visible')
        assert store.read(key) == 'never visible'
    check(legacy)
    assert layout.collect_unused(legacy) == 1
    check(legacy)


def test_prewrite_collected_while_waiting_for_catalogue_is_repaired(legacy):
    from app.domain.models import Message
    generation, tables = layout.convert(legacy, _prepare)
    layout.ready(legacy)
    engine = create_engine('sqlite:///' + legacy.as_posix())
    configure_engine(engine, legacy, generation, tables)
    try:
        with engine.begin() as conn:
            store = conn.info['lg_store']
            text = 'a large answer' * 1000
            store.prewrite([Message(workspace_id='w', session_id='s1', content=text)], engine.dialect)
            assert layout.collect_unused(legacy) == 1
            conn.exec_driver_sql("UPDATE messages SET content=? WHERE id='1'", (text,))
        with engine.connect() as conn:
            assert conn.exec_driver_sql("SELECT content FROM _lg_read_messages WHERE id='1'").scalar() == text
    finally:
        engine.dispose()


def test_capture_journal_contains_logical_values_instead_of_pointers(legacy):
    from app.core.sqlite_capture import SQLiteCapture
    generation, tables = layout.convert(legacy, _prepare)
    engine = create_engine('sqlite:///' + legacy.as_posix())
    capture = SQLiteCapture(engine)
    configure_engine(engine, legacy, generation, tables)
    fields = ['id', 'workspace_id', 'session_id', 'content', 'parts']
    try:
        capture.install(legacy, {'messages': fields}, job_id='test')
        with engine.begin() as conn:
            conn.exec_driver_sql("UPDATE messages SET content='updated' WHERE id='1'")
        with engine.connect() as conn:
            events = conn.exec_driver_sql('SELECT old_row,new_row FROM _lg_capture_rows').all()
            assert events and any(capture.decode(row[0])['content'] == '1:' + 'X' * 90 for row in events)
            assert all(capture.decode(row[1])['content'] == 'updated' for row in events)
            assert all(capture.decode(row[1])['parts'] == '[]' for row in events)
    finally:
        engine.dispose()


@pytest.mark.parametrize('at', ['first-switch', 'resume-switch', 'cleanup'])
def test_structurally_valid_shard_with_missing_object_never_loses_source(legacy, at):
    before = layout._hash(legacy)

    def damage():
        slot = shard_number('w', 's1')
        with closing(sqlite3.connect(folder(legacy) / FILES[slot])) as db, db:
            key = key_for(slot, '1:' + 'X' * 90)
            assert db.execute('DELETE FROM objects WHERE key=?', (key,)).rowcount == 1
            assert db.execute('PRAGMA quick_check').fetchone() == ('ok',)

    def before_switch(name, _count):
        if name == 'switch':
            damage()

    if at == 'cleanup':
        layout.convert(legacy, _prepare)
        damage()
        with pytest.raises(RuntimeError, match='Missing SQLite payload'):
            layout.ready(legacy, days=0)
        assert layout._hash(folder(legacy) / layout.ORIGINAL) == before
    else:
        if at == 'resume-switch':
            _interrupt(legacy, 'switch')
            damage()
            layout.convert(legacy, _prepare)
            assert layout._hash(folder(legacy) / layout.ORIGINAL) == before
            check(legacy)
            return
        with pytest.raises(RuntimeError, match='Missing SQLite payload'):
            layout.convert(legacy, _prepare, notify=before_switch if at == 'first-switch' else None)
        assert layout._hash(legacy) == before
        assert not (folder(legacy) / layout.ORIGINAL).exists()
        layout.convert(legacy, _prepare, reset=True)
        check(legacy)


def test_offline_cli_targets_only_the_configured_profile(tmp_path):
    profile = tmp_path / 'portable profile'
    profile.mkdir()
    path = profile / 'learngraph.db'
    with closing(sqlite3.connect(path)) as db, db:
        db.execute('CREATE TABLE sentinel(value TEXT)')
        db.execute("INSERT INTO sentinel VALUES('keep')")
    env = {**os.environ, 'LEARNGRAPH_DATABASE_URL': 'sqlite:///' + path.as_posix(),
           'LEARNGRAPH_STORAGE_ROOT': str(profile / 'storage'), 'LEARNGRAPH_MEMORY_ROOT': str(profile / 'memory'),
           'LEARNGRAPH_DATABASE_MIGRATION_STATE_DIR': str(profile / 'maintenance'),
           'LEARNGRAPH_SQLITE_MIGRATION_BACKUP_ENABLED': 'false'}

    def run(action, *, ok=True):
        result = subprocess.run([sys.executable, '-B', '-m', 'app.sqlite_migration', action],
                                env=env, cwd=Path(__file__).resolve().parents[2], timeout=90,
                                capture_output=True, text=True, encoding='utf-8', errors='replace')
        if ok:
            assert result.returncode == 0, result.stderr
            return json.loads(result.stdout)
        assert result.returncode != 0 and 'cannot be reset' in result.stderr

    _interrupt(path, 'sentinel')
    assert run('status')['files'][layout.CATALOG]['rows'] == {'sentinel': 1}
    assert not run('discard')['files']
    _interrupt(path, 'sentinel')
    assert run('resume')['published']
    run('restart', ok=False)
    with closing(sqlite3.connect(path)) as db:
        assert db.execute('SELECT * FROM sentinel').fetchall() == [('keep',)]
        assert db.execute('PRAGMA integrity_check').fetchall() == [('ok',)]
