from __future__ import annotations

import logging
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.domain.acp_models import ACPAgentConfig
from app.domain.extension_models import MCPServer, MCPServerCredential
from app.services.acp.internal_mcp import acp_mcp_token_registry
from app.services.mcp_connection import read_headers
from app.services.mcp_secret_store import decrypt_mcp_secret

logger = logging.getLogger(__name__)


def _agent_supports_http_mcp(agent_capabilities: dict[str, Any] | None) -> bool:
    if not isinstance(agent_capabilities, dict):
        return False
    mcp_caps = agent_capabilities.get("mcpCapabilities") or agent_capabilities.get("mcp_capabilities")
    return isinstance(mcp_caps, dict) and mcp_caps.get("http") is True


def _headers_list(headers: dict[str, str]) -> list[dict[str, str]]:
    return [{"name": str(k), "value": str(v)} for k, v in headers.items()]


def build_mcp_servers_for_session(
    db: Session,
    settings: Settings,
    *,
    workspace_id: str,
    chat_session_id: str,
    actor_id: str,
    tenant_id: str,
    permissions: frozenset[str],
    agent: ACPAgentConfig,
    agent_capabilities: dict[str, Any] | None,
    internal_mcp_url: str | None,
) -> tuple[list[dict[str, Any]], str | None]:
    """Build ACP session/new mcpServers entries for internal and external MCPs."""
    servers: list[dict[str, Any]] = []
    issued_token: str | None = None
    supports_http = _agent_supports_http_mcp(agent_capabilities)

    if agent.inject_learngraph_mcp and supports_http and internal_mcp_url:
        issued_token = acp_mcp_token_registry().issue(
            workspace_id=workspace_id,
            chat_session_id=chat_session_id,
            actor_id=actor_id,
            tenant_id=tenant_id,
            permissions=permissions,
            agent_id=agent.id,
            launch_spec_hash=agent.launch_spec_hash,
        )
        servers.append(
            {
                "type": "http",
                "name": "learngraph",
                "url": internal_mcp_url,
                "headers": _headers_list({"Authorization": f"Bearer {issued_token}"}),
            }
        )

    if not agent.passthrough_external_mcp:
        return servers, issued_token

    rows = db.scalars(
        select(MCPServer).where(
            MCPServer.workspace_id == workspace_id,
            MCPServer.enabled.is_(True),
            MCPServer.status != "revoked",
        )
    ).all()
    for row in rows:
        if row.transport in {"http", "streamable_http", "streamable-http"}:
            if not supports_http or not row.endpoint_url:
                continue
            headers: dict[str, str] = {}
            try:
                headers.update(read_headers(settings, row))
            except Exception as exc:
                logger.warning("Skipping MCP headers for %s: %s", row.server_key, exc)
            cred = db.scalar(
                select(MCPServerCredential).where(
                    MCPServerCredential.workspace_id == workspace_id,
                    MCPServerCredential.server_id == row.id,
                    MCPServerCredential.status == "active",
                )
            )
            if cred is not None and not any(k.lower() == "authorization" for k in headers):
                try:
                    secret = decrypt_mcp_secret(settings, cred.ciphertext, label="MCP credential")
                    if secret:
                        headers["Authorization"] = f"Bearer {secret}"
                except Exception as exc:
                    logger.warning("Skipping MCP credential for %s: %s", row.server_key, exc)
            servers.append(
                {
                    "type": "http",
                    "name": row.server_key,
                    "url": row.endpoint_url,
                    "headers": _headers_list(headers),
                }
            )
        elif row.transport == "stdio":
            if row.launch_status != "approved" or not row.launch_command:
                continue
            cmd = [str(item) for item in row.launch_command if str(item)]
            if not cmd:
                continue
            servers.append(
                {
                    "type": "stdio",
                    "name": row.server_key,
                    "command": cmd[0],
                    "args": cmd[1:],
                    "env": [],
                }
            )

    return servers, issued_token
