from __future__ import annotations

import pytest
from sqlalchemy import create_engine, inspect
from sqlalchemy.exc import IntegrityError

from app.core.migrations.document_chunk_revisions import apply_document_chunk_revisions


def legacy_database(tmp_path):
    engine = create_engine(f"sqlite:///{(tmp_path / 'chunk-migration.db').as_posix()}")
    with engine.begin() as connection:
        connection.exec_driver_sql("CREATE TABLE files(id TEXT PRIMARY KEY)")
        connection.exec_driver_sql("CREATE TABLE document_revisions(id TEXT PRIMARY KEY)")
        connection.exec_driver_sql("CREATE TABLE file_text_chunks(id TEXT PRIMARY KEY, workspace_id TEXT, file_id TEXT REFERENCES files(id), document_revision_id TEXT REFERENCES document_revisions(id), ordinal INTEGER, content TEXT, extension_note TEXT, CONSTRAINT uq_file_text_chunk_ordinal UNIQUE(workspace_id,file_id,ordinal))")
        connection.exec_driver_sql("CREATE TABLE chunk_citations(chunk_id TEXT REFERENCES file_text_chunks(id) ON DELETE CASCADE, quote TEXT)")
        connection.exec_driver_sql("CREATE INDEX extension_chunk_content ON file_text_chunks(content)")
        connection.exec_driver_sql("CREATE TABLE chunk_insert_audit(chunk_id TEXT)")
        connection.exec_driver_sql("CREATE TRIGGER extension_chunk_insert AFTER INSERT ON file_text_chunks BEGIN INSERT INTO chunk_insert_audit VALUES(new.id); END")
        connection.exec_driver_sql("INSERT INTO files VALUES('file')")
        connection.exec_driver_sql("INSERT INTO document_revisions VALUES('old'),('new')")
        connection.exec_driver_sql("INSERT INTO file_text_chunks VALUES('old-chunk','workspace','file','old',1,'immutable historical text','preserve extension')")
        connection.exec_driver_sql("INSERT INTO chunk_citations VALUES('old-chunk','immutable historical text')")
    return engine


def test_legacy_chunk_constraint_upgrade_preserves_history_references_and_extensions(tmp_path):
    engine = legacy_database(tmp_path)
    with engine.connect() as connection:
        connection.exec_driver_sql("BEGIN IMMEDIATE")
        apply_document_chunk_revisions(connection)
        apply_document_chunk_revisions(connection)
        assert connection.exec_driver_sql("PRAGMA foreign_key_check").all() == []
        connection.commit()
        connection.exec_driver_sql("PRAGMA foreign_keys=ON")
        constraint = next(item for item in inspect(connection).get_unique_constraints("file_text_chunks") if item["name"] == "uq_file_text_chunk_ordinal")
        assert constraint["column_names"] == ["workspace_id", "file_id", "document_revision_id", "ordinal"]
        assert connection.exec_driver_sql("SELECT ordinal,content,extension_note FROM file_text_chunks").one() == (1, "immutable historical text", "preserve extension")
        assert connection.exec_driver_sql("SELECT * FROM chunk_citations").one() == ("old-chunk", "immutable historical text")
        assert any(item["name"] == "extension_chunk_content" for item in inspect(connection).get_indexes("file_text_chunks"))
        connection.exec_driver_sql("INSERT INTO file_text_chunks VALUES('new-chunk','workspace','file','new',1,'new OCR text','new extension')")
        assert connection.exec_driver_sql("SELECT COUNT(*) FROM chunk_insert_audit").scalar_one() == 2
        with pytest.raises(IntegrityError):
            connection.exec_driver_sql("INSERT INTO file_text_chunks VALUES('duplicate','workspace','file','new',1,'duplicate','')")
        assert not connection.exec_driver_sql("PRAGMA foreign_key_check").all()
    engine.dispose()


def test_chunk_upgrade_rolls_back_with_its_startup_transaction(tmp_path):
    engine = legacy_database(tmp_path)
    with engine.connect() as connection:
        connection.exec_driver_sql("BEGIN IMMEDIATE")
        apply_document_chunk_revisions(connection)
        connection.rollback()
        constraint = next(item for item in inspect(connection).get_unique_constraints("file_text_chunks") if item["name"] == "uq_file_text_chunk_ordinal")
        assert constraint["column_names"] == ["workspace_id", "file_id", "ordinal"]
        assert connection.exec_driver_sql("SELECT COUNT(*) FROM chunk_citations").scalar_one() == 1
        assert connection.exec_driver_sql("SELECT content FROM file_text_chunks").scalar_one() == "immutable historical text"
        assert "file_text_chunks__revision_upgrade" not in inspect(connection).get_table_names()
    engine.dispose()
