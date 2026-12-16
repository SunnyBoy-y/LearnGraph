from __future__ import annotations

from dataclasses import dataclass
import json
import logging
import os
import re
import secrets
import threading
import time

import httpx

if __name__ == "__main__" and not __package__:
    # The isolated desktop listener starts from the user profile, outside the bundle.
    from pathlib import Path
    import sys

    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.core.errors import AppError

logger = logging.getLogger(__name__)


BASE = "https://open.feishu.cn/open-apis"
LARK_BASE = "https://open.larksuite.com/open-apis"
FEISHU_ACCOUNTS_URL = "https://accounts.feishu.cn"
LARK_ACCOUNTS_URL = "https://accounts.larksuite.com"
MAX_MESSAGE_FILE_BYTES = 30 * 1024 * 1024
WAITING_CARD_TEXT = "已收到，正在处理。完成后会更新这条消息。"
REGISTRATION_PATH = "/oauth/v1/app/registration"


def open_api_base(domain: str = "feishu") -> str:
    return LARK_BASE if domain == "lark" else BASE


def accounts_base(domain: str = "feishu") -> str:
    return LARK_ACCOUNTS_URL if domain == "lark" else FEISHU_ACCOUNTS_URL


def _tenant_token(
    client: httpx.Client,
    api_base: str,
    *,
    app_id: str | None = None,
    app_secret: str | None = None,
) -> str:
    resolved_app_id = (app_id if app_id is not None else os.environ["LEARNGRAPH_FEISHU_APP_ID"]).strip()
    resolved_app_secret = app_secret if app_secret is not None else os.environ["LEARNGRAPH_FEISHU_APP_SECRET"]
    token = client.post(f"{api_base}/auth/v3/tenant_access_token/internal", json={
        "app_id": resolved_app_id,
        "app_secret": resolved_app_secret,
    })
    credentials = _result(token)
    tenant_access_token = credentials.get("tenant_access_token")
    if not tenant_access_token:
        raise AppError(422, "feishu_auth_failed", "Feishu bot credentials were rejected")
    return str(tenant_access_token)


_MARKDOWN_HINT_RE = re.compile(
    r"(^#{1,6}\s|\*\*[^*\n]+\*\*|`[^`\n]+`|```|^[-*+]\s|^\d+\.\s|^>\s|\|.+\|)",
    re.MULTILINE,
)
MAX_FEISHU_TEXT_CHUNK = 3800


def _has_markdown(text: str) -> bool:
    return bool(_MARKDOWN_HINT_RE.search(text or ""))


def _chunk_feishu_text(text: str, limit: int = MAX_FEISHU_TEXT_CHUNK) -> list[str]:
    stripped = (text or "").strip()
    if not stripped:
        return []
    if len(stripped) <= limit:
        return [stripped]
    chunks: list[str] = []
    remaining = stripped
    while len(remaining) > limit:
        cut = remaining.rfind("\n\n", 0, limit)
        if cut < limit // 3:
            cut = remaining.rfind("\n", 0, limit)
        if cut < limit // 3:
            cut = remaining.rfind(" ", 0, limit)
        if cut < limit // 3:
            cut = limit
        piece = remaining[:cut].strip()
        if piece:
            chunks.append(piece)
        remaining = remaining[cut:].strip()
    if remaining:
        chunks.append(remaining)
    return chunks


def format_feishu_text(text: str) -> str:
    """Keep Feishu Markdown while converting LaTeX formulas outside code blocks into Unicode."""
    from app.services.im_wechat import format_latex_to_unicode

    cleaned = (text or "").strip()
    if not cleaned:
        return ""

    preserved: list[str] = []

    def _stash(match: re.Match[str]) -> str:
        token = f"\x00CODE{len(preserved)}\x00"
        preserved.append(match.group(0))
        return token

    stashed = re.sub(r"```[\s\S]*?```|`[^`\n]+`", _stash, cleaned)
    converted = format_latex_to_unicode(stashed)
    for idx, original in enumerate(preserved):
        converted = converted.replace(f"\x00CODE{idx}\x00", original)
    return converted.strip()


def _build_feishu_message_payload(text: str, *, force_card: bool = False) -> tuple[str, str]:
    if force_card or _has_markdown(text):
        card = {
            "config": {"wide_screen_mode": True},
            "elements": [{"tag": "markdown", "content": text}],
        }
        return "interactive", json.dumps(card, ensure_ascii=False)
    return "text", json.dumps({"text": text}, ensure_ascii=False)


def send_text(
    sender: str,
    text: str,
    nonce: str,
    *,
    app_id: str | None = None,
    app_secret: str | None = None,
    domain: str = "feishu",
    placeholder_id: str | None = None,
    receive_id_type: str = "open_id",
    reply_message_id: str | None = None,
    reply_in_thread: bool = False,
    force_card: bool = False,
) -> str:
    from app.services.im_receipts import record_text_receipt, start_text_delivery

    start_text_delivery("feishu", sender, nonce)
    api_base = open_api_base(domain)
    stripped = format_feishu_text(text)
    if not stripped:
        return nonce
    chunk_limit = MAX_FEISHU_TEXT_CHUNK - 16 if len(stripped) > MAX_FEISHU_TEXT_CHUNK else MAX_FEISHU_TEXT_CHUNK
    chunks = _chunk_feishu_text(stripped, limit=chunk_limit)
    if len(chunks) > 1:
        total = len(chunks)
        chunks = [f"[{idx + 1}/{total}]\n{chunk}" for idx, chunk in enumerate(chunks)]
    last_receipt = nonce
    start_idx = 0
    if placeholder_id and chunks:
        if update_card_message(
            placeholder_id,
            chunks[0],
            app_id=app_id,
            app_secret=app_secret,
            domain=domain,
            preformatted=True,
        ):
            last_receipt = placeholder_id
            record_text_receipt("feishu", sender, nonce, placeholder_id, chunks[0], replace_existing=True)
            start_idx = 1
            if start_idx >= len(chunks):
                return last_receipt
    try:
        with httpx.Client(timeout=10, follow_redirects=False) as client:
            tenant_token = _tenant_token(client, api_base, app_id=app_id, app_secret=app_secret)
            for idx in range(start_idx, len(chunks)):
                chunk = chunks[idx]
                msg_type, content = _build_feishu_message_payload(chunk, force_card=force_card)
                uuid = f"{nonce}-{idx}" if len(chunks) > 1 else nonce
                if reply_message_id:
                    reply = client.post(
                        f"{api_base}/im/v1/messages/{reply_message_id}/reply",
                        headers={"Authorization": f"Bearer {tenant_token}"},
                        json={
                            "msg_type": msg_type,
                            "uuid": uuid,
                            **({"reply_in_thread": True} if reply_in_thread else {}),
                            "content": content,
                        },
                    )
                else:
                    reply = client.post(
                        f"{api_base}/im/v1/messages",
                        params={"receive_id_type": receive_id_type},
                        headers={"Authorization": f"Bearer {tenant_token}"},
                        json={
                            "receive_id": sender,
                            "msg_type": msg_type,
                            "uuid": uuid,
                            "content": content,
                        },
                    )
                receipt = _result(reply).get("data", {}).get("message_id")
                if not isinstance(receipt, str) or not receipt.strip():
                    raise AppError(503, "feishu_receipt_unknown", "Feishu did not return a message receipt")
                last_receipt = receipt
                record_text_receipt("feishu", sender, nonce, receipt, chunk)
            return last_receipt
    except (httpx.TransportError, ValueError) as exc:
        raise AppError(503, "feishu_unavailable", "Feishu is unavailable") from exc


