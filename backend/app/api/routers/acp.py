from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any

from fastapi import APIRouter, Request, Response, status
from fastapi.responses import StreamingResponse
from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

from app.api.deps import AppSettings, CurrentWorkspace, DB
from app.core.errors import AppError
from app.domain.models import ChatSession, utc_now
from app.domain.schemas.acp import (
    ACPAgentCreateRequest,
    ACPAgentUpdateRequest,
    ACPAgentView,
    ACPAgentModelsView,
    ACPConfigUpdateRequest,
    ACPDetectedAgentView,
    ACPPermissionDecisionRequest,
    ACPPermissionDecisionView,
    ACPProbeResultView,
    ACPPromptRequest,
    ACPSessionAttachRequest,
    ACPSessionBindingView,
)
from app.repositories.audit import AuditRepository
from app.services.acp import acp_supervisor
from app.services.acp.internal_mcp import acp_mcp_token_registry, handle_mcp_http_request
from app.services.acp.mcp_bridge import build_mcp_servers_for_session
from app.services.acp.protocol import detect_local_acp_agents
from app.services.acp.registry import ACPAgentRegistryService
from app.services.acp.transport import ACPTransportError
from app.services.authorization import AuthorizationService

router = APIRouter(prefix="/acp", tags=["acp"])


def _registry(db: DB, context: CurrentWorkspace, settings: AppSettings) -> ACPAgentRegistryService:
    return ACPAgentRegistryService(db, context.workspace_id, context.principal.user_id, settings)


def _require_permission(db: DB, context: CurrentWorkspace, permission: str) -> None:
    if permission not in AuthorizationService(db, context.principal).workspace_permissions(
        context.workspace
    ):
        raise AppError(403, "forbidden", f"Missing required permission: {permission}")


def _require_chat_session(db: DB, workspace_id: str, session_id: str) -> ChatSession:
    chat_session = db.scalar(
        select(ChatSession).where(
            ChatSession.workspace_id == workspace_id,
            ChatSession.id == session_id,
        )
    )
    if chat_session is None:
        raise AppError(404, "session_not_found", "Chat session was not found")
    return chat_session


def _format_sse(event: dict[str, Any]) -> str:
    event_name = str(event.get("type") or "message")
    payload = json.dumps(event, ensure_ascii=False, default=str)
    return f"event: {event_name}\ndata: {payload}\n\n"


@router.get("/agents", response_model=list[ACPAgentView])
def list_acp_agents(db: DB, context: CurrentWorkspace, settings: AppSettings) -> list[ACPAgentView]:
    _require_permission(db, context, "workspace.read")
    reg = _registry(db, context, settings)
    return [ACPAgentView.model_validate(reg.agent_view_data(a)) for a in reg.list_agents()]


@router.post("/agents/detect-local", response_model=list[ACPDetectedAgentView])
def detect_local_agents(db: DB, context: CurrentWorkspace) -> list[ACPDetectedAgentView]:
    _require_permission(db, context, "workspace.manage")
    return [ACPDetectedAgentView.model_validate(item) for item in detect_local_acp_agents()]


