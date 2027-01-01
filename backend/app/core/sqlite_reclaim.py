"""Build a verified, compact recovery copy of a cancelled SQLite migration.

Run with python -m app.core.sqlite_reclaim SOURCE DESTINATION STATE_DIRECTORY.
The output is a snapshot, so take the source offline before using it for cutover.
"""
from __future__ import annotations

import argparse
import sqlite3
import tempfile
from contextlib import closing
from pathlib import Path

from app.core.database_routing import OperationLease, read_json
from app.core.sqlite_capture import quoted, release_journal


def recover_copy(source: Path, destination: Path, state: Path) -> int:
    source = source.resolve(strict=True)
    if destination.exists():
        raise FileExistsError(destination)
    with closing(OperationLease(state)), tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        job = read_json(state / 'job.json')
        if (not job or job.get('state') != 'CANCELLED' or not job.get('id')
                or (state / 'active.json').exists() or Path(job['source_path']).resolve() != source):
            raise RuntimeError('Expected a cancelled migration for this SQLite database')
        target = Path(temp) / 'recovered.db'
        with closing(sqlite3.connect(source.as_uri() + '?mode=ro', uri=True)) as original, \
                closing(sqlite3.connect(target)) as db:
            # Pin a WAL snapshot so active writers cannot restart every batch.
            original.execute('BEGIN')
            original.execute('SELECT count(*) FROM sqlite_master').fetchone()
            try:
                from app.core.sqlite_shards import backup_into
                backup_into(original, db, source, pages=2048)
            finally:
                original.rollback()
            db.execute('PRAGMA journal_mode=DELETE')
            db.execute('PRAGMA secure_delete=OFF')
            db.execute('BEGIN IMMEDIATE')
            fence = db.execute('SELECT sealed, job_id FROM _lg_database_fence WHERE singleton=1').fetchone()
            if fence != (0, job['id']) or db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name GLOB '_lg_capture_*'"
            ).fetchone():
                raise RuntimeError('The migration journal is still active or belongs to another job')
            release_journal(db)
            # Rebuild content-backed document search from its stored text. Do
            # not use this command on external-content or contentless indexes.
            schema = db.execute("SELECT sql FROM sqlite_master WHERE name='document_chunks_fts'").fetchone()
            if schema and 'using fts5' in schema[0].lower() and 'content=' not in schema[0].lower():
                db.execute("INSERT INTO document_chunks_fts(document_chunks_fts) VALUES('rebuild')")
            db.commit()
            tables = [quoted(name) for name, in db.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'"
            )]

            def counts():
                return {table: db.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0] for table in tables}

            before = counts()
            db.execute('VACUUM')
            if counts() != before or db.execute('PRAGMA foreign_key_check').fetchone():
                raise RuntimeError('Row counts or foreign keys failed verification')
            checks = db.execute('PRAGMA quick_check').fetchall()
            if checks != [('ok',)]:
                raise RuntimeError(f'SQLite integrity check failed: {checks[:3]}')
        # Publish only a complete database. An existing destination is protected
        # even when another process created it while verification was running.
        destination.hardlink_to(target)
        return destination.stat().st_size


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('destination', type=Path)
    parser.add_argument('state', type=Path)
    args = parser.parse_args()
    print(recover_copy(args.source, args.destination, args.state))
