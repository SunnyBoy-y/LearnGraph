from __future__ import annotations

import hashlib
from dataclasses import dataclass
from typing import Any

from sqlalchemy import inspect
from sqlalchemy.engine import Connection
from sqlalchemy.schema import CreateColumn

from app.domain.migration_models import SchemaRevision
from app.core.migrations.voice_reliability import apply_voice_reliability_migration
from app.domain.models import SubAppInteractionEvent, utc_now
from app.core.migrations.native_billing import apply_native_billing_migration
from app.core.migrations.scheduled_automation import apply_scheduled_automation
from app.core.migrations.session_browser import apply_session_browser
from app.core.migrations.file_library import apply_file_library, apply_file_page_index, reconcile_blob_paths
from app.core.migrations.chat_goal_checkpoint import apply_chat_goal_checkpoint
from app.core.migrations.document_chunk_revisions import apply_document_chunk_revisions


@dataclass(frozen=True, slots=True)
class SchemaMigration:
    revision: str
    description: str
    apply: Any

    @property
    def checksum(self) -> str:
        source = f"{self.revision}\0{self.description}".encode("utf-8")
        return hashlib.sha256(source).hexdigest()


def _memory_foundation(connection: Connection) -> None:
    if connection.dialect.name != "sqlite":
        return
    capability = "unicode"
    try:
        connection.exec_driver_sql(
            "CREATE VIRTUAL TABLE IF NOT EXISTS memory_search_fts USING fts5("
            "document_id UNINDEXED, tenant_id UNINDEXED, workspace_id UNINDEXED, "
            "subject, content, keywords, memory_type, entity_aliases, tokenize='trigram')"
        )
        capability = "trigram"
    except Exception:
        connection.exec_driver_sql(
            "CREATE VIRTUAL TABLE IF NOT EXISTS memory_search_fts USING fts5("
            "document_id UNINDEXED, tenant_id UNINDEXED, workspace_id UNINDEXED, "
            "subject, content, keywords, memory_type, entity_aliases)"
        )
        capability = "unicode"
    # Record tokenizer capability for operators; last_error column is reused as a
    # small status slot for this non-positional projector marker.
    connection.exec_driver_sql(
        "CREATE TABLE IF NOT EXISTS memory_projection_checkpoints ("
        "projector_name VARCHAR(120) NOT NULL PRIMARY KEY, "
        "projection_version INTEGER NOT NULL DEFAULT 1, "
        "last_global_position INTEGER NOT NULL DEFAULT 0, "
        "lease_owner VARCHAR(120), "
        "lease_until DATETIME, "
        "last_error TEXT NOT NULL DEFAULT '', "
        "updated_at DATETIME NOT NULL)"
    )
    # capability is a controlled token (trigram|unicode), never user input.
    connection.exec_driver_sql(
        "INSERT OR REPLACE INTO memory_projection_checkpoints("
        "projector_name, projection_version, last_global_position, last_error, updated_at) "
        f"VALUES ('memory_search_fts_capability', 1, 0, '{capability}', CURRENT_TIMESTAMP)"
    )


def _memory_outbox_lease_generation(connection: Connection) -> None:
    if connection.dialect.name != "sqlite":
        return
    columns = {
        column["name"]
        for column in inspect(connection).get_columns("memory_projection_outbox")
    }
    if "lease_generation" not in columns:
        connection.exec_driver_sql(
            "ALTER TABLE memory_projection_outbox "
            "ADD COLUMN lease_generation INTEGER NOT NULL DEFAULT 0"
        )
    connection.exec_driver_sql(
        "CREATE INDEX IF NOT EXISTS ix_memory_outbox_claim "
        "ON memory_projection_outbox (status, available_at, lease_until)"
    )


def _record_ledger_baseline(connection: Connection) -> None:
    """No-op: the v1.0.0 row this migration inserts is the ledger baseline."""
    del connection


def _sandbox_backend_resource_ref(connection: Connection) -> None:
    """Additive columns that let existing sessions route to their owning backend.

    New sessions record the backend that created them (``docker`` today,
    ``sandboxd`` after the control-plane migration). Existing rows keep their
    legacy ``backend_session_ref`` untouched; the new columns are nullable (or
    defaulted) so no data rewrite is required.
    """
    sandbox_columns = {
        column["name"] for column in inspect(connection).get_columns("sandbox_sessions")
    }
    if "backend_resource_ref" not in sandbox_columns:
        connection.exec_driver_sql(
            "ALTER TABLE sandbox_sessions ADD COLUMN backend_resource_ref VARCHAR(255)"
        )
    if "backend_protocol_version" not in sandbox_columns:
        connection.exec_driver_sql(
            "ALTER TABLE sandbox_sessions ADD COLUMN backend_protocol_version VARCHAR(40)"
        )
    mcp_columns = {
        column["name"] for column in inspect(connection).get_columns("mcp_runner_sessions")
    }
    if "backend_id" not in mcp_columns:
        connection.exec_driver_sql(
            "ALTER TABLE mcp_runner_sessions "
            "ADD COLUMN backend_id VARCHAR(80) NOT NULL DEFAULT 'docker'"
        )


