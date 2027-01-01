from __future__ import annotations

from functools import partial
from typing import Literal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import WorkspaceContext
from app.core.config import Settings
from app.core.database_routing import bind_workspace_writer_scope
from app.core.security import Principal
from app.domain.models import User, Workspace
from app.providers.factory import (
    fetch_provider_for_workspace,
    image_provider_for_workspace,
    image_search_provider_for_workspace,
    memory_provider_for_workspace,
    model_provider_for_workspace,
    search_provider_for_workspace,
    vision_provider_for_workspace,
)
from app.providers.local.model import UnavailableModelProvider
from app.services.agent_runtime import AgentToolRuntime
from app.services.authorization import AuthorizationService
from app.services.chat import ChatService
from app.services.context_builder import ContextBuilder
from app.services.mcp_skills import MCPAndSkillService
from app.services.memory import MemoryService
from app.services.memory_retrieval import MemoryHybridRetriever
from app.services.memory_router import MemoryRouter
from app.services.sandbox import SandboxAgentWorkspaceService
from app.services.session_retrieval import SessionRetrievalService


def build_agent_tool_runtime(
    db: Session,
    context: WorkspaceContext,
    settings: Settings,
    *,
    external_web_search_enabled: bool = True,
    search_route: str = "auto",
) -> AgentToolRuntime:
    """Assemble an AgentToolRuntime service graph on the given session.

    Shared by the request-scoped ChatService and the isolated tool workers
    (which pass a fresh SessionLocal so concurrent tools never share a
    SQLAlchemy Session/transaction).
    """
    bind_workspace_writer_scope(db, context.workspace_id)
    authorization = AuthorizationService(db, context.principal)
    sandbox_authorized = "workspace.manage" in authorization.workspace_permissions(
        context.workspace
    )
    extension_service = MCPAndSkillService(
        db,
        context.workspace_id,
        context.principal.user_id,
        settings,
        workspace=context.workspace,
        principal=context.principal,
    )
    from app.services import desktop_shell
    sandbox = (
        SandboxAgentWorkspaceService(
            db,
            context.workspace_id,
            context.principal.user_id,
            settings,
            workspace=context.workspace,
            principal=context.principal,
        )
        if (not desktop_shell.is_native_host(settings)
            and sandbox_authorized and settings.sandbox_agent_enabled)
        else None
    )
    # The isolated worker still resolves the active principal, permissions and
    # native/sandbox capabilities. Local reads need no remote provider graph.
    if db.info.get("local_read_worker"):
        return AgentToolRuntime(
            workspace_id=context.workspace_id,
            actor_id=context.principal.user_id,
            extensions=extension_service,
            search_provider=None,
            sandbox=sandbox,
            sandbox_authorized=sandbox_authorized,
            settings=settings,
            can_manage_providers="workspace.manage" in context.permissions,
        )
    search_provider = (
        search_provider_for_workspace(db, context.workspace_id, settings, **({"route": search_route} if search_route != "auto" else {}))
        if external_web_search_enabled
        else None
    )
    image_search_provider = image_search_provider_for_workspace(
        db, context.workspace_id, settings
    )
    memory_service = MemoryService(
        db,
        context.workspace,
        context.principal.user_id,
        memory_provider_for_workspace(
            db,
            context.workspace,
            context.principal.user_id,
            settings,
        ),
        settings.memory_root,
    )
    runtime = AgentToolRuntime(
        workspace_id=context.workspace_id,
        actor_id=context.principal.user_id,
        search_provider=search_provider,
        extensions=extension_service,
        sandbox=sandbox,
        sandbox_authorized=sandbox_authorized,
        memory_tools=memory_service,
        session_retrieval=SessionRetrievalService(
            db,
            context.workspace,
            context.principal.user_id,
            authorization,
        ),
        image_provider=image_provider_for_workspace(
            db, context.workspace_id, settings
        ),
        image_provider_resolver=lambda image_provider_id, image_model_id: (
            image_provider_for_workspace(
                db,
                context.workspace_id,
                settings,
                provider_id=image_provider_id,
                model_id=image_model_id,
            )
        ),
        settings=settings,
        can_manage_providers="workspace.manage" in context.permissions,
        fetch_provider=fetch_provider_for_workspace(db, context.workspace_id, settings),
        image_search_provider=image_search_provider,
    )
    from app.services.web_tool_policy import bind_web_route
    return bind_web_route(runtime, search_route)


