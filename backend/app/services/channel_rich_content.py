"""Safe answer snapshots and native text summaries, separate from delivery state."""
from __future__ import annotations

from copy import deepcopy
from hashlib import sha256
from math import isfinite

from sqlalchemy import select

from app.domain.models import Message, MessagePartRecord, MessageSubmission, MessageVersion


SNAPSHOT_PART_TYPE = "web_content"
QUOTE_ANCHOR_PART_TYPE = "quote_anchor"
INTERNAL_PART_TYPES = frozenset({SNAPSHOT_PART_TYPE, QUOTE_ANCHOR_PART_TYPE})
ANSWER_TYPES = frozenset({
    "text", "source_list", "image", "sticker", "attachment", "chart", "svg", "quiz",
    "ui", "widget", "component", "magic_card", "sandbox", "sandbox_artifact", "subapp_artifact",
})
# A history snapshot is not a saved authorization to run a host action.
_LIVE_KEYS = frozenset({
    "trusted_renderer", "trusted_renderer_eligible", "unlock_message", "subapp_session_id",
    "subapp_mode", "interaction_contract", "chat_session_id", "capability_token",
    "provider_trace", "encrypted_content",
})

_RICH_OUTPUTS = {
    "image": ("图片", ("file_id", "src", "url")),
    "svg": ("画布", ("nodes",)),
    "chart": ("图表", ("series", "points")),
    "quiz": ("题目", ("options",)),
    "ui": ("画布", ("rows", "nodes", "items", "blocks", "media", "image_items")),
    "widget": ("卡片", ("snapshot",)),
    "component": ("组件", ("props",)),
    "magic_card": ("画布", ("preview_html", "svg_markup", "bundle_id", "artifact_url")),
    "sandbox": ("产物", ("file_id", "preview_html", "svg_markup", "bundle_id", "source_code", "artifact_url")),
    "sandbox_artifact": ("文件", ("file_id", "preview_html", "svg_markup", "bundle_id")),
    "subapp_artifact": ("产物", ("file_id", "preview_html", "bundle_id", "source_code", "artifact_url")),
}


def _display_data(value):
    if isinstance(value, dict):
        return {key: _display_data(item) for key, item in value.items() if key not in _LIVE_KEYS}
    if isinstance(value, list):
        return [_display_data(item) for item in value]
    return deepcopy(value)


def display_parts(parts: list) -> list[dict]:
    """Allow only finished, user-visible output. Never archive tools or reasoning."""
    if not isinstance(parts, list):
        return []
    result = []
    for index, part in enumerate(parts):
        if not isinstance(part, dict) or not isinstance(part.get("type"), str) or part["type"] not in ANSWER_TYPES or part.get("status") != "completed":
            continue
        result.append({
            "id": str(part.get("id") or f"answer-{index}"),
            "type": part["type"], "status": "completed",
            "content": part.get("content") if isinstance(part.get("content"), str) else "",
            "sequence": part["sequence"] if isinstance(part.get("sequence"), (int, float))
                and not isinstance(part["sequence"], bool) and isfinite(part["sequence"]) else index,
            "data": _display_data(part.get("data")) if isinstance(part.get("data"), dict) else {},
        })
    return result


def rich_only_reply_text(parts: list) -> str:
    """A finished canvas is not an empty answer; never claim native delivery or execution."""
    labels = []
    for part in display_parts(parts):
        definition = _RICH_OUTPUTS.get(part["type"])
        if definition is None:
            continue
        data = part["data"]
        registry = data.get("artifact_registry")
        if (data.get("state") in ("removed", "failed", "error", "cancelled")
            or data.get("status") in ("failed", "error", "cancelled")
            or isinstance(registry, dict) and registry.get("suppressed") is True):
            continue
        if data.get("size_bytes") == 0 and not (data.get("preview_html") or data.get("svg_markup")):
            continue
        if part["type"] == "svg" and not data.get("view_box"):
            continue
        if part["type"] == "quiz":
            prompt, options = data.get("prompt"), data.get("options")
            if not isinstance(prompt, str) or not prompt.strip() or not isinstance(options, list) or not any(
                isinstance(option, str) and option.strip()
                or isinstance(option, dict) and isinstance(option.get("label"), str) and option["label"].strip()
                for option in options
            ):
                continue
        label, fields = definition
        if any(data.get(key) for key in fields) and label not in labels:
            labels.append(label)
    return f"已生成{'、'.join(labels)}，可在 LearnGraph 的渠道记录中查看完整内容。" if labels else ""


