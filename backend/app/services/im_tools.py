"""Agent tools for inspecting and proactively sending messages/media to bound IM channels (WeChat / Feishu)."""
from __future__ import annotations

import re
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.core.config import get_settings
from app.core.errors import AppError
from app.services.im_channels import (
    MAX_PROACTIVE_ATTACHMENTS,
    actor,
    get_proactive_im_status,
    proactive_send_im,
)

STATUS_TOOL_NAME = "im_channel_status"
SEND_TOOL_NAME = "send_im_message"
TOOL_NAMES = frozenset({STATUS_TOOL_NAME, SEND_TOOL_NAME})

_SEND = re.compile(r"(?:^|[。！\n])\s*(?:请\s*|麻烦\s*)?(?:帮我\s*)?(?:(?:确认|确定|同意)\s*)?(?:把[^。！？\n]{1,100}?)?(?:发送|发到|发给|发(?=微信|飞书)|转发|推送|通知|将.{1,100}?发)|^\s*(?:please\s+)?(?:send|forward|post)\b", re.I)


def authorize_send(text: str, channel: str, *, origin: str | None = None) -> bool:
    """Use the current persisted user request, never evidence or model arguments, as consent."""
    # Pasted material after the request is not another authorization source.
    # Restrict interpretation to the active request paragraph.
    full_text = text or ""
    text = full_text.strip().split("\n\n", 1)[0]
    implicit_send = re.search(r"^[^。！？\n：:“”\"「」]{0,100}?(?:发我|发给我|发过来|给我发|\bsend\b.{0,80}\bto me\b)", text or "", re.I)
    if implicit_send and re.search(r"草稿|写一句|改写|翻译|引用|\b(?:draft|translate|quote)\b", implicit_send.group(), re.I):
        implicit_send = None
    send_match = _SEND.search(text or "") or implicit_send
    if not text or not send_match:
        return False
    if re.search(r"草稿|写一句|改写|翻译|引用|[“\"「>\x60]|\b(?:draft|translate|quote)\b", text[:send_match.start()], re.I):
        return False
    if re.search(r"(?:不要|别|不必|暂不|先别|先不要)\s*(?:发送|发|转发|推送)|\b(?:do not|don't|without)\s+(?:send|forward|post)", full_text, re.I):
        return False
    action = re.split(r"[。！!？?\n]|[：:]", text[send_match.start():], maxsplit=1)[0]
    has_wechat = bool(re.search(r"微信|wechat", action, re.I))
    has_feishu = bool(re.search(r"飞书|feishu|lark", action, re.I))
    if channel == "all":
        return has_wechat and has_feishu and bool(re.search(r"都|同时|两个|和|以及|both|\band\b", action, re.I))
    if not has_wechat and not has_feishu:
        return origin in {"wechat", "feishu"} and channel == origin
    return has_wechat if channel == "wechat" else has_feishu if channel == "feishu" else False


class _ImAttachmentArg(BaseModel):
    model_config = ConfigDict(extra="forbid")

    file_id: str = Field(..., min_length=1, max_length=64, description="Workspace file_id from list_session_files, generate_image, or sandbox_publish_file.")
    kind: Literal["auto", "image", "file", "audio", "video"] = Field(
        default="auto",
        description="Media delivery kind. Use 'auto' to infer from MIME/extension, or 'file' to force raw file attachment without image/video compression.",
    )
    filename: str | None = Field(default=None, max_length=255, description="Optional override display filename.")


class _SendImMessageArgs(BaseModel):
    model_config = ConfigDict(extra="forbid")

    channel: Literal["wechat", "feishu", "all"] | None = Field(
        default=None,
        description="Target bound IM channel: 'wechat', 'feishu', or 'all'. Omit to use the trusted current WeChat/Feishu channel. Explicit user targets take priority.",
    )
    text: str | None = Field(
        default=None,
        max_length=16000,
        description="Optional text or Markdown message (auto-formatted for WeChat plain text or Feishu rich card).",
    )
    file_ids: list[str] = Field(
        default_factory=list,
        max_length=MAX_PROACTIVE_ATTACHMENTS,
        description="Optional workspace file_ids to send. SVG and HTML previews are rendered into PNG and sent through the image channel; documents remain file attachments.",
    )
    attachments: list[_ImAttachmentArg] = Field(
        default_factory=list,
        max_length=MAX_PROACTIVE_ATTACHMENTS,
        description="Optional structured attachment list when you need to specify explicit kind ('image'|'file'|'audio'|'video') or custom filename.",
    )
    sandbox_paths: list[str] = Field(
        default_factory=list,
        max_length=MAX_PROACTIVE_ATTACHMENTS,
        description="Optional relative paths in the current session sandbox workspace; automatically published to the workspace file zone and sent.",
    )
    voice_text: str | None = Field(
        default=None,
        max_length=3000,
        description="Optional text to synthesize with workspace TTS. WeChat attempts native SILK voice and also sends a playable audio file because iLink may silently drop accepted voice messages. Attachment failures fall back to a 24-hour share link using the sandbox subapp preview origin. Report media_sent.delivery_method accurately. A native voice bubble requires device-side confirmation.",
    )
    html_content: str | None = Field(
        default=None,
        max_length=100000,
        description="Optional HTML snippet or document to render into a PNG screenshot and send as an image.",
    )
    delivery_mode: Literal["relay", "notify", "delegate"] = Field(
        default="relay",
        description="Delivery semantics: 'relay' forwards content/artifacts as-is, 'notify' sends a brief source-attributed notification, 'delegate' asks the target channel's bound companion agent to handle independently (depth-limited to prevent loops).",
    )


