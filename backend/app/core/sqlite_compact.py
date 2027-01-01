"""Produce a verified offline SQLite copy. Never replace the source database."""
from __future__ import annotations

import argparse
import json
import shutil
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path

from app.core.replay_codec import StreamReplayJSON
from app.core.sqlite_capture import quoted


_REPLAY = ("message_stream_events", "message_stream_events_archive")


def _repack(db, table):
    codec = StreamReplayJSON()
    last = None
    changed = 0
    while True:
        where = "" if last is None else "WHERE rowid > ?"
        rows = db.execute(f"SELECT rowid,payload FROM {table} {where} ORDER BY rowid LIMIT 128",
                          () if last is None else (last,))
        updates = []
        count = 0
        for last, raw in rows:
            count += 1
            original = json.loads(raw)
            if not isinstance(original, dict):
                continue
            decoded = codec.process_result_value(original, None)
            encoded = codec.sqlite_text(decoded)
            if len(encoded.encode()) >= len(raw.encode()):
                continue
            if codec.process_result_value(json.loads(encoded), None) != decoded:
                raise ValueError(f"Replay round trip failed for {table} row {last}")
            updates.append((encoded, last))
        if updates:
            with db:
                db.executemany(f"UPDATE {table} SET payload=? WHERE rowid=?", updates)
            changed += len(updates)
        if count < 128:
            return changed


def compact_copy(source: Path, destination: Path) -> dict:
    source = source.resolve(strict=True)
    destination = destination.absolute()
    for suffix in ("", "-wal", "-shm", "-journal"):
        path = Path(str(destination) + suffix)
        if path.exists() or path.is_symlink():
            raise FileExistsError(path)
    with tempfile.TemporaryDirectory(dir=destination.parent) as directory:
        target = Path(directory) / "verified.db"
        with closing(sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)) as original, \
                closing(sqlite3.connect(target)) as db:
            original.execute("BEGIN")
            size = original.execute("PRAGMA page_count").fetchone()[0] * original.execute("PRAGMA page_size").fetchone()[0]
            if shutil.disk_usage(directory).free < 3 * size:
                raise OSError("Insufficient free space for the copy and SQLite VACUUM")
            from app.core.sqlite_shards import backup_into
            backup_into(original, db, source, pages=2048)
            original.rollback()
            tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if not {"message_stream_events", "messages", "message_versions", "message_parts"} <= tables:
                raise ValueError("Expected a LearnGraph SQLite database")
            if ("_lg_capture_commits" in tables or ("_lg_database_fence" in tables and db.execute(
                    "SELECT 1 FROM _lg_database_fence WHERE sealed=1").fetchone()) or db.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='trigger' AND tbl_name IN (?,?)", _REPLAY).fetchone()):
                raise ValueError("Refusing a migrating, sealed or trigger-managed replay database")
            db.execute("PRAGMA journal_mode=DELETE")

            def counts():
                return {table: db.execute(f"SELECT COUNT(*) FROM {quoted(table)}").fetchone()[0]
                        for table in tables if not table.startswith("sqlite_")}

            before = counts()
            changed = {table: _repack(db, table) for table in _REPLAY if table in tables}
            db.execute("VACUUM")
            if counts() != before or db.execute("PRAGMA foreign_key_check").fetchone():
                raise RuntimeError("Row count or foreign key verification failed")
            if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                raise RuntimeError("SQLite quick_check failed")
        # Publish only after the verified file is closed. A racing creator of
        # the destination cannot be overwritten, even on Windows.
        destination.hardlink_to(target)
        return {"source_bytes": size, "copy_bytes": destination.stat().st_size, "reencoded": changed}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    print(json.dumps(compact_copy(args.source, args.destination)))
