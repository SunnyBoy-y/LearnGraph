"""Atomic memory provenance, temporal reconciliation, and profile summaries.

The profile is a projection over current MemoryRecord atoms. It is never a
fact source: every generated paragraph must cite one or more input atom IDs.
"""

from __future__ import annotations

import hashlib
import json
import re
import time
from datetime import datetime, timedelta, timezone
from typing import Any
from uuid import uuid4

from sqlalchemy import func as sql_func, select, text
from sqlalchemy.orm import Session

from app.core.config import Settings
from app.core.errors import AppError
from app.domain.memory_event_models import MemorySearchDocument
from app.domain.models import (
    MemoryEvidence,
    MemoryProfileSnapshot,
    MemoryRecord,
    MemoryRevision,
    Workspace,
    utc_now,
)
from app.domain.schemas.management import (
    MemoryCreateRequest,
    MemoryDraftCreateRequest,
    MemoryDraftDecisionRequest,
    MemoryProfileIntentRequest,
    MemoryProfileIntentResult,
    MemoryProfileView,
    MemoryUpdateRequest,
)
from app.providers.factory import memory_provider_for_workspace, model_provider_for_workspace
from app.services.model_attempt import rejected_thinking_option
from app.services.billing import BillingService
from app.services.memory import MemoryService
from app.services.memory_enhancement import load_enhancement_config
from app.services.memory_plan import (
    ensure_plan_canonical_key,
    normalize_plan_status,
    plan_change_text,
    resolve_target_for_operation,
)
from app.services.memory_projector import (
    MemoryProjector,
    is_memory_search_fts_corruption,
    memory_search_fts_is_healthy,
)
from app.services.temporal_normalizer import TemporalNormalizer
from app.services.token_estimate import estimate_tokens
from app.services.memory_safety import MemorySourceBatch, record_source_reason, unsafe_memory_reason, profile_statement_supported, record_preference_verified
from app.services.memory_job_guard import claim_memory_job
from app.services.memory_usage import classify_memory


PROFILE_PROMPT_VERSION = "memory-profile-v4-content-topics"
_PROFILE_MAX_ATOMS = 160
_PROFILE_INPUT_TOKENS = 32_000
_MEMORY_OPERATION_INPUT_TOKENS = 12_000
_MODEL_INPUT_OVERHEAD_TOKENS = 512
_PROFILE_MAX_MARKDOWN_CHARS = 12_000
_EXCERPT_CHARS = 1_200
_ELIGIBLE_SUMMARY = {"durable", "current"}
_INELIGIBLE_TEMPORAL = {
    "completed",
    "cancelled",
    "rescheduled",
    "lapsed_unverified",
    "expired",
}
_ALLOWED_OPERATIONS = {
    "CREATE",
    "UPDATE",
    "CORRECT",
    "CONFIRM",
    "COMPLETE",
    "CANCEL",
    "RESCHEDULE",
    "SUPERSEDE",
    "RETRACT",
    "NOOP",
}


_PROFILE_FAILURE_BASE_BACKOFF_SECONDS = 300
_PROFILE_FAILURE_MAX_BACKOFF_SECONDS = 21_600
_PROFILE_PERMANENT_FAILURE_BACKOFF_SECONDS = 86_400
_PERMANENT_HTTP_STATUS_RE = re.compile(r"\bHTTP\s+(?:401|403|404)\b", re.I)


def _is_permanent_profile_error(error: Exception | None, reason: str) -> bool:
    if error is not None:
        from app.providers.remote.openai import ProviderHTTPError

        if isinstance(error, ProviderHTTPError) and error.status_code in {401, 403, 404}:
            return True
        cause = getattr(error, "__cause__", None)
        if isinstance(cause, ProviderHTTPError) and cause.status_code in {401, 403, 404}:
            return True
        if isinstance(error, AppError) and error.code in {
            "memory_profile_model_unconfigured",
            "memory_profile_input_budget_exceeded",
        }:
            return True
    return bool(_PERMANENT_HTTP_STATUS_RE.search(reason or ""))


def _parse_refresh_failure_meta(stale_reason: str) -> tuple[int, bool, datetime | None]:
    raw = str(stale_reason or "")
    if not raw.startswith("refresh_failed|"):
        return 0, False, None
    parts = raw.split("|")
    failed_at = _parse_iso(parts[-1]) if len(parts) >= 3 else None
    # New format: refresh_failed|<attempts>|<permanent|transient>|<reason>|<iso>
    if len(parts) >= 5 and parts[1].isdigit() and parts[2] in {"permanent", "transient"}:
        return max(1, int(parts[1])), parts[2] == "permanent", failed_at
    # Legacy format: refresh_failed|<reason>|<iso>
    reason = parts[1] if len(parts) >= 2 else ""
    return 1, _is_permanent_profile_error(None, reason), failed_at


def _profile_failure_cooldown(attempts: int, permanent: bool) -> timedelta:
    if permanent:
        return timedelta(seconds=_PROFILE_PERMANENT_FAILURE_BACKOFF_SECONDS)
    seconds = min(
        _PROFILE_FAILURE_MAX_BACKOFF_SECONDS,
        _PROFILE_FAILURE_BASE_BACKOFF_SECONDS * (2 ** min(max(0, attempts - 1), 6)),
    )
    return timedelta(seconds=seconds)


def _as_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)


def _parse_iso(value: object) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        return _as_utc(datetime.fromisoformat(value.replace("Z", "+00:00")))
    except ValueError:
        return None


def _content_hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _profile_prose(text: str, references: dict[str, str]) -> str:
    """Keep wire-only citations in metadata, without cutting report sentences."""

    def remove_citation(match: re.Match[str]) -> str:
        cited = re.findall(r"A\d+", match.group())
        return "" if all(reference in references for reference in cited) else match.group()

    return re.sub(
        r"[（(\[]\s*A\d+(?:\s*[、，,;；]\s*A\d+)*\s*[）)\]]",
        remove_citation, text,
    ).strip()


def _unsafe_memory_reason(text: str) -> str | None:
    return unsafe_memory_reason(text)


def _profile_atom_query(workspace_id: str, owner_subject_id: str | None = None):
    return (
        select(MemoryRecord)
        .where(
            MemoryRecord.workspace_id == workspace_id,
            MemoryRecord.tenant_id == select(Workspace.tenant_id).where(Workspace.id == workspace_id).scalar_subquery(),
            MemoryRecord.project_id.is_(None),
            (MemoryRecord.subject_user_id.is_(None)) | (MemoryRecord.subject_user_id == owner_subject_id),
            MemoryRecord.lifecycle_status == "active",
            MemoryRecord.deleted_at.is_(None), MemoryRecord.content_destroyed_at.is_(None),
            MemoryRecord.auto_recall_suppressed.is_(False),
            MemoryRecord.zone != "archive",
            (MemoryRecord.valid_until.is_(None)) | (MemoryRecord.valid_until >= utc_now()),
            MemoryRecord.state == "active",
            MemoryRecord.atom_schema_version >= 1,
            MemoryRecord.ledger_status == "active",
            MemoryRecord.summary_eligibility.in_(tuple(_ELIGIBLE_SUMMARY)),
            ~MemoryRecord.temporal_status.in_(tuple(_INELIGIBLE_TEMPORAL)),
        )
        .order_by(
            MemoryRecord.importance.desc(),
            MemoryRecord.updated_at.desc(),
            MemoryRecord.id,
        )
        .limit(_PROFILE_MAX_ATOMS)
    )


def _visible_atom_query(workspace_id: str, owner_subject_id: str | None = None):
    """Snapshot query: every active, non-excluded memory block.

    Unlike ``_profile_atom_query`` this does not require atomization
    (``atom_schema_version >= 1``), so manually confirmed memories stay visible
    in the model-free atomic snapshot even before an LLM atomizes them.
    """

    return (
        select(MemoryRecord)
        .where(
            MemoryRecord.workspace_id == workspace_id,
            MemoryRecord.tenant_id == select(Workspace.tenant_id).where(Workspace.id == workspace_id).scalar_subquery(),
            MemoryRecord.project_id.is_(None),
            (MemoryRecord.subject_user_id.is_(None)) | (MemoryRecord.subject_user_id == owner_subject_id),
            MemoryRecord.lifecycle_status == "active",
            MemoryRecord.deleted_at.is_(None), MemoryRecord.content_destroyed_at.is_(None),
            MemoryRecord.auto_recall_suppressed.is_(False),
            MemoryRecord.zone != "archive",
            (MemoryRecord.valid_until.is_(None)) | (MemoryRecord.valid_until >= utc_now()),
            MemoryRecord.state == "active",
            MemoryRecord.ledger_status == "active",
            MemoryRecord.summary_eligibility.in_(tuple(_ELIGIBLE_SUMMARY)),
            ~MemoryRecord.temporal_status.in_(tuple(_INELIGIBLE_TEMPORAL)),
        )
        .order_by(
            MemoryRecord.importance.desc(),
            MemoryRecord.updated_at.desc(),
            MemoryRecord.id,
        )
        .limit(_PROFILE_MAX_ATOMS)
    )


def _eligible_profile_records(
    db: Session, workspace_id: str, owner_subject_id: str | None = None, *, with_sources: bool = False,
) -> list[MemoryRecord] | tuple[list[MemoryRecord], MemorySourceBatch]:
    """Return current atoms backed by at least one live trusted evidence row."""

    candidates = list(db.scalars(_profile_atom_query(workspace_id, owner_subject_id)).all())
    evidence_ids = {
        str(evidence_id)
        for record in candidates
        for evidence_id in (record.evidence_ids or [])
        if evidence_id
    }
    batch = MemorySourceBatch(db, candidates if evidence_ids else [])
    trusted_ids = {row.id for row in batch.evidence.values()
                   if row.profile_eligible and row.authorship == "user" and row.deleted_at is None}
    records = [
        record
        for record in candidates
        if trusted_ids.intersection(record.evidence_ids or [])
    ]
    safe_records = []
    for record in records:
        revision = batch.revisions.get(record.id)
        if revision and revision.content and not record_source_reason(db, record, revision.content, batch=batch):
            role = classify_memory(revision.content, record.record_kind)["role"]
            if role in {"task_episode", "hypothesis"}:
                continue
            if role == "preference" and not record_preference_verified(db, record, revision.content, batch=batch):
                continue
            safe_records.append(record)
    return (safe_records, batch) if with_sources else safe_records


