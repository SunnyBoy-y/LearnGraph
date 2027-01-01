"""Per-session SQLite transactions for live answers between catalogue commits.

The catalogue owns the message, version, billing and terminal state. The shard
owns the live answer boundary and text extending one committed prefix.
Each tail carries the original event IDs so replay after a crash is idempotent.
"""
from __future__ import annotations

import json
import logging
import sqlite3
from contextlib import closing
from dataclasses import dataclass
from datetime import datetime
from functools import lru_cache
from pathlib import Path

from sqlalchemy import URL, create_engine, event, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.pool import NullPool

from app.core.config import get_settings
from app.core.sqlite_shards import FILES, LIVE_TABLE, folder, shard_number, verify_shard
from app.core.database import SQLITE_JOURNAL_TIMEOUT_SECONDS, install_sqlite_write_gate, sqlite_write_gate_busy
from app.domain.models import MessagePartRecord, MessageStreamEvent, MessageVersion


logger = logging.getLogger(__name__)
SHARDS = 4  # On-disk routing version v1; do not resize without draining old tails.
MAX_BYTES = 1024 * 1024
MAX_EVENTS = 384
_SCHEMA = LIVE_TABLE
_MATCH = 'workspace=? AND session=? AND message=? AND version=?'
_EVENT_FIELDS = frozenset(('id', 'workspace_id', 'session_id', 'message_id', 'message_version_id',
                           'part_id', 'sequence', 'event_type', 'payload', 'created_at'))


class UnreadableCheckpoint(Exception):
    """The primary cannot safely terminalize this stream yet."""


def should_stage(mode: bool | str) -> bool:
    # A hint only: both routes are durable even if ownership changes before
    # the write. An idle primary needs neither a second WAL nor later cleanup.
    return mode is True or (mode == 'auto' and sqlite_write_gate_busy())


def _root(db) -> Path | None:
    bind = db.get_bind()
    if bind.dialect.name != 'sqlite':
        return None
    name = bind.url.database
    if not name or name == ':memory:' or name.startswith(('file:', '//', '\\\\')):
        return None
    root = Path(name).resolve()
    return None if str(root).startswith(('\\\\', '//')) else root


def _path(root: Path, index: int) -> Path:
    return root.with_name(f'{root.name}.live-v1-{index}.sqlite')


def shard_path(db, workspace: str, session: str) -> Path | None:
    root = _root(db)
    if root is None:
        return None
    index = shard_number(workspace, session)
    if getattr(db.get_bind().dialect, 'layout_id', None):
        return folder(root) / FILES[index]
    return _path(root, index)


@lru_cache(maxsize=16)
def _engine(path: Path):
    # Never register the primary's capture/migration hooks on a journal.
    # NullPool also permits desktop backup/restore to close the directory.
    fixed = path.name in FILES
    def connect():
        return sqlite3.connect(path.as_uri() + ('?mode=rw' if fixed else '?mode=rwc'), uri=True,
                               timeout=SQLITE_JOURNAL_TIMEOUT_SECONDS, check_same_thread=False)

    engine = create_engine(URL.create('sqlite', database=str(path)), poolclass=NullPool,
                           hide_parameters=True, creator=connect)

    @event.listens_for(engine, 'connect')
    def setup(conn, record):
        if (conn.execute('PRAGMA journal_mode').fetchone()[0] != 'wal'
                and conn.execute('PRAGMA journal_mode=WAL').fetchone()[0] != 'wal'):
            raise OSError('Live journal requires a local WAL database')
        conn.execute('PRAGMA synchronous=FULL')
        conn.execute('PRAGMA secure_delete=ON')

    install_sqlite_write_gate(engine, journal=True)
    return engine


@dataclass(frozen=True)
class Tail:
    path: Path
    key: tuple[str, str, str, str]
    anchor: str
    content: str
    events: list[dict]

    @property
    def last(self):
        return self.events[-1]

    def records(self):
        return [MessageStreamEvent(**item) for item in self.events]

    def project(self, part):
        if part.get('id') != self.last['part_id']:
            return part
        data = dict(part.get('data') or {})
        if self.events[0]['event_type'] == 'answer.started':
            data['kind'] = 'final_answer'
        return dict(part, content=self.content, status='streaming', data=data)

    def remove(self) -> None:
        # Only delete our exact generation, never a later flush from a worker.
        try:
            if self.path.is_file() and not self.path.is_symlink():
                with _engine(self.path).begin() as conn:
                    conn.exec_driver_sql(f'DELETE FROM live_text WHERE {_MATCH} AND tail_id=?',
                                         (*self.key, self.last['id']))
        except (OSError, SQLAlchemyError):
            logger.warning('Deferred live journal cleanup', exc_info=True)


