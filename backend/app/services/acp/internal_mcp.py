from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
import json
import logging
import secrets
import threading
from typing import Any

from fastapi.responses import JSONResponse, Response

from app.core.config import Settings
from app.core.security import Principal
from app.core.version import application_version

logger = logging.getLogger(__name__)

MCP_PROTOCOL_VERSION = "2025-03-26"
DEFAULT_TOKEN_TTL_HOURS = 24

INTERNAL_MCP_TOOL_ALLOWLIST = frozenset(
    {
        # Graph, nodes, goals, roadmap & learning evidence
        "lg_graph_list",
        "lg_graph_read",
        "lg_graph_create",
        "lg_graph_propose_change",
        "lg_graph_update_candidate_node",
        "lg_roadmap_read",
        "lg_roadmap_replan",
        "lg_goal_read",
        "lg_goal_create",
        "lg_goal_confirm",
        "lg_review_list_due",
        "lg_learning_mastery_read",
        "lg_learning_evidence_record",
        # Session metadata
        "lg_session_set_title",
        # Memory & conversation retrieval
        "search_session_fragments",
        "search_conversation_history",
        "query_memory_timeline",
        "read_conversation_segment",
        "create_conversation_link",
        "get_memory_evidence",
        "propose_memory_draft",
        # Study notes
        "list_study_notes",
        "read_study_note",
        "suggest_study_note",
        # Session files, learning resources & papers
        "list_session_files",
        "read_session_file",
        "file_inspect",
        "file_outline",
        "file_search",
        "file_read",
        "file_summary",
        "resource_search",
        "resource_inspect",
        "resource_read",
        "resource_link_node",
        "resource_get_links",
        # Interactive canvas & charts
        "canvas_get_render_contract",
        "canvas_emit_trusted_component",
        "canvas_emit_magic_card",
        "show_interactive_card",
        "create_chart",
        "read_chart",
        "get_current_time",
    }
)


@dataclass(frozen=True)
class ACPInternalMCPScope:
    workspace_id: str
    chat_session_id: str
    actor_id: str
    tenant_id: str
    permissions: frozenset[str]
    expires_at: datetime
    agent_id: str | None = None
    launch_spec_hash: str | None = None


