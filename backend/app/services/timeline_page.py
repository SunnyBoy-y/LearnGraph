"""Snapshot of one SQLite message window before decoding its large JSON values."""
from dataclasses import dataclass
import hashlib
import json
from types import SimpleNamespace

from sqlalchemy import LargeBinary, cast

from app.domain.models import Message


@dataclass(frozen=True)
class TimelinePageSource:
    rows: list
    total: int
    has_more: bool

    @staticmethod
    def projection(query, *, raw: bool):
        # Preserve the scoped query and the exact cursor order. BLOB avoids
        # deserializing a whole page of tool payloads on every idle poll.
        return query.with_only_columns(
            Message.id, Message.workspace_id, Message.session_id, Message.parent_message_id,
            Message.role, Message.version, Message.status, Message.created_at,
            cast(Message.content, LargeBinary).label("content") if raw else Message.content,
            cast(Message.parts, LargeBinary).label("parts") if raw else Message.parts,
            cast(Message.provider_trace, LargeBinary).label("provider_trace") if raw else Message.provider_trace,
        )

    def fingerprint(self, scope: bytes) -> bytes:
        digest = hashlib.sha256(scope)
        digest.update(json.dumps([self.total, self.has_more]).encode())
        for row in self.rows:
            metadata = json.dumps(row[:-3], default=str, separators=(",", ":")).encode()
            for field in (metadata, row.content, row.parts, row.provider_trace):
                digest.update(len(field).to_bytes(8, "big"))
                digest.update(field)
        return digest.digest()

    def messages(self):
        # A miss uses the very same rows that were hashed, even during an edit.
        for row in self.rows:
            values = row._asdict()
            values.update(content=row.content.decode(), parts=json.loads(row.parts),
                          provider_trace=json.loads(row.provider_trace))
            yield SimpleNamespace(**values)
