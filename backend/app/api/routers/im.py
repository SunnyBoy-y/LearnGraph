from __future__ import annotations

from datetime import timedelta
from html import escape
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, Query, Request
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, Field
from sqlalchemy import delete, select

from app.api.deps import AppSettings, CurrentWorkspace, DB
from app.core.errors import AppError
from app.domain.im_models import ChannelConversation, IMBinding, IMBindingCode, IMChannelConfig, IMChannelState, IMInbound
from app.domain.models import Workspace, utc_now
from app.services.im_channels import (
    decrypt_feishu_credentials_with_actions,
    encode_feishu_secret_payload,
    encode_wechat_secret_payload,
    feishu_config_for_user,
    feishu_connection_for_user,
    get_proactive_im_status,
    issue_code,
    proactive_send_im,
    wechat_config_for_user,
    wechat_connection_for_user,
)
from app.services.im_feishu import feishu_qr_manager
from app.services.im_feishu_manager import feishu_listener_manager
from app.services.im_wechat import wechat_qr_manager
from app.services.im_wechat_manager import wechat_listener_manager
from app.services.channel_hub import (
    delete_hub_conversation,
    list_hub_conversations,
    list_hub_messages,
    retry_hub_message,
    send_hub_message,
    set_channel_agent_binding,
)
from app.services.provider_secrets import encrypt_provider_secret

router = APIRouter(prefix="/im", tags=["IM"])


class FeishuConfigRequest(BaseModel):
    app_id: str = Field(..., min_length=1, max_length=64)
    app_secret: str | None = Field(default=None, max_length=256)
    card_actions_enabled: bool | None = None


class FeishuQrStartRequest(BaseModel):
    domain: str = Field(default="feishu", max_length=16)


def _is_personal_workspace(context: CurrentWorkspace) -> bool:
    return (
        context.workspace.workspace_kind == "personal"
        and context.workspace.owner_user_id == context.principal.user_id
    )


def _require_personal_workspace(context: CurrentWorkspace) -> None:
    if not _is_personal_workspace(context):
        raise AppError(403, "im_personal_workspace_required", "IM bindings require your personal workspace")


def _upsert_feishu_config(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    *,
    app_id: str,
    app_secret: str,
    domain: str = "feishu",
    auto_bind_open_id: str | None = None,
    card_actions_enabled: bool | None = None,
) -> None:
    conflict = db.scalar(
        select(IMChannelConfig).where(
            IMChannelConfig.provider == "feishu",
            IMChannelConfig.app_id == app_id,
            IMChannelConfig.user_id != context.principal.user_id,
        )
    )
    if conflict is not None:
        raise AppError(409, "feishu_app_id_in_use", "This Feishu App ID is already configured by another user")

    existing = db.scalar(
        select(IMChannelConfig).where(
            IMChannelConfig.provider == "feishu",
            IMChannelConfig.user_id == context.principal.user_id,
        )
    )
    if existing is None:
        if not app_secret:
            raise AppError(422, "feishu_secret_required", "Feishu App Secret is required")
        encrypted = encrypt_provider_secret(settings, encode_feishu_secret_payload(app_secret, domain,
            card_actions_enabled=card_actions_enabled is True))
        db.add(
            IMChannelConfig(
                provider="feishu",
                workspace_id=context.workspace_id,
                user_id=context.principal.user_id,
                app_id=app_id,
                secret_ciphertext=encrypted.ciphertext,
                secret_algorithm=encrypted.algorithm,
                secret_key_provider=encrypted.key_provider,
                secret_key_version=encrypted.key_version,
                enabled=True,
            )
        )
    else:
        scope_changed = existing.app_id != app_id or existing.workspace_id != context.workspace_id
        if scope_changed and card_actions_enabled is not None and not app_secret:
            raise AppError(409, "feishu_connection_changed", "飞书连接已变化，请刷新后再设置卡片操作。")
        previous_secret, previous_domain, previous_actions = "", domain, False
        if app_secret or card_actions_enabled is not None:
            try:
                previous_secret, previous_domain, previous_actions = decrypt_feishu_credentials_with_actions(settings, existing)
            except Exception:
                if not app_secret:
                    raise
        if existing.app_id != app_id or existing.workspace_id != context.workspace_id:
            for model in (IMBinding, IMBindingCode):
                db.execute(
                    delete(model).where(
                        model.connection.like("feishu:%"),
                        model.workspace_id == context.workspace_id,
                        model.user_id == context.principal.user_id,
                    )
                )
        existing.workspace_id = context.workspace_id
        existing.app_id = app_id
        existing.enabled = True
        if app_secret or card_actions_enabled is not None:
            enabled = card_actions_enabled if card_actions_enabled is not None else (previous_actions and not scope_changed)
            encrypted = encrypt_provider_secret(settings, encode_feishu_secret_payload(app_secret or previous_secret,
                domain if app_secret else previous_domain, card_actions_enabled=enabled))
            existing.secret_ciphertext = encrypted.ciphertext
            existing.secret_algorithm = encrypted.algorithm
            existing.secret_key_provider = encrypted.key_provider
            existing.secret_key_version = encrypted.key_version

    if auto_bind_open_id:
        connection = f"feishu:{app_id}"
        existing_sender = db.scalar(
            select(IMBinding).where(
                IMBinding.connection == connection,
                IMBinding.sender == auto_bind_open_id,
            )
        )
        existing_user = db.scalar(
            select(IMBinding).where(
                IMBinding.connection == connection,
                IMBinding.user_id == context.principal.user_id,
            )
        )
        if existing_sender is None and existing_user is None:
            db.add(
                IMBinding(
                    connection=connection,
                    sender=auto_bind_open_id,
                    workspace_id=context.workspace_id,
                    user_id=context.principal.user_id,
                )
            )

    db.commit()
    feishu_listener_manager.wake()