def _subapp_interaction_events(connection: Connection) -> None:
    """Create the additive sub-application interaction event ledger."""

    SubAppInteractionEvent.__table__.create(bind=connection, checkfirst=True)


def _sandbox_execution_pool(connection: Connection) -> None:
    """Create execution-pool tables (instance/workspace/job/reservation).

    These are additive; existing sandbox_sessions/tasks/commands remain the
    compatible runtime view during the migration window.
    """
    from app.domain.models import (
        SandboxInstance,
        SandboxJob,
        SandboxReservation,
        SandboxWorkspace,
    )

    for table in (
        SandboxInstance.__table__,
        SandboxWorkspace.__table__,
        SandboxJob.__table__,
        SandboxReservation.__table__,
    ):
        table.create(bind=connection, checkfirst=True)
    job_columns = {
        column["name"] for column in inspect(connection).get_columns("sandbox_jobs")
    }
    if "payload_json" not in job_columns:
        connection.exec_driver_sql(
            "ALTER TABLE sandbox_jobs ADD COLUMN payload_json JSON NOT NULL DEFAULT '{}'"
        )
    execution_columns = {
        column["name"] for column in inspect(connection).get_columns("sandbox_executions")
    }
    for column, ddl in (
        ("job_id", "ALTER TABLE sandbox_executions ADD COLUMN job_id VARCHAR(36)"),
        ("instance_id", "ALTER TABLE sandbox_executions ADD COLUMN instance_id VARCHAR(36)"),
        ("reservation_id", "ALTER TABLE sandbox_executions ADD COLUMN reservation_id VARCHAR(36)"),
        ("workspace_key", "ALTER TABLE sandbox_executions ADD COLUMN workspace_key VARCHAR(120)"),
        ("cancel_requested_at", "ALTER TABLE sandbox_executions ADD COLUMN cancel_requested_at DATETIME"),
        ("finished_reason", "ALTER TABLE sandbox_executions ADD COLUMN finished_reason VARCHAR(40)"),
    ):
        if column not in execution_columns:
            connection.exec_driver_sql(ddl)
    command_columns = {
        column["name"] for column in inspect(connection).get_columns("sandbox_agent_commands")
    }
    if "job_id" not in command_columns:
        connection.exec_driver_sql(
            "ALTER TABLE sandbox_agent_commands ADD COLUMN job_id VARCHAR(36)"
        )
    if "instance_id" not in command_columns:
        connection.exec_driver_sql(
            "ALTER TABLE sandbox_agent_commands ADD COLUMN instance_id VARCHAR(36)"
        )
    connection.exec_driver_sql(
        "CREATE INDEX IF NOT EXISTS ix_sandbox_executions_job ON sandbox_executions (job_id)"
    )
    connection.exec_driver_sql(
        "CREATE INDEX IF NOT EXISTS ix_sandbox_agent_commands_job ON sandbox_agent_commands (job_id)"
    )


def _sandbox_toolkit_tables(connection: Connection) -> None:
    """Create sandbox_todos / sandbox_kernels for the sandbox toolkit tools."""

    from app.domain.models import SandboxKernel, SandboxTodo

    SandboxTodo.__table__.create(bind=connection, checkfirst=True)
    SandboxKernel.__table__.create(bind=connection, checkfirst=True)