def build_waiting_card(action_value: dict | None = None) -> dict:
    card = {"config": {"wide_screen_mode": True},
            "elements": [{"tag": "markdown", "content": WAITING_CARD_TEXT}]}
    if action_value:
        card["elements"].extend([
            {"tag": "action", "actions": [{"tag": "button", "type": "default",
                "text": {"tag": "plain_text", "content": "停止回答"}, "value": action_value}]},
            {"tag": "note", "elements": [{"tag": "plain_text", "content": "也可发送“停止回答”。"}]},
        ])
    return card


def send_thinking_card(
    sender: str,
    nonce: str,
    *,
    app_id: str | None = None,
    app_secret: str | None = None,
    domain: str = "feishu",
    receive_id_type: str = "open_id",
    reply_message_id: str | None = None,
    reply_in_thread: bool = False,
    action_value: dict | None = None,
) -> str | None:
    api_base = open_api_base(domain)
    card = build_waiting_card(action_value)
    try:
        with httpx.Client(timeout=5, follow_redirects=False) as client:
            tenant_token = _tenant_token(client, api_base, app_id=app_id, app_secret=app_secret)
            if reply_message_id:
                reply = client.post(
                    f"{api_base}/im/v1/messages/{reply_message_id}/reply",
                    headers={"Authorization": f"Bearer {tenant_token}"},
                    json={
                        "msg_type": "interactive",
                        "uuid": f"thinking-{nonce}",
                        **({"reply_in_thread": True} if reply_in_thread else {}),
                        "content": json.dumps(card, ensure_ascii=False),
                    },
                )
            else:
                reply = client.post(
                    f"{api_base}/im/v1/messages",
                    params={"receive_id_type": receive_id_type},
                    headers={"Authorization": f"Bearer {tenant_token}"},
                    json={
                        "receive_id": sender,
                        "msg_type": "interactive",
                        "uuid": f"thinking-{nonce}",
                        "content": json.dumps(card, ensure_ascii=False),
                    },
                )
            data = _result(reply).get("data")
            mid = data.get("message_id") if isinstance(data, dict) else None
            return str(mid).strip() if isinstance(mid, str) and mid.strip() else None
    except Exception:
        return None


def update_card_message(
    message_id: str,
    text: str,
    *,
    app_id: str | None = None,
    app_secret: str | None = None,
    domain: str = "feishu",
    preformatted: bool = False,
) -> bool:
    api_base = open_api_base(domain)
    content_text = text if preformatted else format_feishu_text(text)
    card = {
        "config": {"wide_screen_mode": True},
        "elements": [{"tag": "markdown", "content": content_text}],
    }
    try:
        with httpx.Client(timeout=10, follow_redirects=False) as client:
            tenant_token = _tenant_token(client, api_base, app_id=app_id, app_secret=app_secret)
            resp = client.patch(
                f"{api_base}/im/v1/messages/{message_id}",
                headers={"Authorization": f"Bearer {tenant_token}"},
                json={"content": json.dumps(card, ensure_ascii=False)},
            )
            _result(resp)
            return True
    except Exception:
        return False


def send_image(
    sender: str,
    image_bytes: bytes,
    filename: str,
    nonce: str,
    *,
    app_id: str | None = None,
    app_secret: str | None = None,
    domain: str = "feishu",
    receive_id_type: str = "open_id",
) -> str:
    api_base = open_api_base(domain)
    try:
        with httpx.Client(timeout=30, follow_redirects=False) as client:
            tenant_token = _tenant_token(client, api_base, app_id=app_id, app_secret=app_secret)
            upload_resp = client.post(
                f"{api_base}/im/v1/images",
                headers={"Authorization": f"Bearer {tenant_token}"},
                data={"image_type": "message"},
                files={"image": (filename or "image.png", image_bytes, "image/png")},
            )
            image_key = _result(upload_resp).get("data", {}).get("image_key")
            if not image_key:
                raise AppError(503, "feishu_upload_failed", "Feishu did not return an image_key")
            reply = client.post(
                f"{api_base}/im/v1/messages",
                params={"receive_id_type": receive_id_type},
                headers={"Authorization": f"Bearer {tenant_token}"},
                json={
                    "receive_id": sender,
                    "msg_type": "image",
                    "uuid": nonce,
                    "content": json.dumps({"image_key": image_key}, ensure_ascii=False),
                },
            )
            receipt = _result(reply).get("data", {}).get("message_id")
            if not receipt:
                raise AppError(503, "feishu_receipt_unknown", "Feishu did not return a message receipt")
            return receipt
    except (httpx.TransportError, ValueError) as exc:
        raise AppError(503, "feishu_unavailable", "Feishu is unavailable") from exc


