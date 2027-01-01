"""Immutable SQLite payloads. The relational catalogue publishes references last.

Payloads have exactly one owner. A lost catalogue commit can leave unreferenced
objects but cannot make a half-written object visible. Never attach a second WAL
database to the catalogue transaction. Keep an ordinary single-file interchange
format for explicit site exports, maintenance snapshots and PostgreSQL migration.
"""
from __future__ import annotations

import hashlib
import sqlite3
import sys
import time
import zlib
from contextlib import closing
from pathlib import Path

from sqlalchemy.dialects.sqlite.base import SQLiteCompiler

from app.core.sqlite_capture import quoted as q


VERSION = 1
FILES = ('chat-00.db', 'chat-01.db', 'chat-02.db', 'chat-03.db', 'learning.db')
MAGIC = b'LG\x00v1:'
CHAT = {
    'messages': ('content', 'parts', 'provider_trace'),
    'message_versions': ('provider_trace',),
    'message_parts': ('content', 'data'),
    'message_stream_events': ('payload',),
    'message_stream_events_archive': ('payload',),
    'provider_response_states': ('response_items', 'agent_response_items'),
}
LEARNING = {
    'graphs': ('cover_svg',), 'graph_nodes': ('description', 'teaching_strategy'),
    'graph_revisions': ('before', 'after'), 'knowledge_scans': ('observations',),
    'exercises': ('prompt', 'options', 'answer_key', 'explanation', 'rubric_json', 'metadata_json'),
    'practice_sessions': ('source_metadata', 'report_json'),
    'answer_records': ('answer', 'feedback', 'evaluation_json'),
}
FIELDS = {**CHAT, **LEARNING}
LIVE_TABLE = '''CREATE TABLE IF NOT EXISTS live_text(
    workspace TEXT NOT NULL, session TEXT NOT NULL, message TEXT NOT NULL,
    version TEXT NOT NULL, anchor TEXT NOT NULL, tail_id TEXT NOT NULL,
    sequence INTEGER NOT NULL, body BLOB NOT NULL,
    PRIMARY KEY(workspace,session,message,version)) WITHOUT ROWID'''


def folder(path: Path) -> Path:
    return path.with_name(path.name + '.shards')


def owner(db):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE name='_lg_layout'").fetchone():
        return None
    row = db.execute('SELECT version,generation FROM _lg_layout').fetchone()
    if not row or row[0] != VERSION or not isinstance(row[1], str) or len(row[1]) != 32:
        raise RuntimeError('Invalid or unsupported SQLite layout')
    return row[1]


def shard_number(workspace, session):
    if not workspace or not session:
        raise ValueError('Cannot route a message without its workspace and session')
    return hashlib.blake2s(f'{workspace}\0{session}'.encode()).digest()[0] % 4


def key_for(index, value):
    if isinstance(value, bytes):
        kind, raw = b'b', value
    elif isinstance(value, str):
        kind, raw = b't', value.encode('utf-8')
    else:
        kind, raw = b'n', repr(value).encode('ascii')
    return MAGIC + bytes([index]) + kind + hashlib.sha256(raw).digest()


def is_ref(value):
    return isinstance(value, bytes) and len(value) == len(MAGIC) + 34 and value.startswith(MAGIC)


def pack(value):
    if isinstance(value, str) and 512 <= len(value) <= 16 * 1024**2:
        raw = value.encode('utf-8')
        if len(raw) <= 16 * 1024**2:
            compressed = zlib.compress(raw, 1)
            if len(compressed) < len(raw) * .85:
                return compressed
    return value


def unpack(key, value):
    if key[len(MAGIC) + 1] == ord('t') and isinstance(value, bytes):
        decoder = zlib.decompressobj()
        raw = decoder.decompress(value, 16 * 1024**2 + 1)
        if not decoder.eof or decoder.unused_data or len(raw) > 16 * 1024**2:
            raise ValueError('Corrupted compressed SQLite payload')
        value = raw.decode('utf-8')
    if key_for(key[len(MAGIC)], value) != key:
        raise ValueError('Damaged SQLite payload')
    return value


def create_shard(db, generation, index):
    db.execute('CREATE TABLE identity(version INTEGER, generation TEXT, slot INTEGER)')
    db.execute('INSERT INTO identity VALUES(?,?,?)', (VERSION, generation, index))
    db.execute('CREATE TABLE objects(key BLOB PRIMARY KEY, value NOT NULL)')
    if index < 4:
        db.execute(LIVE_TABLE)


def verify_shard(db, generation, index):
    if db.execute('SELECT * FROM identity').fetchall() != [(VERSION, generation, index)]:
        raise RuntimeError(f'Wrong SQLite shard generation: {FILES[index]}')


