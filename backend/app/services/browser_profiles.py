from __future__ import annotations

import json
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.errors import AppError
from app.domain.models import BrowserProfile, utc_now
from app.domain.schemas.browser_profiles import (
    BrowserProfileCreateRequest,
    BrowserProfileView,
)
from app.providers.remote.fetch import UnsafeFetchURL, require_public_http_url
from app.providers.remote.search import normalize_domain
from app.repositories.audit import AuditRepository
from app.services.provider_secrets import (
    ProviderSecretUnavailable,
    decrypt_secret_fields,
    encrypt_provider_secret,
)


def _normalize_domains(raw_domains: list[str]) -> list[str]:
    domains: list[str] = []
    seen: set[str] = set()
    for value in raw_domains:
        normalized = normalize_domain(value)
        if normalized and normalized not in seen:
            seen.add(normalized)
            domains.append(normalized)
    if not domains:
        raise AppError(422, "invalid_browser_profile_domains", "At least one valid domain is required")
    return domains


def _validate_storage_state(storage_state: dict[str, Any]) -> tuple[dict[str, Any], int]:
    if not isinstance(storage_state, dict):
        raise AppError(422, "invalid_storage_state", "storage_state must be a JSON object")
    cookies = storage_state.get("cookies", [])
    origins = storage_state.get("origins", [])
    if not isinstance(cookies, list) or not isinstance(origins, list):
        raise AppError(422, "invalid_storage_state", "Playwright storage_state must contain cookies and origins lists")
    sanitized = {"cookies": cookies, "origins": origins}
    encoded = json.dumps(sanitized, ensure_ascii=False)
    if len(encoded.encode("utf-8")) > 512_000:
        raise AppError(422, "storage_state_too_large", "storage_state exceeds 512KB limit")
    return sanitized, len(cookies)


def to_browser_profile_view(row: BrowserProfile) -> BrowserProfileView:
    return BrowserProfileView(
        id=row.id,
        workspace_id=row.workspace_id,
        created_by_user_id=row.created_by_user_id,
        name=row.name,
        allowed_domains=list(row.allowed_domains or []),
        status=row.status,
        has_session=bool(row.ciphertext and row.status == "active"),
        cookie_count=int(row.cookie_count or 0),
        last_used_at=row.last_used_at,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


class BrowserProfileService:
    def __init__(self, db: Session, workspace_id: str, actor_id: str, settings: Settings) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id
        self.settings = settings
        self.audit = AuditRepository(db, workspace_id)

    def list_profiles(self) -> list[BrowserProfileView]:
        rows = self.db.scalars(
            select(BrowserProfile)
            .where(BrowserProfile.workspace_id == self.workspace_id)
            .order_by(BrowserProfile.created_at.desc())
        ).all()
        return [to_browser_profile_view(row) for row in rows]

    def create_profile(self, payload: BrowserProfileCreateRequest) -> BrowserProfileView:
        domains = _normalize_domains(payload.allowed_domains)
        row = BrowserProfile(
            workspace_id=self.workspace_id,
            created_by_user_id=self.actor_id,
            name=payload.name.strip(),
            allowed_domains=domains,
            status="active",
            cookie_count=0,
        )
        if payload.storage_state is not None:
            sanitized, count = _validate_storage_state(payload.storage_state)
            enc = encrypt_provider_secret(
                self.settings, json.dumps(sanitized, ensure_ascii=False)
            )
            row.ciphertext = enc.ciphertext
            row.algorithm = enc.algorithm
            row.key_provider = enc.key_provider
            row.key_version = enc.key_version
            row.cookie_count = count
        self.db.add(row)
        self.db.flush()
        self.audit.record(
            actor_id=self.actor_id,
            action="browser_profile.created",
            resource_type="browser_profile",
            resource_id=row.id,
            outcome="created",
            details={"name": row.name, "allowed_domains": domains, "has_session": bool(row.ciphertext)},
        )
        self.db.commit()
        self.db.refresh(row)
        return to_browser_profile_view(row)

    def _require_profile(self, profile_id: str) -> BrowserProfile:
        row = self.db.scalar(
            select(BrowserProfile).where(
                BrowserProfile.id == profile_id,
                BrowserProfile.workspace_id == self.workspace_id,
            )
        )
        if row is None:
            raise AppError(404, "browser_profile_not_found", "Browser profile not found")
        return row

    def update_storage_state(self, profile_id: str, storage_state: dict[str, Any]) -> BrowserProfileView:
        row = self._require_profile(profile_id)
        sanitized, count = _validate_storage_state(storage_state)
        enc = encrypt_provider_secret(
            self.settings, json.dumps(sanitized, ensure_ascii=False)
        )
        row.ciphertext = enc.ciphertext
        row.algorithm = enc.algorithm
        row.key_provider = enc.key_provider
        row.key_version = enc.key_version
        row.cookie_count = count
        row.status = "active"
        self.audit.record(
            actor_id=self.actor_id,
            action="browser_profile.storage_state_updated",
            resource_type="browser_profile",
            resource_id=row.id,
            outcome="updated",
            details={"cookie_count": count},
        )
        self.db.commit()
        self.db.refresh(row)
        return to_browser_profile_view(row)

    def revoke_profile(self, profile_id: str) -> BrowserProfileView:
        row = self._require_profile(profile_id)
        row.status = "revoked"
        row.ciphertext = None
        row.cookie_count = 0
        self.audit.record(
            actor_id=self.actor_id,
            action="browser_profile.revoked",
            resource_type="browser_profile",
            resource_id=row.id,
            outcome="revoked",
        )
        self.db.commit()
        self.db.refresh(row)
        return to_browser_profile_view(row)

    def delete_profile(self, profile_id: str) -> None:
        row = self._require_profile(profile_id)
        self.audit.record(
            actor_id=self.actor_id,
            action="browser_profile.deleted",
            resource_type="browser_profile",
            resource_id=row.id,
            outcome="deleted",
        )
        self.db.delete(row)
        self.db.commit()

    def resolve_for_url(self, profile_id: str, url: str) -> dict[str, Any]:
        row = self._require_profile(profile_id)
        if row.status != "active" or not row.ciphertext or not row.algorithm or not row.key_provider or row.key_version is None:
            raise AppError(403, "browser_user_session_not_authorized", "Browser profile has no active authorized session")
        domains = {d.strip().casefold() for d in (row.allowed_domains or []) if isinstance(d, str) and d.strip()}
        try:
            require_public_http_url(url, domains)
        except UnsafeFetchURL as exc:
            raise AppError(403, "browser_user_session_not_authorized", "Target URL is outside this Browser Profile's allowed domains") from exc
        try:
            plaintext = decrypt_secret_fields(
                self.settings,
                ciphertext=row.ciphertext,
                algorithm=row.algorithm,
                key_provider=row.key_provider,
                key_version=row.key_version,
            )
            parsed = json.loads(plaintext)
        except (ProviderSecretUnavailable, ValueError) as exc:
            raise AppError(503, "browser_runtime_unavailable", "Unable to decrypt Browser Profile session state") from exc
        row.last_used_at = utc_now()
        self.db.commit()
        return parsed
