from __future__ import annotations

import hashlib
from io import BytesIO
import os
from collections.abc import AsyncIterator, Iterator
from tempfile import SpooledTemporaryFile
from uuid import uuid4

from starlette.concurrency import run_in_threadpool

from app.core.errors import AppError
from app.providers.local.storage import safe_filename
from app.providers.ports.storage import StoredObject


class MinioObjectStorageProvider:
    """Real S3-compatible MinIO adapter; construction requires complete config."""

    def __init__(self) -> None:
        endpoint = os.getenv("LEARNGRAPH_MINIO_ENDPOINT", "").strip()
        access_key = os.getenv("LEARNGRAPH_MINIO_ACCESS_KEY", "").strip()
        secret_key = os.getenv("LEARNGRAPH_MINIO_SECRET_KEY", "").strip()
        self.bucket = os.getenv("LEARNGRAPH_MINIO_BUCKET", "").strip()
        if not all((endpoint, access_key, secret_key, self.bucket)):
            raise AppError(503, "minio_unavailable", "MinIO configuration is incomplete")
        try:
            from minio import Minio
        except (ImportError, ModuleNotFoundError) as exc:
            raise AppError(503, "minio_driver_missing", "Install the infrastructure extra to use MinIO") from exc
        self.client = Minio(
            endpoint,
            access_key=access_key,
            secret_key=secret_key,
            secure=os.getenv("LEARNGRAPH_MINIO_SECURE", "true").casefold() not in {"0", "false", "no"},
        )
        if not self.client.bucket_exists(self.bucket):
            raise AppError(503, "minio_bucket_unavailable", "Configured private MinIO bucket does not exist")

    async def store(
        self,
        workspace_id: str,
        original_name: str,
        chunks: AsyncIterator[bytes],
        max_bytes: int,
    ) -> StoredObject:
        object_key = f"tenants/{safe_filename(workspace_id)}/uploads/{uuid4()}-{safe_filename(original_name)}"
        digest = hashlib.sha256()
        size = 0
        payload = await run_in_threadpool(SpooledTemporaryFile, max_size=8 * 1024 * 1024)
        def write_chunk(chunk):
            digest.update(chunk)
            payload.write(chunk)

        def publish():
            payload.seek(0)
            self.client.put_object(
                self.bucket, object_key, payload, size,
                content_type="application/octet-stream",
                metadata={"sha256": digest.hexdigest(), "workspace-id": workspace_id},
            )

        try:
            async for chunk in chunks:
                size += len(chunk)
                if size > max_bytes:
                    raise AppError(413, "file_too_large", f"File exceeds {max_bytes} bytes")
                await run_in_threadpool(write_chunk, chunk)
            await run_in_threadpool(publish)
        finally:
            await run_in_threadpool(payload.close)
        return StoredObject(object_key=object_key, size_bytes=size, sha256=digest.hexdigest())

    def delete(self, object_key: str) -> None:
        self.client.remove_object(self.bucket, object_key)

    def has_size(self, object_key: str, expected: int) -> bool:
        from minio.error import S3Error
        try:
            return self.client.stat_object(self.bucket, object_key).size == expected
        except S3Error as exc:
            if exc.code in {'NoSuchKey', 'NoSuchObject', 'NotFound'}:
                return False
            raise

    def store_blob(self, workspace_id: str, digest: str, data: bytes) -> str:
        key = f"tenants/{safe_filename(workspace_id)}/blobs/{digest}.{uuid4().hex}"
        self.client.put_object(self.bucket, key, BytesIO(data), len(data),
                               metadata={"sha256": digest, "workspace-id": workspace_id})
        return key

    def iter_bytes(
        self,
        object_key: str,
        *,
        offset: int = 0,
        length: int | None = None,
        chunk_size: int = 1024 * 1024,
    ) -> Iterator[bytes]:
        response = self.client.get_object(
            self.bucket,
            object_key,
            offset=offset,
            length=length,
        )
        try:
            yield from response.stream(chunk_size)
        finally:
            response.close()
            response.release_conn()

    def read_bytes(self, object_key: str, limit_bytes: int = 50 * 1024 * 1024) -> bytes:
        stat = self.client.stat_object(self.bucket, object_key)
        if stat.size > limit_bytes:
            raise AppError(422, "document_parse_limit", "File is too large for the configured document parser")
        response = self.client.get_object(self.bucket, object_key)
        try:
            return response.read(limit_bytes + 1)
        finally:
            response.close()
            response.release_conn()

    def read_text(self, object_key: str, limit_bytes: int = 2 * 1024 * 1024) -> str:
        return self.read_bytes(object_key, limit_bytes).decode("utf-8")