def _feishu_file_type(filename: str) -> str:
    ext = os.path.splitext(filename or "")[1].casefold()
    mapping = {
        ".opus": "opus",
        ".mp4": "mp4",
        ".pdf": "pdf",
        ".doc": "doc",
        ".xls": "xls",
        ".ppt": "ppt",
    }
    return mapping.get(ext, "stream")


def send_file(
    sender: str,
    file_bytes: bytes,
    filename: str,
    nonce: str,
    *,
    app_id: str | None = None,
    app_secret: str | None = None,
    domain: str = "feishu",
    mime_type: str = "application/octet-stream",
    receive_id_type: str = "open_id",
) -> str:
    api_base = open_api_base(domain)
    resolved_name = filename or "attachment.bin"
    if not file_bytes:
        raise AppError(422, "feishu_empty_file", "Feishu cannot upload an empty file")
    if len(file_bytes) > MAX_MESSAGE_FILE_BYTES:
        raise AppError(413, "feishu_file_too_large", "Feishu message attachments are limited to 30 MB")
    try:
        with httpx.Client(timeout=30, follow_redirects=False) as client:
            tenant_token = _tenant_token(client, api_base, app_id=app_id, app_secret=app_secret)
            upload_resp = client.post(
                f"{api_base}/im/v1/files",
                headers={"Authorization": f"Bearer {tenant_token}"},
                data={"file_type": _feishu_file_type(resolved_name), "file_name": resolved_name},
                files={"file": (resolved_name, file_bytes, mime_type)},
            )
            upload_data = _result(upload_resp).get("data")
            file_key = upload_data.get("file_key") if isinstance(upload_data, dict) else None
            if not isinstance(file_key, str) or not file_key.strip():
                raise AppError(503, "feishu_upload_failed", "Feishu did not return a file_key")
            reply = client.post(
                f"{api_base}/im/v1/messages",
                params={"receive_id_type": receive_id_type},
                headers={"Authorization": f"Bearer {tenant_token}"},
                json={
                    "receive_id": sender,
                    "msg_type": "file",
                    "uuid": nonce,
                    "content": json.dumps({"file_key": file_key}, ensure_ascii=False),
                },
            )
            send_data = _result(reply).get("data")
            receipt = send_data.get("message_id") if isinstance(send_data, dict) else None
            if not isinstance(receipt, str) or not receipt.strip():
                raise AppError(503, "feishu_receipt_unknown", "Feishu did not return a message receipt")
            return receipt
    except (httpx.TransportError, ValueError) as exc:
        raise AppError(503, "feishu_unavailable", "Feishu is unavailable") from exc


def send_audio(
    sender: str,
    audio_bytes: bytes,
    filename: str,
    nonce: str,
    *,
    duration_ms: int = 1000,
    app_id: str | None = None,
    app_secret: str | None = None,
    domain: str = "feishu",
    receive_id_type: str = "open_id",
) -> str:
    if not audio_bytes:
        raise AppError(422, "feishu_empty_file", "Feishu cannot upload an empty audio file")
    api_base = open_api_base(domain)
    resolved_name = filename or "reply.ogg"
    ext = os.path.splitext(resolved_name)[1].casefold()
    is_opus = ext in {".opus", ".ogg"}
    upload_bytes = audio_bytes
    if not is_opus and ext in {".wav", ".mp3", ".m4a", ".aac", ".flac", ".amr"}:
        try:
            from app.services.im_media import convert_audio_with_ffmpeg

            converted = convert_audio_with_ffmpeg(
                audio_bytes,
                src_ext=ext,
                dst_ext=".ogg",
                sample_rate=24_000,
                channels=1,
            )
            if converted:
                upload_bytes = converted
                resolved_name = f"{os.path.splitext(resolved_name)[0] or 'reply'}.ogg"
                is_opus = True
        except Exception:
            pass
    if len(upload_bytes) > MAX_MESSAGE_FILE_BYTES:
        raise AppError(413, "feishu_file_too_large", "Feishu message attachments are limited to 30 MB")
    try:
        with httpx.Client(timeout=30, follow_redirects=False) as client:
            tenant_token = _tenant_token(client, api_base, app_id=app_id, app_secret=app_secret)
            upload_data = {
                "file_type": "opus" if is_opus else "stream",
                "file_name": resolved_name,
            }
            if is_opus:
                upload_data["duration"] = str(max(100, int(duration_ms)))
            upload_resp = client.post(
                f"{api_base}/im/v1/files",
                headers={"Authorization": f"Bearer {tenant_token}"},
                data=upload_data,
                files={"file": (resolved_name, upload_bytes, "audio/ogg" if is_opus else "audio/wav")},
            )
            file_key = _result(upload_resp).get("data", {}).get("file_key")
            if not file_key:
                raise AppError(503, "feishu_upload_failed", "Feishu did not return a file_key")
            msg_type = "audio" if is_opus else "file"
            reply = client.post(
                f"{api_base}/im/v1/messages",
                params={"receive_id_type": receive_id_type},
                headers={"Authorization": f"Bearer {tenant_token}"},
                json={
                    "receive_id": sender,
                    "msg_type": msg_type,
                    "uuid": nonce,
                    "content": json.dumps({"file_key": file_key}, ensure_ascii=False),
                },
            )
            receipt = _result(reply).get("data", {}).get("message_id")
            if not receipt:
                raise AppError(503, "feishu_receipt_unknown", "Feishu did not return a message receipt")
            return receipt
    except (httpx.TransportError, ValueError) as exc:
        raise AppError(503, "feishu_unavailable", "Feishu is unavailable") from exc