def _atom_fingerprint(records: list[MemoryRecord]) -> str:
    canonical = "\n".join(
        ":".join(
            [
                record.id,
                str(record.revision),
                record.content_hash,
                record.ledger_status,
                record.temporal_status,
                record.summary_eligibility,
            ]
        )
        for record in sorted(records, key=lambda item: item.id)
    )
    return _content_hash(canonical)


def section_manifest(db, owner, records):
    from app.services.memory_governance import digest
    groups = {}
    for record in records:
        if (record.workspace_id != owner.workspace_id or record.tenant_id != owner.tenant_id
                or record.subject_user_id not in (None, owner.subject_user_id)):
            continue
        key = digest(record.record_kind, record.node_id, record.goal_id, record.zone)
        groups.setdefault(key, []).append(record)
    return {key: {"hash": _atom_fingerprint(rows), "refs": {r.id: r.revision for r in rows}}
            for key, rows in groups.items()}


def publish_sections(db, owner, proposed):
    """CAS the entire source set, including new facts not referenced by the old profile."""
    from app.services.memory_governance import lock_guard
    guard = lock_guard(db, owner)
    if guard.phase == "restricted":
        return None
    actual = section_manifest(db, owner, _eligible_profile_records(db, owner.workspace_id, owner.subject_user_id))
    if proposed != actual:
        return None
    old = guard.checkpoint.get("sections", {})
    changed = {key for key in old.keys() | actual.keys() if old.get(key, {}).get("hash") != actual.get(key, {}).get("hash")}
    if changed:
        refreshed = {k: old[k] if k not in changed else {**v, "version": old.get(k, {}).get("version", 0)+1}
                     for k, v in actual.items()}
        guard.checkpoint = {**guard.checkpoint, "sections": refreshed}
        db.flush()
    return changed


def _profile_delta(current, baseline, manifest, atoms):
    """Keep verified paragraphs only while every cited source group is unchanged."""
    if not current or baseline.get("fingerprint") != current.source_fingerprint:
        return [], atoms
    previous = baseline.get("groups", {})
    clean = {ref for key, group in manifest.items() if previous.get(key) == group["hash"]
             for ref in group["refs"]}
    retained = []
    for section in current.structured_sections or []:
        paragraphs = [item for item in section.get("paragraphs", []) if item.get("atom_ids")
                      and set(item["atom_ids"]) <= clean
                      and current.claim_atom_map.get(item["id"]) == item["atom_ids"]]
        if paragraphs:
            retained.append({**section, "paragraphs": paragraphs})
    # A dropped mixed claim may have been the only account of a clean source.
    covered = {ref for section in retained for p in section["paragraphs"] for ref in p["atom_ids"]}
    missing = {ref for refs in current.claim_atom_map.values() for ref in refs} - covered
    return retained, [atom for atom in atoms if atom["id"] not in clean or atom["id"] in missing]


def _merge_profile_sections(retained, generated):
    sections, claims, parts = [], {}, []
    for section in [*retained, *generated]:
        entry = dict(section)
        if entry["kind"] == "overview" and any(s["kind"] == "overview" for s in sections):
            entry.update(kind="dimension", key="recent_changes", heading="近期变化")
        if entry["kind"] == "dimension":
            parts.append(f"## {entry['heading']}")
        paragraphs = []
        for paragraph in entry["paragraphs"]:
            key = paragraph["id"]
            if key in claims:
                key = f"section{len(sections)}p{len(paragraphs)}"
                while key in claims:
                    key += "a"
            paragraphs.append({**paragraph, "id": key})
            claims[key] = paragraph["atom_ids"]
            parts.append(paragraph["text"])
        sections.append({**entry, "paragraphs": paragraphs})
    return sections, claims, "\n\n".join(parts).strip()[:_PROFILE_MAX_MARKDOWN_CHARS]


def current_profile_prompt(
    db: Session,
    workspace_id: str,
    owner_subject_id: str,
) -> str:
    """Return a ready summary only when its atom fingerprint is still current."""

    snapshot = db.scalar(
        select(MemoryProfileSnapshot)
        .where(
            MemoryProfileSnapshot.workspace_id == workspace_id,
            MemoryProfileSnapshot.owner_subject_id == owner_subject_id,
        )
        .order_by(MemoryProfileSnapshot.version.desc())
        .limit(1)
    )
    if snapshot is None or snapshot.status != "ready" or str(snapshot.stale_reason).startswith("refresh_failed") or not snapshot.markdown.strip() or unsafe_memory_reason(snapshot.markdown):
        return ""
    records = _eligible_profile_records(db, workspace_id, owner_subject_id)
    if snapshot.source_fingerprint != _atom_fingerprint(records):
        snapshot.status = "stale"
        snapshot.stale_reason = "source_fingerprint_changed"
        db.commit()
        return ""
    return (
        "<user_memory_summary>\n"
        "以下是经来源校验、时态归并后生成的用户记忆摘要。它是建议性上下文，"
        "当前用户消息始终优先：\n"
        f"{snapshot.markdown.strip()}\n"
        "</user_memory_summary>"
    )


def _atomization_schema() -> dict[str, Any]:
    item = {
        "type": "object",
        "properties": {
            "operation": {"type": "string", "enum": sorted(_ALLOWED_OPERATIONS)},
            "target_memory_id": {"type": ["string", "null"]},
            "memory_type": {"type": "string"},
            "atom_kind": {"type": "string"},
            "canonical_key": {"type": "string"},
            "title": {"type": "string"},
            "statement": {"type": "string"},
            "confidence": {"type": "number"},
            "importance": {"type": "number"},
            "temporal_status": {"type": "string"},
            "time_expression": {"type": "string"},
            "timezone_name": {"type": "string"},
            "summary_eligibility": {
                "type": "string",
                "enum": ["durable", "current", "historical", "excluded"],
                "description": "durable=稳定长期事实；current=当前有效状态；historical=已闭环仅留档；excluded=不应进入长期摘要",
            },
            "event_at": {"type": ["string", "null"]},
            "valid_from": {"type": ["string", "null"]},
            "valid_until": {"type": ["string", "null"]},
            "next_review_at": {"type": ["string", "null"]},
            "evidence_ids": {"type": "array", "items": {"type": "string"}},
        },
        "required": [
            "operation",
            "memory_type",
            "atom_kind",
            "canonical_key",
            "title",
            "statement",
            "confidence",
            "importance",
            "temporal_status",
            "summary_eligibility",
            "evidence_ids",
        ],
    }
    return {
        "type": "object",
        "properties": {"atoms": {"type": "array", "items": item}},
        "required": ["atoms"],
    }


def _profile_schema() -> dict[str, Any]:
    """An evidence-backed overview and content-derived topics, not a fixed taxonomy."""

    return {
        "type": "object",
        "properties": {
            "overview": {"type": "string"},
            "overview_atom_ids": {
                "type": "array", "items": {"type": "string"},
                "minItems": 1,
            },
            "dimensions": {
                "type": "array",
                "minItems": 1,
                "items": {
                    "type": "object",
                    "properties": {
                        "key": {"type": "string", "description": "根据本次记忆主题命名的简短标识，不使用预设分类表"},
                        "title": {"type": "string", "description": "从所引用记忆片段归纳出的具体栏目标题，不套固定模板"},
                        "paragraphs": {
                            "type": "array",
                            "minItems": 1,
                            "items": {
                                "type": "object",
                                "properties": {
                                    "text": {"type": "string"},
                                    "atom_ids": {
                                        "type": "array",
                                        "items": {"type": "string"},
                                        "minItems": 1,
                                    },
                                },
                                "required": ["text", "atom_ids"],
                            },
                        },
                    },
                    "required": ["key", "title", "paragraphs"],
                },
            },
        },
        "required": ["overview", "overview_atom_ids", "dimensions"],
    }


def _legacy_migration_schema() -> dict[str, Any]:
    return {
        "type": "object",
        "properties": {
            "atoms": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "source_memory_id": {"type": "string"},
                        "memory_type": {"type": "string"},
                        "atom_kind": {"type": "string"},
                        "canonical_key": {"type": "string"},
                        "title": {"type": "string"},
                        "statement": {"type": "string"},
                        "temporal_status": {"type": "string"},
                        "summary_eligibility": {
                            "type": "string",
                            "enum": ["durable", "current", "historical", "excluded"],
                        },
                        "event_at": {"type": ["string", "null"]},
                        "valid_until": {"type": ["string", "null"]},
                        "next_review_at": {"type": ["string", "null"]},
                        "confidence": {"type": "number"},
                        "importance": {"type": "number"},
                    },
                    "required": [
                        "source_memory_id",
                        "memory_type",
                        "atom_kind",
                        "canonical_key",
                        "title",
                        "statement",
                        "temporal_status",
                        "summary_eligibility",
                        "confidence",
                        "importance",
                    ],
                },
            }
        },
        "required": ["atoms"],
    }


def _profile_verification_schema() -> dict[str, Any]:
    return {
        "type": "object",
        "properties": {
            "valid_claim_ids": {
                "type": "array",
                "items": {"type": "string"},
            },
            "violations": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "claim_id": {"type": "string"},
                        "reason": {"type": "string"},
                    },
                    "required": ["claim_id", "reason"],
                },
            },
        },
        "required": ["valid_claim_ids", "violations"],
    }


