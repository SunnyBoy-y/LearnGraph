from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Callable
import logging
from pathlib import Path
from typing import Any

from acp.client.connection import ClientSideConnection
from acp.exceptions import RequestError
from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

from app.core.errors import AppError
from app.domain.acp_models import ACPAgentConfig, ACPSessionBinding
from app.domain.models import ChatSession, Project
from app.services.acp.client_bridge import ACPClientBridge
from app.services.acp.config_replay import replay_saved_session_config
from app.services.acp.managed_connection import (
    ManagedACPConnection as _ManagedConnection,
    dump_list as _dump_list,
    dump_model as _dump_model,
)
from app.services.acp.permission_gate import ACPPermissionGate
from app.services.acp.internal_mcp import acp_mcp_token_registry
from app.services.acp.session_naming import (
    build_session_system_prompt_kwargs,
    session_needs_auto_title,
)
from app.services.acp.session_models import extract_session_models
from app.services.acp.protocol import (
    ACP_PROTOCOL_VERSION,
    build_client_capabilities,
    build_client_info,
    build_mcp_server_models,
    supports_close_session,
    supports_load_session,
    supports_resume_session,
)
from app.services.acp.transport import ACPTransportError, PopenNdjsonTransport
from app.services.acp.turn_runner import run_acp_prompt_turn

logger = logging.getLogger(__name__)

_HANDSHAKE_META_WAIT_SECONDS = 1.0


