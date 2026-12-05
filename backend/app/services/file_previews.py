"""Workspace-scoped, bounded cache of offline Office PDF and playable audio previews."""
from __future__ import annotations

import hashlib
import os
import time
from pathlib import Path
from threading import BoundedSemaphore
from typing import TYPE_CHECKING
from uuid import uuid4

from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.errors import AppError
from app.core.file_lock import InterProcessFileLock
from app.domain.models import FileRecord
from app.providers.remote.sandbox import SandboxBackendError, SandboxBackendUnavailable
from app.services.im_media import _is_silk_bytes, convert_audio_with_ffmpeg, decode_silk_to_wav
from app.services.sandbox import SandboxTaskService

if TYPE_CHECKING:
    from app.providers.ports.storage import StorageBackend

OFFICE_PREVIEW_EXTENSIONS = {".doc", ".xls", ".ppt", ".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp", ".rtf"}
CACHE_MAX_BYTES = 512 * 1024 * 1024
CACHE_TTL_SECONDS = 24 * 60 * 60
PRUNE_INTERVAL_SECONDS = 60.0
MAX_AUDIO_PREVIEW_BYTES = 32 * 1024 * 1024
_AMR_HEADERS = (b"#!AMR\n", b"#!AMR-WB\n")
_last_prune_by_dir: dict[Path, float] = {}
# Bound concurrent heavy conversions in-process while allowing cache hits and independent files to proceed.
_CONVERSION_SLOTS = BoundedSemaphore(2)


def preview_path(settings: Settings, workspace_id: str, file: FileRecord) -> Path:
    workspace = hashlib.sha256(workspace_id.encode()).hexdigest()
    digest = hashlib.sha256(f"office-pdf-v1:{file.id}:{file.sha256}".encode()).hexdigest()
    return settings.storage_root / ".previews" / workspace / f"{digest}.pdf"


def audio_preview_path(settings: Settings, workspace_id: str, file: FileRecord) -> Path:
    workspace = hashlib.sha256(workspace_id.encode()).hexdigest()
    digest = hashlib.sha256(f"audio-wav-v1:{file.id}:{file.sha256}".encode()).hexdigest()
    return settings.storage_root / ".previews" / workspace / f"{digest}.wav"


def preview_lock(target: Path) -> InterProcessFileLock:
    return InterProcessFileLock(target.with_suffix(f"{target.suffix}.lock"))


def _touch_cache(path: Path) -> None:
    try:
        os.utime(path, None)
    except OSError:
        pass


def delete_file_preview(settings: Settings, workspace_id: str, file: FileRecord) -> None:
    for target in (
        preview_path(settings, workspace_id, file),
        audio_preview_path(settings, workspace_id, file),
    ):
        with preview_lock(target):
            target.unlink(missing_ok=True)


class FilePreviewService:
    def __init__(self, db: Session, workspace_id: str, actor_id: str, settings: Settings):
        self.db, self.workspace_id, self.actor_id, self.settings = db, workspace_id, actor_id, settings

    def office_pdf(self, file: FileRecord) -> Path:
        if Path(file.original_name).suffix.casefold() not in OFFICE_PREVIEW_EXTENSIONS:
            raise AppError(415, "office_preview_unsupported", "This file has no Office PDF preview")
        if file.size_bytes > self.settings.max_document_parse_bytes:
            raise AppError(413, "office_preview_limit", "This file exceeds the server document conversion limit")
        path = preview_path(self.settings, self.workspace_id, file)
        if path.is_file():
            _touch_cache(path)
            return path
        with preview_lock(path):
            if path.is_file():
                _touch_cache(path)
                return path
            with _CONVERSION_SLOTS:
                try:
                    payload = SandboxTaskService(self.db, self.workspace_id, self.actor_id, self.settings).office_pdf_preview(file)
                except SandboxBackendUnavailable as exc:
                    raise AppError(503, "office_preview_unavailable", "Office 预览服务尚未就绪，请更新并启动文档转换沙箱。") from exc
                except SandboxBackendError as exc:
                    raise AppError(422, "office_preview_failed", "Office 转换失败；文件可能损坏、加密，或转换沙箱需要更新。") from exc
                self._write_cached(path, payload)
        return path

    def playable_audio_wav(self, file: FileRecord, storage: StorageBackend) -> Path | None:
        """Return a cached browser-playable WAV for non-browser codecs (e.g. SILK v3, AMR)."""
        if file.size_bytes <= 0 or file.size_bytes > MAX_AUDIO_PREVIEW_BYTES:
            return None
        path = audio_preview_path(self.settings, self.workspace_id, file)
        if path.is_file() and path.stat().st_size > 0:
            _touch_cache(path)
            return path
        header = b"".join(storage.iter_bytes(file.object_key, offset=0, length=min(16, file.size_bytes)))
        is_silk = _is_silk_bytes(header)
        is_amr = any(header.startswith(magic) for magic in _AMR_HEADERS) or (
            Path(file.original_name).suffix.casefold() == ".amr"
        )
        if not is_silk and not is_amr:
            return None
        with preview_lock(path):
            if path.is_file() and path.stat().st_size > 0:
                _touch_cache(path)
                return path
            with _CONVERSION_SLOTS:
                raw_bytes = storage.read_bytes(file.object_key, MAX_AUDIO_PREVIEW_BYTES)
                if is_silk:
                    wav_bytes = decode_silk_to_wav(raw_bytes, sample_rate=24_000)
                else:
                    wav_bytes = convert_audio_with_ffmpeg(raw_bytes, src_ext=".amr", dst_ext=".wav", sample_rate=16_000)
                if not wav_bytes:
                    return None
                self._write_cached(path, wav_bytes)
        return path

    def _write_cached(self, path: Path, payload: bytes) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(f".{uuid4().hex}.tmp")
        try:
            temporary.write_bytes(payload)
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)
        self._prune(path)

    def _prune(self, current: Path) -> None:
        now = time.monotonic()
        last = _last_prune_by_dir.get(current.parent, 0.0)
        if now - last < PRUNE_INTERVAL_SECONDS:
            return
        _last_prune_by_dir[current.parent] = now
        candidates = sorted(
            [p for pattern in ("*.pdf", "*.wav") for p in current.parent.glob(pattern)],
            key=lambda path: path.stat().st_mtime,
        )
        total = sum(path.stat().st_size for path in candidates)
        for path in candidates:
            if path == current:
                continue
            stat = path.stat()
            if total > CACHE_MAX_BYTES or time.time() - stat.st_mtime > CACHE_TTL_SECONDS:
                try:
                    path.unlink(missing_ok=True)
                    total -= stat.st_size
                except OSError:
                    pass  # A Windows reader may still hold the file open.