def _subapp_analytics_dimensions(connection: Connection) -> None:
    """Additive subapp analytics: event dimensions, session analytics snapshot,
    idempotency key, and the analysis-request ledger.

    All columns are nullable/defaulted so existing rows are untouched; the
    unique ``(session_id, client_event_id)`` index only constrains rows that
    carry a client id (SQLite treats NULLs as distinct).
    """
    from app.domain.models import SubAppAnalysisRequest

    SubAppAnalysisRequest.__table__.create(bind=connection, checkfirst=True)

    event_columns = {
        column["name"] for column in inspect(connection).get_columns("subapp_interaction_events")
    }
    for column, ddl in (
        ("client_event_id", "ALTER TABLE subapp_interaction_events ADD COLUMN client_event_id VARCHAR(64)"),
        ("sequence", "ALTER TABLE subapp_interaction_events ADD COLUMN sequence INTEGER"),
        ("schema_version", "ALTER TABLE subapp_interaction_events ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 1"),
        ("occurred_at", "ALTER TABLE subapp_interaction_events ADD COLUMN occurred_at DATETIME"),
        ("bundle_id", "ALTER TABLE subapp_interaction_events ADD COLUMN bundle_id VARCHAR(36)"),
        ("component_id", "ALTER TABLE subapp_interaction_events ADD COLUMN component_id VARCHAR(120)"),
        ("component_version", "ALTER TABLE subapp_interaction_events ADD COLUMN component_version VARCHAR(40)"),
        ("delivery_attempt", "ALTER TABLE subapp_interaction_events ADD COLUMN delivery_attempt INTEGER NOT NULL DEFAULT 1"),
        ("source", "ALTER TABLE subapp_interaction_events ADD COLUMN source VARCHAR(24) NOT NULL DEFAULT 'semantic'"),
        ("privacy_class", "ALTER TABLE subapp_interaction_events ADD COLUMN privacy_class VARCHAR(24) NOT NULL DEFAULT 'session'"),
        ("analysis_status", "ALTER TABLE subapp_interaction_events ADD COLUMN analysis_status VARCHAR(24) NOT NULL DEFAULT 'none'"),
    ):
        if column not in event_columns:
            connection.exec_driver_sql(ddl)
    connection.exec_driver_sql(
        "CREATE INDEX IF NOT EXISTS uq_subapp_interaction_events_session_client "
        "ON subapp_interaction_events (session_id, client_event_id)"
    )
    connection.exec_driver_sql(
        "CREATE INDEX IF NOT EXISTS ix_subapp_interaction_events_bundle "
        "ON subapp_interaction_events (bundle_id)"
    )
    session_columns = {
        column["name"] for column in inspect(connection).get_columns("subapp_sessions")
    }
    if "analytics" not in session_columns:
        connection.exec_driver_sql(
            "ALTER TABLE subapp_sessions ADD COLUMN analytics JSON"
        )


def _sandbox_agent_tables(connection: Connection) -> None:
    """v1.5.0: durable sub-agent task identity and lifecycle event stream."""
    from app.domain.models import SandboxAgentEvent, SandboxAgentTask

    SandboxAgentTask.__table__.create(bind=connection, checkfirst=True)
    SandboxAgentEvent.__table__.create(bind=connection, checkfirst=True)


def _graph_cover_column(connection: Connection) -> None:
    """Add the optional user/Agent-selected cover to existing graph tables.

    ``Base.metadata.create_all`` handles fresh databases, while this additive
    migration covers persisted SQLite, PostgreSQL, and MySQL installations.
    ``TEXT`` is portable across the supported SQLAlchemy dialects.
    """

    graph_columns = {
        column["name"] for column in inspect(connection).get_columns("graphs")
    }
    if "cover_svg" not in graph_columns:
        connection.exec_driver_sql("ALTER TABLE graphs ADD COLUMN cover_svg TEXT")


def _voice_foundation(connection: Connection) -> None:
    """Create the durable full-duplex voice control-plane tables.

    ``create_all`` covers new databases; this additive revision is needed for
    existing installations and is intentionally idempotent for rolling
    deploys/multi-worker startup.
    """
    from app.domain.models import (
        VoiceEventRecord,
        VoiceSessionRecord,
        VoiceTaskLinkRecord,
        VoiceTurnRecord,
    )

    from app.core.database import ensure_voice_event_type_column

    ensure_voice_event_type_column(connection)
    for table in (
        VoiceSessionRecord.__table__,
        VoiceTurnRecord.__table__,
        VoiceEventRecord.__table__,
        VoiceTaskLinkRecord.__table__,
    ):
        table.create(bind=connection, checkfirst=True)


def _voice_turn_failure_reason(connection: Connection) -> None:
    """Add ``voice_turns.failure_reason`` for pre-existing installations.

    ``create_all`` covers new databases; this keeps an upgraded database able to
    explain a turn that ended without an answer. Idempotent, like every other
    additive revision here.
    """

    from sqlalchemy import inspect

    inspector = inspect(connection)
    if not inspector.has_table("voice_turns"):
        return
    columns = {str(column["name"]) for column in inspector.get_columns("voice_turns")}
    if "failure_reason" in columns:
        return
    connection.exec_driver_sql("ALTER TABLE voice_turns ADD COLUMN failure_reason VARCHAR(120)")


def _learning_packages(connection: Connection) -> None:
    from app.domain.learning_package_models import (
        LearningPolicy, LearningEligibility, LearningBuild, LearningPackage,
        LearningEnrollment, LearningAttempt, LearningAchievement,
    )
    for model in (LearningPolicy, LearningEligibility, LearningBuild, LearningPackage,
                  LearningEnrollment, LearningAttempt, LearningAchievement):
        model.__table__.create(bind=connection, checkfirst=True)


