from __future__ import annotations

from datetime import datetime
from typing import Any

from sqlalchemy import (
    Boolean,
    DateTime,
    ForeignKey,
    JSON,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base
from app.domain.models import TimestampMixin, WorkspaceScopedMixin, new_id


class ACPAgentConfig(Base, TimestampMixin, WorkspaceScopedMixin):
    """A workspace-owned ACP agent endpoint and its launch approval state."""

    __tablename__ = "acp_agents"
    __table_args__ = (
        UniqueConstraint("workspace_id", "agent_key", name="uq_acp_agent_key"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    agent_key: Mapped[str] = mapped_column(String(80), index=True)
    display_name: Mapped[str] = mapped_column(String(160))
    transport: Mapped[str] = mapped_column(String(32), default="stdio", index=True)
    command: Mapped[list[str]] = mapped_column(JSON, default=list)
    args: Mapped[list[str]] = mapped_column(JSON, default=list)
    env_ciphertext: Mapped[str | None] = mapped_column(Text, nullable=True)
    default_cwd: Mapped[str | None] = mapped_column(String(1024), nullable=True)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    inject_learngraph_mcp: Mapped[bool] = mapped_column(Boolean, default=True)
    passthrough_external_mcp: Mapped[bool] = mapped_column(Boolean, default=False)
    launch_status: Mapped[str] = mapped_column(
        String(40), default="unapproved", index=True
    )
    launch_spec_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    launch_approved_by: Mapped[str | None] = mapped_column(String(64), nullable=True)
    launch_approved_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    capabilities_json: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    last_probed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )


class ACPSessionBinding(Base, TimestampMixin, WorkspaceScopedMixin):
    """Durable link between a LearnGraph ChatSession and an external ACP session."""

    __tablename__ = "acp_session_bindings"
    __table_args__ = (
        UniqueConstraint(
            "workspace_id",
            "chat_session_id",
            name="uq_acp_session_binding_chat",
        ),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=new_id)
    chat_session_id: Mapped[str] = mapped_column(
        ForeignKey("chat_sessions.id", ondelete="CASCADE"), index=True
    )
    acp_agent_id: Mapped[str] = mapped_column(
        ForeignKey("acp_agents.id", ondelete="CASCADE"), index=True
    )
    external_session_id: Mapped[str] = mapped_column(String(160), index=True)
    cwd: Mapped[str] = mapped_column(String(1024))
    current_mode: Mapped[str | None] = mapped_column(String(80), nullable=True)
    current_model: Mapped[str | None] = mapped_column(String(160), nullable=True)
    modes_json: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    models_json: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    config_options_json: Mapped[list[dict[str, Any]]] = mapped_column(JSON, default=list)
    available_commands_json: Mapped[list[dict[str, Any]]] = mapped_column(
        JSON, default=list
    )
    usage_json: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    status: Mapped[str] = mapped_column(String(32), default="active", index=True)