def build_agent_tool_worker_runtime(
    db: Session,
    *,
    workspace_id: str,
    actor_id: str,
    tenant_id: str,
    permissions: frozenset[str],
    settings: Settings,
    session_id: str = "agent-tool-worker",
    external_web_search_enabled: bool = True,
    search_route: str = "auto",
) -> AgentToolRuntime:
    """Rebuild an AgentToolRuntime on an isolated worker session.

    Called from a tool worker thread with a fresh ``SessionLocal``.  Reloads
    the authenticated identity/workspace from that session so no ORM object
    from the request-scoped Session is touched across threads.  The permission
    set is snapshotted from the request (it cannot change mid-generation).
    """
    workspace = db.scalar(
        select(Workspace).where(
            Workspace.id == workspace_id,
        )
    )
    if workspace is None:
        raise LookupError(f"Workspace {workspace_id} no longer exists")
    user = db.scalar(
        select(User).where(
            User.id == actor_id,
            User.tenant_id == tenant_id,
        )
    )
    if user is None or user.status != "active":
        raise LookupError(f"Identity {actor_id} is no longer active")
    principal = Principal(
        user_id=user.id,
        username=user.username,
        tenant_id=user.tenant_id,
        session_id=session_id,
        display_name=user.display_name or user.username,
        is_system_admin=user.is_system_admin,
        must_change_password=user.must_change_password,
    )
    context = WorkspaceContext(
        principal=principal,
        workspace=workspace,
        permissions=frozenset(permissions),
    )
    runtime_kwargs = (
        {} if external_web_search_enabled
        else {"external_web_search_enabled": False}
    )
    if search_route != "auto":
        runtime_kwargs["search_route"] = search_route
    return build_agent_tool_runtime(db, context, settings, **runtime_kwargs)


def build_background_agent_tool_runtime(
    db: Session,
    *,
    workspace_id: str,
    actor_id: str,
    settings: Settings,
    search_route: str = "auto",
) -> AgentToolRuntime:
    """Build the ordinary authorized tool graph for a durable worker.

    The worker has no HTTP principal, so this reloads the workspace/user from
    the caller's session and recomputes permissions with the same rules as a
    request.  The returned runtime is still subject to the caller's explicit
    tool allow-list; this function does not widen that selection.
    """
    workspace = db.scalar(select(Workspace).where(Workspace.id == workspace_id))
    if workspace is None:
        raise LookupError(f"Workspace {workspace_id} no longer exists")
    user = db.scalar(select(User).where(User.id == actor_id))
    if user is None or user.status != "active":
        raise LookupError(f"Identity {actor_id} is no longer active")
    if user.tenant_id != workspace.tenant_id:
        raise LookupError(
            f"Identity {actor_id} does not belong to workspace {workspace_id}"
        )
    principal = Principal(
        user_id=user.id,
        username=user.username,
        tenant_id=user.tenant_id,
        session_id="background-agent",
        display_name=user.display_name or user.username,
        is_system_admin=user.is_system_admin,
        must_change_password=user.must_change_password,
    )
    permissions = AuthorizationService(db, principal).workspace_permissions(workspace)
    context = WorkspaceContext(
        principal=principal,
        workspace=workspace,
        permissions=frozenset(permissions),
    )
    return build_agent_tool_runtime(db, context, settings, **({"search_route": search_route} if search_route != "auto" else {}))