def _graph_cover_ai_jobs(connection: Connection) -> None:
    """Create the durable AI cover job table for pre-existing installations.

    ``create_all`` covers fresh databases; this additive revision keeps upgraded
    SQLite/PostgreSQL/MySQL installations able to record an AI cover attempt and
    its readable failure reason. Idempotent, like every other revision here.
    """

    from app.domain.graph_cover_models import GraphCoverJob

    GraphCoverJob.__table__.create(bind=connection, checkfirst=True)


def _voice_runtime_owner_and_playback(connection: Connection) -> None:
    """Add runtime owner leases and actual playback state to existing voice rows."""

    from app.domain.models import (
        VoiceSessionRecord,
        VoiceSpeechDeliveryRecord,
        VoiceTaskLinkRecord,
    )

    for table in (
        VoiceSessionRecord.__table__,
        VoiceSpeechDeliveryRecord.__table__,
        VoiceTaskLinkRecord.__table__,
    ):
        if not inspect(connection).has_table(table.name):
            continue
        existing = {
            str(column["name"])
            for column in inspect(connection).get_columns(table.name)
        }
        for column in table.columns:
            if column.name in existing:
                continue
            ddl = str(CreateColumn(column).compile(dialect=connection.dialect))
            connection.exec_driver_sql(
                f'ALTER TABLE "{table.name}" ADD COLUMN {ddl}'
            )


def _memory_benchmark_source_metadata(connection: Connection) -> None:
    """Add structured provenance for external benchmark evidence."""

    from app.domain.memory_event_models import MemorySearchDocument

    table = MemorySearchDocument.__table__
    if not inspect(connection).has_table(table.name):
        return
    existing = {str(column["name"]) for column in inspect(connection).get_columns(table.name)}
    column = table.c.metadata_json
    if column.name not in existing:
        ddl = str(CreateColumn(column).compile(dialect=connection.dialect))
        connection.exec_driver_sql(f'ALTER TABLE "{table.name}" ADD COLUMN {ddl}')


def _voice_relay_stun_pool(connection: Connection) -> None:
    """Add an opt-in browser STUN pool without changing existing relay settings."""

    from app.domain.models import VoiceRelayConfig

    table = VoiceRelayConfig.__table__
    if not inspect(connection).has_table(table.name):
        table.create(bind=connection, checkfirst=True)
        return
    existing = {str(column["name"]) for column in inspect(connection).get_columns(table.name)}
    for name in ("stun_urls", "stun_fallback_enabled"):
        if name not in existing:
            ddl = str(CreateColumn(table.c[name]).compile(dialect=connection.dialect))
            connection.exec_driver_sql(f'ALTER TABLE "{table.name}" ADD COLUMN {ddl}')


def _voice_relay_generic_turn(connection: Connection) -> None:
    """Add generic TURN identity while labelling all legacy tokens Cloudflare."""

    from app.domain.models import VoiceRelayConfig

    table = VoiceRelayConfig.__table__
    if not inspect(connection).has_table(table.name):
        table.create(bind=connection, checkfirst=True)
        return
    existing = {str(column["name"]) for column in inspect(connection).get_columns(table.name)}
    for name in ("username", "secret_mode"):
        if name not in existing:
            ddl = str(CreateColumn(table.c[name]).compile(dialect=connection.dialect))
            connection.exec_driver_sql(f'ALTER TABLE "{table.name}" ADD COLUMN {ddl}')


def _user_avatar(connection: Connection) -> None:
    columns = {column["name"] for column in inspect(connection).get_columns("users")}
    if "avatar_url" not in columns:
        connection.exec_driver_sql("ALTER TABLE users ADD COLUMN avatar_url TEXT")


def _opening_prompt_cache(connection: Connection) -> None:
    from app.domain.models import OpeningPromptCache

    OpeningPromptCache.__table__.create(bind=connection, checkfirst=True)


def _memory_search_event_at(connection: Connection) -> None:
    """Add ``memory_search_documents.event_at`` and backfill existing rows."""

    from app.domain.memory_event_models import MemorySearchDocument

    table = MemorySearchDocument.__table__
    if not inspect(connection).has_table(table.name):
        return
    existing = {str(column["name"]) for column in inspect(connection).get_columns(table.name)}
    if "event_at" not in existing:
        ddl = str(CreateColumn(table.c.event_at).compile(dialect=connection.dialect))
        connection.exec_driver_sql(f'ALTER TABLE "{table.name}" ADD COLUMN {ddl}')
    connection.exec_driver_sql(
        "CREATE INDEX IF NOT EXISTS ix_memory_search_event_at "
        "ON memory_search_documents (workspace_id, event_at)"
    )
    if inspect(connection).has_table("memory_records"):
        connection.exec_driver_sql(
            "UPDATE memory_search_documents "
            "SET event_at = COALESCE("
            "(SELECT COALESCE(mr.event_at, mr.created_at) FROM memory_records mr "
            "WHERE mr.id = memory_search_documents.target_id), "
            "valid_from, created_at) "
            "WHERE target_type = 'memory' AND event_at IS NULL"
        )
    connection.exec_driver_sql(
        "UPDATE memory_search_documents "
        "SET event_at = COALESCE(valid_from, created_at) "
        "WHERE event_at IS NULL"
    )


