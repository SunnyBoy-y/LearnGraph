from __future__ import annotations

from typing import Any
from uuid import uuid4

from app.services.chat_stream_payload import stream_safe_event_payload

_TOOL_STATUS_MAP = {
    "pending": "pending",
    "in_progress": "streaming",
    "completed": "completed",
    "failed": "failed",
    "cancelled": "interrupted",
}


class ACPTurnEventMapper:
    """Translates ACP session/update notifications into LearnGraph MessageParts."""

    def __init__(self, *, session_id: str, message_id: str) -> None:
        self.session_id = session_id
        self.message_id = message_id
        self._sequence = 0
        self._parts: list[dict[str, Any]] = []
        self._parts_by_id: dict[str, dict[str, Any]] = {}
        self._tool_part_ids: dict[str, str] = {}
        self._plan_part_id: str | None = None
        self._active_text_id: str | None = None
        self._active_thought_id: str | None = None
        self.meta_updates: dict[str, Any] = {}

    def apply_notification(self, update: Any) -> list[dict[str, Any]]:
        if hasattr(update, "model_dump"):
            update = update.model_dump(by_alias=True, exclude_none=True)
        if not isinstance(update, dict):
            return []
        kind = str(update.get("sessionUpdate") or update.get("session_update") or "")
        if kind == "agent_message_chunk":
            return self._handle_chunk(update, part_type="text")
        if kind == "agent_thought_chunk":
            return self._handle_chunk(update, part_type="reasoning_content")
        if kind == "plan":
            return self._handle_plan(update)
        if kind in {"tool_call", "tool_call_update"}:
            return self._handle_tool_call(update)
        if kind == "available_commands_update":
            commands = update.get("availableCommands") or update.get("available_commands") or []
            self.meta_updates["available_commands"] = commands
            return [self._meta_event("available_commands", commands)]
        if kind == "usage_update":
            usage = {
                "used": update.get("used", 0),
                "size": update.get("size", 0),
            }
            if "cost" in update:
                usage["cost"] = update["cost"]
            self.meta_updates["usage"] = usage
            return [self._meta_event("usage", usage)]
        if kind == "current_mode_update":
            mode_id = update.get("currentModeId") or update.get("current_mode_id")
            self.meta_updates["current_mode"] = mode_id
            return [self._meta_event("current_mode", mode_id)]
        if kind == "config_option_update":
            options = update.get("configOptions") or update.get("config_options") or []
            self.meta_updates["config_options"] = options
            events = [self._meta_event("config_options", options)]
            for opt in options if isinstance(options, list) else []:
                if isinstance(opt, dict) and str(opt.get("id") or "") == "model":
                    model_val = opt.get("currentValue") or opt.get("current_value")
                    if isinstance(model_val, str) and model_val.strip():
                        self.meta_updates["current_model"] = model_val.strip()
                        events.append(self._meta_event("current_model", model_val.strip()))
                    break
            return events
        return []

    def _next_sequence(self) -> int:
        seq = self._sequence
        self._sequence += 1
        return seq

    def _extract_text(self, content: Any) -> str:
        if isinstance(content, str):
            return content
        if isinstance(content, dict):
            if content.get("type") == "text" and isinstance(content.get("text"), str):
                return content["text"]
            if isinstance(content.get("text"), str):
                return content["text"]
        if isinstance(content, list):
            parts = [self._extract_text(item) for item in content]
            return "".join(part for part in parts if part)
        return ""

    def _handle_chunk(self, update: dict[str, Any], *, part_type: str) -> list[dict[str, Any]]:
        delta = self._extract_text(update.get("content"))
        if not delta:
            return []
        events: list[dict[str, Any]] = []
        if part_type == "text":
            if self._active_text_id is None:
                events.extend(self._close_active_thought())
                self._active_text_id = self._create_part("text", status="streaming")
            part_id = self._active_text_id
        else:
            if self._active_thought_id is None:
                self._active_text_id = None
                self._active_thought_id = self._create_part(
                    "reasoning_content", status="streaming"
                )
            part_id = self._active_thought_id

        part = self._parts_by_id[part_id]
        part["content"] = f"{part.get('content') or ''}{delta}"
        events.append(
            {
                "type": "part.delta",
                "session_id": self.session_id,
                "message_id": self.message_id,
                "part": {
                    "id": part_id,
                    "type": part_type,
                    "status": "streaming",
                    "content_delta": delta,
                    "sequence": part["sequence"],
                    "data": {},
                },
            }
        )
        return events

    def _close_active_thought(self) -> list[dict[str, Any]]:
        thought_id = self._active_thought_id
        self._active_thought_id = None
        if not thought_id:
            return []
        part = self._parts_by_id.get(thought_id)
        if not part or part.get("status") not in {"pending", "streaming"}:
            return []
        part["status"] = "completed"
        return [
            stream_safe_event_payload(
                {
                    "type": "part.updated",
                    "session_id": self.session_id,
                    "message_id": self.message_id,
                    "part": dict(part),
                }
            )
        ]

    def _handle_plan(self, update: dict[str, Any]) -> list[dict[str, Any]]:
        entries = update.get("entries") if isinstance(update.get("entries"), list) else []
        self._active_text_id = None
        events = self._close_active_thought()
        if self._plan_part_id is None:
            self._plan_part_id = self._create_part("agent_step", status="streaming")
        part = self._parts_by_id[self._plan_part_id]
        part["data"] = {"kind": "plan", "entries": entries}
        payload = stream_safe_event_payload(
            {
                "type": "part.updated",
                "session_id": self.session_id,
                "message_id": self.message_id,
                "part": dict(part),
            }
        )
        events.append(payload)
        return events

    def _handle_tool_call(self, update: dict[str, Any]) -> list[dict[str, Any]]:
        tool_call_id = str(update.get("toolCallId") or update.get("tool_call_id") or "")
        if not tool_call_id:
            return []
        self._active_text_id = None
        events = self._close_active_thought()
        part_id = self._tool_part_ids.get(tool_call_id)
        if part_id is None:
            part_id = self._create_part("tool_call", status="pending")
            self._tool_part_ids[tool_call_id] = part_id
            part = self._parts_by_id[part_id]
            part["data"] = {"tool_call_id": tool_call_id}
        else:
            part = self._parts_by_id[part_id]

        raw_status = str(update.get("status") or "").lower()
        if raw_status in _TOOL_STATUS_MAP:
            part["status"] = _TOOL_STATUS_MAP[raw_status]

        data = dict(part.get("data") or {})
        for src, dst in (
            ("title", "title"),
            ("kind", "kind"),
            ("status", "raw_status"),
            ("locations", "locations"),
            ("content", "content"),
            ("rawInput", "input"),
            ("raw_input", "input"),
            ("rawOutput", "output"),
            ("raw_output", "output"),
        ):
            if src in update and update[src] is not None:
                data[dst] = update[src]
        if "tool_name" not in data or not str(data.get("tool_name") or "").strip():
            candidate_name = data.get("title") or data.get("kind")
            if isinstance(candidate_name, str) and candidate_name.strip():
                data["tool_name"] = candidate_name.strip()
        part["data"] = data

        if not str(part.get("content") or "").strip() and "output" not in data:
            summary = self._summarize_tool_content(data.get("content"))
            if summary:
                part["content"] = summary

        events.append(
            stream_safe_event_payload(
                {
                    "type": "part.updated",
                    "session_id": self.session_id,
                    "message_id": self.message_id,
                    "part": dict(part),
                }
            )
        )
        return events

    @staticmethod
    def _summarize_tool_content(items: Any) -> str:
        if not isinstance(items, list) or not items:
            return ""
        chunks: list[str] = []
        for item in items:
            if not isinstance(item, dict):
                continue
            item_type = str(item.get("type") or "")
            if item_type == "content":
                nested = item.get("content")
                if isinstance(nested, dict) and isinstance(nested.get("text"), str) and nested["text"].strip():
                    chunks.append(nested["text"].strip()[:500])
                elif isinstance(item.get("text"), str) and item["text"].strip():
                    chunks.append(item["text"].strip()[:500])
            elif item_type == "diff":
                path = str(item.get("path") or "").strip()
                chunks.append(f"diff: {path}" if path else "diff")
            elif item_type == "terminal":
                tid = str(item.get("terminalId") or item.get("terminal_id") or "").strip()
                chunks.append(f"terminal: {tid}" if tid else "terminal")
        return "\n".join(chunks[:4])

    def _create_part(self, part_type: str, *, status: str) -> str:
        part_id = str(uuid4())
        part: dict[str, Any] = {
            "id": part_id,
            "type": part_type,
            "status": status,
            "content": "",
            "sequence": self._next_sequence(),
            "data": {},
        }
        self._parts.append(part)
        self._parts_by_id[part_id] = part
        return part_id

    def _meta_event(self, key: str, value: Any) -> dict[str, Any]:
        return {
            "type": "acp.session_meta",
            "session_id": self.session_id,
            "message_id": self.message_id,
            "key": key,
            "value": value,
        }

    def finalize(self, status: str) -> tuple[str, list[dict[str, Any]]]:
        terminal = "completed" if status == "completed" else status
        final_parts: list[dict[str, Any]] = []
        text_chunks: list[str] = []
        for part in self._parts:
            copied = dict(part)
            if copied["status"] in {"pending", "streaming"}:
                copied["status"] = "interrupted" if terminal == "cancelled" else terminal
            if copied["type"] == "text" and copied.get("content"):
                text_chunks.append(str(copied["content"]))
            final_parts.append(copied)
        return "".join(text_chunks), final_parts