def build_background_workspace_context(
    db: Session,
    *,
    workspace_id: str,
    actor_id: str,
) -> WorkspaceContext:
    """Rebuild a request-equivalent workspace identity without a request.

    Background work (durable queue jobs, the voice audio worker) must run the
    ordinary authorization and memory policy but has no HTTP principal.  This
    reloads the workspace/user from the caller's session and recomputes the
    permission set with the exact same rules as the request dependency, so a
    background job can never observe a wider scope than its user.
    """
    workspace = db.scalar(select(Workspace).where(Workspace.id == workspace_id))
    if workspace is None:
        raise LookupError(f"Workspace {workspace_id} no longer exists")
    user = db.scalar(select(User).where(User.id == actor_id))
    if user is None or user.status != "active":
        raise LookupError(f"Identity {actor_id} is no longer active")
    if user.tenant_id != workspace.tenant_id:
        raise LookupError(f"Identity {actor_id} does not belong to workspace {workspace_id}")
    principal = Principal(
        user_id=user.id,
        username=user.username,
        tenant_id=user.tenant_id,
        session_id="voice-worker",
        display_name=user.display_name or user.username,
        is_system_admin=user.is_system_admin,
        must_change_password=user.must_change_password,
    )
    permissions = AuthorizationService(db, principal).workspace_permissions(workspace)
    return WorkspaceContext(
        principal=principal,
        workspace=workspace,
        permissions=frozenset(permissions),
    )


def build_voice_chat_service(
    db: Session,
    *,
    workspace_id: str,
    actor_id: str,
    settings: Settings,
    model_id: str | None = None,
    provider_id: str | None = None,
    thinking_mode: str | None = None,
) -> ChatService:
    """ChatService for a durable voice turn, built from persisted identity.

    Used by ``AppVoiceTurnLifecycle`` so a finalized voice turn reaches the same
    Message/Memory pipeline as text chat, whether the call originates from the
    HTTP control plane or from the audio worker process.
    """
    context = build_background_workspace_context(
        db, workspace_id=workspace_id, actor_id=actor_id
    )
    return build_chat_service(
        db,
        workspace_context=context,
        settings=settings,
        model_id=model_id,
        provider_id=provider_id,
        thinking_mode=thinking_mode,
        agent_mode=False,
    )


