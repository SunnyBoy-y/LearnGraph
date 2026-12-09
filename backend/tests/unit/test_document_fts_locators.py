"""Offline regression: checking one file must not visit other documents' FTS rows."""
import sqlite3

from sqlalchemy import create_engine
from app.core.sqlite_document_projection import MISSING_ACTIVE_SQL, ensure_document_fts_locators


def test_existing_mirror_backfills_once_and_probes_ignore_unrelated_chunks():
    engine = create_engine("sqlite://")
    with engine.begin() as conn:
        conn.exec_driver_sql("CREATE TABLE file_text_chunks (id TEXT PRIMARY KEY, workspace_id TEXT, "
                             "file_id TEXT, lifecycle_status TEXT)")
        conn.exec_driver_sql("CREATE INDEX chunk_scope ON file_text_chunks(workspace_id,lifecycle_status,file_id)")
        conn.exec_driver_sql("CREATE VIRTUAL TABLE document_chunks_fts USING fts5("
                             "chunk_id UNINDEXED,workspace_id UNINDEXED,file_id UNINDEXED,content)")
        conn.exec_driver_sql("INSERT INTO file_text_chunks VALUES ('c','ws','file','active'),('stale','ws','file','stale')")
        conn.exec_driver_sql("INSERT INTO document_chunks_fts VALUES ('c','ws','file','heading and body')")
        ensure_document_fts_locators(conn)
        query = MISSING_ACTIVE_SQL.replace("IN :file_ids", "IN (:file_id)")
        raw: sqlite3.Connection = conn.connection.driver_connection
        def work():
            steps = 0
            def count():
                nonlocal steps
                steps += 1
                return 0
            raw.set_progress_handler(count, 1)
            try:
                rows = raw.execute(query, {"workspace_id": "ws", "file_id": "file"}).fetchall()
            finally:
                raw.set_progress_handler(None, 0)
            return rows, steps
        assert work()[0] == []
        before = work()[1]
        conn.exec_driver_sql("INSERT INTO document_chunks_fts VALUES (?,?,?,?)",
                             [(f"other-{i}", "other-ws", "elsewhere", "unrelated") for i in range(5000)])
        after = work()[1]
        assert after <= before + 20, (before, after)
        conn.exec_driver_sql("DELETE FROM document_chunks_fts WHERE rowid=1")
        ensure_document_fts_locators(conn)  # no new global scan on an ordinary restart
        assert work()[0] == [("file",)]
        assert conn.exec_driver_sql("SELECT COUNT(*) FROM _lg_document_fts_locators").scalar() == 1
    engine.dispose()