def _project_sorting_and_activity(connection: Connection) -> None:
    """Add ``projects.is_pinned`` / ``projects.last_activity_at`` and backfill activity."""

    from datetime import datetime, timezone
    from app.domain.models import Project

    inspector = inspect(connection)
    table = Project.__table__
    if not inspector.has_table(table.name):
        return
    existing = {str(column["name"]) for column in inspector.get_columns(table.name)}
    if "is_pinned" not in existing:
        default_literal = "0" if connection.dialect.name == "sqlite" else "FALSE"
        connection.exec_driver_sql(
            f'ALTER TABLE "{table.name}" ADD COLUMN is_pinned BOOLEAN NOT NULL DEFAULT {default_literal}'
        )
    if "last_activity_at" not in existing:
        ddl = str(CreateColumn(table.c.last_activity_at).compile(dialect=connection.dialect))
        connection.exec_driver_sql(f'ALTER TABLE "{table.name}" ADD COLUMN {ddl}')
    connection.exec_driver_sql(
        "CREATE INDEX IF NOT EXISTS ix_projects_workspace_pinned_activity "
        "ON projects (workspace_id, is_pinned, last_activity_at)"
    )

    has_sessions = inspector.has_table("chat_sessions")
    has_messages = inspector.has_table("messages")
    has_change_sets = inspector.has_table("graph_change_sets")
    has_goals = inspector.has_table("goals")

    def _as_dt(value):
        if value is None:
            return None
        if isinstance(value, datetime):
            return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
        if isinstance(value, str):
            try:
                parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
                return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
            except ValueError:
                return None
        return None

    rows = connection.exec_driver_sql(
        "SELECT id, created_at, primary_graph_id, primary_goal_id "
        "FROM projects WHERE last_activity_at IS NULL"
    ).fetchall()
    for project_id, created_at, primary_graph_id, primary_goal_id in rows:
        candidates = [dt for dt in (_as_dt(created_at),) if dt is not None]
        if has_sessions and has_messages:
            row = connection.exec_driver_sql(
                "SELECT MAX(m.created_at) FROM messages m "
                "JOIN chat_sessions s ON s.id = m.session_id "
                "WHERE s.project_id = ? AND m.role = 'user'",
                (project_id,),
            ).fetchone() if connection.dialect.name == "sqlite" else None
            if connection.dialect.name != "sqlite":
                from sqlalchemy import text
                row = connection.execute(
                    text(
                        "SELECT MAX(m.created_at) FROM messages m "
                        "JOIN chat_sessions s ON s.id = m.session_id "
                        "WHERE s.project_id = :pid AND m.role = 'user'"
                    ),
                    {"pid": project_id},
                ).fetchone()
            if row and (dt := _as_dt(row[0])) is not None:
                candidates.append(dt)
        if has_sessions:
            from sqlalchemy import text
            row = connection.execute(
                text("SELECT MAX(created_at) FROM chat_sessions WHERE project_id = :pid"),
                {"pid": project_id},
            ).fetchone()
            if row and (dt := _as_dt(row[0])) is not None:
                candidates.append(dt)
        if has_change_sets and primary_graph_id:
            from sqlalchemy import text
            row = connection.execute(
                text(
                    "SELECT MAX(reviewed_at) FROM graph_change_sets "
                    "WHERE graph_id = :gid AND status = 'confirmed'"
                ),
                {"gid": primary_graph_id},
            ).fetchone()
            if row and (dt := _as_dt(row[0])) is not None:
                candidates.append(dt)
        if has_goals and primary_goal_id:
            from sqlalchemy import text
            row = connection.execute(
                text("SELECT updated_at FROM goals WHERE id = :goal_id"),
                {"goal_id": primary_goal_id},
            ).fetchone()
            if row and (dt := _as_dt(row[0])) is not None:
                candidates.append(dt)
        if candidates:
            from sqlalchemy import text
            latest = max(candidates)
            connection.execute(
                text(
                    "UPDATE projects SET last_activity_at = :ts "
                    "WHERE id = :pid AND last_activity_at IS NULL"
                ),
                {"ts": latest, "pid": project_id},
            )


