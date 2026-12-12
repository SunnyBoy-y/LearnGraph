"""Feishu User OAuth 2.0 & Dual-Identity Token Manager."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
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
from app.services.im_feishu import accounts_base, open_api_base
from app.services.provider_secrets import decrypt_secret_fields, encrypt_provider_secret

OAUTH_STATE_TTL_SECONDS = 600
READ_PERMISSIONS = {
    "drive": ("drive:drive:readonly", "drive:drive", "space:document:retrieve"),
    "document": ("docx:document:readonly", "docx:document"),
    "task": ("task:task:read", "task:task:write"),
    "calendar": ("calendar:calendar:readonly", "calendar:calendar", "calendar:calendar.event:read"),
}
DEFAULT_READ_SCOPES = " ".join(scopes[0] for scopes in READ_PERMISSIONS.values())
WRITE_PERMISSIONS = {"document": "docx:document", "drive": "drive:drive"}


class _OAuthStateStore:
    """In-memory short-lived state store for Feishu OAuth CSRF protection."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._states: dict[str, dict] = {}

    def issue(self, *, workspace_id: str, user_id: str, redirect_uri: str, domain: str, app_id: str) -> str:
        state = secrets.token_urlsafe(24)
        now = time.monotonic()
        with self._lock:
            expired = [k for k, v in self._states.items() if now - v["created_at"] > OAUTH_STATE_TTL_SECONDS]
            for k in expired:
                self._states.pop(k, None)
            self._states[state] = {
                "workspace_id": workspace_id,
                "user_id": user_id,
                "redirect_uri": redirect_uri,
                "domain": domain,
                "app_id": app_id,
                "created_at": now,
            }
        return state

    def pop(self, state: str) -> dict | None:
        with self._lock:
            entry = self._states.pop(state, None)
        if not entry:
            return None
        if time.monotonic() - entry["created_at"] > OAUTH_STATE_TTL_SECONDS:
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
    read_features: list[str] | None = None,
    write_features: list[str] | None = None,
) -> dict:
    app_id, _app_secret, domain = _resolve_feishu_app(db, settings, workspace_id=workspace_id, user_id=user_id)
    state = _oauth_states.issue(
        workspace_id=workspace_id, user_id=user_id, redirect_uri=redirect_uri, domain=domain, app_id=app_id,
    )
    base = accounts_base(domain)
    params = {
        "client_id": app_id,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "state": state,
    }
    scopes = _requested_scopes(settings, scope, read_features, write_features)
    if scopes:
        params["scope"] = scopes
        params["prompt"] = "consent"
    return {
        "authorize_url": f"{base}/open-apis/authen/v1/authorize?{urlencode(params)}",
        "expires_in": OAUTH_STATE_TTL_SECONDS,
        "state": state,
        **_oauth_setup(app_id, domain, redirect_uri, scopes),
    }


def _requested_scopes(settings: Settings, scope: str | None = None, read_features: list[str] | None = None, write_features: list[str] | None = None) -> str:
    default_scopes = settings.feishu_oauth_scopes.strip() or DEFAULT_READ_SCOPES
    if read_features is not None or write_features is not None:
        if scope is not None:
            raise AppError(422, "feishu_oauth_scope_conflict", "scope 与权限勾选不能同时指定")
        reads = list(READ_PERMISSIONS) if read_features is None else read_features
        writes = write_features or []
        if any(name not in READ_PERMISSIONS for name in reads) or any(name not in WRITE_PERMISSIONS for name in writes):
            raise AppError(422, "feishu_oauth_feature_invalid", "包含未知的飞书权限选项")
        if not reads and not writes:
            raise AppError(422, "feishu_oauth_feature_required", "请至少选择一项飞书权限")
        defaults = default_scopes.split()
        return " ".join(dict.fromkeys(
            [next((s for s in READ_PERMISSIONS[name] if s in defaults and s not in WRITE_PERMISSIONS.values()), READ_PERMISSIONS[name][0]) for name in reads if name not in writes]
            + [WRITE_PERMISSIONS[name] for name in writes]
            + [s for s in defaults if s == "offline_access"]
        ))
    return " ".join(dict.fromkeys((default_scopes if scope is None else scope).split()))


def read_permissions(scope: str) -> dict[str, bool]:
    granted = set(scope.split())
    return {name: bool(granted.intersection(scopes)) for name, scopes in READ_PERMISSIONS.items()}


def write_permissions(scope: str) -> dict[str, bool]:
    granted = set(scope.split())
    return {name: required in granted for name, required in WRITE_PERMISSIONS.items()}


def _oauth_setup(app_id: str, domain: str, redirect_uri: str, scope: str) -> dict:
    developer_app = f"{open_api_base(domain).removesuffix('/open-apis')}/app/{app_id}"
    return {
        "redirect_uri": redirect_uri,
        "developer_url": f"{developer_app}/safe",
        "permissions_url": f"{developer_app}/auth",
        "scope": scope,
        "read_scopes": {name: next((item for item in scopes if item in scope.split()), scopes[0]) for name, scopes in READ_PERMISSIONS.items()},
        "write_scopes": dict(WRITE_PERMISSIONS),
        "domain": domain,
    }


def get_oauth_setup(db: Session, settings: Settings, *, workspace_id: str, user_id: str, redirect_uri: str) -> dict:
    app_id, _, domain = _resolve_feishu_app(db, settings, workspace_id=workspace_id, user_id=user_id)
    return _oauth_setup(app_id, domain, redirect_uri, _requested_scopes(settings))


