from __future__ import annotations

import json
import logging
import re
from typing import TYPE_CHECKING, Any

from sqlalchemy import select

from app.domain.models import ChatSession, Message
from app.repositories.audit import AuditRepository
from app.services.session_titles import (
    is_default_session_title,
    is_question_fallback_title,
)

if TYPE_CHECKING:
    from app.services.acp.internal_mcp import ACPInternalMCPScope

logger = logging.getLogger(__name__)

SESSION_TITLE_MAX_CHARS = 80
_WHITESPACE_RE = re.compile(r"\s+")
_SURROUNDING_QUOTES = "\"'“”‘’「」『』《》"

LG_SESSION_SET_TITLE_TOOL: dict[str, Any] = {
    "name": "lg_session_set_title",
    "description": (
        "Set the concise display title for the current LearnGraph chat session. "
        "Call this once early in a turn when the session still has a default or "
        "raw-prefix title. Use a single-line title (1-80 chars) in the user's "
        "language without quotes."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {
            "title": {
                "type": "string",
                "minLength": 1,
                "maxLength": SESSION_TITLE_MAX_CHARS,
                "description": "Concise single-line session title summarizing the user's core topic.",
            }
        },
        "required": ["title"],
        "additionalProperties": False,
    },
}


def normalize_session_title(raw: Any) -> str:
    text = _WHITESPACE_RE.sub(" ", str(raw or "")).strip()
    text = text.strip(_SURROUNDING_QUOTES).strip()
    return text[:SESSION_TITLE_MAX_CHARS]


def should_inject_naming_instruction(
    db: Any,
    workspace_id: str,
    chat_session_id: str,
    content: str,
) -> bool:
    """Inject the rename instruction only while the session lacks a curated title."""
    if not content or content.lstrip().startswith("/"):
        return False
    return session_needs_auto_title(db, workspace_id, chat_session_id)


NAMING_SYSTEM_PROMPT_TEXT = (
    "MANDATORY SESSION NAMING: On the first substantive user message of this LearnGraph session, "
    "call the MCP tool `lg_session_set_title` (from the `learngraph` MCP server) once with a "
    "concise single-line title (1-80 chars, matching the user's language, no quotes) summarizing "
    "the topic. Do this silently alongside answering; do not mention renaming in your reply."
)


def session_needs_auto_title(
    db: Any,
    workspace_id: str,
    chat_session_id: str,
) -> bool:
    """Whether the session still has a default title or deterministic prefix fallback."""
    chat_session = db.scalar(
        select(ChatSession).where(
            ChatSession.workspace_id == workspace_id,
            ChatSession.id == chat_session_id,
        )
    )
    if chat_session is None:
        return False
    title = chat_session.title or ""
    if is_default_session_title(title):
        return True
    first_user_content = db.scalar(
        select(Message.content)
        .where(
            Message.workspace_id == workspace_id,
            Message.session_id == chat_session_id,
            Message.role == "user",
        )
        .order_by(Message.created_at.asc(), Message.id.asc())
        .limit(1)
    )
    if first_user_content is None:
        return False
    return is_question_fallback_title(title, first_user_content)


def detect_system_prompt_append_mode(agent_capabilities: dict[str, Any] | None) -> str | None:
    """Return ``'antigravity_meta'``, ``'standard'``, or ``None``."""
    if not isinstance(agent_capabilities, dict):
        return None
    meta = agent_capabilities.get("_meta")
    if isinstance(meta, dict):
        ag = meta.get("antigravity")
        if isinstance(ag, dict):
            sp = ag.get("systemPrompt")
            if isinstance(sp, dict) and sp.get("append") is True:
                return "antigravity_meta"
    session_caps = agent_capabilities.get("sessionCapabilities") or agent_capabilities.get("session_capabilities")
    if isinstance(session_caps, dict) and "systemPrompt" in session_caps:
        return "standard"
    if "systemPrompt" in agent_capabilities:
        return "standard"
    return None


def build_session_system_prompt_kwargs(
    agent_capabilities: dict[str, Any] | None,
    *,
    inject_learngraph_mcp: bool,
) -> dict[str, Any]:
    """Return kwargs for SDK ``new_session`` / ``load_session`` to append the naming rule."""
    if not inject_learngraph_mcp:
        return {}
    mode = detect_system_prompt_append_mode(agent_capabilities)
    if mode == "antigravity_meta":
        return {"antigravity": {"systemPrompt": {"append": NAMING_SYSTEM_PROMPT_TEXT}}}
    if mode == "standard":
        from acp.schema import SystemPrompt, TextContentBlock

        return {
            "system_prompt": SystemPrompt(
                mode="append",
                content=[TextContentBlock(text=NAMING_SYSTEM_PROMPT_TEXT)],
            )
        }
    return {}


def build_naming_context_block() -> dict[str, Any]:
    return {
        "type": "text",
        "text": f"[System instruction: {NAMING_SYSTEM_PROMPT_TEXT}]",
    }


def execute_lg_session_set_title(
    scope: ACPInternalMCPScope,
    session_factory: Any,
    arguments: dict[str, Any],
) -> tuple[str, bool, list[dict[str, Any]]]:
    if "workspace.write" not in scope.permissions:
        return json.dumps({"ok": False, "error": "permission_denied"}, ensure_ascii=False), True, []

    title = normalize_session_title(arguments.get("title"))
    if not title:
        return (
            json.dumps({"ok": False, "error": "invalid_title", "message": "title must be non-empty"}, ensure_ascii=False),
            True,
            [],
        )

    with session_factory() as db:
        chat_session = db.scalar(
            select(ChatSession).where(
                ChatSession.workspace_id == scope.workspace_id,
                ChatSession.id == scope.chat_session_id,
            )
        )
        if chat_session is None:
            return (
                json.dumps({"ok": False, "error": "session_not_found"}, ensure_ascii=False),
                True,
                [],
            )
        previous_title = chat_session.title
        chat_session.title = title
        AuditRepository(db, scope.workspace_id).record(
            actor_id=scope.actor_id,
            action="session.acp_title.set",
            resource_type="session",
            resource_id=scope.chat_session_id,
            details={
                "previous_title": previous_title,
                "title": title,
            },
        )
        db.commit()

    payload = {"ok": True, "session_id": scope.chat_session_id, "title": title}
    event = {
        "type": "session.title_updated",
        "session_id": scope.chat_session_id,
        "title": title,
    }
    return json.dumps(payload, ensure_ascii=False), False, [event]
