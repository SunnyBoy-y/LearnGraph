"""Offline, restartable layout conversion. No source backup or scratch clone.

There is one staging catalogue and one final set of immutable payload stores.
Per-file progress commits with its rows. A catalogue containing _lg_layout is
the only publication record; the JSON journal is never a database selector.
"""
from __future__ import annotations

import errno
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import time
import uuid
import zlib
from contextlib import ExitStack, closing, contextmanager
from pathlib import Path

from app.core.database_routing import DatabaseActivationError, OperationLease, atomic_json, read_json
from app.core.sqlite_shards import (CHAT, FIELDS, FILES, MAGIC, VERSION, PayloadStore,
                                    create_shard, folder, install_triggers, is_ref, key_for,
                                    owner, pack, q, routed_columns, session_sql, shard_number, unpack, verify_shard)

RESERVE = 64 * 1024**2
MAX_BATCH = 512
MAX_BYTES = 2 * 1024**2
CATALOG = 'catalog.pending'
ORIGINAL = 'original.db'
SUFFIXES = ('', '-wal', '-shm', '-journal')
STATE = 'migration.json'
MIRROR = 'migration-recovery.json'
CHECKPOINT = '_lg_copy_progress'
LAYOUT = 'CREATE TABLE _lg_layout(version INTEGER NOT NULL, generation TEXT PRIMARY KEY)'


class LayoutError(RuntimeError):
    pass


class _CopyMismatch(LayoutError):
    """A checkpoint or copied value disagrees with the locked source."""


def _verification_reads(db):
    # Map only existing bytes on 64-bit hosts. SQLite can cap or decline the
    # mapping. Verification scans do not need a second heap copy of each page.
    if sys.maxsize > 2**32 and not db.in_transaction:
        pages = db.execute('PRAGMA page_count').fetchone()[0]
        size = pages * db.execute('PRAGMA page_size').fetchone()[0]
        if size:
            db.execute(f'PRAGMA mmap_size={size}')


@contextmanager
def _publication_guard(path):
    # SQLite connections must close before replacing a file on Windows. Take
    # the OS lock *before* the final digest, including for rollback journals.
    if os.name == 'nt':
        import _winapi
        import msvcrt
        # FILE_SHARE_DELETE only: permit our rename, refuse existing/new readers
        # and writers. No SQLite handle is opened on this path while guarded.
        handle = _winapi.CreateFile(str(path), _winapi.GENERIC_READ, 4, 0, _winapi.OPEN_EXISTING, 0, 0)
        try:
            fd = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
        except BaseException:
            _winapi.CloseHandle(handle)
            raise
        with os.fdopen(fd, 'rb') as stream:
            yield stream
    else:
        import fcntl
        with path.open('r+b') as stream:
            # Cover SQLite's pending, reserved and shared lock bytes. A WAL
            # participant also holds a shared lock on the database file.
            fcntl.lockf(stream, fcntl.LOCK_EX | fcntl.LOCK_NB, 512, 0x40000000)
            yield stream


def _regular(path):
    if path.is_symlink() or path.resolve() != path or (path.exists() and not path.is_file()):
        raise LayoutError(f'Unsafe SQLite file: {path.name}')
    return path


