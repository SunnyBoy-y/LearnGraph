from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import secrets
import threading
import time
from datetime import timedelta, timezone

from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.deps import WorkspaceContext
from app.core.config import Settings
from app.core.errors import AppError
from app.core.security import Principal
from app.domain.im_models import (
    IMBinding,
    IMBindingCode,
    IMChannelConfig,
    IMChannelState,
    IMInbound,
    IMMessageContext,
    IMOutbound,
    IMQuoteCache,
)
from app.domain.migration_models import MaintenanceLock
from app.domain.models import ChatSession, DurableJob, FileRecord, Message, MessageSubmission, User, Workspace, utc_now
from app.domain.schemas.chat import MessageCreateRequest, SessionCreateRequest
from app.services.authorization import AuthorizationService
from app.services.durable_queue import DurableQueue
from app.services import im_channel_task_adapter as task_adapter
from app.services.im_commands import is_deterministic_command, is_read_only_command, is_reply_stop_command, parse_task_command
from app.services.im_reply_control import IMReplyStopped, queue_stopped_card, raise_if_stopped
from app.services.im_receipts import send_text_with_quote_cache


logger = logging.getLogger(__name__)
_INBOUND_QUIET_WINDOW = timedelta(seconds=8)
_INBOUND_MAX_WINDOW = timedelta(seconds=20)
_INBOUND_MAX_FOLLOWERS = 10


def _can_batch_inbound(row: IMInbound) -> bool:
    return bool(row.text.strip() or (row.media_json or "").strip()) and not is_deterministic_command(task_adapter.authored(row))


def feishu_connection() -> str | None:
    app_id = os.environ.get("LEARNGRAPH_FEISHU_APP_ID", "").strip()
    return f"feishu:{app_id}" if app_id and len(app_id) <= 56 and os.environ.get("LEARNGRAPH_FEISHU_APP_SECRET") else None


def channel_config_for_user(
    db: Session,
    *,
    provider: str,
    user_id: str,
    workspace_id: str,
) -> IMChannelConfig | None:
    return db.scalar(select(IMChannelConfig).where(
        IMChannelConfig.provider == provider,
        IMChannelConfig.user_id == user_id,
        IMChannelConfig.workspace_id == workspace_id,
        IMChannelConfig.enabled.is_(True),
    ))


def feishu_config_for_user(db: Session, *, user_id: str, workspace_id: str) -> IMChannelConfig | None:
    return channel_config_for_user(db, provider="feishu", user_id=user_id, workspace_id=workspace_id)


def feishu_connection_for_user(db: Session, *, user_id: str, workspace_id: str) -> tuple[str | None, IMChannelConfig | None]:
    cfg = feishu_config_for_user(db, user_id=user_id, workspace_id=workspace_id)
    if cfg is not None:
        return f"feishu:{cfg.app_id}", cfg
    return feishu_connection(), None


def wechat_config_for_user(db: Session, *, user_id: str, workspace_id: str) -> IMChannelConfig | None:
    return channel_config_for_user(db, provider="wechat", user_id=user_id, workspace_id=workspace_id)


def wechat_connection_for_user(db: Session, *, user_id: str, workspace_id: str) -> tuple[str | None, IMChannelConfig | None]:
    cfg = wechat_config_for_user(db, user_id=user_id, workspace_id=workspace_id)
    if cfg is not None:
        return f"wechat:{cfg.app_id}", cfg
    return None, None


def decrypt_feishu_credentials(settings: Settings, cfg: IMChannelConfig) -> tuple[str, str]:
    secret, domain, _actions = decrypt_feishu_credentials_with_actions(settings, cfg)
    return secret, domain


def decrypt_feishu_credentials_with_actions(settings: Settings, cfg: IMChannelConfig) -> tuple[str, str, bool]:
    from app.services.provider_secrets import decrypt_secret_fields

    raw = decrypt_secret_fields(
        settings,
        ciphertext=cfg.secret_ciphertext,
        algorithm=cfg.secret_algorithm,
        key_provider=cfg.secret_key_provider,
        key_version=cfg.secret_key_version,
    )
    if raw.startswith("{"):
        try:
            payload = json.loads(raw)
            if isinstance(payload, dict) and isinstance(payload.get("app_secret"), str):
                domain = "lark" if payload.get("domain") == "lark" else "feishu"
                return payload["app_secret"], domain, payload.get("card_actions_enabled") is True
        except ValueError:
            pass
    return raw, "feishu", False


def decrypt_feishu_secret(settings: Settings, cfg: IMChannelConfig) -> str:
    app_secret, _domain = decrypt_feishu_credentials(settings, cfg)
    return app_secret


def encode_feishu_secret_payload(app_secret: str, domain: str = "feishu", *, card_actions_enabled: bool = False) -> str:
    if domain == "lark" or card_actions_enabled:
        payload = {"app_secret": app_secret, "domain": domain}
        if card_actions_enabled:
            payload["card_actions_enabled"] = True
        return json.dumps(payload, ensure_ascii=False)
    return app_secret


def encode_wechat_secret_payload(*, bot_token: str, base_url: str, ilink_user_id: str) -> str:
    return json.dumps(
        {
            "bot_token": bot_token,
            "base_url": base_url,
            "ilink_user_id": ilink_user_id,
        },
        ensure_ascii=False,
    )


def decrypt_wechat_credentials(settings: Settings, cfg: IMChannelConfig) -> tuple[str, str, str]:
    from app.services.im_wechat import DEFAULT_BASE_URL, normalize_base_url
    from app.services.provider_secrets import decrypt_secret_fields

    raw = decrypt_secret_fields(
        settings,
        ciphertext=cfg.secret_ciphertext,
        algorithm=cfg.secret_algorithm,
        key_provider=cfg.secret_key_provider,
        key_version=cfg.secret_key_version,
    )
    try:
        payload = json.loads(raw)
    except ValueError as exc:
        raise AppError(500, "wechat_config_corrupted", "WeChat credentials could not be decoded") from exc
    if not isinstance(payload, dict) or not isinstance(payload.get("bot_token"), str):
        raise AppError(500, "wechat_config_corrupted", "WeChat credentials are incomplete")
    bot_token = payload["bot_token"].strip()
    base_url = normalize_base_url(payload.get("base_url") or DEFAULT_BASE_URL)
    ilink_user_id = str(payload.get("ilink_user_id") or "").strip()
    return bot_token, base_url, ilink_user_id


