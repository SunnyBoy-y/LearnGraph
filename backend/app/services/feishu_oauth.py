"""Feishu User OAuth 2.0 & Dual-Identity Token Manager."""
from __future__ import annotations

from datetime import timedelta, timezone
import secrets
import threading
import time
from urllib.parse import urlencode

import httpx
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.errors import AppError
from app.domain.im_models import FeishuUserOAuthToken, IMChannelConfig
from app.domain.models import utc_now
from app.services.im_channels import decrypt_feishu_credentials, feishu_config_for_user
from app.services.im_feishu import _tenant_token, accounts_base, open_api_base
from app.services.provider_secrets import decrypt_secret_fields, encrypt_provider_secret

DEFAULT_FEISHU_OAUTH_SCOPES = (
    "offline_access "
    "docx:document docx:document:readonly "
    "drive:drive drive:drive:readonly "
    "wiki:wiki wiki:wiki:readonly "
    "bitable:app bitable:app:readonly "
    "sheets:spreadsheet sheets:spreadsheet:readonly "
    "calendar:calendar calendar:calendar:readonly "
    "task:task:read task:task:write task:tasklist:read task:tasklist:write "
    "contact:user.base:readonly"
)


class _OAuthStateStore:
    """In-memory short-lived state store for Feishu OAuth CSRF protection."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._states: dict[str, dict] = {}

    def issue(self, *, workspace_id: str, user_id: str, redirect_uri: str, domain: str) -> str:
        state = secrets.token_urlsafe(24)
        now = time.monotonic()
        with self._lock:
            expired = [k for k, v in self._states.items() if now - v["created_at"] > 600]
            for k in expired:
                self._states.pop(k, None)
            self._states[state] = {
                "workspace_id": workspace_id,
                "user_id": user_id,
                "redirect_uri": redirect_uri,
                "domain": domain,
                "created_at": now,
            }
        return state

    def pop(self, state: str) -> dict | None:
        with self._lock:
            entry = self._states.pop(state, None)
        if not entry:
            return None
        if time.monotonic() - entry["created_at"] > 600:
            return None
        return entry


_oauth_states = _OAuthStateStore()


def _resolve_feishu_app(db: Session, settings: Settings, *, workspace_id: str, user_id: str) -> tuple[str, str, str]:
    cfg = feishu_config_for_user(db, user_id=user_id, workspace_id=workspace_id)
    if cfg is not None:
        app_secret, domain = decrypt_feishu_credentials(settings, cfg)
        return cfg.app_id, app_secret, domain
    import os

    env_id = (os.environ.get("LEARNGRAPH_FEISHU_APP_ID") or "").strip()
    env_secret = (os.environ.get("LEARNGRAPH_FEISHU_APP_SECRET") or "").strip()
    if env_id and env_secret:
        return env_id, env_secret, "feishu"
    raise AppError(404, "feishu_not_configured", "请先在「设置 → 消息渠道 → 飞书」配置或扫码接入飞书应用。")


def build_authorize_url(
    db: Session,
    settings: Settings,
    *,
    workspace_id: str,
    user_id: str,
    redirect_uri: str,
    scope: str | None = None,
) -> dict:
    app_id, _app_secret, domain = _resolve_feishu_app(db, settings, workspace_id=workspace_id, user_id=user_id)
    state = _oauth_states.issue(workspace_id=workspace_id, user_id=user_id, redirect_uri=redirect_uri, domain=domain)
    base = accounts_base(domain)
    params = {
        "client_id": app_id,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": (scope or DEFAULT_FEISHU_OAUTH_SCOPES).strip(),
        "state": state,
    }
    return {
        "authorize_url": f"{base}/open-apis/authen/v1/authorize?{urlencode(params)}",
        "state": state,
        "domain": domain,
    }


def _save_token_row(
    db: Session,
    settings: Settings,
    *,
    workspace_id: str,
    user_id: str,
    domain: str,
    access_token: str,
    refresh_token: str,
    expires_in: int,
    refresh_expires_in: int | None,
    scope: str,
    open_id: str | None = None,
    union_id: str | None = None,
    name: str | None = None,
) -> FeishuUserOAuthToken:
    now = utc_now()
    enc_access = encrypt_provider_secret(settings, access_token)
    enc_refresh = encrypt_provider_secret(settings, refresh_token) if refresh_token else None
    row = db.scalar(
        select(FeishuUserOAuthToken).where(
            FeishuUserOAuthToken.workspace_id == workspace_id,
            FeishuUserOAuthToken.user_id == user_id,
        )
    )
    exp_at = now + timedelta(seconds=max(60, int(expires_in or 7200)))
    ref_exp_at = (now + timedelta(seconds=int(refresh_expires_in))) if refresh_expires_in else None
    if row is None:
        row = FeishuUserOAuthToken(
            workspace_id=workspace_id,
            user_id=user_id,
            domain=domain,
            open_id=open_id,
            union_id=union_id,
            name=name,
            scope=scope,
            access_token_ciphertext=enc_access.ciphertext,
            refresh_token_ciphertext=enc_refresh.ciphertext if enc_refresh else "",
            secret_algorithm=enc_access.algorithm,
            secret_key_provider=enc_access.key_provider,
            secret_key_version=enc_access.key_version,
            expires_at=exp_at,
            refresh_expires_at=ref_exp_at,
        )
        db.add(row)
    else:
        row.domain = domain
        if open_id:
            row.open_id = open_id
        if union_id:
            row.union_id = union_id
        if name:
            row.name = name
        if scope:
            row.scope = scope
        row.access_token_ciphertext = enc_access.ciphertext
        if enc_refresh:
            row.refresh_token_ciphertext = enc_refresh.ciphertext
        row.secret_algorithm = enc_access.algorithm
        row.secret_key_provider = enc_access.key_provider
        row.secret_key_version = enc_access.key_version
        row.expires_at = exp_at
        if ref_exp_at:
            row.refresh_expires_at = ref_exp_at
    db.commit()
    db.refresh(row)
    return row


def exchange_code_for_token(
    db: Session,
    settings: Settings,
    *,
    code: str,
    state: str,
) -> FeishuUserOAuthToken:
    entry = _oauth_states.pop(state)
    if not entry:
        raise AppError(400, "feishu_oauth_state_invalid", "飞书授权状态已过期或无效，请重新发起授权。")
    workspace_id = entry["workspace_id"]
    user_id = entry["user_id"]
    app_id, app_secret, domain = _resolve_feishu_app(db, settings, workspace_id=workspace_id, user_id=user_id)
    api_base = open_api_base(domain)
    try:
        with httpx.Client(timeout=15, follow_redirects=False) as client:
            resp = client.post(
                f"{api_base}/authen/v2/oauth/token",
                json={
                    "grant_type": "authorization_code",
                    "client_id": app_id,
                    "client_secret": app_secret,
                    "code": code,
                    "redirect_uri": entry["redirect_uri"],
                },
            )
            data = resp.json() if resp.content else {}
            if resp.status_code >= 400 or (isinstance(data, dict) and data.get("code", 0) != 0 and not data.get("access_token")):
                # Fallback to v1 oidc/access_token when v2 is unavailable
                t_token = _tenant_token(client, api_base, app_id=app_id, app_secret=app_secret)
                v1 = client.post(
                    f"{api_base}/authen/v1/oidc/access_token",
                    headers={"Authorization": f"Bearer {t_token}"},
                    json={"grant_type": "authorization_code", "code": code},
                )
                v1_data = v1.json() if v1.content else {}
                if v1.status_code >= 400 or v1_data.get("code", 0) != 0:
                    msg = str(v1_data.get("msg") or v1_data.get("error_description") or data.get("error_description") or "飞书 OAuth 换取 Token 失败")
                    raise AppError(422, "feishu_oauth_exchange_failed", msg)
                token_payload = v1_data.get("data") or {}
            else:
                token_payload = data.get("data") if isinstance(data.get("data"), dict) else data

            access_token = str(token_payload.get("access_token") or "").strip()
            refresh_token = str(token_payload.get("refresh_token") or "").strip()
            if not access_token:
                raise AppError(422, "feishu_oauth_exchange_failed", "飞书未返回有效的 access_token")
            expires_in = int(token_payload.get("expires_in") or 7200)
            refresh_expires_in = token_payload.get("refresh_expires_in") or token_payload.get("refresh_token_expires_in")
            scope = str(token_payload.get("scope") or "").strip()

            open_id = None
            union_id = None
            name = None
            try:
                u_resp = client.get(
                    f"{api_base}/authen/v1/user_info",
                    headers={"Authorization": f"Bearer {access_token}"},
                )
                u_data = u_resp.json().get("data") if u_resp.status_code == 200 else None
                if isinstance(u_data, dict):
                    open_id = str(u_data.get("open_id") or "").strip() or None
                    union_id = str(u_data.get("union_id") or "").strip() or None
                    name = str(u_data.get("name") or "").strip() or None
            except Exception:
                pass
    except AppError:
        raise
    except (httpx.TransportError, ValueError) as exc:
        raise AppError(503, "feishu_unavailable", "无法连接飞书 OAuth 服务") from exc

    return _save_token_row(
        db,
        settings,
        workspace_id=workspace_id,
        user_id=user_id,
        domain=domain,
        access_token=access_token,
        refresh_token=refresh_token,
        expires_in=expires_in,
        refresh_expires_in=int(refresh_expires_in) if refresh_expires_in else None,
        scope=scope,
        open_id=open_id,
        union_id=union_id,
        name=name,
    )


def get_valid_user_access_token(
    db: Session,
    settings: Settings,
    *,
    workspace_id: str,
    user_id: str,
) -> tuple[str, str]:
    """Return (user_access_token, domain), refreshing automatically if near expiry."""
    row = db.scalar(
        select(FeishuUserOAuthToken).where(
            FeishuUserOAuthToken.workspace_id == workspace_id,
            FeishuUserOAuthToken.user_id == user_id,
        )
    )
    if row is None:
        raise AppError(
            403,
            "feishu_user_oauth_required",
            "尚未完成飞书个人 OAuth 授权，请在「设置 → 消息渠道 → 飞书 → 飞书个人生态授权」点击授权后再试。",
        )
    access_token = decrypt_secret_fields(
        settings,
        ciphertext=row.access_token_ciphertext,
        algorithm=row.secret_algorithm,
        key_provider=row.secret_key_provider,
        key_version=row.secret_key_version,
    )
    exp = row.expires_at.replace(tzinfo=timezone.utc) if row.expires_at.tzinfo is None else row.expires_at
    if exp > utc_now() + timedelta(minutes=5):
        return access_token, row.domain or "feishu"

    if not row.refresh_token_ciphertext:
        raise AppError(403, "feishu_user_oauth_expired", "飞书个人授权已过期且无刷新凭据，请重新授权。")
    refresh_token = decrypt_secret_fields(
        settings,
        ciphertext=row.refresh_token_ciphertext,
        algorithm=row.secret_algorithm,
        key_provider=row.secret_key_provider,
        key_version=row.secret_key_version,
    )
    app_id, app_secret, domain = _resolve_feishu_app(db, settings, workspace_id=workspace_id, user_id=user_id)
    api_base = open_api_base(domain)
    try:
        with httpx.Client(timeout=15, follow_redirects=False) as client:
            t_token = _tenant_token(client, api_base, app_id=app_id, app_secret=app_secret)
            r_resp = client.post(
                f"{api_base}/authen/v1/oidc/refresh_access_token",
                headers={"Authorization": f"Bearer {t_token}"},
                json={"grant_type": "refresh_token", "refresh_token": refresh_token},
            )
            r_data = r_resp.json() if r_resp.content else {}
            if r_resp.status_code >= 400 or r_data.get("code", 0) != 0:
                raise AppError(403, "feishu_user_oauth_expired", "飞书个人授权已过期，请在设置中重新授权。")
            payload = r_data.get("data") or {}
            new_access = str(payload.get("access_token") or "").strip()
            new_refresh = str(payload.get("refresh_token") or refresh_token).strip()
            if not new_access:
                raise AppError(403, "feishu_user_oauth_expired", "飞书刷新授权未返回新 Token，请重新授权。")
            _save_token_row(
                db,
                settings,
                workspace_id=workspace_id,
                user_id=user_id,
                domain=domain,
                access_token=new_access,
                refresh_token=new_refresh,
                expires_in=int(payload.get("expires_in") or 7200),
                refresh_expires_in=payload.get("refresh_expires_in"),
                scope=str(payload.get("scope") or row.scope or ""),
            )
            return new_access, domain
    except AppError:
        raise
    except (httpx.TransportError, ValueError) as exc:
        raise AppError(503, "feishu_unavailable", "刷新飞书个人授权失败") from exc


def get_feishu_oauth_status(db: Session, *, workspace_id: str, user_id: str) -> dict:
    row = db.scalar(
        select(FeishuUserOAuthToken).where(
            FeishuUserOAuthToken.workspace_id == workspace_id,
            FeishuUserOAuthToken.user_id == user_id,
        )
    )
    if row is None:
        return {"authorized": False, "name": None, "open_id": None, "scope": "", "expires_at": None}
    exp = row.expires_at.replace(tzinfo=timezone.utc) if row.expires_at.tzinfo is None else row.expires_at
    return {
        "authorized": True,
        "name": row.name,
        "open_id": row.open_id,
        "scope": row.scope,
        "expires_at": exp.isoformat(),
        "expired": exp <= utc_now() and not bool(row.refresh_token_ciphertext),
    }


def revoke_feishu_oauth(db: Session, *, workspace_id: str, user_id: str) -> None:
    db.execute(
        delete(FeishuUserOAuthToken).where(
            FeishuUserOAuthToken.workspace_id == workspace_id,
            FeishuUserOAuthToken.user_id == user_id,
        )
    )
    db.commit()