class ACPInternalMCPTokenRegistry:
    """In-memory scoped bearer tokens for the local LearnGraph ACP MCP endpoint."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._tokens: dict[str, ACPInternalMCPScope] = {}

    def issue(
        self,
        *,
        workspace_id: str,
        chat_session_id: str,
        actor_id: str,
        tenant_id: str,
        permissions: frozenset[str],
        ttl_hours: int = DEFAULT_TOKEN_TTL_HOURS,
        agent_id: str | None = None,
        launch_spec_hash: str | None = None,
    ) -> str:
        token = secrets.token_urlsafe(32)
        scope = ACPInternalMCPScope(
            workspace_id=workspace_id,
            chat_session_id=chat_session_id,
            actor_id=actor_id,
            tenant_id=tenant_id,
            permissions=frozenset(permissions),
            expires_at=datetime.now(timezone.utc) + timedelta(hours=ttl_hours),
            agent_id=agent_id,
            launch_spec_hash=launch_spec_hash,
        )
        with self._lock:
            self._prune_expired_unlocked()
            # Replace prior tokens for the same session to keep active set bounded.
            stale = [
                k for k, v in self._tokens.items()
                if v.workspace_id == workspace_id and v.chat_session_id == chat_session_id
            ]
            for k in stale:
                self._tokens.pop(k, None)
            self._tokens[token] = scope
        return token

    def resolve(self, token: str | None) -> ACPInternalMCPScope | None:
        if not token:
            return None
        with self._lock:
            scope = self._tokens.get(token)
            if scope is None:
                return None
            if scope.expires_at <= datetime.now(timezone.utc):
                self._tokens.pop(token, None)
                return None
            return scope

    def revoke(self, token: str) -> None:
        with self._lock:
            self._tokens.pop(token, None)

    def revoke_agent(self, workspace_id: str, agent_id: str) -> None:
        with self._lock:
            stale = [
                k for k, v in self._tokens.items()
                if v.workspace_id == workspace_id and v.agent_id == agent_id
            ]
            for k in stale:
                self._tokens.pop(k, None)

    def revoke_session(self, chat_session_id: str, *, workspace_id: str | None = None) -> None:
        with self._lock:
            stale = [
                k for k, v in self._tokens.items()
                if v.chat_session_id == chat_session_id
                and (workspace_id is None or v.workspace_id == workspace_id)
            ]
            for k in stale:
                self._tokens.pop(k, None)

    def revoke_all(self) -> None:
        with self._lock:
            self._tokens.clear()

    def _prune_expired_unlocked(self) -> None:
        now = datetime.now(timezone.utc)
        expired = [k for k, v in self._tokens.items() if v.expires_at <= now]
        for k in expired:
            self._tokens.pop(k, None)


_token_registry = ACPInternalMCPTokenRegistry()


def acp_mcp_token_registry() -> ACPInternalMCPTokenRegistry:
    return _token_registry


def extract_bearer_token(authorization_header: str | None) -> str | None:
    if not authorization_header or not isinstance(authorization_header, str):
        return None
    parts = authorization_header.strip().split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer":
        return None
    token = parts[1].strip()
    return token or None


def is_valid_acp_mcp_token(authorization_header: str | None) -> bool:
    """Fast token check safe to invoke from DesktopBoundary."""
    token = extract_bearer_token(authorization_header)
    return _token_registry.resolve(token) is not None


def _authorized_scope(
    token: str, session_factory: Any,
) -> ACPInternalMCPScope | None:
    """Recheck the live grant; an issued token must never outlive its authority."""
    from app.domain.acp_models import ACPAgentConfig
    from app.domain.models import ChatSession, User, Workspace
    from app.services.acp.protocol import compute_launch_spec_hash
    from app.services.authorization import AuthorizationService

    scope = _token_registry.resolve(token)
    if scope is None:
        return None
    with session_factory() as db:
        user = db.get(User, scope.actor_id)
        workspace = db.get(Workspace, scope.workspace_id)
        chat_session = db.get(ChatSession, scope.chat_session_id)
        if (
            user is None or user.status != "active" or user.tenant_id != scope.tenant_id
            or workspace is None or workspace.tenant_id != scope.tenant_id
            or chat_session is None or chat_session.workspace_id != scope.workspace_id
            or chat_session.status != "active"
        ):
            return None
        if scope.agent_id is not None:
            agent = db.get(ACPAgentConfig, scope.agent_id)
            if (
                agent is None or agent.workspace_id != scope.workspace_id
                or not agent.enabled or not agent.inject_learngraph_mcp
                or agent.launch_status != "approved"
                or agent.launch_spec_hash != scope.launch_spec_hash
                or agent.launch_spec_hash != compute_launch_spec_hash(agent.command, agent.args)
            ):
                return None
        principal = Principal(
            user_id=user.id, username=user.username, tenant_id=user.tenant_id,
            session_id=scope.chat_session_id, display_name=user.display_name or "",
            is_system_admin=user.is_system_admin,
        )
        permissions = AuthorizationService(db, principal).workspace_permissions(workspace)
        if "workspace.read" not in permissions:
            return None
        effective_scope = replace(scope, permissions=scope.permissions & permissions)
    # A disconnect may have revoked the token while the DB check was running.
    return effective_scope if _token_registry.resolve(token) is scope else None


_LG_GRAPH_LIST_TOOL: dict[str, Any] = {
    "name": "lg_graph_list",
    "description": "List accessible learning graphs in the current workspace, optionally filtered by keyword.",
    "inputSchema": {
        "type": "object",
        "properties": {
            "query": {"type": "string", "maxLength": 200},
            "limit": {"type": "integer", "minimum": 1, "maximum": 100},
        },
        "additionalProperties": False,
    },
}


def _to_mcp_tool(definition: dict[str, Any]) -> dict[str, Any]:
    fn = definition.get("function") or {}
    return {
        "name": str(fn.get("name") or ""),
        "description": str(fn.get("description") or ""),
        "inputSchema": fn.get("parameters") or {"type": "object", "properties": {}},
    }


def _list_mcp_tools(
    scope: ACPInternalMCPScope,
    settings: Settings,
    session_factory: Any,
) -> list[dict[str, Any]]:
    from app.services.chat_service_factory import build_agent_tool_worker_runtime

    with session_factory() as db:
        runtime = build_agent_tool_worker_runtime(
            db,
            workspace_id=scope.workspace_id,
            actor_id=scope.actor_id,
            tenant_id=scope.tenant_id,
            permissions=scope.permissions,
            settings=settings,
            external_web_search_enabled=False,
            search_route="disabled",
        )
        defs = runtime.definitions_for_tools(
            tool_names=INTERNAL_MCP_TOOL_ALLOWLIST,
            web_search_enabled=False,
            memory_enabled=True,
        )
        tools = [_to_mcp_tool(d) for d in defs]
        if "workspace.read" in scope.permissions and not any(t.get("name") == "lg_graph_list" for t in tools):
            tools.insert(0, _LG_GRAPH_LIST_TOOL)
        if "workspace.write" in scope.permissions and not any(t.get("name") == "lg_session_set_title" for t in tools):
            from app.services.acp.session_naming import LG_SESSION_SET_TITLE_TOOL

            tools.insert(0, LG_SESSION_SET_TITLE_TOOL)
        return tools


def _execute_lg_graph_list(
    scope: ACPInternalMCPScope,
    session_factory: Any,
    arguments: dict[str, Any],
) -> tuple[str, bool, list[dict[str, Any]]]:
    from sqlalchemy import func, select

    from app.domain.models import Graph, GraphNode, User, Workspace
    from app.services.authorization import AuthorizationService

    if "workspace.read" not in scope.permissions:
        return json.dumps({"ok": False, "error": "permission_denied"}, ensure_ascii=False), True, []

    query_text = str(arguments.get("query") or "").strip().casefold()
    raw_limit = arguments.get("limit", 50)
    try:
        limit = max(1, min(100, int(raw_limit)))
    except (TypeError, ValueError):
        limit = 50

    with session_factory() as db:
        workspace = db.get(Workspace, scope.workspace_id)
        user = db.get(User, scope.actor_id)
        principal = Principal(
            user_id=scope.actor_id,
            username=getattr(user, "username", None) or scope.actor_id,
            tenant_id=scope.tenant_id,
            session_id=scope.chat_session_id,
            display_name=getattr(user, "display_name", "") or "",
            is_system_admin=bool(getattr(user, "is_system_admin", False)),
        )
        all_graphs = list(
            db.scalars(
                select(Graph)
                .where(Graph.workspace_id == scope.workspace_id)
                .order_by(Graph.updated_at.desc(), Graph.id.asc())
            )
        )
        if workspace is not None and all_graphs:
            accessible_ids = AuthorizationService(db, principal).filter_accessible_ids(
                workspace, "graph", [g.id for g in all_graphs], "read"
            )
            graphs = [g for g in all_graphs if g.id in accessible_ids]
        else:
            graphs = [] if workspace is None else all_graphs

        if query_text:
            matched_node_graph_ids = {
                str(gid)
                for gid in db.scalars(
                    select(GraphNode.graph_id)
                    .where(
                        GraphNode.workspace_id == scope.workspace_id,
                        GraphNode.graph_id.in_([g.id for g in graphs]),
                    )
                    .where(func.lower(GraphNode.label).contains(query_text))
                )
            } if graphs else set()
            graphs = [
                g
                for g in graphs
                if query_text in (g.title or "").casefold() or g.id in matched_node_graph_ids
            ]
        total = len(graphs)
        selected = graphs[:limit]
        node_counts: dict[str, int] = {}
        if selected:
            rows = db.execute(
                select(GraphNode.graph_id, func.count(GraphNode.id))
                .where(
                    GraphNode.workspace_id == scope.workspace_id,
                    GraphNode.graph_id.in_([g.id for g in selected]),
                )
                .group_by(GraphNode.graph_id)
            ).all()
            node_counts = {str(gid): int(cnt) for gid, cnt in rows}

        payload = {
            "ok": True,
            "total": total,
            "graphs": [
                {
                    "id": g.id,
                    "goal_id": g.goal_id,
                    "title": g.title,
                    "status": g.status,
                    "revision": g.revision,
                    "node_count": node_counts.get(g.id, 0),
                    "updated_at": g.updated_at.isoformat() if getattr(g, "updated_at", None) else None,
                }
                for g in selected
            ],
        }
        return json.dumps(payload, ensure_ascii=False), False, []


def _execute_mcp_tool(
    scope: ACPInternalMCPScope,
    settings: Settings,
    session_factory: Any,
    tool_name: str,
    arguments: dict[str, Any],
) -> tuple[str, bool, list[dict[str, Any]]]:
    from sqlalchemy import select

    from app.domain.models import Message
    from app.services.chat_service_factory import build_agent_tool_worker_runtime

    with session_factory() as db:
        assistant_msg = db.scalar(
            select(Message)
            .where(
                Message.workspace_id == scope.workspace_id,
                Message.session_id == scope.chat_session_id,
                Message.role == "assistant",
                Message.status == "streaming",
            )
            .order_by(Message.created_at.desc(), Message.id.desc())
            .limit(1)
        )
        if assistant_msg is None:
            assistant_msg = db.scalar(
                select(Message)
                .where(
                    Message.workspace_id == scope.workspace_id,
                    Message.session_id == scope.chat_session_id,
                    Message.role == "assistant",
                )
                .order_by(Message.created_at.desc(), Message.id.desc())
                .limit(1)
            )
        assistant_message_id = assistant_msg.id if assistant_msg is not None else None
        source_message_id = assistant_msg.parent_message_id if assistant_msg is not None else None
        if not source_message_id:
            latest_user_id = db.scalar(
                select(Message.id)
                .where(
                    Message.workspace_id == scope.workspace_id,
                    Message.session_id == scope.chat_session_id,
                    Message.role == "user",
                )
                .order_by(Message.created_at.desc(), Message.id.desc())
                .limit(1)
            )
            source_message_id = str(latest_user_id) if latest_user_id else None

        runtime = build_agent_tool_worker_runtime(
            db,
            workspace_id=scope.workspace_id,
            actor_id=scope.actor_id,
            tenant_id=scope.tenant_id,
            permissions=scope.permissions,
            settings=settings,
            external_web_search_enabled=False,
            search_route="disabled",
        )
        tool_call = {
            "id": f"acp-mcp-{secrets.token_hex(6)}",
            "type": "function",
            "function": {
                "name": tool_name,
                "arguments": json.dumps(arguments, ensure_ascii=False),
            },
        }
        output, meta, emitted_parts = runtime.execute(
            tool_call,
            allowed_domains=[],
            chat_session_id=scope.chat_session_id,
            assistant_message_id=assistant_message_id,
            source_message_id=source_message_id,
            disclosed_tool_names=set(INTERNAL_MCP_TOOL_ALLOWLIST),
        )
        parts_out = list(emitted_parts or [])
        artifact = meta.get("artifact") if isinstance(meta, dict) else None
        if isinstance(artifact, dict) and artifact.get("type"):
            parts_out.append(
                {
                    "id": str(artifact.get("id") or f"acp-artifact-{secrets.token_hex(6)}"),
                    "type": str(artifact["type"]),
                    "status": str(artifact.get("status") or "completed"),
                    "content": str(artifact.get("content") or ""),
                    "sequence": int(artifact.get("sequence") or len(parts_out)),
                    "data": dict(artifact.get("data") or {}),
                }
            )
        is_error = False
        try:
            parsed = json.loads(output)
            if isinstance(parsed, dict) and parsed.get("ok") is False:
                is_error = True
        except ValueError:
            pass
        return output, is_error, parts_out


async def handle_mcp_http_request(
    *,
    authorization_header: str | None,
    body: Any,
    settings: Settings,
    session_factory: Any,
    emit_part: Callable[[str, dict[str, Any]], None] | None = None,
) -> Response:
    """Handle one Streamable HTTP JSON-RPC 2.0 MCP request."""
    token = extract_bearer_token(authorization_header)
    scope = await asyncio.to_thread(_authorized_scope, token, session_factory) if token else None
    if scope is None:
        if token:
            _token_registry.revoke(token)
        return JSONResponse(status_code=401, content={"error": "Invalid or expired ACP MCP token"})

    if not isinstance(body, dict) or body.get("jsonrpc") != "2.0" or not isinstance(body.get("method"), str):
        return JSONResponse(
            status_code=400,
            content={"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid Request"}},
        )

    req_id = body.get("id")
    method = body["method"]
    params = body.get("params") if isinstance(body.get("params"), dict) else {}

    if method.startswith("notifications/"):
        return Response(status_code=202)

    if method == "initialize":
        return JSONResponse(
            content={
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "learngraph", "version": application_version()},
                },
            }
        )

    if method == "server/discover":
        return JSONResponse(
            content={
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "supportedVersions": [MCP_PROTOCOL_VERSION],
                    "capabilities": {"tools": {}},
                    "_meta": {
                        "io.modelcontextprotocol/serverInfo": {
                            "name": "learngraph",
                            "version": application_version(),
                        }
                    },
                },
            }
        )

    if method == "ping":
        return JSONResponse(content={"jsonrpc": "2.0", "id": req_id, "result": {}})

    if method == "tools/list":
        tools = await asyncio.to_thread(_list_mcp_tools, scope, settings, session_factory)
        return JSONResponse(content={"jsonrpc": "2.0", "id": req_id, "result": {"tools": tools}})

    if method == "tools/call":
        tool_name = str(params.get("name") or "")
        arguments = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
        if tool_name not in INTERNAL_MCP_TOOL_ALLOWLIST:
            return JSONResponse(
                content={
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32602, "message": f"Tool is not exposed via ACP MCP: {tool_name}"},
                }
            )
        try:
            direct_events: list[dict[str, Any]] = []
            if tool_name == "lg_graph_list":
                output, is_error, emitted_parts = await asyncio.to_thread(
                    _execute_lg_graph_list,
                    scope,
                    session_factory,
                    arguments,
                )
            elif tool_name == "lg_session_set_title":
                from app.services.acp.session_naming import execute_lg_session_set_title

                output, is_error, direct_events = await asyncio.to_thread(
                    execute_lg_session_set_title,
                    scope,
                    session_factory,
                    arguments,
                )
                emitted_parts = []
            else:
                output, is_error, emitted_parts = await asyncio.to_thread(
                    _execute_mcp_tool,
                    scope,
                    settings,
                    session_factory,
                    tool_name,
                    arguments,
                )
        except Exception as exc:
            logger.exception("Internal ACP MCP tool %s failed", tool_name)
            return JSONResponse(
                content={
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": str(exc)}],
                        "isError": True,
                    },
                }
            )
        if emit_part is not None:
            for part in emitted_parts:
                emit_part(
                    scope.chat_session_id,
                    {
                        "type": "part.updated",
                        "session_id": scope.chat_session_id,
                        "part": part,
                    },
                )
            for event in direct_events:
                emit_part(scope.chat_session_id, event)
        return JSONResponse(
            content={
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "content": [{"type": "text", "text": output}],
                    "isError": is_error,
                },
            }
        )

    return JSONResponse(
        content={
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        }
    )