class MemoryProfileService:
    def __init__(
        self,
        db: Session,
        workspace: Workspace,
        actor_id: str,
        settings: Settings,
    ) -> None:
        self.db = db
        self.workspace = workspace
        self.workspace_id = workspace.id
        self.actor_id = actor_id
        self.settings = settings
        self.memory = MemoryService(
            db,
            workspace,
            actor_id,
            memory_provider_for_workspace(
                db, workspace, actor_id, settings
            ),
            settings.memory_root,
        )

    def _model_selection(
        self,
        provider_id: str | None = None,
        model_id: str | None = None,
    ) -> tuple[str, str]:
        config = load_enhancement_config(self.db, self.workspace_id)
        summarization = config["summarization"]
        extraction = config["extraction"]
        configured_provider = summarization["provider_id"] or extraction["provider_id"]
        configured_model = summarization["model_id"] or extraction["model_id"]
        return (
            provider_id or configured_provider,
            model_id or configured_model,
        )

    def _repair_search_projection_if_needed(self, *, force: bool = False) -> None:
        """Repair the rebuildable FTS view before an interactive memory write.

        The event store is the source of truth.  A malformed SQLite FTS shadow
        table must therefore never make the user-facing intent endpoint fail;
        rebuild it from the encrypted events before creating evidence or calling
        the model, so a repair cannot duplicate a partially completed request.
        """

        if not force and memory_search_fts_is_healthy(self.db):
            return
        try:
            self.db.rollback()
            store = self.memory._event_store()
            MemoryProjector(self.db, cipher=store.cipher).rebuild_search_projection()
            self.db.commit()
        except Exception as exc:
            self.db.rollback()
            raise AppError(
                503,
                "memory_search_repair_failed",
                "记忆索引修复失败，请稍后重试",
            ) from exc

    def _profile_model(self, model_id: str, provider_id: str) -> tuple[Any, bool]:
        """Resolve the model used by one background memory-profile call.

        Profile generation is a batch task fed with every eligible atom, so the
        model's *default* thinking mode is not affordable here: on reasoning
        models it can burn minutes before the first answer token, which no
        interactive request budget can absorb. Ask for fast mode first, and fall
        back to the model's own default when thinking cannot be disabled at all.
        """

        fast = model_provider_for_workspace(
            self.db,
            self.workspace_id,
            self.settings,
            model_id=model_id,
            provider_id=provider_id,
            thinking_mode="off",
            disable_thinking_fallback=True,
        )
        if getattr(fast, "available", False):
            return fast, True
        return (
            model_provider_for_workspace(
                self.db,
                self.workspace_id,
                self.settings,
                model_id=model_id,
                provider_id=provider_id,
            ),
            False,
        )

    def _model_json(
        self,
        *,
        prompt: str,
        schema_name: str,
        schema: dict[str, Any],
        feature: str,
        estimated_output_tokens: int,
        provider_id: str | None = None,
        model_id: str | None = None,
    ) -> tuple[dict[str, Any], str]:
        selected_provider_id, selected_model_id = self._model_selection(
            provider_id, model_id
        )
        if not selected_provider_id or not selected_model_id:
            raise AppError(
                409,
                "memory_profile_model_unconfigured",
                "Configure a memory extraction or summarization model first",
            )
        model, fast_mode = self._profile_model(
            selected_model_id, selected_provider_id
        )
        if not getattr(model, "available", False):
            raise AppError(
                503,
                "memory_profile_model_unavailable",
                "The configured memory profile model is unavailable",
            )
        # Full reports read many more atoms than an edit/extraction operation.
        # Keep a bounded report budget while respecting the configured model's
        # usable context, its actual output cap, and schema/protocol overhead.
        task_budget = (
            _PROFILE_INPUT_TOKENS
            if schema_name in {"memory_profile", "memory_profile_verification"}
            else _MEMORY_OPERATION_INPUT_TOKENS
        )
        output_reserve = max(
            estimated_output_tokens, int(getattr(model, "max_output_tokens", 0) or 0)
        )
        input_budget = min(
            task_budget,
            int(getattr(model, "context_window_tokens", 0) or 128_000) - output_reserve,
        )
        input_tokens = (
            estimate_tokens(prompt + json.dumps(schema, ensure_ascii=False))
            + _MODEL_INPUT_OVERHEAD_TOKENS
        )
        if input_tokens > input_budget:
            raise AppError(
                413, "memory_profile_input_budget_exceeded",
                "Memory input exceeds the report or configured model context budget",
            )
        billing = BillingService(self.db, self.workspace_id, self.actor_id)
        quote = billing.preflight_model_call(
            provider_id=model.provider_id,
            model_id=getattr(model, "model_id", selected_model_id),
            feature=feature,
            estimated_input_tokens=input_tokens,
            estimated_output_tokens=estimated_output_tokens,
            remote_capability=bool(getattr(model, "remote_capability", True)),
        )
        # Release preflight writes (catalog price seed / audit) BEFORE the
        # long generate_json call.
        self.db.commit()
        started_at = time.monotonic()
        error: Exception | None = None
        payload: dict[str, Any] = {}
        try:
            payload = model.generate_json(prompt, schema_name, schema)
        except Exception as exc:  # noqa: BLE001 - normalized after usage capture
            error = exc
        if error is not None and fast_mode and rejected_thinking_option(error):
            # Some gateways reject the extra "stop thinking" switch with a 400.
            # Retry once at the model's own default thinking behaviour instead of
            # failing the whole refresh: a correct slow answer beats a fast error.
            fallback = model_provider_for_workspace(
                self.db,
                self.workspace_id,
                self.settings,
                model_id=selected_model_id,
                provider_id=selected_provider_id,
            )
            if getattr(fallback, "available", False):
                model = fallback
                started_at = time.monotonic()
                error = None
                try:
                    payload = model.generate_json(prompt, schema_name, schema)
                except Exception as exc:  # noqa: BLE001 - normalized after usage capture
                    error = exc
        usage = dict(getattr(model, "last_usage", {}) or {})
        billing.record_usage(
            quote,
            input_tokens=int(usage.get("input_tokens") or 0),
            output_tokens=int(usage.get("output_tokens") or 0),
            cached_input_tokens=int(usage.get("cached_input_tokens") or 0),
            cache_creation_input_tokens=int(usage.get("cache_creation_input_tokens") or 0),
            reasoning_tokens=int(usage.get("reasoning_tokens") or 0),
            attempt=1,
            latency_ms=int((time.monotonic() - started_at) * 1000),
            usage_reported=bool(usage), usage_units=usage,
        )
        self.db.commit()
        if error is not None:
            raise AppError(
                502,
                f"{feature}_failed",
                f"Memory model call failed: {error}",
            ) from error
        return payload, str(getattr(model, "model_id", selected_model_id))

    def _profile_view(
        self, snapshot: MemoryProfileSnapshot | None
    ) -> MemoryProfileView:
        if snapshot is None:
            return MemoryProfileView(
                workspace_id=self.workspace_id,
                owner_subject_id=self.actor_id,
            )
        if snapshot.status != "ready" or str(snapshot.stale_reason or "").startswith("refresh_failed"):
            # A changed fingerprint makes a report historical, not unreadable.
            # Keep its prose available while rebuilding, but never expose claims
            # whose source was deleted, forgotten, suppressed or moved out of
            # this user's scope. Current prompt injection has a separate, strict
            # fingerprint check in current_profile_prompt.
            source_ids = set(snapshot.source_atom_ids or []) | {
                atom_id
                for ids in (snapshot.claim_atom_map or {}).values()
                for atom_id in ids
            }
            readable_ids = set(self.db.scalars(
                select(MemoryRecord.id).where(
                    MemoryRecord.id.in_(source_ids),
                    MemoryRecord.workspace_id == self.workspace_id,
                    MemoryRecord.tenant_id == select(Workspace.tenant_id).where(
                        Workspace.id == self.workspace_id
                    ).scalar_subquery(),
                    (MemoryRecord.subject_user_id.is_(None))
                    | (MemoryRecord.subject_user_id == self.actor_id),
                    MemoryRecord.state == "active",
                    MemoryRecord.lifecycle_status != "forgotten",
                    MemoryRecord.deleted_at.is_(None),
                    MemoryRecord.content_destroyed_at.is_(None),
                    MemoryRecord.auto_recall_suppressed.is_(False),
                )
            ).all())
            if source_ids - readable_ids:
                records = _eligible_profile_records(self.db, self.workspace_id, self.actor_id)
                return MemoryProfileView(
                    id=snapshot.id, workspace_id=snapshot.workspace_id,
                    owner_subject_id=snapshot.owner_subject_id, version=snapshot.version,
                    status=snapshot.status, stale_reason=snapshot.stale_reason,
                    source_count=len(records),
                    generated_at=_as_utc(snapshot.generated_at) if snapshot.generated_at else None,
                    updated_at=_as_utc(snapshot.updated_at) if snapshot.updated_at else None,
                )
        stored = list(snapshot.structured_sections or [])
        overview = ""
        dimensions: list[dict[str, Any]] = []
        for section in stored:
            if not isinstance(section, dict):
                continue
            kind = section.get("kind")
            if kind == "overview":
                overview = "\n".join(
                    str(paragraph.get("text") or "")
                    for paragraph in section.get("paragraphs") or []
                    if isinstance(paragraph, dict)
                ).strip()
            elif kind == "dimension":
                dimensions.append(
                    {
                        "key": str(section.get("key") or ""),
                        "title": str(section.get("heading") or ""),
                        "paragraphs": [
                            paragraph
                            for paragraph in section.get("paragraphs") or []
                            if isinstance(paragraph, dict)
                        ],
                    }
                )
        return MemoryProfileView(
            id=snapshot.id,
            workspace_id=snapshot.workspace_id,
            owner_subject_id=snapshot.owner_subject_id,
            version=snapshot.version,
            status=snapshot.status,  # type: ignore[arg-type]
            overview=overview,
            dimensions=dimensions,
            source_count=len(list(snapshot.source_atom_ids or [])),
            markdown=snapshot.markdown,
            structured_sections=stored,
            source_atom_ids=list(snapshot.source_atom_ids or []),
            source_fingerprint=snapshot.source_fingerprint,
            generated_at=_as_utc(snapshot.generated_at) if snapshot.generated_at else None,
            updated_at=_as_utc(snapshot.updated_at) if snapshot.updated_at else None,
            stale_reason=snapshot.stale_reason,
        )

    def get_profile(self) -> MemoryProfileView:
        snapshot = self.db.scalar(
            select(MemoryProfileSnapshot)
            .where(
                MemoryProfileSnapshot.workspace_id == self.workspace_id,
                MemoryProfileSnapshot.owner_subject_id == self.actor_id,
                MemoryProfileSnapshot.status.in_(
                    ("ready", "stale", "building", "failed")
                ),
            )
            .order_by(MemoryProfileSnapshot.version.desc())
            .limit(1)
        )
        if snapshot is None:
            return self._atomic_snapshot_view()
        if snapshot.status == "ready":
            records = _eligible_profile_records(self.db, self.workspace_id, self.actor_id)
            if snapshot.source_fingerprint != _atom_fingerprint(records):
                snapshot.status = "stale"
                snapshot.stale_reason = "source_fingerprint_changed"
                self.db.commit()
            elif snapshot.prompt_version != PROFILE_PROMPT_VERSION:
                snapshot.status = "stale"
                snapshot.stale_reason = "summary_format_updated"
                self.db.commit()
        return self._profile_view(snapshot)

    def _atomic_snapshot_view(self) -> MemoryProfileView:
        """Local, model-free fallback so memory is visible before summarization.

        The snapshot groups current atoms by their cold/hot layer. It is not a
        generated prose summary; it guarantees the user can inspect every
        eligible memory block without a configured summarization model.
        """

        records, atoms = self._atom_payloads(require_evidence=False)
        if not atoms:
            return MemoryProfileView(
                workspace_id=self.workspace_id,
                owner_subject_id=self.actor_id,
                status="empty",
            )
        zone_by_id = {str(record.id): str(record.zone or "recent") for record in records}
        headings = {
            "hot": "热摘要",
            "recent": "近期事件",
            "topics": "主题记忆",
            "archive": "冷区归档",
        }
        sections: list[dict[str, Any]] = []
        dimensions: list[dict[str, Any]] = []
        markdown_parts: list[str] = []
        for zone in ("hot", "recent", "topics", "archive"):
            items = [
                atom
                for atom in atoms
                if zone_by_id.get(str(atom["id"]), "recent") == zone
            ]
            if not items:
                continue
            paragraphs: list[dict[str, Any]] = []
            for atom in items:
                atom_id = str(atom["id"])
                text = str(atom.get("title") or "").strip()
                statement = str(atom.get("statement") or "").strip()
                if text and statement:
                    text = f"{text}：{statement[:220]}"
                elif statement:
                    text = statement[:220]
                if not text:
                    continue
                paragraphs.append(
                    {
                        "id": f"atom-{atom_id}",
                        "text": text,
                        "atom_ids": [atom_id],
                    }
                )
            if not paragraphs:
                continue
            heading = headings[zone]
            sections.append(
                {"kind": "dimension", "key": zone, "heading": heading, "paragraphs": paragraphs}
            )
            dimensions.append({"key": zone, "title": heading, "paragraphs": paragraphs})
            markdown_parts.append(f"## {heading}")
            markdown_parts.extend(item["text"] for item in paragraphs)
        source_ids = [str(item["id"]) for item in atoms]
        overview = (
            f"当前为原子快照：共 {len(source_ids)} 条可显示记忆，"
            "按冷热分层组织。配置记忆摘要模型后可生成正式摘要。"
        )
        return MemoryProfileView(
            workspace_id=self.workspace_id,
            owner_subject_id=self.actor_id,
            status="atomic_snapshot",
            overview=overview,
            dimensions=dimensions,
            source_count=len(source_ids),
            markdown="\n\n".join(markdown_parts),
            structured_sections=sections,
            source_atom_ids=source_ids,
            source_fingerprint=_atom_fingerprint(records),
            updated_at=utc_now(),
            stale_reason=(
                "未配置记忆摘要模型；当前为原子快照，配置后可生成正式摘要"
            ),
        )

    def profile_sources(self) -> dict[str, Any]:
        snapshot = self.db.scalar(
            select(MemoryProfileSnapshot)
            .where(
                MemoryProfileSnapshot.workspace_id == self.workspace_id,
                MemoryProfileSnapshot.owner_subject_id == self.actor_id,
            )
            .order_by(MemoryProfileSnapshot.version.desc())
            .limit(1)
        )
        if snapshot is None:
            return {"profile_version": 0, "atoms": []}
        claims_by_atom: dict[str, list[str]] = {}
        for claim_id, atom_ids in (snapshot.claim_atom_map or {}).items():
            for atom_id in atom_ids:
                claims_by_atom.setdefault(atom_id, []).append(claim_id)
        records = list(
            self.db.scalars(
                select(MemoryRecord).where(
                    MemoryRecord.workspace_id == self.workspace_id,
                    MemoryRecord.id.in_(
                        list(snapshot.source_atom_ids or []) or [""]
                    ),
                )
            ).all()
        )
        atoms: list[dict[str, Any]] = []
        for record in records:
            evidence_rows = list(
                self.db.scalars(
                    select(MemoryEvidence).where(
                        MemoryEvidence.workspace_id == self.workspace_id,
                        MemoryEvidence.id.in_(
                            list(record.evidence_ids or []) or [""]
                        ),
                    )
                ).all()
            )
            atoms.append(
                {
                    "memory_id": record.id,
                    "title": record.title,
                    "atom_kind": record.atom_kind,
                    "temporal_status": record.temporal_status,
                    "claim_ids": claims_by_atom.get(record.id, []),
                    "evidence": [
                        {
                            "id": item.id,
                            "source_kind": item.source_kind,
                            "authorship": item.authorship,
                            "message_id": item.message_id,
                            "file_id": item.file_id,
                            "excerpt": item.excerpt[:500],
                            "profile_eligible": item.profile_eligible,
                            "eligibility_reason": item.eligibility_reason,
                        }
                        for item in evidence_rows
                    ],
                }
            )
        return {
            "profile_version": snapshot.version,
            "status": snapshot.status,
            "atoms": atoms,
        }

    def _atom_payloads(
        self, *, require_evidence: bool = True
    ) -> tuple[list[MemoryRecord], list[dict[str, Any]]]:
        if require_evidence:
            records, batch = _eligible_profile_records(self.db, self.workspace_id, self.actor_id, with_sources=True)
        else:
            records = list(
                self.db.scalars(_visible_atom_query(self.workspace_id, self.actor_id)).all()
            )
            batch = MemorySourceBatch(self.db, records)
        payloads: list[dict[str, Any]] = []
        for record in records:
            revision = batch.revisions.get(record.id)
            if revision is None or not revision.content or (not require_evidence and
                    record_source_reason(self.db, record, revision.content, batch=batch)):
                continue
            payloads.append(
                {
                    "id": record.id,
                    "revision": record.revision,
                    "type": record.record_kind,
                    "atom_kind": record.atom_kind,
                    "title": record.title,
                    "statement": revision.content,
                    "scope_type": record.scope_type,
                    "temporal_status": record.temporal_status,
                    "event_at": record.event_at.isoformat()
                    if record.event_at
                    else None,
                    "valid_until": record.valid_until.isoformat()
                    if record.valid_until
                    else None,
                    "confidence": record.confidence,
                }
            )
        allowed = {item["id"] for item in payloads}
        return [record for record in records if record.id in allowed], payloads

    def _note_refresh_failure(self, error: Exception) -> None:
        """Remember why a rebuild failed, keeping the previous report intact.

        ``refresh_profile`` never mutates the stored snapshot before it
        succeeds, so the last good report survives on its own; this only makes
        the reason visible on the report page instead of a bare 502.
        """

        reason = str(getattr(error, "message", "") or error).strip().replace("|", "/") or "unknown"
        snapshot = self.db.scalar(
            select(MemoryProfileSnapshot)
            .where(
                MemoryProfileSnapshot.workspace_id == self.workspace_id,
                MemoryProfileSnapshot.owner_subject_id == self.actor_id,
            )
            .order_by(MemoryProfileSnapshot.version.desc())
            .limit(1)
        )
        prev_attempts = 0
        if snapshot is None:
            snapshot = MemoryProfileSnapshot(workspace_id=self.workspace_id, owner_subject_id=self.actor_id,
                version=1, status="failed", source_fingerprint="")
            self.db.add(snapshot)
        else:
            prev_attempts, _, _ = _parse_refresh_failure_meta(str(snapshot.stale_reason or ""))
        attempts = prev_attempts + 1
        kind = "permanent" if _is_permanent_profile_error(error, reason) else "transient"
        snapshot.status = "failed"
        snapshot.stale_reason = (
            f"refresh_failed|{attempts}|{kind}|{reason[:100]}|{utc_now().isoformat()}"
        )[:240]
        self.db.commit()

    def refresh_profile(
        self,
        *,
        force: bool = False,
        provider_id: str | None = None,
        model_id: str | None = None,
    ) -> MemoryProfileView:
        latest = self.db.scalar(select(MemoryProfileSnapshot).where(
            MemoryProfileSnapshot.workspace_id == self.workspace_id,
            MemoryProfileSnapshot.owner_subject_id == self.actor_id,
        ).order_by(MemoryProfileSnapshot.version.desc()).limit(1))
        if not force and latest is not None and str(latest.stale_reason or "").startswith("refresh_failed|"):
            attempts, permanent, failed_at = _parse_refresh_failure_meta(str(latest.stale_reason))
            cooldown = _profile_failure_cooldown(attempts, permanent)
            if failed_at is not None and utc_now() - failed_at < cooldown:
                return self._profile_view(latest)
        lease, _ = claim_memory_job(
            self.db, workspace_id=self.workspace_id, kind="profile_refresh",
            resource_id=self.actor_id, window_key=str(uuid4()), force=force,
        )
        if lease is None:
            return self.get_profile()
        try:
            result = self._refresh_profile(
                force=force, provider_id=provider_id, model_id=model_id, lease=lease,
            )
            self.db.commit()
            lease.finish(success=True, status="ok")
            return result
        except Exception as exc:
            self.db.rollback()
            try:
                self._note_refresh_failure(exc)
            finally:
                lease.finish(success=False, status="error", error=str(exc))
            raise

    def _refresh_profile(
        self,
        *,
        force: bool = False,
        provider_id: str | None = None,
        model_id: str | None = None,
        lease=None,
    ) -> MemoryProfileView:
        records, atoms = self._atom_payloads()
        if not atoms:
            return MemoryProfileView(
                workspace_id=self.workspace_id,
                owner_subject_id=self.actor_id,
                status="empty",
            )
        fingerprint = _atom_fingerprint(records)
        selected_provider_id, selected_model_id = self._model_selection(provider_id, model_id)
        current = self.db.scalar(
            select(MemoryProfileSnapshot)
            .where(
                MemoryProfileSnapshot.workspace_id == self.workspace_id,
                MemoryProfileSnapshot.owner_subject_id == self.actor_id,
                MemoryProfileSnapshot.status.in_(("ready", "stale")),
            )
            .order_by(MemoryProfileSnapshot.version.desc())
            .limit(1)
        )
        if (
            current is not None
            and current.source_fingerprint == fingerprint
            and current.markdown.strip()
            and current.prompt_version == PROFILE_PROMPT_VERSION
            and (not selected_model_id or current.model_id == selected_model_id)
            and not current.stale_reason.startswith("refresh_failed")
            and not force
        ):
            if current.status == "stale":
                if lease is not None:
                    lease.fence(self.db)
                current.status = "ready"
                current.stale_reason = ""
                self.db.commit()
            return self._profile_view(current)
        from app.services.memory_governance import Owner, lock_guard
        from app.domain.memory_event_models import MemoryGuard
        owner = Owner(records[0].tenant_id, self.workspace_id, self.actor_id)
        manifest = section_manifest(self.db, owner, records)
        if not selected_provider_id or not selected_model_id:
            if lease is not None:
                lease.fence(self.db)
            changed = publish_sections(self.db, owner, manifest)
            if changed is None:
                self.db.rollback()
                raise AppError(409, "memory_profile_changed", "画像依据已变化")
            self.db.commit()
            # 未配置记忆提取/摘要模型：与 get_profile 一致降级为无模型的
            # 原子快照视图，而不是抛出 memory_profile_model_unconfigured，
            # 保证刷新入口在未配置状态下也不报英文错误、仍能看到全部原子。
            return self._atomic_snapshot_view()
        guard = self.db.get(MemoryGuard, owner.key)
        baseline = (guard.checkpoint or {}).get("profile_sources", {}) if guard else {}
        retained, dirty = [], atoms
        if (not force and current and current.model_id == selected_model_id
                and current.prompt_version == PROFILE_PROMPT_VERSION and baseline.get("provider") == selected_provider_id):
            retained, dirty = _profile_delta(current, baseline, manifest, atoms)
        generated = []
        model_id = selected_model_id
        if dirty or not retained:
            generated, model_id = self._generate_sections(dirty or atoms, selected_provider_id, selected_model_id, fingerprint)
        sections, claim_map, markdown = _merge_profile_sections(retained, generated)
        if lease is not None:
            lease.fence(self.db)
        guard = lock_guard(self.db, owner)
        for record in records:
            self.db.expire(record)
        if publish_sections(self.db, owner, manifest) is None:
            raise AppError(409, "memory_profile_sources_changed", "Memory sources changed during profile generation; refresh again")
        if (retained and len(dirty) < len(atoms) and current.source_fingerprint != fingerprint
                and model_id == selected_model_id and "profile_delta" in guard.checkpoint):
            from app.services.memory_budget import credit_profile_delta
            credit_profile_delta(self.db, owner, guard, provider=selected_provider_id, model=model_id,
                                 prompt=PROFILE_PROMPT_VERSION, atoms=len(atoms), dirty=len(dirty), fingerprint=fingerprint)
        guard.checkpoint = {**guard.checkpoint, "profile_sources": {
            "fingerprint": fingerprint, "provider": selected_provider_id,
            "groups": {key: group["hash"] for key, group in manifest.items()},
        }}
        return self._save_profile(sections, claim_map, markdown, fingerprint, {a["id"] for a in atoms}, model_id,
                                  manifest=manifest, owner=owner)

    def _generate_sections(self, atoms, selected_provider_id, selected_model_id, fingerprint):
        # UUID citations can consume most of a small model's output window.
        # Use short, request-local references on the wire; persist original IDs
        # for provenance, deletion and report-selection actions.
        atom_refs = {f"A{index + 1}": atom["id"] for index, atom in enumerate(atoms)}
        def compact_atom(atom):
            # Keep conditions and dates, but never serialize a redundant title
            # or empty fields twice (generation and verification).
            return {k:v for k,v in atom.items() if v is not None and v != ''
                    and not (k == 'title' and atom.get('statement','').startswith(v))}
        prompt_atoms = [{**compact_atom(atom), 'id':ref} for ref, atom in zip(atom_refs, atoms)]

        def resolve_references(values: Any) -> list[str]:
            return list(dict.fromkeys(
                atom_refs[str(value)] for value in values or [] if str(value) in atom_refs
            ))

        report_time = utc_now().strftime("%Y-%m-%d")
        prompt = (
            "你是 LearnGraph 的长期记忆摘要整理器。仅依据 ATOMS JSON 写一篇完整的"
            "中文记忆摘要。使用第二人称“你”。摘要是高层综合，选取最有价值的记忆主题，"
            "围绕有证据的长期事实、偏好和当前状态综合整理，不局限于学习评价。"
            "不要逐条复述记忆，不要堆砌旧任务、临时指令或无关细节。\n"
            "必须遵守：\n"
            "1. 每个段落只能陈述所引用 atom_ids 能直接支持的事实，绝不推断或发明。\n"
            "2. 合并重复事实；当前计划和稳定偏好分开；不要把一次事件写成习惯。\n"
            "3. 输入可能包含日期已过去但尚未更新状态的旧目标：不得写成当前/未来安排。"
            "如确有必要，只能写成曾经计划，并说明进度待确认，不推断已完成或未完成。\n"
            "4. overview 必填且是第一段概览，总体 1-4 句；overview_atom_ids "
            "只列出直接支撑概览的原子 ID，不要把所有原子都列入。\n"
            "5. dimensions 的栏目必须根据本次 ATOMS 中的实际记忆片段归纳，"
            "不得套用固定模板或预设分类表。先识别有证据的主题，再为每个主题"
            "生成简洁具体的 title 和相应 key，按内容关联与重要性组织顺序。"
            "栏目名称、数量和顺序随记忆内容变化；相关片段合并，没有证据的栏目省略，"
            "不要为了凑栏目而重复概览，也不要把不同主题强行归入同一栏目。\n"
            "6. 篇幅随有效记忆量调整，不为达到字数补写内容；全文硬上限约 2000 中文字符。"
            "最多 7 个主题，每个主题只写 1 个综合段落（不超过 240 字），"
            "每段引用 1-8 条最直接的证据。概览不超过 240 字，引用不超过 12 条。\n"
            "7. atom_ids 必须逐字来自输入中的 A1、A2 等短编号。\n"
            "8. 引用编号只放在 overview_atom_ids / atom_ids 字段，正文不得出现编号。\n\n"
            f"当前时间：{report_time}。\n\n"
            f"ATOMS JSON:\n{json.dumps(prompt_atoms, ensure_ascii=False)}"
        )
        try:
            payload, model_id = self._model_json(
                prompt=prompt,
                schema_name="memory_profile",
                schema=_profile_schema(),
                feature="memory_profile_summary",
                estimated_output_tokens=2_400,
                provider_id=selected_provider_id,
                model_id=selected_model_id,
            )
        except AppError:
            raise
        sections: list[dict[str, Any]] = []
        claim_map: dict[str, list[str]] = {}
        markdown_parts: list[str] = []
        raw_overview = _profile_prose(str(payload.get("overview") or ""), atom_refs) if isinstance(payload, dict) else ""
        raw_dimensions = payload.get("dimensions") if isinstance(payload, dict) else None
        overview_atom_ids = resolve_references(payload.get("overview_atom_ids")) if isinstance(payload, dict) else []
        if raw_overview and overview_atom_ids:
            sections.append(
                {
                    "kind": "overview",
                    "heading": "概览",
                    "paragraphs": [
                        {
                            "id": "overview",
                            "text": raw_overview[:_PROFILE_MAX_MARKDOWN_CHARS],
                            "atom_ids": overview_atom_ids,
                        }
                    ],
                }
            )
            claim_map["overview"] = overview_atom_ids
            markdown_parts.append(raw_overview)
        for dimension_index, raw_dimension in enumerate(raw_dimensions or []):
            if not isinstance(raw_dimension, dict):
                continue
            key = str(raw_dimension.get("key") or "").strip()[:64]
            title = str(raw_dimension.get("title") or "").strip()[:80]
            if not key or not title:
                continue
            paragraphs: list[dict[str, Any]] = []
            for paragraph_index, raw_paragraph in enumerate(
                raw_dimension.get("paragraphs") or []
            ):
                if not isinstance(raw_paragraph, dict):
                    continue
                text = _profile_prose(str(raw_paragraph.get("text") or ""), atom_refs)
                atom_ids = resolve_references(raw_paragraph.get("atom_ids"))
                if not text or not atom_ids:
                    continue
                claim_id = f"d{dimension_index}p{paragraph_index}"
                claim_map[claim_id] = atom_ids
                paragraphs.append(
                    {"id": claim_id, "text": text, "atom_ids": atom_ids}
                )
            if paragraphs:
                sections.append(
                    {
                        "kind": "dimension",
                        "key": key,
                        "heading": title,
                        "paragraphs": paragraphs,
                    }
                )
                markdown_parts.append(f"## {title}")
                markdown_parts.extend(item["text"] for item in paragraphs)
        markdown = "\n\n".join(markdown_parts).strip()[:_PROFILE_MAX_MARKDOWN_CHARS]
        if not markdown or not claim_map:
            raise AppError(
                502,
                "memory_profile_invalid",
                "The model returned a profile without atom-backed claims",
            )
        claims = [
            {
                "claim_id": paragraph["id"],
                "text": paragraph["text"],
                "atom_ids": paragraph["atom_ids"],
            }
            for section in sections
            for paragraph in section["paragraphs"]
        ]
        cited_ids = {atom_id for claim in claims for atom_id in claim["atom_ids"]}
        verification_atoms = [compact_atom(atom) for atom in atoms if atom["id"] in cited_ids]
        verification_prompt = (
            "你是记忆摘要事实校验器。逐条判断 CLAIMS 是否由其 atom_ids "
            "对应的 ATOMS 支持。摘要本身是高层综合，因此：\n"
            "已过去的目标日期不得写成当前或未来安排，"
            "也不得自行判断完成与否。\n"
            "必须判为**有效**：\n"
            "1. 把多个原子合并、并列、归类、去重，或按维度归纳成一条陈述；\n"
            "2. 用原子中出现过的信息作概括性表达，不改变原子所述内容；\n"
            "3. 省略原子中的细节——摘要不必包含全部原子。\n"
            "必须判为**无效**：\n"
            "1. 出现任何原子中不存在的事实、数字、时间、身份或动机推测；\n"
            "2. 把一次事件写成习惯，或把「尚未确定」写成「已经确定」；\n"
            "3. 时态不一致，或放大/缩小原子表达的确定性、范围与适用条件。\n"
            "只返回可保留的 valid_claim_ids 和违规原因。\n\n"
            f"当前时间：{report_time}。\n\n"
            f"ATOMS:\n{json.dumps(verification_atoms, ensure_ascii=False)}\n\n"
            f"CLAIMS:\n{json.dumps(claims, ensure_ascii=False)}"
        )
        # The verifier is a separate transmission. Never resend sources revoked during generation.
        self.db.expire_all()
        if _atom_fingerprint(_eligible_profile_records(self.db, self.workspace_id, self.actor_id)) != fingerprint:
            raise AppError(409, "memory_profile_sources_changed", "Memory sources changed during profile generation; refresh again")
        try:
            verification, _ = self._model_json(
                prompt=verification_prompt,
                schema_name="memory_profile_verification",
                schema=_profile_verification_schema(),
                feature="memory_profile_verification",
                estimated_output_tokens=800,
                provider_id=selected_provider_id,
                model_id=selected_model_id,
            )
        except AppError:
            raise
        valid_claim_ids = {
            str(value)
            for value in verification.get("valid_claim_ids") or []
            if str(value) in claim_map
        }
        verified_sections: list[dict[str, Any]] = []
        verified_claim_map: dict[str, list[str]] = {}
        markdown_parts = []
        for section in sections:
            paragraphs = [
                paragraph
                for paragraph in section["paragraphs"]
                if paragraph["id"] in valid_claim_ids
            ]
            if not paragraphs:
                continue
            kept = {"heading": section["heading"], "paragraphs": paragraphs}
            if section.get("kind"):
                kept["kind"] = section["kind"]
            if section.get("key"):
                kept["key"] = section["key"]
            verified_sections.append(kept)
            if section.get("kind") == "overview":
                markdown_parts.extend(paragraph["text"] for paragraph in paragraphs)
                for paragraph in paragraphs:
                    verified_claim_map[paragraph["id"]] = paragraph["atom_ids"]
            else:
                markdown_parts.append(f"## {section['heading']}")
                for paragraph in paragraphs:
                    verified_claim_map[paragraph["id"]] = paragraph["atom_ids"]
                    markdown_parts.append(paragraph["text"])
        sections = verified_sections
        claim_map = verified_claim_map
        markdown = "\n\n".join(markdown_parts).strip()[:_PROFILE_MAX_MARKDOWN_CHARS]
        if not markdown or not claim_map:
            raise AppError(
                502,
                "memory_profile_unsupported_claims",
                "No generated profile claims passed atom entailment verification",
            )
        return sections, model_id

    def _save_profile(self, sections, claim_map, markdown, fingerprint, allowed_ids, model_id, *, manifest, owner):
        version = (
            self.db.scalar(
                select(sql_func.max(MemoryProfileSnapshot.version)).where(
                    MemoryProfileSnapshot.workspace_id == self.workspace_id,
                    MemoryProfileSnapshot.owner_subject_id == self.actor_id,
                )
            )
            or 0
        ) + 1
        now = utc_now()
        for snapshot in self.db.scalars(
            select(MemoryProfileSnapshot).where(
                MemoryProfileSnapshot.workspace_id == self.workspace_id,
                MemoryProfileSnapshot.owner_subject_id == self.actor_id,
                MemoryProfileSnapshot.status.in_(("ready", "stale", "failed")),
            )
        ).all():
            snapshot.status = "stale"
            snapshot.stale_reason = "superseded_by_new_profile"
        snapshot = MemoryProfileSnapshot(
            workspace_id=self.workspace_id,
            owner_subject_id=self.actor_id,
            version=version,
            status="ready",
            markdown=markdown,
            structured_sections=sections,
            source_fingerprint=fingerprint,
            source_atom_ids=sorted(allowed_ids),
            claim_atom_map=claim_map,
            prompt_version=PROFILE_PROMPT_VERSION,
            model_id=model_id,
            generated_at=now,
            activated_at=now,
        )
        self.db.add(snapshot)
        if manifest:
            from app.services.memory_graph import link_profile
            link_profile(self.db, owner, snapshot, manifest)
        self.db.commit()
        self.db.refresh(snapshot)
        return self._profile_view(snapshot)

    def _create_user_evidence(
        self, text: str, *, observed_at: datetime | None = None
    ) -> MemoryEvidence:
        now = observed_at or utc_now()
        evidence = MemoryEvidence(
            workspace_id=self.workspace_id,
            source_kind="user_statement",
            source_id=f"profile-intent:{uuid4()}",
            authorship="user",
            observed_at=now,
            content_hash=_content_hash(text),
            excerpt=text[:_EXCERPT_CHARS],
            profile_eligible=True,
            eligibility_reason="explicit_profile_edit",
        )
        self.db.add(evidence)
        self.db.flush()
        return evidence

    def _existing_atom_context(self, selected_atom_ids: list[str] | None = None, *, include_legacy: bool = False) -> list[dict[str, Any]]:
        query = select(MemoryRecord).where(
            MemoryRecord.workspace_id == self.workspace_id, MemoryRecord.tenant_id == self.workspace.tenant_id,
            MemoryRecord.state == "active",
            MemoryRecord.deleted_at.is_(None), MemoryRecord.content_destroyed_at.is_(None),
            (MemoryRecord.subject_user_id.is_(None)) | (MemoryRecord.subject_user_id == self.actor_id),
        )
        if not include_legacy:
            query = query.where(MemoryRecord.atom_schema_version >= 1)
        records = list(self.db.scalars(query.order_by(MemoryRecord.updated_at.desc(), MemoryRecord.id).limit(80)))
        selected = set(selected_atom_ids or [])
        if selected:
            explicit = list(self.db.scalars(query.where(MemoryRecord.id.in_(selected))))
            if {record.id for record in explicit} != selected:
                raise AppError(404, "memory_profile_target_unavailable", "Selected memory unavailable")
            records = list({record.id: record for record in [*explicit, *records]}.values())
        return [
            {
                "id": record.id,
                "canonical_key": record.canonical_key,
                "atom_kind": record.atom_kind,
                "title": record.title,
                "ledger_status": record.ledger_status,
                "temporal_status": record.temporal_status,
                "summary_eligibility": record.summary_eligibility,
                "event_at": record.event_at.isoformat() if record.event_at else None,
                "temporal_display": (
                    ((record.structured_payload or {}).get("temporal_semantics") or {}).get("normalized_display")
                    if isinstance((record.structured_payload or {}).get("temporal_semantics"), dict)
                    else None
                ),
                "created_at": record.created_at.isoformat(),
                "updated_at": record.updated_at.isoformat(),
            }
            for record in records
        ]

    def apply_intent(
        self, request: MemoryProfileIntentRequest
    ) -> MemoryProfileIntentResult:
        text = request.text.strip()
        unsafe_reason = _unsafe_memory_reason(text)
        if unsafe_reason:
            raise AppError(
                422,
                "memory_profile_write_blocked",
                "This text cannot be stored as long-term memory",
                {"reason": unsafe_reason},
            )
        self._repair_search_projection_if_needed()
        now = request.observed_at or utc_now()
        existing_atoms = self._existing_atom_context(request.selected_atom_ids)
        evidence = self._create_user_evidence(text, observed_at=now)
        prompt = (
            "你是 LearnGraph 的原子记忆整理器。把本次明确由用户输入的修改意图转换为"
            "最小、规范化、可验证的原子操作。不要保存输入原文，不要发明事实。\n"
            f"可信当前时间：{now.isoformat()}；用户时区：{request.timezone_name}。\n"
            "时间规则：把用户输入中的时间表达（无论是过去时间如“昨天”“上周”“10月18日”，还是未来时间如“下周”“明天下午”）"
            "原样放入 time_expression，不要自行换算成绝对时间；程序会用消息发生时间和用户时区确定性规范化。"
            "计划过去不等于完成；"
            "取消用 CANCEL；改期用 RESCHEDULE；没有足够信息则 NOOP。\n"
            "一次事件不能推断成习惯。CREATE 每条只能有一个事实。"
            "所有非 NOOP 操作必须引用本次 evidence_id。"
            "修改已有记忆时必须使用 EXISTING_ATOMS 中的 target_memory_id。\n\n"
            f"evidence_id={evidence.id}\n"
            f"用户输入：{text}\n"
            f"选中的摘要文字：{request.selected_text or '（无）'}\n"
            f"选中的 atom_ids：{json.dumps(request.selected_atom_ids, ensure_ascii=False)}\n"
            "EXISTING_ATOMS:\n"
            f"{json.dumps(existing_atoms, ensure_ascii=False)}"
        )
        selected_provider_id, selected_model_id = self._model_selection(
            request.provider_id, request.model_id
        )
        payload, _ = self._model_json(
            prompt=prompt,
            schema_name="memory_atom_intent",
            schema=_atomization_schema(),
            feature="memory_profile_intent",
            estimated_output_tokens=1_400,
            provider_id=selected_provider_id,
            model_id=selected_model_id,
        )
        return self.apply_atom_operations(
            request, payload, evidence,
            self._existing_atom_context(request.selected_atom_ids),
            provider_id=selected_provider_id, model_id=selected_model_id,
        )

    def apply_atom_operations(
        self,
        request: MemoryProfileIntentRequest,
        payload: dict[str, Any],
        evidence: MemoryEvidence,
        existing_atoms: list[dict[str, Any]],
        *,
        provider_id: str,
        model_id: str,
        refresh: bool = True,
    ) -> MemoryProfileIntentResult:
        """Execute validated atom operations through the shared draft/event pipeline."""
        now = request.observed_at or utc_now()
        selected_provider_id, selected_model_id = provider_id, model_id
        affected: list[str] = []
        drafts_created = 0
        auto_committed = 0
        normalizer = TemporalNormalizer()
        for raw in (payload.get("atoms") or [])[:8]:
            if not isinstance(raw, dict):
                continue
            operation = str(raw.get("operation") or "NOOP").upper()
            if operation not in _ALLOWED_OPERATIONS or operation == "NOOP":
                continue
            target = str(raw.get("target_memory_id") or "").strip() or None
            canonical_key = str(raw.get("canonical_key") or "").strip() or None
            if operation != "CREATE":
                resolved = resolve_target_for_operation(
                    operation,
                    target_memory_id=target,
                    canonical_key=canonical_key,
                    records=existing_atoms,
                )
                if resolved is None:
                    continue
                target = resolved
                target_atom = next(
                    (item for item in existing_atoms if item["id"] == resolved), None
                )
                canonical_key = canonical_key or str(
                    (target_atom or {}).get("canonical_key") or ""
                ).strip() or None
            statement = str(raw.get("statement") or "").strip()[:4_000]
            title = str(raw.get("title") or "").strip()[:240]
            if not statement or not title:
                continue
            if _unsafe_memory_reason(f"{title}\n{statement}"):
                continue
            supported = operation not in {"CREATE", "UPDATE", "CORRECT", "SUPERSEDE"} or profile_statement_supported(request.text, statement)
            if supported and operation in {"CREATE", "UPDATE", "CORRECT", "SUPERSEDE"}:
                title = statement[:60]
            evidence_ids = [
                str(value) for value in raw.get("evidence_ids") or []
            ]
            if evidence.id not in evidence_ids:
                continue
            confidence = min(1.0, max(0.0, float(raw.get("confidence") or 0.0)))
            importance = min(1.0, max(0.0, float(raw.get("importance") or 0.5)))
            raw_temporal_status = str(raw.get("temporal_status") or "timeless")
            eligibility = str(raw.get("summary_eligibility") or "durable")
            if eligibility not in {
                "durable", "current", "historical", "excluded",
            }:
                # Never let an out-of-vocabulary model value (e.g. legacy
                # "eligible") silently exclude a valid atom from the summary.
                eligibility = "durable"
            event_at = _parse_iso(raw.get("event_at"))
            valid_until = _parse_iso(raw.get("valid_until"))
            next_review = _parse_iso(raw.get("next_review_at"))
            temporal_semantics: dict[str, Any] | None = None
            time_expression = str(
                raw.get("time_expression") or raw.get("original_expression") or ""
            )
            if time_expression:
                semantics = normalizer.normalize(
                    time_expression,
                    observed_at=now,
                    timezone_name=request.timezone_name,
                    prefer_past=raw_temporal_status in {"timeless", "completed", "historical"},
                )
                temporal_semantics = semantics.as_dict()
                if semantics.start_at is not None and event_at is None:
                    event_at = semantics.start_at
                if (
                    semantics.end_at is not None
                    and valid_until is None
                    and raw_temporal_status
                    in {
                        "planned",
                        "ongoing",
                        "scheduled",
                        "tentative",
                        "rescheduled",
                        "in_progress",
                    }
                ):
                    valid_until = semantics.end_at
            if event_at is None:
                event_at = now
            temporal_anchor = valid_until or event_at
            temporal_status = normalize_plan_status(
                raw_temporal_status,
                start_at=temporal_anchor,
                now=now,
            )
            if temporal_status == "lapsed_unverified":
                eligibility = "historical"
                next_review = None
            elif temporal_status in {
                "tentative", "scheduled", "rescheduled", "in_progress",
            } and temporal_anchor is not None and next_review is None:
                next_review = temporal_anchor + timedelta(days=1)
            structured = {
                "atom_schema_version": 1,
                "atom_kind": str(raw.get("atom_kind") or "fact")[:64],
                "canonical_key": canonical_key or "",
                "ledger_status": "active",
                "temporal_status": temporal_status,
                "summary_eligibility": eligibility,
                "event_at": event_at.isoformat() if event_at else None,
                "valid_from": raw.get("valid_from"),
                "valid_until": valid_until.isoformat() if valid_until else None,
                "next_review_at": next_review.isoformat() if next_review else None,
                "last_verified_at": now.isoformat(),
                "timezone_name": request.timezone_name,
                "evidence_ids": [evidence.id],
                "temporal_semantics": temporal_semantics,
                "usage_policy": classify_memory(statement, str(raw.get("memory_type") or "semantic_memory")),
                "provenance": {
                    "authorship": "user",
                    "source_kinds": ["user_statement"],
                    "profile_eligible": True,
                    "admission_version": 1,
                },
            }
            structured = ensure_plan_canonical_key(structured, title=title)
            if operation == "RESCHEDULE":
                structured["plan_change_text"] = plan_change_text("rescheduled")
            elif operation == "CANCEL":
                structured["plan_change_text"] = plan_change_text("cancelled")
            elif operation == "COMPLETE":
                structured["plan_change_text"] = plan_change_text("completed")
            draft = self.memory.create_draft(
                MemoryDraftCreateRequest(
                    operation=operation,  # type: ignore[arg-type]
                    memory_type=str(raw.get("memory_type") or "semantic_memory"),
                    target_memory_id=target,
                    proposed_scope_type="workspace",
                    title=title,
                    content=statement,
                    structured_payload=structured,
                    source_refs=[
                        {
                            "type": "memory_evidence",
                            "id": evidence.id,
                            "source_kind": "user_statement",
                        }
                    ],
                    confidence=confidence,
                    importance=importance,
                    created_by="user_profile_intent",
                    auto_commit=False,
                )
            )
            drafts_created += 1
            if draft.status == "COMMITTED":
                auto_committed += 1
                if draft.result_memory_id:
                    affected.append(draft.result_memory_id)
            elif confidence >= 0.7 and supported:
                decision = MemoryDraftDecisionRequest(
                    decision="commit",
                    reason="explicit_user_profile_intent",
                )
                try:
                    with self.memory.atomic_write():
                        committed = self.memory._decide_draft(draft.id, decision, automatic=True)
                except Exception as exc:
                    # A damaged FTS shadow table can fail only when SQLite
                    # mutates a particular index segment, so an earlier global
                    # integrity probe may not see it. The draft transaction is
                    # rolled back by MemoryService.atomic_write; repair the
                    # derived view and retry this same draft without calling the
                    # model again or duplicating evidence.
                    if not is_memory_search_fts_corruption(exc):
                        raise
                    self._repair_search_projection_if_needed(force=True)
                    with self.memory.atomic_write():
                        committed = self.memory._decide_draft(draft.id, decision, automatic=True)
                auto_committed += 1
                if committed.result_memory_id:
                    affected.append(committed.result_memory_id)
        self.db.commit()
        profile_status = "stale"
        if auto_committed and refresh:
            try:
                profile_status = self.refresh_profile(
                    force=True,
                    provider_id=selected_provider_id,
                    model_id=selected_model_id,
                ).status
            except AppError:
                profile_status = "stale"
        return MemoryProfileIntentResult(
            status="ok" if drafts_created else "no_change",
            drafts_created=drafts_created,
            auto_committed=auto_committed,
            affected_memory_ids=affected,
            profile_status=profile_status,
            provider_id=selected_provider_id or None,
            model_id=selected_model_id or None,
        )

    def migrate_legacy_atoms(self, *, limit: int = 20) -> dict[str, int]:
        """LLM-normalize legacy entries without treating unverified sources as facts."""

        records = list(
            self.db.scalars(
                select(MemoryRecord)
                .where(
                    MemoryRecord.workspace_id == self.workspace_id,
                    MemoryRecord.state == "active",
                    MemoryRecord.atom_schema_version == 0,
                )
                .order_by(MemoryRecord.updated_at, MemoryRecord.id)
                .limit(max(1, min(limit, 50)))
            ).all()
        )
        if not records:
            return {"reviewed": 0, "migrated": 0, "created": 0, "deferred": 0}
        inputs: list[dict[str, Any]] = []
        by_id = {record.id: record for record in records}
        bodies: dict[str, str] = {}
        for record in records:
            revision = self.db.scalar(
                select(MemoryRevision)
                .where(
                    MemoryRevision.workspace_id == self.workspace_id,
                    MemoryRevision.memory_id == record.id,
                    MemoryRevision.revision == record.revision,
                )
                .limit(1)
            )
            if revision is None or not revision.content:
                continue
            bodies[record.id] = revision.content
            inputs.append(
                {
                    "id": record.id,
                    "type": record.record_kind,
                    "title": record.title,
                    "content": revision.content,
                    "source": record.source,
                    "updated_at": record.updated_at.isoformat(),
                }
            )
        if not inputs:
            return {
                "reviewed": len(records),
                "migrated": 0,
                "created": 0,
                "deferred": len(records),
            }
        prompt = (
            "你是 LearnGraph 旧记忆迁移器。把每条 LEGACY_MEMORY 拆成一个或多个"
            "最小原子。只能重述输入已有事实，不能补全或推断。每个原子必须带"
            " source_memory_id。一次事件不能改写成习惯；旧计划若时间已经过去且"
            "没有完成证据，temporal_status=lapsed_unverified、"
            "summary_eligibility=historical。无长期价值的内容可以不输出。"
            "statement 使用中性、精确中文，不复制冗余上下文。\n"
            f"可信当前时间：{utc_now().isoformat()}。\n\n"
            f"LEGACY_MEMORY JSON:\n{json.dumps(inputs, ensure_ascii=False)}"
        )
        payload, _ = self._model_json(
            prompt=prompt,
            schema_name="memory_legacy_atom_migration",
            schema=_legacy_migration_schema(),
            feature="memory_legacy_migration",
            estimated_output_tokens=2_400,
        )
        grouped: dict[str, list[dict[str, Any]]] = {}
        for raw in payload.get("atoms") or []:
            if not isinstance(raw, dict):
                continue
            source_id = str(raw.get("source_memory_id") or "")
            if source_id not in by_id:
                continue
            if not str(raw.get("statement") or "").strip():
                continue
            grouped.setdefault(source_id, []).append(raw)
        migrated = 0
        created_count = 0
        now = utc_now()
        for source_id, atoms in grouped.items():
            source = by_id[source_id]
            user_confirmed = source.source == "user" or source.source.startswith(
                ("user_", "draft:user")
            )
            evidence = MemoryEvidence(
                workspace_id=self.workspace_id,
                source_kind=(
                    "legacy_user_confirmed"
                    if user_confirmed
                    else "legacy_unverified"
                ),
                source_id=source.id,
                authorship="user" if user_confirmed else "unknown",
                observed_at=source.updated_at,
                content_hash=_content_hash(bodies[source_id]),
                excerpt=bodies[source_id][:_EXCERPT_CHARS],
                profile_eligible=user_confirmed,
                eligibility_reason=(
                    "legacy_user_managed_memory"
                    if user_confirmed
                    else "legacy_source_not_message_granular"
                ),
            )
            self.db.add(evidence)
            self.db.flush()
            for index, raw in enumerate(atoms[:8]):
                temporal = str(raw.get("temporal_status") or "timeless")
                requested_eligibility = str(
                    raw.get("summary_eligibility") or "durable"
                )
                if requested_eligibility not in {
                    "durable", "current", "historical", "excluded",
                }:
                    # Never let an out-of-vocabulary model value (e.g. legacy
                    # "eligible") silently exclude a valid atom from the summary.
                    requested_eligibility = "durable"
                eligibility = (
                    requested_eligibility if user_confirmed else "excluded"
                )
                valid_until = _parse_iso(raw.get("valid_until"))
                event_at = _parse_iso(raw.get("event_at"))
                temporal_anchor = valid_until or event_at
                next_review = _parse_iso(raw.get("next_review_at"))
                if (
                    temporal == "planned"
                    and temporal_anchor is not None
                    and temporal_anchor <= now
                ):
                    temporal = "lapsed_unverified"
                    eligibility = "historical"
                    next_review = None
                elif temporal == "planned" and next_review is None:
                    next_review = (
                        temporal_anchor or now
                    ) + timedelta(days=1)
                structured = {
                    "atom_schema_version": 1,
                    "atom_kind": str(raw.get("atom_kind") or "fact")[:64],
                    "canonical_key": str(
                        raw.get("canonical_key") or ""
                    )[:240],
                    "ledger_status": "active",
                    "temporal_status": temporal,
                    "summary_eligibility": eligibility,
                    "event_at": event_at.isoformat() if event_at else None,
                    "valid_until": (
                        valid_until.isoformat() if valid_until else None
                    ),
                    "next_review_at": (
                        next_review.isoformat() if next_review else None
                    ),
                    "last_verified_at": (
                        now.isoformat() if user_confirmed else None
                    ),
                    "timezone_name": "Asia/Shanghai",
                    "evidence_ids": [evidence.id],
                    "provenance": {
                        "authorship": evidence.authorship,
                        "source_kinds": [evidence.source_kind],
                        "profile_eligible": user_confirmed,
                        "migrated_from": source.id,
                    },
                }
                title = str(raw.get("title") or source.title).strip()[:240]
                statement = str(raw.get("statement") or "").strip()[:4_000]
                confidence = min(
                    1.0, max(0.0, float(raw.get("confidence") or source.confidence))
                )
                importance = min(
                    1.0, max(0.0, float(raw.get("importance") or source.importance))
                )
                if index == 0:
                    self.memory.update(
                        source.id,
                        MemoryUpdateRequest(
                            title=title,
                            content=statement,
                            source_ids=[evidence.id],
                            structured_payload=structured,
                            confidence=confidence,
                            importance=importance,
                            reason="legacy_atom_migration",
                        ),
                    )
                    migrated += 1
                else:
                    self.memory.create(
                        MemoryCreateRequest(
                            title=title,
                            content=statement,
                            record_kind=str(
                                raw.get("memory_type") or source.record_kind
                            ),
                            source="legacy_migration",
                            source_ids=[evidence.id],
                            structured_payload=structured,
                            confidence=confidence,
                            importance=importance,
                        )
                    )
                    created_count += 1
        deferred = len(records) - len(grouped)
        return {
            "reviewed": len(records),
            "migrated": migrated,
            "created": created_count,
            "deferred": deferred,
        }


