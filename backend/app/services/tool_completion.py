"""Replayable tool completion updates for ordinary and retry generation paths."""
from __future__ import annotations

from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from app.domain.models import MessagePartRecord


def apply_tool_completion(
    tool_record: MessagePartRecord,
    step_record: MessagePartRecord,
    result_meta: dict[str, Any],
    tool_results: list[dict[str, Any]],
) -> None:
    tool_record.status = (
        "completed"
        if result_meta.get("status") == "completed"
        else "failed"
    )
    tool_record.content = (
        "工具调用完成"
        if tool_record.status == "completed"
        else "工具调用未完成"
    )
    tool_record.data = {
        **tool_record.data,
        "output": result_meta,
    }
    # A stop between tools must retain every
    # result already returned by this batch.
    step_record.data = {
        **step_record.data,
        "tool_results": list(tool_results),
    }
