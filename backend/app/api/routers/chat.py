from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import queue
import threading
import weakref
from collections import OrderedDict
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Annotated, Literal
from uuid import uuid4
from app.core import turn_latency

from fastapi import (
    APIRouter,
    Body,
    Depends,
    File,
    Form,
    Header,
    Request,
    Query,
    Response,
    UploadFile,
    WebSocket,
    status,
)
from pydantic import BaseModel, Field
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy.orm import sessionmaker

from app.api.deps import AppSettings, CurrentWorkspace, DB, WorkspaceContext, authenticate_principal, bearer, workspace_context
from app.core.admission import (
    AdmissionTicket,
    acquire_agent_stream_slot,
    agent_stream_gate,
    snapshot_admission_metrics,
)
from app.core.database import release_idle_connection
from app.core.errors import AppError
from app.domain.schemas import teach_back as tb
from app.services.teach_back import TeachBackService
from app.services.chat_attachment_progress import attachment_jobs, cancel_attachment_wait, wait_for_attachments
from app.services.project_files import ProjectFileAction, ProjectFiles
from app.services.location import LocationPreferences, LocationRequest, LocationResolver, WeatherLocationRequest, location_preference_key
from app.services.user_preferences import WorkspaceUserPreferences
from app.repositories.domain import SessionRepository
from app.domain.models import (
    Workspace,
)
from app.domain.schemas.chat import (
    BranchRequest,
    ConceptBranchCreateRequest,
    ConceptBranchPromoteRequest,
    DictationCleanupRequest,
    DictationCleanupView,
    DictationTranscriptionView,
    MessageCreateRequest,
    MessageListPageView,
    MessageRetryRequest,
    MessageSnapshotView,
    MessageVersionView,
    PartUIStateUpdateRequest,
    PartUIStateView,
    SSEEventEnvelope,
    SelectionTranslateRequest,
    SelectionTranslateResponse,
    SessionActivitySummaryRequest,
    SessionAutoTitleRequest,
    SessionCompactionView,
    SessionContextUsageView,
    CompactContextRequest,
    CompactContextResultView,
    SessionCreateRequest,
    SessionFileView,
    SessionView,
    SuggestedPromptBatchView,
    SuggestedPromptGenerateRequest,
)
from app.domain.schemas.common import ActionResponse
from app.domain.schemas.chat_goals import ChatGoalControl, ChatGoalStart, ChatGoalView
from app.domain.schemas.queued_turns import (
    ClaimedQueuedTurnView,
    QueuedTurnClaimRequest,
    QueuedTurnCompleteRequest,
    QueuedTurnCreateRequest,
    QueuedTurnListResponse,
    QueuedTurnPromoteRequest,
    QueuedTurnPromoteResponse,
    QueuedTurnUpdateRequest,
    QueuedTurnView,
)
from app.domain.schemas.sandbox_checkpoints import (
    CheckpointRewindPreviewView,
    CheckpointRewindRequest,
    CheckpointRewindResultView,
    CheckpointTurnListResponse,
)
from app.services import card_actions, chat_goals
from app.services.card_protocol import CardAction
from app.services.queued_turns import QueuedTurnService
from app.services.sandbox_checkpoints import SandboxCheckpointService
from app.domain.schemas.opening_prompts import OpeningPromptRequest, OpeningPromptResponse
from app.domain.schemas.stream_ui import UIAction
from app.domain.schemas.graphs import GraphChangeSetView, GraphDraftEdit, RejectGraphChangeSetRequest
from app.providers.factory import (
    image_provider_for_workspace,
    transcription_provider_for_workspace,
)
from app.services.chat import ChatService
from app.services.dictation import (
    DictationService,
    MAX_DICTATION_SEGMENT_BYTES,
    authenticate_realtime_dictation,
    build_openai_realtime_audio_frame,
    build_openai_realtime_finish,
    build_openai_realtime_session_update,
    build_realtime_finish_task,
    build_realtime_run_task,
    dashscope_realtime_ws_url,
    is_realtime_transcription_model,
    parse_openai_realtime_upstream_event,
    parse_realtime_upstream_event,
    uses_openai_realtime_transport,
)
from app.services.billing import BillingService
from app.services.graph_changes import GraphChangeSetService
from app.services.image_chat import ImageChatService
from app.services.authorization import AuthorizationService


router = APIRouter(prefix="/sessions", tags=["chat"])
project_files_router = APIRouter(prefix='/projects/{project_id}/files', tags=['projects'])
SSE_TRANSPORT_READY_COMMENT = ": learngraph-stream-ready\n\n"
logger = logging.getLogger(__name__)


def _admit_agent_generation() -> Iterator[AdmissionTicket]:
    """Fixed operator limits keep the immediate, retryable 429 contract."""
    lease = acquire_agent_stream_slot()
    if lease is None:
        raise AppError(
            429,
            "agent_stream_capacity_exceeded",
            "同时进行的对话已达到本机上限，请稍后重试。",
            details=snapshot_admission_metrics(),
        )
    try:
        yield lease
    finally:
        # Skipped once the transport has claimed ownership, because a detached
        # generation may outlive this request; the worker, the never-started
        # guard and the generator's GC finalizer release it in that case.
        lease.release_if_unclaimed()


def _queue_owner(credentials):
    # Only resolve the scheduling identity. Normal auth and permissions are
    # checked after waiting, including revocations while a request was queued.
    from sqlalchemy import select
    from app.core.database import engine
    from app.core.security import hash_session_token
    from app.domain.models import AuthSession

    if credentials is None:
        return "anonymous"
    with engine.connect(read_only=True) as conn:
        identity = conn.scalar(select(AuthSession.user_id).where(
            AuthSession.token_hash == hash_session_token(credentials.credentials),
            AuthSession.revoked_at.is_(None),
        ))
    return identity or "anonymous"


async def _queue_generation(request: Request, credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)]):
    turn_latency.mark("admission_start")
    gate = agent_stream_gate()
    if not gate.queue_seconds and not gate.cluster:
        with contextmanager(_admit_agent_generation)() as lease:
            turn_latency.mark("admitted")
            yield lease
        return
    user = await asyncio.to_thread(_queue_owner, credentials) if gate.queue_seconds else None
    owner = (user, request.path_params.get("session_id", ""))
    lease = await gate.wait_for_ticket(owner, request.is_disconnected)
    turn_latency.mark("admission_end")
    if lease is None:
        raise AppError(429, "agent_stream_capacity_exceeded", "当前排队请求过多，请稍后重试。",
                       details=snapshot_admission_metrics())
    try:
        turn_latency.mark("admitted")
        yield lease
    finally:
        if gate.cluster:
            await asyncio.to_thread(lease.release_if_unclaimed)
        else:
            lease.release_if_unclaimed()


# Solve before get_db and the write-capable WorkspaceContext dependency.
AgentStreamLease = Annotated[AdmissionTicket, Depends(_queue_generation)]


@dataclass(frozen=True, slots=True)
class _DetachedStreamFailure:
    error: BaseException


_DETACHED_STREAM_END = object()
SSE_KEEPALIVE_INTERVAL_SECONDS = 12.0
SSE_KEEPALIVE_COMMENT = ": keepalive\n\n"


def _detached_sse_transport(
    producer: Callable[..., Iterable[str]],
    *,
    session_id: str,
    thread_name: str,
    on_disconnect: Callable[[], None] | None = None,
    lease: AdmissionTicket | None = None,
    keepalive_interval_seconds: float | None = None,
    push_events: bool = False,
):
    output: queue.Queue[tuple[object, int]] = queue.Queue(maxsize=2048)
    capacity = threading.Condition()
    buffered_bytes = 0
    subscriber_active = threading.Event()
    subscriber_active.set()
    timing = turn_latency.current.get()

    def publish(item: str | object | _DetachedStreamFailure) -> None:
        nonlocal buffered_bytes
        size = len(item.encode()) if isinstance(item, str) else 0
        with capacity:
            # Allow one oversize terminal snapshot through an empty queue.
            capacity.wait_for(lambda: not subscriber_active.is_set() or not buffered_bytes
                              or buffered_bytes + size <= 2 * 1024 * 1024)
            buffered_bytes += size
        while subscriber_active.is_set():
            try:
                output.put((item, size), timeout=0.1)
                return
            except queue.Full:
                continue

    def produce() -> None:
        turn_latency.current.set(timing)
        turn_latency.mark("worker_start")
        try:
            for chunk in (producer(publish) if push_events else producer()):
                # Once the client leaves, discard transport chunks while
                # continuing the provider iterator and its durable writes.
                if subscriber_active.is_set():
                    publish(chunk)
                    if timing and "sse_encoded" in timing.marks:
                        timing.mark("sse_published")
        except BaseException as exc:
            if not isinstance(exc, AppError):
                logger.exception(
                    "Detached message stream worker failed",
                    extra={
                        "session_id": session_id,
                        "error_type": type(exc).__name__,
                    },
                )
            publish(_DetachedStreamFailure(exc))
        finally:
            # Release before signalling completion, so "the consumer saw the
            # end of the stream" implies "the slot is already back". Both the
            # worker's database sessions are closed by this point: the inner
            # producer's ``with session_factory()`` block and its own finally
            # have already run, which is also why the *generation* — not the
            # subscriber — owns the slot lifetime.
            if lease is not None:
                try:
                    lease.release()
                except Exception:
                    # Never let bookkeeping hang the response: a failure in
                    # the release path must not stop the end marker below, or
                    # the consumer would block on output.get() forever. A
                    # leaked slot is loud in the metrics; a wedged SSE stream
                    # is not.
                    logger.exception("Agent stream admission release failed")
            publish(_DETACHED_STREAM_END)
            if timing:
                timing.mark("worker_end")
                if not subscriber_active.is_set() and "http_end" in timing.marks:
                    timing.report()

    worker = threading.Thread(
        target=produce,
        name=thread_name,
        daemon=True,
    )

    def events():
        nonlocal buffered_bytes
        worker_started = False
        heartbeat_interval = (
            SSE_KEEPALIVE_INTERVAL_SECONDS
            if keepalive_interval_seconds is None
            else keepalive_interval_seconds
        )
        try:
            worker.start()
            worker_started = True
            yield SSE_TRANSPORT_READY_COMMENT
            while True:
                try:
                    if heartbeat_interval > 0:
                        item, size = output.get(timeout=heartbeat_interval)
                    else:
                        item, size = output.get()
                    with capacity:
                        buffered_bytes -= size
                        capacity.notify()
                except queue.Empty:
                    yield SSE_KEEPALIVE_COMMENT
                    continue
                if item is _DETACHED_STREAM_END:
                    return
                if isinstance(item, _DetachedStreamFailure):
                    error = item.error
                    if isinstance(error, AppError):
                        error_payload = {
                            "code": error.code,
                            "message": error.message,
                            "details": error.details,
                        }
                    else:
                        error_payload = {
                            "code": "stream_setup_failed",
                            "message": "The message stream could not be initialized",
                            "details": {"error_type": type(error).__name__},
                        }
                    event_id = str(uuid4())
                    data = {
                        "schema_version": "1.0",
                        "event_id": event_id,
                        "sequence": 0,
                        "session_id": session_id,
                        "message_id": "",
                        "message_version_id": "",
                        "part_id": None,
                        "type": "message.failed",
                        "created_at": datetime.now(timezone.utc).isoformat(),
                        "payload": {"status": "failed", "error": error_payload},
                        "event": "message.failed",
                        "status": "failed",
                    }
                    yield (
                        f"id: {event_id}\n"
                        "event: message.failed\n"
                        f"data: {json.dumps(data, ensure_ascii=False)}\n\n"
                    )
                    return
                yield item
        finally:
            # Do not stop the worker. Clearing this flag only disables the
            # abandoned transport queue, preventing disconnect backpressure.
            subscriber_active.clear()
            with capacity:
                capacity.notify_all()
            # The worker owns the slot once it has started. If it never did
            # (the client aborted before the response body was iterated at
            # all), its own finally will never run, so hand the slot back here
            # instead of leaking one admission slot per abandoned request.
            if lease is not None and not worker_started:
                lease.release()
            if on_disconnect is not None:
                try:
                    on_disconnect()
                except Exception:
                    # Disconnect-side cancellation is best-effort; the worker
                    # continues its own persistence either way.
                    pass

    stream = events()
    if lease is not None:
        # Taking ownership: from here the detached generation releases the slot
        # itself, so the request-lifecycle owner stops touching it.
        lease.claim()
        # Safety net for the one path that executes no ``finally`` at all. If
        # the response object is built but never iterated (the client aborted
        # before the response started, so Starlette never began the body
        # iterator), then neither the worker nor the generator ever runs — and
        # closing or collecting an *unstarted* generator executes no code
        # either, so the slot would leak on every such request. release() is
        # idempotent, so this never double-frees the normal paths.
        weakref.finalize(stream, lease.release)
    return stream