def build_chat_service(
    db: Session,
    *,
    workspace_context: WorkspaceContext,
    settings: Settings,
    model_id: str | None = None,
    provider_id: str | None = None,
    thinking_mode: str | None = None,
    search_route: str | None = None,
    agent_mode: bool = True,
    prefer_fast: bool = False,
    purpose: Literal["turn", "preflight", "session", "read"] = "turn",
) -> ChatService:
    """Assemble a ChatService for a workspace/actor in one place.

    The HTTP router and the event-driven subapp Agent worker share this factory
    so both paths use the same Provider, Memory, Search and AgentToolRuntime
    composition. ``agent_mode=False`` assembles a tool-less service (no
    AgentToolRuntime, no isolated worker factory).
    """
    context = workspace_context
    bind_workspace_writer_scope(db, context.workspace_id)
    authorization = AuthorizationService(db, context.principal)
    agent_mode = agent_mode and purpose == "turn"
    model_kwargs: dict = {}
    if prefer_fast:
        model_kwargs["prefer_fast"] = True
    if model_id is not None:
        model_kwargs["model_id"] = model_id
    if provider_id is not None:
        model_kwargs["provider_id"] = provider_id
    if thinking_mode is not None:
        model_kwargs["thinking_mode"] = thinking_mode
    if search_route is not None:
        model_kwargs["search_route"] = search_route
    # Creation stores a model snapshot; listing, cancelling and replaying do not.
    model_provider = UnavailableModelProvider("Session metadata only") if purpose == "read" else model_provider_for_workspace(
        db, context.workspace_id, settings, **model_kwargs
    )
    effective_route = getattr(model_provider, "search_route", search_route or "auto")
    from app.services.web_tool_policy import hosted_search_only

    native_codex_search = hosted_search_only(model_provider)
    # Resolve the model's effective auto route before assembling either the
    # request runtime or its isolated workers. Native Codex needs no AnySearch.
    runtime_kwargs = (
        {"external_web_search_enabled": False} if native_codex_search else {}
    )
    if effective_route != "auto":
        runtime_kwargs["search_route"] = effective_route
    agent_tool_runtime = (
        build_agent_tool_runtime(db, context, settings, **runtime_kwargs) if agent_mode else None
    )
    # Reuse only within this ORM session. Isolated tool workers still assemble
    # their own providers and recheck the current identity and permissions.
    search_provider = None
    if purpose in ("turn", "preflight") and not native_codex_search:
        if hasattr(agent_tool_runtime, "search_provider"):
            search_provider = agent_tool_runtime.search_provider
        else:
            search_provider = search_provider_for_workspace(db, context.workspace_id, settings, route=effective_route)
    memory_service = getattr(agent_tool_runtime, "memory_tools", None)
    if purpose == "turn" and memory_service is None:
        memory_service = MemoryService(
            db, context.workspace, context.principal.user_id,
            memory_provider_for_workspace(db, context.workspace, context.principal.user_id, settings),
            settings.memory_root,
        )
    return ChatService(
        db,
        context.workspace_id,
        context.principal.user_id,
        model_provider,
        settings=settings,
        tenant_id=context.principal.tenant_id,
        context_builder=(
            # ``db=`` is what makes the router write a retrieval trace: without it
            # ``_persist_trace`` returns early and every chat/voice read is
            # invisible in ``memory_retrieval_traces``. The router prefers an
            # independent writer and falls back to a savepoint for shared binds.
            ContextBuilder(db, MemoryRouter(MemoryHybridRetriever(db), db=db))
            if purpose == "turn" and settings.memory_context_builder_v2
            else None
        ),
        search_provider=search_provider,
        memory_context_loader=(
            None if memory_service is None else
            partial(memory_service.context_for_session, read_only=True)
            if settings.memory_context_builder_v2 and settings.memory_read_mode == "events"
            else memory_service.context_for_session
        ),
        memory_cache_context_loader=(
            None
            if memory_service is None or settings.memory_read_mode == "events"
            else memory_service.context_for_session
        ),
        suggested_prompt_context_access_checker=lambda session, session_permission: (
            authorization.can_access_resource(
                context.workspace,
                "session",
                session.id,
                session_permission,
            )
            and authorization.can_access_bindings(
                context.workspace,
                "read",
                project_id=session.project_id,
                goal_id=session.goal_id,
                graph_id=session.graph_id,
            )
        ),
        learning_context_access_checker=lambda resource_type, resource_id: (
            authorization.can_access_bindings(
                context.workspace,
                "read",
                node_id=resource_id,
            )
            if resource_type == "node"
            else authorization.can_access_resource(
                context.workspace,
                resource_type,
                resource_id,
                "read",
            )
        ),
        session_binding_access_checker=lambda project_id, goal_id, graph_id: (
            authorization.can_access_bindings(
                context.workspace,
                "read",
                project_id=project_id,
                goal_id=goal_id,
                graph_id=graph_id,
            )
        ),
        agent_tool_runtime=agent_tool_runtime,
        image_search_provider_loader=lambda: image_search_provider_for_workspace(db, context.workspace_id, settings),
        vision_provider=None if purpose in ("read", "session") else vision_provider_for_workspace(
            db, context.workspace_id, settings
        ),
        tool_worker_factory=(
            None
            if not agent_mode
            else partial(
                build_agent_tool_worker_runtime,
                workspace_id=context.workspace_id,
                actor_id=context.principal.user_id,
                tenant_id=context.principal.tenant_id,
                permissions=context.permissions,
                settings=settings,
                session_id=getattr(context.principal, "session_id", "agent-tool-worker"),
                **runtime_kwargs,
            )
        ),
    )
