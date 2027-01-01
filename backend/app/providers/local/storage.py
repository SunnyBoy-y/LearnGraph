from __future__ import annotations

import hashlib
import re
from collections.abc import AsyncIterator, Iterator
from pathlib import Path
from uuid import uuid4

from starlette.concurrency import run_in_threadpool

from app.core.errors import AppError
from app.providers.ports.storage import StoredObject


_SAFE_NAME = re.compile(r"[^A-Za-z0-9._-]+")


def safe_filename(value: str) -> str:
    name = Path(value).name
    cleaned = _SAFE_NAME.sub("_", name).strip("._")
    return cleaned[:120] or "upload.bin"


class LocalObjectStorageProvider:
    def __init__(self, root: Path) -> None:
        self.root = root.resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def _resolve(self, object_key: str) -> Path:
        candidate = (self.root / object_key).resolve()
        if self.root not in candidate.parents:
            raise AppError(400, "invalid_object_key", "Object key escapes storage root")
        return candidate

    async def store(
        self,
        workspace_id: str,
        original_name: str,
        chunks: AsyncIterator[bytes],
        max_bytes: int,
    ) -> StoredObject:
        object_key = f"{safe_filename(workspace_id)}/{uuid4()}-{safe_filename(original_name)}"
        target = await run_in_threadpool(self._resolve, object_key)
        partial = await run_in_threadpool(self._resolve, f".upload_writes/{uuid4().hex}.part")
        digest = hashlib.sha256()
        size = 0

        def open_target():
            target.parent.mkdir(parents=True, exist_ok=True)
            partial.parent.mkdir(parents=True, exist_ok=True)
            return partial.open("xb")

        output = await run_in_threadpool(open_target)
        def write_chunk(chunk):
            digest.update(chunk)
            output.write(chunk)

        try:
            try:
                async for chunk in chunks:
                    size += len(chunk)
                    if size > max_bytes:
                        raise AppError(413, "file_too_large", f"File exceeds {max_bytes} bytes")
                    await run_in_threadpool(write_chunk, chunk)
            finally:
                await run_in_threadpool(output.close)
            await run_in_threadpool(partial.rename, target)
        except BaseException:
            await run_in_threadpool(partial.unlink, missing_ok=True)
            raise
        return StoredObject(object_key=object_key, size_bytes=size, sha256=digest.hexdigest())

    def delete(self, object_key: str) -> None:
        self._resolve(object_key).unlink(missing_ok=True)

    def store_blob(self, workspace_id: str, digest: str, data: bytes) -> str:
        # A unique generation keeps a late rollback from unlinking a retry.
        key = f"blobs/{safe_filename(workspace_id)}/{digest[:2]}/{digest}.{uuid4().hex}"
        target = self._resolve(key)
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open('xb') as output:
            try:
                output.write(data)
                output.flush()
            except BaseException:
                output.close()
                target.unlink(missing_ok=True)
                raise
        return key

    def read_text(self, object_key: str, limit_bytes: int = 2 * 1024 * 1024) -> str:
        path = self._resolve(object_key)
        if path.stat().st_size > limit_bytes:
            raise AppError(422, "text_parse_limit", "Text file is too large for the MVP parser")
        return path.read_text(encoding="utf-8")

    def iter_bytes(
        self,
        object_key: str,
        *,
        offset: int = 0,
        length: int | None = None,
        chunk_size: int = 1024 * 1024,
    ) -> Iterator[bytes]:
        remaining = length
        with self._resolve(object_key).open("rb") as source:
            source.seek(offset)
            while remaining is None or remaining > 0:
                chunk = source.read(
                    chunk_size if remaining is None else min(chunk_size, remaining)
                )
                if not chunk:
                    break
                yield chunk
                if remaining is not None:
                    remaining -= len(chunk)

    def read_bytes(self, object_key: str, limit_bytes: int = 50 * 1024 * 1024) -> bytes:
        path = self._resolve(object_key)
        if path.stat().st_size > limit_bytes:
            raise AppError(422, "document_parse_limit", "File is too large for the configured document parser")
        return path.read_bytes()
