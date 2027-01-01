"""Lossless replay storage, shared by SQLite writes and offline compaction."""

import base64
import json
import zlib

from sqlalchemy import JSON
from sqlalchemy.types import TypeDecorator


def _compact(value):
    text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    # Escape unpaired surrogates from split provider chunks for sqlite3.
    return text if text.isascii() else text.encode(errors="backslashreplace").decode()


class StreamReplayJSON(TypeDecorator):
    impl = JSON
    cache_ok = True
    marker = "_lg_event_zlib_v1"
    max_bytes = 16 * 1024 * 1024

    def _pack(self, value, text):
        if len(text) < 512 or ("answer_parts" not in value and "provider_trace" not in value and not (
            isinstance(value.get("part"), dict) and "content" in value["part"]
        )):
            return value
        raw = text.encode()
        if not 2048 <= len(raw) <= self.max_bytes:
            return value
        packed = base64.b64encode(zlib.compress(raw, 1)).decode("ascii")
        return {self.marker: packed} if len(packed) < len(raw) * 0.8 else value

    def sqlite_text(self, value):
        text = _compact(value)
        packed = self._pack(value, text)
        return text if packed is value else _compact(packed)

    def bind_processor(self, dialect):
        default = super().bind_processor(dialect)
        if dialect.name != "sqlite":
            return default

        def encode(value):
            return self.sqlite_text(value) if isinstance(value, dict) else default(value)

        return encode

    def process_bind_param(self, value, dialect):
        if dialect.name != "sqlite" or not isinstance(value, dict):
            return value
        return self._pack(value, _compact(value))

    def process_result_value(self, value, dialect):
        if not isinstance(value, dict) or set(value) != {self.marker}:
            return value
        decoder = zlib.decompressobj()
        raw = decoder.decompress(base64.b64decode(value[self.marker], validate=True), self.max_bytes + 1)
        if not decoder.eof or decoder.unused_data or len(raw) > self.max_bytes:
            raise ValueError("Invalid compressed stream snapshot")
        return json.loads(raw)