def send_video(
    sender: str,
    video_bytes: bytes,
    filename: str,
    nonce: str,
    *,
    duration_ms: int | None = None,
    cover_image_bytes: bytes | None = None,
    app_id: str | None = None,
    app_secret: str | None = None,
    domain: str = "feishu",
    receive_id_type: str = "open_id",
) -> str:
    api_base = open_api_base(domain)
    resolved_name = filename or "video.mp4"
    if not video_bytes:
        raise AppError(422, "feishu_empty_file", "Feishu cannot upload an empty video")
    if len(video_bytes) > MAX_MESSAGE_FILE_BYTES:
        raise AppError(413, "feishu_file_too_large", "Feishu message attachments are limited to 30 MB")
    ext = os.path.splitext(resolved_name)[1].casefold()
    if ext and ext != ".mp4":
        return send_file(
            sender,
            video_bytes,
            resolved_name,
            nonce,
            app_id=app_id,
            app_secret=app_secret,
            domain=domain,
            mime_type="application/octet-stream",
        )
    cover_bytes = cover_image_bytes
    if cover_bytes is None:
        try:
            from app.services.im_media import extract_video_cover_with_ffmpeg

            cover_bytes = extract_video_cover_with_ffmpeg(video_bytes, src_ext=ext or ".mp4")
        except Exception:
            cover_bytes = None
    try:
        with httpx.Client(timeout=30, follow_redirects=False) as client:
            tenant_token = _tenant_token(client, api_base, app_id=app_id, app_secret=app_secret)
            upload_data = {
                "file_type": "mp4",
                "file_name": resolved_name,
            }
            if duration_ms is not None and int(duration_ms) > 0:
                upload_data["duration"] = str(int(duration_ms))
            upload_resp = client.post(
                f"{api_base}/im/v1/files",
                headers={"Authorization": f"Bearer {tenant_token}"},
                data=upload_data,
                files={"file": (resolved_name, video_bytes, "video/mp4")},
            )
            upload_body = _result(upload_resp).get("data")
            file_key = upload_body.get("file_key") if isinstance(upload_body, dict) else None
            if not isinstance(file_key, str) or not file_key.strip():
                raise AppError(503, "feishu_upload_failed", "Feishu did not return a file_key")
            content_payload: dict[str, str] = {"file_key": file_key}
            if cover_bytes:
                img_resp = client.post(
                    f"{api_base}/im/v1/images",
                    headers={"Authorization": f"Bearer {tenant_token}"},
                    data={"image_type": "message"},
                    files={"image": ("cover.jpg", cover_bytes, "image/jpeg")},
                )
                img_body = _result(img_resp).get("data")
                image_key = img_body.get("image_key") if isinstance(img_body, dict) else None
                if isinstance(image_key, str) and image_key.strip():
                    content_payload["image_key"] = image_key
            reply = client.post(
                f"{api_base}/im/v1/messages",
                params={"receive_id_type": receive_id_type},
                headers={"Authorization": f"Bearer {tenant_token}"},
                json={
                    "receive_id": sender,
                    "msg_type": "media",
                    "uuid": nonce,
                    "content": json.dumps(content_payload, ensure_ascii=False),
                },
            )
            send_data = _result(reply).get("data")
            receipt = send_data.get("message_id") if isinstance(send_data, dict) else None
            if not isinstance(receipt, str) or not receipt.strip():
                raise AppError(503, "feishu_receipt_unknown", "Feishu did not return a message receipt")
            return receipt
    except (httpx.TransportError, ValueError) as exc:
        raise AppError(503, "feishu_unavailable", "Feishu is unavailable") from exc


def download_message_resource(
    message_id: str,
    file_key: str,
    resource_type: str,
    *,
    app_id: str | None = None,
    app_secret: str | None = None,
    domain: str = "feishu",
    max_bytes: int = 32 * 1024 * 1024,
) -> bytes:
    api_base = open_api_base(domain)
    try:
        with httpx.Client(timeout=30, follow_redirects=False) as client:
            tenant_token = _tenant_token(client, api_base, app_id=app_id, app_secret=app_secret)
            resp = client.get(
                f"{api_base}/im/v1/messages/{message_id}/resources/{file_key}",
                params={"type": resource_type},
                headers={"Authorization": f"Bearer {tenant_token}"},
            )
            if resp.status_code == 429 or resp.status_code >= 500:
                raise AppError(503, "feishu_unavailable", "Feishu resource download temporarily unavailable")
            if not resp.is_success:
                raise AppError(422, "feishu_resource_failed", "Feishu rejected resource download")
            if len(resp.content) > max_bytes:
                raise AppError(413, "im_attachment_too_large", "IM attachment exceeds size limit")
            return resp.content
    except AppError:
        raise
    except (httpx.TransportError, ValueError) as exc:
        raise AppError(503, "feishu_unavailable", "Feishu resource download failed") from exc


def _result(response: httpx.Response) -> dict:
    if response.status_code == 429 or response.status_code >= 500:
        raise AppError(503, "feishu_unavailable", "Feishu is temporarily unavailable")
    data = response.json()
    if not isinstance(data, dict):
        raise AppError(503, "feishu_unavailable", "Feishu returned an invalid response")
    if data.get("code") in (99991400, 230020):
        raise AppError(429, "feishu_throttled", "Feishu rate limit")
    if not response.is_success or data.get("code") != 0:
        raise AppError(422, "feishu_rejected", "Feishu rejected the request")
    return data


def parse_event(data) -> tuple[str, str, str] | None:
    event = data.event
    message, sender = event.message, event.sender
    if message.chat_type != "p2p" or message.message_type != "text" or sender.sender_type != "user" or not sender.sender_id:
        return None
    user, mid = sender.sender_id.open_id, message.message_id
    try:
        payload = json.loads(message.content)
    except (TypeError, ValueError):
        return None
    text = payload.get("text") if isinstance(payload, dict) else None
    if not isinstance(text, str) or not text.strip() or len(text) > 8000 or not user or len(user) > 192 or not mid or len(mid) > 128:
        return None
    return user, mid, text.strip()


def get_bot_open_id(app_id: str, app_secret: str, *, domain: str = "feishu") -> str | None:
    api_base = open_api_base(domain)
    try:
        with httpx.Client(timeout=5, follow_redirects=False) as client:
            tenant_token = _tenant_token(client, api_base, app_id=app_id, app_secret=app_secret)
            resp = client.get(
                f"{api_base}/bot/v3/info",
                headers={"Authorization": f"Bearer {tenant_token}"},
            )
            data = _result(resp)
            bot = data.get("bot") if isinstance(data, dict) else None
            if isinstance(bot, dict):
                oid = bot.get("open_id")
                if isinstance(oid, str) and oid.strip():
                    return oid.strip()
    except Exception:
        return None
    return None


