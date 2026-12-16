"""sandboxd durable state store (single-node SQLite, WAL).

Owns: sandbox records, idempotency ledger, execution audit. Bytes live in
Docker named volumes; Docker labels carry reconciliation metadata. The store
is intentionally independent of the LearnGraph application database.
"""

from __future__ import annotations

import json
import sqlite3
import threading
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


@dataclass(frozen=True, slots=True)
class SandboxRecord:
    sandbox_id: str
    deployment_id: str
    owner_scope: str
    owner_workspace_id: str
    owner_session_id: str
    session_id: str
    workspace_key: str
    runtime_kind: str
    state: str
    volume_name: str
    container_id: str | None
    image_digest: str
    runner_abi: str
    policy_digest: str | None
    egress_network: str | None
    limits_json: str
    ttl_seconds: int
    expires_at: str
    created_at: str
    updated_at: str
    last_used_at: str
    fence_generation: int = 0
    # Runtime adapter that owns this sandbox (docker | wsl_oci). Defaults to
    # docker for records created before the neutralization migration.
    runtime_backend: str = "docker"

    @property
    def limits(self) -> dict[str, Any]:
        try:
            value = json.loads(self.limits_json)
            return value if isinstance(value, dict) else {}
        except json.JSONDecodeError:
            return {}


@dataclass(frozen=True, slots=True)
class IdempotencyRecord:
    key_scope: str
    key: str
    operation: str
    payload_hash: str
    state: str
    result_json: str | None
    error_code: str | None