def reconcile_workspace_temporal_atoms(
    db: Session,
    workspace: Workspace,
    settings: Settings,
    *,
    now: datetime | None = None,
) -> dict[str, int]:
    """Expire unverified plans without ever pretending that they completed."""

    current = _as_utc(now or utc_now())
    records = list(
        db.scalars(
            select(MemoryRecord).where(
                MemoryRecord.workspace_id == workspace.id,
                MemoryRecord.state == "active",
                MemoryRecord.ledger_status == "active",
                MemoryRecord.temporal_status.in_(("planned", "scheduled", "tentative")),
                MemoryRecord.next_review_at.is_not(None),
                MemoryRecord.next_review_at <= current,
            )
        ).all()
    )
    if not records:
        return {"reviewed": 0, "lapsed": 0}
    service = MemoryService(
        db,
        workspace,
        "system:memory-temporal-reconciliation",
        memory_provider_for_workspace(
            db,
            workspace,
            "system:memory-temporal-reconciliation",
            settings,
        ),
        settings.memory_root,
    )
    lapsed = 0
    for record in records:
        record_id = record.id
        structured = dict(record.structured_payload or {})
        structured["temporal_status"] = "lapsed_unverified"
        structured["summary_eligibility"] = "historical"
        structured["next_review_at"] = None
        structured["plan_change_text"] = "原计划 → 已逾期，待确认"
        update_payload = MemoryUpdateRequest(
            structured_payload=structured,
            reason="planned_time_passed_without_completion_evidence",
        )
        try:
            service.update(record_id, update_payload)
        except Exception as exc:
            if not is_memory_search_fts_corruption(exc):
                raise
            # The update transaction is rolled back by the failed projector
            # write. Repair the derived index, then retry the same lifecycle
            # revision; the event log remains the source of truth.
            db.rollback()
            store = service._event_store()
            MemoryProjector(db, cipher=store.cipher).rebuild_search_projection()
            db.commit()
            service.update(record_id, update_payload)
        # The event projection must stop recalling a lapsed plan even when its
        # original end_at is still in the future.
        for document in db.scalars(
            select(MemorySearchDocument).where(
                MemorySearchDocument.target_type == "memory",
                MemorySearchDocument.target_id == record_id,
            )
        ).all():
            document.status = "lapsed"
            if db.bind is not None and db.connection().dialect.name == "sqlite":
                db.execute(
                    text("DELETE FROM memory_search_fts WHERE document_id = :id"),
                    {"id": document.id},
                )
        lapsed += 1
    db.commit()
    return {"reviewed": len(records), "lapsed": lapsed}