def fetch_message_detail(
    message_id: str,
    *,
    app_id: str | None = None,
    app_secret: str | None = None,
    domain: str = "feishu",
) -> dict | None:
    """Fetch a historical Feishu message by message_id to resolve parent_id/root_id quotes."""
    mid = (message_id or "").strip()
    if not mid:
        return None
    api_base = open_api_base(domain)
    try:
        with httpx.Client(timeout=8, follow_redirects=False) as client:
            tenant_token = _tenant_token(client, api_base, app_id=app_id, app_secret=app_secret)
            resp = client.get(
                f"{api_base}/im/v1/messages/{mid}",
                headers={"Authorization": f"Bearer {tenant_token}"},
            )
            items = _result(resp).get("data", {}).get("items")
            if not isinstance(items, list) or not items:
                return None
            item = items[0] if isinstance(items[0], dict) else None
            if not item:
                return None
            mtype = str(item.get("msg_type") or "")
            body = item.get("body") if isinstance(item.get("body"), dict) else {}
            raw_content = str(body.get("content") or "")
            sender_obj = item.get("sender") if isinstance(item.get("sender"), dict) else {}
            sender_id = str(sender_obj.get("id") or "")
            text = ""
            media: list[dict] = []
            try:
                payload = json.loads(raw_content) if raw_content else {}
            except ValueError:
                payload = {}
            if isinstance(payload, dict):
                if mtype == "text":
                    text = str(payload.get("text") or "").strip()
                elif mtype == "image" and payload.get("image_key"):
                    ikey = str(payload["image_key"]).strip()
                    media.append({"kind": "image", "source": "feishu", "message_id": mid, "file_key": ikey, "resource_type": "image", "filename": f"{ikey}.png", "mime_type": "image/png"})
                elif mtype == "file" and payload.get("file_key"):
                    fkey = str(payload["file_key"]).strip()
                    fname = str(payload.get("file_name") or f"{fkey}.bin").strip()
                    media.append({"kind": "file", "source": "feishu", "message_id": mid, "file_key": fkey, "resource_type": "file", "filename": fname})
                elif mtype == "audio" and payload.get("file_key"):
                    fkey = str(payload["file_key"]).strip()
                    media.append({"kind": "audio", "source": "feishu", "message_id": mid, "file_key": fkey, "resource_type": "file", "filename": f"{fkey}.opus", "mime_type": "audio/ogg"})
                elif mtype == "media" and payload.get("file_key"):
                    fkey = str(payload["file_key"]).strip()
                    fname = str(payload.get("file_name") or f"{fkey}.mp4").strip()
                    media.append({"kind": "file", "source": "feishu", "message_id": mid, "file_key": fkey, "resource_type": "file", "filename": fname})
                elif mtype == "post":
                    title = str(payload.get("title") or "").strip()
                    if title:
                        text = title
                    for line in (payload.get("content") or []):
                        if not isinstance(line, list):
                            continue
                        for elem in line:
                            if isinstance(elem, dict) and elem.get("tag") == "text" and elem.get("text"):
                                text = f"{text}\n{elem['text']}".strip()
                elif mtype == "interactive":
                    text = str(payload.get("header", {}).get("title", {}).get("content") or "[交互卡片消息]").strip()
            return {"message_id": mid, "sender": sender_id, "chat_id": item.get("chat_id"),
                    "thread_id": item.get("thread_id") or item.get("root_id"), "text": text, "media": media}
    except Exception:
        return None


def _extract_feishu_mentions(message) -> tuple[list[dict], bool]:
    raw_mentions = getattr(message, "mentions", None) or []
    mentions: list[dict] = []
    for m in raw_mentions:
        key = str(getattr(m, "key", None) or "").strip()
        name = str(getattr(m, "name", None) or "").strip()
        id_obj = getattr(m, "id", None)
        open_id = str(getattr(id_obj, "open_id", None) or "").strip() if id_obj else ""
        if key or name or open_id:
            mentions.append({"key": key, "name": name, "open_id": open_id})
    return mentions, bool(mentions)


def _clean_feishu_mentions(text: str, mentions: list[dict], *, bot_open_id: str | None = None) -> tuple[str, bool]:
    cleaned = text
    bot_mentioned = False
    for m in mentions:
        key = m.get("key") or ""
        name = m.get("name") or ""
        open_id = m.get("open_id") or ""
        is_bot = bool(bot_open_id and open_id == bot_open_id)
        if is_bot:
            bot_mentioned = True
        if key:
            if is_bot:
                cleaned = cleaned.replace(key, "").strip()
            elif name:
                cleaned = cleaned.replace(key, f"@{name}")
    cleaned = re.sub(r"\s{2,}", " ", cleaned).strip()
    return cleaned, bot_mentioned