def _channel_conversation_visibility(connection: Connection) -> None:
    from app.domain.im_models import ChannelConversation

    table = ChannelConversation.__table__
    column = table.c.hidden_from_hub
    if column.name not in {item["name"] for item in inspect(connection).get_columns(table.name)}:
        ddl = str(CreateColumn(column).compile(dialect=connection.dialect))
        connection.exec_driver_sql(f'ALTER TABLE "{table.name}" ADD COLUMN {ddl}')


def _browser_profiles_and_web_monitors(connection: Connection) -> None:
    from app.domain.models import BrowserProfile, WebMonitorState

    BrowserProfile.__table__.create(bind=connection, checkfirst=True)
    WebMonitorState.__table__.create(bind=connection, checkfirst=True)


def _channel_tasks(connection: Connection) -> None:
    from app.domain.channel_task_models import ChannelTask, ChannelTaskReceipt

    # Old combined text can contain quoted/forwarded material; do not backfill
    # it as user-authored controls. Nullable TEXT works for SQLite and PostgreSQL.
    inspector = inspect(connection)
    if inspector.has_table("im_inbound") and "authored_text" not in {
        col["name"] for col in inspector.get_columns("im_inbound")
    }:
        connection.exec_driver_sql("ALTER TABLE im_inbound ADD COLUMN authored_text TEXT")
    for table in (ChannelTask.__table__, ChannelTaskReceipt.__table__):
        table.create(connection, checkfirst=True)


def _sandbox_job_worker_leases(connection: Connection) -> None:
    from app.domain.models import SandboxJob

    table = SandboxJob.__table__
    columns = {column["name"] for column in inspect(connection).get_columns(table.name)}
    for name in ("claim_token", "worker_lease_until"):
        if name not in columns:
            ddl = str(CreateColumn(table.c[name]).compile(dialect=connection.dialect))
            name_sql = connection.dialect.identifier_preparer.quote(table.name)
            connection.exec_driver_sql(f"ALTER TABLE {name_sql} ADD COLUMN {ddl}")


def _reconcile_channel_tasks_and_worker_leases(connection: Connection) -> None:
    _channel_tasks(connection)
    _sandbox_job_worker_leases(connection)


def _project_local_directories(connection: Connection) -> None:
    from app.domain.models import Project

    if "local_path" not in {col["name"] for col in inspect(connection).get_columns("projects")}:
        ddl = str(CreateColumn(Project.__table__.c.local_path).compile(dialect=connection.dialect))
        connection.exec_driver_sql(f'ALTER TABLE "projects" ADD COLUMN {ddl}')
    for index in Project.__table__.indexes:
        if index.name == "ix_projects_local_path":
            index.create(connection, checkfirst=True)


def _mcp_connection_settings(connection: Connection) -> None:
    inspector = inspect(connection)
    if not inspector.has_table("mcp_servers"):
        return
    columns = {column["name"] for column in inspector.get_columns("mcp_servers")}
    if "headers_ciphertext" not in columns:
        connection.exec_driver_sql("ALTER TABLE mcp_servers ADD COLUMN headers_ciphertext TEXT")
    if "connection_json" not in columns:
        connection.exec_driver_sql("ALTER TABLE mcp_servers ADD COLUMN connection_json JSON")


def _queued_turn_leases(connection: Connection) -> None:
    from app.domain.queued_turn_models import QueuedChatTurn

    table = QueuedChatTurn.__table__
    inspector = inspect(connection)
    if not inspector.has_table(table.name):
        table.create(connection)
        return
    columns = {column['name'] for column in inspector.get_columns(table.name)}
    for name in ('request_hash', 'claim_token', 'claim_expires_at'):
        if name not in columns:
            type_sql = table.c[name].type.compile(dialect=connection.dialect)
            connection.exec_driver_sql(f'ALTER TABLE queued_chat_turns ADD COLUMN {name} {type_sql}')


def _acp_tables(connection: Connection) -> None:
    from app.domain.acp_models import ACPAgentConfig, ACPSessionBinding

    ACPAgentConfig.__table__.create(bind=connection, checkfirst=True)
    ACPSessionBinding.__table__.create(bind=connection, checkfirst=True)


def _memory_governance(connection: Connection) -> None:
    from app.domain.memory_event_models import (
        LearningNodeState, MemoryBudget, MemoryChoice, MemoryDecision, MemoryDependency, MemoryGuard,
        MemoryIssue, MemoryReceipt, MemorySlot,
    )
    for model in (MemoryGuard, MemorySlot, MemoryDecision, MemoryDependency, MemoryIssue,
                  MemoryBudget, MemoryReceipt, MemoryChoice, LearningNodeState):
        model.__table__.create(connection, checkfirst=True)
    table = LearningNodeState.__table__
    if "performance_json" not in {c["name"] for c in inspect(connection).get_columns(table.name)}:
        column = CreateColumn(table.c.performance_json).compile(dialect=connection.dialect)
        connection.exec_driver_sql(f"ALTER TABLE {table.name} ADD COLUMN {column}")


