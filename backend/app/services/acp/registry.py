from __future__ import annotations

import json
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.errors import AppError
from app.domain.acp_models import ACPAgentConfig, ACPSessionBinding
from app.domain.models import utc_now
from app.domain.schemas.acp import ACPAgentCreateRequest, ACPAgentUpdateRequest
from app.repositories.audit import AuditRepository
from app.services.acp.protocol import compute_launch_spec_hash
from app.services.mcp_secret_store import decrypt_mcp_secret, encrypt_mcp_secret


class ACPAgentRegistryService:
    """Workspace-scoped CRUD and launch-approval governance for ACP agents."""

    def __init__(
        self,
        db: Session,
        workspace_id: str,
        actor_id: str,
        settings: Settings,
    ) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id
        self.settings = settings
        self.audit = AuditRepository(db, workspace_id)

    def list_agents(self) -> list[ACPAgentConfig]:
        stmt = (
            select(ACPAgentConfig)
            .where(ACPAgentConfig.workspace_id == self.workspace_id)
            .order_by(ACPAgentConfig.created_at.asc())
        )
        return list(self.db.scalars(stmt).all())

    def get_agent(self, agent_id: str) -> ACPAgentConfig:
        agent = self.db.scalar(
            select(ACPAgentConfig).where(
                ACPAgentConfig.workspace_id == self.workspace_id,
                ACPAgentConfig.id == agent_id,
            )
        )
        if agent is None:
            raise AppError(404, "acp_agent_not_found", "ACP agent was not found")
        return agent

    def get_binding(self, chat_session_id: str) -> ACPSessionBinding | None:
        return self.db.scalar(
            select(ACPSessionBinding).where(
                ACPSessionBinding.workspace_id == self.workspace_id,
                ACPSessionBinding.chat_session_id == chat_session_id,
            )
        )

    def create_agent(self, payload: ACPAgentCreateRequest) -> ACPAgentConfig:
        existing = self.db.scalar(
            select(ACPAgentConfig).where(
                ACPAgentConfig.workspace_id == self.workspace_id,
                ACPAgentConfig.agent_key == payload.agent_key,
            )
        )
        if existing is not None:
            raise AppError(
                409,
                "acp_agent_key_exists",
                f"ACP agent key '{payload.agent_key}' already exists",
            )
        env_ciphertext = None
        if payload.env:
            raw = json.dumps(payload.env, sort_keys=True, ensure_ascii=False)
            env_ciphertext = encrypt_mcp_secret(self.settings, raw)

        spec_hash = compute_launch_spec_hash(payload.command, payload.args)
        agent = ACPAgentConfig(
            workspace_id=self.workspace_id,
            agent_key=payload.agent_key,
            display_name=payload.display_name,
            transport=payload.transport,
            command=list(payload.command),
            args=list(payload.args),
            env_ciphertext=env_ciphertext,
            default_cwd=payload.default_cwd,
            enabled=payload.enabled,
            inject_learngraph_mcp=payload.inject_learngraph_mcp,
            passthrough_external_mcp=payload.passthrough_external_mcp,
            launch_status="unapproved",
            launch_spec_hash=spec_hash,
        )
        self.db.add(agent)
        self.db.flush()
        self.audit.record(
            actor_id=self.actor_id,
            action="acp.agent_create",
            resource_type="acp_agent",
            resource_id=agent.id,
            details={"agent_key": agent.agent_key, "spec_hash": spec_hash},
        )
        self.db.commit()
        self.db.refresh(agent)
        return agent

    def update_agent(self, agent_id: str, payload: ACPAgentUpdateRequest) -> ACPAgentConfig:
        agent = self.get_agent(agent_id)
        command_changed = False
        if payload.display_name is not None:
            agent.display_name = payload.display_name
        if payload.command is not None and payload.command != agent.command:
            agent.command = list(payload.command)
            command_changed = True
        if payload.args is not None and payload.args != agent.args:
            agent.args = list(payload.args)
            command_changed = True
        if payload.clear_env:
            agent.env_ciphertext = None
        elif payload.env is not None:
            raw = json.dumps(payload.env, sort_keys=True, ensure_ascii=False)
            agent.env_ciphertext = encrypt_mcp_secret(self.settings, raw) if payload.env else None
        if "default_cwd" in payload.model_fields_set:
            agent.default_cwd = payload.default_cwd
        if payload.enabled is not None:
            agent.enabled = payload.enabled
        if payload.inject_learngraph_mcp is not None:
            agent.inject_learngraph_mcp = payload.inject_learngraph_mcp
        if payload.passthrough_external_mcp is not None:
            agent.passthrough_external_mcp = payload.passthrough_external_mcp

        if command_changed:
            agent.launch_spec_hash = compute_launch_spec_hash(agent.command, agent.args)
            agent.launch_status = "unapproved"
            agent.launch_approved_by = None
            agent.launch_approved_at = None
        if command_changed or payload.env is not None or payload.clear_env or "default_cwd" in payload.model_fields_set:
            agent.capabilities_json = {
                key: value for key, value in (agent.capabilities_json or {}).items()
                if key != "session_models"
            }

        self.audit.record(
            actor_id=self.actor_id,
            action="acp.agent_update",
            resource_type="acp_agent",
            resource_id=agent.id,
            details={"command_changed": command_changed},
        )
        self.db.commit()
        self.db.refresh(agent)
        return agent

    def delete_agent(self, agent_id: str) -> None:
        agent = self.get_agent(agent_id)
        self.audit.record(
            actor_id=self.actor_id,
            action="acp.agent_delete",
            resource_type="acp_agent",
            resource_id=agent.id,
            details={"agent_key": agent.agent_key},
        )
        self.db.delete(agent)
        self.db.commit()

    def approve_agent(self, agent_id: str) -> ACPAgentConfig:
        agent = self.get_agent(agent_id)
        agent.launch_spec_hash = compute_launch_spec_hash(agent.command, agent.args)
        agent.launch_status = "approved"
        agent.launch_approved_by = self.actor_id
        agent.launch_approved_at = utc_now()
        self.audit.record(
            actor_id=self.actor_id,
            action="acp.agent_approve",
            resource_type="acp_agent",
            resource_id=agent.id,
            details={"spec_hash": agent.launch_spec_hash},
        )
        self.db.commit()
        self.db.refresh(agent)
        return agent

    def revoke_agent(self, agent_id: str) -> ACPAgentConfig:
        agent = self.get_agent(agent_id)
        agent.launch_status = "revoked"
        agent.launch_approved_by = None
        agent.launch_approved_at = None
        self.audit.record(
            actor_id=self.actor_id,
            action="acp.agent_revoke",
            resource_type="acp_agent",
            resource_id=agent.id,
        )
        self.db.commit()
        self.db.refresh(agent)
        return agent

    def require_approved(self, agent: ACPAgentConfig) -> None:
        if not agent.enabled:
            raise AppError(409, "acp_agent_disabled", "ACP agent is disabled")
        expected = compute_launch_spec_hash(agent.command, agent.args)
        if agent.launch_status != "approved" or agent.launch_spec_hash != expected:
            raise AppError(
                403,
                "acp_agent_unapproved",
                "ACP agent launch command must be approved before starting",
            )

    def decrypt_env(self, agent: ACPAgentConfig) -> dict[str, str]:
        if not agent.env_ciphertext:
            return {}
        plaintext = decrypt_mcp_secret(
            self.settings,
            agent.env_ciphertext,
            label="ACP agent env",
        )
        data = json.loads(plaintext)
        if not isinstance(data, dict):
            return {}
        return {str(k): str(v) for k, v in data.items()}

    def env_keys(self, agent: ACPAgentConfig) -> list[str]:
        if not agent.env_ciphertext:
            return []
        try:
            return sorted(self.decrypt_env(agent).keys())
        except AppError:
            return []

    def agent_view_data(self, agent: ACPAgentConfig) -> dict[str, Any]:
        return {
            "id": agent.id,
            "workspace_id": agent.workspace_id,
            "agent_key": agent.agent_key,
            "display_name": agent.display_name,
            "transport": agent.transport,
            "command": list(agent.command or []),
            "args": list(agent.args or []),
            "env_keys": self.env_keys(agent),
            "default_cwd": agent.default_cwd,
            "enabled": agent.enabled,
            "inject_learngraph_mcp": agent.inject_learngraph_mcp,
            "passthrough_external_mcp": agent.passthrough_external_mcp,
            "launch_status": agent.launch_status,
            "launch_spec_hash": agent.launch_spec_hash,
            "launch_approved_by": agent.launch_approved_by,
            "launch_approved_at": agent.launch_approved_at,
            "capabilities_json": dict(agent.capabilities_json or {}),
            "last_error": agent.last_error,
            "last_probed_at": agent.last_probed_at,
            "created_at": agent.created_at,
            "updated_at": agent.updated_at,
        }