def _detached_message_stream(
    *,
    context: WorkspaceContext,
    settings,
    session_id: str,
    payload: MessageCreateRequest,
    idempotency_key: str | None,
    last_event_id: str | None,
    session_factory: sessionmaker,
    lease: AdmissionTicket | None = None,
    location_resolver: LocationResolver | None = None,
    parse_jobs: dict[str, str] | None = None,
):
    """Run generation independently from the HTTP subscriber.

    A browser refresh closes the StreamingResponse iterator. The provider
    generator must keep its own database session and continue persisting
    events so a later subscriber can follow the same idempotent submission.
    """

    workspace_id = context.workspace_id
    principal, permissions = context.principal, context.permissions

    def produce():
        # Count this generation as an active stream so non-urgent scheduler
        # sweeps and the WAL TRUNCATE checkpoint defer while it runs (P3-S1).
        from app.core.database import enter_active_stream, exit_active_stream

        if parse_jobs:
            ready = yield from wait_for_attachments(session_factory, workspace_id, session_id, principal.user_id, parse_jobs)
            if not ready:
                return
        enter_active_stream()
        try:
            with session_factory() as worker_db:
                workspace = worker_db.get(Workspace, workspace_id)
                if workspace is None:
                    raise AppError(
                        404,
                        "workspace_not_found",
                        "The workspace no longer exists",
                    )
                worker_context = WorkspaceContext(
                    principal=principal,
                    workspace=workspace,
                    permissions=permissions,
                )
                if payload.generation_mode == "image":
                    worker_service = ImageChatService(
                        worker_db,
                        worker_context.workspace_id,
                        worker_context.principal.user_id,
                        settings,
                        image_provider_for_workspace(
                            worker_db,
                            worker_context.workspace_id,
                            settings,
                            model_id=payload.model_id,
                            provider_id=payload.provider_id,
                        ),
                    )
                else:
                    worker_service = service(
                        worker_db,
                        worker_context,
                        settings,
                        model_id=payload.model_id,
                        provider_id=payload.provider_id,
                        thinking_mode=payload.thinking_mode,
                        search_route=payload.search_route,
                        agent_mode=payload.agent_mode,
                    )
                    worker_service.location_resolver = location_resolver
                turn_latency.mark("worker_ready")
                yield from worker_service.create_stream(
                    session_id,
                    payload,
                    idempotency_key=idempotency_key,
                    last_event_id=last_event_id,
                )
        finally:
            exit_active_stream()

    return _detached_sse_transport(
        produce,
        session_id=session_id,
        thread_name=f"learngraph-message-{session_id[:8]}",
        lease=lease,
    )


def _detached_retry_stream(
    *,
    context: WorkspaceContext,
    settings,
    session_id: str,
    message_id: str,
    payload: MessageRetryRequest,
    session_factory: sessionmaker,
    lease: AdmissionTicket | None = None,
    location_resolver: LocationResolver | None = None,
):
    workspace_id = context.workspace_id
    principal, permissions = context.principal, context.permissions

    def produce():
        # Retry streams are full generations too — count them as active so
        # background sweeps defer (P3-S1).
        from app.core.database import enter_active_stream, exit_active_stream

        enter_active_stream()
        try:
            with session_factory() as worker_db:
                workspace = worker_db.get(Workspace, workspace_id)
                if workspace is None:
                    raise AppError(
                        404,
                        "workspace_not_found",
                        "The workspace no longer exists",
                    )
                worker_context = WorkspaceContext(
                    principal=principal,
                    workspace=workspace,
                    permissions=permissions,
                )
                worker_service = service(
                    worker_db,
                    worker_context,
                    settings,
                    model_id=payload.model_id,
                    provider_id=payload.provider_id,
                    thinking_mode=payload.thinking_mode,
                    search_route=payload.search_route,
                )
                worker_service.location_resolver = location_resolver
                turn_latency.mark("worker_ready")
                yield from worker_service.retry_message(
                    session_id,
                    message_id,
                    payload,
                )
        finally:
            exit_active_stream()

    return _detached_sse_transport(
        produce,
        session_id=session_id,
        thread_name=f"learngraph-retry-{message_id[:8]}",
        lease=lease,
    )


def require_session_access(
    session_id: str,
    permission: str,
    db: DB,
    context: CurrentWorkspace,
) -> None:
    if not AuthorizationService(db, context.principal).can_access_resource(
        context.workspace,
        "session",
        session_id,
        permission,
    ):
        raise AppError(404, "not_found", "Resource not found in this workspace")


@router.get("/{session_id}/goal", response_model=ChatGoalView | None)
def get_chat_goal(session_id: str, db: DB, context: CurrentWorkspace) -> ChatGoalView | None:
    require_session_access(session_id, "read", db, context)
    return chat_goals.get_goal(db, context, session_id)


@router.post("/{session_id}/goal", response_model=ChatGoalView, status_code=202)
def start_chat_goal(
    session_id: str, payload: ChatGoalStart, db: DB, context: CurrentWorkspace, settings: AppSettings,
) -> ChatGoalView:
    require_session_access(session_id, "write", db, context)
    if not settings.durable_queue_enabled:
        raise AppError(503, "chat_goal_worker_disabled", "长程任务需要启用后台任务队列。")
    return chat_goals.start_goal(db, context, session_id, payload)


@router.post("/{session_id}/goal/control", response_model=ChatGoalView | None)
def control_chat_goal(
    session_id: str, payload: ChatGoalControl, db: DB, context: CurrentWorkspace, settings: AppSettings,
) -> ChatGoalView | None:
    require_session_access(session_id, "write", db, context)
    if payload.action == "resume" and not settings.durable_queue_enabled:
        raise AppError(503, "chat_goal_worker_disabled", "长程任务需要启用后台任务队列。")
    return chat_goals.control_goal(db, context, session_id, payload)


@router.get("/widgets/{part_id}")
def get_card_state(part_id: str, db: DB, context: CurrentWorkspace) -> dict:
    record = card_actions.lookup(db, context.workspace_id, part_id)
    require_session_access(record[1].session_id, "read", db, context)
    return card_actions.view(db, context, record)


@router.post("/widgets/{part_id}/action")
def submit_card_action(part_id: str, payload: CardAction, db: DB, context: CurrentWorkspace, settings: AppSettings) -> dict:
    record = card_actions.lookup(db, context.workspace_id, part_id)
    require_session_access(record[1].session_id, "write", db, context)
    return card_actions.act(db, context, record, payload, queue_enabled=settings.durable_queue_enabled)


@router.post("/{session_id}/ui/actions")
def stream_ui_action(session_id: str, payload: UIAction, db: DB, context: CurrentWorkspace) -> dict[str, str]:
    """Validate the selection; the client sends the returned prompt through normal chat admission."""
    from app.services.stream_ui import action_prompt
    require_session_access(session_id, "write", db, context)
    return {"prompt": action_prompt(db, context.workspace_id, session_id, payload, display_only=True)}


def service(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    model_id: str | None = None,
    provider_id: str | None = None,
    thinking_mode: str | None = None,
    search_route: str | None = None,
    *,
    agent_mode: bool = True,
    prefer_fast: bool = False,
    purpose: Literal["turn", "preflight", "session", "read"] = "turn",
) -> ChatService:
    # 单一装配点：委托 chat_service_factory.build_chat_service，避免与
    # subapp 路径的 ChatService / AgentToolRuntime 装配漂移（历史上曾因两处
    # 重复装配漏传 tool_worker_factory，导致并行工具执行器形同虚设）。
    from app.services.chat_service_factory import build_chat_service

    return build_chat_service(
        db,
        workspace_context=context,
        settings=settings,
        model_id=model_id,
        provider_id=provider_id,
        thinking_mode=thinking_mode,
        search_route=search_route,
        agent_mode=agent_mode,
        prefer_fast=prefer_fast,
        purpose=purpose,
    )



def graph_change_service(db: DB, context: CurrentWorkspace) -> GraphChangeSetService:
    return GraphChangeSetService(
        db,
        context.workspace_id,
        context.principal.user_id,
    )


_page_validators: OrderedDict[bytes, str] = OrderedDict()
_validator_lock = threading.Lock()
_MAX_PAGE_VALIDATORS = 512


