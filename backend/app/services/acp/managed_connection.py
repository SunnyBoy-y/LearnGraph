from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import Any

from acp.client.connection import ClientSideConnection
from acp.connection import StreamDirection, StreamEvent

from app.services.acp.transport import ACPTransportError, PopenNdjsonTransport


def dump_model(value: Any) -> Any:
    if value is None:
        return None
    if hasattr(value, "model_dump"):
        return value.model_dump(by_alias=True, exclude_none=True)
    return value


def dump_list(values: Any) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for item in values or []:
        dumped = dump_model(item)
        if isinstance(dumped, dict):
            out.append(dumped)
    return out


@dataclass
class ManagedACPConnection:
    workspace_id: str
    agent_id: str
    spec_hash: str | None
    transport: PopenNdjsonTransport
    connection: ClientSideConnection | None = None
    initialized: bool = False
    initialize_result: dict[str, Any] = field(default_factory=dict)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    session_queues: dict[str, asyncio.Queue[Any]] = field(default_factory=dict)
    meta_buffers: dict[str, dict[str, Any]] = field(default_factory=dict)
    _pending_session_reqs: dict[Any, str] = field(default_factory=dict)
    _raw_models_by_session: dict[str, dict[str, Any]] = field(default_factory=dict)
    _last_raw_models: dict[str, Any] | None = None

    def observe_stream(self, event: StreamEvent) -> None:
        msg = event.message
        if not isinstance(msg, dict):
            return
        if event.direction == StreamDirection.OUTGOING:
            method = msg.get("method")
            req_id = msg.get("id")
            if method in {"session/new", "session/load"} and req_id is not None:
                self._pending_session_reqs[req_id] = str(method)
        elif event.direction == StreamDirection.INCOMING:
            req_id = msg.get("id")
            if req_id is not None and req_id in self._pending_session_reqs:
                self._pending_session_reqs.pop(req_id, None)
                result = msg.get("result")
                if isinstance(result, dict) and isinstance(result.get("models"), dict):
                    ext_sid = result.get("sessionId") or result.get("session_id")
                    if ext_sid:
                        self._raw_models_by_session[str(ext_sid)] = dict(result["models"])
                    self._last_raw_models = dict(result["models"])

    def pop_raw_models(self, ext_sid: str) -> dict[str, Any]:
        models = self._raw_models_by_session.pop(ext_sid, None)
        if models is None and not self._pending_session_reqs and self._last_raw_models is not None:
            models = self._last_raw_models
            self._last_raw_models = None
        elif models is not None and not self._pending_session_reqs:
            self._last_raw_models = None
        return models or {}

    def handle_session_update(self, ext_sid: str, update: Any) -> None:
        dumped = dump_model(update)
        if not ext_sid or not isinstance(dumped, dict):
            return
        kind = str(dumped.get("sessionUpdate") or dumped.get("session_update") or "")
        if kind in {"available_commands_update", "usage_update", "current_mode_update", "config_option_update"}:
            buf = self.meta_buffers.setdefault(ext_sid, {})
            if kind == "available_commands_update":
                buf["available_commands"] = dumped.get("availableCommands") or dumped.get("available_commands") or []
            elif kind == "usage_update":
                buf["usage"] = {"used": dumped.get("used", 0), "size": dumped.get("size", 0)}
            elif kind == "current_mode_update":
                buf["current_mode"] = dumped.get("currentModeId") or dumped.get("current_mode_id")
            elif kind == "config_option_update":
                buf["config_options"] = dumped.get("configOptions") or dumped.get("config_options") or []
                for option in buf["config_options"]:
                    if isinstance(option, dict) and option.get("id") == "model" and option.get("currentValue"):
                        model_id = str(option["currentValue"])
                        buf["current_model"] = model_id
                        buf["models"] = {**dict(buf.get("models") or {}), "currentModelId": model_id}
                        break
        queue = self.session_queues.get(ext_sid)
        if queue is not None:
            queue.put_nowait(dumped)

    def emit_direct_event(self, ext_sid: str, event: dict[str, Any]) -> None:
        queue = self.session_queues.get(ext_sid)
        if queue is not None:
            queue.put_nowait({"__direct_event__": event})

    async def set_session_model(self, *, session_id: str, model_id: str) -> Any:
        """Use the SDK's JSON-RPC transport for the legacy session model API."""
        if self.connection is None:
            raise ACPTransportError("ACP connection is closed")
        typed_method = getattr(self.connection, "set_session_model", None)
        if callable(typed_method):
            return await typed_method(session_id=session_id, model_id=model_id)
        # agent-client-protocol 1.1.0 has no typed wrapper for this legacy
        # method. ext_method() prepends '_', so use SDK Connection.send_request
        # to retain session/set_model's exact wire name and error handling.
        return await self.connection._conn.send_request(
            "session/set_model", {"sessionId": session_id, "modelId": model_id},
        )

    async def shutdown(self) -> None:
        if self.connection is not None:
            try:
                await self.connection.close()
            except Exception:
                pass
        await self.transport.close()