def routed_columns(db, name):
    columns = [r[1] for r in db.execute(f'PRAGMA main.table_info({q(name)})')]
    return columns, [c for c in FIELDS.get(name, ()) if c in columns]


def session_sql(name, prefix):
    if name in LEARNING:
        return 'NULL'
    if name in ('messages', 'message_stream_events', 'message_stream_events_archive'):
        return prefix + 'session_id'
    if name == 'message_versions':
        return f'(SELECT session_id FROM messages WHERE id={prefix}message_id)'
    return ('(SELECT m.session_id FROM message_versions v JOIN messages m ON m.id=v.message_id '
            f'WHERE v.id={prefix}message_version_id)')


def route_sql(name, prefix):
    return '4' if name in LEARNING else f'lg_slot({prefix}workspace_id,{session_sql(name, prefix)})'


def trigger_definitions(db):
    # AFTER triggers retain SQLAlchemy's affected-row counts, cascades, rowid,
    # optimistic updates and foreign keys. Internal reference updates terminate
    # even with recursive_triggers=ON. BLOB references are not user TEXT/JSON.
    for name in FIELDS:
        columns, fields = routed_columns(db, name)
        if not fields:
            continue
        if name in CHAT and 'workspace_id' not in columns:
            raise ValueError(f'Missing routing columns: {name}')
        changed = ' OR '.join(f"typeof(NEW.{q(c)}) NOT IN ('blob','null')" for c in fields)
        assignments = ','.join(f'{q(c)}=lg_store({route_sql(name, "NEW.")},NEW.{q(c)})' for c in fields)
        for operation in ('INSERT', 'UPDATE OF ' + ','.join(map(q, fields))):
            trigger = '_lg_payload_' + name + '_' + operation.split()[0]
            yield trigger, f'''CREATE TRIGGER {q(trigger)} AFTER {operation} ON {q(name)}
                WHEN {changed} BEGIN UPDATE {q(name)} SET {assignments} WHERE rowid=NEW.rowid; END'''


def missing_triggers(db):
    installed = dict(db.execute("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name GLOB '_lg_payload_*'"))
    return {name: sql for name, sql in trigger_definitions(db) if installed.get(name) != sql}


def install_triggers(db, *, repair=False):
    missing = missing_triggers(db)
    for name, sql in missing.items():
        db.execute(f'DROP TRIGGER IF EXISTS {q(name)}')
        db.execute(sql)
    if repair and missing:
        # Additive migrations can introduce new JSON defaults on historical
        # rows. Route those defaults through the same transactional store.
        for name in FIELDS:
            if not any(f'_lg_payload_{name}_{op}' in missing for op in ('INSERT', 'UPDATE')):
                continue
            _, fields = routed_columns(db, name)
            inline = ' OR '.join(f"typeof({q(c)}) NOT IN ('blob','null')" for c in fields)
            field = q(fields[0])
            db.execute(f'UPDATE {q(name)} SET {field}={field} WHERE {inline}')


class ShardCompiler(SQLiteCompiler):
    """Select through transparent logical views, but leave DML/DDL on real tables."""

    def visit_table(self, table, asfrom=False, iscrud=False, **kwargs):
        sql = super().visit_table(table, asfrom=asfrom, iscrud=iscrud, **kwargs)
        if (not asfrom or iscrud or table.schema or table.name not in self.dialect.layout_tables
                or kwargs.get('ashint')):
            return sql
        enclosing = kwargs.get('enclosing_alias')
        alias = '' if enclosing is not None and enclosing.element is table else ' AS ' + sql
        return q('_lg_read_' + table.name) + alias