def parse_event_rich(data, *, bot_open_id: str | None = None) -> dict | None:
    """Parse p2p and group Feishu message events including text, image, file, audio, media, post, mentions, and quotes."""
    event = data.event
    message, sender = event.message, event.sender
    chat_type = getattr(message, "chat_type", None) or "p2p"
    if chat_type not in {"p2p", "group"} or sender.sender_type != "user" or not sender.sender_id:
        return None
    user, mid = sender.sender_id.open_id, message.message_id
    if not user or len(user) > 192 or not mid or len(mid) > 128:
        return None
    chat_id = str(getattr(message, "chat_id", None) or "").strip()
    parent_id = str(getattr(message, "parent_id", None) or "").strip()
    root_id = str(getattr(message, "root_id", None) or "").strip()
    mentions, has_mentions = _extract_feishu_mentions(message)
    try:
        payload = json.loads(message.content)
    except (TypeError, ValueError):
        return None
    if not isinstance(payload, dict):
        return None

    def _build_result(text_val: str, media_val: list[dict]) -> dict | None:
        cleaned_text, bot_mentioned = _clean_feishu_mentions(text_val, mentions, bot_open_id=bot_open_id)
        if chat_type == "group":
            # A reply without a mention must be verified against our delivery ledger during intake.
            if not bot_mentioned and not parent_id:
                return None
        if not cleaned_text and not media_val:
            return None
        return {
            "sender": user,
            "message_id": mid,
            "text": cleaned_text[:8000],
            "authored_text": cleaned_text[:8000] if mtype in {"text", "post"} else "",
            "media": [{**m, "authored_voice": True} if mtype == "audio" else m for m in media_val],
            "chat_type": chat_type,
            "chat_id": chat_id,
            "parent_id": parent_id,
            "root_id": root_id,
            "thread_id": str(getattr(message, "thread_id", None) or ""),
            "mentions": mentions,
            "bot_mentioned": bot_mentioned,
            "links": re.findall(r"https?://[^\s<>\"'\]）)]+", cleaned_text),
        }

    mtype = message.message_type
    if mtype == "text":
        text = payload.get("text")
        if not isinstance(text, str) or not text.strip():
            return None
        return _build_result(text.strip(), [])

    if mtype == "image":
        image_key = str(payload.get("image_key") or "").strip()
        if not image_key:
            return None
        return _build_result("", [{"kind": "image", "source": "feishu", "message_id": mid, "file_key": image_key, "resource_type": "image", "filename": f"{image_key}.png", "mime_type": "image/png"}])

    if mtype == "file":
        file_key = str(payload.get("file_key") or "").strip()
        if not file_key:
            return None
        filename = str(payload.get("file_name") or f"{file_key}.bin").strip()
        return _build_result("", [{"kind": "file", "source": "feishu", "message_id": mid, "file_key": file_key, "resource_type": "file", "filename": filename}])

    if mtype == "audio":
        file_key = str(payload.get("file_key") or "").strip()
        if not file_key:
            return None
        duration = payload.get("duration")
        return _build_result("", [{"kind": "audio", "source": "feishu", "message_id": mid, "file_key": file_key, "resource_type": "file", "filename": f"{file_key}.opus", "mime_type": "audio/ogg", "duration_ms": duration}])

    if mtype == "media":
        file_key = str(payload.get("file_key") or "").strip()
        if not file_key:
            return None
        filename = str(payload.get("file_name") or f"{file_key}.mp4").strip()
        return _build_result("", [{"kind": "file", "source": "feishu", "message_id": mid, "file_key": file_key, "resource_type": "file", "filename": filename}])

    if mtype == "post":
        texts: list[str] = []
        media: list[dict] = []
        title = payload.get("title")
        if isinstance(title, str) and title.strip():
            texts.append(title.strip())
        content = payload.get("content")
        if isinstance(content, list):
            for line in content:
                if not isinstance(line, list):
                    continue
                for elem in line:
                    if not isinstance(elem, dict):
                        continue
                    tag = elem.get("tag")
                    if tag == "text" and isinstance(elem.get("text"), str):
                        texts.append(elem["text"])
                    elif tag == "a" and isinstance(elem.get("text"), str):
                        href = elem.get("href") or ""
                        texts.append(f"{elem['text']} ({href})" if href else elem["text"])
                    elif tag == "at":
                        uname = str(elem.get("user_name") or elem.get("user_id") or "").strip()
                        uid = str(elem.get("user_id") or "").strip()
                        if uid and bot_open_id and uid == bot_open_id:
                            mentions.append({"key": "", "name": uname, "open_id": uid})
                        elif uname:
                            texts.append(f"@{uname}")
                    elif tag == "img" and elem.get("image_key"):
                        ikey = str(elem["image_key"]).strip()
                        media.append({"kind": "image", "source": "feishu", "message_id": mid, "file_key": ikey, "resource_type": "image", "filename": f"{ikey}.png", "mime_type": "image/png"})
                    elif tag == "media" and elem.get("file_key"):
                        fkey = str(elem["file_key"]).strip()
                        media.append({"kind": "file", "source": "feishu", "message_id": mid, "file_key": fkey, "resource_type": "file", "filename": f"{fkey}.mp4"})
                    elif tag == "emotion" and elem.get("emoji_type"):
                        texts.append(f"[表情: {elem['emoji_type']}]")
        joined = "\n".join(t for t in texts if t.strip()).strip()
        return _build_result(joined, media)

    if mtype == "sticker":
        file_key = str(payload.get("file_key") or "").strip()
        if not file_key:
            return None
        return _build_result("[表情]", [{"kind": "image", "source": "feishu", "message_id": mid, "file_key": file_key, "resource_type": "image", "filename": f"{file_key}.png", "mime_type": "image/png"}])

    if mtype == "share_chat" and payload.get("chat_id"):
        return _build_result(f"[分享群聊: {payload['chat_id']}]", [])

    if mtype == "share_user" and payload.get("user_id"):
        return _build_result(f"[分享联系人: {payload['user_id']}]", [])

    return None


def _post_registration(base_url: str, form_data: dict[str, str]) -> dict:
    action = form_data.get("action", "unknown")
    try:
        with httpx.Client(timeout=10, follow_redirects=False) as client:
            resp = client.post(
                f"{base_url}{REGISTRATION_PATH}",
                headers={"Content-Type": "application/x-www-form-urlencoded"},
                data=form_data,
            )
            if resp.status_code >= 500:
                logger.warning("Feishu registration %s failed with HTTP %s", action, resp.status_code)
                raise AppError(503, "feishu_unavailable", "Feishu registration service is unavailable")
            data = resp.json()
            if not isinstance(data, dict):
                logger.warning("Feishu registration %s returned non-dict JSON (HTTP %s)", action, resp.status_code)
                raise AppError(503, "feishu_unavailable", "Feishu returned invalid registration payload")
            if resp.status_code >= 400 and "error" not in data:
                logger.warning("Feishu registration %s failed with HTTP %s: %s", action, resp.status_code, data)
                raise AppError(503, "feishu_unavailable", "Feishu registration service rejected the request")
            return data
    except AppError:
        raise
    except (httpx.TransportError, ValueError) as exc:
        logger.warning("Feishu registration %s transport/parse error: %s", action, exc)
        raise AppError(503, "feishu_unavailable", "Unable to reach Feishu registration service") from exc