def _timeline_scope(request: Request, context: WorkspaceContext) -> bytes:
    return json.dumps(
        [
            context.principal.tenant_id,
            context.principal.user_id,
            context.workspace_id,
            request.url.path,
            request.url.query,
        ],
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")


def _timeline_headers(etag: str) -> dict[str, str]:
    return {
        "ETag": etag,
        "Cache-Control": "private, no-cache",
        "Vary": "Authorization, X-Workspace-ID",
    }


def _matches_timeline(request: Request, etag: str) -> bool:
    validators = request.headers.get("if-none-match", "").split(",")
    return any(value.strip().removeprefix("W/") in {"*", etag} for value in validators)


def _cached_page_tag(request: Request, fingerprint: bytes) -> str | None:
    with _validator_lock:
        etag = _page_validators.get(fingerprint)
        if etag is not None:
            _page_validators.move_to_end(fingerprint)
    return etag if etag is not None and _matches_timeline(request, etag) else None


def _timeline_json(payload: list[SessionView] | MessageListPageView) -> Response:
    if isinstance(payload, MessageListPageView):
        body = payload.model_dump_json(by_alias=True)
        # Preserve FastAPI's recursive filtering of SQLAlchemy-private keys in
        # arbitrary tool data. Normal pages need no second Python object walk.
        if '"_sa' not in body:
            return Response(content=body, media_type="application/json")
    return JSONResponse(content=jsonable_encoder(payload))


def _conditional_timeline_response(
    request: Request,
    context: WorkspaceContext,
    payload: list[SessionView] | MessageListPageView,
    *,
    fingerprint: bytes | None = None,
) -> Response:
    response = _timeline_json(payload)
    digest = hashlib.sha256(_timeline_scope(request, context) + b"\n")
    digest.update(response.body)
    etag = f'"{digest.hexdigest()}"'
    if fingerprint is not None:
        # Keep only digests. No unvalidated request values, tokens or chat bodies.
        with _validator_lock:
            _page_validators[fingerprint] = etag
            _page_validators.move_to_end(fingerprint)
            if len(_page_validators) > _MAX_PAGE_VALIDATORS:
                _page_validators.popitem(last=False)
    if _matches_timeline(request, etag):
        return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers=_timeline_headers(etag))
    response.headers.update(_timeline_headers(etag))
    return response


@router.get("", response_model=list[SessionView])
def list_sessions(
    request: Request, db: DB, context: CurrentWorkspace, settings: AppSettings,
) -> Response:
    authz = AuthorizationService(db, context.principal)
    items = service(db, context, settings, purpose="read").list_sessions()
    # B1-4: batch authorization instead of per-item can_access_resource.
    accessible = authz.filter_accessible_ids(
        context.workspace, "session", [item.id for item in items], "read"
    )
    payload = [
        SessionView.model_validate(item)
        for item in items
        if item.id in accessible
    ]
    return _conditional_timeline_response(request, context, payload)


@router.post("", response_model=SessionView, status_code=status.HTTP_201_CREATED)
def create_session(
    payload: SessionCreateRequest,
    request: Request,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    idempotency_key: Annotated[
        str | None,
        Header(alias="Idempotency-Key", min_length=1, max_length=128),
    ] = None,
) -> SessionView:
    turn_latency.mark("session_auth_ready")
    return SessionView.model_validate(
        service(db, context, settings, purpose="session").create_session(
            payload,
            idempotency_key=idempotency_key,
        )
    )


@router.get("/{session_id}/teach-back")
def read_teach_back(session_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings):
    require_session_access(session_id, "read", db, context)
    return TeachBackService(service(db, context, settings, agent_mode=False)).read(session_id)


def _teach_back(session_id, payload, db, context, settings):
    require_session_access(session_id, "write", db, context)
    chat = service(db, context, settings, model_id=payload.model_id, provider_id=payload.provider_id,
                   thinking_mode=payload.thinking_mode, agent_mode=False)
    return TeachBackService(chat).run(session_id, payload)


@router.post("/{session_id}/teach-back/prepare")
def prepare_teach_back(session_id: str, payload: tb.Prepare, db: DB, context: CurrentWorkspace, settings: AppSettings):
    return _teach_back(session_id, payload, db, context, settings)


@router.patch("/{session_id}/teach-back/topics")
def edit_teach_back(session_id: str, payload: tb.Topics, db: DB, context: CurrentWorkspace, settings: AppSettings):
    return _teach_back(session_id, payload, db, context, settings)


@router.post("/{session_id}/teach-back/turn")
def teach_back_turn(session_id: str, payload: tb.Turn, db: DB, context: CurrentWorkspace, settings: AppSettings):
    return _teach_back(session_id, payload, db, context, settings)


@router.post("/{session_id}/teach-back/stream")
def stream_teach_back(session_id: str, payload: tb.Turn | tb.Prepare, lease: AgentStreamLease,
                      db: DB, context: CurrentWorkspace, settings: AppSettings):
    require_session_access(session_id, "write", db, context)
    factory = sessionmaker(bind=db.get_bind(), autoflush=False, expire_on_commit=False)
    workspace_id = context.workspace_id

    def produce(publish):
        def emit(kind, value):
            data = json.dumps(jsonable_encoder({"type": kind, "value": value}), ensure_ascii=False)
            publish(f"event: teach_back\ndata: {data}\n\n")

        with factory() as worker:
            workspace = worker.get(Workspace, workspace_id)
            if workspace is None:
                raise AppError(404, "workspace_not_found", "Workspace not found")
            actor = WorkspaceContext(principal=context.principal, workspace=workspace, permissions=context.permissions)
            require_session_access(session_id, "write", worker, actor)
            chat = service(worker, actor, settings, model_id=payload.model_id, provider_id=payload.provider_id,
                           thinking_mode=payload.thinking_mode, agent_mode=False)
            result = TeachBackService(chat, emit).run(session_id, payload)
            emit("snapshot", result)
        return ()

    stream = _detached_sse_transport(produce, session_id=session_id, thread_name=f"teach-back-{session_id[:8]}",
                                     lease=lease, push_events=True)
    db.close()
    return StreamingResponse(stream, media_type="text/event-stream",
                             headers={"Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no"})


@router.get("/{session_id}/teach-back/material/{message_id}/{index}")
def teach_back_material(session_id: str, message_id: str, index: int, db: DB, context: CurrentWorkspace,
                        settings: AppSettings):
    require_session_access(session_id, "read", db, context)
    reader = TeachBackService(service(db, context, settings, agent_mode=False))
    return reader.material(session_id, message_id, index)


