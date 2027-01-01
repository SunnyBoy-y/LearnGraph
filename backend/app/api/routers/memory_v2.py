from __future__ import annotations

from dataclasses import asdict
from uuid import uuid4

from fastapi import APIRouter
from sqlalchemy import select

from app.api.deps import AppSettings, CurrentWorkspace, DB
from app.api.memory_deps import event_store, memory_scope
from app.core.errors import AppError
from app.domain.memory_event_models import (
    MemoryAccessLog,
    MemoryContextPackage,
)
from app.domain.models import ChatSession, MemoryRecord
from app.domain.schemas.context_builds import ContextBuildRequest, ContextBuildView
from app.domain.schemas.memory_v2 import (
    MemoryBatchFeedbackRequest,
    MemoryBatchRetractRequest,
    MemoryEventAppendRequest,
    MemoryEventView,
    MemoryFeedbackRequest,
    MemoryForgetRequest,
)
from app.services.context_builder import ContextBuilder
from app.services.context_telemetry import ContextTelemetryWriter
from app.services.memory_commands import MemoryCommandService
from app.services.memory_governance import Owner, read_fence
from app.services.memory_cutover import MemoryCutoverService
from app.services.memory_event_ingestor import EventActor, MemoryEventIngestor
from app.services.memory_projector import MemoryProjector
from app.services.memory_retrieval import MemoryHybridRetriever
from app.services.memory_router import MemoryRouter
from app.services.authorization import AuthorizationService


router = APIRouter(prefix="/memory", tags=["memory-v2"])


def _allowed_sensitivity(payload: ContextBuildRequest) -> frozenset[str]:
    permitted = {"public", "normal", "private"}
    return frozenset(value for value in payload.allowed_sensitivity if value in permitted)


