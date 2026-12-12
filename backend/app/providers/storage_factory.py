from __future__ import annotations

import time
import os
from pathlib import Path
from threading import Lock

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.errors import AppError
from app.domain.migration_models import InfrastructureBinding
from app.providers.local.storage import LocalObjectStorageProvider
from app.providers.minio_storage import MinioObjectStorageProvider
from app.providers.ports.storage import ObjectStoragePort

_STORAGE_CACHE_TTL_SECONDS = 5.0
_STORAGE_CACHE_LOCK = Lock()
_STORAGE_CACHE: dict[tuple[str, str], tuple[float, ObjectStoragePort]] = {}


def _active_binding(db,workspace_id):
    return db.scalar(select(InfrastructureBinding).where(
        InfrastructureBinding.workspace_id==workspace_id,InfrastructureBinding.capability=='object_storage',
        InfrastructureBinding.role=='active',InfrastructureBinding.status=='active',
        InfrastructureBinding.write_enabled.is_(True)))


def native_reader_source(db,workspace_id,settings,object_key):
    """Private worker envelope: selection only, no filesystem or network I/O here."""
    binding=_active_binding(db,workspace_id)
    if binding is None: return {'kind':'local','root':str(settings.storage_root),'object_key':object_key}
    if binding.provider_kind=='local':
        root=binding.locator.get('root')
        if not isinstance(root,str) or not root: raise AppError(503,'storage_binding_invalid','Active local storage has no root')
        return {'kind':'local','root':root,'object_key':object_key}
    if binding.provider_kind=='minio':
        values={name:os.getenv('LEARNGRAPH_MINIO_'+name.upper(),'').strip()
                for name in ('endpoint','access_key','secret_key','bucket')}
        if not all(values.values()): raise AppError(503,'minio_unavailable','MinIO configuration is incomplete')
        return {'kind':'minio',**values,'secure':os.getenv('LEARNGRAPH_MINIO_SECURE','true').casefold() not in {'0','false','no'},
                'ca_file':os.getenv('SSL_CERT_FILE') or None,'object_key':object_key}
    raise AppError(503,'storage_provider_unavailable','Unsupported object-storage provider')


def invalidate_object_storage_cache(workspace_id: str | None = None) -> None:
    with _STORAGE_CACHE_LOCK:
        if workspace_id is None:
            _STORAGE_CACHE.clear()
        else:
            for key in [k for k in _STORAGE_CACHE if k[0] == workspace_id]:
                _STORAGE_CACHE.pop(key, None)


def object_storage_provider(
    db: Session,
    workspace_id: str,
    settings: Settings,
) -> ObjectStoragePort:
    cache_key = (workspace_id, str(settings.storage_root))
    now = time.monotonic()
    with _STORAGE_CACHE_LOCK:
        cached = _STORAGE_CACHE.get(cache_key)
        if cached is not None and now < cached[0]:
            return cached[1]

    binding = _active_binding(db,workspace_id)
    if binding is None:
        provider: ObjectStoragePort = LocalObjectStorageProvider(settings.storage_root)
    elif binding.provider_kind == "local":
        root = binding.locator.get("root")
        if not isinstance(root, str) or not root:
            raise AppError(503, "storage_binding_invalid", "Active local storage binding has no root")
        provider = LocalObjectStorageProvider(Path(root))
    elif binding.provider_kind == "minio":
        provider = MinioObjectStorageProvider()
    else:
        raise AppError(503, "storage_provider_unavailable", "Active object-storage provider is unsupported")

    with _STORAGE_CACHE_LOCK:
        if len(_STORAGE_CACHE) > 256:
            _STORAGE_CACHE.clear()
        _STORAGE_CACHE[cache_key] = (now + _STORAGE_CACHE_TTL_SECONDS, provider)
    return provider

