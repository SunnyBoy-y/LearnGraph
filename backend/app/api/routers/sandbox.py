from __future__ import annotations

import json
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Header, Query, status

from app.api.deps import AppSettings, CurrentWorkspace, DB
from app.domain.schemas.sandbox import (
    SandboxAgentCommandRequest,
    SandboxAgentCommandView,
    SandboxAgentReadinessView,
    SandboxAgentFileListRequest,
    SandboxAgentFileReadRequest,
    SandboxAgentFileDeleteRequest,
    SandboxAgentFileGrepRequest,
    SandboxAgentFileGrepView,
    SandboxAgentFileView,
    SandboxAgentFileWriteRequest,
    SandboxAgentFileAppendRequest,
    SandboxAgentSubagentCancelRequest,
    SandboxAgentSubagentRetryRequest,
    SandboxAgentSubagentWaitRequest,
    SandboxAgentTaskRetryRequest,
    SandboxAgentTaskEventView,
    SandboxAgentTaskListResponse,
    SandboxAgentTaskView,
    SandboxAgentFileEditRequest,
    SandboxAgentEnvironmentRequest,
    SandboxAgentImagePublishRequest,
    SandboxAgentSessionCreateRequest,
    SandboxBootstrapJobView,
    SandboxBootstrapPolicyUpdateRequest,
    SandboxBootstrapPolicyView,
    SandboxBootstrapSourceUpdateRequest,
    SandboxBootstrapSourceView,
    SandboxBootstrapStartRequest,
    SandboxBootstrapStartResponse,
    SandboxBootstrapStatusView,
    SandboxWebAppPublishRequest,
    SandboxWebAppPublishView,
    SandboxWebAppValidateRequest,
    SandboxWebAppValidationView,
    SandboxPreviewConfigUpdateRequest,
    SandboxPreviewConfigView,
    SubAppBundlePreviewView,
    SandboxDestructiveGrantRequest,
    SandboxDestructiveGrantView,
    SandboxExecutionView,
    SandboxJobView,
    SandboxProfileView,
    SandboxSessionView,
    SandboxTaskCreateRequest,
    SandboxTaskView,
    SessionWorkspaceListResponse,
    SessionWorkspaceEntryView,
    SessionWorkspacePublishRequest,
    SessionWorkspacePublishResponse,
)
from app.core.errors import AppError
from app.repositories.audit import AuditRepository
from app.services.sandbox import (
    SandboxAgentWorkspaceService,
    SandboxTaskService,
    agent_sandbox_readiness,
)
from app.services.sandbox_authz import SandboxAuthorizationService
from app.services.sandbox_bootstrap import get_bootstrap_service
from app.services.sandbox_runtime import (
    effective_bootstrap_source,
    effective_member_bootstrap_allowed,
    load_bootstrap_policy,
    load_bootstrap_source,
    save_bootstrap_policy,
    save_bootstrap_source,
)
from app.services.session_workspace import SessionWorkspaceService


router = APIRouter(prefix="/sandbox", tags=["sandbox"])


def service(db: DB, context: CurrentWorkspace, settings: AppSettings) -> SandboxTaskService:
    return SandboxTaskService(
        db,
        context.workspace_id,
        context.principal.user_id,
        settings,
        workspace=context.workspace,
        principal=context.principal,
    )


def agent_service(
    db: DB, context: CurrentWorkspace, settings: AppSettings
) -> SandboxAgentWorkspaceService:
    return SandboxAgentWorkspaceService(
        db,
        context.workspace_id,
        context.principal.user_id,
        settings,
        workspace=context.workspace,
        principal=context.principal,
    )


def require_agent_sandbox_permission(context: CurrentWorkspace) -> None:
    """Agent code execution is stronger than the fixed file-task API."""

    context.require_permission("workspace.manage")


@router.get("/profiles", response_model=list[SandboxProfileView])
def list_profiles(
    db: DB, context: CurrentWorkspace, settings: AppSettings
) -> list[SandboxProfileView]:
    sandbox = service(db, context, settings)
    # The unified runner image serves every runtime kind, so the deployment
    # exposes exactly one profile.
    return [SandboxProfileView.model_validate(sandbox.profile())]


@router.get("/bootstrap/status", response_model=SandboxBootstrapStatusView)
def bootstrap_status(
    context: CurrentWorkspace, settings: AppSettings
) -> SandboxBootstrapStatusView:
    # Any workspace reader can see readiness (needed for session UX banners).
    return SandboxBootstrapStatusView.model_validate(
        get_bootstrap_service().status(settings)
    )


@router.get("/agent/readiness", response_model=SandboxAgentReadinessView)
def agent_readiness(
    context: CurrentWorkspace, settings: AppSettings
) -> SandboxAgentReadinessView:
    from app.services import desktop_shell
    if desktop_shell.is_native_host(settings):
        from app.services.desktop_commands import readiness
        return SandboxAgentReadinessView.model_validate(readiness(
            settings, context.workspace_id, context.principal.user_id,
            context.principal.session_id, authorized="workspace.write" in context.permissions,
        ))
    # Readiness is informational UX for every workspace member; the separate
    # bootstrap policy decides whether members may initialize the runtime.
    return SandboxAgentReadinessView.model_validate(
        agent_sandbox_readiness(
            settings,
            authorized="workspace.write" in context.permissions,
        )
    )


@router.get("/bootstrap/policy", response_model=SandboxBootstrapPolicyView)
def get_bootstrap_policy(
    context: CurrentWorkspace, settings: AppSettings
) -> SandboxBootstrapPolicyView:
    # Any workspace reader can see whether member bootstrap is enabled, so
    # banners and buttons can reflect the gate without failing.
    policy = load_bootstrap_policy(settings)
    return SandboxBootstrapPolicyView(
        member_allowed=effective_member_bootstrap_allowed(settings),
        persisted=policy is not None,
        updated_at=policy.updated_at if policy else None,
        updated_by=policy.updated_by if policy else None,
    )