def _sync(root):
    if os.name != 'nt':
        fd = os.open(root, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def _space(root, need=0):
    free = shutil.disk_usage(root).free
    if free < RESERVE + need:
        raise OSError(errno.ENOSPC, f'SQLite migration paused; need {RESERVE + need} bytes, free {free}')


def _hash(path, progress=None, *, stream=None):
    with ExitStack() as stack:
        handle = stream if stream is not None else stack.enter_context(path.open('rb'))
        handle.seek(0)
        digest = hashlib.sha256()
        while chunk := handle.read(4 * 1024**2):
            digest.update(chunk)
            if progress:
                progress('hash', handle.tell())
        return digest.hexdigest()


def _remove(root, name):
    if name not in (*FILES, CATALOG, ORIGINAL):
        raise LayoutError('Unknown migration file')
    paths = [_regular(root / (name + suffix)) for suffix in SUFFIXES]
    for path in reversed(paths):
        path.unlink(missing_ok=True)
    _sync(root)


def _open(path, mode='rw'):
    _regular(path)
    return sqlite3.connect(path.as_uri() + '?mode=' + mode, uri=True, timeout=2)


def inspect_layout(path):
    if not path.is_file() or not path.stat().st_size:
        return None
    with closing(_open(path, 'ro')) as db:
        generation = owner(db)
        if generation:
            tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            return generation, tables


@contextmanager
def _lease(root):
    if root.is_symlink() or root.resolve() != root:
        raise LayoutError('Refusing redirected SQLite layout directory')
    root.mkdir(exist_ok=True, mode=0o700)
    _regular(root / 'executor.lock')
    with closing(OperationLease(root)):
        yield


def _verify(db, progress=None, *, foreign_keys=True, full=False):
    check = 'integrity_check' if full else 'quick_check'
    if progress and full:
        _verification_reads(db)
    if progress:
        db.set_progress_handler(lambda: progress(check.replace('_', '-')) or 0, 250000)
    try:
        result = db.execute(f'PRAGMA {check}(1)').fetchone()
        if result != ('ok',):
            raise LayoutError('SQLite integrity check failed')
        if foreign_keys and db.execute('PRAGMA foreign_key_check').fetchone():
            raise LayoutError('SQLite foreign key check failed')
    finally:
        if progress:
            db.set_progress_handler(None, 0)


def _schema(db):
    types = {name: (kind, wr) for schema, name, kind, _, wr, _ in db.execute('PRAGMA table_list')
             if schema == 'main'}
    if CHECKPOINT in types or '_lg_capture_commits' in types or '_lg_layout' in types:
        raise LayoutError('Another conversion is active or the source is already sharded')
    if '_lg_database_fence' in types and db.execute('SELECT 1 FROM _lg_database_fence WHERE sealed').fetchone():
        raise LayoutError('Sealed databases cannot be converted')
    tables, indexes, other = {}, [], []
    for kind, name, table, sql in db.execute('SELECT type,name,tbl_name,sql FROM sqlite_master '
                                             'WHERE sql IS NOT NULL ORDER BY rowid'):
        if name.startswith('sqlite_') or types.get(table, ('',))[0] == 'shadow':
            continue
        if kind == 'table':
            virtual, without = types[table]
            if virtual == 'virtual' and 'using fts5' not in sql.lower():
                raise LayoutError(f'Unsupported virtual table: {table}')
            tables[name] = (sql, without)
        elif kind == 'index':
            indexes.append(sql)
        else:
            other.append(sql)
    return tables, indexes, other


class Progress:
    def __init__(self, root, notify=None):
        self.root, self.notify = root, notify
        self.last = 0.0

    def __call__(self, name, count=0):
        if self.notify:
            self.notify(name, count)
        if time.monotonic() - self.last > 2:
            self.last = time.monotonic()
            _regular(self.root / 'progress').touch()
            print(f'[sqlite-layout] {name} {count}', file=sys.stderr, flush=True)
            _space(self.root)


def _checkpoint(db, name):
    return db.execute(f'SELECT position,rows FROM {CHECKPOINT} WHERE name=?', (name,)).fetchone() or (None, 0)


def _save(db, name, position, rows):
    db.execute(f'INSERT OR REPLACE INTO {CHECKPOINT} VALUES(?,?,?)', (name, position, rows))


def _new(db, generation, slot, tables, indexes):
    if slot is not None:
        db.execute('PRAGMA auto_vacuum=INCREMENTAL')
    db.execute('BEGIN')
    db.execute(f'CREATE TABLE {CHECKPOINT}(name TEXT PRIMARY KEY,position INTEGER,rows INTEGER)')
    if slot is None:
        db.execute('CREATE TABLE _lg_copy_identity(generation TEXT PRIMARY KEY)')
        db.execute('INSERT INTO _lg_copy_identity VALUES(?)', (generation,))
        for sql, _ in tables.values():
            db.execute(sql)
        for sql in indexes:
            db.execute(sql)
    else:
        create_shard(db, generation, slot)
    db.commit()


def _file_id(path):
    info = _regular(path).stat()
    return [info.st_dev, info.st_ino]


def _claim(root, state, name):
    path = _regular(root / name)
    if path.exists():
        if state.get('owned', {}).get(name) == _file_id(path):
            return
        if path.stat().st_size or name in state.get('owned', {}):
            raise LayoutError(f'Unowned migration output: {name}')
    else:
        if any(_regular(root / (name + s)).exists() for s in SUFFIXES[1:]):
            raise LayoutError('Unexpected orphaned staging sidecar')
        path.touch(mode=0o600, exist_ok=False)
    state.setdefault('owned', {})[name] = _file_id(path)
    _record(root, state)


def _target(root, state, slot, tables, indexes, progress):
    generation = state['generation']
    name = CATALOG if slot is None else FILES[slot]
    path = root / name
    _claim(root, state, name)
    if path.stat().st_size:
        db = _open(path)
        try:
            if slot is None:
                if db.execute('SELECT generation FROM _lg_copy_identity').fetchall() != [(generation,)]:
                    raise LayoutError('Mismatched staged catalogue')
            else:
                verify_shard(db, generation, slot)
            # Check all staged b-trees before trusting their checkpoints. The
            # catalogue can have dangling foreign keys until later tables copy.
            _verify(db, progress, foreign_keys=slot is not None, full=True)
            if db.execute(f'SELECT 1 FROM {CHECKPOINT} WHERE typeof(position)<>\'integer\' '
                          "OR typeof(rows)<>'integer' OR rows<=0 LIMIT 1").fetchone():
                raise _CopyMismatch('Invalid migration checkpoint')
            return db
        except (sqlite3.Error, RuntimeError) as exc:
            db.close()
            if (isinstance(exc, sqlite3.Error) and getattr(exc, 'sqlite_errorcode', 0) & 255 not in
                    {sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB, sqlite3.SQLITE_ERROR}):
                raise
            if isinstance(exc, RuntimeError) and not isinstance(exc, LayoutError):
                raise
            if str(exc) == 'Mismatched staged catalogue':
                raise
            _remove(root, name)
            _claim(root, state, name)
    db = _open(path)
    try:
        _new(db, generation, slot, tables, indexes)
        return db
    except BaseException:
        db.close()
        raise


def _batches(cursor):
    batch, size = [], 0
    for row in cursor:
        batch.append(row)
        size += sum(len(x) if isinstance(x, (bytes, str)) else 8 for x in row)
        if len(batch) >= MAX_BATCH or size >= MAX_BYTES:
            yield batch
            batch, size = [], 0
    if batch:
        yield batch


def _rows(db, name, columns, without, position, *, route=False):
    cols = ','.join('x.' + q(c) for c in columns)
    suffix = ',' + session_sql(name, 'x.') if route else ''
    if without:
        keys = sorted((r[5], q(r[1])) for r in db.execute(f'PRAGMA table_info({q(name)})') if r[5])
        return db.execute(f'SELECT {cols} FROM {q(name)} x ORDER BY {",".join(k[1] for k in keys)} LIMIT -1 OFFSET ?',
                          (position or 0,))
    where, args = ('', ()) if position is None else ('WHERE x.rowid>?', (position,))
    return db.execute(f'SELECT x.rowid,{cols}{suffix} FROM {q(name)} x {where} ORDER BY x.rowid', args)


def _copy_table(source, target, shards, name, without, progress):
    columns, fields = routed_columns(source, name)
    if without and fields:
        raise LayoutError('Unsupported payload table key')
    names = columns if without else ['rowid', *columns]
    offsets = [names.index(c) for c in fields]
    route = bool(fields and name in CHAT)
    work = names.index('workspace_id') if route else None
    sql = f'INSERT INTO {q(name)}({",".join(map(q, names))}) VALUES({",".join("?" for _ in names)})'
    cursors = [_checkpoint(db, name) for db in shards] if fields else []
    pos, total = _checkpoint(target, name)
    start, number = min([*cursors, (pos, total)], key=lambda row: row[1])
    for batch in _batches(_rows(source, name, columns, without, start, route=route)):
        _space(progress.root)
        records, objects = [], {}
        for row in batch:
            number += 1
            values = list(row[:-1] if route else row)
            if fields:
                slot = shard_number(row[work], row[-1]) if route else 4
                for offset in offsets:
                    value = values[offset]
                    if value is not None:
                        key = key_for(slot, value)
                        if number > cursors[slot][1]:
                            objects.setdefault(slot, {})[key] = pack(value)
                        values[offset] = key
            if number > total:
                records.append(values)
        end = number if without else batch[-1][0]
        for slot, (_, done) in enumerate(cursors):
            if number > done:
                with shards[slot] as db:
                    db.executemany('INSERT OR IGNORE INTO objects VALUES(?,?)', objects.get(slot, {}).items())
                    _save(db, name, end, number)
                progress(FILES[slot], number)
        if records:
            with target:
                target.executemany(sql, records)
                _save(target, name, end, number)
            progress(name, number)


def _compare(source, target, shards, name, without, progress):
    columns, fields = routed_columns(source, name)
    indexes = [columns.index(c) + 1 for c in fields]
    with closing(_rows(target, name, columns, without, None)) as actual:
        _compare_rows(source, actual, shards, name, columns, indexes, without, progress)


def _compare_rows(source, actual, shards, name, columns, indexes, without, progress):
    count = 0
    for rows in _batches(_rows(source, name, columns, without, None)):
        for expected in rows:
            raw = actual.fetchone()
            if raw is None:
                raise _CopyMismatch(f'Missing migrated row in {name}')
            row = list(raw)
            for offset in indexes:
                key = row[offset]
                if key is not None:
                    if not is_ref(key) or not 0 <= key[len(MAGIC)] < len(shards):
                        raise _CopyMismatch(f'Invalid migrated reference in {name}')
                    slot = key[len(MAGIC)]
                    value = shards[slot].execute('SELECT value FROM objects WHERE key=?', (key,)).fetchone()
                    if not value:
                        raise _CopyMismatch(f'Invalid migrated content in {name}')
                    try:
                        row[offset] = unpack(key, value[0])
                    except (ValueError, zlib.error) as exc:
                        raise _CopyMismatch(f'Invalid migrated payload in {name}') from exc
            if tuple(row) != expected:
                raise _CopyMismatch(f'Migrated contents differ in {name}')
            count += 1
        progress('verify:' + name, count)
    if actual.fetchone() is not None:
        raise _CopyMismatch(f'Extra migrated rows in {name}')


def _verify_references(db, store, progress=None, source=None):
    for name in FIELDS:
        columns, fields = routed_columns(db, name)
        prior_columns, original = routed_columns(source, name) if source is not None else ([], [])
        if not set(original).issubset(fields):
            raise _CopyMismatch(f'Missing migrated columns in {name}')
        if not fields:
            continue
        identity = [c for c in ('id', 'workspace_id', 'session_id', 'message_id', 'message_version_id')
                    if c in prior_columns and c in columns]
        projection = ','.join(f'x.{q(field)}' for field in fields)
        projection += ''.join(f',x.{q(c)}' for c in identity)
        if name in CHAT:
            projection += ',x.workspace_id,' + session_sql(name, 'x.')
        expected = _rows(source, name, original + identity, False, None) if original else iter(())
        prior = next(expected, None)
        offsets = [fields.index(c) + 1 for c in original]
        for count, row in enumerate(db.execute(f'SELECT x.rowid,{projection} FROM {q(name)} x ORDER BY x.rowid'), 1):
            slot = shard_number(*row[-2:]) if name in CHAT else 4
            for key in row[1:len(fields) + 1]:
                if key is not None:
                    if not is_ref(key) or key[len(MAGIC)] != slot:
                        raise LayoutError(f'Invalid or misrouted payload in {name}')
                    try:
                        store.read(key)
                    except RuntimeError as exc:
                        if str(exc) != 'Missing SQLite payload':
                            raise
                        raise _CopyMismatch('Missing SQLite payload') from exc
            # A valid key in the right shard can still belong to another row.
            # Only compare columns present before additive schema preparation.
            if prior and prior[0] == row[0]:
                start = len(fields) + 1
                if row[start:start + len(identity)] != prior[len(original) + 1:]:
                    raise _CopyMismatch(f'Payload owner changed in {name}')
                for i, value in zip(offsets, prior[1:]):
                    if row[i] != (None if value is None else key_for(slot, value)):
                        raise _CopyMismatch(f'Payload binding changed in {name}')
                prior = next(expected, None)
            if progress and count % MAX_BATCH == 0:
                progress('check:' + name, count)
        if prior:
            raise _CopyMismatch(f'Missing migrated row in {name}')


def _copy(source, root, state, progress):
    tables, indexes, other = _schema(source)
    generation = state['generation']
    with ExitStack() as stack:
        def open_target(index):
            db = stack.enter_context(closing(_target(root, state, index, tables, indexes, progress)))
            db.execute('PRAGMA synchronous=FULL')
            db.execute('PRAGMA cache_size=-8192')
            return db

        target = open_target(None)
        shards = [open_target(index) for index in range(len(FILES))]
        for name, (_, without) in tables.items():
            try:
                _copy_table(source, target, shards, name, without, progress)
            except sqlite3.DatabaseError as exc:
                exc.add_note(f'SQLite layout copy failed in {name}; the original database has not been replaced')
                raise
        for name, (_, without) in tables.items():
            _compare(source, target, shards, name, without, progress)
        _verify(target, progress, full=True)
        for shard in shards:
            _verify(shard, progress, full=True)
        with target:
            target.execute('BEGIN')
            if source.execute("SELECT 1 FROM sqlite_master WHERE name='sqlite_sequence'").fetchone():
                target.execute('DELETE FROM sqlite_sequence')
                target.executemany('INSERT INTO sqlite_sequence VALUES(?,?)', source.execute('SELECT * FROM sqlite_sequence'))
            for pragma in ('user_version', 'application_id'):
                target.execute(f'PRAGMA {pragma}={source.execute(f"PRAGMA {pragma}").fetchone()[0]}')
            for sql in other:
                target.execute(sql)
            target.execute(LAYOUT)
            target.execute('INSERT INTO _lg_layout VALUES(?,?)', (VERSION, generation))
            target.execute('DROP TABLE _lg_copy_identity')
            target.execute(f'DROP TABLE {CHECKPOINT}')
        progress('verified')


def _record(root, state):
    # Only small metadata is mirrored, never the source database. Either JSON
    # remains readable if a removable drive loses one directory entry.
    atomic_json(_regular(root / STATE), state)
    atomic_json(_regular(root / MIRROR), state)


def _state(root):
    damaged = False
    for name in (STATE, MIRROR):
        try:
            record = read_json(_regular(root / name))
        except (ValueError, DatabaseActivationError):
            damaged = True
            continue
        if record is None:
            continue
        if (record.get('version') != VERSION or record.get('files') != [CATALOG, *FILES]
                or not re.fullmatch('[a-f0-9]{32}', str(record.get('generation')))
                or record.get('phase') not in ('copy', 'prepare', 'switch', 'discard', 'active', 'ready', 'clean')
                or 'source' not in record or (record['source'] is not None and
                                             not re.fullmatch('[a-f0-9]{64}', str(record['source'])))):
            raise LayoutError('Unknown migration journal; no files removed')
        return record
    if damaged:
        raise LayoutError('Damaged migration journal; no files removed')


def _check_outputs(root, state):
    for name in state['files']:
        path = _regular(root / name)
        if path.exists() and _file_id(path) != state.get('owned', {}).get(name):
            if name in state.get('owned', {}) or path.stat().st_size:
                raise LayoutError(f'Unowned migration output: {name}')
        for suffix in SUFFIXES[1:]:
            if _regular(root / (name + suffix)).exists() and not path.exists():
                raise LayoutError('Unexpected orphaned staging sidecar')
        if path.is_file() and path.stat().st_size:
            try:
                with closing(_open(path)) as db:
                    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                    if not tables:
                        continue
                    if name == CATALOG:
                        generation = owner(db)
                        if not generation and '_lg_copy_identity' in tables:
                            generation = db.execute('SELECT generation FROM _lg_copy_identity').fetchone()[0]
                        if generation != state['generation']:
                            raise LayoutError('Mismatched staged catalogue')
                    elif 'identity' in tables:
                        verify_shard(db, state['generation'], FILES.index(name))
                    else:
                        raise LayoutError(f'Unowned migration output: {name}')
            except sqlite3.DatabaseError as exc:
                # A torn, previously claimed output may be rebuilt. An intact
                # database with unrelated identity must never be unlinked.
                if getattr(exc, 'sqlite_errorcode', 0) & 255 not in (sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB):
                    raise


def _legacy(path, index):
    return _regular(path.with_name(f'{path.name}.live-v1-{index}.sqlite'))


def _tail_digest(db):
    digest = hashlib.sha256()
    for row in db.execute('SELECT * FROM live_text ORDER BY workspace,session,message,version'):
        for value in (*row[:6], str(row[6]), row[7]):
            raw = value.encode() if isinstance(value, str) else value
            digest.update(len(raw).to_bytes(8, 'big'))
            digest.update(raw)
    return digest.hexdigest()


def _import_tails(path, root, state):
    # A killed pre-layout backend can have acknowledged deltas outside its
    # main WAL. Carry that exact frame, including its anchor, to its owner.
    hashes, frames = {}, {}
    for index in range(4):
        legacy = _legacy(path, index)
        if not legacy.exists():
            if str(index) in state.get('tails', {}) or str(index) in state.get('frames', {}):
                with closing(_open(root / FILES[index])) as dst:
                    if _tail_digest(dst) != state.get('frames', {}).get(str(index)):
                        raise LayoutError('Legacy checkpoint missing and staged copy is not verified')
                    frames[str(index)] = state['frames'][str(index)]
            continue
        # POSIX releases all process locks on an inode when any raw fd for it
        # closes. Keep the hash reader open until SQLite releases its writer.
        with legacy.open('rb') as stream, closing(_open(legacy)) as src, closing(_open(root / FILES[index])) as dst:
            if src.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0]:
                raise LayoutError('Legacy checkpoint file is busy')
            src.execute('BEGIN IMMEDIATE')
            src.execute('PRAGMA query_only=ON')
            _verify(src)
            tables = src.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            if not tables and not src.execute('SELECT 1 FROM sqlite_master').fetchone():
                # A crash before the first CREATE TABLE cannot have acknowledged frames.
                if str(index) in state.get('frames', {}):
                    raise LayoutError('A previously imported checkpoint was truncated')
                hashes[str(index)] = _hash(legacy, stream=stream)
                continue
            if tables != [('live_text',)]:
                raise LayoutError('Unknown legacy checkpoint file')
            with dst:
                dst.execute('DELETE FROM live_text')
                for row in src.execute('SELECT * FROM live_text'):
                    if shard_number(*row[:2]) != index or len(row[7]) > 1024**2:
                        raise LayoutError('Invalid legacy checkpoint owner or size')
                    content, events = json.loads(row[7])
                    if (not isinstance(content, str) or not events or events[-1]['id'] != row[5]
                            or any((e['workspace_id'], e['session_id'], e['message_id'], e['message_version_id']) != row[:4]
                                   or e['sequence'] != seq for seq, e in enumerate(events, row[6] - len(events) + 1))):
                        raise LayoutError('Invalid legacy checkpoint sequence')
                    dst.execute('INSERT INTO live_text VALUES(?,?,?,?,?,?,?,?)', row)
            frames[str(index)] = _tail_digest(src)
            if frames[str(index)] != _tail_digest(dst):
                raise LayoutError('Checkpoint transfer incomplete')
            hashes[str(index)] = _hash(legacy, stream=stream)
    state['tails'] = hashes
    state['frames'] = frames


