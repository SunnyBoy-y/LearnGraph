from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable
import logging
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import sessionmaker

from app.domain.acp_models import ACPAgentConfig, ACPSessionBinding
from app.domain.models import ChatSession, Message, utc_now
from app.services.acp.event_mapper import ACPTurnEventMapper
from app.services.acp.protocol import build_prompt_blocks
from app.services.acp.session_naming import (
    build_naming_context_block,
    detect_system_prompt_append_mode,
    should_inject_naming_instruction,
)
from app.services.session_titles import apply_session_title_fallback

logger = logging.getLogger(__name__)


async def run_acp_prompt_turn(
    *,
    conn: Any,
    session_factory: sessionmaker,
    workspace_id: str,
    chat_session_id: str,
    agent: ACPAgentConfig,
    external_session_id: str,
    content: str,
    context_blocks: list[dict[str, Any]] | None,
    cancel_fn: Callable[[], Awaitable[bool]],
) -> AsyncIterator[dict[str, Any]]:
    """Run one ACP prompt turn with short DB transactions and live SSE streaming."""

    applied_fallback_title = ""
    inject_naming = False
    with session_factory() as db:
        has_prior_user = (
            db.scalar(
                select(Message.id)
                .where(
                    Message.workspace_id == workspace_id,
                    Message.session_id == chat_session_id,
                    Message.role == "user",
                )
                .limit(1)
            )
            is not None
        )
        if not has_prior_user:
            chat_session = db.scalar(
                select(ChatSession).where(
                    ChatSession.workspace_id == workspace_id,
                    ChatSession.id == chat_session_id,
                )
            )
            if chat_session is not None:
                applied_fallback_title = apply_session_title_fallback(chat_session, content)
        user_msg = Message(
            workspace_id=workspace_id,
            session_id=chat_session_id,
            role="user",
            status="completed",
            content=content,
            parts=[
                {
                    "id": f"user-{utc_now().timestamp()}",
                    "type": "text",
                    "status": "completed",
                    "content": content,
                    "sequence": 0,
                    "data": {},
                }
            ],
            provider_trace={"transport": "acp", "agent_key": agent.agent_key},
        )
        db.add(user_msg)
        db.flush()
        if agent.inject_learngraph_mcp and (
            detect_system_prompt_append_mode(
                (getattr(conn, "initialize_result", None) or {}).get("agentCapabilities")
            )
            is None
        ):
            inject_naming = should_inject_naming_instruction(
                db,
                workspace_id,
                chat_session_id,
                content,
            )
        assistant_msg = Message(
            workspace_id=workspace_id,
            session_id=chat_session_id,
            parent_message_id=user_msg.id,
            role="assistant",
            status="streaming",
            content="",
            parts=[],
            provider_trace={
                "transport": "acp",
                "agent_id": agent.id,
                "agent_key": agent.agent_key,
                "external_session_id": external_session_id,
            },
        )
        db.add(assistant_msg)
        db.commit()
        assistant_msg_id = assistant_msg.id
        user_msg_id = user_msg.id

    queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
    conn.session_queues[external_session_id] = queue
    mapper = ACPTurnEventMapper(session_id=chat_session_id, message_id=assistant_msg_id)
    injected_parts: list[dict[str, Any]] = []

    started_event: dict[str, Any] = {
        "type": "message.started",
        "session_id": chat_session_id,
        "message_id": assistant_msg_id,
        "user_message_id": user_msg_id,
    }
    if applied_fallback_title:
        started_event["session_title"] = applied_fallback_title
    yield started_event

    effective_context_blocks = list(context_blocks or [])
    if inject_naming:
        effective_context_blocks.append(build_naming_context_block())

    prompt_task = asyncio.create_task(
        conn.connection.prompt(
            session_id=external_session_id,
            prompt=build_prompt_blocks(content, effective_context_blocks or None),
        )
    )

    final_status = "completed"
    stop_reason: str | None = None
    error_message: str | None = None

    def _consume_item(item: dict[str, Any]) -> list[dict[str, Any]]:
        if "__direct_event__" in item:
            event = item["__direct_event__"]
            if isinstance(event, dict) and event.get("type") == "part.updated":
                part = event.get("part")
                if isinstance(part, dict):
                    injected_parts.append(part)
            return [event] if isinstance(event, dict) else []
        return mapper.apply_notification(item)

    try:
        while not prompt_task.done() or not queue.empty():
            if not queue.empty():
                for event in _consume_item(queue.get_nowait()):
                    yield event
                continue
            get_task = asyncio.create_task(queue.get())
            done, _ = await asyncio.wait(
                {prompt_task, get_task},
                return_when=asyncio.FIRST_COMPLETED,
            )
            if get_task in done:
                for event in _consume_item(get_task.result()):
                    yield event
            else:
                get_task.cancel()
                try:
                    await get_task
                except asyncio.CancelledError:
                    pass

        result = await prompt_task
        if result is not None:
            raw_stop = (
                getattr(result, "stop_reason", None)
                if not isinstance(result, dict)
                else (result.get("stopReason") or result.get("stop_reason"))
            )
            stop_reason = str(raw_stop) if raw_stop else None
            if stop_reason == "cancelled":
                final_status = "cancelled"
    except asyncio.CancelledError:
        await cancel_fn()
        prompt_task.cancel()
        final_status = "cancelled"
        raise
    except Exception as exc:
        logger.exception("ACP session/prompt failed for session %s", chat_session_id)
        final_status = "failed"
        error_message = str(exc)
    finally:
        if conn.session_queues.get(external_session_id) is queue:
            conn.session_queues.pop(external_session_id, None)
        if not prompt_task.done():
            prompt_task.cancel()
        final_text, final_parts = mapper.finalize(final_status)
        if injected_parts:
            base_seq = len(final_parts)
            for idx, part in enumerate(injected_parts):
                final_parts.append({**part, "sequence": base_seq + idx})
        trace: dict[str, Any] = {
            "transport": "acp",
            "agent_id": agent.id,
            "agent_key": agent.agent_key,
            "external_session_id": external_session_id,
        }
        if stop_reason:
            trace["stop_reason"] = stop_reason
        if error_message:
            trace["last_error"] = {"message": error_message}
        with session_factory() as db:
            msg = db.get(Message, assistant_msg_id)
            if msg is not None:
                msg.status = final_status
                msg.content = final_text
                msg.parts = final_parts
                msg.provider_trace = trace
            binding = db.scalar(
                select(ACPSessionBinding).where(
                    ACPSessionBinding.workspace_id == workspace_id,
                    ACPSessionBinding.chat_session_id == chat_session_id,
                )
            )
            if binding is not None:
                merged_meta = {
                    **dict(conn.meta_buffers.get(external_session_id) or {}),
                    **mapper.meta_updates,
                }
                if "available_commands" in merged_meta:
                    binding.available_commands_json = merged_meta["available_commands"]
                if "usage" in merged_meta:
                    binding.usage_json = merged_meta["usage"]
                if "current_mode" in merged_meta:
                    binding.current_mode = merged_meta["current_mode"]
                if "current_model" in merged_meta:
                    binding.current_model = merged_meta["current_model"]
                if "models" in merged_meta:
                    binding.models_json = merged_meta["models"]
                if "config_options" in merged_meta:
                    binding.config_options_json = merged_meta["config_options"]
            db.commit()

    if final_status == "failed":
        yield {
            "type": "message.failed",
            "session_id": chat_session_id,
            "message_id": assistant_msg_id,
            "error": error_message or "ACP prompt failed",
        }
    elif final_status == "cancelled":
        yield {
            "type": "message.cancelled",
            "session_id": chat_session_id,
            "message_id": assistant_msg_id,
        }
    else:
        yield {
            "type": "message.completed",
            "session_id": chat_session_id,
            "message_id": assistant_msg_id,
            "status": "completed",
            "parts": final_parts,
            "provider_trace": trace,
        }