@router.get("/architecture/status")
def architecture_status(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    context.require_permission("workspace.manage")
    return MemoryCutoverService(db, settings).architecture_status()


@router.post("/maintenance/replay-validate")
def replay_validate(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    context.require_permission("workspace.manage")
    report = MemoryCutoverService(db, settings).replay_validate(context.workspace.id)
    return asdict(report)


@router.post("/export/events")
def export_event_manifest(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    context.require_permission("workspace.manage")
    return MemoryCutoverService(db, settings).export_manifest(context.workspace.id, actor_id=context.principal.user_id)


@router.post("/events", response_model=MemoryEventView)
def append_event(
    payload: MemoryEventAppendRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryEventView:
    """Management envelopes only. Personal content must use the governed command routes."""
    context.require_permission("workspace.manage")
    scope = memory_scope(
        context,
        task_id=payload.scope.task_id,
        conversation_id=payload.conversation_id,
    )
    # Client-supplied identity fields are assertions only; authority comes from
    # bearer principal + X-Workspace-ID.
    if payload.scope.tenant_id and payload.scope.tenant_id != scope.tenant_id:
        raise AppError(403, "memory_scope_mismatch", "Event tenant does not match principal")
    if payload.scope.workspace_id and payload.scope.workspace_id != scope.workspace_id:
        raise AppError(403, "memory_scope_mismatch", "Event workspace does not match principal")
    if payload.scope.subject_user_id and payload.scope.subject_user_id != scope.principal_user_id:
        raise AppError(403, "memory_scope_mismatch", "Event subject does not match principal")
    if payload.aggregate_type == "memory_atom" or payload.event_type.startswith("memory."):
        raise AppError(409, "memory_command_required", "请通过记忆管理接口写入或更新记忆")
    if payload.producer != "api":
        raise AppError(403, "memory_event_producer_restricted", "该来源仅供内部使用")
    result = MemoryEventIngestor(event_store(db, settings)).ingest(
        scope,
        EventActor("user", context.principal.user_id),
        payload,
    )
    db.commit()
    return MemoryEventView(
        event_id=result.event.event_id,
        stream_id=result.event.stream_id,
        stream_version=result.event.stream_version,
        global_position=result.event.global_position,
        event_type=result.event.event_type,
        event_schema_version=result.event.event_schema_version,
        payload_hash=result.event.payload_hash,
        occurred_at=result.event.occurred_at,
        ingested_at=result.event.ingested_at,
        idempotent_replay=result.idempotent_replay,
    )


@router.post("/search")
def search_memory(
    payload: ContextBuildRequest,
    db: DB,
    context: CurrentWorkspace,
) -> dict:
    if payload.conversation_id:
        session = db.scalar(
            select(ChatSession).where(
                ChatSession.id == payload.conversation_id,
                ChatSession.workspace_id == context.workspace.id,
            )
        )
        if session is None or not AuthorizationService(
            db, context.principal
        ).can_access_resource(context.workspace, "session", session.id, "read"):
            raise AppError(404, "conversation_not_found", "Conversation was not found")
    scope = memory_scope(
        context,
        task_id=payload.task_id,
        conversation_id=payload.conversation_id,
        agent_id=payload.agent_id,
        allowed_sensitivity=_allowed_sensitivity(payload),
    )
    owner = Owner(scope.tenant_id, scope.workspace_id, scope.principal_user_id)
    if not read_fence(db, owner, payload.conversation_id):
        return {"route": [], "candidates": [], "conflicts": [], "explanations": [], "excluded": {},
                "degraded_modes": ["policy_disabled"], "policy_version": ContextBuilder.POLICY_VERSION}
    routed = MemoryRouter(MemoryHybridRetriever(db), db=db).route(scope, payload.query)
    return {
        "route": list(routed.routes),
        "candidates": [
            {
                "target_id": item.target_id,
                "target_type": item.target_type,
                "title": item.title,
                "content": item.content,
                "score": item.score,
                "component_scores": item.component_scores,
                "source_event_id": item.source_event_id,
            }
            for item in routed.retrieval.candidates
        ],
        "conflicts": [],
        "explanations": [],
        "excluded": routed.retrieval.excluded,
        "degraded_modes": list(routed.retrieval.degraded_modes),
        "policy_version": routed.policy_version,
    }


@router.post("/context/build", response_model=ContextBuildView)
def build_context(
    payload: ContextBuildRequest,
    db: DB,
    context: CurrentWorkspace,
) -> ContextBuildView:
    if payload.conversation_id:
        session = db.scalar(
            select(ChatSession).where(
                ChatSession.id == payload.conversation_id,
                ChatSession.workspace_id == context.workspace.id,
            )
        )
        if session is None or not AuthorizationService(
            db, context.principal
        ).can_access_resource(context.workspace, "session", session.id, "read"):
            raise AppError(404, "conversation_not_found", "Conversation was not found")
    scope = memory_scope(
        context,
        task_id=payload.task_id,
        conversation_id=payload.conversation_id,
        agent_id=payload.agent_id,
        allowed_sensitivity=_allowed_sensitivity(payload),
    )
    owner = Owner(scope.tenant_id, scope.workspace_id, scope.principal_user_id)
    if not read_fence(db, owner, payload.conversation_id):
        return ContextBuildView(context_build_id=str(uuid4()), manifest_status="policy_disabled",
                                total_tokens=0, package_hash="", degraded_modes=["policy_disabled"])
    built = ContextBuilder(db, MemoryRouter(MemoryHybridRetriever(db), db=db)).build(scope, payload)
    ContextTelemetryWriter(db).write(scope, payload, built.view)
    return built.view


@router.get("/context/manifests")
def list_context_manifests(
    db: DB,
    context: CurrentWorkspace,
    session_id: str | None = None,
    message_id: str | None = None,
    context_build_id: str | None = None,
) -> list[dict]:
    """Return persisted, real Context Manifest receipts for this workspace.

    The API never recomputes a historical manifest from the current query; it
    reads the durable ``MemoryContextPackage`` + ``MemoryAccessLog`` rows that
    were written when the context was built.
    """
    context.require_permission("workspace.manage")
    statement = select(MemoryContextPackage).where(
        MemoryContextPackage.workspace_id == context.workspace.id
    )
    if session_id:
        statement = statement.where(MemoryContextPackage.conversation_id == session_id)
    if message_id:
        statement = statement.where(MemoryContextPackage.message_id == message_id)
    if context_build_id:
        statement = statement.where(MemoryContextPackage.id == context_build_id)
    packages = db.scalars(
        statement.order_by(MemoryContextPackage.created_at.desc()).limit(100)
    ).all()
    access_logs = {
        log.context_build_id: log
        for log in db.scalars(
            select(MemoryAccessLog).where(
                MemoryAccessLog.workspace_id == context.workspace.id,
                MemoryAccessLog.context_build_id.in_(
                    [package.id for package in packages]
                ),
            )
        ).all()
    }
    return [
        {
            "context_build_id": package.id,
            "session_id": package.conversation_id,
            "message_id": package.message_id,
            "status": package.outcome_status or "unknown",
            "candidate_ids": package.candidate_ids_json,
            "retrieved_ids": package.retrieved_ids_json,
            "selected_ids": package.selected_ids_json,
            "injected_ids": package.injected_ids_json,
            "excluded_ids": package.excluded_ids_json,
            "truncated_ids": package.truncated_ids_json,
            "reason_codes": package.reason_codes_json,
            "excluded_counts": package.excluded_counts_json,
            "section_tokens": package.section_token_usage_json,
            "total_tokens": package.total_tokens,
            "injected_tokens": getattr(access_logs.get(package.id), "injected_tokens", 0),
            "package_hash": package.package_hash,
            "created_at": package.created_at,
        }
        for package in packages
    ]


def _apply_feedback(db, context, settings, ids, request, correction=None):
    from app.api.routers.memory import service
    from app.domain.schemas.management import MemoryUpdateRequest

    writer = service(db, context, settings)
    commands = MemoryCommandService(db, event_store(db, settings))
    scope = memory_scope(context)
    with writer.atomic_write():
        for memory_id in sorted(ids):
            record = writer._inspectable(memory_id)
            revision = record.revision
            row = commands.feedback(scope, memory_id, actor_id=context.principal.user_id,
                feedback_type=request.feedback_type, payload=request.payload, commit=False)
            if revision != record.revision:
                raise AppError(409, "memory_revision_conflict", "记忆已更新，请刷新再确认")
            if correction is not None:
                record.assertion_type = "explicit"
                record.lifecycle_status = "active"
            if correction is not None or request.feedback_type in {"correct", "project_only"}:
                confirmation = request.feedback_type == "correct"
                change = correction
                if change is None:
                    active = commands._active_revision(scope.workspace_id, memory_id)
                    if not active or active.revision != revision or not active.content or active.content_hash != record.content_hash:
                        raise AppError(409, "memory_revision_conflict", "当前记忆内容已不可验证")
                    change = MemoryUpdateRequest(content=active.content, expected_revision=revision,
                                                 reason="user_confirm" if confirmation else "project_only")
                writer.update(memory_id, change,
                    user_action=confirmation or correction is not None, confirm_content=confirmation)
                if settings.memory_write_mode == "legacy":
                    active = commands._active_revision(scope.workspace_id, memory_id)
                    event = commands.mirror_legacy_record(scope, record, content=active.content,
                        operation="UPDATE", actor_id=context.principal.user_id, atomic_index=True)
                    MemoryProjector(db).apply(event, commands._payload(record, active.content))
            else:
                writer._mark_profile_stale("memory_feedback")
        return {"feedback_id": row.id, "applied_event_id": record.head_event_id,
                "memory_id": record.id, "revision": record.revision}


@router.post("/batch-feedback")
def record_feedback_batch(
    payload: MemoryBatchFeedbackRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    ids = list(dict.fromkeys(payload.memory_ids))
    records = db.scalars(
        select(MemoryRecord).where(
            MemoryRecord.workspace_id == context.workspace.id,
            MemoryRecord.id.in_(ids),
        )
    ).all()
    by_id = {record.id: record for record in records}
    for memory_id in ids:
        record = by_id.get(memory_id)
        if record is None or record.subject_user_id not in {None, context.principal.user_id}:
            raise AppError(404, "memory_not_found", "Memory was not found")
        if record.subject_user_id is None or payload.feedback_type == "project_only":
            context.require_permission("workspace.manage")
    _apply_feedback(db, context, settings, ids, payload)
    return {"processed_count": len(ids), "feedback_type": payload.feedback_type}


@router.post("/batch-retract")
def retract_memories_batch(
    payload: MemoryBatchRetractRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    context.require_permission("workspace.manage")
    ids = list(dict.fromkeys(payload.memory_ids))
    records = db.scalars(
        select(MemoryRecord).where(
            MemoryRecord.workspace_id == context.workspace.id,
            MemoryRecord.id.in_(ids),
        )
    ).all()
    by_id = {record.id: record for record in records}
    for memory_id in ids:
        record = by_id.get(memory_id)
        if record is None or record.subject_user_id not in {None, context.principal.user_id}:
            raise AppError(404, "memory_not_found", "Memory was not found")
    commands = MemoryCommandService(db, event_store(db, settings))
    scope = memory_scope(context)
    reason = str(payload.reason or "user_retracted")
    try:
        for memory_id in ids:
            commands.retract(
                scope,
                memory_id,
                actor_id=context.principal.user_id,
                reason=reason,
                commit=False,
            )
        db.commit()
    except Exception:
        db.rollback()
        raise
    return {"processed_count": len(ids)}


@router.post("/{memory_id}/feedback")
def record_feedback(
    memory_id: str,
    payload: MemoryFeedbackRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    record = db.scalar(
        select(MemoryRecord).where(
            MemoryRecord.id == memory_id,
            MemoryRecord.workspace_id == context.workspace.id,
        )
    )
    if record is None:
        raise AppError(404, "memory_not_found", "Memory was not found")
    if record.subject_user_id not in {None, context.principal.user_id}:
        raise AppError(404, "memory_not_found", "Memory was not found")
    if record.subject_user_id is None or payload.feedback_type == "project_only":
        context.require_permission("workspace.manage")
    if payload.feedback_type == "wrong" and (
        "replacement_content" in payload.payload or "replacement_title" in payload.payload
    ):
        from pydantic import ValidationError
        from app.domain.schemas.management import MemoryUpdateRequest
        title = payload.payload.get("replacement_title", record.title)
        content = payload.payload.get("replacement_content")
        if not isinstance(title, str) or not title.strip() or not isinstance(content, str) or not content.strip():
            raise AppError(422, "memory_replacement_invalid", "Replacement title and content are required")
        try:
            correction = MemoryUpdateRequest(title=title, content=content,
                expected_revision=payload.payload.get("expected_revision", record.revision), reason="user_edit")
        except ValidationError as exc:
            raise AppError(422, "memory_replacement_invalid", "Invalid replacement fields") from exc
        return _apply_feedback(db, context, settings, [memory_id], payload, correction)
    return _apply_feedback(db, context, settings, [memory_id], payload)


@router.post("/{memory_id}/retract")
def retract_memory(
    memory_id: str,
    payload: MemoryFeedbackRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    context.require_permission("workspace.manage")
    record = MemoryCommandService(db, event_store(db, settings)).retract(
        memory_scope(context),
        memory_id,
        actor_id=context.principal.user_id,
        reason=str(payload.payload.get("reason") or "user_retracted"),
    )
    return {"memory_id": record.id, "lifecycle_status": record.lifecycle_status}


@router.post("/{memory_id}/forget")
def forget_memory(
    memory_id: str,
    payload: MemoryForgetRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    context.require_permission("workspace.manage")
    report = MemoryCommandService(db, event_store(db, settings)).forget(
        memory_scope(context),
        memory_id,
        actor_id=context.principal.user_id,
        confirmation=payload.confirmation,
        reason=payload.reason,
        permanent_suppression=payload.permanent_suppression,
    )
    return asdict(report)


@router.post("/maintenance/backfill")
def backfill_memory_projection(
    db: DB,
    context: CurrentWorkspace,
) -> dict:
    context.require_permission("workspace.manage")
    projector = MemoryProjector(db)
    count = projector.backfill_legacy(
        tenant_id=context.principal.tenant_id,
        workspace_id=context.workspace.id,
    )
    db.commit()
    parity = projector.parity_report(context.workspace.id)
    return {"backfilled": count, "parity": asdict(parity)}


@router.post("/maintenance/rebuild-search")
def rebuild_search_projection(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    """Fully replay Event Store into memory_search_documents + FTS (manage only).

    Uses envelope decryption without principal scope filters so a workspace
    manager can rebuild the whole local projection from the event log. Failure
    rolls back both structured documents and FTS rows.
    """

    context.require_permission("workspace.manage")
    store = event_store(db, settings)
    projector = MemoryProjector(db, cipher=store.cipher)
    try:
        report = projector.rebuild_search_projection()
        db.commit()
    except Exception:
        db.rollback()
        raise
    return {
        "event_count": report.event_count,
        "applied_count": report.applied_count,
        "skipped_forgotten": report.skipped_forgotten,
        "skipped_non_memory": report.skipped_non_memory,
        "skipped_unavailable": report.skipped_unavailable,
        "document_count": report.document_count,
        "fts_row_count": report.fts_row_count,
        "content_fingerprint": report.content_fingerprint,
        "fts_capability": report.fts_capability,
    }