@router.put("/bootstrap/policy", response_model=SandboxBootstrapPolicyView)
def update_bootstrap_policy(
    payload: SandboxBootstrapPolicyUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxBootstrapPolicyView:
    if not context.principal.is_system_admin:
        raise AppError(
            403,
            "deployment_admin_required",
            "Sandbox bootstrap policy requires a deployment administrator",
        )
    policy = save_bootstrap_policy(
        settings,
        member_allowed=payload.member_allowed,
        actor_id=context.principal.user_id,
    )
    AuditRepository(db, context.workspace_id).record(
        actor_id=context.principal.user_id,
        action="sandbox.bootstrap.policy_updated",
        resource_type="deployment_setting",
        resource_id="sandbox-bootstrap-policy",
        details={"member_allowed": policy.member_allowed},
    )
    db.commit()
    return SandboxBootstrapPolicyView(
        member_allowed=policy.member_allowed,
        persisted=True,
        updated_at=policy.updated_at,
        updated_by=policy.updated_by,
    )


@router.get("/bootstrap/source", response_model=SandboxBootstrapSourceView)
def get_bootstrap_source(
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxBootstrapSourceView:
    """Return the deployment image source selection and its effective mode.

    Any workspace reader may view it so the sandbox page can show whether
    initialization will pull a prebuilt image or build locally; only
    deployment administrators may change it.
    """

    source = load_bootstrap_source(settings)
    mode, prebuilt = effective_bootstrap_source(settings)
    return SandboxBootstrapSourceView(
        mode=source.mode if source is not None else "auto",
        effective_mode=mode,
        prebuilt_image=prebuilt,
        env_prebuilt_image=(settings.sandbox_prebuilt_image or "").strip() or None,
        persisted=source is not None,
        updated_at=source.updated_at if source is not None else None,
        updated_by=source.updated_by if source is not None else None,
    )


@router.put("/bootstrap/source", response_model=SandboxBootstrapSourceView)
def update_bootstrap_source(
    payload: SandboxBootstrapSourceUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxBootstrapSourceView:
    """Persist the deployment image source strategy (admin only)."""

    if not context.principal.is_system_admin:
        raise AppError(
            403,
            "deployment_admin_required",
            "Sandbox bootstrap source requires a deployment administrator",
        )
    prebuilt = (payload.prebuilt_image or "").strip() or None
    if payload.mode == "prebuilt" and not prebuilt:
        raise AppError(
            400,
            "prebuilt_image_required",
            "预构建模式必须填写预构建镜像地址",
        )
    if prebuilt:
        from app.services.sandbox_bootstrap import _prebuilt_image_ref

        try:
            _prebuilt_image_ref(prebuilt)
        except ValueError as exc:
            raise AppError(400, "prebuilt_image_invalid", str(exc))
    source = save_bootstrap_source(
        settings,
        mode=payload.mode,
        prebuilt_image=prebuilt,
        actor_id=context.principal.user_id,
    )
    AuditRepository(db, context.workspace_id).record(
        actor_id=context.principal.user_id,
        action="sandbox.bootstrap.source_updated",
        resource_type="deployment_setting",
        resource_id="sandbox-bootstrap-source",
        details={"mode": source.mode, "prebuilt_image": source.prebuilt_image},
    )
    db.commit()
    mode, effective_prebuilt = effective_bootstrap_source(settings)
    return SandboxBootstrapSourceView(
        mode=source.mode,
        effective_mode=mode,
        prebuilt_image=effective_prebuilt,
        env_prebuilt_image=(settings.sandbox_prebuilt_image or "").strip() or None,
        persisted=True,
        updated_at=source.updated_at,
        updated_by=source.updated_by,
    )


@router.get("/preview-config", response_model=SandboxPreviewConfigView)
def get_preview_config(
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxPreviewConfigView:
    """Return the effective subapp preview origin and its resolution source.

    Any workspace reader may view it so the settings page can surface the value
    and remediation; only deployment administrators may change it.
    """
    from app.services.sandbox_preview_config import (
        effective_subapp_preview_origin,
        load_preview_config,
    )

    persisted = load_preview_config(settings)
    origin = effective_subapp_preview_origin(settings)
    if persisted is not None:
        source = "persisted"
    elif (settings.subapp_preview_origin or "").strip():
        source = "env"
    elif settings.subapp_preview_port:
        source = "auto"
    else:
        source = "none"
    return SandboxPreviewConfigView(
        origin=origin,
        source=source,
        persisted=persisted is not None,
        updated_at=persisted.updated_at if persisted else None,
        updated_by=persisted.updated_by if persisted else None,
    )


@router.put("/preview-config", response_model=SandboxPreviewConfigView)
def update_preview_config(
    payload: SandboxPreviewConfigUpdateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxPreviewConfigView:
    """Persist the deployment-scoped subapp preview origin (admin only)."""
    if not context.principal.is_system_admin:
        raise AppError(
            403,
            "deployment_admin_required",
            "Subapp preview origin requires a deployment administrator",
        )
    from app.services.sandbox_preview_config import save_preview_config

    config = save_preview_config(
        settings, origin=payload.origin, actor_id=context.principal.user_id
    )
    AuditRepository(db, context.workspace_id).record(
        actor_id=context.principal.user_id,
        action="sandbox.preview_origin_updated",
        resource_type="deployment_setting",
        resource_id="sandbox-preview-config",
        details={"origin": config.origin},
    )
    db.commit()
    return SandboxPreviewConfigView(
        origin=config.origin,
        source="persisted",
        persisted=True,
        updated_at=config.updated_at,
        updated_by=config.updated_by,
    )


@router.post("/bootstrap", response_model=SandboxBootstrapStartResponse)
def start_bootstrap(
    context: CurrentWorkspace,
    settings: AppSettings,
    # The one-click init button posts without a body; a missing body must
    # default to mode="auto" instead of FastAPI's 422 "Field required".
    payload: SandboxBootstrapStartRequest = SandboxBootstrapStartRequest(),
) -> SandboxBootstrapStartResponse:
    # Members may initialize the sandbox runtime by default; administrators
    # can restrict it via the bootstrap policy toggle (default: allowed).
    if not effective_member_bootstrap_allowed(settings):
        if not (
            context.principal.is_system_admin
            or "workspace.manage" in context.permissions
        ):
            raise AppError(
                403,
                "sandbox_bootstrap_admin_required",
                "当前工作区已限制沙箱初始化权限，请联系管理员开启「允许普通成员初始化沙箱」后重试。",
            )
    result = get_bootstrap_service().start(
        settings, actor_id=context.principal.user_id, mode=payload.mode
    )
    return SandboxBootstrapStartResponse.model_validate(result)


@router.get("/bootstrap/jobs/{job_id}", response_model=SandboxBootstrapJobView)
def get_bootstrap_job(
    job_id: str, context: CurrentWorkspace, settings: AppSettings
) -> SandboxBootstrapJobView:
    job = get_bootstrap_service().get_job(job_id)
    if job is None:
        raise AppError(404, "sandbox_bootstrap_job_not_found", "Bootstrap job was not found")
    return SandboxBootstrapJobView.model_validate(job)


@router.post(
    "/agent/sessions",
    response_model=SandboxSessionView,
    status_code=status.HTTP_201_CREATED,
)
def create_agent_session(
    payload: SandboxAgentSessionCreateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxSessionView:
    require_agent_sandbox_permission(context)
    return SandboxSessionView.model_validate(
        agent_service(db, context, settings).create_session(payload)
    )


@router.post(
    "/agent/commands",
    response_model=SandboxAgentCommandView,
    status_code=status.HTTP_201_CREATED,
)
def execute_agent_command(
    payload: SandboxAgentCommandRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    idempotency_key: Annotated[
        str | None, Header(alias="Idempotency-Key", min_length=1, max_length=128)
    ] = None,
) -> SandboxAgentCommandView:
    require_agent_sandbox_permission(context)
    from sqlalchemy import select
    from app.core.errors import AppError
    from app.domain.models import SandboxAgentCommand
    from app.services.sandbox_scheduler import SandboxSchedulerService,foreground_wait_seconds
    agent_service(db,context,settings)._validate_command(payload)
    scheduler=SandboxSchedulerService(db,settings)
    job=scheduler.submit_job(workspace_id=context.workspace_id,owner_user_id=context.principal.user_id,
        chat_session_id=payload.chat_session_id,kind='agent_command',payload=payload.model_dump(mode='json'),
        idempotency_key=idempotency_key)
    scheduler.signal_or_dispatch()
    job=scheduler.wait_job(job,foreground_wait_seconds(settings))
    command=db.scalar(select(SandboxAgentCommand).where(SandboxAgentCommand.job_id==job.id))
    if command is None or command.status in {'created','running'}:
        raise AppError(503,'sandbox_execution_pending','Execution has not completed',{'job_id':job.id,'status':job.status})
    return SandboxAgentCommandView.model_validate(command)


@router.get("/agent/commands", response_model=list[SandboxAgentCommandView])
def list_agent_commands(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    chat_session_id: Annotated[str | None, Query(max_length=36)] = None,
) -> list[SandboxAgentCommandView]:
    require_agent_sandbox_permission(context)
    return [
        SandboxAgentCommandView.model_validate(item)
        for item in agent_service(db, context, settings).list_commands(chat_session_id)
    ]


@router.get("/agent/commands/{command_id}", response_model=SandboxAgentCommandView)
def get_agent_command(
    command_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxAgentCommandView:
    require_agent_sandbox_permission(context)
    return SandboxAgentCommandView.model_validate(
        agent_service(db, context, settings).get_command(command_id)
    )


@router.get("/jobs/{job_id}", response_model=SandboxJobView)
def get_sandbox_job(
    job_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxJobView:
    """Query a unified-scheduler sandbox job (queue/run status)."""
    require_agent_sandbox_permission(context)
    from app.services.sandbox_scheduler import SandboxSchedulerService

    job = SandboxSchedulerService(db, settings).get_job(
        job_id,
        workspace_id=context.workspace_id,
        owner_user_id=context.principal.user_id,
    )
    return SandboxJobView.model_validate(job)


def _agent_task_view(task: Any) -> SandboxAgentTaskView:
    return SandboxAgentTaskView(
        id=task.id,
        task_id=task.task_id,
        plan_id=task.plan_id,
        chat_session_id=task.chat_session_id,
        title=task.title,
        role_key=task.role_key,
        status=task.status,
        status_reason=task.status_reason,
        spec_json=task.spec_json or {},
        latest_job_id=task.latest_job_id,
        attempts=task.attempts_json or [],
        deliverables=task.deliverables_json,
        result_text=task.result_text,
        event_seq=task.event_seq,
        started_at=task.started_at,
        finished_at=task.finished_at,
        created_at=task.created_at,
        updated_at=task.updated_at,
    )


@router.get("/agent-tasks", response_model=SandboxAgentTaskListResponse)
def list_agent_tasks(
    chat_session_id: str | None = Query(default=None),
    plan_id: str | None = Query(default=None),
    status: str | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    db: DB = None,
    context: CurrentWorkspace = None,
    settings: AppSettings = None,
) -> SandboxAgentTaskListResponse:
    """List durable sub-agent tasks for the current workspace (panel snapshot)."""
    require_agent_sandbox_permission(context)
    from sqlalchemy import select

    from app.domain.models import SandboxAgentTask

    conditions = [
        SandboxAgentTask.workspace_id == context.workspace_id,
        SandboxAgentTask.owner_user_id == context.principal.user_id,
    ]
    if chat_session_id:
        conditions.append(SandboxAgentTask.chat_session_id == chat_session_id)
    if plan_id:
        conditions.append(SandboxAgentTask.plan_id == plan_id)
    if status:
        conditions.append(SandboxAgentTask.status == status.upper())
    rows = db.scalars(
        select(SandboxAgentTask)
        .where(*conditions)
        .order_by(SandboxAgentTask.created_at.desc())
        .limit(limit)
    ).all()
    return SandboxAgentTaskListResponse(tasks=[_agent_task_view(t) for t in rows])


@router.get("/agent-tasks/{task_id}", response_model=SandboxAgentTaskView)
def get_agent_task(
    task_id: str,
    db: DB = None,
    context: CurrentWorkspace = None,
    settings: AppSettings = None,
) -> SandboxAgentTaskView:
    """Single durable sub-agent task detail."""
    require_agent_sandbox_permission(context)
    from sqlalchemy import select

    from app.domain.models import SandboxAgentTask

    task = db.scalar(
        select(SandboxAgentTask).where(
            SandboxAgentTask.workspace_id == context.workspace_id,
            SandboxAgentTask.owner_user_id == context.principal.user_id,
            SandboxAgentTask.task_id == task_id,
        )
    )
    if task is None:
        raise AppError(404, "sandbox_agent_task_not_found", "Sub-agent task was not found")
    return _agent_task_view(task)


@router.get("/agent-tasks/{task_id}/events", response_model=list[SandboxAgentTaskEventView])
def list_agent_task_events(
    task_id: str,
    after_seq: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=200),
    db: DB = None,
    context: CurrentWorkspace = None,
    settings: AppSettings = None,
) -> list[SandboxAgentTaskEventView]:
    """Incremental lifecycle events for a sub-agent task (idempotent replay)."""
    require_agent_sandbox_permission(context)
    from sqlalchemy import select

    from app.domain.models import SandboxAgentEvent, SandboxAgentTask

    task = db.scalar(
        select(SandboxAgentTask).where(
            SandboxAgentTask.workspace_id == context.workspace_id,
            SandboxAgentTask.owner_user_id == context.principal.user_id,
            SandboxAgentTask.task_id == task_id,
        )
    )
    if task is None:
        raise AppError(404, "sandbox_agent_task_not_found", "Sub-agent task was not found")
    rows = db.scalars(
        select(SandboxAgentEvent)
        .where(SandboxAgentEvent.task_id == task.id, SandboxAgentEvent.seq > after_seq)
        .order_by(SandboxAgentEvent.seq.asc())
        .limit(limit)
    ).all()
    return [
        SandboxAgentTaskEventView(
            seq=e.seq, event_type=e.event_type, payload=e.payload or {}, created_at=e.created_at
        )
        for e in rows
    ]


@router.post("/agent-tasks/{task_id}/cancel", response_model=SandboxAgentTaskView)
def cancel_agent_task(
    task_id: str,
    db: DB = None,
    context: CurrentWorkspace = None,
    settings: AppSettings = None,
) -> SandboxAgentTaskView:
    """Request cancellation of a queued/running sub-agent task."""
    require_agent_sandbox_permission(context)
    task = db.scalar(select_sandbox_task(db, context, task_id))
    if task is None:
        raise AppError(404, "sandbox_agent_task_not_found", "Sub-agent task was not found")
    service = SandboxAgentWorkspaceService(db, context.workspace_id, context.principal.user_id, settings)
    service.toolkit_subagent_cancel(
        SandboxAgentSubagentCancelRequest(chat_session_id=task.chat_session_id, subagent_id=task_id)
    )
    from app.domain.models import SandboxAgentTask

    task = db.scalar(
        select_sandbox_task(db, context, task_id)
    )
    return _agent_task_view(task)


@router.post("/agent-tasks/{task_id}/execution/{operation}")
def control_agent_session(task_id: str, operation: Literal["pause", "resume", "takeover"],
                          db: DB, context: CurrentWorkspace, settings: AppSettings):
    require_agent_sandbox_permission(context)
    task = db.scalar(select_sandbox_task(db, context, task_id))
    if task is None:
        raise AppError(404, "sandbox_agent_task_not_found", "Task was not found")
    from app.services.managed_agent_session import control_child_session
    return control_child_session(db, settings, task, operation)


@router.post("/agent-tasks/wait", response_model=dict)
def wait_agent_tasks(
    payload: SandboxAgentSubagentWaitRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    """Only durable subagents belong to the sandbox API."""
    require_agent_sandbox_permission(context)
    return agent_service(db, context, settings).toolkit_subagent_wait(payload)


@router.post("/agent-tasks/{task_id}/retry", response_model=SandboxAgentTaskView)
def retry_agent_task(
    task_id: str,
    payload: SandboxAgentTaskRetryRequest,
    db: DB = None,
    context: CurrentWorkspace = None,
    settings: AppSettings = None,
) -> SandboxAgentTaskView:
    """Re-queue a sub-agent task as a new attempt."""
    require_agent_sandbox_permission(context)
    task = db.scalar(select_sandbox_task(db, context, task_id))
    if task is None:
        raise AppError(404, "sandbox_agent_task_not_found", "Sub-agent task was not found")
    if ((payload.chat_session_id is not None and payload.chat_session_id != task.chat_session_id)
            or (payload.subagent_id is not None and payload.subagent_id != task_id)):
        raise AppError(422, "invalid_tool_arguments", "Task identity does not match the request path")
    service = SandboxAgentWorkspaceService(db, context.workspace_id, context.principal.user_id, settings)
    service.toolkit_subagent_retry(
        SandboxAgentSubagentRetryRequest(
            chat_session_id=task.chat_session_id,
            subagent_id=task_id,
            scope=payload.scope,
            note=payload.note,
            prompt_override=payload.prompt_override,
        )
    )
    from app.domain.models import SandboxAgentTask

    task = db.scalar(select_sandbox_task(db, context, task_id))
    return _agent_task_view(task)


def select_sandbox_task(db, context, task_id: str):
    from sqlalchemy import select

    from app.domain.models import SandboxAgentTask

    return (
        select(SandboxAgentTask)
        .where(
            SandboxAgentTask.workspace_id == context.workspace_id,
            SandboxAgentTask.owner_user_id == context.principal.user_id,
            SandboxAgentTask.task_id == task_id,
        )
    )


@router.get("/jobs/{job_id}/stream")
async def stream_sandbox_job(
    job_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
):
    """SSE status stream for a unified-scheduler sandbox job.

    Emits ``sandbox.job.updated`` events whenever the job state changes and a
    final event on terminal states (SUCCEEDED / FAILED / CANCELLED / EXPIRED).
    The stream is scoped to the caller's workspace + user and closes after the
    terminal event.
    """
    require_agent_sandbox_permission(context)
    import asyncio

    from fastapi.responses import StreamingResponse

    from app.core.database import SessionLocal
    from app.services.sandbox_scheduler import SandboxSchedulerService

    TERMINAL = {"SUCCEEDED", "PARTIAL", "FAILED", "TIMED_OUT", "CANCELLED", "EXPIRED", "INTERRUPTED"}
    _JOB_SSE_TYPES = {
        "QUEUED": "queued",
        "STARTING": "starting",
        "RUNNING": "running",
        "SUCCEEDED": "succeeded",
        "PARTIAL": "partial",
        "FAILED": "failed",
        "TIMED_OUT": "timed_out",
        "CANCELLED": "cancelled",
        "EXPIRED": "expired",
        "INTERRUPTED": "interrupted",
    }

    def _load_job():
        with SessionLocal() as session:
            return SandboxSchedulerService(session, settings).get_job(
                job_id,
                workspace_id=context.workspace_id,
                owner_user_id=context.principal.user_id,
            )

    def _event(job) -> str:
        lines = [
            "event: sandbox.job.updated",
            f"id: {job.id}",
            "data: " + json.dumps(
                {
                    "job_id": job.id,
                    "status": _JOB_SSE_TYPES.get(job.status, job.status.casefold()),
                    "reason": job.reason,
                    "kind": job.kind,
                    "attempt": job.attempt,
                    "created_at": job.created_at.isoformat() if job.created_at else None,
                    "started_at": job.started_at.isoformat() if job.started_at else None,
                    "finished_at": job.finished_at.isoformat() if job.finished_at else None,
                    "error_class": job.error_class,
                    "error_message": job.error_message,
                },
                ensure_ascii=False,
            ),
            "",
        ]
        return "\n".join(lines)

    # Validate ownership up-front so 404/403 surfaces immediately.
    initial = _load_job()

    async def event_stream():
        last_key = (initial.status, initial.reason)
        yield _event(initial)
        if initial.status in TERMINAL:
            return
        while True:
            await asyncio.sleep(2)
            try:
                fresh = await asyncio.to_thread(_load_job)
            except AppError:
                # Job disappeared mid-stream: surface a terminal event.
                yield (
                    "event: sandbox.job.updated\n"
                    'data: {"job_id": "%s", "status": "failed", "reason": "job_not_found"}\n\n'
                    % job_id
                )
                return
            key = (fresh.status, fresh.reason)
            if key != last_key:
                last_key = key
                yield _event(fresh)
            if fresh.status in TERMINAL:
                return

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/jobs/{job_id}/cancel", response_model=SandboxJobView)
def cancel_sandbox_job(
    job_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxJobView:
    """Cancel a queued or running sandbox job."""
    require_agent_sandbox_permission(context)
    from app.services.sandbox_scheduler import SandboxSchedulerService

    scheduler = SandboxSchedulerService(db, settings)
    job = scheduler.get_job(
        job_id,
        workspace_id=context.workspace_id,
        owner_user_id=context.principal.user_id,
    )
    job = scheduler.cancel_job(job)
    return SandboxJobView.model_validate(job)


@router.post("/agent/environment")
def get_agent_environment(
    payload: SandboxAgentEnvironmentRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    require_agent_sandbox_permission(context)
    return agent_service(db, context, settings).environment_info(payload)


@router.post("/agent/files/publish-image")
def publish_agent_image(
    payload: SandboxAgentImagePublishRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict:
    require_agent_sandbox_permission(context)
    return agent_service(db, context, settings).publish_image(payload)


@router.post("/agent/files/write", response_model=SandboxAgentFileView)
def write_agent_file(
    payload: SandboxAgentFileWriteRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxAgentFileView:
    require_agent_sandbox_permission(context)
    return SandboxAgentFileView.model_validate(
        agent_service(db, context, settings).write_file(payload)
    )


@router.post("/agent/files/append", response_model=SandboxAgentFileView)
def append_agent_file(
    payload: SandboxAgentFileAppendRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxAgentFileView:
    require_agent_sandbox_permission(context)
    return SandboxAgentFileView.model_validate(
        agent_service(db, context, settings).append_file(payload)
    )


@router.post("/agent/files/edit", response_model=SandboxAgentFileView)
def edit_agent_file(
    payload: SandboxAgentFileEditRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxAgentFileView:
    require_agent_sandbox_permission(context)
    return SandboxAgentFileView.model_validate(
        agent_service(db, context, settings).edit_file(payload)
    )


@router.post("/agent/files/read", response_model=SandboxAgentFileView)
def read_agent_file(
    payload: SandboxAgentFileReadRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxAgentFileView:
    require_agent_sandbox_permission(context)
    return SandboxAgentFileView.model_validate(
        agent_service(db, context, settings).read_file(payload)
    )


@router.post("/agent/files/list", response_model=SandboxAgentFileView)
def list_agent_files(
    payload: SandboxAgentFileListRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxAgentFileView:
    require_agent_sandbox_permission(context)
    return SandboxAgentFileView.model_validate(
        agent_service(db, context, settings).list_files(payload)
    )


@router.post("/agent/files/grep", response_model=SandboxAgentFileGrepView)
def grep_agent_files(
    payload: SandboxAgentFileGrepRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxAgentFileGrepView:
    require_agent_sandbox_permission(context)
    return SandboxAgentFileGrepView.model_validate(
        agent_service(db, context, settings).grep_files(payload)
    )


@router.post("/agent/files/delete", response_model=SandboxAgentFileView)
def delete_agent_file(
    payload: SandboxAgentFileDeleteRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxAgentFileView:
    require_agent_sandbox_permission(context)
    return SandboxAgentFileView.model_validate(
        agent_service(db, context, settings).delete_file(payload)
    )


@router.get("/sessions", response_model=list[SandboxSessionView])
def list_sessions(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    chat_session_id: Annotated[str | None, Query(max_length=36)] = None,
) -> list[SandboxSessionView]:
    include_all = context.principal.is_system_admin
    return [
        SandboxSessionView.model_validate(item)
        for item in service(db, context, settings).list_sessions(
            chat_session_id, include_all=include_all, include_cleaned=False
        )
    ]


@router.get("/sessions/{sandbox_session_id}", response_model=SandboxSessionView)
def get_session(
    sandbox_session_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings
) -> SandboxSessionView:
    return SandboxSessionView.model_validate(
        service(db, context, settings).get_session(
            sandbox_session_id, include_all=context.principal.is_system_admin
        )
    )


@router.post("/tasks", response_model=SandboxTaskView, status_code=status.HTTP_201_CREATED)
def create_task(
    payload: SandboxTaskCreateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    idempotency_key: Annotated[
        str | None, Header(alias="Idempotency-Key", min_length=1, max_length=128)
    ] = None,
) -> SandboxTaskView:
    return SandboxTaskView.model_validate(
        service(db, context, settings).create_task(
            payload, idempotency_key=idempotency_key
        )
    )


@router.get("/tasks", response_model=list[SandboxTaskView])
def list_tasks(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    chat_session_id: Annotated[str | None, Query(max_length=36)] = None,
) -> list[SandboxTaskView]:
    """List the current user's persisted sandbox task history in this workspace."""
    return [
        SandboxTaskView.model_validate(item)
        for item in service(db, context, settings).list_tasks(chat_session_id)
    ]


@router.get("/tasks/{task_id}", response_model=SandboxTaskView)
def get_task(
    task_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings
) -> SandboxTaskView:
    return SandboxTaskView.model_validate(service(db, context, settings).get_task(task_id))


@router.get("/tasks/{task_id}/executions", response_model=list[SandboxExecutionView])
def list_executions(
    task_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings
) -> list[SandboxExecutionView]:
    return [
        SandboxExecutionView.model_validate(item)
        for item in service(db, context, settings).executions(task_id)
    ]


@router.post("/tasks/{task_id}/cancel", response_model=SandboxTaskView)
def cancel_task(
    task_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings
) -> SandboxTaskView:
    return SandboxTaskView.model_validate(service(db, context, settings).cancel(task_id))


@router.post("/sessions/{sandbox_session_id}/cleanup", response_model=SandboxSessionView)
def cleanup_session(
    sandbox_session_id: str, db: DB, context: CurrentWorkspace, settings: AppSettings
) -> SandboxSessionView:
    return SandboxSessionView.model_validate(
        service(db, context, settings).cleanup(
            sandbox_session_id, include_all=context.principal.is_system_admin
        )
    )


@router.post("/sessions/cleanup-all")
def cleanup_all_sessions(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict[str, int]:
    """Best-effort cleanup of all visible sandbox sessions for the caller/workspace."""
    svc = service(db, context, settings)
    include_all = context.principal.is_system_admin
    sessions = svc.list_sessions(None, include_all=include_all, include_cleaned=False)
    cleaned_count = 0
    failed_count = 0
    for item in sessions[:100]:
        if item.cleanup_status == "cleaned" or item.status == "deleted":
            continue
        try:
            svc.cleanup(item.id, include_all=include_all)
            cleaned_count += 1
        except Exception:  # noqa: BLE001 - continue cleaning remaining sessions
            db.rollback()
            failed_count += 1
    remaining_count = max(
        0,
        len([s for s in sessions[100:] if s.cleanup_status != "cleaned" and s.status != "deleted"]),
    )
    return {
        "cleaned_count": cleaned_count,
        "failed_count": failed_count,
        "remaining_count": remaining_count,
    }


@router.get("/pool/summary")
def get_sandbox_pool_summary(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict[str, Any]:
    """Return active sandbox instances and queued/running job counts for observability."""
    from sqlalchemy import func, select
    from app.domain.models import SandboxInstance, SandboxJob

    include_all = context.principal.is_system_admin
    instance_stmt = select(SandboxInstance).where(
        SandboxInstance.workspace_id == context.workspace_id,
        SandboxInstance.state != "DESTROYED",
    )
    if not include_all:
        instance_stmt = instance_stmt.where(
            SandboxInstance.owner_user_id == context.principal.user_id
        )
    instances = list(db.scalars(instance_stmt).all())

    job_base = [SandboxJob.workspace_id == context.workspace_id]
    if not include_all:
        job_base.append(SandboxJob.owner_user_id == context.principal.user_id)
    queued_jobs = int(
        db.scalar(
            select(func.count(SandboxJob.id)).where(
                *job_base, SandboxJob.status == "QUEUED"
            )
        )
        or 0
    )
    running_jobs = int(
        db.scalar(
            select(func.count(SandboxJob.id)).where(
                *job_base, SandboxJob.status.in_(("STARTING", "RUNNING"))
            )
        )
        or 0
    )
    capacity = None
    if include_all and settings.sandbox_enabled and settings.deployment_profile != 'personal_desktop':
        from app.providers.sandbox_registry import get_sandbox_backend_registry
        from app.providers.remote.sandbox import SandboxBackendUnavailable
        if settings.sandbox_backend == 'sandboxd':
            try:
                capacity = dict(get_sandbox_backend_registry().default(settings).host_capacity_snapshot())
            except SandboxBackendUnavailable:
                capacity = {'available': False}
    return {
        'capacity': {k: v for k, v in capacity.items() if k != 'memory_by_sandbox'} if capacity else None,
        'suspended_instances': sum(item.state == 'SUSPENDED' for item in instances),
        "queued_jobs": queued_jobs,
        "running_jobs": running_jobs,
        "active_instances": sum(item.state in ('PROVISIONING', 'BUSY', 'READY', 'SATURATED', 'SUSPENDING')
                                for item in instances),
        "instances": [
            {
                "id": item.id,
                "owner_user_id": item.owner_user_id,
                "state": item.state,
                "runtime_profile": item.runtime_profile,
                'memory_usage_bytes': (capacity or {}).get('memory_by_sandbox', {}).get(item.backend_resource_ref),
                'rapid_resumes': (item.observed_metrics or {}).get('rebounds', 0),
                'last_resume_ms': (item.observed_metrics or {}).get('resume_ms'),
                'cpu_request': (item.resource_envelope or {}).get('cpu_request'),
                'memory_limit_bytes': (item.resource_envelope or {}).get('memory_bytes'),
                "active_executions": int(item.active_executions or 0),
                "max_parallel_execs": int(item.max_parallel_execs or 1),
                "idle_since": item.idle_since.isoformat() if item.idle_since else None,
                "expires_at": item.expires_at.isoformat() if item.expires_at else None,
            }
            for item in instances
        ],
    }


@router.post("/pool/instances/{instance_id}/destroy")
def destroy_sandbox_pool_instance(
    instance_id: str,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> dict[str, str]:
    """Manually destroy an idle/error shared sandbox instance."""
    from sqlalchemy import func, select, update
    from app.domain.models import SandboxInstance, SandboxReservation, SandboxSession
    from app.providers.ports.sandbox import SandboxSessionHandle
    from app.providers.remote.sandbox import SandboxBackendError
    from app.providers.sandbox_registry import get_sandbox_backend_registry

    instance = db.get(SandboxInstance, instance_id)
    if instance is None or instance.workspace_id != context.workspace_id:
        raise AppError(404, "sandbox_instance_not_found", "Sandbox instance not found")
    if not context.principal.is_system_admin and instance.owner_user_id != context.principal.user_id:
        raise AppError(403, "forbidden", "Cannot destroy another user's sandbox instance")
    if instance.state == "DESTROYED":
        return {"id": instance.id, "state": "DESTROYED"}
    if int(instance.active_executions or 0) > 0:
        raise AppError(409, "sandbox_instance_busy", "Sandbox instance still has active executions")
    held = int(
        db.scalar(
            select(func.count(SandboxReservation.id)).where(
                SandboxReservation.instance_id == instance.id,
                SandboxReservation.status == "HELD",
            )
        )
        or 0
    )
    if held > 0:
        raise AppError(409, "sandbox_instance_busy", "Sandbox instance is reserved by a queued job")

    if instance.state in ('PROVISIONING', 'SUSPENDING'):
        raise AppError(409, 'sandbox_instance_busy', 'Sandbox lifecycle transition in progress')
    claimed = db.execute(update(SandboxInstance).where(SandboxInstance.id == instance.id,
        SandboxInstance.state == instance.state, SandboxInstance.active_executions == 0,
        ~select(SandboxReservation.id).where(SandboxReservation.instance_id == instance.id,
            SandboxReservation.status == 'HELD').exists()).values(state='DESTROYING'))
    if not claimed.rowcount:
        db.rollback()
        raise AppError(409, 'sandbox_instance_busy', 'Sandbox is in use')
    db.commit()
    if instance.backend_resource_ref:
        try:
            backend = get_sandbox_backend_registry().for_backend_id(
                instance.backend_id, settings, instance.runtime_profile
            )
            backend.delete(SandboxSessionHandle(instance.id, instance.backend_resource_ref))
        except SandboxBackendError as exc:
            instance.state = 'ERROR'
            instance.cleanup_status = "cleanup_blocked"
            instance.cleanup_error_class = type(exc).__name__
            db.commit()
            raise AppError(502, "sandbox_cleanup_failed", "Failed to destroy sandbox container") from exc

    destroyed_ref = instance.backend_resource_ref
    instance.backend_resource_ref = None
    instance.state = "DESTROYED"
    instance.cleanup_status = "cleaned"
    instance.cleanup_error_class = None
    if destroyed_ref:
        db.execute(
            update(SandboxSession)
            .where(
                SandboxSession.backend_session_ref == destroyed_ref,
                SandboxSession.status != "deleted",
            )
            .values(backend_session_ref=None, lifecycle_state="WARM_IDLE")
        )
    db.commit()
    return {"id": instance.id, "state": "DESTROYED"}


@router.get(
    "/workspace/entries",
    response_model=SessionWorkspaceListResponse,
)
def list_workspace_entries(
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
    chat_session_id: Annotated[str, Query(min_length=1, max_length=36)],
) -> SessionWorkspaceListResponse:
    require_agent_sandbox_permission(context)
    entries = agent_service(db, context, settings).list_workspace_entries(chat_session_id)
    return SessionWorkspaceListResponse(
        chat_session_id=chat_session_id,
        entries=[SessionWorkspaceEntryView.model_validate(item) for item in entries],
    )


@router.post("/workspace/web-app/validate", response_model=SandboxWebAppValidationView)
def validate_web_app(
    payload: SandboxWebAppValidateRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxWebAppValidationView:
    require_agent_sandbox_permission(context)
    from app.services.subapp_bundles import SubAppBundleService

    result = SubAppBundleService(
        db, context.workspace_id, context.principal.user_id, settings
    ).validate(
        chat_session_id=payload.chat_session_id,
        sandbox_session_id=payload.sandbox_session_id,
        output_root=payload.output_root,
        entry_path=payload.entry_path,
    )
    return SandboxWebAppValidationView.model_validate(result)


@router.post("/workspace/web-app/publish", response_model=SandboxWebAppPublishView)
def publish_web_app(
    payload: SandboxWebAppPublishRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SandboxWebAppPublishView:
    require_agent_sandbox_permission(context)
    from app.services.subapp_bundles import SubAppBundleService

    result = SubAppBundleService(
        db, context.workspace_id, context.principal.user_id, settings
    ).publish(
        validation_id=payload.validation_id,
        chat_session_id=payload.chat_session_id,
        sandbox_session_id=payload.sandbox_session_id,
        title=payload.title,
        preferred_height=payload.preferred_height,
        interaction_contract=payload.interaction_contract,
    )
    return SandboxWebAppPublishView.model_validate(result)


@router.post(
    "/workspace/publish",
    response_model=SessionWorkspacePublishResponse,
)
def publish_workspace_file(
    payload: SessionWorkspacePublishRequest,
    db: DB,
    context: CurrentWorkspace,
    settings: AppSettings,
) -> SessionWorkspacePublishResponse:
    require_agent_sandbox_permission(context)
    result = agent_service(db, context, settings).publish_workspace_file(
        chat_session_id=payload.chat_session_id,
        path=payload.path,
        content=payload.content,
        title=payload.title,
        sandbox_session_id=payload.sandbox_session_id,
    )
    return SessionWorkspacePublishResponse.model_validate(result)


@router.get(
    "/authorizations",
    response_model=list[SandboxDestructiveGrantView],
)
def list_destructive_grants(
    db: DB,
    context: CurrentWorkspace,
    chat_session_id: Annotated[str, Query(min_length=1, max_length=36)],
) -> list[SandboxDestructiveGrantView]:
    authz = SandboxAuthorizationService(db, context.workspace_id, context.principal.user_id)
    grants = authz.list_grants(chat_session_id)
    return [
        SandboxDestructiveGrantView(
            id=item.id,
            chat_session_id=item.chat_session_id,
            sandbox_session_id=item.sandbox_session_id,
            action=item.action,
            path_prefix=item.path_prefix,
            status=item.status,
            granted_by=item.granted_by,
            expires_at=item.expires_at,
            reason=item.reason,
            created_at=item.created_at,
        )
        for item in grants
    ]


@router.post(
    "/authorizations",
    response_model=SandboxDestructiveGrantView,
    status_code=status.HTTP_201_CREATED,
)
def create_destructive_grant(
    payload: SandboxDestructiveGrantRequest,
    db: DB,
    context: CurrentWorkspace,
) -> SandboxDestructiveGrantView:
    # Any workspace writer may authorize session-local destructive actions.
    context.require_permission("workspace.write")
    authz = SandboxAuthorizationService(db, context.workspace_id, context.principal.user_id)
    grant = authz.grant(
        chat_session_id=payload.chat_session_id,
        path_prefix=payload.path_prefix,
        action=payload.action,
        sandbox_session_id=payload.sandbox_session_id,
        command_intent_digest=payload.command_intent_digest,
        ttl_seconds=payload.ttl_seconds,
        reason=payload.reason,
    )
    return SandboxDestructiveGrantView(
        id=grant.id,
        chat_session_id=grant.chat_session_id,
        sandbox_session_id=grant.sandbox_session_id,
        action=grant.action,
        path_prefix=grant.path_prefix,
        status=grant.status,
        granted_by=grant.granted_by,
        expires_at=grant.expires_at,
        reason=grant.reason,
        created_at=grant.created_at,
    )


@router.post(
    "/authorizations/{grant_id}/revoke",
    response_model=SandboxDestructiveGrantView,
)
def revoke_destructive_grant(
    grant_id: str,
    db: DB,
    context: CurrentWorkspace,
) -> SandboxDestructiveGrantView:
    context.require_permission("workspace.write")
    authz = SandboxAuthorizationService(db, context.workspace_id, context.principal.user_id)
    grant = authz.revoke(grant_id)
    return SandboxDestructiveGrantView(
        id=grant.id,
        chat_session_id=grant.chat_session_id,
        sandbox_session_id=grant.sandbox_session_id,
        action=grant.action,
        path_prefix=grant.path_prefix,
        status=grant.status,
        granted_by=grant.granted_by,
        expires_at=grant.expires_at,
        reason=grant.reason,
        created_at=grant.created_at,
    )
