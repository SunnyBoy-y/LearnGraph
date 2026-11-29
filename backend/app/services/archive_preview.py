"""Bounded, read-only ZIP access over object storage."""
from contextlib import contextmanager
from io import SEEK_CUR, SEEK_END, SEEK_SET
from stat import S_IFDIR, S_IFMT, S_IFREG
from threading import BoundedSemaphore
from time import monotonic
from zipfile import BadZipFile, ZIP_DEFLATED, ZIP_STORED, ZipFile
from zlib import error as DeflateError

from app.core.errors import AppError

MIB = 1024 * 1024
_archive_slots = BoundedSemaphore(4)


class ArchiveReader:
    def __init__(self, storage, key: str, size: int, timeout: float):
        self.storage, self.key, self.size = storage, key, size
        self.position = 0
        self.budget = 24 * MIB
        self.deadline = monotonic() + timeout

    def tell(self):
        return self.position

    def seekable(self):
        return True

    def seek(self, offset, whence=SEEK_SET):
        position = {SEEK_SET: 0, SEEK_CUR: self.position, SEEK_END: self.size}[whence] + offset
        if position < 0:
            raise OSError("Negative ZIP offset")
        self.position = position
        return position

    def read(self, size=-1):
        remaining = max(0, self.size - self.position)
        length = remaining if size < 0 else min(size, remaining)
        if length > 12 * MIB or length > self.budget or monotonic() > self.deadline:
            raise AppError(413, "archive_read_limit", "ZIP 目录或读取量超过限制，请下载原包查看。")
        if not length:
            return b""
        data = b"".join(self.storage.iter_bytes(self.key, offset=self.position, length=length))
        self.position += len(data)
        self.budget -= len(data)
        return data


@contextmanager
def open_archive(storage, key: str, size: int, *, max_size: int, max_entries: int, timeout: float):
    if size > max_size:
        raise AppError(413, "archive_size_limit", "ZIP 超过在线目录预览限制，请下载原包查看。")
    if not _archive_slots.acquire(blocking=False):
        raise AppError(429, "archive_busy", "ZIP 预览繁忙，请稍后重试。")
    try:
        reader = ArchiveReader(storage, key, size, timeout)
        with ZipFile(reader) as archive:
            if monotonic() > reader.deadline:
                raise AppError(413, "archive_read_limit", "ZIP 目录读取超时，请下载原包查看。")
            if len(archive.infolist()) > max_entries:
                raise AppError(413, "archive_entry_limit", "ZIP 条目超过在线预览限制，请下载原包查看。")
            yield archive, reader.deadline
    except (BadZipFile, EOFError, DeflateError, RuntimeError, NotImplementedError) as exc:
        raise AppError(422, "archive_unreadable", "ZIP 已损坏或使用了不支持的格式。") from exc
    finally:
        _archive_slots.release()


def safe_entry(info):
    name = info.orig_filename
    parts = name.removesuffix("/").split("/")
    return (len(name) <= 1024 and len(parts) <= 32 and not any(ord(c) < 32 for c in name)
            and "\\" not in name and ":" not in name and not any(p in {"", ".", ".."} for p in parts)
            and S_IFMT(info.external_attr >> 16) in {0, S_IFREG, S_IFDIR})


def read_entry(archive, index: int, deadline: float, limit: int):
    entries = archive.infolist()
    if not 0 <= index < len(entries) or not safe_entry(entries[index]) or entries[index].is_dir():
        raise AppError(404, "archive_entry_unavailable", "压缩包条目不存在或不可读取。")
    info = entries[index]
    if (info.file_size > limit or info.compress_size > limit or
            info.file_size > max(64 * 1024, info.compress_size * 200)):
        raise AppError(413, "archive_member_limit", "条目大小或压缩率超过限制，请下载原包查看。")
    if info.flag_bits & 1 or info.compress_type not in {ZIP_STORED, ZIP_DEFLATED}:
        raise AppError(422, "archive_member_unsupported", "不支持在线读取此加密或压缩格式。")
    data = bytearray()
    with archive.open(info) as member:
        while chunk := member.read(64 * 1024):
            if len(data) + len(chunk) > limit or monotonic() > deadline:
                raise AppError(413, "archive_member_limit", "解压超过预览限制，请下载原包查看。")
            data.extend(chunk)
    return info.filename.rsplit("/", 1)[-1], bytes(data)