def get_app_owner_open_id(app_id: str, app_secret: str, *, domain: str = "feishu") -> str | None:
    api_base = open_api_base(domain)
    try:
        with httpx.Client(timeout=5, follow_redirects=False) as client:
            token_resp = client.post(
                f"{api_base}/auth/v3/tenant_access_token/internal",
                json={"app_id": app_id, "app_secret": app_secret},
            )
            token_data = token_resp.json()
            tenant_token = token_data.get("tenant_access_token") if isinstance(token_data, dict) else None
            if not tenant_token:
                return None
            app_resp = client.get(
                f"{api_base}/application/v6/applications/{app_id}",
                params={"user_id_type": "open_id"},
                headers={"Authorization": f"Bearer {tenant_token}"},
            )
            app_data = app_resp.json()
            if not isinstance(app_data, dict) or app_data.get("code") != 0:
                return None
            app_info = (app_data.get("data") or {}).get("app") or {}
            owner = app_info.get("owner") or {}
            owner_type = owner.get("owner_type") if owner.get("owner_type") is not None else owner.get("type")
            if owner_type == 2 and owner.get("owner_id"):
                return str(owner["owner_id"])
            creator = app_info.get("creator_id") or owner.get("owner_id")
            return str(creator) if creator else None
    except Exception:
        return None


@dataclass
class _FeishuQrSession:
    session_id: str
    user_id: str
    workspace_id: str
    device_code: str
    user_code: str
    qr_url: str
    domain: str
    domain_switched: bool
    interval: int
    expires_at: float


class FeishuQrRegistrationManager:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._sessions: dict[str, _FeishuQrSession] = {}

    def _prune_locked(self, now: float) -> None:
        expired = [sid for sid, sess in self._sessions.items() if sess.expires_at <= now]
        for sid in expired:
            del self._sessions[sid]

    def start(self, *, user_id: str, workspace_id: str, domain: str = "feishu") -> dict:
        resolved_domain = "lark" if domain == "lark" else "feishu"
        base_url = accounts_base(resolved_domain)
        init_res = _post_registration(base_url, {"action": "init"})
        if init_res.get("error"):
            desc = str(init_res.get("error_description") or init_res.get("error")).strip()
            logger.warning("Feishu QR init returned error: %s", desc)
            raise AppError(503, "feishu_qr_failed", desc or "Feishu QR initialization failed")
        methods = init_res.get("supported_auth_methods")
        if not isinstance(methods, list) or "client_secret" not in methods:
            logger.warning("Feishu QR init missing client_secret support: %s", methods)
            raise AppError(503, "feishu_qr_unsupported", "Feishu QR registration does not support client_secret")

        begin_res = _post_registration(
            base_url,
            {
                "action": "begin",
                "archetype": "PersonalAgent",
                "auth_method": "client_secret",
                "request_user_info": "open_id",
            },
        )
        if begin_res.get("error"):
            desc = str(begin_res.get("error_description") or begin_res.get("error")).strip()
            logger.warning("Feishu QR begin returned error: %s", desc)
            raise AppError(503, "feishu_qr_failed", desc or "Feishu QR registration begin failed")
        device_code = str(begin_res.get("device_code") or "").strip()
        qr_url = str(begin_res.get("verification_uri_complete") or "").strip()
        user_code = str(begin_res.get("user_code") or "").strip()
        if not device_code or not qr_url:
            logger.warning("Feishu QR begin returned incomplete payload: keys=%s", list(begin_res.keys()))
            raise AppError(503, "feishu_qr_failed", "Feishu did not return a valid registration QR code")

        raw_expire = begin_res.get("expires_in", begin_res.get("expire_in", 600))
        try:
            expires_in = max(60, min(3600, int(raw_expire)))
        except (TypeError, ValueError):
            expires_in = 600
        raw_interval = begin_res.get("interval", 5)
        try:
            interval = max(2, min(30, int(raw_interval)))
        except (TypeError, ValueError):
            interval = 5

        session_id = secrets.token_urlsafe(18)
        now = time.monotonic()
        session = _FeishuQrSession(
            session_id=session_id,
            user_id=user_id,
            workspace_id=workspace_id,
            device_code=device_code,
            user_code=user_code,
            qr_url=qr_url,
            domain=resolved_domain,
            domain_switched=False,
            interval=interval,
            expires_at=now + expires_in,
        )
        with self._lock:
            self._prune_locked(now)
            # Keep at most one active Feishu QR session per user/workspace.
            for existing_id in [
                sid
                for sid, sess in self._sessions.items()
                if sess.user_id == user_id and sess.workspace_id == workspace_id
            ]:
                del self._sessions[existing_id]
            self._sessions[session_id] = session

        return {
            "session_id": session_id,
            "qr_url": qr_url,
            "user_code": user_code,
            "expires_in": expires_in,
            "interval": interval,
        }

    def poll(self, session_id: str, *, user_id: str, workspace_id: str) -> dict:
        now = time.monotonic()
        with self._lock:
            self._prune_locked(now)
            session = self._sessions.get(session_id)
            if not session or session.user_id != user_id or session.workspace_id != workspace_id:
                return {"status": "expired"}
            device_code = session.device_code
            domain = session.domain
            domain_switched = session.domain_switched
            interval = session.interval

        poll_res = _post_registration(
            accounts_base(domain),
            {"action": "poll", "device_code": device_code},
        )
        user_info = poll_res.get("user_info") if isinstance(poll_res.get("user_info"), dict) else {}
        if not domain_switched and user_info.get("tenant_brand") == "lark":
            domain = "lark"
            with self._lock:
                if session_id in self._sessions:
                    self._sessions[session_id].domain = "lark"
                    self._sessions[session_id].domain_switched = True
            poll_res = _post_registration(
                accounts_base(domain),
                {"action": "poll", "device_code": device_code},
            )
            user_info = poll_res.get("user_info") if isinstance(poll_res.get("user_info"), dict) else {}

        client_id = str(poll_res.get("client_id") or "").strip()
        client_secret = str(poll_res.get("client_secret") or "").strip()
        if client_id and client_secret:
            open_id = str(user_info.get("open_id") or "").strip() or None
            if not open_id:
                open_id = get_app_owner_open_id(client_id, client_secret, domain=domain)
            return {
                "status": "confirmed",
                "app_id": client_id,
                "app_secret": client_secret,
                "domain": domain,
                "open_id": open_id,
            }

        error = str(poll_res.get("error") or "").strip()
        if not error or error == "authorization_pending":
            return {"status": "pending", "interval": interval}
        if error == "slow_down":
            new_interval = min(30, interval + 5)
            with self._lock:
                if session_id in self._sessions:
                    self._sessions[session_id].interval = new_interval
            return {"status": "pending", "interval": new_interval}
        if error == "access_denied":
            self.cancel(session_id, user_id=user_id, workspace_id=workspace_id)
            return {"status": "denied"}
        if error == "expired_token":
            self.cancel(session_id, user_id=user_id, workspace_id=workspace_id)
            return {"status": "expired"}

        self.cancel(session_id, user_id=user_id, workspace_id=workspace_id)
        desc = str(poll_res.get("error_description") or error).strip()
        return {"status": "error", "message": desc}

    def consume(self, session_id: str, *, user_id: str, workspace_id: str) -> None:
        self.cancel(session_id, user_id=user_id, workspace_id=workspace_id)

    def cancel(self, session_id: str, *, user_id: str, workspace_id: str) -> None:
        with self._lock:
            session = self._sessions.get(session_id)
            if session and session.user_id == user_id and session.workspace_id == workspace_id:
                del self._sessions[session_id]


