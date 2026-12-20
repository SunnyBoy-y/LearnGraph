"""View-layer skill translation with content-hash cache (D-081)."""

from __future__ import annotations

import hashlib
import json
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.errors import AppError
from app.domain.extension_models import SkillPackageFile, SkillRecord, SkillTranslationCache
from app.domain.schemas.extensions import SkillTranslateRequest, SkillTranslateResponse
from app.providers.factory import model_provider_for_workspace
from app.repositories.audit import AuditRepository
from app.repositories.extensions import SkillRepository
from app.services.session_workspace import BlobStore
from app.services.skill_package import normalize_skill_relative_path
from app.services.billing import BillingService
from app.services.market_translation import translate_document_fields
from app.services.model_history import model_identity


def _hash(value: Any) -> str:
    return hashlib.sha256(
        json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


class SkillTranslationService:
    def __init__(
        self,
        db: Session,
        workspace_id: str,
        actor_id: str,
        settings: Settings,
    ) -> None:
        self.db = db
        self.workspace_id = workspace_id
        self.actor_id = actor_id
        self.settings = settings
        self.skills = SkillRepository(db, workspace_id)
        self.blobs = BlobStore(db, workspace_id, settings)
        self.audit = AuditRepository(db, workspace_id)

    def require_skill(self, skill_id: str) -> SkillRecord:
        return self.skills.require(skill_id, "Skill")

    def translate(
        self, skill_id: str, payload: SkillTranslateRequest
    ) -> SkillTranslateResponse:
        skill = self.require_skill(skill_id)
        path = normalize_skill_relative_path(payload.source_path or "SKILL.md")
        if path.startswith("scripts/"):
            raise AppError(
                400,
                "skill_translate_scripts_blocked",
                "Code files under scripts/ are not translated",
            )
        target = payload.target_locale.strip().replace("_", "-")
        if len(target) < 2:
            raise AppError(400, "invalid_locale", "target_locale is required")

        content_hash = skill.content_hash or skill.manifest_hash
        source_text = ""
        if skill.kind == "agent_skill_package" or skill.package_format == "skill_md_v1":
            row = self.db.scalar(
                select(SkillPackageFile).where(
                    SkillPackageFile.workspace_id == self.workspace_id,
                    SkillPackageFile.skill_id == skill.id,
                    SkillPackageFile.relative_path == path,
                    SkillPackageFile.is_directory.is_(False),
                )
            )
            if row is None:
                raise AppError(404, "skill_file_not_found", "Skill file was not found")
            data = self.blobs.read_bytes(row.blob_sha256)
            try:
                source_text = data.decode("utf-8")
            except UnicodeDecodeError as exc:
                raise AppError(415, "skill_file_not_text", "Only UTF-8 text can be translated") from exc
            # File-level hash for cache when package content_hash also tracks tree
            content_hash = hashlib.sha256(data).hexdigest()
        else:
            source_text = skill.instructions_markdown or ""
            if not source_text:
                raise AppError(400, "skill_empty", "Skill has no text to translate")
            content_hash = hashlib.sha256(source_text.encode("utf-8")).hexdigest()

        provider = model_provider_for_workspace(self.db, self.workspace_id, self.settings)
        if not getattr(provider, "available", False) or not getattr(
            provider, "remote_capability", False
        ):
            raise AppError(
                503,
                "translator_unavailable",
                "No remote model provider is configured for skill translation",
            )
        model_id = getattr(provider, "model_id", "") or "unknown"
        provider_id = getattr(provider, "provider_id", "") or ""

        # Version the internal cache key without changing the public document hash
        # or the unique constraint on existing SQLite and PostgreSQL installations.
        cache_key = _hash(["translation-v2", model_identity(provider), content_hash])
        lookup = select(SkillTranslationCache).where(
            SkillTranslationCache.workspace_id == self.workspace_id,
            SkillTranslationCache.content_hash == cache_key,
            SkillTranslationCache.target_locale == target,
            SkillTranslationCache.translator_model_id == model_id,
            SkillTranslationCache.translator_provider_id == provider_id,
            SkillTranslationCache.source_path == path,
        )
        if not payload.force:
            cached = self.db.scalar(lookup)
            if cached is not None:
                return SkillTranslateResponse(
                    skill_id=skill.id,
                    source_path=path,
                    content_hash=content_hash,
                    target_locale=target,
                    translator_model_id=model_id,
                    cached=True,
                    translated_text=cached.translated_text,
                    usage_event_id=cached.usage_event_id,
                )

        if len(source_text) > 128_000:
            raise AppError(413, "translation_source_too_large", "文档超过本次翻译的 128000 字符上限。")
        usage_ids: list[str] = []
        translated = translate_document_fields(
            provider, BillingService(self.db, self.workspace_id, self.actor_id),
            {"document": source_text}, target, feature="skill_view_translation", usage_ids=usage_ids,
        )["document"]
        if not translated:
            raise AppError(502, "translation_empty", "Model returned an empty translation")

        cache = SkillTranslationCache(
            workspace_id=self.workspace_id,
            skill_id=skill.id,
            content_hash=cache_key,
            source_path=path,
            source_locale=skill.locale_source or "",
            target_locale=target,
            translator_model_id=model_id,
            translator_provider_id=provider_id,
            translated_text=translated,
            usage_event_id=usage_ids[-1] if usage_ids else None,
        )
        try:
            with self.db.begin_nested():
                self.db.add(cache)
                self.db.flush()
        except IntegrityError:
            existing = self.db.scalar(lookup)
            if existing is None:
                raise
            if payload.force:
                existing.translated_text = translated
                existing.usage_event_id = cache.usage_event_id
            else:
                translated = existing.translated_text
            cache = existing
        self.audit.record(
            actor_id=self.actor_id,
            action="skill.translate",
            resource_type="skill",
            resource_id=skill.id,
            details={
                "target_locale": target,
                "source_path": path,
                "content_hash": content_hash,
                "model_id": model_id,
                "provider_id": provider_id,
                "cached": False,
                "feature": "skill_view_translation",
                "usage_event_ids": usage_ids,
            },
        )
        self.db.commit()
        return SkillTranslateResponse(
            skill_id=skill.id,
            source_path=path,
            content_hash=content_hash,
            target_locale=target,
            translator_model_id=model_id,
            cached=False,
            translated_text=translated,
            usage_event_id=cache.usage_event_id,
        )
