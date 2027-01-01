from __future__ import annotations

import json
import logging
from datetime import datetime
from queue import Empty, Queue
from threading import Event, Thread
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Response, status
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import sessionmaker

from app.api.deps import AppSettings, CurrentWorkspace, DB
from app.core.errors import AppError
from app.domain.models import Workspace
from app.domain.schemas.management import (
    ContextSummaryView,
    EffectiveMemoryPackageView,
    MemoryBindingView,
    MemoryBatchDeleteRequest,
    MemoryBatchDeleteResult,
    MemoryCreateRequest,
    MemoryDraftBatchDecisionRequest,
    MemoryDraftBatchDecisionResult,
    MemoryDraftCreateRequest,
    MemoryDraftDecisionRequest,
    MemoryDraftView,
    MemoryEmbeddingSettingsView,
    MemoryEnhancementUpdateRequest,
    MemoryEnhancementView,
    MemoryExtractionSettingsView,
    MemoryJournalView,
    MemoryPolicyUpdateRequest,
    MemoryPolicyView,
    MemoryProfileIntentRequest,
    MemoryProfileIntentResult,
    MemoryProfileView,
    MemoryProviderStatusView,
    MemoryRevisionRestoreRequest,
    MemoryRevisionView,
    MemorySummarizationSettingsView,
    MemoryTimelineView,
    MemoryTypeDefinitionView,
    MemoryUpdateRequest,
    MemoryView,
)
from app.providers.factory import memory_provider_for_workspace
from app.services.memory import MemoryService
from app.services.memory_occurrence import resolve_occurrence_window
from app.services.memory_agent import MemoryIntentAgent
from app.services.memory_enhancement import (
    embedding_index_status,
    enqueue_memory_embedding_reindex,
    extract_session_memories,
    load_enhancement_config,
    prune_stale_embeddings,
    reindex_memory_embeddings,
    reset_embedding_circuit_breaker,
    save_enhancement_config,
    summarize_session_context,
)
from app.services.memory_profile import (
    MemoryProfileService,
    reconcile_workspace_temporal_atoms,
)


router = APIRouter(prefix="/memory", tags=["memory"])


def service(db: DB, context: CurrentWorkspace, settings: AppSettings) -> MemoryService:
    return MemoryService(
        db,
        context.workspace,
        context.principal.user_id,
        memory_provider_for_workspace(
            db,
            context.workspace,
            context.principal.user_id,
            settings,
        ),
        settings.memory_root,
    )


def profile_service(
    db: DB, context: CurrentWorkspace, settings: AppSettings
) -> MemoryProfileService:
    return MemoryProfileService(
        db,
        context.workspace,
        context.principal.user_id,
        settings,
    )


@router.get("", response_model=list[MemoryView])
def list_memories(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    zone: Annotated[
        Literal["hot", "recent", "topics", "archive"] | None,
        Query(),
    ] = None,
    state: Annotated[
        Literal["active", "deleted", "destroyed"],
        Query(),
    ] = "active",
    namespace: Annotated[
        Literal["workspace", "session"] | None,
        Query(),
    ] = None,
    session_id: Annotated[str | None, Query(min_length=1, max_length=36)] = None,
    include_content: Annotated[bool, Query()] = False,
    pending_group: Literal["needs_confirmation", "disputed", "inferred"] | None = None,
) -> list[MemoryView]:
    return service(db, context, settings).list(
        zone=zone,
        state=state,
        namespace=namespace,
        session_id=session_id,
        include_content=include_content,
        pending_group=pending_group,
    )


@router.get("/types", response_model=list[MemoryTypeDefinitionView])
def list_memory_types(
    db: DB, context: CurrentWorkspace, settings: AppSettings
) -> list[MemoryTypeDefinitionView]:
    return service(db, context, settings).list_memory_types()


