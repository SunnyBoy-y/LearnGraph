"""Presentation and lifecycle rules for artifacts reserved before a tool runs."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, NamedTuple

from app.services import desktop_platform

if TYPE_CHECKING:
    from app.domain.models import MessagePartRecord


FILE_TOOLS = frozenset({"sandbox_publish_file", "desktop_publish_file"})
PLACEHOLDER_TOOLS = FILE_TOOLS | {"generate_image", "sandbox_publish_web_app", "sandbox_publish_image"}


class Placeholder(NamedTuple):
    part_type: str
    title: str
    data: dict[str, Any]


def pending_artifact(tool_name: str, inputs: dict) -> Placeholder | None:
    if tool_name == "generate_image":
        raw_prompt = inputs.get("prompt")
        prompt = " ".join(raw_prompt.split()) if isinstance(raw_prompt, str) else ""
        raw_title = inputs.get("title")
        title = " ".join(raw_title.split())[:120] if isinstance(raw_title, str) else ""
        title = title or prompt[:80] or "正在创建图片"
        return Placeholder("image", title, {
            "title": title, "alt": prompt[:240] or title, "prompt": prompt,
            "progress_mode": "indeterminate", "preview_revision": 0, "tool": tool_name,
            "aspect_ratio": "4 / 3",
        })
    if tool_name == "sandbox_publish_web_app":
        title = " ".join(str(inputs.get("title") or "交互式教学应用").split())[:120]
        return Placeholder("subapp_artifact", title, {
            "title": title, "phase": "publishing", "progress_mode": "indeterminate",
        })
    if tool_name == "sandbox_publish_image":
        title = " ".join(str(inputs.get("title") or "正在发布图片").split())[:120]
        return Placeholder("image", title, {
            "title": title, "alt": str(inputs.get("alt") or title)[:240], "tool": tool_name,
            "progress_mode": "indeterminate", "aspect_ratio": "4 / 3",
        })
    if tool_name not in FILE_TOOLS:
        return None
    title = " ".join(str(inputs.get("title") or inputs.get("path") or "发布文件").split())[:120]
    data = {"title": title, "kind": "file", "phase": "publishing", "progress_mode": "indeterminate"}
    if tool_name == "desktop_publish_file":
        data["runtime_mode"] = desktop_platform.runtime_mode()
    mode = inputs.get("display_mode")
    if isinstance(mode, str) and mode.strip().lower() in {"inline", "artifact"}:
        data["display_mode"] = mode.strip().lower()
    return Placeholder("sandbox_artifact", title, data)


def finalize_artifact(record: MessagePartRecord, result: dict, *, generated_image: bool) -> str:
    """Promote in place; consume only a matching artifact, before generic side effects."""
    artifact = result.get("artifact")
    if result.get("status") == "completed" and isinstance(artifact, dict):
        ready = (str(artifact.get("type") or "") == "image" if generated_image else
                 str(artifact.get("status") or "completed") in {"completed", "ready"})
        if ready:
            data = artifact.get("data") if isinstance(artifact.get("data"), dict) else {}
            fallback = "生成图片" if generated_image else "沙箱产物"
            record.status = "completed"
            record.content = str(data.get("title") or data.get("alt") or record.content or fallback)
            record.data = {
                **(record.data or {}), **data,
                **({} if generated_image else {"phase": "ready"}),
                "progress_mode": "completed",
            }
            result.pop("artifact", None)
            return "part.completed"

    message = result.get("error_message") or result.get("message")
    record.status = "failed"
    if generated_image:
        record.data = {
            **(record.data or {}), "progress_mode": "failed",
            "error_code": str(result.get("error_code") or result.get("reason") or "") or None,
            "error_message": str(message or "图片生成失败"),
        }
    else:
        record.data = {
            **(record.data or {}), "phase": "failed", "progress_mode": "failed",
            "error_message": str(message or result.get("reason") or "产物发布失败"),
        }
    return "part.failed"
