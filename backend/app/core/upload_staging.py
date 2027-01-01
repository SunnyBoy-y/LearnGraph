"""Only temporary upload namespaces are eligible for time-based reclamation."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import shutil
import time
from pathlib import Path

from app.core.config import Settings
from app.core.file_lock import InterProcessFileLock


logger = logging.getLogger(__name__)
SESSION_NAME = re.compile(r"[0-9a-f]{32}(?:\.assembling)?")
PARTIAL_NAME = re.compile(r"[0-9a-f]{32}\.part")
TRANSCODE_NAME = re.compile(r"av-[0-9a-f]{32}-[a-z0-9_]{8}")


def staging_lock(workspace: Path) -> InterProcessFileLock:
    return InterProcessFileLock(workspace / ".staging.lock")


def _local_child(path: Path) -> bool:
    return not path.is_symlink() and path.resolve() == path


def reserved_upload_bytes(workspace: Path) -> int:
    """Count declared sizes, not just bytes already received, under the staging lock."""
    total = 0
    for entry in workspace.iterdir():
        if not SESSION_NAME.fullmatch(entry.name) or not _local_child(entry):
            continue
        try:
            meta = json.loads((entry / "meta.json").read_text(encoding="utf-8"))
            total += max(0, int(meta["total_size"]))
        except (OSError, ValueError, KeyError, TypeError, OverflowError):
            # A crashed init or a finishing assembly can leave no readable manifest.
            continue
    return total


def cleanup_uploads(settings: Settings, *, now: float | None = None, limit: int = 128) -> int:
    root = Path(settings.storage_root).expanduser().resolve()
    timestamp = time.time() if now is None else now
    removed = 0
    partials = root / ".upload_writes"
    if partials.is_dir() and _local_child(partials):
        for path in partials.iterdir():
            if removed >= limit:
                return removed
            try:
                if (PARTIAL_NAME.fullmatch(path.name) and _local_child(path) and path.is_file()
                        and timestamp - path.stat().st_mtime >= settings.upload_incomplete_ttl_seconds):
                    path.unlink()
                    removed += 1
            except FileNotFoundError:
                continue
            except OSError:
                logger.warning("Temporary upload cleanup deferred", exc_info=True)
    # Normal exits use TemporaryDirectory; a killed worker can leave a job behind.
    # Keep well beyond the encoder's 15-minute execution deadline.
    jobs = root / '.chat-transcodes'
    if jobs.is_dir() and _local_child(jobs):
        for path in jobs.iterdir():
            if removed >= limit:
                return removed
            try:
                if (TRANSCODE_NAME.fullmatch(path.name) and path.is_dir() and _local_child(path)
                        and timestamp - path.stat().st_mtime >= 3600):
                    shutil.rmtree(path)
                    removed += 1
            except FileNotFoundError:
                continue
            except OSError:
                logger.warning('Media cleanup deferred', exc_info=True)
    chunks = root / ".chunk_uploads"
    if not chunks.is_dir() or not _local_child(chunks):
        return removed
    for workspace in chunks.iterdir():
        if not workspace.is_dir() or not _local_child(workspace):
            continue
        for path in workspace.iterdir():
            if removed >= limit:
                return removed
            if not SESSION_NAME.fullmatch(path.name) or not path.is_dir() or not _local_child(path):
                continue
            try:
                # Recheck activity under the same lock as PUT, abort and the
                # atomic handoff to completion. No open DB or object-store scan.
                with staging_lock(workspace):
                    if not path.is_dir() or not _local_child(path):
                        continue
                    ttl = (settings.upload_draft_ttl_seconds
                           if not path.suffix and (path / ".ready").is_file()
                           else settings.upload_incomplete_ttl_seconds)
                    if timestamp - path.stat().st_mtime >= ttl:
                        shutil.rmtree(path)
                        removed += 1
            except FileNotFoundError:
                continue
            except OSError:
                logger.warning("Chunk cleanup deferred", exc_info=True)
    return removed


async def upload_cleanup_scheduler(stop: asyncio.Event, settings: Settings) -> None:
    while not stop.is_set():
        interval = settings.upload_cleanup_interval_seconds
        try:
            batch = 128
            removed = await asyncio.to_thread(cleanup_uploads, settings, limit=batch)
            if removed:
                logger.info("Reclaimed %d expired uploads", removed)
            if removed == batch:
                interval = 1
        except Exception:
            logger.exception("Upload cleanup deferred")
        try:
            await asyncio.wait_for(stop.wait(), timeout=interval)
        except TimeoutError:
            pass
