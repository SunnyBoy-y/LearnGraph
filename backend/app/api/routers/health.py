from __future__ import annotations

import os

from fastapi import APIRouter, Query
from sqlalchemy import select, text

from app.api.deps import DB, AppSettings, CurrentWorkspace
from app.core.admission import snapshot_admission_metrics
from app.core.config import running_in_container
from app.domain.models import ProviderConfig
from app.domain.schemas.common import HealthResponse
from app.services.task_reliability import durable_worker_health, task_execution_metrics


router = APIRouter(tags=["health"])


@router.get("/version")
def app_version(settings: AppSettings) -> dict[str, str]:
    """Release identity is available even when the database/updater is offline."""
    from app.services.desktop_shell import is_native_host
    mode = 'desktop' if is_native_host(settings) else ('docker' if running_in_container() else 'source')
    return {"version": settings.app_version, "runtime_mode": mode}


@router.get("/livez")
async def livez() -> dict[str, str | int]:
    """Process/event-loop liveness probe with no database dependencies.

    The development supervisor must not kill active Agent runs merely because
    SQLite readiness or the sync worker pool is temporarily busy.
    """

    return {
        "status": "ok",
        "service": "learngraph-backend",
        "pid": os.getpid(),
    }


@router.get("/health", response_model=HealthResponse)
def health(db: DB, settings: AppSettings) -> HealthResponse:
    """健康检查。

    无需认证或工作区 Header。返回服务状态、数据库类型、API 版本，以及是否存在已启用的远程能力。
    `status=ok` 只表示应用和当前主库可连接，不代表所有外部 Provider 都可用。
    """
    db.execute(text("SELECT 1"))
    remote_enabled = db.scalar(
        select(ProviderConfig.id)
        .where(
            ProviderConfig.enabled.is_(True),
            ProviderConfig.remote_capability.is_(True),
        )
        .limit(1)
    )
    return HealthResponse(
        status="ok",
        service="learngraph-backend",
        version=settings.app_version,
        database=db.connection().dialect.name,
        remote_capabilities_enabled=remote_enabled is not None,
        agent_stream_admission=snapshot_admission_metrics(),
        durable_queue=durable_worker_health(db, settings),
    )


@router.get("/task-reliability", tags=["management"])
def task_reliability(db: DB, context: CurrentWorkspace, days: int = Query(7, ge=1, le=30)) -> dict:
    """Aggregate execution signals for the caller's workspace."""
    context.require_permission("workspace.manage")
    return task_execution_metrics(db, context.workspace_id, days)