class ACPSessionSupervisor:
    """Supervises active ACP stdio processes via the official ``agent-client-protocol`` SDK."""

    def __init__(self) -> None:
        self._connections: dict[tuple[str, str], _ManagedConnection] = {}
        self._pool_lock = asyncio.Lock()
        self.permissions = ACPPermissionGate()
        self.bridge = ACPClientBridge(self.permissions, event_sink=self._emit_bridge_event)
        self.bridge.set_update_sink(self._dispatch_session_update)
        self._ext_to_conn: dict[str, _ManagedConnection] = {}
        self._chat_to_ext: dict[str, str] = {}
        self._prompt_tasks: dict[tuple[str, str, str], set[asyncio.Task[Any]]] = {}
        self._detaching_tasks: set[asyncio.Task[Any]] = set()
        self._model_probes: dict[tuple[str, str], list[_ManagedConnection]] = {}

    def _dispatch_session_update(self, ext_sid: str, update: Any) -> None:
        conn = self._ext_to_conn.get(ext_sid)
        if conn is not None:
            conn.handle_session_update(ext_sid, update)
            return
        # Updates can arrive immediately after session/new before _ext_to_conn is populated.
        for candidate in list(self._connections.values()):
            candidate.handle_session_update(ext_sid, update)

    def _emit_bridge_event(self, ext_sid: str, event: dict[str, Any]) -> None:
        conn = self._ext_to_conn.get(ext_sid)
        if conn is not None:
            conn.emit_direct_event(ext_sid, event)

    def emit_session_event(self, chat_session_id: str, event: dict[str, Any]) -> None:
        """Push a direct event (e.g. internal MCP card or title update) to the live SSE stream."""
        ext_sid = self._chat_to_ext.get(chat_session_id)
        if ext_sid:
            self._emit_bridge_event(ext_sid, event)

    async def _ensure_connection(
        self,
        *,
        workspace_id: str,
        agent: ACPAgentConfig,
        env: dict[str, str],
        cwd: str | None = None,
    ) -> _ManagedConnection:
        key = (workspace_id, agent.id)
        async with self._pool_lock:
            existing = self._connections.get(key)
            if (
                existing is not None
                and existing.transport.running
                and existing.initialized
                and existing.connection is not None
                and existing.spec_hash == agent.launch_spec_hash
            ):
                return existing
            if existing is not None:
                await existing.shutdown()
                self._connections.pop(key, None)

            transport = PopenNdjsonTransport(
                list(agent.command or []),
                list(agent.args or []),
                env=env,
                cwd=cwd or agent.default_cwd or None,
            )
            conn = _ManagedConnection(
                workspace_id=workspace_id,
                agent_id=agent.id,
                spec_hash=agent.launch_spec_hash,
                transport=transport,
            )
            self._connections[key] = conn

        await self._initialize_connection(conn)
        return conn

    async def _initialize_connection(
        self, conn: _ManagedConnection, *, bridge: ACPClientBridge | None = None,
        allow_client_tools: bool = True,
    ) -> None:
        async with conn.lock:
            if not conn.initialized:
                await conn.transport.start()
                conn.connection = ClientSideConnection(
                    bridge if bridge is not None else self.bridge,
                    conn.transport,
                    observers=[conn.observe_stream],
                )
                try:
                    init_resp = await asyncio.wait_for(
                        conn.connection.initialize(
                            protocol_version=ACP_PROTOCOL_VERSION,
                            client_capabilities=build_client_capabilities(
                                fs_read=allow_client_tools,
                                fs_write=allow_client_tools,
                                terminal=allow_client_tools,
                            ),
                            client_info=build_client_info(),
                        ),
                        timeout=30.0,
                    )
                except (RequestError, ConnectionError, asyncio.TimeoutError) as exc:
                    raise ACPTransportError(f"ACP initialize failed: {exc}") from exc
                dumped = _dump_model(init_resp)
                conn.initialize_result = dumped if isinstance(dumped, dict) else {}
                conn.initialized = True

    async def disconnect_agent(self, workspace_id: str, agent_id: str) -> None:
        acp_mcp_token_registry().revoke_agent(workspace_id, agent_id)
        key = (workspace_id, agent_id)
        model_probes = self._model_probes.pop(key, [])
        async with self._pool_lock:
            conn = self._connections.pop(key, None)
        chat_sids = {
            chat_sid for ws, aid, chat_sid in self._prompt_tasks
            if ws == workspace_id and aid == agent_id
        }
        if conn is not None:
            chat_sids.update(
                chat_sid for chat_sid, ext_sid in self._chat_to_ext.items()
                if self._ext_to_conn.get(ext_sid) is conn
            )
        for chat_sid in chat_sids:
            await self.detach_session(
                workspace_id=workspace_id, chat_session_id=chat_sid, agent_id=agent_id,
            )
        if conn is not None:
            await conn.shutdown()
        if model_probes:
            await asyncio.gather(*(probe.shutdown() for probe in model_probes), return_exceptions=True)

    async def detach_session(
        self, *, workspace_id: str, chat_session_id: str,
        agent_id: str | None = None, external_session_id: str | None = None,
    ) -> None:
        """Release one session without shutting down its agent's other sessions."""
        acp_mcp_token_registry().revoke_session(chat_session_id, workspace_id=workspace_id)
        tasks: set[asyncio.Task[Any]] = set()
        for key in list(self._prompt_tasks):
            ws, aid, chat_sid = key
            if ws == workspace_id and chat_sid == chat_session_id and (agent_id is None or aid == agent_id):
                tasks.update(self._prompt_tasks.pop(key))
        current_task = asyncio.current_task()
        tasks.discard(current_task)
        for task in tasks:
            self._detaching_tasks.add(task)
            task.cancel()
        self.permissions.cancel_session(chat_session_id)
        self.permissions.clear_remembered(chat_session_id)
        ext_sid = self._chat_to_ext.pop(chat_session_id, None) or external_session_id
        conn = self._ext_to_conn.get(ext_sid) if ext_sid else None
        if conn is not None and conn.workspace_id == workspace_id and (agent_id is None or conn.agent_id == agent_id):
            self._ext_to_conn.pop(ext_sid, None)
            if conn.transport.running and conn.connection is not None:
                try:
                    await asyncio.wait_for(conn.connection.cancel(session_id=ext_sid), timeout=2.0)
                except (ACPTransportError, RequestError, ConnectionError, asyncio.TimeoutError):
                    pass
                caps = conn.initialize_result.get("agentCapabilities")
                if supports_close_session(caps if isinstance(caps, dict) else None):
                    try:
                        await asyncio.wait_for(conn.connection.close_session(session_id=ext_sid), timeout=2.0)
                    except (ACPTransportError, RequestError, ConnectionError, asyncio.TimeoutError):
                        pass
            await self.bridge.release_session(ext_sid)
            conn.session_queues.pop(ext_sid, None)
            conn.meta_buffers.pop(ext_sid, None)
            conn._raw_models_by_session.pop(ext_sid, None)
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    async def shutdown_all(self) -> None:
        async with self._pool_lock:
            conns = list(self._connections.values())
            self._connections.clear()
        conns.extend(probe for probes in self._model_probes.values() for probe in probes)
        self._model_probes.clear()
        self._ext_to_conn.clear()
        self._chat_to_ext.clear()
        acp_mcp_token_registry().revoke_all()
        await self.bridge.close_all()
        if conns:
            await asyncio.gather(*(conn.shutdown() for conn in conns), return_exceptions=True)

    async def probe_agent(
        self,
        *,
        workspace_id: str,
        agent: ACPAgentConfig,
        env: dict[str, str],
    ) -> dict[str, Any]:
        conn = await self._ensure_connection(workspace_id=workspace_id, agent=agent, env=env)
        init = conn.initialize_result
        return {
            "protocol_version": int(init.get("protocolVersion") or ACP_PROTOCOL_VERSION),
            "agent_info": init.get("agentInfo") if isinstance(init.get("agentInfo"), dict) else {},
            "agent_capabilities": (
                init.get("agentCapabilities") if isinstance(init.get("agentCapabilities"), dict) else {}
            ),
            "auth_methods": init.get("authMethods") if isinstance(init.get("authMethods"), list) else [],
        }

    async def get_agent_capabilities(
        self,
        *,
        workspace_id: str,
        agent: ACPAgentConfig,
        env: dict[str, str],
        cwd: str | None = None,
    ) -> dict[str, Any]:
        conn = await self._ensure_connection(workspace_id=workspace_id, agent=agent, env=env, cwd=cwd)
        caps = conn.initialize_result.get("agentCapabilities")
        return caps if isinstance(caps, dict) else {}

    @staticmethod
    def _default_fallback_cwd() -> str:
        cwd_path = Path.cwd().resolve()
        if (
            cwd_path.name.lower() == "backend"
            and (cwd_path.parent / "backend").is_dir()
            and ((cwd_path.parent / "frontend").is_dir() or (cwd_path.parent / ".git").exists())
        ):
            return str(cwd_path.parent)
        return str(cwd_path)

    async def discover_agent_models(
        self, *, workspace_id: str, agent: ACPAgentConfig, env: dict[str, str],
    ) -> dict[str, Any]:
        """Read a disposable session's model menu, without credentials or a prompt."""
        cwd = agent.default_cwd or self._default_fallback_cwd()
        conn = _ManagedConnection(
            workspace_id=workspace_id, agent_id=agent.id, spec_hash=agent.launch_spec_hash,
            transport=PopenNdjsonTransport(list(agent.command or []), list(agent.args or []), env=env, cwd=cwd),
        )
        bridge = ACPClientBridge(ACPPermissionGate())
        bridge.set_update_sink(conn.handle_session_update)
        key = (workspace_id, agent.id)
        self._model_probes.setdefault(key, []).append(conn)
        ext_sid: str | None = None
        try:
            await self._initialize_connection(conn, bridge=bridge, allow_client_tools=False)
            assert conn.connection is not None
            try:
                created = await asyncio.wait_for(
                    conn.connection.new_session(cwd=cwd, mcp_servers=[]), timeout=30.0,
                )
            except (RequestError, ConnectionError, asyncio.TimeoutError) as exc:
                raise ACPTransportError(f"ACP model discovery failed: {exc}") from exc
            result = _dump_model(created)
            result = result if isinstance(result, dict) else {}
            ext_sid = str(getattr(created, "session_id", "") or result.get("sessionId") or "")
            if not ext_sid:
                raise ACPTransportError("ACP agent returned no sessionId during model discovery")
            raw_models = result.get("models")
            observed_models = conn.pop_raw_models(ext_sid)
            if not isinstance(raw_models, dict) or not raw_models:
                raw_models = observed_models
            options = _dump_list(result.get("configOptions"))
            deadline = asyncio.get_running_loop().time() + _HANDSHAKE_META_WAIT_SECONDS
            while asyncio.get_running_loop().time() < deadline:
                if not isinstance(raw_models, dict) or not raw_models:
                    raw_models = conn.pop_raw_models(ext_sid) or raw_models
                buffered_options = (conn.meta_buffers.get(ext_sid) or {}).get("config_options")
                if isinstance(buffered_options, list) and buffered_options:
                    options = list(buffered_options)
                has_model_option = any(
                    isinstance(opt, dict) and str(opt.get("id") or "") == "model"
                    for opt in options
                )
                if raw_models or has_model_option:
                    break
                await asyncio.sleep(0.05)
            return extract_session_models(raw_models if isinstance(raw_models, dict) else {}, options)
        finally:
            caps = conn.initialize_result.get("agentCapabilities") or {}
            session_caps = caps.get("sessionCapabilities") or {}
            if ext_sid and conn.connection is not None and isinstance(session_caps, dict) and "close" in session_caps:
                try:
                    await asyncio.wait_for(conn.connection.close_session(session_id=ext_sid), timeout=2.0)
                except (ACPTransportError, RequestError, ConnectionError, asyncio.TimeoutError):
                    pass
            await bridge.close_all()
            await conn.shutdown()
            probes = self._model_probes.get(key)
            if probes is not None:
                probes[:] = [probe for probe in probes if probe is not conn]
                if not probes:
                    self._model_probes.pop(key, None)

    def resolve_default_cwd(
        self,
        db: Any,
        *,
        workspace_id: str,
        chat_session: ChatSession,
        agent: ACPAgentConfig,
        requested_cwd: str | None,
    ) -> str:
        if requested_cwd and requested_cwd.strip():
            return requested_cwd.strip()
        if chat_session.project_id:
            project = db.scalar(
                select(Project).where(
                    Project.workspace_id == workspace_id,
                    Project.id == chat_session.project_id,
                )
            )
            local_dir = getattr(project, "local_path", None) if project else None
            if isinstance(local_dir, str) and local_dir.strip():
                return local_dir.strip()
        if agent.default_cwd and agent.default_cwd.strip():
            return agent.default_cwd.strip()
        return self._default_fallback_cwd()

    async def ensure_session_ready(
        self,
        *,
        session_factory: sessionmaker,
        workspace_id: str,
        chat_session_id: str,
        agent: ACPAgentConfig,
        env: dict[str, str],
        external_session_id: str,
        cwd: str,
        mcp_servers_builder: Callable[[dict[str, Any]], list[dict[str, Any]]] | None = None,
    ) -> tuple[_ManagedConnection, str]:
        conn = await self._ensure_connection(workspace_id=workspace_id, agent=agent, env=env, cwd=cwd)
        if self._ext_to_conn.get(external_session_id) is conn:
            self._chat_to_ext[chat_session_id] = external_session_id
            self.bridge.register_session(
                workspace_id=workspace_id,
                chat_session_id=chat_session_id,
                external_session_id=external_session_id,
                cwd=cwd,
            )
            return conn, external_session_id
        agent_caps = conn.initialize_result.get("agentCapabilities")
        mcp_servers = (
            mcp_servers_builder(agent_caps if isinstance(agent_caps, dict) else {})
            if mcp_servers_builder is not None
            else None
        )
        binding = await self.attach_session(
            session_factory=session_factory,
            workspace_id=workspace_id,
            chat_session_id=chat_session_id,
            agent=agent,
            env=env,
            cwd=cwd,
            mcp_servers=mcp_servers,
        )
        return conn, binding.external_session_id

    async def attach_session(
        self,
        *,
        session_factory: sessionmaker,
        workspace_id: str,
        chat_session_id: str,
        agent: ACPAgentConfig,
        env: dict[str, str],
        cwd: str,
        additional_directories: list[str] | None = None,
        mcp_servers: list[dict[str, Any]] | None = None,
    ) -> ACPSessionBinding:
        conn = await self._ensure_connection(workspace_id=workspace_id, agent=agent, env=env, cwd=cwd)
        assert conn.connection is not None
        with session_factory() as db:
            existing = db.scalar(
                select(ACPSessionBinding).where(
                    ACPSessionBinding.workspace_id == workspace_id,
                    ACPSessionBinding.chat_session_id == chat_session_id,
                )
            )
            same_agent = bool(existing and existing.acp_agent_id == agent.id)
            existing_ext_id = existing.external_session_id if same_agent else None
            saved_mode = existing.current_mode if same_agent else None
            saved_model = existing.current_model if same_agent else None
            saved_config_options = (
                list(existing.config_options_json)
                if same_agent and isinstance(existing.config_options_json, list)
                else []
            )
            needs_auto_title = session_needs_auto_title(db, workspace_id, chat_session_id)

        agent_caps = conn.initialize_result.get("agentCapabilities") or {}
        mcp_models = build_mcp_server_models(mcp_servers)
        system_prompt_kwargs = build_session_system_prompt_kwargs(
            agent_caps if isinstance(agent_caps, dict) else None,
            inject_learngraph_mcp=bool(agent.inject_learngraph_mcp and needs_auto_title),
        )
        result: dict[str, Any] = {}
        ext_sid: str | None = None

        if existing_ext_id and supports_load_session(agent_caps):
            try:
                loaded = await asyncio.wait_for(
                    conn.connection.load_session(
                        cwd=cwd,
                        session_id=existing_ext_id,
                        mcp_servers=mcp_models,
                        **system_prompt_kwargs,
                    ),
                    timeout=30.0,
                )
                dumped = _dump_model(loaded)
                result = dumped if isinstance(dumped, dict) else {}
                ext_sid = existing_ext_id
            except (ACPTransportError, RequestError, ConnectionError, asyncio.TimeoutError) as exc:
                logger.warning("ACP session/load failed, falling back to session/new: %s", exc)
        elif existing_ext_id and supports_resume_session(agent_caps):
            resume_fn = getattr(conn.connection, "resume_session", None)
            if callable(resume_fn):
                try:
                    resumed = await asyncio.wait_for(
                        resume_fn(
                            cwd=cwd,
                            session_id=existing_ext_id,
                            mcp_servers=mcp_models,
                            **system_prompt_kwargs,
                        ),
                        timeout=30.0,
                    )
                    dumped = _dump_model(resumed)
                    result = dumped if isinstance(dumped, dict) else {}
                    ext_sid = existing_ext_id
                except (ACPTransportError, RequestError, ConnectionError, asyncio.TimeoutError) as exc:
                    logger.warning("ACP session/resume failed, falling back to session/new: %s", exc)

        if not ext_sid:
            try:
                created = await asyncio.wait_for(
                    conn.connection.new_session(
                        cwd=cwd,
                        mcp_servers=mcp_models,
                        additional_directories=additional_directories or None,
                        **system_prompt_kwargs,
                    ),
                    timeout=30.0,
                )
            except (RequestError, ConnectionError, asyncio.TimeoutError) as exc:
                raise ACPTransportError(f"ACP session/new failed: {exc}") from exc
            dumped = _dump_model(created)
            result = dumped if isinstance(dumped, dict) else {}
            ext_sid = str(getattr(created, "session_id", "") or result.get("sessionId") or "")
            if not ext_sid:
                raise AppError(502, "acp_session_missing_id", "ACP agent returned no sessionId")

        self._ext_to_conn[ext_sid] = conn
        self._chat_to_ext[chat_session_id] = ext_sid
        self.bridge.register_session(
            workspace_id=workspace_id,
            chat_session_id=chat_session_id,
            external_session_id=ext_sid,
            cwd=cwd,
        )

        deadline = asyncio.get_running_loop().time() + 0.35
        while asyncio.get_running_loop().time() < deadline:
            buf = conn.meta_buffers.get(ext_sid)
            if buf and "available_commands" in buf:
                break
            await asyncio.sleep(0.05)
        meta_buf = dict(conn.meta_buffers.get(ext_sid) or {})

        modes = result.get("modes") if isinstance(result.get("modes"), dict) else {}
        models = result.get("models") if isinstance(result.get("models"), dict) else conn.pop_raw_models(ext_sid)
        config_options = _dump_list(result.get("configOptions"))
        current_mode = meta_buf.get("current_mode") or modes.get("currentModeId") or modes.get("current_mode_id")
        current_model = models.get("currentModelId") or models.get("current_model_id")
        initial_options = (
            list(meta_buf["config_options"])
            if isinstance(meta_buf.get("config_options"), list)
            else list(config_options)
        )
        effective_mode, effective_options = await replay_saved_session_config(
            conn=conn,
            ext_sid=ext_sid,
            saved_mode=saved_mode,
            saved_config_options=saved_config_options,
            current_mode=str(current_mode) if current_mode else None,
            current_modes=modes,
            current_config_options=initial_options,
        )
        for opt in effective_options:
            if isinstance(opt, dict) and str(opt.get("id") or "") == "model" and opt.get("currentValue"):
                current_model = str(opt["currentValue"])
                break
        if saved_model and saved_model != current_model and not any(
            isinstance(opt, dict) and opt.get("id") == "model" for opt in effective_options
        ):
            available_models = extract_session_models(models, [])["models"]
            if any(model["id"] == saved_model for model in available_models):
                try:
                    await asyncio.wait_for(conn.set_session_model(session_id=ext_sid, model_id=saved_model), timeout=15.0)
                    current_model = saved_model
                except (ACPTransportError, RequestError, ConnectionError, asyncio.TimeoutError) as exc:
                    logger.warning("Failed to replay ACP legacy session model %s: %s", saved_model, exc)
        if current_model:
            models = {**models, "currentModelId": str(current_model)}
            conn.meta_buffers.setdefault(ext_sid, {}).update({
                "current_model": str(current_model), "models": models,
            })

        with session_factory() as db:
            binding = db.scalar(
                select(ACPSessionBinding).where(
                    ACPSessionBinding.workspace_id == workspace_id,
                    ACPSessionBinding.chat_session_id == chat_session_id,
                )
            )
            if binding is None:
                binding = ACPSessionBinding(
                    workspace_id=workspace_id,
                    chat_session_id=chat_session_id,
                    acp_agent_id=agent.id,
                    external_session_id=ext_sid,
                    cwd=cwd,
                )
                db.add(binding)
            else:
                binding.acp_agent_id = agent.id
                binding.external_session_id = ext_sid
                binding.cwd = cwd
            binding.current_mode = str(effective_mode) if effective_mode else None
            binding.current_model = str(current_model) if current_model else None
            if modes:
                binding.modes_json = modes
            if models:
                binding.models_json = models
            if effective_options:
                binding.config_options_json = effective_options
            elif meta_buf.get("config_options") is not None:
                binding.config_options_json = meta_buf["config_options"]
            elif config_options:
                binding.config_options_json = config_options
            if meta_buf.get("available_commands") is not None:
                binding.available_commands_json = meta_buf["available_commands"]
            if meta_buf.get("usage") is not None:
                binding.usage_json = meta_buf["usage"]
            binding.status = "active"
            db.commit()
            db.refresh(binding)
            return binding

    async def stream_prompt(
        self,
        *,
        session_factory: sessionmaker,
        workspace_id: str,
        chat_session_id: str,
        agent: ACPAgentConfig,
        env: dict[str, str],
        external_session_id: str,
        cwd: str,
        content: str,
        context_blocks: list[dict[str, Any]] | None = None,
        mcp_servers_builder: Callable[[dict[str, Any]], list[dict[str, Any]]] | None = None,
    ) -> AsyncIterator[dict[str, Any]]:
        key = (workspace_id, agent.id, chat_session_id)
        task = asyncio.current_task()
        started_message_id: str | None = None
        if task is not None:
            self._prompt_tasks.setdefault(key, set()).add(task)
        try:
            conn, active_ext_sid = await self.ensure_session_ready(
                session_factory=session_factory,
                workspace_id=workspace_id,
                chat_session_id=chat_session_id,
                agent=agent,
                env=env,
                external_session_id=external_session_id,
                cwd=cwd,
                mcp_servers_builder=mcp_servers_builder,
            )
            async for event in run_acp_prompt_turn(
                conn=conn,
                session_factory=session_factory,
                workspace_id=workspace_id,
                chat_session_id=chat_session_id,
                agent=agent,
                external_session_id=active_ext_sid,
                content=content,
                context_blocks=context_blocks,
                cancel_fn=lambda: self.cancel_prompt(
                    workspace_id=workspace_id,
                    agent_id=agent.id,
                    external_session_id=active_ext_sid,
                ),
            ):
                if event.get("type") == "message.started":
                    started_message_id = event.get("message_id")
                yield event
        except asyncio.CancelledError:
            if task not in self._detaching_tasks:
                raise
            # Finish the HTTP iterator normally after the turn's finally has
            # persisted cancellation; cancelling Starlette's stream task alone
            # can leave its disconnect listener waiting forever.
            if started_message_id:
                yield {
                    "type": "message.cancelled", "session_id": chat_session_id,
                    "message_id": started_message_id,
                }
        finally:
            self._detaching_tasks.discard(task)
            tasks = self._prompt_tasks.get(key)
            if tasks is not None and task is not None:
                tasks.discard(task)
                if not tasks:
                    self._prompt_tasks.pop(key, None)

    async def cancel_prompt(
        self,
        *,
        workspace_id: str,
        agent_id: str,
        external_session_id: str,
    ) -> bool:
        conn = self._connections.get((workspace_id, agent_id))
        if conn is None or not conn.transport.running or conn.connection is None:
            return False
        try:
            await conn.connection.cancel(session_id=external_session_id)
            return True
        except (ACPTransportError, RequestError, ConnectionError):
            return False

    async def update_session_config(
        self,
        *,
        session_factory: sessionmaker,
        workspace_id: str,
        chat_session_id: str,
        agent: ACPAgentConfig,
        env: dict[str, str],
        binding_external_session_id: str,
        cwd: str,
        mode_id: str | None = None,
        model_id: str | None = None,
        config_id: str | None = None,
        value: str | None = None,
        mcp_servers_builder: Callable[[dict[str, Any]], list[dict[str, Any]]] | None = None,
    ) -> ACPSessionBinding:
        conn, active_ext_sid = await self.ensure_session_ready(
            session_factory=session_factory,
            workspace_id=workspace_id,
            chat_session_id=chat_session_id,
            agent=agent,
            env=env,
            external_session_id=binding_external_session_id,
            cwd=cwd,
            mcp_servers_builder=mcp_servers_builder,
        )
        assert conn.connection is not None
        updated_options: list[dict[str, Any]] | None = None
        try:
            if mode_id is not None:
                await asyncio.wait_for(
                    conn.connection.set_session_mode(session_id=active_ext_sid, mode_id=mode_id),
                    timeout=15.0,
                )
            if model_id is not None:
                await asyncio.wait_for(
                    conn.set_session_model(session_id=active_ext_sid, model_id=model_id), timeout=15.0,
                )
            if config_id is not None and value is not None:
                res = await asyncio.wait_for(
                    conn.connection.set_config_option(
                        config_id=config_id,
                        session_id=active_ext_sid,
                        value=value,
                    ),
                    timeout=15.0,
                )
                dumped = _dump_list(getattr(res, "config_options", None))
                if dumped:
                    updated_options = dumped
        except (RequestError, ConnectionError, asyncio.TimeoutError) as exc:
            raise ACPTransportError(f"ACP config update failed: {exc}") from exc

        if updated_options is not None:
            conn.meta_buffers.setdefault(active_ext_sid, {})["config_options"] = updated_options
        if mode_id is not None:
            conn.meta_buffers.setdefault(active_ext_sid, {})["current_mode"] = mode_id

        with session_factory() as db:
            binding = db.scalar(
                select(ACPSessionBinding).where(
                    ACPSessionBinding.workspace_id == workspace_id,
                    ACPSessionBinding.chat_session_id == chat_session_id,
                )
            )
            if binding is None:
                raise AppError(404, "acp_session_not_attached", "ACP session binding not found")
            if mode_id is not None:
                binding.current_mode = mode_id
            if updated_options is not None:
                binding.config_options_json = updated_options
            elif config_id is not None and value is not None:
                patched_options = [
                    {**opt, "currentValue": value}
                    if isinstance(opt, dict) and str(opt.get("id") or "") == config_id
                    else opt
                    for opt in (binding.config_options_json or [])
                ]
                binding.config_options_json = patched_options
                conn.meta_buffers.setdefault(active_ext_sid, {})["config_options"] = patched_options
            effective_model = model_id or (value if config_id == "model" else None)
            if effective_model is not None:
                binding.current_model = effective_model
                binding.models_json = {**dict(binding.models_json or {}), "currentModelId": effective_model}
            if config_id == "mode" and value is not None:
                binding.current_mode = value
            db.commit()
            db.refresh(binding)
            if effective_model is not None:
                conn.meta_buffers.setdefault(active_ext_sid, {}).update({
                    "current_model": effective_model, "models": dict(binding.models_json),
                })
            return binding


_supervisor_instance: ACPSessionSupervisor | None = None


def acp_supervisor() -> ACPSessionSupervisor:
    global _supervisor_instance
    if _supervisor_instance is None:
        _supervisor_instance = ACPSessionSupervisor()
    return _supervisor_instance