class PayloadStore:
    def __init__(self, path: Path, generation: str, readonly=False):
        self.root = folder(path)
        self.generation = generation
        self.readonly = readonly
        self.connections = {}
        self.pending = {}
        self.managed = False
        self.cache = {}
        self.cache_size = 0
        self.metrics = None

    def open(self, index):
        if index not in self.connections:
            path = self.root / FILES[index]
            if path.is_symlink() or path.resolve() != path or not path.is_file():
                raise RuntimeError(f'Missing or redirected SQLite shard: {path.name}')
            mode = 'ro' if self.readonly else 'rw'
            db = sqlite3.connect(path.as_uri() + '?mode=' + mode, uri=True, check_same_thread=False)
            try:
                verify_shard(db, self.generation, index)
                db.execute('PRAGMA cache_size=-2048')
                db.execute('PRAGMA busy_timeout=2000')
                if not self.readonly:
                    db.execute('PRAGMA synchronous=FULL')
                    db.execute('PRAGMA journal_size_limit=8388608')
            except BaseException:
                db.close()
                raise
            self.connections[index] = db
        return self.connections[index]

    def store(self, index, value):
        if value is None or is_ref(value):
            return value
        key = key_for(index, value)
        self.pending.setdefault(index, {})[key] = value
        if not self.managed:
            # Direct DB-API callers do not emit the SQLAlchemy commit event.
            self.flush()
        return key

    def read(self, key):
        if not is_ref(key):
            return key
        index = key[len(MAGIC)]
        if key in self.pending.get(index, {}):
            return self.pending[index][key]
        if key in self.cache:
            return self.cache[key]
        row = self.open(index).execute('SELECT value FROM objects WHERE key=?', (key,)).fetchone()
        if row is None:
            raise RuntimeError('Missing SQLite payload')
        value = unpack(key, row[0])
        size = sys.getsizeof(value) + 128
        if self.managed and self.cache_size + size <= 512 * 1024:
            self.cache[key] = value
            self.cache_size += size
        return value

    def reset(self):
        self.managed = False
        self.pending.clear()
        self.cache.clear()
        self.cache_size = 0

    def write(self, index, values):
        started = time.perf_counter()
        shard = self.open(index)
        changes = shard.total_changes
        with shard:
            shard.executemany('INSERT OR IGNORE INTO objects VALUES(?,?)',
                              ((key, pack(value)) for key, value in values.items()))
        if self.metrics and shard.total_changes != changes:
            self.metrics('payload_write_transactions', 1)
            self.metrics('payload_write_ms', (time.perf_counter() - started) * 1000)

    def prewrite(self, rows, dialect, *, chat_slot=None):
        # Only directly routable, already populated fields. This is an
        # optimization; defaults, Core SQL, later ORM changes and races with
        # collection are always covered by the authoritative commit below.
        batches = {}
        owners = {}
        for obj in rows if chat_slot is None else ():
            data = vars(obj)
            if obj.__tablename__ in ('messages', 'message_stream_events') and data.get('session_id') and data.get('workspace_id'):
                index = shard_number(data['workspace_id'], data['session_id'])
                for field in (('id',) if obj.__tablename__ == 'messages' else ('message_id', 'message_version_id')):
                    if data.get(field):
                        owners[data['workspace_id'], data[field]] = index
        for obj in rows:
            data = vars(obj)
            table = obj.__table__
            if table.name in LEARNING:
                index = 4
            elif chat_slot is not None:
                index = chat_slot
            elif table.name in ('messages', 'message_stream_events') and data.get('session_id') and data.get('workspace_id'):
                index = shard_number(data['workspace_id'], data['session_id'])
            else:
                index = owners.get((data.get('workspace_id'), data.get('message_id') or data.get('message_version_id')))
                if index is None:
                    continue
            for field in FIELDS[table.name]:
                if field not in table.c or data.get(field) is None:
                    continue
                column = table.c[field]
                processor = column.type.dialect_impl(dialect).bind_processor(dialect)
                value = processor(data[field]) if processor else data[field]
                if isinstance(value, str):
                    batches.setdefault(index, {})[key_for(index, value)] = value
        for index, values in batches.items():
            self.write(index, values)

    def flush(self):
        for index, values in self.pending.items():
            # Recheck under the catalogue writer lock. A prewrite may have
            # been collected while this connection was waiting for its turn.
            shard = self.open(index)
            keys = list(values)
            for start in range(0, len(keys), 256):
                batch = keys[start:start + 256]
                placeholders = ','.join('?' for _ in batch)
                for key, in shard.execute(f'SELECT key FROM objects WHERE key IN ({placeholders})', batch):
                    del values[key]
            if values:
                self.write(index, values)
        self.pending.clear()

    def close(self):
        self.reset()
        for db in self.connections.values():
            db.close()
        self.connections.clear()

    def register(self, db, dialect):
        db.create_function('lg_slot', 2, shard_number, deterministic=True)
        db.create_function('lg_value', 1, self.read)
        if not self.readonly:
            def store(index, value):
                if not db.in_transaction:
                    raise RuntimeError('Sharded writes require an explicit transaction')
                return self.store(index, value)
            db.create_function('lg_store', 2, store)
        # Overflow connections share the DDL, never a connection or any data.
        # Invalidate it after an additive migration on this catalogue.
        schema = db.execute('PRAGMA main.schema_version').fetchone()[0]
        cached = getattr(dialect, 'layout_views', None)
        if cached is None or cached[0] != schema:
            views = []
            for name in FIELDS:
                columns, fields = routed_columns(db, name)
                if fields:
                    projection = ','.join(f'lg_value({q(c)}) AS {q(c)}' if c in fields else q(c) for c in columns)
                    views.append(f'CREATE TEMP VIEW {q("_lg_read_" + name)} AS SELECT {projection} FROM main.{q(name)}')
            cached = dialect.layout_views = (schema, tuple(views))
        for sql in cached[1]:
            db.execute(sql)


