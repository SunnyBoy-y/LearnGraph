"""Keep storage ownership aligned with the SQLAlchemy transaction that created it."""
from __future__ import annotations

import logging
from dataclasses import dataclass, field

from sqlalchemy import event, select, text
from sqlalchemy.orm import Session

from app.domain.models import ContentBlob, FileRecord
from app.providers.local.storage import LocalObjectStorageProvider
from app.providers.minio_storage import MinioObjectStorageProvider

log = logging.getLogger(__name__)
_PENDING = 'storage.pending_objects'


@dataclass
class _Changes:
    created: list = field(default_factory=list)
    retired: list = field(default_factory=list)
    serialized: bool = False


def _changes(db):
    tx = db.get_nested_transaction() or db.get_transaction() or db.begin()
    return db.info.setdefault(_PENDING, {}).setdefault(tx, _Changes())


def serialize_storage(db):
    # Acquire the SQLite writer / existing PostgreSQL writer scope BEFORE the
    # identity lookup. Avoid taking a separate lock for each package member.
    changes = _changes(db)
    if not changes.serialized:
        db.execute(text('UPDATE content_blobs SET ref_count=ref_count WHERE 1=0'))
        changes.serialized = True


def track_created(db, storage, key):
    # Only fresh, uniquely allocated keys belong here, never a reused object.
    _changes(db).created.append((storage, key))


def retire_unshared(db, storage, key):
    serialize_storage(db)
    if not db.scalar(select(ContentBlob.id).where(ContentBlob.object_key == key)):
        _changes(db).retired.append((storage, key))


def _discard(objects):
    for storage, key in objects:
        try:
            storage.delete(key)
        except Exception:
            log.warning('Storage object pending reconciliation: %s', key, exc_info=True)


@event.listens_for(Session, 'after_commit')
def _committed(db):
    pending = db.info.get(_PENDING)
    if not pending:
        return
    tx = db.get_nested_transaction() or db.get_transaction()
    changes = pending.pop(tx, None)
    if not changes:
        return
    if tx.nested:
        parent = pending.setdefault(tx.parent, _Changes())
        parent.created.extend(changes.created)
        parent.retired.extend(changes.retired)
    else:
        _discard(changes.retired)


@event.listens_for(Session, 'after_transaction_end')
def _ended(db, tx):
    pending = db.info.get(_PENDING)
    if pending is None:
        return
    # Includes session.close(), which need not emit after_rollback. Committed
    # changes were removed above; a flush subtransaction owns no objects.
    changes = pending.pop(tx, None)
    if changes:
        _discard(changes.created)
    if not pending:
        db.info.pop(_PENDING, None)


def available(storage, obj):
    if isinstance(storage, LocalObjectStorageProvider):
        try:
            path = storage._resolve(obj.object_key)
            return path.is_file() and path.stat().st_size == obj.size_bytes
        except FileNotFoundError:
            return False
    if isinstance(storage, MinioObjectStorageProvider):
        return storage.has_size(obj.object_key, obj.size_bytes)
    return True


def find_blob(db, workspace, digest):
    return db.scalar(select(ContentBlob).where(
        ContentBlob.workspace_id == workspace, ContentBlob.sha256 == digest,
    ).execution_options(populate_existing=True))


def find_file(db, workspace, digest):
    return db.scalar(select(FileRecord).where(
        FileRecord.workspace_id == workspace, FileRecord.sha256 == digest,
        FileRecord.lifecycle_status == 'active', FileRecord.storage_status == 'stored',
    ).order_by(FileRecord.created_at, FileRecord.id).limit(1).execution_options(populate_existing=True))
