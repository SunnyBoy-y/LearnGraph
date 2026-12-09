"""SQLite-only locators for the derived document FTS mirror (not portable data)."""
from sqlalchemy import bindparam, text
from sqlalchemy.engine import Connection
from sqlalchemy.orm import Session
from sqlalchemy.exc import OperationalError


def ensure_document_fts_locators(connection: Connection) -> None:
    """Backfill existing FTS rowids once, preserving headings, tokenizer and ranks.

    Called under the SQLite startup migration transaction. Ordinary virtual-table
    reads are public SQLite interfaces; we never access FTS5 shadow tables.
    """
    if connection.exec_driver_sql(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='_lg_document_fts_locators'"
    ).scalar():
        return
    connection.exec_driver_sql(
        "CREATE TABLE _lg_document_fts_locators ("
        "chunk_id TEXT PRIMARY KEY REFERENCES file_text_chunks(id) ON DELETE CASCADE, "
        "fts_rowid INTEGER NOT NULL) WITHOUT ROWID"
    )
    connection.exec_driver_sql(
        "INSERT OR IGNORE INTO _lg_document_fts_locators(chunk_id,fts_rowid) "
        "SELECT c.id,f.rowid FROM document_chunks_fts AS f "
        "JOIN file_text_chunks AS c ON c.id=f.chunk_id "
        "AND c.workspace_id=f.workspace_id AND c.file_id=f.file_id "
        "WHERE c.lifecycle_status='active'"
    )


def write_document_fts_row(db: Session, params: dict[str, str]) -> None:
    result = db.execute(text(
        "INSERT INTO document_chunks_fts(chunk_id,workspace_id,file_id,content) "
        "VALUES (:chunk_id,:workspace_id,:file_id,:content)"
    ), params)
    if db.connection().dialect.name == "sqlite":
        db.execute(text(
            "INSERT INTO _lg_document_fts_locators(chunk_id,fts_rowid) VALUES (:id,:rowid) "
            "ON CONFLICT(chunk_id) DO UPDATE SET fts_rowid=excluded.fts_rowid"
        ), {"id": params["chunk_id"], "rowid": result.lastrowid})


MISSING_ACTIVE_SQL = """
SELECT DISTINCT c.file_id
  FROM file_text_chunks AS c
 WHERE c.workspace_id = :workspace_id AND c.file_id IN :file_ids
   AND c.lifecycle_status = 'active'
   AND NOT EXISTS (
     SELECT 1 FROM _lg_document_fts_locators AS l
     CROSS JOIN document_chunks_fts AS f
      WHERE l.chunk_id = c.id AND f.rowid = l.fts_rowid
        AND f.chunk_id = c.id AND f.file_id = c.file_id
        AND f.workspace_id = c.workspace_id)
"""


def missing_active_files(db: Session, workspace_id: str, file_ids: list[str]) -> list[str]:
    try:
        return list(db.scalars(
            text(MISSING_ACTIVE_SQL).bindparams(bindparam("file_ids", expanding=True)),
            {"workspace_id": workspace_id, "file_ids": file_ids},
        ))
    except OperationalError as exc:
        # A missing optional FTS module/table must not defeat scoped SQL fallback.
        if str(exc.orig).lower() not in {"no such table: document_chunks_fts", "no such module: fts5"}:
            raise
        return []