def _memory_learning_pauses(connection: Connection) -> None:
    from app.domain.models import MemoryLearningPause
    MemoryLearningPause.__table__.create(connection, checkfirst=True)


def _memory_draft_owner(connection: Connection) -> None:
    from app.domain.models import MemoryDraft
    table = MemoryDraft.__table__
    if not inspect(connection).has_table(table.name):
        table.create(connection)
    elif "subject_user_id" not in {c["name"] for c in inspect(connection).get_columns(table.name)}:
        column = CreateColumn(table.c.subject_user_id).compile(dialect=connection.dialect)
        connection.exec_driver_sql(f"ALTER TABLE {table.name} ADD COLUMN {column}")


MIGRATIONS = (
    SchemaMigration("0001_memory_foundation", "Create event-store FTS projection", _memory_foundation),
    SchemaMigration(
        "0002_memory_outbox_lease_generation",
        "Add generation-aware outbox lease ownership",
        _memory_outbox_lease_generation,
    ),
    SchemaMigration(
        "0003_subapp_interaction_events",
        "Create sub-application interaction event ledger",
        _subapp_interaction_events,
    ),
    # Keep revision/description in sync with CURRENT_SCHEMA_REVISION /
    # CURRENT_SCHEMA_DESCRIPTION in app.core.database.
    SchemaMigration(
        "v1.0.0",
        "Schema Revision Ledger baseline — all tables up to P0 sandbox hardening",
        _record_ledger_baseline,
    ),
    SchemaMigration(
        "v1.1.0",
        "Additive sandbox backend routing columns for mixed-backend drain",
        _sandbox_backend_resource_ref,
    ),
    SchemaMigration(
        "v1.2.0",
        "Execution pool: sandbox instances/workspaces/jobs/reservations",
        _sandbox_execution_pool,
    ),
    SchemaMigration(
        "v1.3.0",
        "Sandbox toolkit: sandbox_todos and sandbox_kernels tables",
        _sandbox_toolkit_tables,
    ),
    SchemaMigration(
        "v1.4.0",
        "Subapp analytics dimensions, session analytics snapshot, analysis-request ledger",
        _subapp_analytics_dimensions,
    ),
    SchemaMigration(
        "v1.5.0",
        "Durable sub-agent tasks and lifecycle events",
        _sandbox_agent_tables,
    ),
    SchemaMigration(
        "v1.6.0",
        "Add optional user-selected graph cover data",
        _graph_cover_column,
    ),
    SchemaMigration(
        "v1.7.0",
        "Durable full-duplex voice sessions, turns, events and task links",
        _voice_foundation,
    ),
    SchemaMigration(
        "v1.7.1",
        "Record why a completed voice turn produced no answer",
        _voice_turn_failure_reason,
    ),
    SchemaMigration(
        "v1.8.0",
        "Voice result inbox, idempotent delivery, revision and peer isolation",
        apply_voice_reliability_migration,
    ),
    SchemaMigration("v1.9.0", "Durable node learning packages, generation policies, assessments and achievements", _learning_packages),
    SchemaMigration(
        "v1.10.0",
        "Durable AI graph cover generation jobs (svg/image engines)",
        _graph_cover_ai_jobs,
    ),
    SchemaMigration(
        "v1.11.0",
        "Voice runtime owner leases and actual playback delivery state",
        _voice_runtime_owner_and_playback,
    ),
    SchemaMigration(
        "v1.12.0",
        "Structured source metadata for benchmark evidence retrieval",
        _memory_benchmark_source_metadata,
    ),
    SchemaMigration(
        "v1.13.0",
        "Voice task capability and approval metadata",
        _voice_runtime_owner_and_playback,
    ),
    SchemaMigration(
        "v1.14.0",
        "Independent manual STUN pool and opt-in Cloudflare fallback",
        _voice_relay_stun_pool,
    ),
    SchemaMigration(
        "v1.15.0",
        "Native USD and CNY billing, exact ledger and currency-scoped budgets",
        apply_native_billing_migration,
    ),
    SchemaMigration(
        "v1.16.0",
        "Persistent user avatars and editable display names",
        _user_avatar,
    ),
    SchemaMigration(
        "v1.17.0", "Prompt automation, finite schedules and event triggers",
        apply_scheduled_automation,
    ),
    SchemaMigration(
        "v1.18.0", "Bounded session navigator and ACL lookup indexes",
        apply_session_browser,
    ),
    SchemaMigration(
        "v1.19.0", "Private opening prompt pools and generation budgets",
        _opening_prompt_cache,
    ),
    SchemaMigration(
        "v1.20.0", "Generic TURN username and isolated credential kind",
        _voice_relay_generic_turn,
    ),
    SchemaMigration(
        "v1.22.0",
        "Temporal event_at projection and search index",
        _memory_search_event_at,
    ),
    SchemaMigration(
        "v1.23.0",
        "Project pinning, manual pinned order, and last_activity_at backfill",
        _project_sorting_and_activity,
    ),
    SchemaMigration(
        "v1.24.0",
        "Persist deletion of channel conversations",
        _channel_conversation_visibility,
    ),
    SchemaMigration(
        "v1.25.0",
        "Encrypted browser profiles and incremental web monitor state",
        _browser_profiles_and_web_monitors,
    ),
    SchemaMigration(
        "v1.26.0", "Scoped channel tasks, idempotent controls and delivery fencing", _channel_tasks,
    ),
    SchemaMigration(
        "v1.27.0", "Virtual resource library folders and file placement",
        apply_file_library,
    ),
    SchemaMigration(
        "v1.28.0", "Reconcile scoped channel tasks and fenced sandbox worker leases",
        _reconcile_channel_tasks_and_worker_leases,
    ),
    SchemaMigration(
        "v1.29.0", "Bind desktop projects to persistent local directories",
        _project_local_directories,
    ),
    SchemaMigration(
        "v1.30.0", "Durable chat goal verification checkpoints and progress audit",
        apply_chat_goal_checkpoint,
    ),
    SchemaMigration(
        "v1.31.0", "MCP connection preferences and encrypted HTTP headers",
        _mcp_connection_settings,
    ),
    SchemaMigration("v1.32.0", "Queued chat request fingerprints and dispatch leases", _queued_turn_leases),
    SchemaMigration("v1.33.0", "ACP agent configurations and session bindings", _acp_tables),
    SchemaMigration("v1.34.0", "Scope immutable document chunk ordinals to each revision", apply_document_chunk_revisions),
    SchemaMigration("v1.35.0", "Index authorized file pages by creation time and identity", apply_file_page_index),
    SchemaMigration("v1.36.0", "Recount live workspace paths for content blobs", reconcile_blob_paths),
    SchemaMigration("v1.37.0", "Scoped memory decisions, maintenance and learning performance", _memory_governance),
    SchemaMigration("v1.38.0", "Bind memory drafts to their originating subject", _memory_draft_owner),
    SchemaMigration("v1.39.0", "Preserve excluded memory learning intervals", _memory_learning_pauses),
)