def _upsert_wechat_config(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    *,
    bot_id: str,
    bot_token: str,
    ilink_user_id: str,
    base_url: str,
) -> None:
    if not bot_id or len(bot_id) > 64 or any(ch.isspace() for ch in bot_id):
        raise AppError(422, "invalid_wechat_bot_id", "Invalid WeChat bot identifier")
    if not bot_token or not ilink_user_id or len(ilink_user_id) > 192:
        raise AppError(422, "invalid_wechat_credentials", "Incomplete WeChat bot credentials")

    conflict = db.scalar(
        select(IMChannelConfig).where(
            IMChannelConfig.provider == "wechat",
            IMChannelConfig.app_id == bot_id,
            IMChannelConfig.user_id != context.principal.user_id,
        )
    )
    if conflict is not None:
        raise AppError(409, "wechat_bot_in_use", "This WeChat bot is already bound to another user")

    encrypted = encrypt_provider_secret(
        settings,
        encode_wechat_secret_payload(
            bot_token=bot_token,
            base_url=base_url,
            ilink_user_id=ilink_user_id,
        ),
    )

    existing = db.scalar(
        select(IMChannelConfig).where(
            IMChannelConfig.provider == "wechat",
            IMChannelConfig.user_id == context.principal.user_id,
        )
    )
    if existing is None:
        cfg = IMChannelConfig(
            provider="wechat",
            workspace_id=context.workspace_id,
            user_id=context.principal.user_id,
            app_id=bot_id,
            secret_ciphertext=encrypted.ciphertext,
            secret_algorithm=encrypted.algorithm,
            secret_key_provider=encrypted.key_provider,
            secret_key_version=encrypted.key_version,
            enabled=True,
        )
        db.add(cfg)
        db.flush()
    else:
        cfg = existing
        if existing.app_id != bot_id or existing.workspace_id != context.workspace_id:
            for model in (IMBinding, IMBindingCode):
                db.execute(
                    delete(model).where(
                        model.connection.like("wechat:%"),
                        model.workspace_id == context.workspace_id,
                        model.user_id == context.principal.user_id,
                    )
                )
        existing.workspace_id = context.workspace_id
        existing.app_id = bot_id
        existing.enabled = True
        existing.secret_ciphertext = encrypted.ciphertext
        existing.secret_algorithm = encrypted.algorithm
        existing.secret_key_provider = encrypted.key_provider
        existing.secret_key_version = encrypted.key_version
        db.flush()

    state = db.get(IMChannelState, cfg.id)
    if state is None:
        state = IMChannelState(config_id=cfg.id)
        db.add(state)
    state.sync_buf = ""
    state.session_expired = False
    state.last_error = None

    connection = f"wechat:{bot_id}"
    binding = db.scalar(
        select(IMBinding).where(
            IMBinding.connection == connection,
            IMBinding.user_id == context.principal.user_id,
        )
    )
    if binding is None:
        db.execute(
            delete(IMBinding).where(
                IMBinding.connection.like("wechat:%"),
                IMBinding.user_id == context.principal.user_id,
            )
        )
        db.add(
            IMBinding(
                connection=connection,
                sender=ilink_user_id,
                workspace_id=context.workspace_id,
                user_id=context.principal.user_id,
            )
        )
    elif binding.sender != ilink_user_id:
        binding.sender = ilink_user_id
        binding.workspace_id = context.workspace_id

    db.commit()
    wechat_listener_manager.wake()