def connect_store(db, record, path, dialect, readonly):
    generation = owner(db)
    if not generation:
        if getattr(dialect, 'layout_id', None):
            raise RuntimeError('SQLite catalogue replaced; refusing unsharded writes')
        return
    if generation != getattr(dialect, 'layout_id', generation):
        raise RuntimeError('SQLite catalogue changed; restart required')
    store = PayloadStore(path, generation, readonly)
    store.register(db, dialect)
    record.info['lg_store'] = store


def configure_engine(engine, path, generation, tables, *, readonly=False, metrics=None):
    from sqlalchemy import event

    dialect = engine.dialect
    if getattr(dialect, 'layout_id', None) == generation:
        return
    if getattr(dialect, 'layout_id', None):
        raise RuntimeError('A layout change requires a full restart')
    dialect.layout_id = generation
    dialect.layout_tables = set(tables) & FIELDS.keys()
    dialect.statement_compiler = ShardCompiler
    engine.clear_compiled_cache()

    @event.listens_for(engine, 'connect')
    def register(db, record):
        if readonly:
            db.execute('PRAGMA query_only=OFF')
        connect_store(db, record, path, dialect, readonly)
        record.info['lg_store'].metrics = metrics
        if readonly:
            db.execute('PRAGMA query_only=ON')

    @event.listens_for(engine, 'close')
    def close(_db, record):
        if store := record.info.pop('lg_store', None):
            store.close()

    @event.listens_for(engine, 'begin')
    def begin(connection):
        connection.info['lg_store'].managed = True

    @event.listens_for(engine, 'commit')
    def flush(connection):
        store = connection.info['lg_store']
        store.managed = False
        try:
            store.flush()
        except BaseException as exc:
            store.reset()
            connection.connection.driver_connection.rollback()
            if isinstance(exc, sqlite3.OperationalError):
                from sqlalchemy.exc import OperationalError
                raise OperationalError('commit SQLite shard', (), exc) from exc
            raise
        store.reset()

    @event.listens_for(engine, 'rollback')
    def rollback(connection):
        if store := connection.info.get('lg_store'):
            store.reset()

    @event.listens_for(engine, 'checkin')
    def checkin(_db, record):
        if store := record.info.get('lg_store'):
            store.reset()


def backup_into(live, copy, source: Path, **kwargs):
    """Pin the catalogue and its dependencies until the copy is self-contained."""
    started = not live.in_transaction
    if started:
        live.execute('BEGIN')
    try:
        generation = owner(live)
        if generation:
            with closing(PayloadStore(source.resolve(), generation, True)) as store:
                for index in range(4):
                    if store.open(index).execute('SELECT 1 FROM live_text LIMIT 1').fetchone():
                        raise RuntimeError('SQLite streams are still being settled; retry backup after recovery')
        live.backup(copy, **kwargs)
        if generation:
            _materialize(copy, source.resolve(), generation)
    finally:
        if started:
            live.rollback()


def unpack_snapshot(path: Path, source: Path):
    """Materialize an offline catalogue copy, never the running database."""
    if path.samefile(source):
        raise ValueError('Cannot unpack a live SQLite catalogue in place')
    with closing(sqlite3.connect(path)) as db:
        if generation := owner(db):
            _materialize(db, source.resolve(), generation)


def _materialize(db, source, generation):
    with closing(PayloadStore(source, generation, readonly=True)) as store, db:
        db.create_function('lg_value', 1, store.read)
        triggers = list(db.execute("SELECT name,sql FROM sqlite_master WHERE type='trigger'"))
        db.execute('BEGIN IMMEDIATE')
        for name, _ in triggers:
            db.execute(f'DROP TRIGGER {q(name)}')
        for name in FIELDS:
            _, fields = routed_columns(db, name)
            if fields:
                setters = ','.join(f'{q(c)}=lg_value({q(c)})' for c in fields)
                db.execute(f'UPDATE {q(name)} SET {setters}')
        db.execute('DROP TABLE _lg_layout')
        for name, sql in triggers:
            if not name.startswith('_lg_payload_'):
                db.execute(sql.replace('lg_value(new.content)', 'new.content').replace('lg_value(m.content)', 'm.content'))
