"""On-demand inventory of one owner's managed local objects. Never on the chat path."""
from __future__ import annotations

from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import timedelta
import hashlib
import os
import re
import stat
from uuid import uuid4

from sqlalchemy import select

from app.core.errors import AppError
from app.domain.migration_models import MigrationFileItem
from app.domain.models import ContentBlob, FileRecord, SessionWorkspaceEntry, Workspace, utc_now
from app.providers.local.storage import safe_filename
from app.repositories.audit import AuditRepository
from app.services.object_lifecycle import serialize_storage

_UPLOAD = re.compile(r'[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}-[a-zA-Z0-9._-]+')
_BLOB = re.compile(r'([a-f0-9]{64})(?:\.[a-f0-9]{32})?')


def managed_key(workspace, key, digest=None):
    parts = key.split('/')
    if len(parts) == 2 and parts[0] == workspace == safe_filename(workspace):
        return bool(_UPLOAD.fullmatch(parts[1]))
    if len(parts) != 4 or parts[0] != 'blobs' or parts[1] not in (workspace, workspace[:8]):
        return False
    match = _BLOB.fullmatch(parts[3])
    return bool(match and parts[2] == parts[3][:2] and (digest is None or digest == match[1]))


def file_digest(path):
    with path.open('rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest()


def _stamp(s):
    return s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_nlink


def _token(*fields):
    return hashlib.sha256(repr(fields).encode()).hexdigest()


def changed():
    return AppError(409, 'cleanup_changed', '文件或引用已变化，请重新扫描')


@dataclass
class Candidate:
    key: str
    stamp: tuple
    item: dict
    source: str | None = None
    source_stamp: tuple | None = None
    digest: str | None = None


def reserved_keys(db, keys, *, exclude_blob_workspace=None):
    reserved = set()
    for model, column in ((FileRecord, FileRecord.object_key), (ContentBlob, ContentBlob.object_key),
                          (MigrationFileItem, MigrationFileItem.source_key), (MigrationFileItem, MigrationFileItem.target_key)):
        query = select(column).where(column.in_(keys))
        if model is ContentBlob and exclude_blob_workspace is not None:
            query = query.where(ContentBlob.workspace_id != exclude_blob_workspace)
        reserved.update(db.scalars(query))
    return reserved


class StorageInventory:
    def __init__(self, cleaner):
        self.db, self.workspace = cleaner.db, cleaner.workspace
        self.root, self.actor = cleaner.storage.root, cleaner.actor
        self.owner = cleaner.context.workspace.owner_user_id == self.actor
        self.objects = {}
        self.missing = {}
        self.issues = []
        self.candidates = {}
        self.bytes = 0
        self.logical = 0
        self.hashes = {}

    def _digest(self, key):
        if key not in self.hashes:
            path = self.root / key
            try:
                if path.resolve() != path or _stamp(path.stat()) != self.objects[key]:
                    raise changed()
                self.hashes[key] = file_digest(path)
                if _stamp(path.stat()) != self.objects[key]:
                    raise changed()
            except FileNotFoundError as exc:
                raise changed() from exc
        return self.hashes[key]

    def _directories(self):
        ws = self.workspace
        if safe_filename(ws) != ws:
            return
        yield self.root / ws
        prefixes = {ws}
        if not self.db.scalar(select(Workspace.id).where(Workspace.id != ws, Workspace.id.startswith(ws[:8], autoescape=True))):
            prefixes.add(ws[:8])
        for prefix in prefixes:
            folder = self.root / 'blobs' / prefix
            if folder.is_dir() and folder.resolve() == folder:
                for child in folder.iterdir():
                    if re.fullmatch('[0-9a-f]{2}', child.name):
                        yield child

    def _disk(self):
        seen = set()
        for folder in self._directories():
            if not folder.is_dir() or folder.resolve() != folder:
                continue
            with os.scandir(folder) as entries:
                for entry in entries:
                    key = f'{folder.relative_to(self.root).as_posix()}/{entry.name}'
                    if not managed_key(self.workspace, key):
                        continue
                    try:
                        s = (os.stat(entry.path, follow_symlinks=False) if os.name == 'nt'
                             else entry.stat(follow_symlinks=False))
                    except FileNotFoundError:
                        continue
                    if not stat.S_ISREG(s.st_mode):
                        continue
                    self.objects[key] = _stamp(s)
                    identity = (s.st_dev, s.st_ino) if s.st_ino else key
                    if identity not in seen:
                        self.bytes += s.st_size
                        seen.add(identity)

    def _add(self, key, kind, name, source=None, digest=None):
        stamp = self.objects[key]
        source_stamp = self.objects.get(source)
        token = _token(self.workspace, kind, key, stamp, source, source_stamp, digest)
        item = dict(id=token, kind=kind, name=name, size_bytes=stamp[2], session=None)
        self.candidates[token] = Candidate(key, stamp, item, source, source_stamp, digest)

    def scan(self):
        if not self.owner:
            return self
        self._disk()
        db, ws = self.db, self.workspace
        cutoff = (utc_now() - timedelta(days=7)).timestamp() * 1_000_000_000
        registered = set()
        groups = defaultdict(list)
        names = {}
        refs = Counter(db.scalars(select(SessionWorkspaceEntry.blob_sha256).where(SessionWorkspaceEntry.workspace_id == ws)))
        for model in (FileRecord, ContentBlob):
            extra = FileRecord.original_name if model is FileRecord else ContentBlob.id
            rows = db.execute(select(model.object_key, model.sha256, model.size_bytes, extra).where(model.workspace_id == ws))
            for key, digest, size, name in rows:
                if model is FileRecord:
                    self.logical += size
                    names[key] = name
                if key in registered or not managed_key(ws, key, digest):
                    continue
                registered.add(key)
                stamp = self.objects.get(key)
                if not stamp or stamp[2] != size:
                    if model is ContentBlob and not refs[digest]:
                        continue
                    token = _token(ws, key, digest, size)
                    self.missing[token] = (key, digest, size)
                elif size:
                    groups[digest].append(key)

        # Only hash possible duplicates and recovery sources, never the entire library.
        lost_sizes = {size for _, _, size in self.missing.values()}
        lost_digests = {digest for _, digest, _ in self.missing.values()}
        sizes = {self.objects[keys[0]][2] for keys in groups.values()}
        unregistered = [key for key, stamp in self.objects.items() if key not in registered
                        and stamp[4] == 1 and stamp[3] < cutoff]
        reserved = set()
        for start in range(0, len(unregistered), 400):
            reserved.update(reserved_keys(db, unregistered[start:start+400]))
        spare = defaultdict(list)
        for key in unregistered:
            if key in reserved:
                continue
            size = self.objects[key][2]
            digest = self._digest(key) if size in sizes or size in lost_sizes else None
            if digest:
                spare[digest].append(key)
            if digest in lost_digests:
                continue
            label = key.partition('/')[2][37:] if not key.startswith('blobs/') else key.split('/')[-1][:12]
            if digest and digest in groups:
                source = groups[digest][0]
                if self._digest(source) == digest:
                    self._add(key, 'redundant', names.get(source, label), source, digest)
                    continue
            self._add(key, 'unregistered', label)

        for digest, keys in groups.items():
            if len(keys) < 2:
                continue
            # Prefer the published original. A separate legacy blob with the
            # same digest is protected from GC by that publication.
            published = sorted(k for k in keys if k in names)
            if not published:
                continue
            source = max(published, key=lambda k: self.objects[k][4])
            if not any(k != source and self.objects[k][4] == 1 for k in keys) or self._digest(source) != digest:
                continue
            for key in keys:
                if key == source:
                    continue
                s = self.objects[key]
                if s[4] == 1 and s[3] < cutoff and s[0] == self.objects[source][0] and self._digest(key) == digest:
                    self._add(key, 'duplicate', names.get(key, names[source]), source, digest)

        for token, (key, digest, size) in self.missing.items():
            sources = groups[digest] + spare[digest]
            source = next((k for k in sources if self.objects[k][2] == size and self._digest(k) == digest), None)
            name = names.get(key)
            if not name:
                name = db.scalar(select(SessionWorkspaceEntry.path).where(
                    SessionWorkspaceEntry.workspace_id == ws, SessionWorkspaceEntry.blob_sha256 == digest,
                ).limit(1))
            self.issues.append(dict(id=token, name=name or digest[:12], size_bytes=size,
                                    references=refs[digest], recoverable=bool(source)))
            self.missing[token] = (key, digest, size, source)
        return self

    def check(self, candidates, removing):
        keys = {c.key for c in candidates}
        sources = {c.source for c in candidates if c.source}
        if sources & removing:
            raise changed()
        registered = {}
        all_keys = list(keys | sources)
        for start in range(0, len(all_keys), 400):
            batch = all_keys[start:start+400]
            for model in (FileRecord, ContentBlob):
                for key, workspace, digest in self.db.execute(select(
                    model.object_key, model.workspace_id, model.sha256,
                ).where(model.object_key.in_(batch))):
                    if workspace != self.workspace or registered.setdefault(key, digest) != digest:
                        raise changed()
            for column in (MigrationFileItem.source_key, MigrationFileItem.target_key):
                if self.db.scalar(select(column).where(column.in_(batch)).limit(1)):
                    raise changed()
        for candidate in candidates:
            for key, stamp in ((candidate.key, candidate.stamp), (candidate.source, candidate.source_stamp)):
                if not key:
                    continue
                path = self.root / key
                try:
                    if path.resolve() != path or _stamp(path.stat()) != stamp:
                        raise changed()
                except FileNotFoundError as exc:
                    raise changed() from exc
            if candidate.source and registered.get(candidate.source) != candidate.digest:
                raise changed()
            if candidate.item['kind'] == 'duplicate':
                if registered.get(candidate.key) != candidate.digest:
                    raise changed()
            elif candidate.key in registered:
                raise changed()

    def restore(self, token, upload=None):
        if token not in self.missing:
            raise changed()
        key, digest, size, source = self.missing[token]
        path = self.root / key
        if path.resolve() != path or self.root not in path.parents or path.is_symlink():
            raise changed()
        path.parent.mkdir(parents=True, exist_ok=True)
        temp = path.with_name(f'.{uuid4().hex}.restore')
        backup = path.with_name(f'.{uuid4().hex}.replaced')
        replaced = False
        spare = False
        try:
            if upload is not None:
                h = hashlib.sha256()
                with temp.open('xb') as out:
                    while block := upload.file.read(1024 * 1024):
                        if out.tell() + len(block) > size:
                            raise AppError(422, 'restore_mismatch', '内容与原文件不一致，请选择原件。')
                        h.update(block)
                        out.write(block)
                if h.hexdigest() != digest or temp.stat().st_size != size:
                    raise AppError(422, 'restore_mismatch', '内容与原文件不一致，请选择原件。')
            elif source:
                if (self.root / source).resolve() != self.root / source:
                    raise changed()
                os.link(self.root / source, temp)
                if file_digest(temp) != digest:
                    raise changed()
            else:
                raise changed()
            serialize_storage(self.db)
            if not any(self.db.scalar(select(model.id).where(model.workspace_id == self.workspace,
                       model.object_key == key, model.sha256 == digest, model.size_bytes == size))
                       for model in (FileRecord, ContentBlob)):
                raise changed()
            if path.resolve() != path or path.is_symlink():
                raise changed()
            if source and upload is None:
                spare = not reserved_keys(self.db, [source])
            if path.exists():
                if (path.stat().st_size == size or _stamp(path.stat()) != self.objects.get(key)
                        or path.stat().st_nlink != 1):
                    raise changed()
                os.link(path, backup)
            os.replace(temp, path)
            replaced = True
            AuditRepository(self.db, self.workspace).record(actor_id=self.actor, action='library.restore',
                resource_type='workspace', resource_id=self.workspace, details={'id': token})
            self.db.commit()
        except Exception:
            if replaced:
                if backup.exists():
                    os.replace(backup, path)
                else:
                    path.unlink(missing_ok=True)
            self.db.rollback()
            raise
        finally:
            temp.unlink(missing_ok=True)
            backup.unlink(missing_ok=True)
        if spare:
            original = self.root / source
            if original.is_file() and original.samefile(path):
                original.unlink(missing_ok=True)
        return {'status': 'restored'}
