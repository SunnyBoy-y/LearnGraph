from sqlalchemy import inspect
from sqlalchemy.engine import Connection

from app.domain.models import FileLibraryFolder, FileRecord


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