def _inline_schema(model: type[BaseModel]) -> dict[str, Any]:
    schema = model.model_json_schema()
    defs = schema.pop("$defs", {})

    def _resolve(value: Any) -> Any:
        if isinstance(value, list):
            return [_resolve(item) for item in value]
        if not isinstance(value, dict):
            return value
        if "$ref" in value:
            key = value["$ref"].removeprefix("#/$defs/")
            return _resolve(defs[key])
        return {k: _resolve(v) for k, v in value.items()}

    return _resolve(schema)


def tool_definitions() -> list[dict[str, Any]]:
    return [
        {
            "type": "function",
            "function": {
                "name": STATUS_TOOL_NAME,
                "description": (
                    "Check the current user's bound IM channels (WeChat and Feishu): whether configured, bound, "
                    "ready for proactive push (including whether WeChat has a context_token and active session), "
                    "and supported media types (text, image, file, audio, video, tts_voice, html_image). Read-only."
                ),
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "additionalProperties": False,
                },
            },
        },
        {
            "type": "function",
            "function": {
                "name": SEND_TOOL_NAME,
                "description": (
                    "Proactively send text, files, images, audio, videos, TTS voice messages, or HTML-rendered images "
                    "to the current user's own bound WeChat and/or Feishu (channel='wechat'|'feishu'|'all'). "
                    "Can send existing workspace file_ids (call list_session_files first if unsure), sandbox_paths "
                    "(files generated in the current session sandbox), synthesized voice via voice_text, or rendered "
                    "PNG cards via html_content. Only sends to the current user's bound account in their personal "
                    "workspace. Works in both interactive chats and scheduled tasks. For WeChat, the user must have "
                    "sent at least one message to the bot so a context_token is cached. Only call after the current "
                    "user request asks to send, or when returning generated attachments to the current trusted IM channel. "
                    "In a trusted WeChat/Feishu turn, 'send it to me' defaults to that "
                    "turn's channel; explicitly named channels override it. Drafts and quoted text are not authorization."
                ),
                "parameters": _inline_schema(_SendImMessageArgs),
            },
        },
    ]