class SandboxdStore:
    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self._lock = threading.RLock()

    def init(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS sandboxes (
                    sandbox_id TEXT PRIMARY KEY,
                    deployment_id TEXT NOT NULL,
                    owner_scope TEXT NOT NULL,
                    owner_workspace_id TEXT NOT NULL,
                    owner_session_id TEXT NOT NULL,
                    session_id TEXT NOT NULL,
                    workspace_key TEXT NOT NULL,
                    runtime_kind TEXT NOT NULL,
                    state TEXT NOT NULL,
                    volume_name TEXT NOT NULL,
                    container_id TEXT,
                    image_digest TEXT NOT NULL,
                    runner_abi TEXT NOT NULL,
                    policy_digest TEXT,
                    egress_network TEXT,
                    limits_json TEXT NOT NULL,
                    ttl_seconds INTEGER NOT NULL,
                    expires_at TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    last_used_at TEXT NOT NULL,
                    fence_generation INTEGER NOT NULL DEFAULT 0,
                    runtime_backend TEXT NOT NULL DEFAULT 'docker'
                );
                CREATE INDEX IF NOT EXISTS ix_sandboxes_owner
                    ON sandboxes (deployment_id, owner_scope, state);
                CREATE INDEX IF NOT EXISTS ix_sandboxes_expiry
                    ON sandboxes (deployment_id, expires_at);

                CREATE TABLE IF NOT EXISTS idempotency (
                    key_scope TEXT NOT NULL,
                    key TEXT NOT NULL,
                    operation TEXT NOT NULL,
                    payload_hash TEXT NOT NULL,
                    state TEXT NOT NULL,
                    result_json TEXT,
                    error_code TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY (key_scope, key)
                );

                CREATE TABLE IF NOT EXISTS executions (
                    execution_id TEXT PRIMARY KEY,
                    sandbox_id TEXT NOT NULL,
                    deployment_id TEXT NOT NULL,
                    operation TEXT NOT NULL,
                    status TEXT NOT NULL,
                    exit_code INTEGER,
                    timed_out INTEGER NOT NULL DEFAULT 0,
                    truncated INTEGER NOT NULL DEFAULT 0,
                    latency_ms INTEGER,
                    argv_digest TEXT NOT NULL,
                    started_at TEXT NOT NULL,
                    finished_at TEXT,
                    cancel_requested_at TEXT,
                    finished_reason TEXT
                );
                CREATE INDEX IF NOT EXISTS ix_executions_sandbox
                    ON executions (sandbox_id, started_at);

                CREATE TABLE IF NOT EXISTS runtime_records (
                    runtime_kind TEXT PRIMARY KEY,
                    image_digest TEXT NOT NULL,
                    runner_abi TEXT NOT NULL,
                    source TEXT NOT NULL,
                    labels_json TEXT NOT NULL,
                    smoke_status TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                """
            )
            # Schema migration (v1 -> v2): runtime_backend column + meta table.
            columns = {row[1] for row in conn.execute("PRAGMA table_info(sandboxes)")}
            if "runtime_backend" not in columns:
                conn.execute(
                    "ALTER TABLE sandboxes ADD COLUMN runtime_backend TEXT NOT NULL DEFAULT 'docker'"
                )
            conn.execute(
                "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
            )
            if "result_json" not in {row[1] for row in conn.execute("PRAGMA table_info(executions)")}:
                conn.execute("ALTER TABLE executions ADD COLUMN result_json TEXT")
            if "supervisor_cleaned" not in {row[1] for row in conn.execute("PRAGMA table_info(executions)")}:
                conn.execute("ALTER TABLE executions ADD COLUMN supervisor_cleaned INTEGER NOT NULL DEFAULT 0")
            conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '2')"
            )

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.path, timeout=30)
        conn.row_factory = sqlite3.Row
        return conn

    def ping(self) -> bool:
        try:
            with self._lock, self._connect() as conn:
                conn.execute("SELECT 1").fetchone()
            return True
        except Exception:  # noqa: BLE001
            return False

    # --- sandboxes ---------------------------------------------------------

    def insert_sandbox(self, record: SandboxRecord, *, budget=None) -> bool:
        with self._lock, self._connect() as conn:
            if budget is not None:
                conn.execute('BEGIN IMMEDIATE')
                if not self._fits(conn, record, budget):
                    return False
                if conn.execute("SELECT 1 FROM sandboxes WHERE deployment_id=? AND session_id=? "
                                "AND state='STARTING'", (record.deployment_id, record.session_id)).fetchone():
                    return False
            conn.execute(
                """
                INSERT OR REPLACE INTO sandboxes (
                    sandbox_id, deployment_id, owner_scope, owner_workspace_id,
                    owner_session_id, session_id, workspace_key, runtime_kind,
                    state, volume_name, container_id, image_digest, runner_abi,
                    policy_digest, egress_network, limits_json, ttl_seconds,
                    expires_at, created_at, updated_at, last_used_at,
                    fence_generation, runtime_backend
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
                """,
                (
                    record.sandbox_id, record.deployment_id, record.owner_scope,
                    record.owner_workspace_id, record.owner_session_id,
                    record.session_id, record.workspace_key, record.runtime_kind,
                    record.state, record.volume_name, record.container_id,
                    record.image_digest, record.runner_abi, record.policy_digest,
                    record.egress_network, record.limits_json, record.ttl_seconds,
                    record.expires_at, record.created_at, record.updated_at,
                    record.last_used_at, record.fence_generation,
                    record.runtime_backend,
                ),
            )

            return True

    @staticmethod
    def _allocated(conn, deployment_id):
        return conn.execute("""
            SELECT count(*), coalesce(sum(json_extract(limits_json,'$.memory_bytes')),0),
                   coalesce(sum(coalesce(json_extract(limits_json,'$.cpu_request'),
                                         json_extract(limits_json,'$.cpu_count'))),0)
            FROM sandboxes WHERE deployment_id=? AND state NOT IN ('STOPPED','CHECKPOINTED')
        """, (deployment_id,)).fetchone()

    def allocated(self, deployment_id):
        with self._connect() as conn:
            return tuple(self._allocated(conn, deployment_id))

    def _fits(self, conn, record, budget):
        slots, memory, cpu = self._allocated(conn, record.deployment_id)
        max_slots, max_memory, max_cpu = budget
        limits = record.limits
        return (slots < max_slots and memory + limits['memory_bytes'] <= max_memory
                and cpu + (limits.get('cpu_request') or limits['cpu_count']) <= max_cpu + 1e-8)

    def reserve_growth(self, record, limits, budget):
        with self._lock, self._connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            _, used, cpu = self._allocated(conn, record.deployment_id)
            old = record.limits
            if (used + limits['memory_bytes'] - old['memory_bytes'] > budget[1] or
                    cpu + limits['cpu_request'] - (old.get('cpu_request') or old['cpu_count']) > budget[2] + 1e-8):
                return False
            return conn.execute("UPDATE sandboxes SET limits_json=? WHERE sandbox_id=? AND state='RUNNING' "
                                "AND limits_json=?", (json.dumps(limits), record.sandbox_id, record.limits_json)).rowcount == 1

    def reserve_resume(self, record, budget) -> bool:
        with self._lock, self._connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            if not self._fits(conn, record, budget):
                return False
            return conn.execute("UPDATE sandboxes SET state='STARTING', updated_at=? "
                                "WHERE sandbox_id=? AND state=? AND fence_generation=?",
                                (_utc_now(), record.sandbox_id, record.state, record.fence_generation)).rowcount == 1

    def retained_count(self, deployment_id):
        with self._connect() as conn:
            return conn.execute("SELECT count(*) FROM sandboxes WHERE deployment_id=? AND state!='WARM'",
                                (deployment_id,)).fetchone()[0]

    def warm_count(self, deployment_id):
        with self._connect() as conn:
            return conn.execute("SELECT count(*) FROM sandboxes WHERE deployment_id=? AND state='WARM'",
                                (deployment_id,)).fetchone()[0]

    def retire_warm(self, sandbox_id):
        with self._lock, self._connect() as conn:
            return conn.execute("UPDATE sandboxes SET state='DELETING' WHERE sandbox_id=? AND state='WARM'",
                                (sandbox_id,)).rowcount == 1

    def claim_warm(self, record):
        # Only never-assigned containers can enter WARM. Never recycle tenant volumes.
        with self._lock, self._connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            row = conn.execute("""SELECT sandbox_id FROM sandboxes WHERE deployment_id=? AND state='WARM'
                AND runtime_kind=? AND image_digest=? AND policy_digest IS ? AND expires_at>?
                AND json_remove(limits_json,'$.wall_time_seconds')=json_remove(?,'$.wall_time_seconds')
                ORDER BY created_at LIMIT 1""", (record.deployment_id, record.runtime_kind,
                    record.image_digest, record.policy_digest, _utc_now(), record.limits_json)).fetchone()
            if not row:
                return None
            conn.execute("""UPDATE sandboxes SET state='RUNNING',owner_scope=?,owner_workspace_id=?,
                owner_session_id=?,session_id=?,workspace_key=?,limits_json=?,ttl_seconds=?,expires_at=?,
                updated_at=?,last_used_at=? WHERE sandbox_id=?""", (record.owner_scope, record.owner_workspace_id,
                record.owner_session_id,record.session_id,record.workspace_key,record.limits_json,
                record.ttl_seconds, record.expires_at, _utc_now(), _utc_now(), row[0]))
            return self._row_to_sandbox(conn.execute('SELECT * FROM sandboxes WHERE sandbox_id=?', (row[0],)).fetchone())

    def clear_interrupted_create(self, scope):
        with self._connect() as conn:
            conn.execute("DELETE FROM idempotency WHERE key_scope=? AND operation='create' AND state='in_progress'",
                         (scope,))

    def abandon_create(self, scope, key):
        with self._lock, self._connect() as conn:
            conn.execute("DELETE FROM idempotency WHERE key_scope=? AND key=? AND operation='create' "
                         "AND state='in_progress'", (scope, key))

    def get_sandbox(self, sandbox_id: str) -> SandboxRecord | None:
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM sandboxes WHERE sandbox_id = ?", (sandbox_id,)
            ).fetchone()
        return self._row_to_sandbox(row)

    def get_sandbox_by_session(self, deployment_id: str, session_id: str) -> SandboxRecord | None:
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM sandboxes WHERE deployment_id = ? AND session_id = ? ORDER BY created_at DESC LIMIT 1",
                (deployment_id, session_id),
            ).fetchone()
        return self._row_to_sandbox(row)

    def list_sandboxes(self, deployment_id: str) -> list[SandboxRecord]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM sandboxes WHERE deployment_id = ? ORDER BY created_at",
                (deployment_id,),
            ).fetchall()
        return [self._row_to_sandbox(row) for row in rows if row is not None]

    def update_sandbox(self, sandbox_id: str, **fields: Any) -> None:
        if not fields:
            return
        allowed = {
            "state", "container_id", "policy_digest", "egress_network",
            "expires_at", "updated_at", "last_used_at", "runner_abi",
            "image_digest", "fence_generation", "limits_json",
        }
        unknown = set(fields) - allowed
        if unknown:
            raise ValueError(f"unsupported sandbox update fields: {sorted(unknown)}")
        fields["updated_at"] = _utc_now()
        assignments = ", ".join(f"{name} = ?" for name in fields)
        values = [*fields.values(), sandbox_id]
        with self._lock, self._connect() as conn:
            conn.execute(f"UPDATE sandboxes SET {assignments} WHERE sandbox_id = ?", values)

    def delete_sandbox(self, sandbox_id: str) -> None:
        with self._lock, self._connect() as conn:
            conn.execute("DELETE FROM sandboxes WHERE sandbox_id = ?", (sandbox_id,))

    def count_active(self, deployment_id: str) -> int:
        with self._connect() as conn:
            return conn.execute("SELECT COUNT(*) FROM sandboxes WHERE deployment_id=? "
                                "AND state NOT IN ('STOPPED','CHECKPOINTED','DELETING','ERROR')",
                                (deployment_id,)).fetchone()[0]

    @staticmethod
    def _row_to_sandbox(row: sqlite3.Row | None) -> SandboxRecord | None:
        if row is None:
            return None
        return SandboxRecord(
            sandbox_id=row["sandbox_id"],
            deployment_id=row["deployment_id"],
            owner_scope=row["owner_scope"],
            owner_workspace_id=row["owner_workspace_id"],
            owner_session_id=row["owner_session_id"],
            session_id=row["session_id"],
            workspace_key=row["workspace_key"],
            runtime_kind=row["runtime_kind"],
            state=row["state"],
            volume_name=row["volume_name"],
            container_id=row["container_id"],
            image_digest=row["image_digest"],
            runner_abi=row["runner_abi"],
            policy_digest=row["policy_digest"],
            egress_network=row["egress_network"],
            limits_json=row["limits_json"],
            ttl_seconds=row["ttl_seconds"],
            expires_at=row["expires_at"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
            last_used_at=row["last_used_at"],
            fence_generation=int(row["fence_generation"] or 0),
            runtime_backend=str(row["runtime_backend"] or "docker"),
        )

    # --- idempotency -------------------------------------------------------

    def begin_idempotent(
        self, key_scope: str, key: str, operation: str, payload_hash: str
    ) -> tuple[bool, IdempotencyRecord | None]:
        """Atomically claim an idempotency slot.

        Returns ``(True, None)`` when the caller may proceed, or
        ``(False, existing)`` when the key was already used.
        """
        now = _utc_now()
        with self._lock, self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            existing = conn.execute(
                "SELECT * FROM idempotency WHERE key_scope = ? AND key = ?",
                (key_scope, key),
            ).fetchone()
            if existing is not None:
                return False, IdempotencyRecord(
                    key_scope=existing["key_scope"],
                    key=existing["key"],
                    operation=existing["operation"],
                    payload_hash=existing["payload_hash"],
                    state=existing["state"],
                    result_json=existing["result_json"],
                    error_code=existing["error_code"],
                )
            conn.execute(
                "INSERT INTO idempotency (key_scope, key, operation, payload_hash, state, created_at, updated_at) "
                "VALUES (?,?,?,?,?,?,?)",
                (key_scope, key, operation, payload_hash, "in_progress", now, now),
            )
            return True, None

    def complete_idempotent(
        self,
        key_scope: str,
        key: str,
        *,
        state: str,
        result_json: str | None = None,
        error_code: str | None = None,
    ) -> None:
        now = _utc_now()
        with self._lock, self._connect() as conn:
            conn.execute(
                "UPDATE idempotency SET state = ?, result_json = ?, error_code = ?, updated_at = ? "
                "WHERE key_scope = ? AND key = ?",
                (state, result_json, error_code, now, key_scope, key),
            )

    # --- executions --------------------------------------------------------

    def create_execution(
        self,
        *,
        execution_id: str,
        sandbox_id: str,
        deployment_id: str,
        operation: str,
        argv_digest: str,
    ) -> None:
        now = _utc_now()
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT INTO executions (execution_id, sandbox_id, deployment_id, operation, status, argv_digest, started_at) "
                "VALUES (?,?,?,?,?,?,?)",
                (execution_id, sandbox_id, deployment_id, operation, "running", argv_digest, now),
            )

    def finish_execution(
        self,
        *,
        execution_id: str,
        status: str,
        exit_code: int | None,
        timed_out: bool,
        truncated: bool,
        latency_ms: int | None,
        finished_reason: str | None = None,
        result_json: str | None = None,
    ) -> None:
        now = _utc_now()
        with self._lock, self._connect() as conn:
            conn.execute(
                "UPDATE executions SET status = ?, exit_code = ?, timed_out = ?, truncated = ?, latency_ms = ?, finished_at = ?, finished_reason = ?, result_json = COALESCE(?,result_json) "
                "WHERE execution_id = ?",
                (status, exit_code, 1 if timed_out else 0, 1 if truncated else 0, latency_ms, now, finished_reason, result_json, execution_id),
            )
            if result_json:
                conn.execute("UPDATE idempotency SET state='succeeded',result_json=?,updated_at=? "
                    "WHERE json_extract(result_json,'$.execution_id')=? AND operation IN ('agent.start','agent','fixed')",
                    (result_json,now,execution_id))

    def active_executions(self, deployment_id: str) -> list[dict[str, Any]]:
        with self._lock, self._connect() as conn:
            return [dict(row) for row in conn.execute(
                "SELECT * FROM executions WHERE deployment_id=? AND status IN ('running','cancelling')",
                (deployment_id,))]

    def execution_cleanup_pending(self, deployment_id):
        with self._lock,self._connect() as conn:
            return [dict(row) for row in conn.execute("SELECT * FROM executions WHERE deployment_id=? "
                "AND result_json IS NOT NULL AND supervisor_cleaned=0 LIMIT 32",(deployment_id,))]

    def mark_execution_cleaned(self, execution_id):
        with self._lock,self._connect() as conn:
            conn.execute('UPDATE executions SET supervisor_cleaned=1 WHERE execution_id=?',(execution_id,))

    def get_execution(self, execution_id: str) -> dict[str, Any] | None:
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM executions WHERE execution_id = ?", (execution_id,)
            ).fetchone()
        return dict(row) if row is not None else None

    def cancel_execution(self, execution_id: str) -> bool:
        """Mark an execution cancel-requested. Returns True when a live
        (running) execution was marked; False when it is already terminal."""
        now = _utc_now()
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT status FROM executions WHERE execution_id = ?", (execution_id,)
            ).fetchone()
            if row is None:
                return False
            if row["status"] in ("succeeded", "failed", "timeout", "cancelled"):
                return False
            conn.execute(
                "UPDATE executions SET cancel_requested_at = ?, status = ?, finished_reason = ? "
                "WHERE execution_id = ?",
                (now, "cancelling", "cancelled", execution_id),
            )
            return True

    # --- runtimes (bootstrap records) --------------------------------------

    def upsert_runtime(
        self,
        *,
        runtime_kind: str,
        image_digest: str,
        runner_abi: str,
        source: str,
        labels: dict[str, Any],
        smoke_status: str,
    ) -> None:
        now = _utc_now()
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO runtime_records ("
                "runtime_kind, image_digest, runner_abi, source, labels_json, "
                "smoke_status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
                (
                    runtime_kind,
                    image_digest,
                    runner_abi,
                    source,
                    json.dumps(labels, sort_keys=True),
                    smoke_status,
                    now,
                    now,
                ),
            )

    def get_runtime(self, runtime_kind: str) -> dict[str, Any] | None:
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM runtime_records WHERE runtime_kind = ?", (runtime_kind,)
            ).fetchone()
        if row is None:
            return None
        record = dict(row)
        try:
            record["labels"] = json.loads(record.get("labels_json") or "{}")
        except json.JSONDecodeError:
            record["labels"] = {}
        return record

    def list_runtimes(self) -> list[dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM runtime_records ORDER BY runtime_kind"
            ).fetchall()
        result: list[dict[str, Any]] = []
        for row in rows:
            record = dict(row)
            try:
                record["labels"] = json.loads(record.get("labels_json") or "{}")
            except json.JSONDecodeError:
                record["labels"] = {}
            result.append(record)
        return result

    def prune_stale_records(self, retention_seconds: int = 86400) -> dict[str, int]:
        """Delete terminal execution and idempotency rows older than retention_seconds."""
        cutoff = (datetime.now(timezone.utc) - timedelta(seconds=max(60, retention_seconds))).isoformat(
            timespec="seconds"
        )
        with self._lock, self._connect() as conn:
            exec_cur = conn.execute(
                "DELETE FROM executions "
                "WHERE status IN ('succeeded', 'failed', 'timeout', 'cancelled', 'lost') "
                "AND COALESCE(finished_at, started_at) <= ?",
                (cutoff,),
            )
            idem_cur = conn.execute(
                "DELETE FROM idempotency "
                "WHERE state != 'in_progress' AND updated_at <= ?",
                (cutoff,),
            )
            return {
                "executions": int(exec_cur.rowcount or 0),
                "idempotency": int(idem_cur.rowcount or 0),
            }