def _clean_tails(path, state):
    for index in range(4):
        if not (digest := state.get('tails', {}).get(str(index))):
            continue
        file = _legacy(path, index)
        if not file.exists():
            continue
        expected = state.get('frames', {}).get(str(index))
        with closing(_open(file)) as src:
            if src.execute("SELECT 1 FROM sqlite_master WHERE name='live_text'").fetchone():
                if not expected or _tail_digest(src) != expected:
                    raise LayoutError('Cannot verify the original live checkpoint')
                with closing(_open(folder(path) / FILES[index])) as dst:
                    verify_shard(dst, state['generation'], index)
                    if _tail_digest(dst) != expected:
                        # Streams can be consumed after startup. Retain the old
                        # file unless each frame is still present or committed.
                        with closing(_open(path, 'ro')) as db:
                            for row in src.execute('SELECT * FROM live_text'):
                                saved = dst.execute('SELECT * FROM live_text WHERE workspace=? AND session=? '
                                                    'AND message=? AND version=?', row[:4]).fetchone()
                                if saved != row and not _tail_committed(db, row):
                                    raise LayoutError('Live checkpoint not accounted for; retaining original')
        with _publication_guard(file) as stream:
            if any(Path(str(file) + s).exists() for s in SUFFIXES[1:]) or _hash(file, stream=stream) != digest:
                raise LayoutError('A legacy checkpoint changed; not reclaiming it')
            file.unlink()


