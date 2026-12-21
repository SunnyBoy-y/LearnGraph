from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any
from uuid import uuid4


EmitPermissionEvent = Callable[[dict[str, Any]], None]


@dataclass
class PendingPermission:
    request_id: str
    workspace_id: str
    chat_session_id: str
    external_session_id: str
    tool_call: dict[str, Any]
    options: list[dict[str, Any]]
    future: asyncio.Future[dict[str, Any]] = field(repr=False)

    def as_event(self) -> dict[str, Any]:
        return {
            "type": "acp.permission_request",
            "session_id": self.chat_session_id,
            "external_session_id": self.external_session_id,
            "request_id": self.request_id,
            "tool_call": self.tool_call,
            "options": self.options,
        }


class ACPPermissionGate:
    """Async approval gate for ACP session/request_permission callbacks.

    Waiters suspend on an asyncio.Future without holding any DB connection.
    """

    def __init__(self) -> None:
        self._pending: dict[str, PendingPermission] = {}
        # Remembered allow_always rules: (chat_session_id, rule_key) -> option_id
        self._remembered: dict[tuple[str, str], str] = {}

    @staticmethod
    def _rule_key(tool_call: dict[str, Any]) -> str:
        kind = str(tool_call.get("kind") or "").strip().lower()
        title = str(tool_call.get("title") or "").strip().lower()
        return f"{kind}:{title}" if kind or title else "default"

    @staticmethod
    def _cancelled_response() -> dict[str, Any]:
        return {"outcome": {"outcome": "cancelled"}}

    @staticmethod
    def _selected_response(option_id: str) -> dict[str, Any]:
        return {"outcome": {"outcome": "selected", "optionId": option_id}}

    async def request_permission(
        self,
        *,
        workspace_id: str,
        chat_session_id: str,
        external_session_id: str,
        tool_call: dict[str, Any],
        options: list[dict[str, Any]],
        emit_event: EmitPermissionEvent | None = None,
        timeout: float = 300.0,
    ) -> dict[str, Any]:
        rule_key = self._rule_key(tool_call)
        remembered_id = self._remembered.get((chat_session_id, rule_key))
        if remembered_id and any(
            isinstance(opt, dict) and str(opt.get("optionId") or opt.get("option_id") or "") == remembered_id
            for opt in options
        ):
            return self._selected_response(remembered_id)

        request_id = str(uuid4())
        loop = asyncio.get_running_loop()
        future: asyncio.Future[dict[str, Any]] = loop.create_future()
        pending = PendingPermission(
            request_id=request_id,
            workspace_id=workspace_id,
            chat_session_id=chat_session_id,
            external_session_id=external_session_id,
            tool_call=dict(tool_call or {}),
            options=list(options or []),
            future=future,
        )
        self._pending[request_id] = pending
        if emit_event is not None:
            emit_event(pending.as_event())
        try:
            if timeout <= 0:
                return await future
            return await asyncio.wait_for(future, timeout=timeout)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            return self._cancelled_response()
        finally:
            self._pending.pop(request_id, None)

    def resolve(
        self,
        *,
        workspace_id: str,
        chat_session_id: str,
        request_id: str,
        outcome: str,
        option_id: str | None = None,
    ) -> bool:
        pending = self._pending.get(request_id)
        if pending is None:
            return False
        if pending.workspace_id != workspace_id or pending.chat_session_id != chat_session_id:
            return False
        if pending.future.done():
            return False

        if outcome == "selected":
            if not option_id:
                return False
            matched = next(
                (
                    opt
                    for opt in pending.options
                    if isinstance(opt, dict)
                    and str(opt.get("optionId") or opt.get("option_id") or "") == option_id
                ),
                None,
            )
            if matched is None:
                return False
            if str(matched.get("kind") or "") == "allow_always":
                self._remembered[(chat_session_id, self._rule_key(pending.tool_call))] = option_id
            pending.future.set_result(self._selected_response(option_id))
            return True

        pending.future.set_result(self._cancelled_response())
        return True

    def list_pending(self, workspace_id: str, chat_session_id: str) -> list[dict[str, Any]]:
        return [
            item.as_event()
            for item in self._pending.values()
            if item.workspace_id == workspace_id and item.chat_session_id == chat_session_id
        ]

    def cancel_session(self, chat_session_id: str) -> None:
        for req_id, pending in list(self._pending.items()):
            if pending.chat_session_id == chat_session_id:
                if not pending.future.done():
                    pending.future.set_result(self._cancelled_response())
                self._pending.pop(req_id, None)

    def clear_remembered(self, chat_session_id: str) -> None:
        stale = [key for key in self._remembered if key[0] == chat_session_id]
        for key in stale:
            self._remembered.pop(key, None)

    def cancel_all(self) -> None:
        for pending in list(self._pending.values()):
            if not pending.future.done():
                pending.future.set_result(self._cancelled_response())
        self._pending.clear()
        self._remembered.clear()