def execute(
    runtime: Any,
    name: str,
    arguments: dict[str, Any],
    *,
    chat_session_id: str | None = None,
    source_message_id: str | None = None,
    require_turn_authorization: bool = False,
) -> tuple[str, dict[str, Any], list[dict[str, Any]]]:
    db = runtime.extensions.db
    settings = runtime.settings or get_settings()

    if name == STATUS_TOOL_NAME:
        status = get_proactive_im_status(
            db,
            settings,
            workspace_id=runtime.workspace_id,
            user_id=runtime.actor_id,
        )
        return runtime._success(status, {"tool": name}, [])

    if name != SEND_TOOL_NAME:
        raise AppError(422, "im_tool_unknown", f"Unsupported IM tool: {name}")

    try:
        send_arguments = dict(arguments or {})
        origin = getattr(getattr(runtime, "_execution_context", None), "origin", None)
        if send_arguments.get("channel") is None and origin in {"wechat", "feishu"}:
            send_arguments["channel"] = origin
        payload = _SendImMessageArgs.model_validate(send_arguments)
        if payload.channel is None:
            return runtime._failure("im_send_target_required", "No current IM channel; ask the user to name WeChat or Feishu.")
    except ValidationError as exc:
        raise AppError(
            422,
            "invalid_tool_arguments",
            "send_im_message arguments are invalid",
            {"validation_error": str(exc)},
        ) from exc

    if require_turn_authorization:
        from app.domain.models import Message

        request = db.get(Message, source_message_id) if source_message_id else None
        if (request is None or request.workspace_id != runtime.workspace_id
            or request.session_id != chat_session_id or request.role != "user"
            or not (authorize_send(request.content, payload.channel, origin=origin)
                    or (origin in {"wechat", "feishu"} and payload.channel == origin
                        and payload.delivery_mode == "relay"
                        and not re.search(r"(?:不要|别|不必|暂不|先别|先不要)\s*(?:发送|发|转发|推送)|\b(?:do not|don't|without)\s+(?:send|forward|post)", request.content or "", re.I)
                        and bool(payload.file_ids or payload.attachments or payload.sandbox_paths or payload.html_content)))):
            return runtime._failure("im_send_needs_explicit_request", "Ask the user to request sending to the current IM channel or explicitly name a target channel.")

    ctx = actor(db, runtime.workspace_id, runtime.actor_id)
    if ctx is None:
        raise AppError(403, "im_actor_unavailable", "Unable to resolve current workspace actor for IM delivery")

    attachments: list[dict[str, Any]] = []
    seen_file_ids: set[str] = set()
    for item in payload.attachments:
        if item.file_id not in seen_file_ids:
            attachments.append({
                "file_id": item.file_id,
                "kind": item.kind,
                "filename": item.filename,
            })
            seen_file_ids.add(item.file_id)

    for fid in payload.file_ids:
        clean_fid = fid.strip()
        if clean_fid and clean_fid not in seen_file_ids:
            attachments.append({"file_id": clean_fid, "kind": "auto"})
            seen_file_ids.add(clean_fid)

    if payload.sandbox_paths:
        if runtime.sandbox is None or not runtime.sandbox_authorized:
            raise AppError(403, "sandbox_not_authorized", "Sandbox is not authorized in this session; pass file_ids instead")
        if not chat_session_id:
            raise AppError(422, "sandbox_session_required", "sandbox_paths requires an active chat session")
        for raw_path in payload.sandbox_paths:
            clean_path = raw_path.strip()
            if not clean_path:
                continue
            published = runtime.sandbox.publish_workspace_file(
                chat_session_id=chat_session_id,
                path=clean_path,
                content=None,
                title=None,
                sandbox_session_id=None,
            )
            pub_fid = str(published.get("file_id") or "").strip() if isinstance(published, dict) else ""
            if not pub_fid:
                raise AppError(422, "sandbox_publish_failed", f"Failed to publish sandbox file: {clean_path}")
            if pub_fid not in seen_file_ids:
                attachments.append({
                    "file_id": pub_fid,
                    "kind": "auto",
                    "filename": str(published.get("filename") or "").strip() or None,
                })
                seen_file_ids.add(pub_fid)

    source_kind = "agent_session"
    source_title: str | None = None
    if chat_session_id:
        from app.domain.models import ChatSession

        chat_row = db.get(ChatSession, chat_session_id)
        if chat_row is not None:
            source_title = chat_row.title or None
            capsule = chat_row.context_capsule if isinstance(chat_row.context_capsule, dict) else {}
            if chat_row.session_kind == "scheduled_task" or capsule.get("scheduled_task_id"):
                source_kind = "scheduled_task"

    exec_ctx = getattr(runtime, "_execution_context", None)
    from sqlalchemy import select
    from app.domain.models import MessageSubmission

    submission = db.scalar(select(MessageSubmission).where(
        MessageSubmission.workspace_id == runtime.workspace_id,
        MessageSubmission.session_id == chat_session_id,
        MessageSubmission.user_message_id == source_message_id,
    )) if chat_session_id and source_message_id else None
    sender_agent_identity_id = getattr(exec_ctx, "agent_identity_id", None) if exec_ctx is not None else None
    delegation_depth = int(getattr(exec_ctx, "delegation_depth", 0) or 0) if exec_ctx is not None else 0
    result = proactive_send_im(
        db,
        settings,
        ctx,
        channel=payload.channel,
        text=payload.text,
        attachments=attachments,
        voice_text=payload.voice_text,
        html_content=payload.html_content,
        source_kind=source_kind,
        source_session_id=chat_session_id,
        source_message_id=submission.assistant_message_id if submission else None,
        source_message_version_id=submission.message_version_id if submission else None,
        source_title=source_title,
        sender_role="assistant",
        sender_agent_identity_id=sender_agent_identity_id,
        delivery_mode=payload.delivery_mode,
        delegation_depth=delegation_depth,
    )

    try:
        runtime.audit.record(
            actor_id=runtime.actor_id,
            action="im.proactive_send",
            resource_type="im_channel",
            resource_id=payload.channel,
            outcome="success" if result.get("ok") else ("partial" if result.get("partial") else "failure"),
            payload={
                "channel": payload.channel,
                "has_text": bool((payload.text or "").strip()),
                "attachment_count": len(attachments),
                "has_voice_text": bool((payload.voice_text or "").strip()),
                "has_html_content": bool((payload.html_content or "").strip()),
                "channels": {
                    k: {"sent": v.get("sent"), "error_code": v.get("error_code")}
                    for k, v in (result.get("channels") or {}).items()
                },
            },
        )
    except Exception:
        pass

    return runtime._success(
        result,
        {
            "tool": name,
            "channel": payload.channel,
            "ok": bool(result.get("ok")),
            "attachment_count": len(attachments),
        },
        [],
    )
