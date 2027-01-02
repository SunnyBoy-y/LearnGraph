"""Regression tests for interrupted conversion and the publication boundary."""
from contextlib import closing
import json
import sqlite3
import subprocess
import sys

import pytest

from app.core import sqlite_layout as layout
from app.core.sqlite_shards import FILES, LIVE_TABLE, PayloadStore, folder, key_for, shard_number


SLOT = shard_number('w', 's')


@pytest.fixture
def site(tmp_path):
    path = tmp_path / 'site.db'
    with closing(sqlite3.connect(path)) as db, db:
        db.execute('CREATE TABLE messages(id TEXT PRIMARY KEY, workspace_id TEXT, session_id TEXT, content TEXT)')
        db.executemany('INSERT INTO messages VALUES(?,?,?,?)', [('1', 'w', 's', 'one'), ('2', 'w', 's', 'two')])
    return path


def pause(path, step):
    def interrupt(name, _):
        if name == step:
            raise KeyboardInterrupt
    with pytest.raises(KeyboardInterrupt):
        layout.convert(path, lambda *_: None, notify=interrupt)


def resume(path):
    before = layout._hash(path)
    generation, _ = layout.convert(path, lambda *_: None)
    with closing(sqlite3.connect(path)) as db, closing(PayloadStore(path, generation, True)) as store:
        assert [(i, store.read(k)) for i, k in db.execute('SELECT id,content FROM messages ORDER BY id')] == [
            ('1', 'one'), ('2', 'two')]
    assert layout._hash(folder(path) / layout.ORIGINAL) == before


@pytest.mark.parametrize('damage', ['object', 'row', 'position', 'compression', 'missing-file', 'wrong-ref', 'owner'])
def test_one_restart_repairs_unpublished_data(site, damage):
    pause(site, 'verified' if damage == 'missing-file' else
          'switch' if damage in ('compression', 'wrong-ref', 'owner') else 'messages')
    shard = folder(site) / FILES[SLOT]
    if damage == 'missing-file':
        shard.unlink()
    elif damage in ('object', 'compression'):
        with closing(sqlite3.connect(shard)) as db, db:
            if damage == 'object':
                db.execute('DELETE FROM objects WHERE key=?', (key_for(SLOT, 'one'),))
            else:
                db.execute('UPDATE objects SET value=? WHERE key=?', (b'bad', key_for(SLOT, 'one')))
    else:
        with closing(sqlite3.connect(folder(site) / layout.CATALOG)) as db, db:
            if damage == 'wrong-ref':
                db.create_function('lg_store', 2, lambda i, x: x)
                db.create_function('lg_slot', 2, shard_number)
                db.execute("UPDATE messages SET content=(SELECT content FROM messages WHERE id='2') WHERE id='1'")
            elif damage == 'owner':
                db.execute("UPDATE messages SET id='unexpected' WHERE id='1'")
            elif damage == 'position':
                db.execute("UPDATE _lg_copy_progress SET position=0,rows=0 WHERE name='messages'")
            else:
                db.execute("DELETE FROM messages WHERE id='1'")
            assert db.execute('PRAGMA integrity_check').fetchone() == ('ok',)
    resume(site)


@pytest.mark.parametrize('mode', ['DELETE', 'WAL'])
def test_source_writer_cannot_commit_after_final_digest(site, monkeypatch, mode):
    with closing(sqlite3.connect(site)) as db:
        assert db.execute(f'PRAGMA journal_mode={mode}').fetchone()[0].upper() == mode
    original = layout._hash
    attempted = []

    def race(path, *args, **kwargs):
        digest = original(path, *args, **kwargs)
        state = layout._state(folder(site))
        if path == site and state and state['phase'] == 'switch':
            writer = subprocess.run([sys.executable, '-c', '''
import sqlite3, sys
try:
    with sqlite3.connect(sys.argv[1], timeout=0) as db:
        db.execute("INSERT INTO messages VALUES('3','w','s','three')")
except sqlite3.OperationalError as exc:
    if exc.sqlite_errorcode & 255 in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED, sqlite3.SQLITE_CANTOPEN, sqlite3.SQLITE_READONLY):
        sys.exit(75)
    raise
''', str(site)], timeout=10, capture_output=True)
            attempted.append(writer.returncode)
        return digest

    monkeypatch.setattr(layout, '_hash', race)
    resume(site)
    assert attempted == [75]


@pytest.mark.parametrize('kind', ['empty', 'missing', 'altered', 'disappeared', 'after-publish'])
def test_live_tail_survives_resume_and_cleanup(site, kind):
    tail = layout._legacy(site, SLOT)
    event = dict(id='e', workspace_id='w', session_id='s', message_id='1', message_version_id='v', sequence=2)
    row = ('w', 's', '1', 'v', 'anchor', 'e', 2, json.dumps(['hi', [event]]).encode())
    with closing(sqlite3.connect(tail)) as db, db:
        db.execute('PRAGMA journal_mode=WAL')
        if kind != 'empty':
            db.execute(LIVE_TABLE)
            db.execute('INSERT INTO live_text VALUES(?,?,?,?,?,?,?,?)', row)
    if kind != 'empty':
        pause(site, 'switch')
        if kind == 'disappeared':
            tail.unlink()
        elif kind != 'after-publish':
            with closing(sqlite3.connect(folder(site) / FILES[SLOT])) as db, db:
                db.execute('DELETE FROM live_text' if kind == 'missing' else "UPDATE live_text SET anchor='changed'")
    resume(site)
    if kind == 'after-publish':
        with closing(sqlite3.connect(folder(site) / FILES[SLOT])) as db, db:
            db.execute('DELETE FROM live_text')
        with pytest.raises(layout.LayoutError, match='retaining original'):
            layout.ready(site)
        assert tail.is_file()
        with closing(sqlite3.connect(site)) as db, db:
            db.execute('CREATE TABLE message_stream_events(workspace_id,session_id,message_id,message_version_id,id,sequence)')
            db.execute('INSERT INTO message_stream_events VALUES(?,?,?,?,?,?)', (*row[:4], 'e', 2))
    layout.ready(site)
    with closing(sqlite3.connect(folder(site) / FILES[SLOT])) as db:
        expected = [] if kind in ('empty', 'after-publish') else [row]
        assert db.execute('SELECT * FROM live_text').fetchall() == expected
    assert not tail.exists()