@router.post("/agents", response_model=ACPAgentView, status_code=status.HTTP_201_CREATED)
def create_acp_agent(
    payload: ACPAgentCreateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ACPAgentView:
    _require_permission(db, context, "workspace.manage")
    reg = _registry(db, context, settings)
    agent = reg.create_agent(payload)
    return ACPAgentView.model_validate(reg.agent_view_data(agent))


@router.get("/agents/{agent_id}", response_model=ACPAgentView)
def get_acp_agent(
    agent_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ACPAgentView:
    _require_permission(db, context, "workspace.read")
    reg = _registry(db, context, settings)
    return ACPAgentView.model_validate(reg.agent_view_data(reg.get_agent(agent_id)))


@router.patch("/agents/{agent_id}", response_model=ACPAgentView)
async def update_acp_agent(
    agent_id: str,
    payload: ACPAgentUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ACPAgentView:
    _require_permission(db, context, "workspace.manage")
    reg = _registry(db, context, settings)
    before = reg.get_agent(agent_id)
    prev_hash = before.launch_spec_hash
    prev_mcp_flags = (before.inject_learngraph_mcp, before.passthrough_external_mcp)
    agent = reg.update_agent(agent_id, payload)
    if (
        agent.launch_spec_hash != prev_hash or not agent.enabled
        or prev_mcp_flags != (agent.inject_learngraph_mcp, agent.passthrough_external_mcp)
    ):
        await acp_supervisor().disconnect_agent(context.workspace_id, agent.id)
    return ACPAgentView.model_validate(reg.agent_view_data(agent))


@router.delete("/agents/{agent_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_acp_agent(
    agent_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> Response:
    _require_permission(db, context, "workspace.manage")
    reg = _registry(db, context, settings)
    reg.delete_agent(agent_id)
    await acp_supervisor().disconnect_agent(context.workspace_id, agent_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/agents/{agent_id}/approve", response_model=ACPAgentView)
def approve_acp_agent(
    agent_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ACPAgentView:
    _require_permission(db, context, "workspace.manage")
    reg = _registry(db, context, settings)
    return ACPAgentView.model_validate(reg.agent_view_data(reg.approve_agent(agent_id)))


@router.post("/agents/{agent_id}/revoke", response_model=ACPAgentView)
async def revoke_acp_agent(
    agent_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ACPAgentView:
    _require_permission(db, context, "workspace.manage")
    reg = _registry(db, context, settings)
    agent = reg.revoke_agent(agent_id)
    await acp_supervisor().disconnect_agent(context.workspace_id, agent_id)
    return ACPAgentView.model_validate(reg.agent_view_data(agent))


@router.post("/agents/{agent_id}/probe", response_model=ACPProbeResultView)
async def probe_acp_agent(
    agent_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ACPProbeResultView:
    _require_permission(db, context, "workspace.manage")
    reg = _registry(db, context, settings)
    agent = reg.get_agent(agent_id)
    reg.require_approved(agent)
    env = reg.decrypt_env(agent)
    try:
        result = await acp_supervisor().probe_agent(
            workspace_id=context.workspace_id,
            agent=agent,
            env=env,
        )
    except ACPTransportError as exc:
        agent.last_error = str(exc)
        agent.last_probed_at = utc_now()
        db.commit()
        raise AppError(502, "acp_probe_failed", str(exc)) from exc
    cached_models = (agent.capabilities_json or {}).get("session_models")
    agent.capabilities_json = {
        **result, **({"session_models": cached_models} if isinstance(cached_models, dict) else {}),
    }
    agent.last_error = None
    agent.last_probed_at = utc_now()
    db.commit()
    return ACPProbeResultView.model_validate(result)


@router.get("/agents/{agent_id}/models", response_model=ACPAgentModelsView)
async def get_acp_agent_models(
    agent_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings,
) -> ACPAgentModelsView:
    _require_permission(db, context, "workspace.read")
    reg = _registry(db, context, settings)
    agent = reg.get_agent(agent_id)
    reg.require_approved(agent)
    launch_signature = (agent.launch_spec_hash, agent.env_ciphertext, agent.default_cwd)
    try:
        discovered = await acp_supervisor().discover_agent_models(
            workspace_id=context.workspace_id, agent=agent, env=reg.decrypt_env(agent),
        )
    except ACPTransportError as exc:
        raise AppError(502, "acp_models_failed", str(exc)) from exc
    # Approval may have changed while the temporary agent was running.
    db.expire(agent)
    agent = reg.get_agent(agent_id)
    reg.require_approved(agent)
    if (agent.launch_spec_hash, agent.env_ciphertext, agent.default_cwd) != launch_signature:
        raise AppError(409, "acp_agent_changed", "ACP agent changed during model discovery")
    agent.capabilities_json = {**dict(agent.capabilities_json or {}), "session_models": discovered}
    db.commit()
    return ACPAgentModelsView(agent_id=agent_id, **discovered)


@router.get("/sessions/{session_id}", response_model=ACPSessionBindingView | None)
def get_acp_session_binding(
    session_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ACPSessionBindingView | None:
    _require_permission(db, context, "workspace.read")
    _require_chat_session(db, context.workspace_id, session_id)
    reg = _registry(db, context, settings)
    binding = reg.get_binding(session_id)
    return ACPSessionBindingView.model_validate(binding, from_attributes=True) if binding else None


@router.delete("/sessions/{session_id}", status_code=status.HTTP_204_NO_CONTENT)
async def detach_acp_session(
    session_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings,
) -> Response:
    _require_permission(db, context, "workspace.write")
    _require_chat_session(db, context.workspace_id, session_id)
    reg = _registry(db, context, settings)
    binding = reg.get_binding(session_id)
    agent_id = binding.acp_agent_id if binding is not None else None
    external_session_id = binding.external_session_id if binding is not None else None
    if binding is not None:
        db.delete(binding)
        AuditRepository(db, context.workspace_id).record(
            actor_id=context.principal.user_id, action="acp.session_detach",
            resource_type="chat_session", resource_id=session_id,
            details={"agent_id": agent_id},
        )
        db.commit()
    await acp_supervisor().detach_session(
        workspace_id=context.workspace_id, chat_session_id=session_id,
        agent_id=agent_id, external_session_id=external_session_id,
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/mcp")
async def internal_acp_mcp_endpoint(request: Request, db: DB, settings: AppSettings) -> Response:
    """Streamable HTTP MCP server endpoint for ACP agents (Scoped Bearer Token auth)."""
    try:
        body = await request.json()
    except Exception:
        body = None
    session_factory = sessionmaker(bind=db.get_bind(), expire_on_commit=False)
    db.close()
    return await handle_mcp_http_request(
        authorization_header=request.headers.get("authorization"),
        body=body,
        settings=settings,
        session_factory=session_factory,
        emit_part=acp_supervisor().emit_session_event,
    )


def _internal_mcp_url_from_request(request: Request) -> str | None:
    if request.url.port or request.url.hostname in {"127.0.0.1", "localhost"}:
        base = str(request.base_url).rstrip("/")
        if base.startswith(("http://127.0.0.1", "http://localhost", "https://127.0.0.1", "https://localhost")):
            return f"{base}/api/v1/acp/mcp"
    return None


@router.post("/sessions/{session_id}/attach", response_model=ACPSessionBindingView)
async def attach_acp_session(
    session_id: str,
    payload: ACPSessionAttachRequest,
    request: Request,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ACPSessionBindingView:
    _require_permission(db, context, "workspace.write")
    chat_session = _require_chat_session(db, context.workspace_id, session_id)
    reg = _registry(db, context, settings)
    agent = reg.get_agent(payload.agent_id)
    reg.require_approved(agent)
    env = reg.decrypt_env(agent)
    cwd = acp_supervisor().resolve_default_cwd(
        db,
        workspace_id=context.workspace_id,
        chat_session=chat_session,
        agent=agent,
        requested_cwd=payload.cwd,
    )
    permissions = AuthorizationService(db, context.principal).workspace_permissions(
        context.workspace
    )
    try:
        agent_caps = await acp_supervisor().get_agent_capabilities(
            workspace_id=context.workspace_id,
            agent=agent,
            env=env,
            cwd=cwd,
        )
    except ACPTransportError as exc:
        raise AppError(502, "acp_attach_failed", str(exc)) from exc

    internal_mcp_url = _internal_mcp_url_from_request(request)

    mcp_servers, _issued_token = build_mcp_servers_for_session(
        db,
        settings,
        workspace_id=context.workspace_id,
        chat_session_id=session_id,
        actor_id=context.principal.user_id,
        tenant_id=context.principal.tenant_id,
        permissions=permissions,
        agent=agent,
        agent_capabilities=agent_caps,
        internal_mcp_url=internal_mcp_url,
    )
    session_factory = sessionmaker(bind=db.get_bind(), expire_on_commit=False)
    try:
        binding = await acp_supervisor().attach_session(
            session_factory=session_factory,
            workspace_id=context.workspace_id,
            chat_session_id=session_id,
            agent=agent,
            env=env,
            cwd=cwd,
            additional_directories=payload.additional_directories,
            mcp_servers=mcp_servers,
        )
    except ACPTransportError as exc:
        if _issued_token:
            acp_mcp_token_registry().revoke(_issued_token)
        raise AppError(502, "acp_attach_failed", str(exc)) from exc
    except BaseException:
        if _issued_token:
            acp_mcp_token_registry().revoke(_issued_token)
        raise
    return ACPSessionBindingView.model_validate(binding, from_attributes=True)


@router.post("/sessions/{session_id}/prompt")
async def stream_acp_prompt(
    session_id: str,
    payload: ACPPromptRequest,
    request: Request,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> StreamingResponse:
    _require_permission(db, context, "workspace.write")
    _require_chat_session(db, context.workspace_id, session_id)
    reg = _registry(db, context, settings)
    binding = reg.get_binding(session_id)
    if binding is None:
        raise AppError(404, "acp_session_not_attached", "Session is not attached to an ACP agent")
    agent = reg.get_agent(binding.acp_agent_id)
    reg.require_approved(agent)
    env = reg.decrypt_env(agent)
    ext_sid = binding.external_session_id
    cwd = binding.cwd
    permissions = AuthorizationService(db, context.principal).workspace_permissions(
        context.workspace
    )
    internal_mcp_url = _internal_mcp_url_from_request(request)
    session_factory = sessionmaker(bind=db.get_bind(), expire_on_commit=False)
    db.close()

    def _build_mcp_servers(agent_caps: dict[str, Any]) -> list[dict[str, Any]]:
        with session_factory() as short_db:
            servers, _tok = build_mcp_servers_for_session(
                short_db,
                settings,
                workspace_id=context.workspace_id,
                chat_session_id=session_id,
                actor_id=context.principal.user_id,
                tenant_id=context.principal.tenant_id,
                permissions=permissions,
                agent=agent,
                agent_capabilities=agent_caps,
                internal_mcp_url=internal_mcp_url,
            )
            return servers

    async def event_stream() -> AsyncIterator[str]:
        yield ": learngraph-acp-ready\n\n"
        async for event in acp_supervisor().stream_prompt(
            session_factory=session_factory,
            workspace_id=context.workspace_id,
            chat_session_id=session_id,
            agent=agent,
            env=env,
            external_session_id=ext_sid,
            cwd=cwd,
            content=payload.content,
            context_blocks=payload.context_blocks,
            mcp_servers_builder=_build_mcp_servers,
        ):
            yield _format_sse(event)

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.post("/sessions/{session_id}/cancel")
async def cancel_acp_prompt(
    session_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict[str, bool]:
    _require_permission(db, context, "workspace.write")
    _require_chat_session(db, context.workspace_id, session_id)
    reg = _registry(db, context, settings)
    binding = reg.get_binding(session_id)
    if binding is None:
        return {"cancelled": False}
    cancelled = await acp_supervisor().cancel_prompt(
        workspace_id=context.workspace_id,
        agent_id=binding.acp_agent_id,
        external_session_id=binding.external_session_id,
    )
    return {"cancelled": cancelled}


@router.patch("/sessions/{session_id}/config", response_model=ACPSessionBindingView)
async def update_acp_session_config(
    session_id: str,
    payload: ACPConfigUpdateRequest,
    request: Request,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ACPSessionBindingView:
    _require_permission(db, context, "workspace.write")
    _require_chat_session(db, context.workspace_id, session_id)
    if payload.mode_id is None and payload.model_id is None and (payload.config_id is None or payload.value is None):
        raise AppError(422, "acp_config_invalid", "Provide mode_id, model_id or config_id with value")
    if payload.model_id is not None and payload.config_id == "model":
        raise AppError(422, "acp_config_invalid", "Provide either model_id or config_id=model, not both")
    reg = _registry(db, context, settings)
    binding = reg.get_binding(session_id)
    if binding is None:
        raise AppError(404, "acp_session_not_attached", "Session is not attached to an ACP agent")
    agent = reg.get_agent(binding.acp_agent_id)
    reg.require_approved(agent)
    env = reg.decrypt_env(agent)
    permissions = AuthorizationService(db, context.principal).workspace_permissions(
        context.workspace
    )
    internal_mcp_url = _internal_mcp_url_from_request(request)
    session_factory = sessionmaker(bind=db.get_bind(), expire_on_commit=False)

    def _build_mcp_servers(agent_caps: dict[str, Any]) -> list[dict[str, Any]]:
        with session_factory() as short_db:
            servers, _tok = build_mcp_servers_for_session(
                short_db,
                settings,
                workspace_id=context.workspace_id,
                chat_session_id=session_id,
                actor_id=context.principal.user_id,
                tenant_id=context.principal.tenant_id,
                permissions=permissions,
                agent=agent,
                agent_capabilities=agent_caps,
                internal_mcp_url=internal_mcp_url,
            )
            return servers

    try:
        updated = await acp_supervisor().update_session_config(
            session_factory=session_factory,
            workspace_id=context.workspace_id,
            chat_session_id=session_id,
            agent=agent,
            env=env,
            binding_external_session_id=binding.external_session_id,
            cwd=binding.cwd,
            mode_id=payload.mode_id,
            model_id=payload.model_id,
            config_id=payload.config_id,
            value=payload.value,
            mcp_servers_builder=_build_mcp_servers,
        )
    except ACPTransportError as exc:
        raise AppError(502, "acp_config_failed", str(exc)) from exc
    return ACPSessionBindingView.model_validate(updated, from_attributes=True)


@router.get("/sessions/{session_id}/permissions")
def list_acp_permissions(
    session_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> list[dict[str, Any]]:
    _require_permission(db, context, "workspace.read")
    _require_chat_session(db, context.workspace_id, session_id)
    return acp_supervisor().permissions.list_pending(context.workspace_id, session_id)


@router.post("/sessions/{session_id}/permissions/{request_id}", response_model=ACPPermissionDecisionView)
def resolve_acp_permission(
    session_id: str,
    request_id: str,
    payload: ACPPermissionDecisionRequest,
    db: DB,
    context: CurrentWorkspace,
) -> ACPPermissionDecisionView:
    _require_permission(db, context, "workspace.write")
    _require_chat_session(db, context.workspace_id, session_id)
    resolved = acp_supervisor().permissions.resolve(
        workspace_id=context.workspace_id,
        chat_session_id=session_id,
        request_id=request_id,
        outcome=payload.outcome,
        option_id=payload.option_id,
    )
    if not resolved:
        raise AppError(404, "acp_permission_not_found", "Pending permission request not found or invalid option")
    AuditRepository(db, context.workspace_id).record(
        actor_id=context.principal.user_id,
        action="acp.permission_decision",
        resource_type="chat_session",
        resource_id=session_id,
        details={"request_id": request_id, "outcome": payload.outcome, "option_id": payload.option_id},
    )
    db.commit()
    return ACPPermissionDecisionView(request_id=request_id, resolved=True)
