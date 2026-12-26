"""Keep immutable chunk ordinals independent across document revisions."""
from __future__ import annotations

import re

from sqlalchemy import inspect
from sqlalchemy.engine import Connection


def apply_document_chunk_revisions(connection: Connection) -> None:
    table = "file_text_chunks"
    name = "uq_file_text_chunk_ordinal"
    inspector = inspect(connection)
    if not inspector.has_table(table):
        return
    unique = next((item for item in inspector.get_unique_constraints(table) if item["name"] == name), None)
    is_index = False
    if unique is None:
        # SQLite-to-PostgreSQL transfers may represent a unique constraint as
        # an equivalent named unique index. Upgrade that shape as well.
        unique = next((item for item in inspector.get_indexes(table) if item["name"] == name and item.get("unique")), None)
        is_index = unique is not None
    if unique is None or "document_revision_id" in unique["column_names"]:
        return
    if list(unique["column_names"]) != ["workspace_id", "file_id", "ordinal"]:
        raise RuntimeError("Unexpected document chunk ordinal constraint; refusing to rewrite it")
    quote = connection.dialect.identifier_preparer.quote
    columns = ", ".join(quote(column) for column in ("workspace_id", "file_id", "document_revision_id", "ordinal"))
    if connection.dialect.name != "sqlite":
        if is_index and connection.dialect.name != "mysql":
            connection.exec_driver_sql(f"DROP INDEX {quote(name)}")
        else:
            operation = "DROP INDEX" if connection.dialect.name == "mysql" else "DROP CONSTRAINT"
            connection.exec_driver_sql(f"ALTER TABLE {quote(table)} {operation} {quote(name)}")
        connection.exec_driver_sql(f"ALTER TABLE {quote(table)} ADD CONSTRAINT {quote(name)} UNIQUE ({columns})")
        return
    if connection.exec_driver_sql("PRAGMA foreign_keys").scalar():
        raise RuntimeError("Document chunk migration requires the startup migration lock with foreign keys temporarily disabled")
    if is_index:
        connection.exec_driver_sql(f"DROP INDEX {quote(name)}")
        connection.exec_driver_sql(f"CREATE UNIQUE INDEX {quote(name)} ON {quote(table)} ({columns})")
        return

    # Follow the existing native-billing/SQLite table-rebuild pattern. Reuse
    # the stored DDL so extension columns, checks, indexes and triggers survive.
    # Do not rename the old parent: that would rewrite child foreign keys.
    ddl = connection.exec_driver_sql(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (table,),
    ).scalar_one()
    pattern = r'(CONSTRAINT\s+"?' + re.escape(name) + r'"?\s+UNIQUE\s*\()([^)]*)(\))'
    ddl, changed = re.subn(pattern, lambda match: match[1] + columns + match[3], ddl, flags=re.I)
    if changed != 1:
        raise RuntimeError("Cannot safely upgrade the document chunk ordinal constraint")
    replacement = "file_text_chunks__revision_upgrade"
    ddl = re.sub(r'^(CREATE TABLE\s+)(?:"[^"]+"|[^\s(]+)', lambda match: match[1] + '"' + replacement + '"', ddl, count=1, flags=re.I)
    objects = connection.exec_driver_sql(
        "SELECT sql FROM sqlite_master WHERE tbl_name=? AND type IN ('index','trigger') AND sql IS NOT NULL", (table,),
    ).scalars().all()
    names = [column["name"] for column in inspector.get_columns(table) if not column.get("computed")]
    quoted = ",".join(quote(column) for column in names)
    before = connection.exec_driver_sql(f"SELECT COUNT(*) FROM {quote(table)}").scalar_one()
    connection.exec_driver_sql(ddl)
    connection.exec_driver_sql(f"INSERT INTO {quote(replacement)} ({quoted}) SELECT {quoted} FROM {quote(table)}")
    connection.exec_driver_sql(f"DROP TABLE {quote(table)}")
    connection.exec_driver_sql(f"ALTER TABLE {quote(replacement)} RENAME TO {quote(table)}")
    for sql in objects:
        connection.exec_driver_sql(sql)
    after = connection.exec_driver_sql(f"SELECT COUNT(*) FROM {quote(table)}").scalar_one()
    if before != after:
        raise RuntimeError("Document chunk migration changed the historical row count")
