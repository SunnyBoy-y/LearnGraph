from sqlalchemy import inspect
from sqlalchemy.engine import Connection

from app.domain.models import ContentBlob, FileLibraryFolder, FileRecord


def apply_file_library(connection: Connection) -> None:
    FileLibraryFolder.__table__.create(connection, checkfirst=True)
    if "folder_id" not in {column["name"] for column in inspect(connection).get_columns("files")}:
        connection.exec_driver_sql(
            "ALTER TABLE files ADD COLUMN folder_id VARCHAR(36) "
            "REFERENCES file_library_folders(id) ON DELETE SET NULL"
        )
    for index in FileRecord.__table__.indexes:
        if index.name == "ix_files_folder_id":
            index.create(connection, checkfirst=True)


def apply_file_page_index(connection: Connection) -> None:
    for index in FileRecord.__table__.indexes:
        if index.name == "ix_files_workspace_created_id":
            index.create(connection, checkfirst=True)


def reconcile_blob_paths(connection: Connection) -> None:
    if not {'content_blobs', 'session_workspace_entries'} <= set(inspect(connection).get_table_names()):
        return
    for index in ContentBlob.__table__.indexes:
        if index.name == 'ix_content_blobs_object_key':
            index.create(connection, checkfirst=True)
    # Keep updated_at unchanged: repairing a counter is not a new use of the file.
    connection.exec_driver_sql('''
        UPDATE content_blobs SET ref_count=(
            SELECT count(*) FROM session_workspace_entries e
            WHERE e.workspace_id=content_blobs.workspace_id AND e.blob_sha256=content_blobs.sha256
        )
    ''')