def _status_payload(db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    return _feishu_status(db, settings, context.workspace_id, context.principal.user_id, _is_personal_workspace(context))


def _has_active_inbound(db: DB, binding: IMBinding | None) -> bool:
    if binding is None:
        return False
    cutoff = utc_now() - timedelta(minutes=10)
    active = db.scalar(
        select(IMInbound.id)
        .where(
            IMInbound.binding_id == binding.id,
            IMInbound.status == "queued",
            IMInbound.created_at >= cutoff,
        )
        .limit(1)
    )
    return active is not None


def _feishu_status(db, settings, workspace_id: str, user_id: str, private: bool) -> dict:
    connection, user_cfg = (
        feishu_connection_for_user(db, user_id=user_id, workspace_id=workspace_id)
        if settings.durable_queue_enabled
        else (None, None)
    )
    binding = (
        db.scalar(
            select(IMBinding).where(
                IMBinding.connection == connection,
                IMBinding.workspace_id == workspace_id,
                IMBinding.user_id == user_id,
            )
        )
        if connection
        else None
    )
    if user_cfg is not None:
        runtime = feishu_listener_manager.get_status(user_cfg.id)
    elif connection:
        runtime = {
            "connection_status": "connected",
            "last_error": None,
            "retry_count": 0,
            "next_retry_in": None,
        }
    else:
        runtime = {
            "connection_status": "disconnected",
            "last_error": None,
            "retry_count": 0,
            "next_retry_in": None,
        }
    try:
        from app.services.feishu_oauth import get_feishu_oauth_status

        oauth_status = get_feishu_oauth_status(db, workspace_id=workspace_id, user_id=user_id)
    except Exception:
        oauth_status = {"authorized": False, "name": None, "open_id": None, "scope": "", "expires_at": None}
    card_actions_enabled = False
    if user_cfg is not None:
        try:
            card_actions_enabled = decrypt_feishu_credentials_with_actions(settings, user_cfg)[2]
        except Exception:
            pass
    return {
        "configured": bool(connection),
        "personal_workspace": private,
        "bound": binding is not None,
        "session_id": binding.session_id if binding else None,
        "preferred_provider_id": binding.preferred_provider_id if binding else None,
        "preferred_model_id": binding.preferred_model_id if binding else None,
        "active_reply_in_progress": _has_active_inbound(db, binding),
        "config_source": "user" if user_cfg is not None else ("env" if connection else None),
        "app_id": user_cfg.app_id if user_cfg is not None else (connection.removeprefix("feishu:") if connection else None),
        "oauth_status": oauth_status,
        "card_actions_enabled": card_actions_enabled,
        **runtime,
    }


def _wechat_status_payload(db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    return _wechat_status(db, settings, context.workspace_id, context.principal.user_id, _is_personal_workspace(context))


def _wechat_status(db, settings, workspace_id: str, user_id: str, private: bool) -> dict:
    connection, user_cfg = (
        wechat_connection_for_user(db, user_id=user_id, workspace_id=workspace_id)
        if settings.durable_queue_enabled
        else (None, None)
    )
    binding = (
        db.scalar(
            select(IMBinding).where(
                IMBinding.connection == connection,
                IMBinding.workspace_id == workspace_id,
                IMBinding.user_id == user_id,
            )
        )
        if connection
        else None
    )
    state = db.get(IMChannelState, user_cfg.id) if user_cfg is not None else None
    session_expired = bool(state.session_expired) if state is not None else False
    if user_cfg is not None:
        if session_expired:
            runtime = {
                "connection_status": "expired",
                "last_error": state.last_error if state is not None else "微信登录态已失效，请重新扫码登录。",
                "retry_count": 0,
                "next_retry_in": None,
            }
        else:
            runtime = wechat_listener_manager.get_status(user_cfg.id)
            if runtime["last_error"] is None and state is not None and state.last_error:
                runtime["last_error"] = state.last_error
    else:
        runtime = {
            "connection_status": "disconnected",
            "last_error": None,
            "retry_count": 0,
            "next_retry_in": None,
        }
    return {
        "configured": bool(connection),
        "personal_workspace": private,
        "bound": binding is not None,
        "session_id": binding.session_id if binding else None,
        "preferred_provider_id": binding.preferred_provider_id if binding else None,
        "preferred_model_id": binding.preferred_model_id if binding else None,
        "active_reply_in_progress": _has_active_inbound(db, binding),
        "bot_id": user_cfg.app_id if user_cfg is not None else None,
        "session_expired": session_expired,
        **runtime,
    }


def connector_widget_status(db, settings, workspace_id: str, user_id: str) -> dict:
    workspace = db.get(Workspace, workspace_id)
    if workspace is None or workspace.workspace_kind != "personal" or workspace.owner_user_id != user_id:
        return {"available": False, "reason": "personal_workspace_required"}
    if not settings.durable_queue_enabled:
        return {"available": False, "reason": "durable_queue_disabled"}
    feishu = _feishu_status(db, settings, workspace_id, user_id, True)
    wechat = _wechat_status(db, settings, workspace_id, user_id, True)
    return {
        "available": True, "observed_at": utc_now().isoformat(),
        "feishu": {key: feishu[key] for key in ("connection_status", "bound")},
        "wechat": {key: wechat[key] for key in ("connection_status", "bound")},
    }


@router.get("/feishu")
def status(db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    return _status_payload(db, context, settings)


@router.post("/feishu/reconnect")
def reconnect_feishu(db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    _require_personal_workspace(context)
    if not settings.durable_queue_enabled:
        raise AppError(503, "durable_queue_disabled", "Durable queue must be enabled for IM channels")
    cfg = feishu_config_for_user(db, user_id=context.principal.user_id, workspace_id=context.workspace_id)
    if cfg is not None:
        feishu_listener_manager.retry_now(cfg.id)
    return _status_payload(db, context, settings)


@router.put("/feishu/config")
def save_config(body: FeishuConfigRequest, db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    _require_personal_workspace(context)
    if not settings.durable_queue_enabled:
        raise AppError(503, "durable_queue_disabled", "Durable queue must be enabled for IM channels")
    app_id = body.app_id.strip()
    if not app_id or len(app_id) > 56 or any(ch.isspace() for ch in app_id):
        raise AppError(422, "invalid_feishu_app_id", "Feishu App ID must be 1-56 non-whitespace characters")
    app_secret = body.app_secret.strip() if body.app_secret is not None else ""
    _upsert_feishu_config(db, context, settings, app_id=app_id, app_secret=app_secret,
        card_actions_enabled=body.card_actions_enabled)
    return _status_payload(db, context, settings)


@router.delete("/feishu/config")
def delete_config(db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    _require_personal_workspace(context)
    cfg = feishu_config_for_user(db, user_id=context.principal.user_id, workspace_id=context.workspace_id)
    if cfg is not None:
        db.delete(cfg)
    for model in (IMBinding, IMBindingCode):
        db.execute(
            delete(model).where(
                model.connection.like("feishu:%"),
                model.workspace_id == context.workspace_id,
                model.user_id == context.principal.user_id,
            )
        )
    db.commit()
    feishu_listener_manager.wake()
    return _status_payload(db, context, settings)


@router.post("/feishu/qr", status_code=201)
def start_feishu_qr(
    context: CurrentWorkspace,
    settings: AppSettings,
    body: FeishuQrStartRequest | None = None,
) -> dict:
    _require_personal_workspace(context)
    if not settings.durable_queue_enabled:
        raise AppError(503, "durable_queue_disabled", "Durable queue must be enabled for IM channels")
    domain = body.domain if body is not None else "feishu"
    return feishu_qr_manager.start(
        user_id=context.principal.user_id,
        workspace_id=context.workspace_id,
        domain=domain,
    )


@router.get("/feishu/qr/{qr_session_id}")
def poll_feishu_qr(qr_session_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    _require_personal_workspace(context)
    if not settings.durable_queue_enabled:
        raise AppError(503, "durable_queue_disabled", "Durable queue must be enabled for IM channels")
    result = feishu_qr_manager.poll(
        qr_session_id,
        user_id=context.principal.user_id,
        workspace_id=context.workspace_id,
    )
    if result.get("status") != "confirmed":
        return result

    _upsert_feishu_config(
        db,
        context,
        settings,
        app_id=result["app_id"],
        app_secret=result["app_secret"],
        domain=result.get("domain", "feishu"),
        auto_bind_open_id=result.get("open_id"),
    )
    feishu_qr_manager.consume(
        qr_session_id,
        user_id=context.principal.user_id,
        workspace_id=context.workspace_id,
    )
    return {
        "status": "confirmed",
        "channel_status": _status_payload(db, context, settings),
    }


@router.delete("/feishu/qr/{qr_session_id}")
def cancel_feishu_qr(qr_session_id: str, context: CurrentWorkspace) -> dict:
    _require_personal_workspace(context)
    feishu_qr_manager.cancel(
        qr_session_id,
        user_id=context.principal.user_id,
        workspace_id=context.workspace_id,
    )
    return {"cancelled": True}


@router.post("/feishu/binding-code", status_code=201)
def create_code(db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    _require_personal_workspace(context)
    connection, _ = (
        feishu_connection_for_user(
            db,
            user_id=context.principal.user_id,
            workspace_id=context.workspace_id,
        )
        if settings.durable_queue_enabled
        else (None, None)
    )
    if connection is None:
        raise AppError(503, "feishu_not_configured", "Feishu bot is not configured")
    return {"code": issue_code(db, context, connection), "expires_in": 600}


@router.delete("/feishu/binding")
def unbind(db: DB, context: CurrentWorkspace) -> dict:
    for model in (IMBinding, IMBindingCode):
        db.execute(
            delete(model).where(
                model.connection.like("feishu:%"),
                model.workspace_id == context.workspace_id,
                model.user_id == context.principal.user_id,
            )
        )
    db.commit()
    return {"bound": False}


@router.get("/wechat")
def wechat_status(db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    return _wechat_status_payload(db, context, settings)


@router.post("/wechat/reconnect")
def reconnect_wechat(db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    _require_personal_workspace(context)
    if not settings.durable_queue_enabled:
        raise AppError(503, "durable_queue_disabled", "Durable queue must be enabled for IM channels")
    cfg = wechat_config_for_user(db, user_id=context.principal.user_id, workspace_id=context.workspace_id)
    if cfg is not None:
        state = db.get(IMChannelState, cfg.id)
        if not (state and state.session_expired):
            wechat_listener_manager.retry_now(cfg.id)
    return _wechat_status_payload(db, context, settings)


@router.post("/wechat/qr", status_code=201)
def start_wechat_qr(context: CurrentWorkspace, settings: AppSettings) -> dict:
    _require_personal_workspace(context)
    if not settings.durable_queue_enabled:
        raise AppError(503, "durable_queue_disabled", "Durable queue must be enabled for IM channels")
    return wechat_qr_manager.start(
        user_id=context.principal.user_id,
        workspace_id=context.workspace_id,
    )


@router.get("/wechat/qr/{qr_session_id}")
def poll_wechat_qr(qr_session_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    _require_personal_workspace(context)
    if not settings.durable_queue_enabled:
        raise AppError(503, "durable_queue_disabled", "Durable queue must be enabled for IM channels")
    state = wechat_qr_manager.get_status(
        qr_session_id,
        user_id=context.principal.user_id,
        workspace_id=context.workspace_id,
    )
    if state.get("status") != "confirmed":
        return state

    result = state.get("result") or {}
    _upsert_wechat_config(
        db,
        context,
        settings,
        bot_id=str(result.get("bot_id") or "").strip(),
        bot_token=str(result.get("bot_token") or "").strip(),
        ilink_user_id=str(result.get("ilink_user_id") or "").strip(),
        base_url=str(result.get("base_url") or "").strip(),
    )
    wechat_qr_manager.consume(
        qr_session_id,
        user_id=context.principal.user_id,
        workspace_id=context.workspace_id,
    )
    return {
        "status": "confirmed",
        "channel_status": _wechat_status_payload(db, context, settings),
    }


@router.delete("/wechat/qr/{qr_session_id}")
def cancel_wechat_qr(qr_session_id: str, context: CurrentWorkspace) -> dict:
    _require_personal_workspace(context)
    wechat_qr_manager.cancel(
        qr_session_id,
        user_id=context.principal.user_id,
        workspace_id=context.workspace_id,
    )
    return {"cancelled": True}


@router.delete("/wechat/config")
def delete_wechat_config(db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    _require_personal_workspace(context)
    cfg = wechat_config_for_user(db, user_id=context.principal.user_id, workspace_id=context.workspace_id)
    if cfg is not None:
        db.execute(delete(IMChannelState).where(IMChannelState.config_id == cfg.id))
        db.delete(cfg)
    for model in (IMBinding, IMBindingCode):
        db.execute(
            delete(model).where(
                model.connection.like("wechat:%"),
                model.workspace_id == context.workspace_id,
                model.user_id == context.principal.user_id,
            )
        )
    db.commit()
    wechat_listener_manager.wake()
    return _wechat_status_payload(db, context, settings)


class ImBindingModelRequest(BaseModel):
    provider_id: str | None = Field(default=None, max_length=128)
    model_id: str | None = Field(default=None, max_length=160)


class ImProactiveAttachmentRequest(BaseModel):
    file_id: str = Field(..., min_length=1, max_length=64)
    kind: Literal["auto", "image", "file", "audio", "video"] = "auto"
    filename: str | None = Field(default=None, max_length=255)


class ImProactiveSendRequest(BaseModel):
    text: str | None = Field(default=None, max_length=16000)
    file_ids: list[str] = Field(default_factory=list, max_length=10)
    attachments: list[ImProactiveAttachmentRequest] = Field(default_factory=list, max_length=10)
    voice_text: str | None = Field(default=None, max_length=3000)
    html_content: str | None = Field(default=None, max_length=100000)
    idempotency_key: str | None = Field(default=None, max_length=128)


def _update_binding_model(
    db: DB,
    context: CurrentWorkspace,
    connection: str | None,
    body: ImBindingModelRequest,
    *,
    sender: str | None = None,
) -> dict:
    if not connection:
        raise AppError(404, "im_channel_not_configured", "IM channel is not configured")
    binding = db.scalar(
        select(IMBinding).where(
            IMBinding.connection == connection,
            IMBinding.workspace_id == context.workspace_id,
            IMBinding.user_id == context.principal.user_id,
        )
    )
    if binding is None or (sender is not None and binding.sender != sender):
        raise AppError(404, "im_binding_not_found", "IM channel binding not found")
    binding.preferred_provider_id = body.provider_id.strip() if body.provider_id and body.provider_id.strip() else None
    binding.preferred_model_id = body.model_id.strip() if body.model_id and body.model_id.strip() else None
    db.commit()
    return {
        "preferred_provider_id": binding.preferred_provider_id,
        "preferred_model_id": binding.preferred_model_id,
    }


@router.patch("/feishu/model")
def update_feishu_binding_model(
    body: ImBindingModelRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    _require_personal_workspace(context)
    connection, _ = (
        feishu_connection_for_user(db, user_id=context.principal.user_id, workspace_id=context.workspace_id)
        if settings.durable_queue_enabled
        else (None, None)
    )
    return _update_binding_model(db, context, connection, body)


@router.patch("/wechat/model")
def update_wechat_binding_model(
    body: ImBindingModelRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    _require_personal_workspace(context)
    connection, _ = (
        wechat_connection_for_user(db, user_id=context.principal.user_id, workspace_id=context.workspace_id)
        if settings.durable_queue_enabled
        else (None, None)
    )
    return _update_binding_model(db, context, connection, body)


@router.get("/proactive/status")
def proactive_status(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    _require_personal_workspace(context)
    return get_proactive_im_status(
        db,
        settings,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
    )


@router.post("/{provider}/send")
def proactive_send(
    provider: Literal["wechat", "feishu", "all"],
    body: ImProactiveSendRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    _require_personal_workspace(context)
    attachments = [item.model_dump() for item in body.attachments]
    seen = {item["file_id"] for item in attachments}
    for fid in body.file_ids:
        clean = fid.strip()
        if clean and clean not in seen:
            attachments.append({"file_id": clean, "kind": "auto"})
            seen.add(clean)
    return proactive_send_im(
        db,
        settings,
        context,
        channel=provider,
        text=body.text,
        attachments=attachments,
        voice_text=body.voice_text,
        html_content=body.html_content,
        idempotency_key=body.idempotency_key,
        source_kind="direct_send",
        sender_role="operator",
    )


class ChannelHubSendRequest(BaseModel):
    mode: Literal["direct", "agent"] = "direct"
    intelligent_ui: bool = False
    text: str | None = Field(default=None, max_length=16000)
    file_ids: list[str] = Field(default_factory=list, max_length=10)
    attachments: list[ImProactiveAttachmentRequest] = Field(default_factory=list, max_length=10)
    provider_id: str | None = Field(default=None, max_length=64)
    model_id: str | None = Field(default=None, max_length=160)
    idempotency_key: str | None = Field(default=None, max_length=128)


@router.get("/hub/conversations")
def hub_conversations(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    return list_hub_conversations(
        db,
        settings,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
    )


@router.delete("/hub/conversations/{conversation_id}")
def hub_delete_conversation(
    conversation_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> dict:
    _require_personal_workspace(context)
    delete_hub_conversation(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        conversation_id=conversation_id,
    )
    return {"ok": True}


@router.patch("/hub/conversations/{conversation_id}/model")
def hub_update_conversation_model(
    conversation_id: str,
    body: ImBindingModelRequest,
    db: DB,
    context: CurrentWorkspace,
) -> dict:
    _require_personal_workspace(context)
    conversation = db.scalar(
        select(ChannelConversation).where(
            ChannelConversation.id == conversation_id,
            ChannelConversation.workspace_id == context.workspace_id,
            ChannelConversation.user_id == context.principal.user_id,
            ChannelConversation.hidden_from_hub.is_(False),
        )
    )
    if conversation is None:
        raise AppError(404, "channel_conversation_not_found", "Channel conversation not found")
    return _update_binding_model(
        db, context, conversation.connection, body,
        sender=conversation.external_conversation_id,
    )


@router.get("/hub/conversations/{conversation_id}/messages")
def hub_messages(
    conversation_id: str,
    db: DB,
    context: CurrentWorkspace,
    q: str | None = Query(default=None, max_length=200),
    limit: int = Query(default=80, ge=1, le=200),
) -> dict:
    _require_personal_workspace(context)
    return list_hub_messages(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        conversation_id=conversation_id,
        q=q,
        limit=limit,
    )


@router.post("/hub/conversations/{conversation_id}/send")
def hub_send(
    conversation_id: str,
    body: ChannelHubSendRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    _require_personal_workspace(context)
    attachments = [item.model_dump() for item in body.attachments]
    seen = {item["file_id"] for item in attachments}
    for fid in body.file_ids:
        clean = fid.strip()
        if clean and clean not in seen:
            attachments.append({"file_id": clean, "kind": "auto"})
            seen.add(clean)
    return send_hub_message(
        db,
        settings,
        context,
        conversation_id=conversation_id,
        mode=body.mode,
        intelligent_ui=body.intelligent_ui,
        text=body.text,
        attachments=attachments,
        provider_id=body.provider_id,
        model_id=body.model_id,
        idempotency_key=body.idempotency_key,
    )


class ChannelAgentBindingRequest(BaseModel):
    agent_identity_id: str | None = Field(default=None, max_length=64)


@router.patch("/hub/conversations/{conversation_id}/agent")
def hub_bind_conversation_agent(
    conversation_id: str,
    body: ChannelAgentBindingRequest,
    db: DB,
    context: CurrentWorkspace,
) -> dict:
    _require_personal_workspace(context)
    return set_channel_agent_binding(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        conversation_id=conversation_id,
        agent_identity_id=body.agent_identity_id,
    )


@router.patch("/channels/{platform}/agent")
def bind_platform_agent(
    platform: Literal["wechat", "feishu"],
    body: ChannelAgentBindingRequest,
    db: DB,
    context: CurrentWorkspace,
) -> dict:
    _require_personal_workspace(context)
    return set_channel_agent_binding(
        db,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        platform=platform,
        agent_identity_id=body.agent_identity_id,
    )


@router.post("/hub/messages/{message_id}/retry")
def hub_retry_message(
    message_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    _require_personal_workspace(context)
    return retry_hub_message(
        db,
        settings,
        context,
        message_id=message_id,
    )


class FeishuOAuthStartRequest(BaseModel):
    redirect_uri: str | None = Field(default=None, max_length=512)
    scope: str | None = Field(default=None, max_length=2000)
    read_features: list[Literal["drive", "document", "task", "calendar"]] | None = Field(default=None, max_length=4)
    write_features: list[Literal["document", "drive"]] | None = Field(default=None, max_length=2)


def _feishu_callback_url(request: Request, settings: AppSettings) -> str:
    callback = request.url_for("feishu_oauth_callback")
    callback_path = str(request.app.url_path_for("feishu_oauth_callback"))
    configured = settings.feishu_oauth_redirect_uri.strip()
    redirect_uri = configured or str(callback)
    try:
        parsed = urlsplit(redirect_uri)
        if (
            parsed.scheme in {"http", "https"}
            and parsed.hostname
            and parsed.username is None
            and parsed.password is None
            and not parsed.query
            and not parsed.fragment
            and not any(ch.isspace() for ch in redirect_uri)
            and parsed.path.endswith(callback_path)
            and not any(ch in redirect_uri for ch in "\\?#")
        ):
            return redirect_uri
    except ValueError:
        pass
    raise AppError(
        500, "feishu_oauth_callback_misconfigured",
        "飞书授权回调地址无效，请检查服务端的 LEARNGRAPH_FEISHU_OAUTH_REDIRECT_URI 配置。",
    )


@router.get("/feishu/oauth/setup")
def feishu_oauth_setup(request: Request, db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    _require_personal_workspace(context)
    from app.services.feishu_oauth import get_oauth_setup

    return get_oauth_setup(
        db, settings,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        redirect_uri=_feishu_callback_url(request, settings),
    )


@router.get("/feishu/oauth/status")
def feishu_oauth_status(db: DB, context: CurrentWorkspace) -> dict:
    _require_personal_workspace(context)
    from app.services.feishu_oauth import get_feishu_oauth_status

    return get_feishu_oauth_status(db, workspace_id=context.workspace_id, user_id=context.principal.user_id)


@router.post("/feishu/oauth/start")
def start_feishu_oauth(
    request: Request,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    body: FeishuOAuthStartRequest | None = None,
) -> dict:
    _require_personal_workspace(context)
    from app.services.feishu_oauth import build_authorize_url

    redirect_uri = _feishu_callback_url(request, settings)
    if body and body.redirect_uri and body.redirect_uri.strip() != redirect_uri:
        raise AppError(422, "feishu_oauth_callback_mismatch", "请使用 LearnGraph 设置中显示的飞书授权回调地址。")
    return build_authorize_url(
        db,
        settings,
        workspace_id=context.workspace_id,
        user_id=context.principal.user_id,
        redirect_uri=redirect_uri,
        scope=body.scope if body else None,
        read_features=body.read_features if body else None,
        write_features=body.write_features if body else None,
    )


def _feishu_callback_page(title: str, message: str, status_code: int = 200) -> HTMLResponse:
    return HTMLResponse(
        f'<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
        f'<meta name="viewport" content="width=device-width, initial-scale=1">'
        f'<title>{escape(title)}</title></head>'
        f'<body style="font-family:sans-serif;padding:32px;text-align:center">'
        f'<h2>{escape(title)}</h2><p>{escape(message)}</p></body></html>',
        status_code=status_code,
        headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"},
    )


@router.get("/feishu/oauth/callback", name="feishu_oauth_callback")
def feishu_oauth_callback(
    db: DB,
    settings: AppSettings,
    code: str = Query(default=""),
    state: str = Query(default=""),
    error: str = Query(default=""),
) -> HTMLResponse:
    from app.services.feishu_oauth import discard_oauth_state, exchange_code_for_token

    if error:
        if not discard_oauth_state(state):
            return _feishu_callback_page("授权会话已失效", "请返回 LearnGraph 重新发起授权。", 400)
        return _feishu_callback_page("飞书授权未完成", "你可以关闭此标签页，返回 LearnGraph 重新发起授权。", 400)
    if not code or not state:
        return _feishu_callback_page("缺少授权参数", "请返回 LearnGraph 重新发起授权。", 400)

    try:
        token_row = exchange_code_for_token(db, settings, code=code, state=state)
    except AppError as exc:
        return _feishu_callback_page("飞书授权失败", exc.message, exc.status_code)
    who = token_row.name or token_row.open_id or "飞书用户"
    return _feishu_callback_page("飞书办公生态授权成功", f"已授权账号：{who}。可以关闭此标签页并返回 LearnGraph。")


@router.delete("/feishu/oauth")
def delete_feishu_oauth(db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    _require_personal_workspace(context)
    from app.services.feishu_oauth import revoke_feishu_oauth

    revoke_feishu_oauth(db, workspace_id=context.workspace_id, user_id=context.principal.user_id)
    return _status_payload(db, context, settings)
