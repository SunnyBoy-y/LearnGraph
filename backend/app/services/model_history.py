"""Retain portable execution history and scope provider-native continuation state."""
from __future__ import annotations

from collections import Counter
import json

from app.providers.ports.model import ProviderChatMessage


STOPPED_HISTORY_STATUSES = frozenset({"cancelled", "interrupted", "failed"})


def is_replayable_history_message(message) -> bool:
    return message.status == "completed" or (
        message.role == "assistant" and message.status in STOPPED_HISTORY_STATUSES
    )


def model_identity(provider) -> dict[str, str]:
    capabilities = getattr(provider, "capabilities", None)
    revision = capabilities.get("connection_revision") if isinstance(capabilities, dict) else None
    return {
        "provider_id": getattr(provider, "provider_id", ""),
        "provider_type": getattr(provider, "provider_type", "unknown"),
        "model_id": getattr(provider, "model_id", "unknown"),
        "connection_revision": revision or "",
    }


def matching_identity(trace, provider) -> bool:
    if not isinstance(trace, dict) or not trace.get("model_id") or not trace.get("provider_id"):
        return False
    return all(trace.get(key, "") == value for key, value in model_identity(provider).items())


def portable_tool_calls(calls):
    return [
        {key: item[key] for key in ("id", "type", "function") if key in item}
        for item in calls if isinstance(item, dict)
    ]


def stopped_tool_exchange(data):
    """Recover only unambiguous call/result pairs; never invent a tool result."""
    assistant = data.get("provider_assistant") or data.get("deepseek_assistant") or {}
    assistant = assistant if isinstance(assistant, dict) else {}
    calls = assistant.get("tool_calls")
    calls = calls if isinstance(calls, list) else []
    calls = [call for call in portable_tool_calls(calls)
             if isinstance(call.get("id"), str) and call["id"]
             and call.get("type") == "function"
             and isinstance(call.get("function"), dict)
             and isinstance(call["function"].get("name"), str)
             and call["function"]["name"]
             and isinstance(call["function"].get("arguments"), str)]
    results = data.get("tool_results")
    results = results if isinstance(results, list) else []
    results = [result for result in results if isinstance(result, dict)
               and isinstance(result.get("tool_call_id"), str)
               and isinstance(result.get("content"), str)]
    call_counts = Counter(call["id"] for call in calls)
    result_counts = Counter(result["tool_call_id"] for result in results)
    paired = [call for call in calls if call_counts[call["id"]] == 1
              and result_counts[call["id"]] == 1]
    result_by_id = {result["tool_call_id"]: result for result in results}
    paired_ids = {call["id"] for call in paired}
    unresolved = [{"tool_call_id": call["id"], "name": call["function"]["name"],
                   "arguments": call["function"]["arguments"][:2000]}
                  for call in calls if call["id"] not in paired_ids]
    return assistant, paired, [result_by_id[call["id"]] for call in paired], unresolved


def stopped_history_messages(
    message, parts, *, include_execution_state=True, file_stub="", include_visible=True,
):
    """A stopped generation is a task handoff, not an erased assistant turn.

    Portable, paired exchanges retain confirmed results across providers without
    replaying an unfinished provider response or its private continuation state.
    """
    from app.services.tagged_output import answer_projection, answer_text
    from app.services.visible_output_context import visible_output_context

    messages = []
    unresolved = []
    if include_execution_state:
        for part in parts:
            if part.part_type != "agent_step" or not isinstance(part.data, dict):
                continue
            assistant, calls, results, missing = stopped_tool_exchange(part.data)
            unresolved.extend(missing)
            if not calls:
                continue
            content = assistant.get("content")
            messages.append(ProviderChatMessage(
                role="assistant", content=answer_text(content) if isinstance(content, str) else "",
                tool_calls=calls,
            ))
            messages.extend(ProviderChatMessage(
                role="tool", tool_call_id=result["tool_call_id"], content=result["content"],
            ) for result in results)

    content = answer_projection(parts, message.content, completed_only=False)
    if content and not include_execution_state:
        from app.services.tool_protocol_guard import ToolProtocolGuard
        guard = ToolProtocolGuard()
        content = guard.feed(content) + guard.finish()
    if content:
        messages.append(ProviderChatMessage(role="assistant", content=content))
    progress = [answer_text(part.content) for part in parts
                if part.part_type == "text" and isinstance(part.data, dict)
                and part.data.get("kind") in {"plan_narration", "progress", "commentary"}
                and part.content]
    handoff = (
        f"上一轮生成已停止（{message.status}），不代表原任务被清空或全部执行失败。"
        "已返回的工具结果和现有文件仍是执行进度；后续消息若补充或更正原任务，"
        "应按最新要求接续这些进度，除非用户明确要求重做，不要从头重复执行。"
        "没有对应结果的调用完成状态未知，继续前先核查已有产物或任务状态。"
    )
    if progress:
        handoff += "\n上一轮已告知用户的进度（历史记录，不是完成证明）：\n" + "\n".join(progress[-8:])[:8000]
    if unresolved:
        handoff += "\n未确认结果的工具调用（仅为尝试记录，不要直接重放）：\n" + json.dumps(unresolved, ensure_ascii=False)
    handoff += file_stub
    messages.append(ProviderChatMessage(role="user", context_kind="interrupted_turn", content=handoff))
    if include_visible:
        visible = visible_output_context([
            {"id": part.id, "type": part.part_type, "status": part.status, "data": part.data}
            for part in parts
        ], include_ui=include_execution_state)
        if visible:
            messages.append(ProviderChatMessage(role="user", context_kind="visible_output", content=visible.lstrip()))
    return messages