def digest(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def issue_code(db: Session, ctx: WorkspaceContext, connection: str) -> str:
    code = secrets.token_urlsafe(18)
    db.execute(delete(IMBindingCode).where(IMBindingCode.expires_at <= utc_now()))
    db.execute(delete(IMBindingCode).where(IMBindingCode.connection == connection, IMBindingCode.user_id == ctx.principal.user_id))
    db.add(IMBindingCode(digest=digest(code), connection=connection, workspace_id=ctx.workspace_id,
                         user_id=ctx.principal.user_id, expires_at=utc_now() + timedelta(minutes=10)))
    db.commit()
    return code


def actor(db: Session, workspace_id: str, user_id: str) -> WorkspaceContext | None:
    workspace, user = db.get(Workspace, workspace_id), db.get(User, user_id)
    if (not workspace or not user or user.status != "active" or user.must_change_password
            or workspace.tenant_id != user.tenant_id or workspace.workspace_kind != "personal"
            or workspace.owner_user_id != user.id):
        return None
    principal = Principal(user.id, user.username, user.tenant_id, "im", user.display_name or user.username, user.is_system_admin)
    perms = AuthorizationService(db, principal).workspace_permissions(workspace)
    return WorkspaceContext(principal, workspace, perms) if {"workspace.read", "workspace.write"} <= perms else None


_FEISHU_PLACEHOLDERS: dict[str, tuple[str, float]] = {}
_PLACEHOLDER_TTL_SECONDS = 1800.0
_FEISHU_PLACEHOLDER_PREFIX = "feishu_placeholder:"


def _store_feishu_placeholder(row_id: str, message_id: str, *, db: Session | None = None,
                              action_token: str | None = None) -> None:
    now = time.monotonic()
    if len(_FEISHU_PLACEHOLDERS) >= 512:
        expired = [k for k, (_mid, ts) in _FEISHU_PLACEHOLDERS.items() if now - ts > _PLACEHOLDER_TTL_SECONDS]
        for k in expired:
            _FEISHU_PLACEHOLDERS.pop(k, None)
        if len(_FEISHU_PLACEHOLDERS) >= 512:
            _FEISHU_PLACEHOLDERS.pop(next(iter(_FEISHU_PLACEHOLDERS)), None)
    _FEISHU_PLACEHOLDERS[row_id] = (message_id, now)
    if db is not None:
        try:
            ctx_row = db.get(IMMessageContext, row_id)
            value = f"{_FEISHU_PLACEHOLDER_PREFIX}{message_id}"
            if ctx_row is None:
                db.add(IMMessageContext(inbound_id=row_id, context_token=value))
            elif ctx_row.context_token.lstrip().startswith("{"):
                envelope = json.loads(ctx_row.context_token)
                envelope["placeholder_id"] = message_id
                ctx_row.context_token = json.dumps(envelope)
            else:
                ctx_row.context_token = value
            if action_token:
                from app.services.im_card_actions import bind_card_message

                bind_card_message(db, row_id, action_token, message_id)
            try:
                with db.begin_nested():
                    inbound = db.get(IMInbound, row_id)
                    binding = db.get(IMBinding, inbound.binding_id) if inbound is not None else None
                    if (inbound is not None and binding is not None
                        and inbound.connection == binding.connection and inbound.workspace_id == binding.workspace_id):
                        from app.services.im_feishu import WAITING_CARD_TEXT

                        route = task_adapter.row_route(db, inbound, binding)
                        conv = task_adapter.conversation_for_route(db, binding, route)
                        cache_quote_message(db, connection=inbound.connection, message_id=message_id,
                            sender="assistant", text=WAITING_CARD_TEXT, chat_id=conv.id)
            except Exception:
                pass
            db.commit()
        except Exception:
            db.rollback()


def _pop_feishu_placeholder(row_id: str, *, db: Session | None = None) -> str | None:
    entry = _FEISHU_PLACEHOLDERS.pop(row_id, None)
    mid: str | None = None
    if entry:
        cached_mid, ts = entry
        if time.monotonic() - ts <= _PLACEHOLDER_TTL_SECONDS:
            mid = cached_mid
    if db is not None:
        try:
            ctx_row = db.get(IMMessageContext, row_id)
            if ctx_row and ctx_row.context_token.lstrip().startswith("{"):
                envelope = json.loads(ctx_row.context_token)
                stored = envelope.pop("placeholder_id", None)
                if stored:
                    mid = mid or stored
                    ctx_row.context_token = json.dumps(envelope)
                    db.commit()
            elif ctx_row and ctx_row.context_token.startswith(_FEISHU_PLACEHOLDER_PREFIX):
                db_mid = ctx_row.context_token[len(_FEISHU_PLACEHOLDER_PREFIX):].strip()
                if not mid and db_mid:
                    mid = db_mid
                db.delete(ctx_row)
                db.commit()
        except Exception:
            db.rollback()
    return mid


def _get_feishu_placeholder(row_id: str, *, db: Session) -> str | None:
    ctx_row = db.get(IMMessageContext, row_id)
    if ctx_row:
        raw = ctx_row.context_token
        if raw.startswith(_FEISHU_PLACEHOLDER_PREFIX):
            return raw[len(_FEISHU_PLACEHOLDER_PREFIX):].strip() or None
        if raw.lstrip().startswith("{"):
            try:
                stored = json.loads(raw).get("placeholder_id")
                if isinstance(stored, str) and stored.strip():
                    return stored.strip()
            except (ValueError, AttributeError):
                pass
    entry = _FEISHU_PLACEHOLDERS.get(row_id)
    if entry and time.monotonic() - entry[1] <= _PLACEHOLDER_TTL_SECONDS:
        return entry[0]
    return None


def _send_ephemeral_notice(
    db: Session,
    connection: str,
    sender: str,
    text: str,
    nonce: str,
    *,
    context_token: str | None = None,
) -> None:
    try:
        from app.core.config import get_settings

        settings = get_settings()
        if connection.startswith("wechat:"):
            app_id = connection.removeprefix("wechat:")
            cfg = db.scalar(
                select(IMChannelConfig).where(
                    IMChannelConfig.provider == "wechat",
                    IMChannelConfig.app_id == app_id,
                    IMChannelConfig.enabled.is_(True),
                )
            )
            if cfg is None:
                return
            state = db.get(IMChannelState, cfg.id)
            token = context_token or (state.context_token if state else "")
            if not token:
                return
            bot_token, base_url, _ = decrypt_wechat_credentials(settings, cfg)
            from app.services.im_wechat import send_text as send_wechat_text

            send_wechat_text(sender, text, nonce, bot_token=bot_token, base_url=base_url, context_token=token)
        elif connection.startswith("feishu:"):
            from app.services.im_feishu import send_text as send_feishu_text

            app_id = connection.removeprefix("feishu:")
            cfg = db.scalar(
                select(IMChannelConfig).where(
                    IMChannelConfig.provider == "feishu",
                    IMChannelConfig.app_id == app_id,
                    IMChannelConfig.enabled.is_(True),
                )
            )
            send_kwargs: dict[str, str] = {}
            if cfg is not None:
                app_secret, domain = decrypt_feishu_credentials(settings, cfg)
                send_kwargs = {"app_id": cfg.app_id, "app_secret": app_secret, "domain": domain}
            elif feishu_connection() != connection:
                return
            send_feishu_text(sender, text, nonce, **send_kwargs)
    except Exception:
        pass


_QUOTE_TEXT_TTL_DAYS = 30
_QUOTE_MEDIA_TTL_DAYS = 7


def cache_quote_message(
    db: Session,
    *,
    connection: str,
    message_id: str,
    sender: str,
    text: str,
    media: list[dict] | None = None,
    chat_id: str | None = None,
    create_only: bool = False,
) -> bool:
    if not connection or not message_id:
        return False
    now = utc_now()
    text_exp = now + timedelta(days=_QUOTE_TEXT_TTL_DAYS)
    media_exp = now + timedelta(days=_QUOTE_MEDIA_TTL_DAYS)
    media_json = json.dumps(media, ensure_ascii=False) if media else ""
    try:
        with db.begin_nested():
            existing = db.scalar(
                select(IMQuoteCache).where(
                    IMQuoteCache.connection == connection,
                    IMQuoteCache.message_id == message_id,
                )
            )
            if existing is not None:
                if create_only:
                    return False
                if existing.chat_id is not None and chat_id != existing.chat_id:
                    return False
                if existing.sender and sender and existing.sender != sender:
                    return False
                if existing.chat_id is None and chat_id:
                    if not text and not media_json:
                        return False
                    # Legacy unscoped data is not permission to adopt its old text or attachments.
                    existing.text, existing.media_json = "", ""
                existing.sender = sender or existing.sender
                existing.chat_id = chat_id or existing.chat_id
                if text:
                    existing.text = text[:8000]
                    existing.text_expires_at = text_exp
                if media_json:
                    existing.media_json = media_json
                    existing.media_expires_at = media_exp
            else:
                db.add(
                    IMQuoteCache(
                        connection=connection,
                        message_id=message_id,
                        sender=sender[:192],
                        chat_id=chat_id[:192] if chat_id else None,
                        text=(text or "")[:8000],
                        media_json=media_json,
                        text_expires_at=text_exp,
                        media_expires_at=media_exp,
                    )
                )
            db.flush()
        return True
    except Exception:
        return False


def restore_quote_from_cache(
    db: Session,
    *,
    connection: str,
    ref_message_id: str,
    scope_id: str | None = None,
) -> tuple[str, list[dict]]:
    if not connection or not ref_message_id:
        return "", []
    try:
        cached = db.scalar(
            select(IMQuoteCache).where(
                IMQuoteCache.connection == connection,
                IMQuoteCache.message_id == ref_message_id,
            )
        )
    except Exception:
        return "", []
    if cached is None or (scope_id is not None and cached.chat_id != scope_id):
        return "", []
    now = utc_now()
    q_text = ""
    t_exp = cached.text_expires_at.replace(tzinfo=timezone.utc) if cached.text_expires_at.tzinfo is None else cached.text_expires_at
    if t_exp > now and cached.text:
        q_text = cached.text
    q_media: list[dict] = []
    m_exp = cached.media_expires_at.replace(tzinfo=timezone.utc) if cached.media_expires_at.tzinfo is None else cached.media_expires_at
    if m_exp > now and cached.media_json:
        try:
            parsed = json.loads(cached.media_json)
            if isinstance(parsed, list):
                q_media = [m for m in parsed if isinstance(m, dict)]
        except ValueError:
            q_media = []
    return q_text, q_media


def _parse_feishu_reply_context(db: Session, row_id: str, fallback_sender: str) -> dict[str, str]:
    inbound = db.get(IMInbound, row_id)
    if not inbound:
        raise AppError(409, "channel_origin_missing", "无法确认原飞书会话。")
    msg_ctx = db.get(IMMessageContext, row_id)
    route = task_adapter.audience(inbound.connection, fallback_sender, inbound.message_id,
                                 msg_ctx.context_token if msg_ctx else None)
    return {k: route[k] for k in ("receive_id", "receive_id_type", "reply_message_id")}


def intake(
    db: Session,
    connection: str,
    sender: str,
    message_id: str,
    text: str,
    *,
    context_token: str | None = None,
    authored_text: str | None = None,
    media: list[dict] | None = None,
    ref_message_id: str | None = None,
    immediate_commands: bool = False,
) -> None:
    from app.services.im_media import detect_tts_request

    if db.scalar(select(IMInbound.id).where(IMInbound.connection == connection, IMInbound.message_id == message_id)):
        return
    binding = db.scalar(select(IMBinding).where(IMBinding.connection == connection, IMBinding.sender == sender))
    route = task_adapter.audience(connection, sender, message_id, context_token)
    group = route["receive_id_type"] == "chat_id"
    has_media = bool(media)
    if not text.strip() and not has_media:
        return
    own_text = (authored_text if authored_text is not None else ("" if "[引用" in text else text)).strip()
    command = own_text.split(maxsplit=1) if own_text else []
    is_bind = bool(command and command[0] == "/bind")
    if group and (is_bind or not binding):
        # Never bind an account in a shared room or drop an unbound group message into a DM.
        return
    if group:
        envelope = json.loads(context_token or "{}")
        envelope.pop("scope_thread_id", None)  # scope overrides may only come from our own receipts
        route = task_adapter.audience(connection, sender, message_id, json.dumps(envelope))
        if envelope.get("verify_reply_parent"):
            if not task_adapter.verify_group_parent(db, binding, route, envelope):
                return
        context_token = json.dumps(envelope, ensure_ascii=False)
        route = task_adapter.audience(connection, sender, message_id, context_token)
    if is_bind:
        bind_code = command[1].strip() if len(command) == 2 else ""
        if len(bind_code) != 24:
            _send_ephemeral_notice(
                db,
                connection,
                sender,
                "绑定码格式有误，请发送「/bind 绑定码」（可在 LearnGraph 网页端「设置 → 消息渠道」获取）。",
                f"bind-fmt-{message_id}",
                context_token=context_token,
            )
            return
        code = db.get(IMBindingCode, digest(bind_code))
        if not code or code.connection != connection:
            _send_ephemeral_notice(
                db,
                connection,
                sender,
                "绑定码无效或已过期，请在 LearnGraph 网页端重新生成绑定码。",
                f"bind-invalid-{message_id}",
                context_token=context_token,
            )
            return
        expires = code.expires_at
        if expires.tzinfo is None:
            expires = expires.replace(tzinfo=timezone.utc)
        if expires <= utc_now() or not actor(db, code.workspace_id, code.user_id):
            _send_ephemeral_notice(
                db,
                connection,
                sender,
                "绑定码已过期或账号不可用，请在 LearnGraph 网页端重新生成绑定码。",
                f"bind-expired-{message_id}",
                context_token=context_token,
            )
            return
        if binding and (binding.user_id != code.user_id or binding.workspace_id != code.workspace_id):
            _send_ephemeral_notice(
                db,
                connection,
                sender,
                "当前终端已绑定其他 LearnGraph 账号，如需更换请先在网页端解绑。",
                f"bind-conflict-{message_id}",
                context_token=context_token,
            )
            return
        if not binding and db.scalar(select(IMBinding.id).where(IMBinding.connection == connection, IMBinding.user_id == code.user_id)):
            _send_ephemeral_notice(
                db,
                connection,
                sender,
                "该 LearnGraph 账号已绑定其他终端，请先在网页端解绑后再试。",
                f"bind-occupied-{message_id}",
                context_token=context_token,
            )
            return
        consumed = db.execute(delete(IMBindingCode).where(IMBindingCode.digest == code.digest)).rowcount
        if not consumed:
            db.rollback()
            return
        if not binding:
            binding = IMBinding(connection=connection, sender=sender, workspace_id=code.workspace_id, user_id=code.user_id)
            db.add(binding)
    if not binding:
        _send_ephemeral_notice(
            db,
            connection,
            sender,
            "尚未绑定 LearnGraph 账号。请先在 LearnGraph 网页端「设置 → 工具与扩展 → 消息渠道」生成绑定码后发送「/bind 绑定码」给我。",
            f"unbound-{message_id}",
            context_token=context_token,
        )
        return
    conv = task_adapter.conversation_for_route(db, binding, route) if not is_bind else None
    tts_requested = False
    clean_text = "" if is_bind else text
    if not is_bind and text.strip():
        tts_requested, clean_text = detect_tts_request(text)
    merged_media: list[dict] = list(media) if isinstance(media, list) else []
    quoted_source = None
    if not is_bind and ref_message_id and not is_deterministic_command(own_text):
        q_text, q_media = restore_quote_from_cache(db, connection=connection, ref_message_id=ref_message_id, scope_id=conv.id)
        if not q_text and not q_media and connection.startswith("feishu:"):
            try:
                from app.core.config import get_settings
                from app.services.im_feishu import fetch_message_detail

                cfg = feishu_config_for_user(db, user_id=binding.user_id, workspace_id=binding.workspace_id)
                if cfg is not None and f"feishu:{cfg.app_id}" == connection:
                    app_secret, domain = decrypt_feishu_credentials(get_settings(), cfg)
                    detail = fetch_message_detail(ref_message_id, app_id=cfg.app_id, app_secret=app_secret, domain=domain)
                    # The message API is tenant-wide; a reference is not permission to read a different chat.
                    envelope = json.loads(context_token or "{}")
                    same_room = detail and detail.get("chat_id") and detail["chat_id"] == envelope.get("chat_id")
                    same_topic = not group or (detail and (detail.get("thread_id") or "") == route["thread_id"])
                    if same_room and same_topic:
                        q_text = detail.get("text") or ""
                        q_media = detail.get("media") or []
            except Exception:
                pass
        if q_text:
            from app.services.im_quote_context import source_for_quote

            quoted_source = source_for_quote(db, binding=binding, conversation=conv,
                native_id=ref_message_id, text=q_text)
        if q_text and "[引用消息:" not in clean_text:
            clean_text = f"[引用历史消息: {q_text[:1500]}]\n{clean_text}".strip()
        if q_media:
            existing_keys = {(m.get("file_key") or m.get("encrypt_query_param") or m.get("filename")) for m in merged_media}
            for qm in q_media:
                k = qm.get("file_key") or qm.get("encrypt_query_param") or qm.get("filename")
                if k not in existing_keys:
                    merged_media.append({**qm, "authored_voice": False})
    media_json = json.dumps(merged_media, ensure_ascii=False) if (not is_bind and merged_media) else ""
    if not is_bind:
        cache_quote_message(
            db,
            connection=connection,
            message_id=message_id,
            sender=sender,
            text=clean_text,
            media=merged_media,
            chat_id=conv.id,
        )
    try:
        db.flush()
        row = IMInbound(
            connection=connection,
            workspace_id=binding.workspace_id,
            message_id=message_id,
            binding_id=binding.id,
            text=clean_text,
            authored_text="" if is_bind else own_text,
            media_json=media_json,
            tts_requested=tts_requested,
        )
        db.add(row)
        db.flush()
        if context_token:
            db.add(IMMessageContext(inbound_id=row.id, context_token=context_token))
        if not is_bind:
            from app.services.channel_hub import record_inbound_channel_message
            from app.services.im_quote_context import inbound_quote_preview

            record_inbound_channel_message(
                db,
                binding=binding,
                conversation=conv,
                external_message_id=message_id,
                text=clean_text,
                media_parts=merged_media or None,
                reply_to_message_id=quoted_source.id if quoted_source else None,
                reply_to_preview=inbound_quote_preview(ref_message_id) if quoted_source else None,
            )
        if not is_bind and is_reply_stop_command(own_text):
            from app.core.config import get_settings

            _process_reply_stop(db, get_settings(), row)
            if immediate_commands:
                _run_immediate_command(db, None, row.id)
            return
        job = DurableQueue(db).enqueue(workspace_id=row.workspace_id, kind="im.process", payload={"id": row.id},
                                 dedupe_key=f"im.process:{row.id}", commit=False,
                                 available_at=row.created_at + _INBOUND_QUIET_WINDOW if _can_batch_inbound(row) else None)
        db.commit()
    except IntegrityError:
        db.rollback()
        if not db.scalar(select(IMInbound.id).where(IMInbound.connection == connection, IMInbound.message_id == message_id)):
            raise
        return
    if immediate_commands and not is_bind and not merged_media and is_deterministic_command(own_text):
        _run_immediate_command(db, job.id, row.id)


def _run_immediate_command(db: Session, job_id: str | None, row_id: str) -> None:
    """Run a local control through normal leases, delivery receipts and retry handling."""
    from app.core.config import get_settings
    from app.services.durable_queue import _execute_claimed_job

    queue = DurableQueue(db)
    settings = get_settings()
    if job_id is not None:
        job = queue.claim_next(job_id=job_id)
        if job is None:
            return  # Another worker already owns this command.
        _execute_claimed_job(queue, job, settings, None)
    row = db.get(IMInbound, row_id)
    if row is None:
        return
    send_job = db.scalar(select(DurableJob).where(
        DurableJob.kind == "im.send", DurableJob.dedupe_key == f"im.send:{row_id}",
        DurableJob.workspace_id == row.workspace_id,
    ))
    if send_job is not None:
        claimed = queue.claim_next(job_id=send_job.id)
        if claimed is not None:
            _execute_claimed_job(queue, claimed, settings, None)


def _target(db: Session, row: IMInbound) -> tuple[IMBinding, WorkspaceContext] | None:
    binding = db.get(IMBinding, row.binding_id, populate_existing=True)
    if not binding or binding.connection != row.connection or binding.workspace_id != row.workspace_id:
        return None
    if row.connection.startswith("wechat:"):
        expected_conn, cfg = wechat_connection_for_user(db, user_id=binding.user_id, workspace_id=binding.workspace_id)
        if not expected_conn or row.connection != expected_conn or cfg is None:
            return None
        state = db.get(IMChannelState, cfg.id)
        if state and state.session_expired:
            return None
    else:
        expected_conn, _ = feishu_connection_for_user(db, user_id=binding.user_id, workspace_id=binding.workspace_id)
        if not expected_conn or row.connection != expected_conn:
            return None
    ctx = actor(db, binding.workspace_id, binding.user_id)
    if not ctx:
        return None
    if db.scalar(select(MaintenanceLock.job_id).where(MaintenanceLock.workspace_id == row.workspace_id, MaintenanceLock.status == "active")):
        raise AppError(503, "workspace_maintenance", "Workspace writes are paused")
    if binding.session_id:
        chat = db.get(ChatSession, binding.session_id)
        if not chat or chat.status == "closed":
            binding.session_id = None
            db.flush()
        else:
            auth = AuthorizationService(db, ctx.principal)
            if not auth.can_access_resource(ctx.workspace, "session", chat.id, "write"):
                return None
            if any((chat.project_id, chat.goal_id, chat.graph_id, chat.parent_session_id)):
                binding.session_id = None
                db.flush()
    return binding, ctx


def _prepare_inbound_media(
    db: Session,
    settings: Settings,
    row: IMInbound,
    binding: IMBinding,
    ctx: WorkspaceContext,
) -> tuple[str, list[str]]:
    from app.services.im_feishu import download_message_resource
    from app.services.im_media import _is_silk_bytes, store_im_bytes, transcribe_im_audio
    from app.services.im_wechat import download_media as download_wechat_media

    raw_json = (row.media_json or "").strip()
    if not raw_json:
        return row.text, []
    try:
        items = json.loads(raw_json)
    except ValueError:
        return row.text, []
    if not isinstance(items, list) or not items:
        return row.text, []

    is_wechat = row.connection.startswith("wechat:")
    feishu_kwargs: dict[str, str] = {}
    wechat_kwargs: dict[str, str] = {}
    if is_wechat:
        cfg = wechat_config_for_user(db, user_id=binding.user_id, workspace_id=binding.workspace_id)
        if cfg is not None:
            bot_token, base_url, _ = decrypt_wechat_credentials(settings, cfg)
            wechat_kwargs = {"bot_token": bot_token, "base_url": base_url}
    else:
        cfg = feishu_config_for_user(db, user_id=binding.user_id, workspace_id=binding.workspace_id)
        if cfg is not None:
            app_secret, domain = decrypt_feishu_credentials(settings, cfg)
            feishu_kwargs = {"app_id": cfg.app_id, "app_secret": app_secret, "domain": domain}

    file_ids: list[str] = []
    resolved_ledger_files: list[dict] = []
    asr_transcripts: list[str] = []
    audio_notes: list[str] = []
    audio_asr_failed = False
    for idx, item in enumerate(items):
        if not isinstance(item, dict):
            continue
        kind = str(item.get("kind") or "file")
        filename = str(item.get("filename") or f"im_attachment_{idx}.bin")
        mime_type = str(item.get("mime_type") or "") or None
        raw_bytes = b""
        try:
            if item.get("source") == "wechat" or is_wechat:
                if wechat_kwargs:
                    raw_bytes = download_wechat_media(
                        item,
                        max_bytes=settings.max_upload_bytes,
                        **wechat_kwargs,
                    )
            else:
                msg_id = str(item.get("message_id") or row.message_id)
                file_key = str(item.get("file_key") or "")
                res_type = str(item.get("resource_type") or ("image" if kind == "image" else "file"))
                if file_key:
                    raw_bytes = download_message_resource(
                        msg_id,
                        file_key,
                        res_type,
                        max_bytes=settings.max_upload_bytes,
                        **feishu_kwargs,
                    )
        except Exception:
            if kind == "audio":
                if item.get("wechat_asr_text"):
                    asr_transcripts.append(str(item["wechat_asr_text"]).strip())
                else:
                    audio_asr_failed = True
            continue

        if not raw_bytes:
            if kind == "audio":
                if item.get("wechat_asr_text"):
                    asr_transcripts.append(str(item["wechat_asr_text"]).strip())
                else:
                    audio_asr_failed = True
            continue

        if kind == "audio" and _is_silk_bytes(raw_bytes):
            stem, ext = os.path.splitext(filename or "voice")
            if ext.casefold() != ".silk":
                filename = f"{stem or 'voice'}.silk"
            mime_type = "audio/silk"

        file_record = store_im_bytes(
            db,
            ctx,
            settings,
            filename=filename,
            content=raw_bytes,
            mime_type=mime_type,
            source=f"im:{'wechat' if is_wechat else 'feishu'}",
        )
        resolved_ledger_files.append({
            "kind": kind,
            "file_id": file_record.id,
            "filename": file_record.original_name,
            "mime_type": file_record.mime_type,
        })
        file_ids.append(file_record.id)
        if kind == "audio":
            try:
                transcript = transcribe_im_audio(
                    db,
                    ctx,
                    settings,
                    file_record=file_record,
                    raw_bytes=raw_bytes,
                    filename=file_record.original_name,
                    mime_type=file_record.mime_type,
                    idempotency_key=f"{row.id}:{idx}",
                    fallback_text=str(item.get("wechat_asr_text") or ""),
                )
            except Exception:
                logger.warning("Automatic IM transcription failed; preserving audio %s for Agent tools", file_record.id, exc_info=True)
                transcript = str(item.get("wechat_asr_text") or "").strip()
            audio_notes.append(
                f"音频附件 file_id={file_record.id}，文件名={file_record.original_name}；"
                + ("已有自动转写，需要重新识别时可调用 transcribe_audio。" if transcript
                   else "自动转写未成功，请使用 transcribe_audio 调用 ASR；需要时先转换音频格式。")
            )
            if transcript:
                asr_transcripts.append(transcript)
                if item.get("authored_voice") and transcript not in (row.authored_text or ""):
                    row.authored_text = "\n".join(t for t in (row.authored_text, transcript[:8000]) if t)[:8000]
            else:
                audio_asr_failed = True

    prompt_parts = [p for p in (row.text.strip(), *asr_transcripts, *audio_notes) if p]
    prompt_text = "\n".join(prompt_parts).strip()
    if resolved_ledger_files or asr_transcripts:
        from app.services.channel_hub import sync_inbound_message_parts

        sync_inbound_message_parts(
            db,
            binding=binding,
            conversation=task_adapter.conversation_for_route(db, binding, task_adapter.row_route(db, row, binding)),
            external_message_id=row.message_id,
            resolved_files=resolved_ledger_files,
            transcript_text="\n".join(asr_transcripts).strip() if asr_transcripts else None,
        )
    if not prompt_text and not file_ids and audio_asr_failed:
        raise AppError(422, "im_voice_transcription_failed", "语音识别失败，请重发文字消息，或在 LearnGraph 网页端检查语音转写配置。")
    if not prompt_text and file_ids:
        prompt_text = "请解析并结合我发送的文件内容进行解答。"
    return prompt_text, file_ids


def _extract_ui_image_media_and_sources(data: dict) -> tuple[list[dict], list[tuple[str, str]]]:
    """Extract resolved image files and traceable source links from StreamUI ui parts."""
    media_items: list[dict] = []
    source_links: list[tuple[str, str]] = []
    if not isinstance(data, dict) or data.get("state") == "removed":
        return media_items, source_links

    def _collect_media_obj(m: object, fallback_title: str = "") -> None:
        if not isinstance(m, dict):
            return
        file_id = m.get("file_id")
        title = str(m.get("title") or fallback_title or "图片").strip()
        source_url = str(m.get("source_url") or "").strip()
        if isinstance(file_id, str) and file_id:
            media_items.append({
                "kind": "image",
                "file_id": file_id,
            })
        if source_url.startswith(("http://", "https://")):
            source_links.append((title[:80], source_url))

    if data.get("component") == "image_block":
        block_title = str((data.get("props") or {}).get("title") or "")
        for item in data.get("image_items") or []:
            if isinstance(item, dict):
                _collect_media_obj(item.get("media"), str(item.get("title") or block_title))
        for m in data.get("media") or []:
            _collect_media_obj(m, block_title)
    elif data.get("component") == "document":
        for node in data.get("blocks") or []:
            if not isinstance(node, dict):
                continue
            if node.get("type") not in {"image", "image_group", "gallery", "image_block"}:
                continue
            node_title = str(node.get("label") or node.get("alt") or "")
            for item in node.get("image_items") or []:
                if isinstance(item, dict):
                    _collect_media_obj(item.get("media"), str(item.get("title") or node_title))
            for m in node.get("media") or []:
                _collect_media_obj(m, node_title)
    return media_items, source_links


def _collect_assistant_part_media_and_sources(
    db: Session, submission: MessageSubmission | None
) -> tuple[list[dict], list[tuple[str, str]]]:
    from app.domain.models import MessagePartRecord
    from app.services.im_media import infer_im_media_kind

    if not submission or not submission.message_version_id:
        return [], []
    parts = list(
        db.scalars(
            select(MessagePartRecord).where(
                MessagePartRecord.workspace_id == submission.workspace_id,
                MessagePartRecord.message_version_id == submission.message_version_id,
                MessagePartRecord.status == "completed",
            ).order_by(MessagePartRecord.ordinal)
        )
    )
    media: list[dict] = []
    source_links: list[tuple[str, str]] = []
    seen_files: set[str] = set()
    seen_sources: set[str] = set()
    for part in parts:
        data = part.data if isinstance(part.data, dict) else {}
        # Publication tools can return a durable file without creating a
        # separate visible artifact part. Never treat file reads as outputs.
        if part.part_type == "tool_call":
            output = data.get("output") or {}
            if data.get("tool_name") not in {"sandbox_publish_file", "sandbox_publish_image", "desktop_publish_file", "generate_image"} or not isinstance(output, dict):
                continue
            data = output.get("artifact") if isinstance(output.get("artifact"), dict) else output
            if isinstance(data.get("data"), dict):
                data = data["data"]
        if (data.get("state") in {"removed", "failed", "error", "cancelled"}
            or (data.get("artifact_registry") or {}).get("suppressed")):
            continue
        if part.part_type in {"ui", "chart", "svg", "magic_card", "sandbox", "component"}:
            from app.services.im_visuals import visual_html
            try:
                preview = visual_html(part.part_type, data)
                if preview:
                    media.append({"kind": "visual", "html": preview, "part_id": part.id})
            except (ValueError, KeyError, TypeError):
                media.append({"kind": "visual", "html": None, "part_id": part.id})
        if part.part_type == "ui":
            ui_media, ui_sources = _extract_ui_image_media_and_sources(data)
            for entry in ui_media:
                fid = entry.get("file_id")
                if isinstance(fid, str) and fid and fid not in seen_files:
                    seen_files.add(fid)
                    media.append(entry)
            for label, url in ui_sources:
                if url not in seen_sources:
                    seen_sources.add(url)
                    source_links.append((label, url))
            continue
        file_id = data.get("file_id")
        if not isinstance(file_id, str) or not file_id or file_id in seen_files:
            continue
        if part.part_type == "image":
            media.append({
                "kind": "image",
                "file_id": file_id,
                "filename": str(data.get("filename") or f"{file_id}.png"),
                "mime_type": str(data.get("mime_type") or "image/png"),
            })
        elif part.part_type in {"sandbox_artifact", "subapp_artifact", "attachment", "sandbox", "tool_call"}:
            filename = str(data.get("filename") or "")
            mime_type = str(data.get("mime_type") or "application/octet-stream")
            media.append({
                "kind": infer_im_media_kind(filename, mime_type),
                "file_id": file_id,
                "filename": filename,
                "mime_type": mime_type,
            })
        else:
            continue
        seen_files.add(file_id)
    return media, source_links


def _prepare_im_media(db, settings, ctx, media):
    """Resolve visual snapshots and rasterize vector/HTML files before queuing."""
    from pathlib import Path
    from app.services.files import FileService
    from app.services.im_media import store_im_bytes
    from app.services.im_visuals import render_visual_to_png

    files = FileService(db, ctx.workspace_id, ctx.principal.user_id, settings)
    for item in media:
        html = item.get("html") if item.get("kind") == "visual" else None
        filename = str(item.get("filename") or "preview")
        if item.get("kind") == "visual":
            if not html:
                raise AppError(422, "im_visual_invalid", "可视化内容无法渲染")
        else:
            record = files.content_record(item["file_id"])
            filename = str(item.get("filename") or record.original_name)
            mime = (record.mime_type or "").split(";", 1)[0].lower()
            ext = Path(record.original_name or filename).suffix.lower()
            # Explicit file attachments preserve source bytes; auto/image
            # delivery turns web/vector formats into an actual PNG image.
            if item.get("force_file") or not (mime in {"image/svg+xml", "text/html"} or ext in {".svg", ".html", ".htm"}):
                continue
            _, content = files.content(record.id)
            html = content.decode("utf-8-sig")
        png = render_visual_to_png(html)
        rec = store_im_bytes(db, ctx, settings, filename=f"{Path(filename).stem}.png",
                            content=png, mime_type="image/png", source="im:visual_preview")
        original = item.get("file_id")
        ordinal = item.get("_part_ordinal")
        item.clear()
        item.update(kind="image", file_id=rec.id, filename=rec.original_name, mime_type="image/png")
        if original:
            item["source_file_id"] = original
        if isinstance(ordinal, int):
            item["_part_ordinal"] = ordinal


def _collect_assistant_part_media(db: Session, submission: MessageSubmission | None) -> list[dict]:
    media, _ = _collect_assistant_part_media_and_sources(db, submission)
    return media


def _answer(
    db: Session,
    settings: Settings,
    row: IMInbound,
    binding: IMBinding,
    ctx: WorkspaceContext,
    *,
    prompt_text: str | None = None,
    file_ids: list[str] | None = None,
) -> str | None:
    from app.services.chat_service_factory import build_chat_service
    from app.domain.living_agent_models import AgentSelfState
    from app.services.experimental_features import living_agent_enabled
    from app.services.prompt_context import AgentExecutionContext

    key = f"im:{row.id}"
    service = build_chat_service(
        db,
        workspace_context=ctx,
        settings=settings,
        model_id=binding.preferred_model_id,
        provider_id=binding.preferred_provider_id,
        agent_mode=True,
        search_route="auto",
    )
    if not binding.session_id:
        channel_kind = "wechat" if row.connection.startswith("wechat:") else "feishu"
        setattr(service, "_active_im_channel", channel_kind)
        title = "微信 · 学习助手" if channel_kind == "wechat" else "飞书 · 学习助手"
        chat = service.create_session(
            SessionCreateRequest(
                title=title,
                session_kind="standalone",
                memory_enabled=False,
            ),
            idempotency_key=f"im-session:{binding.id}:{row.id}",
        )
        chat_row = db.get(ChatSession, chat.id)
        if chat_row is not None:
            capsule = dict(chat_row.context_capsule or {})
            capsule["im_channel"] = channel_kind
            capsule["im_binding_id"] = binding.id
            chat_row.context_capsule = capsule
        binding.session_id = chat.id
        db.commit()
    else:
        channel_kind = "wechat" if row.connection.startswith("wechat:") else "feishu"
        setattr(service, "_active_im_channel", channel_kind)
    session_id = binding.session_id
    bound_agent_id: str | None = None
    if binding.agent_identity_id and living_agent_enabled(db, row.workspace_id):
        agent_row = db.scalar(
            select(AgentSelfState).where(
                AgentSelfState.id == binding.agent_identity_id,
                AgentSelfState.workspace_id == row.workspace_id,
                AgentSelfState.user_id == binding.user_id,
                AgentSelfState.enabled.is_(True),
            )
        )
        if agent_row is not None:
            bound_agent_id = agent_row.id
    service.set_execution_context(
        AgentExecutionContext(
            user_id=binding.user_id,
            workspace_id=row.workspace_id,
            session_id=session_id,
            agent_identity_id=bound_agent_id,
            origin=channel_kind,  # type: ignore[arg-type]
            execution_mode="companion" if bound_agent_id else "assistant",
            channel_binding_id=binding.id,
        )
    )
    from app.services.channel_task_tools import bind_channel_task_tool
    bind_channel_task_tool(service, db, row, binding, text=task_adapter.authored(row), file_ids=file_ids or [])
    query = select(MessageSubmission).where(MessageSubmission.workspace_id == row.workspace_id,
                                            MessageSubmission.session_id == session_id, MessageSubmission.idempotency_key_hash == digest(key))
    submission = db.scalar(query)
    if not submission:
        from app.services.im_quote_context import quoted_context_for_inbound

        service._im_quote_context = quoted_context_for_inbound(db, row=row, binding=binding)
        content = (prompt_text if prompt_text is not None else row.text) or "请解析并解答我发送的内容。"
        model_prov = getattr(service, "model_provider", None)
        search_prov = getattr(service, "search_provider", None)
        web_search_ready = (
            getattr(model_prov, "search_route", "") == "model_native"
            or (search_prov is not None and getattr(search_prov, "available", True) is not False)
        )
        req_kwargs: dict = {
            "content": content,
            "file_ids": file_ids or [],
            "agent_mode": True,
            "web_search": web_search_ready,
            "search_route": "auto" if web_search_ready else "disabled",
        }
        if binding.preferred_model_id:
            req_kwargs["model_id"] = binding.preferred_model_id
        if binding.preferred_provider_id:
            req_kwargs["provider_id"] = binding.preferred_provider_id
        raise_if_stopped(db, row.id)
        stream = service.create_stream(
            session_id,
            MessageCreateRequest(**req_kwargs),
            idempotency_key=key,
        )
        try:
            for _ in stream:
                try:
                    raise_if_stopped(db, row.id)
                except IMReplyStopped:
                    current = db.scalar(query.execution_options(populate_existing=True))
                    if current is not None:
                        try:
                            service.cancel_message(session_id, current.assistant_message_id)
                        except AppError as exc:
                            if exc.code != "message_not_running":
                                raise
                    raise
        finally:
            close = getattr(stream, "close", None)
            if callable(close):
                close()
        submission = db.scalar(query.execution_options(populate_existing=True))
    if submission and submission.status == "cancelled":
        raise IMReplyStopped()
    if submission and submission.status == "completed":
        from app.services.channel_rich_content import completed_reply_text

        reply_text = completed_reply_text(db, submission)
        if reply_text.strip():
            if bound_agent_id:
                try:
                    from app.services.living_agent_runtime import record_living_agent_event

                    record_living_agent_event(
                        db,
                        workspace_id=row.workspace_id,
                        user_id=binding.user_id,
                        agent_identity_id=bound_agent_id,
                        event_type="im_message",
                        topic=(row.text or "").strip()[:80] or None,
                        detail={"channel": channel_kind},
                    )
                except Exception:
                    pass
            return reply_text
        if _collect_assistant_part_media(db, submission):
            return "已生成文件或图片。"
    if submission and submission.status in {"interrupted", "streaming"}:
        # Let the existing chat recovery job finish before we publish a result.
        return None
    return "这次没能生成答案。请在 LearnGraph 查看会话，或重新发送问题。"


def _build_outbound_media(
    db: Session,
    settings: Settings,
    row: IMInbound,
    binding: IMBinding,
    ctx: WorkspaceContext,
    text: str,
) -> tuple[str, list[dict]]:
    from app.services.im_media import extract_html_blocks, render_html_to_png, store_im_bytes, synthesize_tts_audio

    outbound_media: list[dict] = []
    image_source_links: list[tuple[str, str]] = []
    if binding.session_id:
        query = select(MessageSubmission).where(
            MessageSubmission.workspace_id == row.workspace_id,
            MessageSubmission.session_id == binding.session_id,
            MessageSubmission.idempotency_key_hash == digest(f"im:{row.id}"),
        )
        submission = db.scalar(query)
        part_media, image_source_links = _collect_assistant_part_media_and_sources(db, submission)
        sent_files: set[str] = set()
        if submission and part_media:
            from app.domain.im_models import ChannelConversation, ChannelMessage, ChannelMessagePart

            sent_parts = db.scalars(select(ChannelMessagePart).join(
                ChannelMessage, ChannelMessagePart.channel_message_id == ChannelMessage.id
            ).join(ChannelConversation, ChannelMessage.conversation_id == ChannelConversation.id).where(
                ChannelMessage.workspace_id == row.workspace_id,
                ChannelMessage.source_session_id == binding.session_id,
                ChannelMessage.source_message_id == submission.assistant_message_id,
                ChannelMessage.direction == "outbound",
                ChannelConversation.connection == binding.connection,
                ChannelConversation.external_conversation_id == binding.sender,
                ChannelMessagePart.delivery_status.in_(["accepted", "delivered"]),
            ))
            for sent in sent_parts:
                if sent.file_id:
                    sent_files.add(sent.file_id)
                if isinstance(sent.payload, dict) and sent.payload.get("source_file_id"):
                    sent_files.add(sent.payload["source_file_id"])
        for item in part_media:
            if item.get("file_id") in sent_files:
                continue
            try:
                _prepare_im_media(db, settings, ctx, [item])
                outbound_media.append(item)
            except Exception:
                logger.warning("IM answer media preparation failed", exc_info=True)
                text += "\n[图片或文件准备失败，请在 LearnGraph 网页端查看原始产物]"

    cleaned_text, html_blocks = extract_html_blocks(text)
    if image_source_links:
        source_lines = [
            f"- {label}: {url}" if label else f"- {url}"
            for label, url in image_source_links[:8]
            if url not in cleaned_text
        ]
        if source_lines:
            cleaned_text = f"{cleaned_text.rstrip()}\n\n图片来源：\n" + "\n".join(source_lines)
    html_render_ok: list[bool] = []
    for idx, html_block in enumerate(html_blocks):
        try:
            png_bytes = render_html_to_png(html_block)
            rec = store_im_bytes(
                db,
                ctx,
                settings,
                filename=f"html_preview_{idx + 1}.png",
                content=png_bytes,
                mime_type="image/png",
                source="im:html_preview",
            )
            outbound_media.append({
                "kind": "image",
                "file_id": rec.id,
                "filename": rec.original_name,
                "mime_type": "image/png",
            })
            html_render_ok.append(True)
        except Exception:
            html_render_ok.append(False)

    if html_render_ok and not all(html_render_ok):
        outcomes = iter(html_render_ok)
        cleaned_text = re.sub(
            r"\[HTML 内容已转为图片发送\]",
            lambda m: m.group(0) if next(outcomes, True) else "[HTML 渲染失败，请在 LearnGraph 网页端查看]",
            cleaned_text,
        )

    if row.tts_requested and cleaned_text:
        is_wechat = row.connection.startswith("wechat:")
        try:
            tts_result = synthesize_tts_audio(
                db,
                ctx,
                settings,
                text=cleaned_text,
                prefer_opus=not is_wechat,
                prefer_silk=False,
            )
        except AppError as exc:
            if exc.code != "wechat_voice_encoding_failed":
                raise
            return f"{cleaned_text}\n\n[原生语音未发送：{exc.message}]", outbound_media
        if tts_result is None:
            cleaned_text += "\n\n[语音未发送：语音合成服务不可用或未生成音频，请检查 TTS 配置]"
        if tts_result is not None:
            audio_bytes, audio_name, audio_mime, duration_ms = tts_result
            audio_rec = store_im_bytes(
                db,
                ctx,
                settings,
                filename=audio_name,
                content=audio_bytes,
                mime_type=audio_mime,
                source="im:tts",
            )
            outbound_media.append({
                "kind": "audio",
                "file_id": audio_rec.id,
                "filename": audio_rec.original_name,
                "mime_type": audio_rec.mime_type,
                "duration_ms": duration_ms,
            })

    return cleaned_text or text, outbound_media


_MODEL_LIST_RE = re.compile(
    r"^\s*(?:/models?|查看模型|有哪些模型|当前模型|模型列表)\s*$",
    re.IGNORECASE,
)
_MODEL_SWITCH_RE = re.compile(
    r"^\s*(?:/(?:model|switch)\s+|(?:切换(?:模型|到|为)?|换(?:成|用)?(?:模型)?|使用模型)\s*[:：]?\s*)(.+?)\s*$",
    re.IGNORECASE,
)


def _list_workspace_chat_models(db: Session, workspace_id: str) -> list[tuple[str, str, str]]:
    from app.domain.models import ProviderConfig
    from app.providers.catalog import MODEL_PROVIDER_TYPES
    from app.providers.factory import _pinned_model_rejection, _provider_priority_order
    from app.providers.model_catalog import unified_model_defaults

    providers = list(
        db.scalars(
            select(ProviderConfig)
            .where(
                ProviderConfig.workspace_id == workspace_id,
                ProviderConfig.enabled.is_(True),
                ProviderConfig.provider_type.in_(MODEL_PROVIDER_TYPES),
            )
            .order_by(*_provider_priority_order())
        )
    )
    candidates: list[tuple[str, str, str]] = []
    seen: set[tuple[str, str]] = set()
    for provider in providers:
        caps = dict(provider.capabilities or {})
        raw_ids: list[str] = []
        default_m = str(caps.get("default_model") or "").strip()
        if default_m:
            raw_ids.append(default_m)
        for m in caps.get("discovered_model_ids") or []:
            ms = str(m).strip()
            if ms:
                raw_ids.append(ms)
        models_map = caps.get("models")
        if isinstance(models_map, dict):
            for k in models_map:
                ks = str(k).strip()
                if ks:
                    raw_ids.append(ks)
        label = str(provider.display_name or provider.provider_type).strip()
        for mid in raw_ids:
            if (provider.id, mid) in seen:
                continue
            if _pinned_model_rejection(caps, mid) is not None:
                continue
            defaults = unified_model_defaults(mid, provider_type=provider.provider_type)
            if defaults.get("supports_text_output", True) is False:
                continue
            seen.add((provider.id, mid))
            candidates.append((provider.id, label, mid))
    return candidates


_HELP_RE = re.compile(
    r"^\s*(?:/help|帮助|指令|菜单|\?)\s*$",
    re.IGNORECASE,
)
_NEW_CHAT_RE = re.compile(
    r"^\s*(?:/new|/clear|新对话|开启新对话|清空上下文)\s*$",
    re.IGNORECASE,
)


def _handle_session_command(db: Session, binding: IMBinding, text: str) -> str | None:
    stripped = (text or "").strip()
    if not stripped:
        return None
    if _HELP_RE.match(stripped):
        return (
            "LearnGraph 学习助手指令说明：\n"
            "- 直接发送文字、图片、文档或语音即可开始学习问答\n"
            "- 「用语音回复」或「/tts 问题」：附带语音播报回复\n"
            "- 「/model」或「/model 模型名」：查看或切换当前对话模型\n"
            "- 「/new」或「新对话」：开启新对话并清空当前上下文\n"
            "- 「/help」：查看本帮助"
        )
    if _NEW_CHAT_RE.match(stripped):
        if binding.session_id:
            old_chat = db.get(ChatSession, binding.session_id)
            if old_chat and old_chat.title in {"微信 · 学习助手", "飞书 · 学习助手"}:
                stamp = utc_now().strftime("%m-%d %H:%M")
                old_chat.title = f"{old_chat.title}（{stamp}）"
        binding.session_id = None
        db.commit()
        return "已开启新对话，当前上下文已重置。请直接发送你的新问题。"
    return None


def _handle_model_command(db: Session, binding: IMBinding, text: str) -> str | None:
    stripped = (text or "").strip()
    if not stripped:
        return None
    if _MODEL_LIST_RE.match(stripped):
        candidates = _list_workspace_chat_models(db, binding.workspace_id)
        current = binding.preferred_model_id or "工作区默认模型"
        if not candidates:
            return f"当前模型：{current}\n工作区暂未配置可用的对话模型。"
        lines = [f"当前模型：{current}", "可用模型列表："]
        for _pid, pname, mid in candidates[:20]:
            mark = "（当前）" if binding.preferred_model_id == mid else ""
            lines.append(f"- {mid}（{pname}）{mark}")
        lines.append("发送「/model 模型名」或「切换模型 模型名」即可切换，发送「/model default」恢复默认。")
        return "\n".join(lines)

    match = _MODEL_SWITCH_RE.match(stripped)
    if not match:
        if stripped in {"恢复默认模型", "使用默认模型"}:
            binding.preferred_provider_id = None
            binding.preferred_model_id = None
            db.commit()
            return "已恢复使用工作区默认模型。"
        return None

    target = match.group(1).strip()
    target = re.sub(r"\s*模型\s*$", "", target).strip()
    if not target:
        return None
    if target.casefold() in {"default", "reset", "默认", "默认模型"}:
        binding.preferred_provider_id = None
        binding.preferred_model_id = None
        db.commit()
        return "已恢复使用工作区默认模型。"

    candidates = _list_workspace_chat_models(db, binding.workspace_id)
    if not candidates:
        return "工作区暂未配置可用的对话模型，请先在 LearnGraph 网页端启用模型 Provider。"

    needle = target.casefold()
    chosen = next((c for c in candidates if c[2].casefold() == needle), None)
    if chosen is None:
        chosen = next((c for c in candidates if needle in c[2].casefold() or needle in c[1].casefold()), None)
    if chosen is None:
        preview = "、".join(c[2] for c in candidates[:10])
        return f"未找到匹配的模型「{target}」。\n当前可用模型：{preview}"

    pid, pname, mid = chosen
    binding.preferred_provider_id = pid
    binding.preferred_model_id = mid
    db.commit()
    return f"已切换模型为：{mid}（{pname}）。后续消息将使用该模型回答。"


def _finish_stopped_reply(db: Session, row: IMInbound) -> bool:
    db.execute(update(IMInbound).where(IMInbound.id == row.id, IMInbound.status == "queued")
        .values(status="cancelled", text="", authored_text="", media_json="")
        .execution_options(synchronize_session=False))
    db.refresh(row)
    queue_stopped_card(db, row, phase="worker")
    db.commit()
    return True


def _queue_reply(db: Session, row: IMInbound, binding: IMBinding, conv, text: str,
                 outbound_media: list[dict], *, partial_guard=None) -> bool:
    db.flush()
    changed = db.execute(update(IMInbound).where(IMInbound.id == row.id, IMInbound.status == "queued")
        .values(status="processed", text="", authored_text="", media_json="")
        .execution_options(synchronize_session=False)).rowcount
    db.refresh(row)
    if not changed:
        return _finish_stopped_reply(db, row) if row.status == "cancelled" else True
    outbound_payload = {"partial_guard": partial_guard} if partial_guard else outbound_media
    db.add(IMOutbound(id=row.id, workspace_id=row.workspace_id, text=text,
        media_json=json.dumps(outbound_payload, ensure_ascii=False) if outbound_payload else ""))
    from app.services.channel_hub import create_outbound_channel_message

    submission = db.scalar(select(MessageSubmission).where(
        MessageSubmission.workspace_id == row.workspace_id,
        MessageSubmission.session_id == binding.session_id,
        MessageSubmission.idempotency_key_hash == digest(f"im:{row.id}"),
        MessageSubmission.status == "completed",
    )) if binding.session_id and not partial_guard else None
    create_outbound_channel_message(db, binding=binding, conversation=conv,
        text="阶段结果等待回传。" if partial_guard else text, media_parts=outbound_media,
        external_message_id=f"im_outbound:{row.id}", source_kind="channel_chat",
        source_session_id=binding.session_id if submission else conv.default_session_id,
        source_message_id=submission.assistant_message_id if submission else None,
        source_message_version_id=submission.message_version_id if submission else None, sender_role="assistant",
        idempotency_key=f"im_outbound:{row.id}", initial_status="pending")
    DurableQueue(db).enqueue(workspace_id=row.workspace_id, kind="im.send", payload={"id": row.id},
        dedupe_key=f"im.send:{row.id}", commit=False)
    db.commit()
    return True


def _process_reply_stop(db: Session, settings: Settings, row: IMInbound) -> bool:
    from app.services.im_reply_control import request_reply_stop

    target = _target(db, row)
    if target is None:
        row.status, row.text, row.authored_text, row.media_json = "cancelled", "", "", ""
        db.commit()
        return True
    binding, _ = target
    route = task_adapter.row_route(db, row, binding)
    conv = task_adapter.conversation_for_route(db, binding, route)
    text = request_reply_stop(db, control=row, binding=binding, conversation=conv)
    return _queue_reply(db, row, binding, conv, text, [])


def process(db: Session, settings: Settings, row_id: str, *, wait_for_batch: bool = False) -> bool | float:
    """Return True when done, False if blocked by older work, or seconds until the batch closes."""
    row = db.get(IMInbound, row_id)
    if row and row.status == "cancelled":
        return _finish_stopped_reply(db, row)
    if not row or row.status != "queued":
        return True
    if is_reply_stop_command(task_adapter.authored(row)):
        return _process_reply_stop(db, settings, row)
    target = _target(db, row)
    if not target:
        row.status, row.text, row.media_json = "cancelled", "", ""
        db.commit()
        return True
    pending_ids = select(DurableJob.dedupe_key).where(DurableJob.workspace_id == row.workspace_id,
                                                     DurableJob.kind == "im.process", DurableJob.status.in_(("queued", "leased")))
    older = db.scalar(select(IMInbound.id).where(IMInbound.binding_id == row.binding_id, IMInbound.status == "queued",
                       ("im.process:" + IMInbound.id).in_(pending_ids),
                       (IMInbound.created_at < row.created_at) | ((IMInbound.created_at == row.created_at) & (IMInbound.id < row.id))).limit(1))
    if older and not (not (row.media_json or "").strip() and is_read_only_command(task_adapter.authored(row))):
        return False
    binding, ctx = target
    route = task_adapter.row_route(db, row, binding)
    group = route["receive_id_type"] == "chat_id"
    conv = task_adapter.conversation_for_route(db, binding, route)
    has_media = bool((row.media_json or "").strip())
    from app.services.im_commands import dispatch_im_command

    if _can_batch_inbound(row):
        # Coalesce consecutive inbound messages (multi-image, files, voice, text) within a short burst window
        # so the user's multi-part question isn't split into separate AI turns.
        following_rows = list(
            db.scalars(
                select(IMInbound)
                .where(
                    IMInbound.binding_id == row.binding_id,
                    IMInbound.status == "queued",
                    IMInbound.id != row.id,
                    (IMInbound.created_at > row.created_at) | ((IMInbound.created_at == row.created_at) & (IMInbound.id > row.id)),
                )
                .order_by(IMInbound.created_at.asc(), IMInbound.id.asc())
                .limit(_INBOUND_MAX_FOLLOWERS)
            )
        )
        anchor_time = row.created_at.replace(tzinfo=timezone.utc) if row.created_at.tzinfo is None else row.created_at
        last_time = anchor_time
        batch = []
        batch_has_text = bool(row.text.strip())
        from app.services.channel_task_runner import may_route
        batch_has_task_request = may_route(task_adapter.authored(row))
        audience = task_adapter.audience_key(route)
        for next_row in following_rows:
            n_created = next_row.created_at.replace(tzinfo=timezone.utc) if next_row.created_at.tzinfo is None else next_row.created_at
            if (n_created - last_time) > _INBOUND_QUIET_WINDOW or (n_created - anchor_time) > _INBOUND_MAX_WINDOW:
                break
            if not _can_batch_inbound(next_row):
                break
            if task_adapter.audience_key(task_adapter.row_route(db, next_row, binding)) != audience:
                break
            next_has_text = bool(next_row.text.strip())
            next_has_task_request = may_route(task_adapter.authored(next_row))
            # Preserve ordinary burst batching; never absorb a separate task or steering request.
            if batch_has_text and next_has_text and (batch_has_task_request or next_has_task_request):
                break
            batch.append(next_row)
            batch_has_text = batch_has_text or next_has_text
            batch_has_task_request = batch_has_task_request or next_has_task_request
            last_time = n_created
        else:
            if wait_for_batch and len(batch) < _INBOUND_MAX_FOLLOWERS:
                deadline = min(last_time + _INBOUND_QUIET_WINDOW, anchor_time + _INBOUND_MAX_WINDOW)
                remaining = (deadline - utc_now()).total_seconds()
                if remaining > 0:
                    return remaining
        if batch:
            from app.services.im_quote_context import merge_quote_batches

            merge_quote_batches(db, root=row, following=batch, binding=binding, conversation=conv)
            merged_texts = [row.text.strip()] if row.text.strip() else []
            merged_authored = [task_adapter.authored(row)]
            merged_media: list[dict] = []
            if has_media:
                try:
                    parsed_m = json.loads(row.media_json)
                    if isinstance(parsed_m, list):
                        merged_media.extend(m for m in parsed_m if isinstance(m, dict))
                except ValueError:
                    pass
            for next_row in batch:
                if next_row.text.strip():
                    merged_texts.append(next_row.text.strip())
                merged_authored.append(task_adapter.authored(next_row))
                if (next_row.media_json or "").strip():
                    try:
                        nm = json.loads(next_row.media_json)
                        if isinstance(nm, list):
                            merged_media.extend(m for m in nm if isinstance(m, dict))
                    except ValueError:
                        pass
                if next_row.tts_requested:
                    row.tts_requested = True
                next_row.status, next_row.text, next_row.authored_text, next_row.media_json = "processed", "", "", ""
            row.text = "\n".join(merged_texts)
            row.authored_text = "\n".join(value for value in merged_authored if value)[:8000]
            row.media_json = json.dumps(merged_media, ensure_ascii=False) if merged_media else ""
            has_media = bool(merged_media)
            db.commit()

    task_reply = None
    if not row.text and not has_media:
        from app.services.im_commands import GROUP_COMMAND_HELP, WELCOME_COMMAND_SUMMARY

        text = GROUP_COMMAND_HELP if group else WELCOME_COMMAND_SUMMARY
        outbound_media: list[dict] = []
    elif not has_media and (task_command := parse_task_command(task_adapter.authored(row))) is not None:
        from app.services.channel_task_runner import dispatch_task_command

        origin = task_adapter.make_scope(db, row, binding, conv, route)
        text = dispatch_task_command(db, origin=origin, event_id=row.message_id, command=task_command).text
        outbound_media = []
    elif not has_media and (cmd_result := dispatch_im_command(
        db, binding, task_adapter.authored(row), current_inbound_id=row.id, group=group
    )) is not None:
        text = cmd_result.reply
        outbound_media = []
    else:
        wechat_thinking_timer: threading.Timer | None = None
        wechat_thinking_done = threading.Event()
        prompt, file_ids, origin = row.text, [], None
        try:
            # Conversation routing must not hold a write lock across remote media work.
            db.commit()
            if has_media:
                prompt, file_ids = _prepare_inbound_media(db, settings, row, binding, ctx)
            raise_if_stopped(db, row.id)
            if settings is not None:
                from app.services.channel_task_runner import may_route, route_channel_request
                if group or file_ids or may_route(task_adapter.authored(row)):
                    origin = task_adapter.make_scope(db, row, binding, conv, route)
            if origin is not None:
                from app.domain.models import FileRecord
                attachments = [{"id": f.id, "name": f.original_name} for fid in file_ids
                               if (f := db.get(FileRecord, fid)) is not None and f.workspace_id == row.workspace_id]
                task_reply = route_channel_request(db, origin=origin, event_id=row.message_id, text=task_adapter.authored(row), attachments=attachments)
            # Publish verified scope before platform feedback and model I/O so intake can stop it.
            db.commit()
            raise_if_stopped(db, row.id)
            if settings is not None and task_reply is None:
                if row.connection.startswith("wechat:"):
                    try:
                        cfg = wechat_config_for_user(db, user_id=binding.user_id, workspace_id=binding.workspace_id)
                        if cfg is not None and f"wechat:{cfg.app_id}" == row.connection:
                            bot_token, base_url, _ilink_uid = decrypt_wechat_credentials(settings, cfg)
                            msg_ctx = db.get(IMMessageContext, row.id)
                            ctx_token = msg_ctx.context_token if msg_ctx else ""
                            if ctx_token:
                                sender_id = binding.sender
                                thinking_nonce = f"thinking-{row.id}"

                                def _send_delayed_wechat_thinking() -> None:
                                    if wechat_thinking_done.is_set():
                                        return
                                    try:
                                        from app.services.im_wechat import send_text as send_wechat_text

                                        send_wechat_text(
                                            sender_id,
                                            "已收到，这条消息还在处理中。完成后会发回这里。",
                                            thinking_nonce,
                                            bot_token=bot_token,
                                            base_url=base_url,
                                            context_token=ctx_token,
                                        )
                                    except Exception:
                                        pass

                                timer = threading.Timer(8.0, _send_delayed_wechat_thinking)
                                timer.daemon = True
                                timer.start()
                                wechat_thinking_timer = timer
                    except Exception:
                        pass
                else:
                    try:
                        cfg = feishu_config_for_user(db, user_id=binding.user_id, workspace_id=binding.workspace_id)
                        if cfg is not None and f"feishu:{cfg.app_id}" == row.connection and not _get_feishu_placeholder(row.id, db=db):
                            from app.services.im_feishu import send_thinking_card

                            app_secret, domain, actions_enabled = decrypt_feishu_credentials_with_actions(settings, cfg)
                            action_value = None
                            if actions_enabled:
                                from app.services.im_card_actions import prepare_stop_action

                                action_value = prepare_stop_action(db, row=row, binding=binding,
                                    conversation=conv, app_secret=app_secret)
                                db.commit()
                                raise_if_stopped(db, row.id)
                            reply_ctx = _parse_feishu_reply_context(db, row.id, binding.sender)
                            mid = send_thinking_card(
                                reply_ctx["receive_id"],
                                row.id,
                                receive_id_type=reply_ctx["receive_id_type"],
                                reply_message_id=reply_ctx["reply_message_id"] or None,
                                reply_in_thread=bool(route["thread_id"]),
                                app_id=cfg.app_id,
                                app_secret=app_secret,
                                domain=domain,
                                **({"action_value": action_value} if action_value else {}),
                            )
                            if mid:
                                _store_feishu_placeholder(row.id, mid, db=db,
                                    **({"action_token": action_value["lg_token"] if action_value else ""} if actions_enabled else {}))
                    except Exception:
                        pass
            if task_reply is not None:
                text = task_reply.text
            elif group:
                from app.services.channel_task_runner import scoped_inline_reply
                if origin is None:
                    raise AppError(409, "channel_scope_missing", "无法确认当前群聊。")
                text = scoped_inline_reply(db, origin=origin, text=prompt)
            elif has_media:
                text = _answer(db, settings, row, binding, ctx, prompt_text=prompt, file_ids=file_ids)
            else:
                text = _answer(db, settings, row, binding, ctx)
        except IMReplyStopped:
            return _finish_stopped_reply(db, row)
        except AppError as exc:
            if exc.status_code in {408, 429, 500, 502, 503, 504}:
                raise
            db.rollback()
            if exc.code == "im_voice_transcription_failed":
                text = exc.message
            else:
                text = "当前无法处理这条消息，请在 LearnGraph 检查会话或模型配置。"
        finally:
            wechat_thinking_done.set()
            if wechat_thinking_timer is not None:
                wechat_thinking_timer.cancel()
                # A send already in flight must finish before the final reply is queued.
                wechat_thinking_timer.join()
        outbound_media = []
    try:
        raise_if_stopped(db, row.id)
    except IMReplyStopped:
        return _finish_stopped_reply(db, row)
    if text is None:
        if (utc_now() - row.created_at.replace(tzinfo=timezone.utc)) < timedelta(minutes=20):
            return False
        text = "这次生成中断，请在 LearnGraph 查看会话。"
    if text and not group and task_reply is None and (row.tts_requested or "```html" in text.casefold() or "<html" in text.casefold() or binding.session_id):
        if settings is not None:
            text, outbound_media = _build_outbound_media(db, settings, row, binding, ctx, text)
    encoded = text.encode("utf-8")
    if len(encoded) > 24000:
        channel_session_title = "微信 · 学习助手" if row.connection.startswith("wechat:") else "飞书 · 学习助手"
        text = (
            encoded[:24000].decode("utf-8", errors="ignore")
            + f"\n\n（内容过长已截断，完整内容请在 LearnGraph 网页端「{channel_session_title}」会话中查看。）"
        )
    partial_guard = None
    if getattr(task_reply, "status", None) == "partial":
        partial_guard = {"task_id": task_reply.task_id, "version": getattr(task_reply, "version", None)}
    return _queue_reply(db, row, binding, conv, text, outbound_media, partial_guard=partial_guard)


def _send_wechat_share(
    db: Session,
    settings: Settings,
    ctx: WorkspaceContext,
    sender: str,
    record: FileRecord,
    filename: str,
    nonce: str,
    transport_kwargs: dict[str, str],
) -> tuple[str, str]:
    from urllib.parse import urlsplit

    from app.services.artifact_gateway import ArtifactGatewayService
    from app.services.im_wechat import send_text
    from app.services.sandbox_preview_config import effective_subapp_preview_origin

    origin = effective_subapp_preview_origin(settings)
    host = urlsplit(origin or "").hostname
    if not host:
        raise AppError(422, "wechat_share_origin_unavailable", "请先在沙箱中配置子应用预览 Origin，用于生成文件分享链接")
    gateway = ArtifactGatewayService(db, ctx.workspace_id, ctx.principal.user_id, ctx.workspace.tenant_id)
    artifact = gateway.create_artifact(filename)
    version = gateway.publish_version(artifact.id, record.id)
    token, _ = gateway.create_share_token(version.id, label="微信附件兜底", expires_at=utc_now() + timedelta(days=1))
    share_url = f"{origin.rstrip('/')}/api/v1/artifact-share/{token}"
    local_note = "\n当前预览地址为本机地址，请在 LearnGraph 服务所在设备打开。" if host in {
        "localhost", "127.0.0.1", "::1", "0.0.0.0",
    } else ""
    receipt = send_text(
        sender, f"微信附件发送失败，请打开链接下载 {filename}（24 小时内有效）\n{share_url}{local_note}",
        f"{nonce}-share", **transport_kwargs,
    )
    return receipt, share_url


def _deliver_media_items(
    db: Session,
    settings: Settings,
    ctx: WorkspaceContext,
    *,
    is_wechat: bool,
    sender: str,
    row_id: str,
    media_items: list[dict],
    wechat_kwargs: dict[str, str],
    feishu_kwargs: dict[str, str],
) -> str | None:
    from app.services.files import FileService
    from app.services.im_feishu import (
        send_audio as send_feishu_audio,
        send_file as send_feishu_file,
        send_image as send_feishu_image,
        send_video as send_feishu_video,
    )
    from app.services.im_wechat import (
        send_audio as send_wechat_audio,
        send_file as send_wechat_file,
        send_image as send_wechat_image,
        send_video as send_wechat_video,
    )

    file_service = FileService(db, ctx.workspace_id, ctx.principal.user_id, settings)
    last_receipt: str | None = None
    for idx, item in enumerate(media_items):
        if not isinstance(item, dict):
            continue
        file_id = str(item.get("file_id") or "").strip()
        if not file_id:
            continue
        record, content = file_service.content(file_id)
        kind = str(item.get("kind") or "file")
        filename = str(item.get("filename") or record.original_name)
        nonce = f"{row_id}-m{idx}"
        if is_wechat:
            if kind == "image":
                last_receipt = send_wechat_image(sender, content, filename, nonce, **wechat_kwargs)
            elif kind == "video":
                last_receipt = send_wechat_video(sender, content, filename, nonce, **wechat_kwargs)
            else:
                try:
                    if kind == "audio":
                        try:
                            item["native_receipt"] = send_wechat_audio(
                                sender, content, filename, nonce,
                                duration_ms=int(item.get("duration_ms") or 1000), **wechat_kwargs,
                            )
                        except AppError as voice_exc:
                            if voice_exc.code in {"wechat_session_expired", "wechat_context_missing"}:
                                raise
                            item["native_error_code"] = voice_exc.code
                        # iLink can acknowledge voice_item without delivering a voice bubble.
                        # Keep a receivable audio attachment even after API acceptance.
                        backup_content, backup_filename = content, filename
                        if content.startswith((b"\x02#!SILK_V3", b"#!SILK_V3")):
                            from app.services.im_media import decode_silk_to_wav

                            decoded = decode_silk_to_wav(content)
                            if decoded:
                                backup_content = decoded
                                backup_filename = f"{os.path.splitext(filename)[0] or 'voice'}.wav"
                        last_receipt = send_wechat_file(
                            sender, backup_content, backup_filename, f"{nonce}-audio-file", **wechat_kwargs,
                        )
                        item["delivery_method"] = "audio_file_backup"
                        item["delivered_filename"] = backup_filename
                    else:
                        last_receipt = send_wechat_file(sender, content, filename, nonce, **wechat_kwargs)
                except AppError as exc:
                    if exc.code in {"wechat_session_expired", "wechat_context_missing"}:
                        raise
                    try:
                        last_receipt, share_url = _send_wechat_share(
                            db, settings, ctx, sender, record, filename, nonce, wechat_kwargs,
                        )
                    except AppError as share_exc:
                        raise AppError(share_exc.status_code, share_exc.code, share_exc.message,
                                       {"native_error_code": exc.code, "native_error_message": exc.message}) from share_exc
                    item["delivery_method"] = "share_link"
                    item["share_url"] = share_url
                    item["native_error_code"] = exc.code
        else:
            if kind == "image":
                last_receipt = send_feishu_image(sender, content, filename, nonce, **feishu_kwargs)
            elif kind == "audio":
                last_receipt = send_feishu_audio(
                    sender,
                    content,
                    filename,
                    nonce,
                    duration_ms=int(item.get("duration_ms") or 1000),
                    **feishu_kwargs,
                )
            elif kind == "video":
                last_receipt = send_feishu_video(
                    sender,
                    content,
                    filename,
                    nonce,
                    duration_ms=int(item["duration_ms"]) if item.get("duration_ms") else None,
                    **feishu_kwargs,
                )
            else:
                last_receipt = send_feishu_file(
                    sender,
                    content,
                    filename,
                    nonce,
                    mime_type=record.mime_type or "application/octet-stream",
                    **feishu_kwargs,
                )
    return last_receipt


def _claim_delivery(db: Session, outbound: IMOutbound, row: IMInbound) -> bool:
    stopped = select(IMInbound.id).where(IMInbound.id == row.id, IMInbound.status == "cancelled").exists()
    changed = db.execute(update(IMOutbound).where(
        IMOutbound.id == outbound.id, IMOutbound.status.in_(("queued", "sending")), ~stopped,
    ).values(status="sending", first_attempt_at=outbound.first_attempt_at or utc_now())
        .execution_options(synchronize_session=False)).rowcount
    db.refresh(outbound)
    if changed:
        return True
    db.refresh(row)
    if row.status == "cancelled":
        from app.services.channel_hub import update_outbound_delivery_status

        outbound.status, outbound.text, outbound.media_json = "cancelled", "", ""
        update_outbound_delivery_status(db, external_message_id=f"im_outbound:{row.id}",
            workspace_id=row.workspace_id, status="failed", error_code="im_reply_stopped",
            error_message="用户已请求停止这条普通回复，未发送。")
    db.commit()
    return False


def deliver(db: Session, row_id: str, settings: Settings | None = None) -> None:
    from app.core.config import get_settings
    from app.services.im_feishu import send_text as send_feishu_text
    from app.services.im_wechat import send_text as send_wechat_text

    outbound, row = db.get(IMOutbound, row_id), db.get(IMInbound, row_id)
    if not row or not outbound or outbound.status not in {"queued", "sending"}:
        return
    resolved_settings = settings or get_settings()
    target = _target(db, row)
    media_items: list[dict] = []
    media_receipt = None
    partial_guard = None
    if outbound.media_json:
        try:
            parsed_media = json.loads(outbound.media_json)
            if isinstance(parsed_media, list):
                media_items = parsed_media
            elif isinstance(parsed_media, dict):
                partial_guard = parsed_media.get("partial_guard") or {}
        except ValueError:
            media_items = []
    partial_text = outbound.text if partial_guard is not None else None
    if partial_guard is not None and not task_adapter.partial_delivery_allowed(db, row, target, partial_guard):
        from app.services.channel_hub import update_outbound_delivery_status
        outbound.status, outbound.text, outbound.media_json = "cancelled", "", ""
        update_outbound_delivery_status(db, external_message_id=f"im_outbound:{row.id}",
            workspace_id=row.workspace_id, status="failed", error_code="channel_task_partial_superseded",
            error_message="任务或资料权限已变化，未发送旧阶段结果。")
        db.commit()
        return
    if not target:
        outbound.status, outbound.text, outbound.media_json = "cancelled", "", ""
        from app.services.channel_hub import update_outbound_delivery_status

        update_outbound_delivery_status(
            db,
            external_message_id=f"im_outbound:{row.id}",
            workspace_id=row.workspace_id,
            status="failed",
            error_code="channel_unbound",
            error_message="渠道已解绑或不可用，消息已取消发送。",
        )
    elif outbound.first_attempt_at and utc_now() - outbound.first_attempt_at.replace(tzinfo=timezone.utc) > timedelta(minutes=45):
        # Do not retry beyond the platform deduplication window.
        outbound.status, outbound.text, outbound.media_json = "uncertain", "", ""
        from app.services.channel_hub import update_outbound_delivery_status

        update_outbound_delivery_status(
            db,
            external_message_id=f"im_outbound:{row.id}",
            workspace_id=row.workspace_id,
            status="failed",
            error_code="delivery_window_expired",
            error_message="超出平台去重窗口，投递结果未确认。",
        )
    elif row.connection.startswith("wechat:"):
        cfg = wechat_config_for_user(db, user_id=target[0].user_id, workspace_id=target[0].workspace_id)
        if cfg is None or f"wechat:{cfg.app_id}" != row.connection:
            outbound.status, outbound.text, outbound.media_json = "cancelled", "", ""
        else:
            bot_token, base_url, _ilink_user_id = decrypt_wechat_credentials(resolved_settings, cfg)
            msg_ctx = db.get(IMMessageContext, row.id)
            context_token = msg_ctx.context_token if msg_ctx else ""
            if not _claim_delivery(db, outbound, row):
                return
            from app.services.channel_hub import update_outbound_delivery_status

            ledger_message = update_outbound_delivery_status(
                db,
                external_message_id=f"im_outbound:{row.id}",
                workspace_id=row.workspace_id,
                status="sending",
            )
            db.commit()
            try:
                wechat_kwargs = {
                    "bot_token": bot_token,
                    "base_url": base_url,
                    "context_token": context_token,
                }
                if outbound.text.strip():
                    quote_route = task_adapter.row_route(db, row, target[0])
                    quote_conv = task_adapter.conversation_for_route(db, target[0], quote_route)
                    outbound.receipt = send_text_with_quote_cache(db, binding=target[0],
                        conversation=quote_conv, route=quote_route, text=outbound.text, nonce=row.id,
                        transport=send_wechat_text, transport_kwargs=wechat_kwargs,
                        channel_message_id=ledger_message.id if ledger_message else None)
                if media_items:
                    media_receipt = _deliver_media_items(
                        db,
                        resolved_settings,
                        target[1],
                        is_wechat=True,
                        sender=target[0].sender,
                        row_id=row.id,
                        media_items=media_items,
                        wechat_kwargs=wechat_kwargs,
                        feishu_kwargs={},
                    )
                    if media_receipt:
                        outbound.receipt = media_receipt
            except AppError as exc:
                if exc.status_code in {429, 503}:
                    raise
                if exc.code == "wechat_session_expired":
                    state_row = db.get(IMChannelState, cfg.id)
                    if state_row is None:
                        state_row = IMChannelState(config_id=cfg.id)
                        db.add(state_row)
                    state_row.session_expired = True
                    state_row.last_error = "微信登录态已失效，请重新扫码登录。"
                elif exc.code != "wechat_context_missing":
                    try:
                        quote_route = task_adapter.row_route(db, row, target[0])
                        quote_conv = task_adapter.conversation_for_route(db, target[0], quote_route)
                        send_text_with_quote_cache(db, binding=target[0], conversation=quote_conv,
                            route=quote_route, text="回复或附件发送失败（可能超出平台限制），请在 LearnGraph 网页端查看完整内容。",
                            nonce=f"fail-{row.id}", transport=send_wechat_text, transport_kwargs=wechat_kwargs)
                    except Exception:
                        pass
                outbound.status, outbound.text, outbound.media_json = "failed", "", ""
                update_outbound_delivery_status(
                    db,
                    external_message_id=f"im_outbound:{row.id}",
                    workspace_id=row.workspace_id,
                    status="failed",
                    error_code=exc.code,
                    error_message=exc.message,
                )
            else:
                outbound.status, outbound.text, outbound.media_json = "sent", "", ""
                update_outbound_delivery_status(
                    db,
                    external_message_id=f"im_outbound:{row.id}",
                    workspace_id=row.workspace_id,
                    status="accepted",
                    receipt=outbound.receipt,
                )
    else:
        cfg = feishu_config_for_user(db, user_id=target[0].user_id, workspace_id=target[0].workspace_id)
        send_kwargs: dict[str, str] = {}
        if cfg is not None and f"feishu:{cfg.app_id}" == row.connection:
            app_secret, domain = decrypt_feishu_credentials(resolved_settings, cfg)
            send_kwargs = {
                "app_id": cfg.app_id,
                "app_secret": app_secret,
            }
            if domain == "lark":
                send_kwargs["domain"] = "lark"
        if not _claim_delivery(db, outbound, row):
            return
        from app.services.channel_hub import update_outbound_delivery_status

        ledger_message = update_outbound_delivery_status(
            db,
            external_message_id=f"im_outbound:{row.id}",
            workspace_id=row.workspace_id,
            status="sending",
        )
        db.commit()
        placeholder_id: str | None = None
        try:
            placeholder_id = _get_feishu_placeholder(row.id, db=db)
            reply_ctx = _parse_feishu_reply_context(db, row.id, target[0].sender)
            target_receive_id = reply_ctx["receive_id"]
            media_feishu_kwargs = dict(send_kwargs)
            media_feishu_kwargs["receive_id_type"] = reply_ctx["receive_id_type"]
            if outbound.text.strip():
                feishu_call_kwargs = dict(send_kwargs)
                if reply_ctx["receive_id_type"] != "open_id":
                    feishu_call_kwargs["receive_id_type"] = reply_ctx["receive_id_type"]
                if reply_ctx["reply_message_id"]:
                    feishu_call_kwargs["reply_message_id"] = reply_ctx["reply_message_id"]
                    if task_adapter.row_route(db, row, target[0])["thread_id"]:
                        feishu_call_kwargs["reply_in_thread"] = True
                if placeholder_id:
                    feishu_call_kwargs["placeholder_id"] = placeholder_id
                quote_route = task_adapter.row_route(db, row, target[0])
                quote_conv = task_adapter.conversation_for_route(db, target[0], quote_route)
                outbound.receipt = send_text_with_quote_cache(db, binding=target[0],
                    conversation=quote_conv, route=quote_route, text=outbound.text, nonce=row.id,
                    transport=send_feishu_text, transport_kwargs=feishu_call_kwargs,
                    channel_message_id=ledger_message.id if ledger_message else None)
            elif placeholder_id:
                from app.services.im_feishu import update_card_message

                if update_card_message(placeholder_id, "已处理完成。", preformatted=True, **send_kwargs):
                    quote_route = task_adapter.row_route(db, row, target[0])
                    quote_conv = task_adapter.conversation_for_route(db, target[0], quote_route)
                    cache_quote_message(db, connection=row.connection, message_id=placeholder_id,
                        sender="assistant", text="已处理完成。", chat_id=quote_conv.id)
            if media_items:
                media_receipt = _deliver_media_items(
                    db,
                    resolved_settings,
                    target[1],
                    is_wechat=False,
                    sender=target_receive_id,
                    row_id=row.id,
                    media_items=media_items,
                    wechat_kwargs={},
                    feishu_kwargs=media_feishu_kwargs,
                )
                if media_receipt:
                    outbound.receipt = media_receipt
        except AppError as exc:
            if exc.status_code in {429, 503}:
                raise
            try:
                quote_route = task_adapter.row_route(db, row, target[0])
                quote_conv = task_adapter.conversation_for_route(db, target[0], quote_route)
                send_text_with_quote_cache(db, binding=target[0], conversation=quote_conv,
                    route=quote_route, text="回复或附件发送失败（可能超出飞书平台限制），请在 LearnGraph 网页端查看完整内容。",
                    nonce=f"fail-{row.id}", transport=send_feishu_text, transport_kwargs={
                        "placeholder_id": placeholder_id, "receive_id_type": reply_ctx["receive_id_type"],
                        "reply_message_id": reply_ctx["reply_message_id"] or None,
                        "reply_in_thread": bool(quote_route["thread_id"]), **send_kwargs,
                    })
            except Exception:
                pass
            outbound.status, outbound.text, outbound.media_json = "failed", "", ""
            update_outbound_delivery_status(
                db,
                external_message_id=f"im_outbound:{row.id}",
                workspace_id=row.workspace_id,
                status="failed",
                error_code=exc.code,
                error_message=exc.message,
            )
        else:
            if media_receipt and outbound.receipt and not db.scalar(select(IMQuoteCache.id).where(
                IMQuoteCache.connection == row.connection, IMQuoteCache.message_id == outbound.receipt,
                IMQuoteCache.sender == "assistant",
            )):
                conv = task_adapter.conversation_for_route(db, target[0], task_adapter.row_route(db, row, target[0]))
                cache_quote_message(
                    db,
                    connection=row.connection,
                    message_id=outbound.receipt,
                    sender="assistant",
                    text=outbound.text,
                    media=media_items,
                    chat_id=conv.id,
                )
            outbound.status, outbound.text, outbound.media_json = "sent", "", ""
            update_outbound_delivery_status(
                db,
                external_message_id=f"im_outbound:{row.id}",
                workspace_id=row.workspace_id,
                status="accepted",
                receipt=outbound.receipt,
            )
    if partial_text and outbound.status == "sent":
        from app.domain.im_models import ChannelMessage
        entry = db.scalar(select(ChannelMessage).where(ChannelMessage.workspace_id == row.workspace_id,
            ChannelMessage.external_message_id == f"im_outbound:{row.id}", ChannelMessage.direction == "outbound"))
        if entry is not None:
            entry.text = partial_text
    if row.connection.startswith("feishu:") and outbound.status in {"sent", "failed", "cancelled", "uncertain"}:
        _pop_feishu_placeholder(row.id, db=db)
    db.commit()


SUPPORTED_IM_MEDIA_TYPES = ("text", "image", "file", "audio", "video", "tts_voice", "html_image")
MAX_PROACTIVE_ATTACHMENTS = 10


def _require_personal_im_workspace(db: Session, *, workspace_id: str, user_id: str) -> Workspace:
    workspace = db.get(Workspace, workspace_id)
    if workspace is None or workspace.workspace_kind != "personal" or workspace.owner_user_id != user_id:
        raise AppError(403, "im_personal_workspace_only", "IM 主动推送仅支持在个人工作区中发送给当前用户自己绑定的微信/飞书")
    return workspace


def _resolve_proactive_target(
    db: Session,
    settings: Settings,
    *,
    provider: str,
    workspace_id: str,
    user_id: str,
) -> dict:
    if provider == "wechat":
        conn, cfg = wechat_connection_for_user(db, user_id=user_id, workspace_id=workspace_id)
        binding = (
            db.scalar(
                select(IMBinding).where(
                    IMBinding.workspace_id == workspace_id,
                    IMBinding.user_id == user_id,
                    IMBinding.connection == conn,
                )
            )
            if conn
            else None
        )
        state = db.get(IMChannelState, cfg.id) if cfg is not None else None
        session_expired = bool(state and state.session_expired)
        context_token = (state.context_token or "").strip() if state is not None else ""
        can_send = bool(cfg is not None and binding is not None and not session_expired and context_token)
        reason = None
        if cfg is None:
            reason = "not_configured"
        elif binding is None:
            reason = "not_bound"
        elif session_expired:
            reason = "wechat_session_expired"
        elif not context_token:
            reason = "wechat_context_missing"
        return {
            "provider": "wechat",
            "configured": cfg is not None,
            "bound": binding is not None,
            "can_send": can_send,
            "reason": reason,
            "session_expired": session_expired,
            "has_context_token": bool(context_token),
            "supported_types": list(SUPPORTED_IM_MEDIA_TYPES),
            "voice_delivery": {
                "mode": "native_silk_with_audio_file_backup",
                "file_fallback": True,
                "share_link_fallback": True,
                "confirmation": "api_acceptance_only",
                "note": "原生语音通过 iLink voice_item 尝试发送，并补发音频文件确保内容可取用；附件发送失败时使用限时下载链接。原生语音气泡需在微信客户端确认收到。",
            },
            "_cfg": cfg,
            "_binding": binding,
            "_context_token": context_token,
        }
    if provider == "feishu":
        conn, cfg = feishu_connection_for_user(db, user_id=user_id, workspace_id=workspace_id)
        binding = (
            db.scalar(
                select(IMBinding).where(
                    IMBinding.workspace_id == workspace_id,
                    IMBinding.user_id == user_id,
                    IMBinding.connection == conn,
                )
            )
            if conn
            else None
        )
        can_send = bool(conn and binding is not None)
        reason = None
        if not conn:
            reason = "not_configured"
        elif binding is None:
            reason = "not_bound"
        return {
            "provider": "feishu",
            "configured": bool(conn),
            "bound": binding is not None,
            "can_send": can_send,
            "reason": reason,
            "session_expired": False,
            "has_context_token": True,
            "supported_types": list(SUPPORTED_IM_MEDIA_TYPES),
            "_cfg": cfg,
            "_binding": binding,
            "_connection": conn,
        }
    raise AppError(422, "im_channel_invalid", f"Unsupported IM channel: {provider}")


def get_proactive_im_status(
    db: Session,
    settings: Settings,
    *,
    workspace_id: str,
    user_id: str,
) -> dict:
    workspace = db.get(Workspace, workspace_id)
    if workspace is None or workspace.workspace_kind != "personal" or workspace.owner_user_id != user_id:
        return {
            "available": False,
            "reason": "personal_workspace_required",
            "channels": {},
        }
    channels: dict[str, dict] = {}
    for provider in ("wechat", "feishu"):
        info = _resolve_proactive_target(
            db,
            settings,
            provider=provider,
            workspace_id=workspace_id,
            user_id=user_id,
        )
        channels[provider] = {k: v for k, v in info.items() if not k.startswith("_")}
    return {
        "available": True,
        "channels": channels,
        "supported_types": list(SUPPORTED_IM_MEDIA_TYPES),
    }


def proactive_send_im(
    db: Session,
    settings: Settings,
    ctx: WorkspaceContext,
    *,
    channel: str,
    text: str | None = None,
    attachments: list[dict] | None = None,
    voice_text: str | None = None,
    html_content: str | None = None,
    idempotency_key: str | None = None,
    source_kind: str = "agent_session",
    source_session_id: str | None = None,
    source_message_id: str | None = None,
    source_message_version_id: str | None = None,
    source_title: str | None = None,
    sender_role: str = "assistant",
    sender_agent_identity_id: str | None = None,
    delivery_mode: str = "relay",
    delegation_depth: int = 0,
    existing_channel_message_id: str | None = None,
) -> dict:
    from app.services.channel_hub import (
        create_outbound_channel_message,
        update_outbound_delivery_status,
    )
    from app.services.files import FileService
    from app.services.im_feishu import send_text as send_feishu_text
    from app.services.im_media import infer_im_media_kind, render_html_to_png, store_im_bytes, synthesize_tts_audio
    from app.services.im_wechat import send_text as send_wechat_text

    _require_personal_im_workspace(db, workspace_id=ctx.workspace_id, user_id=ctx.principal.user_id)
    normalized_channel = (channel or "").strip().casefold()
    if normalized_channel not in {"wechat", "feishu", "all"}:
        raise AppError(422, "im_channel_invalid", "channel must be 'wechat', 'feishu', or 'all'")
    normalized_delivery_mode = (delivery_mode or "relay").strip().casefold()
    if normalized_delivery_mode not in {"relay", "notify", "delegate"}:
        raise AppError(422, "im_delivery_mode_invalid", "delivery_mode must be 'relay', 'notify', or 'delegate'")
    if normalized_delivery_mode == "delegate" and delegation_depth >= 1:
        raise AppError(
            409,
            "channel_delegation_depth_exceeded",
            "已达到跨渠道委托最大深度，已阻止循环委托",
        )

    clean_text = (text or "").strip()
    if normalized_delivery_mode == "notify" and clean_text:
        origin_label = (source_title or "LearnGraph 工作台").strip()
        if not clean_text.startswith("【"):
            clean_text = f"【来自 {origin_label}】\n{clean_text}"
    clean_voice_text = (voice_text or "").strip()
    clean_html = (html_content or "").strip()
    raw_attachments = list(attachments or [])
    if len(raw_attachments) > MAX_PROACTIVE_ATTACHMENTS:
        raise AppError(422, "im_too_many_attachments", f"单次最多发送 {MAX_PROACTIVE_ATTACHMENTS} 个附件")
    if not (clean_text or raw_attachments or clean_voice_text or clean_html):
        raise AppError(422, "im_empty_payload", "请至少提供 text、attachments、voice_text 或 html_content 之一")

    providers = ["wechat", "feishu"] if normalized_channel == "all" else [normalized_channel]
    resolved_targets: list[dict] = []
    for provider in providers:
        info = _resolve_proactive_target(
            db,
            settings,
            provider=provider,
            workspace_id=ctx.workspace_id,
            user_id=ctx.principal.user_id,
        )
        if normalized_channel == "all":
            if info["bound"]:
                resolved_targets.append(info)
        else:
            if not info["configured"]:
                raise AppError(422, "im_channel_not_configured", f"{provider} 尚未配置，请先在消息连接器中配置并绑定")
            if not info["bound"]:
                raise AppError(422, "im_channel_not_bound", f"{provider} 尚未绑定当前账号")
            if provider == "wechat" and info["session_expired"]:
                raise AppError(422, "wechat_session_expired", "微信登录态已失效，请重新扫码登录")
            if provider == "wechat" and not info["has_context_token"]:
                raise AppError(
                    422,
                    "wechat_context_missing",
                    "尚未获取微信会话上下文（context_token），请先在微信里给机器人发任意一条消息后再试",
                )
            resolved_targets.append(info)

    if not resolved_targets:
        raise AppError(422, "im_no_bound_channels", "当前账号尚未绑定微信或飞书")

    # Validate and normalize explicit workspace file attachments upfront.
    file_service = FileService(db, ctx.workspace_id, ctx.principal.user_id, settings)
    base_media_items: list[dict] = []
    for entry in raw_attachments:
        if not isinstance(entry, dict):
            raise AppError(422, "invalid_im_attachment", "附件项格式无效")
        file_id = str(entry.get("file_id") or "").strip()
        if not file_id:
            raise AppError(422, "invalid_im_attachment", "附件缺少 file_id")
        record = file_service.content_record(file_id)
        req_kind = str(entry.get("kind") or "auto").strip().casefold()
        if req_kind not in {"auto", "image", "file", "audio", "video"}:
            raise AppError(422, "invalid_im_attachment", f"不支持的媒体类型：{req_kind}")
        filename = str(entry.get("filename") or record.original_name or "attachment.bin").strip()
        resolved_kind = infer_im_media_kind(filename, record.mime_type) if req_kind == "auto" else req_kind
        base_media_items.append({
            "kind": resolved_kind,
            "force_file": req_kind == "file",
            "file_id": record.id,
            "filename": filename,
            "mime_type": record.mime_type or "application/octet-stream",
            **(
                {"_part_ordinal": entry["_part_ordinal"]}
                if isinstance(entry.get("_part_ordinal"), int)
                else {}
            ),
        })

    _prepare_im_media(db, settings, ctx, base_media_items)

    if clean_html:
        png_bytes = render_html_to_png(clean_html)
        html_rec = store_im_bytes(
            db,
            ctx,
            settings,
            filename="im_card_preview.png",
            content=png_bytes,
            mime_type="image/png",
            source="im:proactive_html",
        )
        base_media_items.append({
            "kind": "image",
            "file_id": html_rec.id,
            "filename": html_rec.original_name,
            "mime_type": "image/png",
        })

    nonce_base = (
        f"push-{digest(idempotency_key)[:20]}"
        if isinstance(idempotency_key, str) and idempotency_key.strip()
        else f"push-{secrets.token_hex(10)}"
    )

    results: dict[str, dict] = {}
    any_sent = False
    any_failed = False

    for target in resolved_targets:
        provider = target["provider"]
        binding: IMBinding = target["_binding"]
        cfg: IMChannelConfig | None = target["_cfg"]
        if normalized_delivery_mode == "delegate":
            if (
                sender_agent_identity_id
                and binding.agent_identity_id
                and binding.agent_identity_id == sender_agent_identity_id
            ):
                raise AppError(
                    409,
                    "channel_delegation_self_loop",
                    "禁止向同一智能体循环委托",
                )
        if provider == "wechat" and not target["can_send"]:
            any_failed = True
            err_code = target["reason"] or "wechat_unavailable"
            err_msg = (
                "微信登录态已失效，请重新扫码登录"
                if err_code == "wechat_session_expired"
                else "尚未获取微信会话上下文（context_token），请先在微信里给机器人发一条消息"
            )
            results[provider] = {"sent": False, "error_code": err_code, "error_message": err_msg}
            continue

        provider_media = list(base_media_items)
        if clean_voice_text:
            try:
                tts_result = synthesize_tts_audio(
                    db,
                    ctx,
                    settings,
                    text=clean_voice_text,
                    prefer_opus=(provider == "feishu"),
                    prefer_silk=False,
                )
                if tts_result is None:
                    raise AppError(422, "tts_unavailable", "语音合成服务不可用或未生成音频，请检查 TTS 配置；本次未发送")
            except AppError as exc:
                if normalized_channel != "all":
                    raise
                any_failed = True
                results[provider] = {"sent": False, "error_code": exc.code, "error_message": exc.message}
                continue
            audio_bytes, audio_name, audio_mime, duration_ms = tts_result
            audio_rec = store_im_bytes(
                db,
                ctx,
                settings,
                filename=audio_name,
                content=audio_bytes,
                mime_type=audio_mime,
                source="im:proactive_tts",
            )
            provider_media.append({
                "kind": "audio",
                "file_id": audio_rec.id,
                "filename": audio_rec.original_name,
                "mime_type": audio_rec.mime_type,
                "duration_ms": duration_ms,
            })

        row_nonce = f"{nonce_base}-{provider[:2]}"
        last_receipt: str | None = None
        if existing_channel_message_id:
            from app.domain.im_models import ChannelConversation, ChannelMessage

            existing_message = db.get(ChannelMessage, existing_channel_message_id)
            existing_conversation = db.get(ChannelConversation, existing_message.conversation_id) if existing_message else None
            if (existing_conversation is None or existing_conversation.workspace_id != binding.workspace_id
                or existing_conversation.user_id != binding.user_id
                or existing_conversation.connection != binding.connection
                or existing_conversation.external_conversation_id != binding.sender):
                raise AppError(409, "im_quote_origin_changed", "原消息会话已变化，未发送。")
            ledger_msg_id = existing_channel_message_id
            ledger_conv_id = existing_conversation.id
            update_outbound_delivery_status(
                db,
                channel_message_id=ledger_msg_id,
                status="sending",
                increment_retry=True,
            )
            db.commit()
        else:
            ledger_msg, _ledger_rec = create_outbound_channel_message(
                db,
                binding=binding,
                text=clean_text or None,
                media_parts=provider_media,
                external_message_id=row_nonce,
                source_kind=source_kind,
                source_session_id=source_session_id,
                source_message_id=source_message_id,
                source_message_version_id=source_message_version_id,
                source_title=source_title,
                sender_role=sender_role,
                sender_agent_identity_id=sender_agent_identity_id,
                delivery_mode=normalized_delivery_mode,
                idempotency_key=row_nonce,
                initial_status="sending",
            )
            ledger_msg_id = ledger_msg.id
            ledger_conv_id = ledger_msg.conversation_id
            db.commit()

        from app.domain.im_models import ChannelConversation

        quote_conv = db.get(ChannelConversation, ledger_conv_id)
        quote_route = {"receive_id": binding.sender, "receive_id_type": "peer" if provider == "wechat" else "open_id",
                       "thread_id": "", "reply_message_id": ""}
        text_ok = False
        part_outcomes: list[tuple[int, str, str | None, str | None]] = []
        first_part_error: AppError | None = None
        try:
            if provider == "wechat":
                assert cfg is not None
                bot_token, base_url, _ilink_uid = decrypt_wechat_credentials(settings, cfg)
                wechat_kwargs = {
                    "bot_token": bot_token,
                    "base_url": base_url,
                    "context_token": target["_context_token"],
                }
                if clean_text:
                    last_receipt = send_text_with_quote_cache(db, binding=binding, conversation=quote_conv,
                        route=quote_route, text=clean_text, nonce=row_nonce,
                        transport=send_wechat_text, transport_kwargs=wechat_kwargs, channel_message_id=ledger_msg_id)
                    text_ok = True
                if provider_media:
                    for idx, item in enumerate(provider_media):
                        ord_idx = item.get("_part_ordinal") if isinstance(item.get("_part_ordinal"), int) else idx
                        try:
                            media_receipt = _deliver_media_items(
                                db,
                                settings,
                                ctx,
                                is_wechat=True,
                                sender=binding.sender,
                                row_id=f"{row_nonce}-p{ord_idx}",
                                media_items=[item],
                                wechat_kwargs=wechat_kwargs,
                                feishu_kwargs={},
                            )
                            if media_receipt:
                                last_receipt = media_receipt
                            part_outcomes.append((ord_idx, "accepted", media_receipt, None))
                        except AppError as part_exc:
                            if first_part_error is None:
                                first_part_error = part_exc
                            part_outcomes.append((ord_idx, "failed", None, part_exc.message))
            else:
                feishu_kwargs: dict[str, str] = {}
                if cfg is not None:
                    app_secret, domain = decrypt_feishu_credentials(settings, cfg)
                    feishu_kwargs = {"app_id": cfg.app_id, "app_secret": app_secret, "domain": domain}
                if clean_text:
                    last_receipt = send_text_with_quote_cache(db, binding=binding, conversation=quote_conv,
                        route=quote_route, text=clean_text, nonce=row_nonce,
                        transport=send_feishu_text, transport_kwargs=feishu_kwargs, channel_message_id=ledger_msg_id)
                    text_ok = True
                if provider_media:
                    for idx, item in enumerate(provider_media):
                        ord_idx = item.get("_part_ordinal") if isinstance(item.get("_part_ordinal"), int) else idx
                        try:
                            media_receipt = _deliver_media_items(
                                db,
                                settings,
                                ctx,
                                is_wechat=False,
                                sender=binding.sender,
                                row_id=f"{row_nonce}-p{ord_idx}",
                                media_items=[item],
                                wechat_kwargs={},
                                feishu_kwargs=feishu_kwargs,
                            )
                            if media_receipt:
                                last_receipt = media_receipt
                            part_outcomes.append((ord_idx, "accepted", media_receipt, None))
                        except AppError as part_exc:
                            if first_part_error is None:
                                first_part_error = part_exc
                            part_outcomes.append((ord_idx, "failed", None, part_exc.message))
        except Exception as error:
            exc = error if isinstance(error, AppError) else AppError(
                502, 'im_delivery_error', '渠道发送异常，请确认平台记录后重试。')
            if provider == "wechat" and exc.code == "wechat_session_expired" and cfg is not None:
                state_row = db.get(IMChannelState, cfg.id)
                if state_row is None:
                    state_row = IMChannelState(config_id=cfg.id)
                    db.add(state_row)
                state_row.session_expired = True
                state_row.last_error = "微信登录态已失效，请重新扫码登录。"
            update_outbound_delivery_status(
                db,
                channel_message_id=ledger_msg_id,
                status="failed",
                error_code=exc.code,
                error_message=exc.message,
                part_outcomes=part_outcomes or None,
            )
            db.commit()
            if normalized_channel != "all":
                if exc is error:
                    raise
                raise exc from error
            any_failed = True
            results[provider] = {
                "sent": False,
                "error_code": exc.code,
                "error_message": exc.message,
                "channel_message_id": ledger_msg_id,
                "conversation_id": ledger_conv_id,
            }
        else:
            any_part_failed = any(st == "failed" for _, st, _, _ in part_outcomes)
            any_part_ok = any(st == "accepted" for _, st, _, _ in part_outcomes)
            if any_part_failed and (text_ok or any_part_ok):
                final_status = "partial_failed"
                any_sent = True
                any_failed = True
            elif any_part_failed:
                final_status = "failed"
                any_failed = True
            else:
                final_status = "accepted"
                any_sent = True

            update_outbound_delivery_status(
                db,
                channel_message_id=ledger_msg_id,
                status=final_status,
                receipt=last_receipt,
                error_code=first_part_error.code if first_part_error else None,
                error_message=first_part_error.message if first_part_error else None,
                part_outcomes=part_outcomes or None,
            )
            db.commit()
            if final_status == "failed" and first_part_error is not None and normalized_channel != "all":
                raise first_part_error
            results[provider] = {
                "sent": final_status != "failed",
                "delivery_status": final_status,
                "delivery_confirmation": "api_acceptance_only",
                "receipt": last_receipt,
                "channel_message_id": ledger_msg_id,
                "conversation_id": ledger_conv_id,
                "error_code": first_part_error.code if first_part_error else None,
                "error_message": first_part_error.message if first_part_error else None,
                "text_sent": bool(clean_text and text_ok),
                "media_sent": [
                    {"kind": item["kind"], "file_id": item["file_id"],
                     "filename": item.get("delivered_filename", item["filename"]),
                     "delivery_method": item.get("delivery_method", "native"),
                     **({"share_url": item["share_url"], "native_error_code": item["native_error_code"]}
                        if item.get("delivery_method") == "share_link" else {})}
                    for idx, item in enumerate(provider_media)
                    if idx < len(part_outcomes) and part_outcomes[idx][1] == "accepted"
                ],
            }

    return {
        "ok": any_sent and not any_failed,
        "partial": any_sent and any_failed,
        "channels": results,
    }