def _tail_committed(db, row):
    tables = [name for name in ('message_stream_events', 'message_stream_events_archive')
              if db.execute('SELECT 1 FROM sqlite_master WHERE type=\'table\' AND name=?', (name,)).fetchone()]
    return all(any(db.execute(f'SELECT 1 FROM {q(table)} WHERE workspace_id=? AND session_id=? '
                              'AND message_id=? AND message_version_id=? AND id=? AND sequence=?',
                              (*row[:4], event['id'], event['sequence'])).fetchone() for table in tables)
               for event in json.loads(row[7])[1])


def _discard(path, root, state):
    if (root / ORIGINAL).exists() or state['phase'] not in ('copy', 'prepare', 'switch', 'discard'):
        raise LayoutError('Cannot discard a published or interrupted cutover')
    _check_outputs(root, state)
    if any(not _legacy(path, int(i)).exists() for i in state.get('frames', {})):
        raise LayoutError('Refusing to discard the only copy of a legacy checkpoint')
    _record(root, {**state, 'phase': 'discard'})
    for name in state['files']:
        _remove(root, name)
    (root / MIRROR).unlink(missing_ok=True)
    (root / STATE).unlink(missing_ok=True)
    _sync(root)


def _prepared_intact(path, root, state, source, progress):
    name = CATALOG
    try:
        for name in state['files']:
            if not (root / name).is_file():
                raise LayoutError('Incomplete prepared SQLite output')
            with closing(_open(root / name)) as db:
                _verify(db, progress, full=True)
        name = 'payload references'
        with closing(_open(root / CATALOG)) as db, closing(PayloadStore(path, state['generation'], True)) as store:
            _verification_reads(db)
            for i in range(len(FILES)):
                _verification_reads(store.open(i))
            _verify_references(db, store, progress, source)
        return True
    except (sqlite3.Error, LayoutError, ValueError, zlib.error) as exc:
        if isinstance(exc, sqlite3.Error) and getattr(exc, 'sqlite_errorcode', 0) & 255 not in (
                sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB):
            raise
        print(f"[sqlite-layout] {state['phase']} rejected {name}: {type(exc).__name__}; rebuilding staged files",
              file=sys.stderr, flush=True)
        return False