@router.get("/views", response_model=list[MemoryView])
def list_memory_views(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    zone: Annotated[
        Literal["hot", "recent", "topics", "archive"] | None,
        Query(),
    ] = None,
    state: Annotated[
        Literal["active", "deleted", "destroyed"],
        Query(),
    ] = "active",
    include_content: Annotated[bool, Query()] = False,
    time_query: Annotated[str | None, Query(min_length=1, max_length=240)] = None,
    start_at: datetime | None = None,
    end_at: datetime | None = None,
    timezone_name: Annotated[str | None, Query(max_length=80)] = None,
) -> list[MemoryView]:
    return service(db, context, settings).list_views(
        zone=zone,
        state=state,
        include_content=include_content,
        window=resolve_occurrence_window(time_query=time_query, start_at=start_at, end_at=end_at, timezone_name=timezone_name),
    )


@router.get("/management/counts")
def memory_management_counts(db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    return service(db, context, settings).management_counts()


@router.get("/management/page")
def memory_management_page(
    db: DB, context: CurrentWorkspace, settings: AppSettings,
    page: Annotated[int, Query(ge=1)] = 1,
    size: Annotated[int, Query(ge=1, le=100)] = 20,
    category: Annotated[str | None, Query(max_length=60)] = None,
    search: Annotated[str, Query(max_length=1000)] = "",
    group: Literal["all", "current", "archive"] = "all",
) -> dict:
    return service(db, context, settings).management_page(
        page=page, size=size, category=category, search=search.strip(), group=group,
    )


@router.get("/management/selection")
def memory_management_selection(
    db: DB, context: CurrentWorkspace, settings: AppSettings,
    category: Annotated[str | None, Query(max_length=60)] = None,
    search: Annotated[str, Query(max_length=1000)] = "",
    group: Literal["all", "current", "archive"] = "all",
) -> list[dict]:
    return service(db, context, settings).management_selection(category=category, search=search.strip(), group=group)


@router.get("/timeline", response_model=MemoryTimelineView)
def memory_timeline(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    time_query: Annotated[str | None, Query(min_length=1, max_length=240)] = None,
    start_at: datetime | None = None,
    end_at: datetime | None = None,
    timezone_name: Annotated[str | None, Query(max_length=80)] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 80,
) -> dict:
    window = resolve_occurrence_window(time_query=time_query, start_at=start_at, end_at=end_at, timezone_name=timezone_name)
    if window is None:
        raise AppError(422, "time_window_required", "Provide a time expression or an occurrence bound")
    return service(db, context, settings).timeline(window=window, limit=limit)


@router.get("/export")
def export_memories(db: DB, context: CurrentWorkspace, settings: AppSettings) -> Response:
    payload = service(db, context, settings).export_markdown()
    return Response(
        content=payload,
        media_type="application/zip",
        headers={
            "Content-Disposition": 'attachment; filename="learngraph-memory-export.zip"',
        },
    )


@router.get("/policy", response_model=MemoryPolicyView)
def get_memory_policy(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    session_id: Annotated[str | None, Query(min_length=1, max_length=36)] = None,
) -> MemoryPolicyView:
    if session_id:
        from app.api.routers.chat import require_session_access

        require_session_access(session_id, "read", db, context)
    return service(db, context, settings).policy(session_id)


@router.put("/policy", response_model=MemoryPolicyView)
def update_memory_policy(
    payload: MemoryPolicyUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryPolicyView:
    if any(value is not None for value in (
        payload.workspace_enabled, payload.workspace_recall_enabled,
        payload.workspace_learning_enabled, payload.all_sessions_shared,
        payload.auto_confirm_all, payload.dream_enabled,
    )):
        context.require_permission("workspace.manage")
    if payload.session_id:
        from app.api.routers.chat import require_session_access

        require_session_access(payload.session_id, "write", db, context)
    return service(db, context, settings).update_policy(payload)


@router.get("/provider", response_model=MemoryProviderStatusView)
def get_memory_provider(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryProviderStatusView:
    return service(db, context, settings).provider_status()


@router.post("/provider/probe", response_model=MemoryProviderStatusView)
def probe_memory_provider(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryProviderStatusView:
    return service(db, context, settings).provider_status(probe=True)


@router.post("/maintenance/purge-expired")
def purge_expired_memory_content(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict[str, int]:
    return service(db, context, settings).purge_expired()


@router.post("/maintenance/migrate-provider")
def migrate_memory_provider_generation(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    limit: Annotated[int, Query(ge=1, le=500)] = 200,
) -> dict[str, int]:
    return service(db, context, settings).migrate_provider_generation(limit=limit)


@router.post("/maintenance/reconcile-time")
def reconcile_memory_time(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict[str, int]:
    return reconcile_workspace_temporal_atoms(
        db,
        context.workspace,
        settings,
    )


@router.post("/maintenance/reconcile-zones")
def reconcile_memory_zones(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict[str, int]:
    """Recompute cold/hot layering for v1 records and v2 search projections."""

    report = service(db, context, settings).reconcile_zones()
    return {
        "reviewed": report.reviewed,
        "changed": report.changed,
        "archived": report.archived,
        "hot": report.hot,
        "recent": report.recent,
        "topics": report.topics,
    }


@router.post("/maintenance/migrate-atoms")
def migrate_legacy_memory_atoms(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    limit: Annotated[int, Query(ge=1, le=50)] = 20,
) -> dict[str, int]:
    return profile_service(db, context, settings).migrate_legacy_atoms(
        limit=limit
    )


@router.get("/profile", response_model=MemoryProfileView)
def get_memory_profile(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryProfileView:
    return profile_service(db, context, settings).get_profile()


@router.get("/profile/sources")
def get_memory_profile_sources(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    return profile_service(db, context, settings).profile_sources()


@router.post("/profile/refresh", response_model=MemoryProfileView)
def refresh_memory_profile(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    force: bool = True,
) -> MemoryProfileView:
    return profile_service(db, context, settings).refresh_profile(force=force)


@router.post("/profile/intents", response_model=MemoryProfileIntentResult)
def apply_memory_profile_intent(
    payload: MemoryProfileIntentRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryProfileIntentResult:
    return profile_service(db, context, settings).apply_intent(payload)


@router.post("/profile/intents/stream")
def stream_memory_profile_intent(
    payload: MemoryProfileIntentRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> StreamingResponse:
    # Validate configuration before sending 200; the stream owns its own session.
    MemoryIntentAgent(profile_service(db, context, settings), payload)
    workspace_id, actor_id = context.workspace_id, context.principal.user_id
    factory = sessionmaker(bind=db.get_bind(), expire_on_commit=False, autoflush=False)

    def events():
        queue = Queue()
        stopped = Event()

        def work():
            try:
                with factory() as stream_db:
                    workspace = stream_db.get(Workspace, workspace_id)
                    agent = MemoryIntentAgent(
                        MemoryProfileService(stream_db, workspace, actor_id, settings), payload,
                    )
                    for event in agent.run(cancelled=stopped.is_set):
                        queue.put(event)
            except Exception:
                logging.getLogger(__name__).exception("Memory agent stream initialization failed")
                queue.put({"event": "error", "data": {
                    "code": "memory_profile_agent_failed", "message": "记忆更新未完成，请检查当前记忆后重试",
                }})
            finally:
                queue.put(None)

        Thread(target=work, name="memory-composer-agent", daemon=True).start()
        try:
            while True:
                try:
                    event = queue.get(timeout=10)
                except Empty:
                    yield ": keepalive\n\n"
                    continue
                if event is None:
                    break
                yield f"event: {event['event']}\ndata: {json.dumps(event['data'], ensure_ascii=False)}\n\n"
        finally:
            stopped.set()

    return StreamingResponse(events(), media_type="text/event-stream", headers={
        "Cache-Control": "no-cache, no-store, no-transform", "X-Accel-Buffering": "no",
    })


@router.get("/package", response_model=EffectiveMemoryPackageView)
def get_effective_memory_package(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    session_id: Annotated[str | None, Query(min_length=1, max_length=36)] = None,
    goal_id: Annotated[str | None, Query(min_length=1, max_length=36)] = None,
    node_id: Annotated[list[str] | None, Query()] = None,
) -> EffectiveMemoryPackageView:
    if session_id:
        from app.api.routers.chat import require_session_access
        require_session_access(session_id, "read", db, context)
    return service(db, context, settings).effective_memory_package(
        session_id=session_id,
        goal_id=goal_id,
        node_ids=list(node_id or []),
        mark_access=False,
    )


def _enhancement_view(
    db: DB,
    workspace_id: str,
    *,
    cache_invalidated: dict[str, Any] | None = None,
) -> MemoryEnhancementView:
    config = load_enhancement_config(db, workspace_id)
    stats = embedding_index_status(db, workspace_id)
    return MemoryEnhancementView(
        workspace_id=workspace_id,
        extraction=MemoryExtractionSettingsView(**config["extraction"]),
        embedding=MemoryEmbeddingSettingsView(**config["embedding"]),
        summarization=MemorySummarizationSettingsView(**config["summarization"]),
        active_memories=stats["active_memories"],
        indexed_memories=stats["indexed_memories"],
        current_model_key=stats["current_model_key"],
        stale_model_keys=stats["stale_model_keys"],
        cache_invalidated=cache_invalidated,
        embedding_circuit=stats.get("embedding_circuit"),
        reindex_job=stats.get("reindex_job"),
    )


@router.get("/enhancement", response_model=MemoryEnhancementView)
def get_memory_enhancement(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryEnhancementView:
    return _enhancement_view(db, context.workspace_id)


@router.put("/enhancement", response_model=MemoryEnhancementView)
def update_memory_enhancement(
    payload: MemoryEnhancementUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryEnhancementView:
    context.require_permission("workspace.manage")
    _config, cache_invalidated = save_enhancement_config(
        db,
        context.workspace_id,
        payload.model_dump(exclude_none=True),
        actor_id=context.principal.user_id,
    )
    return _enhancement_view(
        db, context.workspace_id, cache_invalidated=cache_invalidated
    )


@router.post("/enhancement/reindex")
def reindex_memory_embedding_index(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    prune_stale: Annotated[bool, Query()] = False,
    background: Annotated[bool, Query()] = False,
) -> dict:
    context.require_permission("workspace.manage")
    if background:
        return enqueue_memory_embedding_reindex(
            db, context.workspace_id, prune_stale=prune_stale
        )
    return reindex_memory_embeddings(
        db, context.workspace_id, settings, prune_stale=prune_stale
    )


@router.post("/enhancement/reset-circuit")
def reset_memory_embedding_circuit(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    """Clear embedding circuit breaker cooldown for the workspace."""
    context.require_permission("workspace.manage")
    reset_embedding_circuit_breaker(workspace_id=context.workspace_id)
    return {"reset": True}


@router.post("/enhancement/prune-embeddings")
def prune_memory_embedding_cache(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    """Delete cached vectors for embedding models other than the configured one."""
    context.require_permission("workspace.manage")
    return prune_stale_embeddings(db, context.workspace_id)


@router.post("/enhancement/extract/{session_id}")
def extract_memories_now(
    session_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    retry_unknown: bool = Query(
        False,
        description="Explicitly retry an extraction whose remote outcome was unknown and may already have been billed.",
    ),
) -> dict:
    from app.api.routers.chat import require_session_access
    require_session_access(session_id, "write", db, context)
    return extract_session_memories(
        db,
        context.workspace,
        session_id,
        settings,
        actor_id=context.principal.user_id,
        force=True,
        retry_unknown=retry_unknown,
    )


@router.get("/enhancement/summarize/{session_id}", response_model=ContextSummaryView | None)
def get_session_context_summary(
    session_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> ContextSummaryView | None:
    from app.api.routers.chat import require_session_access
    from app.services.memory_enhancement import current_memory_summary
    require_session_access(session_id, "read", db, context)
    row = current_memory_summary(db, context.workspace, session_id, context.principal.user_id)
    if row is None:
        return None
    return ContextSummaryView.model_validate(row)


@router.post("/enhancement/summarize/{session_id}")
def summarize_session_now(
    session_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    from app.api.routers.chat import require_session_access
    require_session_access(session_id, "write", db, context)
    return summarize_session_context(
        db,
        context.workspace,
        session_id,
        settings,
        actor_id=context.principal.user_id,
        force=True,
    )


@router.get("/drafts", response_model=list[MemoryDraftView])
def list_memory_drafts(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    status_filter: Annotated[
        Literal["PENDING", "COMMITTED", "REJECTED", "CANCELLED"] | None,
        Query(alias="status"),
    ] = "PENDING",
    session_id: Annotated[str | None, Query(min_length=1, max_length=36)] = None,
    goal_id: Annotated[str | None, Query(min_length=1, max_length=36)] = None,
) -> list[MemoryDraftView]:
    """List memory drafts (INTERNAL API).

    Proposals pass automatic review; only committed drafts become records.

    This endpoint family is primarily consumed by the extraction pipeline and
    memory governance tooling. The frontend confirmation surface should read
    committed/active memories via ``/memory`` (state=active) and resolve any
    PENDING drafts through ``/drafts/{id}/decision``; do not expose raw draft
    CRUD as a general-purpose UI contract.
    """
    if session_id:
        from app.api.routers.chat import require_session_access
        require_session_access(session_id, "read", db, context)
    return service(db, context, settings).list_drafts(
        status=status_filter,
        session_id=session_id,
        goal_id=goal_id,
    )


@router.post("/drafts", response_model=MemoryDraftView, status_code=status.HTTP_201_CREATED)
def create_memory_draft(
    payload: MemoryDraftCreateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryDraftView:
    """Create a memory draft (INTERNAL API — used by the extraction pipeline)."""
    from app.api.routers.chat import require_session_access
    for key in {payload.session_id, payload.branch_session_id} - {None}:
        require_session_access(key, "write", db, context)
    return service(db, context, settings).create_draft(payload)


@router.post("/drafts/{draft_id}/undo-merge")
def undo_memory_merge(draft_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    context.require_permission("workspace.manage")
    return {"restored": service(db, context, settings).undo_merge(draft_id)}


@router.post("/drafts/batch-decision", response_model=MemoryDraftBatchDecisionResult)
def decide_memory_drafts_batch(
    payload: MemoryDraftBatchDecisionRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryDraftBatchDecisionResult:
    """Batch-decide pending memory drafts in a single atomic transaction."""
    result = service(db, context, settings).decide_drafts_batch(
        payload.draft_ids,
        MemoryDraftDecisionRequest(decision=payload.decision, reason=payload.reason),
    )
    return MemoryDraftBatchDecisionResult(**result)


@router.get("/drafts/{draft_id}", response_model=MemoryDraftView)
def get_memory_draft(
    draft_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryDraftView:
    """Get a single memory draft (INTERNAL API)."""
    return service(db, context, settings).get_draft(draft_id)


@router.post("/drafts/{draft_id}/decision", response_model=MemoryDraftView)
def decide_memory_draft(
    draft_id: str,
    payload: MemoryDraftDecisionRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryDraftView:
    """Decide a pending memory draft (INTERNAL API).

    ``commit`` materialises the draft into a MemoryRecord (and mirrors the
    event into the v2 stream); ``reject`` marks it REJECTED. Used by the
    extraction pipeline and the pending-confirmation governance surface.
    """
    return service(db, context, settings).decide_draft(draft_id, payload)


@router.get("/goal-overview/{target_goal_id}")
def goal_memory_overview(
    target_goal_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict[str, str]:
    text = service(db, context, settings).build_goal_overview(target_goal_id)
    return {"goal_id": target_goal_id, "overview_markdown": text}


@router.post("/goal-archive/{target_goal_id}")
def archive_goal_memories(
    target_goal_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict[str, int]:
    return service(db, context, settings).archive_goal_memories(target_goal_id)


@router.post("/{memory_id}/resolution", response_model=MemoryView)
def resolve_memory(
    memory_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    resolution_status: Annotated[
        Literal["none", "active_misconception", "improving", "resolved", "recurring"],
        Query(),
    ],
    evidence_note: Annotated[str, Query(max_length=500)] = "",
) -> MemoryView:
    return service(db, context, settings).resolve_misconception(
        memory_id,
        resolution_status=resolution_status,
        evidence_note=evidence_note,
    )


@router.get("/{memory_id}/evidence")
def get_memory_evidence(
    memory_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    return service(db, context, settings).get_memory_evidence(memory_id)


@router.get("/{memory_id}", response_model=MemoryView)
def get_memory(
    memory_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryView:
    return service(db, context, settings).get(memory_id)


@router.post("", response_model=MemoryView, status_code=status.HTTP_201_CREATED)
def create_memory(
    payload: MemoryCreateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryView:
    if payload.session_id:
        from app.api.routers.chat import require_session_access
        require_session_access(payload.session_id, "write", db, context)
    return service(db, context, settings).create(payload)


@router.patch("/{memory_id}", response_model=MemoryView)
def update_memory(
    memory_id: str,
    payload: MemoryUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryView:
    return service(db, context, settings).update(memory_id, payload, user_action=True)


@router.get("/{memory_id}/revisions", response_model=list[MemoryRevisionView])
def list_memory_revisions(
    memory_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> list[MemoryRevisionView]:
    return service(db, context, settings).list_revisions(memory_id)


@router.post(
    "/{memory_id}/revisions/{revision}/restore",
    response_model=MemoryView,
)
def restore_memory_revision(
    memory_id: str,
    revision: int,
    payload: MemoryRevisionRestoreRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryView:
    return service(db, context, settings).restore_revision(memory_id, revision, payload)


@router.get("/{memory_id}/journal", response_model=list[MemoryJournalView], deprecated=True)
def list_memory_journal(
    memory_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> list[MemoryJournalView]:
    """DEPRECATED: 旧版 MemoryJournalEntry 变更审计账本（决策 D-20260808-02）。

    事件溯源（memory_events + export-event-manifest）已覆盖变更追溯能力；
    本端点保留仅为兼容期审计/删除恢复，不再新增写入，后续版本将移除。
    新功能请使用事件流（POST /memory/events、maintenance/replay-validate）。
    """
    return service(db, context, settings).list_journal(memory_id)


@router.get("/{memory_id}/bindings", response_model=list[MemoryBindingView])
def list_memory_bindings(
    memory_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> list[MemoryBindingView]:
    return service(db, context, settings).list_bindings(memory_id)


@router.post("/batch-delete", response_model=MemoryBatchDeleteResult)
def delete_memories(
    payload: MemoryBatchDeleteRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryBatchDeleteResult:
    return MemoryBatchDeleteResult(**service(db, context, settings).delete_many(payload.memory_ids))


@router.delete("/{memory_id}", response_model=MemoryView)
def delete_memory(
    memory_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryView:
    return service(db, context, settings).delete(memory_id)


@router.post("/{memory_id}/restore", response_model=MemoryView)
def restore_deleted_memory(
    memory_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> MemoryView:
    return service(db, context, settings).restore_deleted(memory_id)