# Static path registered before the /{session_id}/... routes below so a
# session named "dictation" can never shadow it (and vice versa).
@router.post(
    "/dictation/cleanup",
    response_model=DictationCleanupView,
    responses={
        402: {
            "description": (
                "The workspace hard budget blocks the remote call "
                "(budget_hard_limit_exceeded)"
            )
        },
        409: {
            "description": (
                "Cleanup is disabled, the persisted setting is invalid, or "
                "usage preflight rejected the call (dictation_cleanup_disabled, "
                "dictation_cleanup_setting_invalid, usage_price_required)"
            )
        },
        502: {
            "description": (
                "The remote Provider returned invalid structured output "
                "(dictation_cleanup_failed)"
            )
        },
        503: {
            "description": (
                "The model Provider is unavailable or not remote-capable "
                "(model_provider_unavailable, remote_model_required)"
            )
        },
    },
)
def cleanup_dictation(
    payload: DictationCleanupRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> DictationCleanupView:
    return service(
        db,
        context,
        settings,
        model_id=payload.model_id,
        provider_id=payload.provider_id,
        thinking_mode="off",
        prefer_fast=True,
        search_route="disabled",
        agent_mode=False,
    ).cleanup_dictation(payload)


# Static path registered before the /{session_id}/... routes below so a
# session named "dictation" can never shadow it (and vice versa).
@router.post(
    "/dictation/transcriptions",
    response_model=DictationTranscriptionView,
    responses={
        402: {
            "description": (
                "The workspace hard budget blocks the remote call "
                "(budget_hard_limit_exceeded)"
            )
        },
        413: {"description": "The segment exceeds the dictation size bound (audio_segment_too_large)"},
        415: {"description": "The upload is not audio (audio_required)"},
        502: {
            "description": (
                "The remote ASR Provider failed (transcription_provider_failed)"
            )
        },
        503: {
            "description": (
                "No enabled remote ASR Provider matches this request "
                "(transcription_provider_unavailable)"
            )
        },
    },
)
async def transcribe_dictation_segment(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    file: Annotated[UploadFile, File()],
    provider_id: Annotated[str | None, Form(max_length=36)] = None,
    model_id: Annotated[str | None, Form(max_length=160)] = None,
    language: Annotated[str | None, Form(max_length=16)] = None,
) -> DictationTranscriptionView:
    """Transcribe one live microphone segment through the workspace ASR Provider.

    The audio is never stored: segments are cut at natural pauses on the
    client so the Provider's native punctuation inference is preserved and the
    microphone session keeps running while earlier segments upload.
    """

    chunks = bytearray()
    while True:
        chunk = await file.read(65536)
        if not chunk:
            break
        if len(chunks) + len(chunk) > MAX_DICTATION_SEGMENT_BYTES:
            raise AppError(
                413,
                "audio_segment_too_large",
                "Dictation segments are limited to 10 MB; upload longer audio as a stored file instead",
            )
        chunks.extend(chunk)
    content = bytes(chunks)
    return DictationTranscriptionView.model_validate(
        DictationService(
            db, context.workspace_id, context.principal.user_id, settings
        ).transcribe_segment(
            content=content,
            mime_type=file.content_type or "application/octet-stream",
            filename=file.filename or "dictation-segment.webm",
            provider_id=provider_id or None,
            model_id=model_id or None,
            language=language or None,
        )
    )


async def _ws_error(websocket: WebSocket, code: str, message: str) -> None:
    try:
        await websocket.send_json({"type": "error", "code": code, "message": message})
        await websocket.close()
    except Exception:
        # 客户端可能已断开;错误通知尽力而为。
        pass


def _passthrough_pcm(chunk: bytes) -> bytes:
    """inference 方言的上行帧就是裸二进制 PCM，不做封装。"""

    return chunk


@router.websocket("/dictation/realtime")
async def dictation_realtime(websocket: WebSocket, db: DB, settings: AppSettings) -> None:
    """Proxy live microphone PCM to the DashScope realtime ASR WebSocket.

    Realtime models (``qwen3-asr-flash-realtime`` / ``paraformer-realtime`` /
    ``gummy-realtime``) are WebSocket-only, so the browser keeps ONE duplex
    connection here and the server bridges it to DashScope with the stored
    Provider secret.  Client protocol: first frame ``{type:"start", token,
    workspace_id, sample_rate}``; then binary PCM16 mono frames; then
    ``{type:"stop"}``.  Server frames: ``ready`` → ``partial``/``final`` text
    events (native punctuation preserved) → ``done`` or ``error``.
    """

    await websocket.accept()
    try:
        raw_start = await asyncio.wait_for(websocket.receive_text(), timeout=10)
        start = json.loads(raw_start)
    except Exception:
        await _ws_error(websocket, "invalid_start", "Expected a start frame within 10s")
        return
    if not isinstance(start, dict) or start.get("type") != "start":
        await _ws_error(websocket, "invalid_start", "The first frame must be a start message")
        return
    token = str(start.get("token") or "")
    workspace_id = str(start.get("workspace_id") or "")
    user_id = authenticate_realtime_dictation(db, token, workspace_id)
    if user_id is None:
        await _ws_error(websocket, "unauthorized", "A valid session token and workspace are required")
        return
    adapter = transcription_provider_for_workspace(
        db,
        workspace_id,
        settings,
        provider_id=str(start.get("provider_id") or "") or None,
        model_id=str(start.get("model_id") or "") or None,
        purpose="realtime",
    )
    if adapter is None:
        await _ws_error(
            websocket,
            "transcription_provider_unavailable",
            "No enabled remote ASR Provider matches this request",
        )
        return
    if not is_realtime_transcription_model(adapter.model_id):
        await _ws_error(
            websocket,
            "realtime_model_required",
            "The configured transcription model is not a realtime model",
        )
        return
    # 端点与协议都由模型家族决定（见 services/dictation.py 的端点说明）：
    # qwen3-asr-flash-realtime 家族走 /api-ws/v1/realtime 的 OpenAI 方言，
    # paraformer/gummy 家族保持 /api-ws/v1/inference 的 run-task 方言。
    openai_realtime = uses_openai_realtime_transport(adapter.model_id)
    upstream_url = dashscope_realtime_ws_url(adapter.base_url, adapter.model_id)
    if upstream_url is None:
        await _ws_error(
            websocket,
            "realtime_unsupported_provider",
            "Realtime dictation requires a DashScope base URL",
        )
        return
    try:
        sample_rate = int(start.get("sample_rate") or 16_000)
    except (TypeError, ValueError):
        sample_rate = 16_000
    if not 8_000 <= sample_rate <= 48_000:
        sample_rate = 16_000

    billing = BillingService(db, workspace_id, user_id)
    try:
        quote = billing.preflight_model_call(
            provider_id=adapter.provider_id,
            model_id=adapter.model_id,
            feature="audio_transcription",
            estimated_input_tokens=0,
            estimated_output_tokens=0,
            remote_capability=True,
        )
        db.commit()
    except AppError as exc:
        await _ws_error(websocket, exc.code, exc.message)
        return

    language = str(start.get("language") or "").strip() or None
    hotwords_raw = start.get("hotwords")
    hotwords = (
        [str(item).strip() for item in hotwords_raw if str(item).strip()]
        if isinstance(hotwords_raw, list)
        else None
    )

    # 两套方言的差异集中在这几个局部变量里，握手/泵送逻辑完全共用：
    # 上行音频的封装方式、就绪事件名、收尾事件名、收尾帧、事件解析器与鉴权头。
    if openai_realtime:
        parse_upstream_event = parse_openai_realtime_upstream_event
        ready_event = "session.updated"
        finished_event = "session.finished"
        open_frame = build_openai_realtime_session_update(
            adapter.model_id, sample_rate, language=language
        )
        finish_frame = build_openai_realtime_finish()
        encode_audio = build_openai_realtime_audio_frame
        upstream_headers = {
            "Authorization": f"Bearer {adapter.api_key}",
            "OpenAI-Beta": "realtime=v1",
        }
    else:
        parse_upstream_event = parse_realtime_upstream_event
        ready_event = "task-started"
        finished_event = "task-finished"
        task_id, open_frame = build_realtime_run_task(
            adapter.model_id, sample_rate, language=language, hotwords=hotwords
        )
        finish_frame = build_realtime_finish_task(task_id)
        encode_audio = _passthrough_pcm
        upstream_headers = {"Authorization": f"bearer {adapter.api_key}"}

    from websockets.asyncio.client import connect as ws_connect

    started_at = asyncio.get_running_loop().time()
    try:
        upstream = await ws_connect(
            upstream_url,
            additional_headers=upstream_headers,
            max_size=2**22,
            open_timeout=15,
        )
    except Exception:
        await _ws_error(
            websocket,
            "upstream_connect_failed",
            "Could not reach the DashScope realtime ASR endpoint",
        )
        return

    finish_sent = False
    handshake_ok = False
    try:
        await upstream.send(open_frame)
        while True:
            event = parse_upstream_event(
                await asyncio.wait_for(upstream.recv(), timeout=20)
            )
            if event.event == ready_event:
                handshake_ok = True
                break
            if event.event == "task-failed":
                await _ws_error(
                    websocket, "asr_task_failed", event.error or "DashScope rejected the task"
                )
                return
    except Exception:
        await _ws_error(
            websocket,
            "asr_task_failed",
            "DashScope did not start the ASR session"
            if openai_realtime
            else "DashScope did not start the ASR task",
        )
        return
    finally:
        # 握手没走到 ready（客户端断开、或上游以 task-failed 拒了这个模型/参数）时，
        # 上游连接必须在这里关掉：这条路径会 return，后面的泵送阶段再也不会接手它。
        # 旧实现只在"客户端已断开"时关闭，于是每次被上游拒绝都漏掉一条到 DashScope
        # 的长连接（修复前 qwen 模型每次都走这条路径）。
        if not handshake_ok or websocket.client_state.name != "CONNECTED":
            await upstream.close()

    if websocket.client_state.name != "CONNECTED":
        # 客户端在等待 ASR 任务启动期间已断开,无需继续。
        return

    try:
        await websocket.send_json({"type": "ready", "sample_rate": sample_rate})
    except Exception:
        # 竞态:状态检查通过后客户端才断开,send_json 会抛
        # WebSocketDisconnect(1006)/InvalidState。连接已不可用,
        # 关闭上游并静默退出,避免 ASGI 层记录无意义的异常栈。
        await upstream.close()
        return

    async def pump_client() -> str:
        nonlocal finish_sent
        try:
            while True:
                message = await websocket.receive()
                if message.get("type") == "websocket.disconnect":
                    return "disconnect"
                data = message.get("bytes")
                if data:
                    # OpenAI 方言要求 base64 的 append 帧，inference 方言直接收二进制。
                    await upstream.send(encode_audio(data))
                    continue
                text = message.get("text")
                if not text:
                    continue
                try:
                    frame = json.loads(text)
                except json.JSONDecodeError:
                    continue
                if isinstance(frame, dict) and frame.get("type") == "stop":
                    await upstream.send(finish_frame)
                    finish_sent = True
                    return "stop"
        except Exception:
            return "disconnect"

    async def pump_upstream() -> dict[str, int] | None:
        """Relay text events until the task ends; returns usage when finished."""
        usage: dict[str, int] = {}
        try:
            async for raw_event in upstream:
                event = parse_upstream_event(raw_event)
                if event.usage:
                    for key, value in event.usage.items():
                        usage[key] = usage.get(key, 0) + value
                if event.event == "task-failed":
                    await _ws_error(
                        websocket, "asr_task_failed", event.error or "ASR task failed"
                    )
                    return None
                if event.text is not None:
                    await websocket.send_json(
                        {"type": "final" if event.final else "partial", "text": event.text}
                    )
                elif event.event == finished_event:
                    return usage or None
        except Exception:
            return None
        return None

    client_task = asyncio.create_task(pump_client())
    upstream_task = asyncio.create_task(pump_upstream())
    usage: dict[str, int] | None = None
    stop_reason = "disconnect"
    try:
        done, _ = await asyncio.wait(
            {client_task, upstream_task}, return_when=asyncio.FIRST_COMPLETED
        )
        if client_task in done:
            stop_reason = client_task.result()
            if not finish_sent:
                try:
                    await upstream.send(finish_frame)
                    finish_sent = True
                except Exception:
                    pass
            try:
                usage = await asyncio.wait_for(
                    upstream_task, timeout=20 if stop_reason == "stop" else 5
                )
            except (asyncio.TimeoutError, Exception):
                upstream_task.cancel()
        else:
            usage = upstream_task.result()
            client_task.cancel()
    finally:
        for task in (client_task, upstream_task):
            if not task.done():
                task.cancel()
        try:
            await upstream.close()
        except Exception:
            pass

    latency_ms = int((asyncio.get_running_loop().time() - started_at) * 1000)
    try:
        billing.record_usage(
            quote,
            input_tokens=int((usage or {}).get("input_tokens") or 0),
            output_tokens=int((usage or {}).get("output_tokens") or 0),
            cached_input_tokens=int((usage or {}).get("cached_input_tokens") or 0),
            cache_creation_input_tokens=int(
                (usage or {}).get("cache_creation_input_tokens") or 0
            ),
            reasoning_tokens=int((usage or {}).get("reasoning_tokens") or 0),
            attempt=1,
            latency_ms=latency_ms,
            usage_reported=bool(usage), usage_units=usage,
        )
        db.commit()
    except Exception:
        db.rollback()

    if stop_reason == "stop":
        try:
            await websocket.send_json({"type": "done"})
            await websocket.close()
        except Exception:
            pass


@router.post("/{session_id}/auto-title", response_model=SessionView)
def auto_title_session(
    session_id: str,
    payload: SessionAutoTitleRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SessionView:
    require_session_access(session_id, "write", db, context)
    from app.domain.settings import CHAT_AUTO_TITLE_MODEL_SETTING_KEY
    from app.providers.factory import feature_model_target

    target = (
        feature_model_target(db, context.workspace_id, CHAT_AUTO_TITLE_MODEL_SETTING_KEY)
        if not payload.model_id and not payload.provider_id else {}
    )
    session = service(
        db,
        context,
        settings,
        model_id=payload.model_id or target.get("model_id"),
        provider_id=payload.provider_id or target.get("provider_id"),
        thinking_mode="off",
        prefer_fast=True,
        search_route="disabled",
        agent_mode=False,
    ).auto_title_session(session_id, payload)
    return SessionView.model_validate(session)


@router.post("/{session_id}/activity-summary", response_model=SessionView)
def activity_summary_session(
    session_id: str,
    payload: SessionActivitySummaryRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SessionView:
    require_session_access(session_id, "write", db, context)
    session = service(
        db,
        context,
        settings,
        model_id=payload.model_id,
        provider_id=payload.provider_id,
        thinking_mode="off",
        prefer_fast=True,
        search_route="disabled",
        agent_mode=False,
    ).activity_summary_session(session_id, payload)
    return SessionView.model_validate(session)


@router.post("/opening-prompts")
def generate_opening_prompts(
    payload: OpeningPromptRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> OpeningPromptResponse:
    """Generate fresh workspace openers without creating a session/message/batch."""
    from app.services.opening_prompts import OpeningPromptService

    return OpeningPromptService(db, context, settings).generate(payload)


@router.post("/translate-selection", response_model=SelectionTranslateResponse)
def translate_selection(
    payload: SelectionTranslateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SelectionTranslateResponse:
    """Translate a highlighted word or sentence in-place without creating a chat message."""
    return service(
        db,
        context,
        settings,
        model_id=payload.model_id,
        provider_id=payload.provider_id,
        thinking_mode=payload.thinking_mode,
        prefer_fast=True,
        search_route="disabled",
        agent_mode=False,
    ).translate_selection(payload)


@router.get(
    "/{session_id}/suggested-prompts",
    response_model=SuggestedPromptBatchView,
    responses={
        204: {"description": "No generated batch matches the current context"},
        404: {
            "description": (
                "Session not found, or an inherited Session or linked Project, "
                "Goal, or Graph is not readable by the caller (not_found)"
            )
        },
        409: {
            "description": (
                "The persisted workspace setting is invalid "
                "(suggested_prompts_setting_invalid)"
            )
        },
    },
)
def get_suggested_prompts(
    session_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SuggestedPromptBatchView | Response:
    require_session_access(session_id, "read", db, context)
    batch = service(db, context, settings).get_suggested_prompt_batch(session_id)
    if batch is None:
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    return batch


@router.post(
    "/{session_id}/suggested-prompts",
    response_model=SuggestedPromptBatchView,
    responses={
        204: {
            "description": (
                "No batch was produced: the conversation has no turn yet (the "
                "new-session opener belongs to the workspace memories) or its "
                "current turn is a full-duplex voice turn"
            )
        },
        402: {
            "description": (
                "The workspace hard budget blocks the remote call "
                "(budget_hard_limit_exceeded)"
            )
        },
        404: {
            "description": (
                "Session not found, or an inherited Session or linked Project, "
                "Goal, or Graph is not readable by the caller (not_found)"
            )
        },
        409: {
            "description": (
                "Generation is disabled, the setting is invalid, the current "
                "assistant anchor is unavailable or stale, the authorized context "
                "changed, or usage preflight rejected the call "
                "(suggested_prompts_disabled, suggested_prompts_setting_invalid, "
                "suggested_prompt_anchor_unavailable, suggested_prompt_anchor_stale, "
                "suggested_prompt_context_stale, usage_price_required)"
            )
        },
        502: {
            "description": (
                "The remote Provider returned invalid structured output or a "
                "different question count (suggested_prompt_generation_failed, "
                "suggested_prompt_count_mismatch)"
            )
        },
        503: {
            "description": (
                "The model or Memory Provider is unavailable, or the selected "
                "model Provider is not remote-capable (model_provider_unavailable, "
                "memory_provider_unavailable, remote_model_required)"
            )
        },
        504: {
            "description": (
                "The remote model Provider timed out "
                "(suggested_prompt_provider_timeout)"
            )
        },
    },
)
def generate_suggested_prompts(
    session_id: str,
    payload: SuggestedPromptGenerateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SuggestedPromptBatchView | Response:
    require_session_access(session_id, "write", db, context)
    batch = service(
        db,
        context,
        settings,
        model_id=payload.model_id,
        provider_id=payload.provider_id,
        thinking_mode="off",
        prefer_fast=True,
        search_route="disabled",
        agent_mode=False,
    ).generate_suggested_prompts(session_id, payload)
    if batch is None:
        # Structural refusal (empty session / voice anchor): "no batch" is the
        # answer, not an error. A client that has not learned the gate yet then
        # shows nothing rather than a failure card it cannot resolve.
        return Response(status_code=status.HTTP_204_NO_CONTENT)
    return batch


@router.post("/{session_id}/close", response_model=SessionView)
def close_session(session_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> SessionView:
    return SessionView.model_validate(service(db, context, settings, purpose="read").close_session(session_id))


def _change_view(item, db, context):
    from app.services.learning_materials import LearningMaterialReader

    view = GraphChangeSetView.model_validate(item)
    pins = [pin for edge in view.proposal.edges for pin in edge.evidence]
    if pins:
        reader = LearningMaterialReader(db, context.workspace_id, context.principal.user_id)
        reader.preload(pins)
        for edge in view.proposal.edges:
            if any(not reader.source(pin) for pin in edge.evidence):
                edge.rationale = '原文已失效，待复核。'
                edge.conditions = '待复核'
    return view


@router.get("/{session_id}/graph-change-sets", response_model=list[GraphChangeSetView])
def list_graph_change_sets(
    session_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> list[GraphChangeSetView]:
    require_session_access(session_id, "read", db, context)
    auth = AuthorizationService(db, context.principal)
    return [
        _change_view(item, db, context)
        for item in graph_change_service(db, context).list_for_session(session_id)
        if auth.can_access_bindings(context.workspace, "read", graph_id=item.graph_id, goal_id=item.goal_id)
    ]


def _review_service(db, context, session_id, change_set_id, *, write=True, expected=None, decide=False):
    permission = "write" if write else "read"
    require_session_access(session_id, permission, db, context)
    service = graph_change_service(db, context)
    item = service._change_set(session_id, change_set_id)
    if not AuthorizationService(db, context.principal).can_access_bindings(
            context.workspace, permission, graph_id=item.graph_id, goal_id=item.goal_id):
        raise AppError(404, "not_found", "图谱不可访问。")
    if decide and item.status == "proposed" and expected is None and item.proposal.get("review", {}).get("version", 1) > 1:
        raise AppError(409, "graph_draft_changed", "草案有更新，请打开最新版审阅。")
    return service


@router.get("/{session_id}/graph-change-sets/{change_set_id}/review")
def graph_review(session_id: str, change_set_id: str, db: DB, context: CurrentWorkspace,
                 start: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=100)):
    return _review_service(db, context, session_id, change_set_id, write=False).review(
        session_id, change_set_id, start=start, limit=limit)


@router.patch("/{session_id}/graph-change-sets/{change_set_id}/review")
def edit_graph_review(session_id: str, change_set_id: str, payload: GraphDraftEdit,
                      db: DB, context: CurrentWorkspace, start: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=100)):
    return _review_service(db, context, session_id, change_set_id).review(
        session_id, change_set_id, edit=payload, start=start, limit=limit)


@router.post(
    "/{session_id}/graph-change-sets/{change_set_id}/confirm",
    response_model=GraphChangeSetView,
)
def confirm_graph_change_set(
    session_id: str,
    change_set_id: str,
    db: DB,
    context: CurrentWorkspace,
    version: int | None = None,
) -> GraphChangeSetView:
    return _change_view(
        _review_service(db, context, session_id, change_set_id, expected=version, decide=True).confirm(
            session_id, change_set_id, expected_version=version), db, context
    )


@router.post(
    "/{session_id}/graph-change-sets/{change_set_id}/reject",
    response_model=GraphChangeSetView,
)
def reject_graph_change_set(
    session_id: str,
    change_set_id: str,
    payload: RejectGraphChangeSetRequest,
    db: DB,
    context: CurrentWorkspace,
    version: int | None = None,
) -> GraphChangeSetView:
    return _change_view(
        _review_service(db, context, session_id, change_set_id, expected=version, decide=True).reject(
            session_id, change_set_id, payload.reason, expected_version=version), db, context
    )


@router.post(
    "/{session_id}/graph-change-sets/{change_set_id}/undo",
    response_model=GraphChangeSetView,
)
def undo_graph_change_set(
    session_id: str,
    change_set_id: str,
    db: DB,
    context: CurrentWorkspace,
    revision: int | None = None,
) -> GraphChangeSetView:
    return _change_view(
        _review_service(db, context, session_id, change_set_id).undo(
            session_id, change_set_id, expected_revision=revision), db, context
    )


@router.post("/{session_id}/graph-change-sets/{change_set_id}/redo", response_model=GraphChangeSetView)
def redo_graph_change_set(
    session_id: str,
    change_set_id: str,
    db: DB,
    context: CurrentWorkspace,
    revision: int = Query(ge=1),
) -> GraphChangeSetView:
    return _change_view(
        _review_service(db, context, session_id, change_set_id).redo(
            session_id, change_set_id, expected_revision=revision), db, context
    )


def _can_fingerprint_page(db: DB, limit: int | None, compact: bool) -> bool:
    return limit is not None and not compact and db.get_bind().dialect.name == "sqlite"


async def _timeline_capacity(request: Request, settings: AppSettings):
    """Keep polling bursts out of the worker pool until a read can make progress."""
    from app.core.database import engine

    if not getattr(engine.dialect, 'layout_id', None):
        yield
        return
    # Authentication and the endpoint use the same session across several
    # worker calls. Queue before either borrows a connection, not in checkout.
    loop = asyncio.get_running_loop()
    current = getattr(request.app.state, 'sqlite_timeline_capacity', None)
    if current is None or current[0] is not loop:
        current = (loop, asyncio.Semaphore(max(1, settings.sqlite_pool_size // 2)))
        request.app.state.sqlite_timeline_capacity = current
    async with current[1]:
        yield


@router.get("/{session_id}/messages", response_model=MessageListPageView,
            dependencies=[Depends(_timeline_capacity)])
def list_messages(
    session_id: str,
    request: Request,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    limit: Annotated[int | None, Query(ge=1, le=200)] = None,
    before_id: Annotated[str | None, Query(min_length=1, max_length=36)] = None,
    compact: bool = True,
) -> Response:
    """Return the session timeline, optionally windowed and compact.

    - Default: full timeline with lossless text and compact nested tool/citation metadata.
    - ``limit``: newest N messages (or the window ending just before ``before_id``).
    - ``compact=false``: full durable parts/provider_trace for detail views.
    Full fidelity for a single message remains on
    ``GET /messages/{message_id}``.
    """

    reader = service(db, context, settings, purpose="read")
    fingerprint = None
    # Initial navigation should not pay for a validator it may never reuse.
    if request.headers.get("if-none-match") and _can_fingerprint_page(db, limit, compact):
        from app.core.timeline_tokens import read_token

        scope = _timeline_scope(request, context)
        token = read_token(db, context.workspace_id, session_id)
        if token is not None:
            fingerprint = hashlib.sha256(b'timeline-v1\0' + token + scope).digest()
            if etag := _cached_page_tag(request, fingerprint):
                release_idle_connection(db)
                return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers=_timeline_headers(etag))
        source = reader.timeline_page_source(session_id, limit, before_id)
        # The window is materialized. Hashing, decoding and encoding large
        # tool payloads no longer need to occupy a pooled SQLite connection.
        release_idle_connection(db)
        active = any(row.status == 'streaming' for row in source.rows)
        if active:
            # A live journal can change without updating the primary token.
            fingerprint = None
        elif fingerprint is None:
            fingerprint = source.fingerprint(scope)
            if etag := _cached_page_tag(request, fingerprint):
                return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers=_timeline_headers(etag))
        page = reader.render_message_window(source.messages(), source.total, source.has_more, compact=False)
        if active:
            release_idle_connection(db)
    else:
        page = reader.list_messages_page(session_id, limit=limit, before_id=before_id, compact=compact)
        if db.get_bind().dialect.name == "sqlite":
            release_idle_connection(db)
    return _conditional_timeline_response(
        request, context, MessageListPageView.model_validate(page), fingerprint=fingerprint,
    )


@router.get("/{session_id}/context-summary", response_model=SessionCompactionView | None)
def get_session_context_summary(
    session_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings,
) -> dict | None:
    """Read the current history boundary even when usage estimates are disabled."""
    require_session_access(session_id, "read", db, context)
    return service(db, context, settings, purpose="read").context_summary(session_id)


@router.get("/{session_id}/context-usage", response_model=SessionContextUsageView)
def get_session_context_usage(
    session_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    model_id: Annotated[str | None, Query(min_length=1, max_length=160)] = None,
    provider_id: Annotated[str | None, Query(min_length=1, max_length=36)] = None,
    agent_mode: bool = False,
) -> SessionContextUsageView:
    require_session_access(session_id, "read", db, context)
    return SessionContextUsageView.model_validate(
        service(
            db,
            context,
            settings,
            model_id=model_id,
            provider_id=provider_id,
        ).context_usage(session_id, agent_mode=agent_mode)
    )


@router.post("/{session_id}/compact", response_model=CompactContextResultView)
def compact_session_context(
    session_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    model_id: Annotated[str | None, Query(min_length=1, max_length=160)] = None,
    provider_id: Annotated[str | None, Query(min_length=1, max_length=36)] = None,
    agent_mode: bool = False,
    payload: Annotated[CompactContextRequest | None, Body()] = None,
) -> CompactContextResultView:
    """Manually compact the session context into a durable summary.

    Mirrors the automatic compaction path: older messages are reduced to a
    summary record that the next prompt build uses instead of the raw
    history. Accepts an optional ``focus`` instruction (``/compact <focus>``)
    and ``force`` flag; returns a ``skipped`` result when the context is
    still small or there is nothing to compact.
    """
    require_session_access(session_id, "write", db, context)
    return CompactContextResultView.model_validate(
        service(
            db,
            context,
            settings,
            model_id=model_id,
            provider_id=provider_id,
        ).compact_context(
            session_id,
            agent_mode=agent_mode,
            focus=payload.focus if payload is not None else None,
            force=bool(payload.force) if payload is not None else False,
        )
    )


@router.get("/{session_id}/files", response_model=list[SessionFileView])
def list_session_files(
    session_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    include_native: bool = True,
) -> list[SessionFileView]:
    """List every durable file tied to the session (unified file-area view).

    Merges message attachments (FileReference), generated images
    (ImageGenerationTask) and session workspace entries — external downloads
    and agent writes included, which previously only ``sandbox_list_files``
    could see. Same data the Agent ``list_session_files`` tool returns.
    """

    require_session_access(session_id, "read", db, context)
    from app.services.session_files import collect_session_files

    return [
        SessionFileView.model_validate(item)
        for item in collect_session_files(
            db,
            workspace_id=context.workspace_id,
            session_id=session_id,
            settings=settings,
            include_native=include_native,
        )
    ]


@router.get('/{session_id}/files/project-tree')
def project_file_tree(session_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings):
    require_session_access(session_id, 'read', db, context)
    tree = ProjectFiles(db, context, settings, session_id, write=False)
    return {'folders': sorted(tree.folders), 'can_write': tree.can_write,
            'files': [SessionFileView.model_validate(item) for item in tree.files]}


@router.post('/{session_id}/files/project-tree')
def change_project_tree(session_id: str, action: ProjectFileAction, db: DB, context: CurrentWorkspace, settings: AppSettings):
    require_session_access(session_id, 'write', db, context)
    ProjectFiles(db, context, settings, session_id, write=True).perform(action)
    return {'ok': True}


def require_workspace_file_access(scope: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> None:
    if not scope.startswith('project:'):
        require_session_access(scope, 'read', db, context)
        return

    from app.services import desktop_projects, desktop_shell
    if desktop_shell.is_native_host(settings):
        desktop_projects.require_owner(settings, context.workspace_id, context.principal)
    project_id = scope.removeprefix('project:')
    if not AuthorizationService(db, context.principal).can_access_resource(
        context.workspace, 'project', project_id, 'read',
    ):
        raise AppError(404, 'project_not_found', 'Project was not found')


class NativeFileAction(BaseModel):
    path: str = Field(min_length=1, max_length=2048)
    operation: Literal['open', 'rename', 'delete']
    revision: str = Field(pattern=r'^[0-9a-f]{64}$')
    new_name: str | None = Field(default=None, min_length=1, max_length=255)


class CreateNativeFolder(BaseModel):
    operation: Literal['mkdir']
    path: str = Field(max_length=2048)
    new_name: str = Field(min_length=1, max_length=255)


class ReadNativeText(BaseModel):
    operation: Literal['read_text']
    path: str = Field(min_length=1, max_length=2048)


class SaveNativeText(BaseModel):
    operation: Literal['save_text']
    path: str = Field(min_length=1, max_length=2048)
    expected_sha256: str = Field(pattern=r'^[0-9a-f]{64}$')
    content: str = Field(max_length=1024 * 1024)


NativeAction = Annotated[NativeFileAction | CreateNativeFolder | ReadNativeText | SaveNativeText, Body(discriminator='operation')]


def apply_native_file_action(scope: str, payload: NativeAction, db: DB, context: CurrentWorkspace, settings: AppSettings):
    from types import SimpleNamespace
    from app.services.desktop_files import perform_file_action, read_editable_text, save_editable_text

    require_workspace_file_access(scope, db, context, settings)
    runtime = SimpleNamespace(settings=settings, workspace_id=context.workspace_id, actor_id=context.principal.user_id,
                              extensions=SimpleNamespace(db=db, principal=context.principal))
    if isinstance(payload, ReadNativeText):
        return read_editable_text(runtime, scope, payload.path)
    if isinstance(payload, SaveNativeText):
        return save_editable_text(runtime, scope, payload.path, payload.expected_sha256, payload.content)
    return perform_file_action(runtime, scope, **payload.model_dump())


@router.post('/{session_id}/files/native-action')
def session_file_action(session_id: str, payload: NativeAction, db: DB, context: CurrentWorkspace, settings: AppSettings):
    return apply_native_file_action(session_id, payload, db, context, settings)


@project_files_router.post('/native-action')
def project_file_action(project_id: str, payload: NativeAction, db: DB, context: CurrentWorkspace, settings: AppSettings):
    return apply_native_file_action(f'project:{project_id}', payload, db, context, settings)


@router.get('/{session_id}/files/native-directory')
def native_directory(session_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings,
                     path: str = '', show_hidden: bool = False, offset: Annotated[int, Query(ge=0,le=100000)] = 0):
    from types import SimpleNamespace as NS
    from app.services.desktop_files import list_directory
    require_workspace_file_access(session_id, db, context, settings)
    runtime=NS(settings=settings,workspace_id=context.workspace_id,actor_id=context.principal.user_id,
               extensions=NS(db=db,principal=context.principal))
    return list_directory(runtime,session_id,path,show_hidden=show_hidden,offset=offset)


@router.post('/{session_id}/files/native-directory/open')
def open_native_directory(session_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings,
                          path: Annotated[str, Body(embed=True, max_length=1024)] = ''):
    from types import SimpleNamespace as NS
    from app.services.desktop_files import open_directory
    require_workspace_file_access(session_id, db, context, settings)
    runtime = NS(settings=settings, workspace_id=context.workspace_id, actor_id=context.principal.user_id,
                 extensions=NS(db=db, principal=context.principal))
    return open_directory(runtime, session_id, path)


@router.get("/{session_id}/files/workspace-content")
def session_workspace_content(
    session_id: str, request: Request, db: DB, context: CurrentWorkspace, settings: AppSettings,
    path: Annotated[str, Query(min_length=1, max_length=1024)],
    download: bool = False,
) -> Response:
    from app.services.session_file_content import session_file_object, range_response

    require_workspace_file_access(session_id, db, context, settings)
    item = session_file_object(db, context, settings, session_id, path=path)
    limit=None if download else (5*1024*1024 if item.name.lower().endswith('.svg') else 16*1024*1024)
    return range_response(request,item,preview_limit=limit,media_type='application/octet-stream')


@router.get('/{session_id}/files/workspace-stream-ticket')
def session_workspace_stream_ticket(
    session_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
    path: Annotated[str, Query(min_length=1,max_length=1024)],
) -> dict:
    from app.services.file_stream_tickets import issue_file_stream_ticket
    from app.services.session_file_content import session_file_object,workspace_stream_key
    require_workspace_file_access(session_id, db, context, settings)
    if credentials is None: raise AppError(401,'unauthorized','A bearer token is required')
    item=session_file_object(db,context,settings,session_id,path=path)
    # The public path is canonical; a ticket never authorizes another path/revision.
    canonical=item.key if item.weak_revision else path
    key=workspace_stream_key(session_id,canonical,item.revision)
    return {'ticket':issue_file_stream_ticket(settings,key,context.workspace_id,credentials.credentials,purpose='workspace-stream-v1'),
            'path':canonical,'revision':item.revision,'size_bytes':item.size,'filename':item.name}


@router.get('/{session_id}/files/workspace-stream')
def session_workspace_stream(
    session_id: str, request: Request, db: DB, settings: AppSettings,
    path: Annotated[str, Query(min_length=1,max_length=1024)],
    revision: Annotated[str, Query(min_length=1,max_length=128)],
    ticket: Annotated[str, Query(min_length=1,max_length=4096)],
) -> Response:
    from app.services.file_stream_tickets import read_file_stream_ticket
    from app.services.session_file_content import session_file_object,workspace_stream_key,range_response
    value=read_file_stream_ticket(settings,workspace_stream_key(session_id,path,revision),ticket,purpose='workspace-stream-v1')
    principal=authenticate_principal(HTTPAuthorizationCredentials(scheme='Bearer',credentials=value['bearer']),db,update_last_seen=False)
    context=workspace_context(request,value['workspace'],principal,db)
    require_workspace_file_access(session_id, db, context, settings)
    item=session_file_object(db,context,settings,session_id,path=path)
    if item.revision!=revision:
        raise AppError(409,'session_file_changed','文件内容或目录已变化，请刷新预览。')
    return range_response(request,item)


@router.get("/{session_id}/files/archive")
def session_file_archive(
    session_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings,
    path: Annotated[str | None, Query(max_length=1024)] = None,
    file_id: Annotated[str | None, Query(max_length=64)] = None,
    entry: Annotated[int | None, Query(ge=0, lt=10_000)] = None,
    revision: Annotated[str | None, Query(max_length=64)] = None,
) -> Response:
    from app.services.session_file_content import archive_response, session_file_object

    if file_id is not None:
        require_session_access(session_id, 'read', db, context)
    else:
        require_workspace_file_access(session_id, db, context, settings)
    item = session_file_object(db, context, settings, session_id, path=path, file_id=file_id)
    return archive_response(item, entry, revision, settings)


@project_files_router.get('', response_model=list[SessionFileView])
def list_project_files(
    project_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    include_native: bool = True,
) -> list[SessionFileView]:
    scope = f'project:{project_id}'
    require_workspace_file_access(scope, db, context, settings)
    from app.services.session_files import collect_session_files
    return [
        SessionFileView.model_validate(item)
        for item in collect_session_files(
            db, workspace_id=context.workspace_id, session_id=scope, settings=settings, include_native=include_native,
        )
    ]


@project_files_router.get('/project-tree')
def read_project_file_tree(project_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings):
    scope = f'project:{project_id}'
    require_workspace_file_access(scope, db, context, settings)
    tree = ProjectFiles(db, context, settings, scope, write=False)
    return {'folders': sorted(tree.folders), 'can_write': tree.can_write,
            'files': [SessionFileView.model_validate(item) for item in tree.files]}


@project_files_router.get('/native-directory')
def project_directory(project_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings,
                      path: str = '', show_hidden: bool = False, offset: Annotated[int, Query(ge=0, le=100000)] = 0):
    return native_directory(f'project:{project_id}', db, context, settings, path, show_hidden, offset)


@project_files_router.post('/native-directory/open')
def open_project_directory(project_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings,
                           path: Annotated[str, Body(embed=True, max_length=1024)] = ''):
    return open_native_directory(f'project:{project_id}', db, context, settings, path)


@project_files_router.get('/workspace-content')
def project_file_content(project_id: str, request: Request, db: DB, context: CurrentWorkspace, settings: AppSettings,
                         path: Annotated[str, Query(min_length=1, max_length=1024)], download: bool = False) -> Response:
    return session_workspace_content(f'project:{project_id}', request, db, context, settings, path, download)


@project_files_router.get('/workspace-stream-ticket')
def project_file_ticket(project_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings,
                        credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer)],
                        path: Annotated[str, Query(min_length=1, max_length=1024)]) -> dict:
    return session_workspace_stream_ticket(f'project:{project_id}', db, context, settings, credentials, path)


@project_files_router.get('/workspace-stream')
def project_file_stream(project_id: str, request: Request, db: DB, settings: AppSettings,
                        path: Annotated[str, Query(min_length=1, max_length=1024)],
                        revision: Annotated[str, Query(min_length=1, max_length=128)],
                        ticket: Annotated[str, Query(min_length=1, max_length=4096)]) -> Response:
    return session_workspace_stream(f'project:{project_id}', request, db, settings, path, revision, ticket)


@project_files_router.get('/archive')
def project_file_archive(project_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings,
                         path: Annotated[str, Query(min_length=1, max_length=1024)],
                         entry: Annotated[int | None, Query(ge=0, lt=10_000)] = None,
                         revision: Annotated[str | None, Query(max_length=64)] = None) -> Response:
    return session_file_archive(f'project:{project_id}', db, context, settings, path, entry=entry, revision=revision)


@router.get(
    "/{session_id}/messages/{message_id}",
    response_model=MessageSnapshotView,
)
def get_message_snapshot(
    session_id: str,
    message_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    message_version_id: Annotated[
        str | None,
        Query(min_length=1, max_length=36),
    ] = None,
) -> MessageSnapshotView:
    return service(db, context, settings, purpose="read").get_message_snapshot(
        session_id,
        message_id,
        message_version_id=message_version_id,
    )


@router.get("/{session_id}/messages/{message_id}/versions", response_model=list[MessageVersionView])
def list_message_versions(session_id: str, message_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> list[MessageVersionView]:
    return [MessageVersionView.model_validate(item) for item in service(db, context, settings, purpose="read").list_message_versions(session_id, message_id)]


@router.put("/{session_id}/parts/{part_id}/ui-state", response_model=PartUIStateView)
def put_part_ui_state(
    session_id: str,
    part_id: str,
    payload: PartUIStateUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> PartUIStateView:
    from app.services.part_ui_state import update_part_ui_state

    require_session_access(session_id, "write", db, context)
    chat_service = service(db, context, settings, agent_mode=False)
    result = update_part_ui_state(
        db,
        workspace_id=context.workspace_id,
        session_id=session_id,
        part_id=part_id,
        ui_state=payload.ui_state,
        timeline_message_ids=lambda sid: {
            item.id for item in chat_service._session_timeline(sid)
        },
        verify_session_write=lambda sid: require_session_access(
            sid, "write", db, context
        ),
    )
    return PartUIStateView.model_validate(result)


def _location_for_request(request: Request, payload: LocationRequest | None, db: DB, context: CurrentWorkspace) -> LocationResolver | None:
    if payload is None:
        return None
    preferences = WorkspaceUserPreferences(db, context.workspace_id, context.principal.user_id)
    stored = preferences.read(location_preference_key(payload.client_id), {})["value"]
    return LocationResolver(payload, LocationPreferences.model_validate(stored), request.client.host if request.client else None)


@router.post("/{session_id}/location/weather")
def local_weather(session_id: str, payload: WeatherLocationRequest, request: Request, response: Response, db: DB, context: CurrentWorkspace) -> dict:
    from app.providers.realtime_information import WeatherQuery, get_weather
    from app.services.card_protocol import external_result

    require_session_access(session_id, "write", db, context)
    resolver = _location_for_request(request, payload, db, context)
    db.rollback()  # Do not hold the auth read transaction during the forecast request.
    result = get_weather(WeatherQuery(), None, resolver)
    response.headers["Cache-Control"] = "no-store"
    return external_result("get_weather", result)["snapshot"]


@router.post("/{session_id}/messages/stream")
def stream_message(
    session_id: str,
    request: Request,
    payload: MessageCreateRequest,
    lease: AgentStreamLease,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    idempotency_key: Annotated[
        str | None,
        Header(alias="Idempotency-Key", min_length=1, max_length=128),
    ] = None,
    last_event_id: Annotated[
        str | None,
        Header(alias="Last-Event-ID", min_length=1, max_length=128),
    ] = None,
    after_event_id: Annotated[
        str | None,
        Query(min_length=1, max_length=128),
    ] = None,
    document_job_id: Annotated[list[str] | None, Query(max_length=20)] = None,
) -> StreamingResponse:
    require_session_access(session_id, "write", db, context)
    turn_latency.mark("auth_ready")
    if after_event_id and last_event_id and after_event_id != last_event_id:
        raise AppError(
            400,
            "conflicting_event_cursor",
            "after_event_id and Last-Event-ID must match when both are provided",
        )
    if payload.generation_mode == "image":
        stream_service = ImageChatService(
            db,
            context.workspace_id,
            context.principal.user_id,
            settings,
            image_provider_for_workspace(
                db,
                context.workspace_id,
                settings,
                model_id=payload.model_id,
                provider_id=payload.provider_id,
            ),
        )
    else:
        stream_service = service(
            db,
            context,
            settings,
            model_id=payload.model_id,
            provider_id=payload.provider_id,
            thinking_mode=payload.thinking_mode,
            search_route=payload.search_route,
            # Preflight only needs validation dependencies. Deferring the
            # Agent runtime avoids MCP/Sandbox setup before the stream can
            # start.
            agent_mode=False,
            purpose="preflight",
        )
    turn_latency.mark("preflight_service_ready")
    jobs = attachment_jobs(db, context.workspace_id, payload.file_ids, document_job_id) if payload.generation_mode == "text" else {}
    stream_service.preflight_create_stream(
        session_id,
        payload,
        idempotency_key=idempotency_key,
        last_event_id=after_event_id or last_event_id,
        **({"pending_file_ids": frozenset(jobs.values())} if jobs else {}),
    )
    turn_latency.mark("preflight_done")

    # Hand the slot to the transport: from here the worker, the never-started
    # guard or the generator's GC finalizer releases it. Nothing in this
    # handler releases it any more — the admission dependency's ``finally`` is
    # the single lifecycle owner for every non-handoff outcome.
    response = StreamingResponse(
        _detached_message_stream(
            context=context,
            parse_jobs=jobs,
            settings=settings,
            session_id=session_id,
            payload=payload,
            location_resolver=_location_for_request(request, payload.client_location, db, context),
            idempotency_key=idempotency_key,
            last_event_id=after_event_id or last_event_id,
            session_factory=sessionmaker(
                bind=db.get_bind(),
                autoflush=False,
                expire_on_commit=False,
            ),
            lease=lease,
        ),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-store, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
            "X-Content-Type-Options": "nosniff",
            "X-SSE-Schema-Version": "1.0",
        },
    )
    # Detached generation owns a fresh Session. Release the preflight
    # transaction before the first byte, including replay and retry paths.
    db.close()
    return response


@router.post("/{session_id}/messages/async")
def async_message(
    session_id: str,
    request: Request,
    payload: MessageCreateRequest,
    lease: AgentStreamLease,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    idempotency_key: Annotated[
        str | None,
        Header(alias="Idempotency-Key", min_length=1, max_length=128),
    ] = None,
) -> dict:
    """投递消息到后台生成（手机「异步任务」/ 通知快捷回复用）。

    与 /messages/stream 共用同一套幂等 + 独立 worker 的生成链路
    （_detached_message_stream），但调用方不订阅 SSE：事件照常落库，
    生成在后台线程跑完。客户端通过 GET /sessions/{id}（updated_at）
    或 /sessions/{id}/messages 轮询结果。

    依赖约束与 stream 一致（provider 可用性、agent_mode 前置校验），
    因此先做 preflight，再起后台线程消费 detached 流到完成。
    """
    require_session_access(session_id, "write", db, context)
    if payload.generation_mode == "image":
        stream_service = ImageChatService(
            db,
            context.workspace_id,
            context.principal.user_id,
            settings,
            image_provider_for_workspace(
                db,
                context.workspace_id,
                settings,
                model_id=payload.model_id,
                provider_id=payload.provider_id,
            ),
        )
    else:
        stream_service = service(
            db,
            context,
            settings,
            model_id=payload.model_id,
            provider_id=payload.provider_id,
            thinking_mode=payload.thinking_mode,
            search_route=payload.search_route,
            agent_mode=False,
        )
    stream_service.preflight_create_stream(
        session_id,
        payload,
        idempotency_key=idempotency_key,
        last_event_id=None,
    )

    # The background drain thread below starts the transport worker, which then
    # claims the slot. Building the transport before the thread exists also
    # means a saturated deployment rejects the *submission* rather than
    # accepting a job it cannot run.
    events = _detached_message_stream(
        context=context,
        settings=settings,
        session_id=session_id,
        payload=payload,
        location_resolver=_location_for_request(request, payload.client_location, db, context),
        idempotency_key=idempotency_key,
        last_event_id=None,
        session_factory=sessionmaker(
            bind=db.get_bind(),
            autoflush=False,
            expire_on_commit=False,
        ),
        lease=lease,
    )

    db.close()

    def drain() -> None:
        # 消费 detached 流到完成：events() 会启动 worker 线程并持续
        # 持久化事件；这里只是让生成器跑完（含错误上报）。
        try:
            for _ in events:
                pass
        except Exception:
            pass

    threading.Thread(
        target=drain,
        name=f"learngraph-async-{session_id[:8]}",
        daemon=True,
    ).start()

    return {"status": "queued", "session_id": session_id}


@router.get(
    "/{session_id}/messages/{message_id}/events",
    response_model=list[SSEEventEnvelope],
)
def replay_message_events(
    session_id: str,
    message_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    after_event_id: Annotated[
        str | None,
        Query(min_length=1, max_length=128),
    ] = None,
    last_event_id: Annotated[
        str | None,
        Header(alias="Last-Event-ID", min_length=1, max_length=128),
    ] = None,
    message_version_id: Annotated[
        str | None,
        Query(min_length=1, max_length=36),
    ] = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 500,
) -> list[SSEEventEnvelope]:
    if after_event_id and last_event_id and after_event_id != last_event_id:
        raise AppError(
            400,
            "conflicting_event_cursor",
            "after_event_id and Last-Event-ID must match when both are provided",
        )
    return service(db, context, settings, purpose="read").list_events(
        session_id,
        message_id,
        after_event_id=after_event_id or last_event_id,
        message_version_id=message_version_id,
        limit=limit,
    )


@router.post("/{session_id}/messages/{message_id}/branch", response_model=SessionView, status_code=status.HTTP_201_CREATED)
def branch_session(
    session_id: str,
    message_id: str,
    payload: BranchRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SessionView:
    return SessionView.model_validate(service(db, context, settings).branch(session_id, message_id, payload))


@router.get("/document-concept-branches/{file_id}", response_model=list[SessionView])
def list_document_concept_branches(file_id: str, db: DB, context: CurrentWorkspace) -> list[SessionView]:
    authz = AuthorizationService(db, context.principal)
    if not authz.can_access_resource(context.workspace, "file", file_id, "read"):
        raise AppError(404, "not_found", "File not found in this workspace")
    items = SessionRepository(db, context.workspace_id).list_document_concept_branches(file_id)
    accessible = authz.filter_accessible_ids(
        context.workspace, "session", [item.id for item in items], "read"
    )
    return [SessionView.model_validate(item) for item in items if item.id in accessible]


@router.post(
    "/{session_id}/concept-branches",
    response_model=SessionView,
    status_code=status.HTTP_201_CREATED,
)
def create_concept_branch(
    session_id: str,
    payload: ConceptBranchCreateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SessionView:
    require_session_access(session_id, "write", db, context)
    return SessionView.model_validate(
        service(db, context, settings).create_concept_branch(session_id, payload)
    )


@router.post("/{session_id}/promote", response_model=SessionView)
def promote_concept_branch(
    session_id: str,
    payload: ConceptBranchPromoteRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SessionView:
    require_session_access(session_id, "write", db, context)
    return SessionView.model_validate(
        service(db, context, settings).promote_concept_branch(session_id, payload)
    )


@router.post("/{session_id}/messages/{message_id}/cancel", response_model=ActionResponse)
def cancel_message(session_id: str, message_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings) -> ActionResponse:
    if message_id.startswith("attachment-wait-"):
        require_session_access(session_id, "write", db, context)
        cancel_attachment_wait(context.workspace_id, session_id, context.principal.user_id, message_id)
        return ActionResponse(status="cancelled", message="Stopped waiting for attachments", resource_id=message_id)
    version_id = service(db, context, settings, purpose="read").cancel_message(session_id, message_id)
    return ActionResponse(status="cancelled", message="The message was cancelled", resource_id=version_id)


@router.get("/{session_id}/queued-turns", response_model=QueuedTurnListResponse)
def list_queued_turns(
    session_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> QueuedTurnListResponse:
    require_session_access(session_id, "read", db, context)
    svc = QueuedTurnService(db, context.workspace_id, context.principal.user_id)
    return QueuedTurnListResponse(
        items=[QueuedTurnView.model_validate(item) for item in svc.list_turns(session_id)]
    )


@router.post("/{session_id}/queued-turns", response_model=QueuedTurnView, status_code=status.HTTP_201_CREATED)
def enqueue_queued_turn(
    session_id: str,
    payload: QueuedTurnCreateRequest,
    db: DB,
    context: CurrentWorkspace,
) -> QueuedTurnView:
    require_session_access(session_id, "write", db, context)
    svc = QueuedTurnService(db, context.workspace_id, context.principal.user_id)
    turn = svc.enqueue_turn(
        session_id,
        client_request_id=payload.client_request_id,
        content=payload.content,
        payload=payload.payload,
        mode=payload.mode,
    )
    return QueuedTurnView.model_validate(turn)


@router.patch("/{session_id}/queued-turns/{turn_id}", response_model=QueuedTurnView)
def update_queued_turn(
    session_id: str,
    turn_id: str,
    payload: QueuedTurnUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
) -> QueuedTurnView:
    require_session_access(session_id, "write", db, context)
    svc = QueuedTurnService(db, context.workspace_id, context.principal.user_id)
    turn = svc.update_turn(
        session_id,
        turn_id,
        content=payload.content,
        payload=payload.payload,
    )
    return QueuedTurnView.model_validate(turn)


@router.delete("/{session_id}/queued-turns/{turn_id}", response_model=QueuedTurnView)
def cancel_queued_turn(
    session_id: str,
    turn_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> QueuedTurnView:
    require_session_access(session_id, "write", db, context)
    svc = QueuedTurnService(db, context.workspace_id, context.principal.user_id)
    return QueuedTurnView.model_validate(svc.cancel_turn(session_id, turn_id))


@router.post("/{session_id}/queued-turns/{turn_id}/promote", response_model=QueuedTurnPromoteResponse)
def promote_queued_turn(
    session_id: str,
    turn_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    payload: QueuedTurnPromoteRequest | None = None,
) -> QueuedTurnPromoteResponse:
    require_session_access(session_id, "write", db, context)
    req = payload or QueuedTurnPromoteRequest()
    svc = QueuedTurnService(db, context.workspace_id, context.principal.user_id)
    cancel_fn = (
        (lambda sid, mid: service(db, context, settings, purpose="read").cancel_message(sid, mid))
        if req.cancel_active
        else None
    )
    turn, cancelled_id = svc.promote_turn(session_id, turn_id, cancel_active_fn=cancel_fn)
    return QueuedTurnPromoteResponse(
        turn=QueuedTurnView.model_validate(turn),
        cancelled_message_id=cancelled_id,
    )


@router.post("/{session_id}/queued-turns/{turn_id}/claim", response_model=ClaimedQueuedTurnView)
def claim_queued_turn(
    session_id: str,
    turn_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> QueuedTurnView:
    require_session_access(session_id, "write", db, context)
    svc = QueuedTurnService(db, context.workspace_id, context.principal.user_id)
    claimed = svc.claim_turn(session_id, turn_id)
    if claimed is None:
        raise AppError(409, "queued_turn_already_claimed", "该待发消息已被其他端或后台任务接管。")
    return ClaimedQueuedTurnView.model_validate(claimed)


@router.post("/{session_id}/queued-turns/{turn_id}/complete", response_model=QueuedTurnView)
def complete_queued_turn(
    session_id: str,
    turn_id: str,
    db: DB,
    context: CurrentWorkspace,
    payload: QueuedTurnCompleteRequest | None = None,
) -> QueuedTurnView:
    require_session_access(session_id, "write", db, context)
    svc = QueuedTurnService(db, context.workspace_id, context.principal.user_id)
    turn = svc.settle_claim(
        session_id,
        turn_id,
        payload.claim_token if payload else None,
        dispatched_message_id=payload.dispatched_message_id if payload else None,
    )
    return QueuedTurnView.model_validate(turn)


@router.post("/{session_id}/queued-turns/{turn_id}/requeue", response_model=QueuedTurnView)
def requeue_queued_turn(
    session_id: str,
    turn_id: str,
    db: DB,
    context: CurrentWorkspace,
    payload: QueuedTurnClaimRequest | None = None,
) -> QueuedTurnView:
    require_session_access(session_id, "write", db, context)
    svc = QueuedTurnService(db, context.workspace_id, context.principal.user_id)
    return QueuedTurnView.model_validate(svc.settle_claim(
        session_id, turn_id, payload.claim_token if payload else None, requeue=True,
    ))


@router.get("/{session_id}/checkpoints", response_model=CheckpointTurnListResponse)
def list_session_checkpoints(
    session_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> CheckpointTurnListResponse:
    require_session_access(session_id, "read", db, context)
    svc = SandboxCheckpointService(db, context.workspace_id, context.principal.user_id, settings)
    return CheckpointTurnListResponse(items=svc.list_turns(session_id))


@router.get(
    "/{session_id}/checkpoints/{turn_id}/preview",
    response_model=CheckpointRewindPreviewView,
)
def preview_turn_checkpoint_rewind(
    session_id: str,
    turn_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    include_subsequent_turns: bool = Query(default=True),
) -> CheckpointRewindPreviewView:
    require_session_access(session_id, "read", db, context)
    svc = SandboxCheckpointService(db, context.workspace_id, context.principal.user_id, settings)
    return CheckpointRewindPreviewView.model_validate(
        svc.preview_rewind(
            session_id,
            turn_id,
            include_subsequent_turns=include_subsequent_turns,
        )
    )


@router.post(
    "/{session_id}/checkpoints/{turn_id}/rewind",
    response_model=CheckpointRewindResultView,
)
def execute_turn_checkpoint_rewind(
    session_id: str,
    turn_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    payload: CheckpointRewindRequest | None = None,
) -> CheckpointRewindResultView:
    require_session_access(session_id, "write", db, context)
    req = payload or CheckpointRewindRequest()
    svc = SandboxCheckpointService(db, context.workspace_id, context.principal.user_id, settings)
    sandbox_svc = None
    try:
        from app.services.sandbox import SandboxAgentWorkspaceService

        sandbox_svc = SandboxAgentWorkspaceService(
            db, context.workspace_id, context.principal.user_id, settings
        )
    except Exception:
        sandbox_svc = None
    return CheckpointRewindResultView.model_validate(
        svc.execute_rewind(
            session_id,
            turn_id,
            expected_current_hashes=req.expected_current_hashes,
            include_subsequent_turns=req.include_subsequent_turns,
            sandbox_service=sandbox_svc,
        )
    )


@router.post("/{session_id}/messages/{message_id}/retry")
def retry_message(
    session_id: str,
    message_id: str,
    request: Request,
    lease: AgentStreamLease,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    payload: MessageRetryRequest | None = None,
) -> StreamingResponse:
    retry_payload = payload or MessageRetryRequest()
    require_session_access(session_id, "write", db, context)
    turn_latency.mark("auth_ready")
    chat_service = service(
        db,
        context,
        settings,
        model_id=retry_payload.model_id,
        provider_id=retry_payload.provider_id,
        thinking_mode=retry_payload.thinking_mode,
        search_route=retry_payload.search_route,
        purpose="preflight",
    )
    turn_latency.mark("preflight_service_ready")
    chat_service.preflight_retry_message(
        session_id,
        message_id,
        retry_payload,
    )
    turn_latency.mark("preflight_done")

    response = StreamingResponse(
        _detached_retry_stream(
            context=context,
            settings=settings,
            session_id=session_id,
            message_id=message_id,
            payload=retry_payload,
            location_resolver=_location_for_request(request, retry_payload.client_location, db, context),
            session_factory=sessionmaker(
                bind=db.get_bind(),
                autoflush=False,
                expire_on_commit=False,
            ),
            lease=lease,
        ),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-store, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
            "X-Content-Type-Options": "nosniff",
            "X-SSE-Schema-Version": "1.0",
        },
    )
    # Detached generation owns a fresh Session. Release the preflight
    # transaction before the first byte, including replay and retry paths.
    db.close()
    return response
