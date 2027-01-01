import json
import sqlite3
from contextlib import closing

import pytest
from sqlalchemy import create_engine, select

from app.core.sqlite_compact import compact_copy
from app.domain.models import MessageStreamEvent, StreamReplayJSON


def test_sqlite_replay_is_compact_json_and_round_trips():
    engine = create_engine("sqlite://")
    table = MessageStreamEvent.__table__
    table.create(engine)
    with engine.begin() as conn:
        for i, chunk in enumerate(("\u56fe\u8c31" * 20, "\ud800", "\n\t", "\\u0020")):
            payload = {"part": {"type": "text", "content_delta": chunk}}
            conn.execute(table.insert().values(id=str(i), workspace_id="w", session_id="s", message_id="m",
                         message_version_id="v", sequence=i, event_type="part.delta", payload=payload))
            assert conn.scalar(select(table.c.payload).where(table.c.id == str(i))) == payload
            raw = conn.exec_driver_sql("SELECT payload FROM message_stream_events WHERE id=?", (str(i),)).scalar()
            assert json.loads(raw) == payload
            assert len(raw.encode()) < len(json.dumps(payload))
    engine.dispose()


def test_compact_copy_offline_preserves_source_and_all_events(tmp_path):
    original = tmp_path / "source.db"
    target = tmp_path / "compact.db"
    payload = {"answer_parts": [{"content": "answer" * 600}]}
    with closing(sqlite3.connect(original)) as db, db:
        for table in ("messages", "message_versions", "message_parts", "message_stream_events", "message_stream_events_archive"):
            db.execute(f"CREATE TABLE {table}(id TEXT PRIMARY KEY, payload JSON)")
            db.executemany(f"INSERT INTO {table} VALUES (?,?)", [(str(i), json.dumps(payload)) for i in range(130)])
    source_bytes = original.read_bytes()
    report = compact_copy(original, target)
    assert original.read_bytes() == source_bytes
    assert report["copy_bytes"] < report["source_bytes"]
    assert report["reencoded"] == {"message_stream_events": 130, "message_stream_events_archive": 130}
    with closing(sqlite3.connect(target)) as db:
        assert db.execute("SELECT payload FROM messages LIMIT 1").fetchone()[0] == json.dumps(payload)
        for table in ("message_stream_events", "message_stream_events_archive"):
            rows = db.execute(f"SELECT id,payload FROM {table}").fetchall()
            assert {int(key) for key, _ in rows} == set(range(130))
            assert all(StreamReplayJSON().process_result_value(json.loads(raw), None) == payload for _, raw in rows)
    with pytest.raises(FileExistsError):
        compact_copy(original, target)
    with closing(sqlite3.connect(original)) as db, db:
        db.execute("UPDATE message_stream_events SET payload='broken' WHERE id='129'")
    with pytest.raises(ValueError):
        compact_copy(original, tmp_path / "invalid.db")
    assert not (tmp_path / "invalid.db").exists()
