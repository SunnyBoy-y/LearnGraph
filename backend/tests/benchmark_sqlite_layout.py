"""Isolated old-backend -> current layout -> export/reopen disk and crash probe."""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from pathlib import Path


def disk(root):
    seen = set()
    size = 0
    for path in root.rglob('*'):
        try:
            if path.is_file():
                stat = path.stat()
                if (stat.st_dev, stat.st_ino) not in seen:
                    size += stat.st_size
                    seen.add((stat.st_dev, stat.st_ino))
        except FileNotFoundError:
            pass
    return size


def worker(args):
    sys.path.insert(0, str(Path.cwd()))
    root = Path(os.environ['LG_LAYOUT_PROBE'])
    path = root / 'learngraph.db'
    assert (root / '.probe').is_file() and os.environ['LEARNGRAPH_DATABASE_URL'] == 'sqlite:///' + path.as_posix()
    from app.core import database as db
    from app.domain.models import ChatSession, Message, MessageVersion, MessagePartRecord, MessageStreamEvent
    from sqlalchemy import select
    if args.worker == 'seed':
        db.init_database()
        with db.SessionLocal() as session:
            for i in range(16):
                session.add(ChatSession(id=f's{i}', workspace_id='test', title=f'Old {i}'))
            session.commit()
            for i in range(args.rows):
                content = f'message{i}:' + ('test' * 512)
                session.add(Message(id=f'm{i}', workspace_id='test', session_id=f's{i%16}', role='assistant',
                                    content=content, parts=[dict(content=content)]))
                if i % 100 == 99:
                    session.commit()
            session.commit()
            session.add(MessageVersion(id='v', workspace_id='test', message_id='m0', version=1, status='completed'))
            session.commit()
            session.add(MessagePartRecord(id='p', workspace_id='test', message_version_id='v', ordinal=0,
                                          part_type='text', status='completed', content='proof'))
            session.commit()
            session.add(MessageStreamEvent(id='e', workspace_id='test', session_id='s0', message_id='m0',
                                           message_version_id='v', part_id='p', event_type='message.completed',
                                           sequence=1, payload={'proof': 'full-schema'}))
            session.commit()
        db.engine.dispose()
        return
    from app.core import sqlite_layout as layout
    from app.core.sqlite_shards import folder
    if args.worker == 'kill':
        def fail(name, count):
            if name == 'messages' and count >= args.rows // 2:
                os._exit(71)
        layout.convert(path, db._prepare_layout, notify=fail)
        raise AssertionError('missing checkpoint')
    db.init_database()
    with db.SessionLocal() as session:
        rows = session.scalars(select(Message)).all()
        assert len(rows) == args.rows
        for row in rows:
            assert row.content == 'message' + row.id[1:] + ':' + 'test' * 512
            assert row.parts == [{'content': row.content}]
        assert session.get(MessagePartRecord, 'p').content == 'proof'
        assert session.get(MessageStreamEvent, 'e').payload == {'proof': 'full-schema'}
        assert session.connection().exec_driver_sql('SELECT count(*) FROM session_messages_fts').scalar() == args.rows
    with db.engine.connect(read_only=True) as conn:
        assert conn.scalar(select(Message.content).where(Message.id == 'm0')).startswith('message0:')
    if args.worker == 'resume':
        assert (folder(path) / layout.ORIGINAL).exists()
        layout.ready(path)
    if args.worker == 'clean':
        layout.ready(path, days=0)
        assert not (folder(path) / layout.ORIGINAL).exists()
    if args.worker == 'export':
        from app.services.database_migration import _online_snapshot
        target = root / 'export.db'
        _online_snapshot(path, target)
        with closing(sqlite3.connect(target)) as copy:
            assert copy.execute('PRAGMA integrity_check').fetchall() == [('ok',)]
            assert copy.execute('PRAGMA foreign_key_check').fetchall() == []
            assert copy.execute("SELECT count(*) FROM messages WHERE typeof(content)='text'").fetchone()[0] == args.rows
        layout.convert(target, db._prepare_layout)
        assert layout.inspect_layout(target)[0] != layout.inspect_layout(path)[0]
    db.engine.dispose()


def run(args):
    with tempfile.TemporaryDirectory(prefix='lg-layout-probe-') as scratch:
        root = Path(scratch).resolve()
        (root / '.probe').touch()
        env = {**os.environ, 'LG_LAYOUT_PROBE': str(root), 'LEARNGRAPH_ENV': 'test',
               'LEARNGRAPH_STORAGE_ROOT': str(root / 'storage'), 'LEARNGRAPH_MEMORY_ROOT': str(root / 'memory'),
               'LEARNGRAPH_DATABASE_MIGRATION_STATE_DIR': str(root / 'maintenance'),
               'LEARNGRAPH_DATABASE_URL': 'sqlite:///' + (root / 'learngraph.db').as_posix(),
               'LEARNGRAPH_SQLITE_MIGRATION_BACKUP_ENABLED': 'false', 'LEARNGRAPH_ENABLE_DEMO_SEED': 'false'}
        results = {}
        for phase in ('seed', 'kill', 'resume', 'clean', 'export'):
            start = time.perf_counter()
            cwd = args.before if phase == 'seed' else Path.cwd()
            peak = disk(root)
            with subprocess.Popen([sys.executable, '-B', str(Path(__file__).resolve()), '--worker', phase,
                                   '--rows', str(args.rows)], env=env, cwd=cwd) as proc:
                while proc.poll() is None:
                    peak = max(peak, disk(root))
                    time.sleep(.05)
                if proc.returncode != (71 if phase == 'kill' else 0):
                    raise RuntimeError(f'Failed: {phase} ({proc.returncode})')
            size = disk(root)
            results[phase] = dict(after=size, peak=max(peak, size), seconds=round(time.perf_counter() - start, 3))
            print(json.dumps({phase: results[phase]}), flush=True)
        if args.out:
            with args.out.open('x', encoding='utf-8') as handle:
                json.dump(dict(rows=args.rows, results=results), handle, indent=2)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--before', type=Path)
    parser.add_argument('--worker')
    parser.add_argument('--rows', type=int, default=1500)
    parser.add_argument('--out', type=Path)
    opts = parser.parse_args()
    if not __debug__ or (not opts.worker and not opts.before):
        parser.error('Use --before OLD_BACKEND with Python assertions enabled')
    worker(opts) if opts.worker else run(opts)