def _activate(path, root, state, progress):
    _check_outputs(root, state)
    staged = root / CATALOG
    current = inspect_layout(staged)
    if not current or current[0] != state['generation']:
        raise LayoutError('Invalid pending SQLite catalogue')
    with closing(_open(staged)) as db:
        _verify(db, progress, full=True)
    with closing(_open(staged)) as db:
        if db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0]:
            raise LayoutError('Staging catalogue checkpoint is busy')
    if any(Path(str(staged) + s).exists() for s in SUFFIXES[1:]):
        raise LayoutError('Staging catalogue still has active sidecars')
    with closing(PayloadStore(path, current[0], True)) as store, ExitStack() as readers:
        for index in range(len(FILES)):
            _verify(store.open(index), progress, full=True)
        # Schema preparation can populate new fields after the source comparison.
        # Check the actual catalogue being published, even without an interruption.
        with closing(_open(staged)) as db:
            source = readers.enter_context(closing(_open(path))) if state['source'] else None
            if source is not None:
                _verification_reads(source)
            _verification_reads(db)
            _verify_references(db, store, progress, source)
        for i, expected in state.get('frames', {}).items():
            if _tail_digest(store.open(int(i))) != expected:
                raise LayoutError('Staged live checkpoint changed before cutover')
    with ExitStack() as guards:
        for index in range(4):
            legacy = _legacy(path, index)
            stream = guards.enter_context(_publication_guard(legacy)) if legacy.exists() else None
            if (any(Path(str(legacy) + s).exists() for s in SUFFIXES[1:]) or
                    (_hash(legacy, progress, stream=stream) if stream else None) != state.get('tails', {}).get(str(index))):
                raise LayoutError('Legacy checkpoint changed during migration; close older hosts and restart migration')
        handle = guards.enter_context(_publication_guard(path)) if path.exists() else None
        _publish(path, root, state, progress, handle)
    _sync(path.parent)
    _sync(root)
    progress('published')
    _record(root, {**state, 'phase': 'active'})


