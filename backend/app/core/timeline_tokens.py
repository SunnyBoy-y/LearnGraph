"""Transactional invalidation for SQLite's scoped, non-inherited timelines."""

_TABLE = """CREATE TABLE _lg_timeline_tokens (
    session_id TEXT PRIMARY KEY, token BLOB NOT NULL
) WITHOUT ROWID"""


def _trigger(operation: str) -> str:
    # A REPLACE can silently delete a row in another session even with
    # recursive_triggers disabled. Invalidate its old owner before the DML.
    owners = []
    if operation != 'insert':
        owners.append('SELECT OLD.session_id')
    if operation != 'delete':
        owners.extend(('SELECT NEW.session_id', 'SELECT session_id FROM messages WHERE id=NEW.id'))
    return f"""CREATE TRIGGER _lg_timeline_{operation} BEFORE {operation.upper()} ON messages BEGIN
    INSERT INTO _lg_timeline_tokens(session_id,token)
    SELECT *,randomblob(16) FROM ({' UNION '.join(owners)}) WHERE 1
    ON CONFLICT(session_id) DO UPDATE SET token=excluded.token;
END"""


_TRIGGERS = {f'_lg_timeline_{op}': _trigger(op) for op in ('insert', 'update', 'delete')}
_TRIGGERS['_lg_timeline_cleanup'] = """CREATE TRIGGER _lg_timeline_cleanup AFTER DELETE ON chat_sessions BEGIN
    DELETE FROM _lg_timeline_tokens WHERE session_id=OLD.id;
END"""


def tokens_installed(conn) -> bool:
    schema = dict(conn.exec_driver_sql(
        "SELECT name,sql FROM main.sqlite_master WHERE name GLOB '_lg_timeline_*'"
    ).all())
    return schema.get('_lg_timeline_tokens') == _TABLE and all(
        schema.get(name) == sql for name, sql in _TRIGGERS.items()
    )


def install_tokens(conn) -> None:
    if tokens_installed(conn):
        return
    for name in _TRIGGERS:
        conn.exec_driver_sql(f'DROP TRIGGER IF EXISTS {name}')
    conn.exec_driver_sql('DROP TABLE IF EXISTS _lg_timeline_tokens')
    conn.exec_driver_sql(_TABLE)
    conn.exec_driver_sql('INSERT INTO _lg_timeline_tokens SELECT id,randomblob(16) FROM chat_sessions')
    for sql in _TRIGGERS.values():
        conn.exec_driver_sql(sql)


def read_token(db, workspace_id: str, session_id: str) -> bytes | None:
    conn = db.connection()
    driver = conn.connection.driver_connection
    if driver.in_transaction or db.new or db.dirty or db.deleted:
        return None
    # Python's legacy sqlite driver does not start a transaction on SELECT.
    # Pin the token and any subsequent page load to the same WAL snapshot.
    driver.execute('BEGIN')
    schema = driver.execute('PRAGMA main.schema_version').fetchone()[0]
    cached = conn.info.get('lg_timeline_schema')
    if cached is None or cached[0] != schema:
        cached = conn.info['lg_timeline_schema'] = (schema, tokens_installed(conn))
    if not cached[1]:
        return None
    row = driver.execute('''SELECT t.token FROM main.chat_sessions s
        JOIN main._lg_timeline_tokens t ON t.session_id=s.id
        WHERE s.workspace_id=? AND s.id=? AND s.parent_session_id IS NULL''',
        (workspace_id, session_id)).fetchone()
    return row[0] if row is not None else None