# Two previously shipped images used v1.21.0 for unrelated migrations.
# Preserve both histories; the idempotent temporal migration now runs at v1.22.0.
_LEGACY_V121_CHECKSUMS = frozenset(
    hashlib.sha256(f"v1.21.0\0{description}".encode("utf-8")).hexdigest()
    for description in (
        "Repair approval state of published file-generated graphs",
        "Temporal event_at projection and search index",
    )
)


def apply_schema_migrations(connection: Connection) -> None:
    """Apply ordered, checksum-verified migrations after ORM tables exist."""

    if "schema_revisions" not in inspect(connection).get_table_names():
        SchemaRevision.__table__.create(bind=connection, checkfirst=True)
    rows = {
        row[0]: row[1]
        for row in connection.exec_driver_sql(
            "SELECT revision, checksum FROM schema_revisions"
        ).fetchall()
    }
    if "v1.21.0" in rows and rows["v1.21.0"] not in _LEGACY_V121_CHECKSUMS:
        raise RuntimeError("Schema migration checksum mismatch: v1.21.0")

    for migration in MIGRATIONS:
        prior = rows.get(migration.revision)
        if prior is not None:
            if prior != migration.checksum:
                # Parallel local work reused v1.26.0. Keep the shipped channel
                # ledger intact; v1.28.0 idempotently installs both schemas.
                legacy_worker_checksum = hashlib.sha256(
                    b"v1.26.0\0Fenced sandbox job claims and renewable worker leases"
                ).hexdigest()
                if migration.revision == "v1.26.0" and prior == legacy_worker_checksum:
                    continue
                raise RuntimeError(
                    f"Schema migration checksum mismatch: {migration.revision}"
                )
            continue
        migration.apply(connection)
        connection.execute(
            SchemaRevision.__table__.insert().values(
                revision=migration.revision,
                checksum=migration.checksum,
                description=migration.description,
                applied_at=utc_now(),
            )
        )