def _publish(path, root, state, progress, handle):
    staged, old = root / CATALOG, root / ORIGINAL
    if path.exists():
        if (not handle or old.exists() or not os.path.samestat(os.fstat(handle.fileno()), path.stat())
                or _hash(path, progress, stream=handle) != state['source']):
            raise LayoutError('SQLite source changed before cutover')
        verified = path.stat()
        for suffix in SUFFIXES[1:]:
            if Path(str(path) + suffix).exists():
                raise LayoutError('Close other SQLite connections before cutover')
        # Windows cannot replace an open destination. Use the journaled rename
        # path there, with the same recovery as a drive without hard links.
        try:
            if os.name == 'nt':
                path.rename(old)
            else:
                old.hardlink_to(path)
        except OSError as exc:
            if exc.errno not in (errno.EPERM, errno.ENOTSUP, errno.EACCES, errno.EINVAL, errno.ENOSYS) and getattr(exc, 'winerror', None) not in (1, 50):
                raise
            path.rename(old)
        _sync(root)
        progress('source-retired')
        retired = old.stat()
        if ((verified.st_dev, verified.st_ino, verified.st_size, verified.st_mtime_ns) !=
                (retired.st_dev, retired.st_ino, retired.st_size, retired.st_mtime_ns)
                or any(Path(str(path) + s).exists() for s in SUFFIXES[1:])
                or (path.exists() and not path.samefile(old))):
            raise LayoutError('SQLite source changed during cutover; refusing replacement')
    elif state['source'] and (not old.is_file() or _hash(old, progress) != state['source']):
        raise LayoutError('Cannot identify rollback source')
    if os.name == 'nt':
        staged.rename(path)  # fail if another process recreated the destination
    else:
        staged.replace(path)