def source_parts(db, *, workspace_id: str, session_id: str | None, message_id: str | None,
                 message_version_id: str | None = None) -> list[dict]:
    if not session_id or not message_id:
        return []
    message = db.scalar(select(Message).where(
        Message.id == message_id, Message.session_id == session_id,
        Message.workspace_id == workspace_id, Message.role == "assistant",
    ))
    if message is None or (not message_version_id and message.status != "completed"):
        return []
    version = db.scalar(select(MessageVersion).where(
        MessageVersion.workspace_id == workspace_id, MessageVersion.message_id == message.id,
        MessageVersion.id == message_version_id if message_version_id else MessageVersion.version == message.version,
        MessageVersion.status == "completed",
    ))
    if message_version_id and version is None:
        return []
    current = not version or version.version == message.version
    parts = message.parts if current else []
    if not parts:
        records = list(db.scalars(select(MessagePartRecord).where(
            MessagePartRecord.workspace_id == workspace_id,
            MessagePartRecord.message_version_id == version.id,
        ).order_by(MessagePartRecord.ordinal))) if version else []
        parts = [{"id": p.id, "type": p.part_type, "status": p.status, "content": p.content,
            "sequence": p.ordinal, "data": p.data} for p in records]
    visible = display_parts(parts or [])
    if current and message.content and not any(p["type"] == "text" and p["content"].strip() for p in visible):
        visible.insert(0, {"id": f"{message.id}-text", "type": "text", "status": "completed",
            "content": message.content, "sequence": -1, "data": {}})
    return visible


def completed_reply_text(db, submission) -> str:
    """Read the submitted version, never substitute a later regeneration's text."""
    if not submission or submission.status != "completed":
        return ""
    message = db.scalar(select(Message).where(
        Message.id == submission.assistant_message_id, Message.workspace_id == submission.workspace_id,
        Message.session_id == submission.session_id, Message.role == "assistant",
    ))
    if message is None:
        return ""
    version = db.get(MessageVersion, submission.message_version_id)
    if version and (version.workspace_id != submission.workspace_id or version.message_id != message.id
        or version.status != "completed"):
        return ""
    if (message.content or "").strip() and (version is None or version.version == message.version):
        return message.content
    parts = source_parts(db, workspace_id=submission.workspace_id, session_id=submission.session_id,
        message_id=message.id, message_version_id=submission.message_version_id)
    text = "".join(part["content"] for part in parts if part["type"] == "text"
        and part["data"].get("kind") in (None, "", "final_answer", "answer_continuation"))
    return text.strip() or rich_only_reply_text(parts)


def legacy_source_parts(db, message) -> list[dict]:
    """Resolve only exact historical associations, never the latest answer in a session."""
    if message.direction != "outbound" or message.sender_role != "assistant":
        return []
    source_id = message.source_message_id
    version_id = None
    external_id = message.external_message_id or ""
    if (message.source_session_id and message.source_kind == "channel_chat"
        and external_id.startswith("im_outbound:")):
        inbound_id = external_id.removeprefix("im_outbound:")
        submission = db.scalar(select(MessageSubmission).where(
            MessageSubmission.workspace_id == message.workspace_id,
            MessageSubmission.session_id == message.source_session_id,
            MessageSubmission.idempotency_key_hash == sha256(f"im:{inbound_id}".encode()).hexdigest(),
            MessageSubmission.status == "completed",
        ))
        if submission:
            if source_id and source_id != submission.assistant_message_id:
                return []
            source_id, version_id = submission.assistant_message_id, submission.message_version_id
    return source_parts(db, workspace_id=message.workspace_id,
        session_id=message.source_session_id, message_id=source_id, message_version_id=version_id)