def discard_oauth_state(state: str) -> bool:
    return _oauth_states.pop(state) is not None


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
        row.open_id = open_id
        row.union_id = union_id
        row.name = name
        row.scope = scope
        row.access_token_ciphertext = enc_access.ciphertext
        row.refresh_token_ciphertext = enc_refresh.ciphertext if enc_refresh else ""
        row.secret_algorithm = enc_access.algorithm
        row.secret_key_provider = enc_access.key_provider
        row.secret_key_version = enc_access.key_version
        row.expires_at = exp_at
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
    if (app_id, domain) != (entry["app_id"], entry["domain"]):
        raise AppError(400, "feishu_oauth_app_changed", "飞书应用已更换，请重新发起授权。")
    api_base = open_api_base(domain)
    try:
        with httpx.Client(timeout=15, follow_redirects=False) as client:
            resp = client.post(
                f"{accounts_base(domain)}/oauth/v3/token",
                data={
                    "grant_type": "authorization_code",
                    "client_id": app_id,
                    "client_secret": app_secret,
                    "code": code,
                    "redirect_uri": entry["redirect_uri"],
                },
            )
            token_payload = _token_payload(resp)
            if token_payload is None:
                data = resp.json() if resp.content else {}
                message = data.get("error_description") or data.get("msg") or f"HTTP {resp.status_code}"
                raise AppError(422, "feishu_oauth_exchange_failed", f"飞书未接受授权：{message}")

            access_token = str(token_payload.get("access_token") or "").strip()
            refresh_token = str(token_payload.get("refresh_token") or "").strip()
            if not access_token:
                raise AppError(422, "feishu_oauth_exchange_failed", "飞书未返回有效的 access_token")
            expires_in = int(token_payload.get("expires_in") or 7200)
            refresh_expires_in = _refresh_expires_in(token_payload)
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
        refresh_expires_in=refresh_expires_in,
        scope=scope,
        open_id=open_id,
        union_id=union_id,
        name=name,
    )


def _token_payload(response: httpx.Response) -> dict | None:
    if response.status_code >= 500 or response.status_code == 429:
        raise AppError(503, "feishu_unavailable", "飞书授权服务暂时不可用，请稍后重试。")
    data = response.json() if response.content else {}
    if not isinstance(data, dict):
        raise ValueError("Invalid Feishu token response")
    if not response.is_success or data.get("code", 0) != 0 or data.get("error"):
        return None
    return data["data"] if isinstance(data.get("data"), dict) else data


def _refresh_expires_in(payload: dict) -> int | None:
    seconds = payload.get("refresh_token_expires_in") or payload.get("refresh_expires_in")
    return int(seconds) if seconds is not None else None


def _as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value


def _can_refresh(row: FeishuUserOAuthToken, now: datetime) -> bool:
    return bool(row.refresh_token_ciphertext) and (
        row.refresh_expires_at is None or _as_utc(row.refresh_expires_at) > now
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
    now = utc_now()
    exp = _as_utc(row.expires_at)
    can_refresh = _can_refresh(row, now)
    if exp > now + timedelta(minutes=5) or (exp > now and not can_refresh):
        return access_token, row.domain or "feishu"

    if not can_refresh:
        raise AppError(403, "feishu_user_oauth_expired", "飞书个人授权已过期且无刷新凭据，请重新授权。")
    refresh_token = decrypt_secret_fields(
        settings,
        ciphertext=row.refresh_token_ciphertext,
        algorithm=row.secret_algorithm,
        key_provider=row.secret_key_provider,
        key_version=row.secret_key_version,
    )
    app_id, app_secret, domain = _resolve_feishu_app(db, settings, workspace_id=workspace_id, user_id=user_id)
    try:
        with httpx.Client(timeout=15, follow_redirects=False) as client:
            r_resp = client.post(
                f"{accounts_base(domain)}/oauth/v3/token",
                data={
                    "grant_type": "refresh_token", "refresh_token": refresh_token,
                    "client_id": app_id, "client_secret": app_secret,
                },
            )
            payload = _token_payload(r_resp)
            if payload is None:
                raise AppError(403, "feishu_user_oauth_expired", "飞书个人授权已过期，请在设置中重新授权。")
            new_access = str(payload.get("access_token") or "").strip()
            new_refresh = str(payload.get("refresh_token") or "").strip()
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
                refresh_expires_in=_refresh_expires_in(payload),
                scope=str(payload.get("scope", row.scope) or ""),
                open_id=row.open_id,
                union_id=row.union_id,
                name=row.name,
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
        return {"authorized": False, "name": None, "open_id": None, "scope": "", "expires_at": None, "read_permissions": read_permissions(""), "write_permissions": write_permissions("")}
    now = utc_now()
    exp = _as_utc(row.expires_at)
    expired = exp <= now and not _can_refresh(row, now)
    return {
        "authorized": not expired,
        "name": row.name,
        "open_id": row.open_id,
        "scope": row.scope,
        "read_permissions": read_permissions(row.scope or "") if not expired else read_permissions(""),
        "write_permissions": write_permissions(row.scope or "") if not expired else write_permissions(""),
        "expires_at": exp.isoformat(),
        "expired": expired,
    }


def revoke_feishu_oauth(db: Session, *, workspace_id: str, user_id: str) -> None:
    db.execute(
        delete(FeishuUserOAuthToken).where(
            FeishuUserOAuthToken.workspace_id == workspace_id,
            FeishuUserOAuthToken.user_id == user_id,
        )
    )
    db.commit()