def start_answer(db, anchor: str, event: dict, content: str) -> Tail | None:
    if not getattr(db.get_bind().dialect, 'layout_id', None) or not _boundary(event):
        return None
    return _write_frame(db, anchor, [event], content)


def _boundary(event):
    payload = event['payload']
    return (event['event_type'] == 'answer.started' and bool(event['part_id'])
            and payload.get('final_part_id') == event['part_id']
            and payload.get('data') == {'kind': 'final_answer'})


def stage(db, anchor: str, snapshots: list[dict], content: str) -> Tail | None:
    return _write_frame(db, anchor, snapshots, content)


def _write_frame(db, anchor: str, snapshots: list[dict], content: str) -> Tail | None:
    """Return only after durable publication. A miss means commit to primary now."""
    if not snapshots or len(snapshots) > MAX_EVENTS or len(content) > MAX_BYTES:
        return None
    first = snapshots[0]
    key = tuple(first[name] for name in ('workspace_id', 'session_id', 'message_id', 'message_version_id'))
    try:
        path = shard_path(db, *key[:2])
        if path is None or path.is_symlink() or get_settings().sqlite_read_only:
            return None
        events = list(snapshots)
        tail = Tail(path, key, anchor, content, events)
        body = json.dumps([content, [dict(item, created_at=item['created_at'].isoformat()) for item in events]],
                          ensure_ascii=False, separators=(',', ':')).encode()
        if len(body) > MAX_BYTES:
            return None
        with _engine(path).begin() as conn:
            generation = getattr(db.get_bind().dialect, 'layout_id', None)
            if generation:
                verify_shard(conn.connection.driver_connection, generation, shard_number(*key[:2]))
            else:
                conn.exec_driver_sql(_SCHEMA)
            changed = conn.exec_driver_sql('''INSERT INTO live_text VALUES(?,?,?,?,?,?,?,?)
                ON CONFLICT(workspace,session,message,version) DO UPDATE SET
                anchor=excluded.anchor, tail_id=excluded.tail_id, sequence=excluded.sequence, body=excluded.body
                WHERE excluded.sequence>live_text.sequence OR excluded.tail_id=live_text.tail_id''',
                (*key, anchor, tail.last['id'], tail.last['sequence'], body))
            if not changed.rowcount:
                return None
        return tail
    except (OSError, SQLAlchemyError, UnicodeError):
        logger.warning('Live checkpoint unavailable; flushing the transaction to its assigned storage')
        return None


def read_tail(db, workspace: str, session: str, message: str, version: str) -> Tail | None:
    path = shard_path(db, workspace, session)
    if path is None:
        return None
    if path.is_symlink():
        raise OSError('Live journal cannot be a symbolic link')
    try:
        path.stat()
    except FileNotFoundError:
        return None
    key = (workspace, session, message, version)
    # Open existing files read-only, including in companion processes. A failed
    # first creation may leave an empty SQLite file, never an acknowledged row.
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro', uri=True, timeout=.5)) as conn:
        if generation := getattr(db.get_bind().dialect, 'layout_id', None):
            verify_shard(conn, generation, shard_number(workspace, session))
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='live_text'").fetchone():
            return None
        row = conn.execute(f'SELECT anchor,tail_id,sequence,substr(body,1,?) FROM live_text WHERE {_MATCH}',
                           (MAX_BYTES + 1, *key)).fetchone()
    if not row:
        return None
    anchor, last_id, sequence, body = row
    if not isinstance(body, bytes) or len(body) > MAX_BYTES:
        raise ValueError('Invalid live journal size')
    content, events = json.loads(body)
    if (not isinstance(events, list) or not events or not isinstance(content, str) or len(events) > MAX_EVENTS or
            events[-1]['id'] != last_id):
        raise ValueError('Invalid live journal frame')
    seen = set()
    for seq, item in enumerate(events, sequence - len(events) + 1):
        if not isinstance(item, dict) or not isinstance(item.get('payload'), dict):
            raise ValueError('Invalid live journal event')
        owner = tuple(item[name] for name in ('workspace_id', 'session_id', 'message_id', 'message_version_id'))
        boundary = item is events[0] and generation and _boundary(item)
        if (owner != key or not isinstance(item['id'], str) or not item['id'] or item['id'] in seen
                or item['id'] == anchor or item.keys() != _EVENT_FIELDS
                or item['sequence'] != seq or item['part_id'] != events[0]['part_id']
                or not boundary and (item['event_type'] != 'part.delta'
                    or item['payload']['part']['type'] != 'text'
                    or item['payload']['part']['id'] != item['part_id'])):
            raise ValueError('Invalid live journal ownership or sequence')
        seen.add(item['id'])
        item['created_at'] = datetime.fromisoformat(item['created_at'])
    return Tail(path, key, anchor, content, events)


