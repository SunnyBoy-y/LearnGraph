"""SQLite change tokens for committed, per-workspace usage report days."""

_TABLE = """CREATE TABLE _lg_usage_days (
    workspace_id TEXT NOT NULL, day TEXT NOT NULL, token BLOB NOT NULL,
    PRIMARY KEY (workspace_id, day)
) WITHOUT ROWID"""


def _trigger(operation: str) -> str:
    affected = []
    if operation != "insert":
        affected.append("SELECT OLD.workspace_id, substr(OLD.created_at,1,10)")
    if operation != "delete":
        affected.append("SELECT NEW.workspace_id, substr(NEW.created_at,1,10)")
        # REPLACE can silently remove a different workspace/day even with
        # recursive_triggers off. Capture both unique keys before it does.
        affected.append("SELECT workspace_id, substr(created_at,1,10) FROM usage_events "
                        "WHERE id=NEW.id OR idempotency_key=NEW.idempotency_key")
    return f"""CREATE TRIGGER _lg_usage_{operation} BEFORE {operation.upper()} ON usage_events BEGIN
    INSERT INTO _lg_usage_days(workspace_id,day,token)
    SELECT *,randomblob(16) FROM ({' UNION '.join(affected)}) WHERE 1
    ON CONFLICT(workspace_id,day) DO UPDATE SET token=excluded.token;
END"""


DAY_TRIGGERS = {f"_lg_usage_{op}": _trigger(op) for op in ("insert", "update", "delete")}


def usage_days_installed(connection) -> bool:
    objects = dict(connection.exec_driver_sql(
        "SELECT name,sql FROM sqlite_master WHERE name GLOB '_lg_usage_*'"
    ).all())
    return objects.get("_lg_usage_days") == _TABLE and all(
        objects.get(name) == sql for name, sql in DAY_TRIGGERS.items()
    )


def install_usage_days(connection) -> None:
    if usage_days_installed(connection):
        return
    # Called inside the same BEGIN IMMEDIATE as the ledger upgrade. Rebuild
    # derived tokens if a missing trigger could have allowed untracked writes.
    for name in DAY_TRIGGERS:
        connection.exec_driver_sql(f"DROP TRIGGER IF EXISTS {name}")
    connection.exec_driver_sql("DROP TABLE IF EXISTS _lg_usage_days")
    connection.exec_driver_sql(_TABLE)
    connection.exec_driver_sql("""INSERT INTO _lg_usage_days
        SELECT workspace_id,substr(created_at,1,10),randomblob(16) FROM usage_events
        GROUP BY workspace_id,substr(created_at,1,10)""")
    for sql in DAY_TRIGGERS.values():
        connection.exec_driver_sql(sql)