def convert(path, prepare, *, reset=False, discard=False, notify=None):
    """Only the startup owner may call this, before opening the application pool."""
    path = _regular(path.parent.resolve() / path.name)
    root = folder(path)
    with _lease(root):
        state = _state(root)
        for temp in root.glob('migration*.tmp'):
            if re.fullmatch(r'migration(?:-recovery)?\.json\.\d+-\d+\.tmp', temp.name):
                _regular(temp).unlink(missing_ok=True)
        progress = Progress(root, notify)
        current = inspect_layout(path)
        if current:
            if discard or reset:
                raise LayoutError('Published generations cannot be reset')
            if state and state['generation'] != current[0]:
                raise LayoutError('SQLite catalogue generation mismatch')
            if state and state['phase'] == 'switch':
                _record(root, {**state, 'phase': 'active'})
            return current
        old = _regular(root / ORIGINAL)
        if state and state['phase'] == 'switch' and old.exists():
            if path.exists() and path.samefile(old):
                old.unlink()
            elif not path.exists():
                if (not state['source'] or _hash(old) != state['source'] or
                        any(Path(str(old) + s).exists() for s in SUFFIXES[1:])):
                    raise LayoutError('Cannot identify rollback source')
                old.rename(path)
                _sync(path.parent)
            _sync(root)
        if (root / ORIGINAL).exists() or (state and state['phase'] in ('active', 'ready', 'clean')):
            raise LayoutError('Missing or replaced active SQLite catalogue; refusing empty initialization')
        if state and state['source'] and not path.is_file():
            raise LayoutError('Migration source is missing')
        if state:
            _check_outputs(root, state)
        with ExitStack() as stack:
            source = None
            digest = None
            size = 0
            if path.exists():
                # Reserve the writer without modifying business data. A final
                # checkpoint includes committed frames from a killed old host.
                # Open the hash reader first, so it closes after SQLite: an
                # independent open/close during the transaction drops POSIX locks.
                stream = stack.enter_context(path.open('rb'))
                source = stack.enter_context(closing(_open(path)))
                if source.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0]:
                    raise LayoutError('Another SQLite participant is active')
                _verification_reads(source)
                source.execute('BEGIN IMMEDIATE')
                source.execute('PRAGMA query_only=ON')
                _verify(source, None if discard or reset else progress)
                digest = _hash(path, None if discard or reset else progress, stream=stream)
                size = (source.execute('PRAGMA page_count').fetchone()[0] - source.execute(
                    'PRAGMA freelist_count').fetchone()[0]) * source.execute('PRAGMA page_size').fetchone()[0]
            if state and (reset or discard or state['phase'] == 'discard' or state['source'] != digest):
                _discard(path, root, state)
                state = None
            staged = root / CATALOG
            if state and state['phase'] == 'copy':
                try:
                    prepared = inspect_layout(staged)
                except sqlite3.DatabaseError as exc:
                    if getattr(exc, 'sqlite_errorcode', 0) & 255 not in (sqlite3.SQLITE_CORRUPT, sqlite3.SQLITE_NOTADB):
                        raise
                    prepared = None
                if prepared:
                    if prepared[0] != state['generation']:
                        raise LayoutError('Mismatched staged catalogue')
                    state.update(phase='prepare')
                    _record(root, state)
            if state and state['phase'] in ('prepare', 'switch'):
                # A crash can leave a prepared, unpublished output damaged.
                # Rebuild only owned outputs while the verified source is held;
                # never reset a published catalogue or an unrelated generation.
                if not _prepared_intact(path, root, state, source, progress):
                    _discard(path, root, state)
                    state = None
            if discard:
                _regular(root / 'progress').unlink(missing_ok=True)
                return None
            if not state:
                for name in (CATALOG, *FILES, ORIGINAL):
                    for suffix in SUFFIXES:
                        if _regular(root / (name + suffix)).exists():
                            raise LayoutError(f'Unowned SQLite migration output: {name}')
                state = dict(version=VERSION, generation=uuid.uuid4().hex, files=[CATALOG, *FILES],
                             phase='copy', source=digest, source_bytes=size)
                _record(root, state)
            used = sum(p.stat().st_size for name in state['files'] if (p := _regular(root / name)).exists())
            _space(root, max(0, int(size * 1.1) - used) if state['phase'] == 'copy' else 0)
            if state['phase'] == 'switch':
                _import_tails(path, root, state)
                _record(root, state)
            if state['phase'] == 'copy':
                if source is None:
                    source = stack.enter_context(closing(sqlite3.connect(':memory:')))
                resuming = bool(state.get('owned'))
                try:
                    _copy(source, root, state, progress)
                except (_CopyMismatch, sqlite3.IntegrityError) as exc:
                    if not resuming:
                        raise
                    # A valid b-tree does not prove that its checkpoint still
                    # describes its rows. Retry once from the locked source.
                    print(f'[sqlite-layout] rebuilding inconsistent copy: {exc}', file=sys.stderr, flush=True)
                    _discard(path, root, state)
                    _space(root, int(size * 1.1))
                    state = dict(version=VERSION, generation=uuid.uuid4().hex, files=[CATALOG, *FILES],
                                 phase='copy', source=digest, source_bytes=size)
                    _record(root, state)
                    _copy(source, root, state, progress)
                state.update(phase='prepare')
                _record(root, state)
            if state['phase'] == 'prepare':
                for index, name in enumerate(FILES):
                    with closing(_open(root / name)) as db:
                        verify_shard(db, state['generation'], index)
                        db.execute(f'DROP TABLE IF EXISTS {CHECKPOINT}')
                        if db.execute('PRAGMA journal_mode=WAL').fetchone()[0] != 'wal':
                            raise LayoutError('SQLite shards require local WAL support')
                prepare(staged, path, state['generation'])
                _import_tails(path, root, state)
                with closing(_open(staged)) as db:
                    install_triggers(db)
                    _verify(db, progress, full=True)
                    if db.execute('PRAGMA journal_mode=WAL').fetchone() != ('wal',):
                        raise LayoutError('SQLite catalogue requires local WAL support')
                state.update(phase='switch')
                _record(root, state)
                progress('switch')
        _activate(path, root, state, progress)
        return inspect_layout(path)