def extends(tail: Tail, last_event) -> bool:
    return (last_event is not None and last_event.id == tail.anchor
            and last_event.sequence + 1 == tail.events[0]['sequence'])


def live_tail(db, workspace: str, session: str, message: str, version: str | None = None,
              *, recovering: bool = False) -> Tail | None:
    """A committed prefix always wins over a newer-looking detached file."""
    path = shard_path(db, workspace, session)
    if path is None or (not recovering and not path.is_file()):
        return None
    if version is None:
        version = db.scalar(select(MessageVersion.id).where(
            MessageVersion.workspace_id == workspace, MessageVersion.message_id == message,
            MessageVersion.status.in_(('pending', 'streaming')),
        ).order_by(MessageVersion.version.desc()).limit(1))
        if version is None:
            return None
    try:
        tail = read_tail(db, workspace, session, message, version)
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError, IndexError, RuntimeError) as exc:
        if recovering:
            raise UnreadableCheckpoint from exc
        logger.warning('Live progress unavailable; reading the primary checkpoint')
        return None
    if tail is None:
        return None
    latest = db.execute(select(MessageStreamEvent.id, MessageStreamEvent.sequence).join(
        MessageVersion, MessageVersion.id == MessageStreamEvent.message_version_id,
    ).where(
        MessageVersion.workspace_id == workspace, MessageVersion.message_id == message,
        MessageVersion.status.in_(('pending', 'streaming')), MessageVersion.id == version,
        MessageStreamEvent.workspace_id == workspace, MessageStreamEvent.message_id == message,
        MessageStreamEvent.session_id == session,
    ).order_by(MessageStreamEvent.sequence.desc()).limit(1)).first()
    return tail if extends(tail, latest) else None


def restore(db, message, version) -> Tail | None:
    """Join the existing orphan-recovery transaction, with no new provider call."""
    tail = live_tail(db, message.workspace_id, message.session_id, message.id, version.id, recovering=True)
    if tail is None:
        return None
    part = db.get(MessagePartRecord, tail.last['part_id'])
    if (part is None or part.message_version_id != version.id or part.workspace_id != message.workspace_id
            or part.part_type != 'text' or part.status not in ('pending', 'streaming')):
        return None
    part.content = message.content = tail.content
    if tail.events[0]['event_type'] == 'answer.started':
        part.data = {**(part.data or {}), 'kind': 'final_answer'}
    message.parts = [tail.project(p) for p in message.parts or []]
    db.add_all(tail.records())
    db.flush()
    return tail


def reap_finished(db) -> None:
    """Recover the cleanup window after a crash *following* primary commit.

    Never acquire the primary writer while holding a shard writer. Check all
    keys against the primary and compare the exact tail ID before removal.
    """
    root = _root(db)
    if root is None or get_settings().sqlite_read_only:
        return
    for index in range(SHARDS):
        path = folder(root) / FILES[index] if getattr(db.get_bind().dialect, 'layout_id', None) else _path(root, index)
        if not path.is_file() or path.is_symlink():
            continue
        try:
            with _engine(path).connect() as conn:
                candidates = conn.exec_driver_sql(
                    'SELECT workspace,session,message,version,tail_id FROM live_text LIMIT 512'
                ).all()
            if not candidates:
                continue
            active = set(db.scalars(select(MessageVersion.id).where(
                MessageVersion.id.in_([row.version for row in candidates]),
                MessageVersion.status.in_(('pending', 'streaming')),
            )))
            finished = [tuple(row) for row in candidates if row.version not in active]
            if finished:
                with _engine(path).begin() as conn:
                    conn.exec_driver_sql(f'DELETE FROM live_text WHERE {_MATCH} AND tail_id=?', finished)
        except (OSError, SQLAlchemyError):
            logger.warning('Could not prune live journal shard %d', index)