feishu_qr_manager = FeishuQrRegistrationManager()


def run_listener(app_id: str, app_secret: str, *, domain: str = "feishu") -> None:
    from app.core.database import SessionLocal, retry_sqlite_locked
    from app.services.im_channels import intake
    import lark_oapi as lark

    connection = f"feishu:{app_id}"
    bot_open_id = get_bot_open_id(app_id, app_secret, domain=domain)

    def on_message(data):
        parsed = parse_event_rich(data, bot_open_id=bot_open_id)
        if parsed:
            reply_context = {
                "chat_type": parsed.get("chat_type") or "p2p",
                "chat_id": parsed.get("chat_id") or "",
                "parent_id": parsed.get("parent_id") or "",
                "root_id": parsed.get("root_id") or "",
                "thread_id": parsed.get("thread_id") or "",
                "message_id": parsed.get("message_id") or "",
                "mentions": parsed.get("mentions") or [],
                "verify_reply_parent": parsed.get("chat_type") == "group" and not parsed.get("bot_mentioned"),
            }
            feishu_ctx_json = json.dumps(reply_context, ensure_ascii=False)
            with SessionLocal() as db:
                retry_sqlite_locked(
                    db,
                    lambda: intake(
                        db,
                        connection,
                        parsed["sender"],
                        parsed["message_id"],
                        parsed["text"],
                        authored_text=parsed.get("authored_text", ""),
                        context_token=feishu_ctx_json,
                        media=parsed.get("media") or None,
                        ref_message_id=parsed.get("parent_id") or None,
                        immediate_commands=True,
                    ),
                    attempts=6,
                    base_delay_seconds=0.2,
                )
            return
        try:
            event = data.event
            message, sender = event.message, event.sender
            if (
                message.chat_type == "p2p"
                and sender.sender_type == "user"
                and sender.sender_id
                and sender.sender_id.open_id
                and message.message_id
                and message.message_type not in {"text", "image", "file", "audio", "media", "post", "sticker"}
            ):
                send_text(
                    sender.sender_id.open_id,
                    "暂不支持该消息类型，目前支持文字、图片、文件和语音消息。",
                    f"unsupported-{message.message_id}",
                    app_id=app_id,
                    app_secret=app_secret,
                    domain=domain,
                )
        except Exception:
            pass

    def on_card_action(data):
        from app.core.config import get_settings
        from app.services.im_card_actions import execute_card_callback
        from lark_oapi.event.callback.model.p2_card_action_trigger import P2CardActionTriggerResponse

        result = execute_card_callback(SessionLocal, get_settings(), connection, data)
        return P2CardActionTriggerResponse(result)

    handler = (lark.EventDispatcherHandler.builder("", "")
               .register_p2_im_message_receive_v1(on_message)
               .register_p2_card_action_trigger(on_card_action).build())
    client_kwargs: dict = {"event_handler": handler, "log_level": lark.LogLevel.WARNING}
    if domain == "lark":
        client_kwargs["domain"] = lark.LARK_DOMAIN
    lark.ws.Client(app_id, app_secret, **client_kwargs).start()


def main(argv: list[str] | None = None) -> None:
    import argparse

    from app.core.config import get_settings
    from app.core.database import SessionLocal
    from app.domain.im_models import IMChannelConfig, IMChannelState
    from app.services.im_channels import decrypt_feishu_credentials, feishu_connection

    parser = argparse.ArgumentParser(description="LearnGraph Feishu WebSocket listener")
    parser.add_argument("--config-id", default=None, help="IMChannelConfig ID to listen for")
    args = parser.parse_args(argv)

    settings = get_settings()
    if not settings.durable_queue_enabled:
        raise SystemExit("Enable the durable queue before running the listener.")

    if args.config_id:
        with SessionLocal() as db:
            cfg = db.get(IMChannelConfig, args.config_id)
            if not cfg or cfg.provider != "feishu" or not cfg.enabled:
                raise SystemExit(f"Feishu config {args.config_id} is not active.")
            app_id = cfg.app_id
            app_secret, domain = decrypt_feishu_credentials(settings, cfg)
            state = db.get(IMChannelState, cfg.id)
            if state is not None and state.last_error is not None:
                state.last_error = None
                db.commit()
        try:
            run_listener(app_id, app_secret, domain=domain)
        except Exception as exc:
            with SessionLocal() as db:
                state = db.get(IMChannelState, args.config_id)
                if state is None:
                    state = IMChannelState(config_id=args.config_id)
                    db.add(state)
                state.last_error = f"飞书长连接异常：{str(exc)[:300]}"
                db.commit()
            raise
        return

    connection = feishu_connection()
    if not connection:
        raise SystemExit("Configure the Feishu bot and enable the durable queue before running the listener.")
    run_listener(connection.removeprefix("feishu:"), os.environ["LEARNGRAPH_FEISHU_APP_SECRET"])


if __name__ == "__main__":
    main()