def ready(path, *, days=7, now=None, healthy=True):
    """Only a healthy host may start the rollback clock or reclaim its own source."""
    path = path.resolve()
    root = folder(path)
    if not root.exists():
        return
    now = time.time() if now is None else now
    with _lease(root):
        state = _state(root)
        if not state or state['phase'] not in ('active', 'ready') or (not healthy and state['phase'] == 'active'):
            return
        current = inspect_layout(path)
        if not current or current[0] != state['generation']:
            raise LayoutError('Refusing cleanup of a different generation')
        _regular(root / 'progress').unlink(missing_ok=True)
        _clean_tails(path, state)
        old = _regular(root / ORIGINAL)
        if state['phase'] == 'active':
            state.update(phase='ready' if old.exists() else 'clean', ready_at=now)
            _record(root, state)
        if state['phase'] != 'ready':
            return
        if now - state['ready_at'] < days * 86400 and shutil.disk_usage(root).free >= 2 * RESERVE:
            return
        if old.exists():
            if _hash(old) != state['source'] or any(Path(str(old) + s).exists() for s in SUFFIXES[1:]):
                raise LayoutError('Rollback source changed; not reclaiming')
            with closing(_open(path, 'ro')) as db, closing(PayloadStore(path, current[0], True)) as store:
                _verify(db, full=True)
                for i in range(len(FILES)):
                    _verify(store.open(i), full=True)
                _verify_references(db, store)
            _remove(root, ORIGINAL)
        _record(root, {**state, 'phase': 'clean'})


def collect_unused(path, *, now=None, limit=2048):
    """Reclaim immutable objects only after old catalogue readers have drained.

    Mark outside the write lock. A successful TRUNCATE checkpoint excludes
    readers of older WAL snapshots. If a writer publishes even one change
    during marking, abandon this round rather than retrying under load.
    """
    path = path.resolve()
    root = folder(path)
    now = time.time() if now is None else now
    with _lease(root):
        state = _state(root)
        if not state or state['phase'] not in ('ready', 'clean') or now < state.get('gc_after', 0):
            return 0
        if shutil.disk_usage(root).free < RESERVE:
            return 0
        with closing(_open(path)) as db, closing(PayloadStore(path, state['generation'])) as store:
            if owner(db) != state['generation'] or db.execute('PRAGMA journal_mode').fetchone() != ('wal',):
                return 0
            db.execute('PRAGMA busy_timeout=0')
            db.execute('PRAGMA temp_store=FILE')
            db.execute('CREATE TEMP TABLE used(key BLOB PRIMARY KEY) WITHOUT ROWID')
            version = db.execute('PRAGMA main.data_version').fetchone()
            with db:
                for name in FIELDS:
                    _, fields = routed_columns(db, name)
                    for field in fields:
                        db.execute(f'INSERT OR IGNORE INTO used SELECT {q(field)} FROM {q(name)} '
                                   f'WHERE typeof({q(field)})=\'blob\'')
            unused = []
            for slot in range(len(FILES)):
                shard = store.open(slot)
                shard.execute('PRAGMA busy_timeout=0')
                for key, in shard.execute('SELECT key FROM objects'):
                    if not is_ref(key) or key[len(MAGIC)] != slot:
                        raise LayoutError('Unknown SQLite object; cleanup cancelled')
                    if not db.execute('SELECT 1 FROM used WHERE key=?', (key,)).fetchone():
                        unused.append((slot, key))
                        if len(unused) >= limit:
                            break
                if len(unused) >= limit:
                    break
            if unused:
                if db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0]:
                    return 0
                with db:
                    db.execute('BEGIN IMMEDIATE')
                    if db.execute('PRAGMA main.data_version').fetchone() != version:
                        return 0
                    for slot in {slot for slot, _ in unused}:
                        with store.open(slot) as shard:
                            shard.executemany('DELETE FROM objects WHERE key=?',
                                              ((key,) for index, key in unused if index == slot))
            for shard in store.connections.values():
                shard.execute('PRAGMA incremental_vacuum(256)').fetchall()
            _record(root, {**state, 'gc_after': now + (300 if len(unused) >= limit else 86400)})
            return len(unused)


def status(path):
    path = _regular(path.parent.resolve() / path.name)
    root = folder(path)
    if root.is_symlink() or root.resolve() != root:
        raise LayoutError('Refusing redirected SQLite layout directory')
    state = _state(root)
    layout = inspect_layout(path)
    result = {'published': bool(layout), 'phase': state['phase'] if state else 'untracked',
              'source_bytes': state.get('source_bytes') if state else None,
              'rollback_bytes': 0, 'files': {}}
    for name in (CATALOG, *FILES, ORIGINAL):
        file = _regular(root / name)
        if not file.exists():
            continue
        if name == ORIGINAL:
            result['rollback_bytes'] = file.stat().st_size
            continue
        info = result['files'][name] = {'bytes': file.stat().st_size}
        if state and state['phase'] == 'copy':
            with closing(_open(file, 'ro')) as db:
                if db.execute('SELECT 1 FROM sqlite_master WHERE name=?', (CHECKPOINT,)).fetchone():
                    info['rows'] = dict(db.execute(f'SELECT name,rows FROM {CHECKPOINT}'))
    return result
