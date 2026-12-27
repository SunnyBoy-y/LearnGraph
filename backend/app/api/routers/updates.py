from __future__ import annotations

from typing import Literal

import httpx
from fastapi import APIRouter
from starlette.concurrency import run_in_threadpool

from app.core.config import running_in_container
from app.services.github_releases import docker_status
from pydantic import BaseModel, ConfigDict, Field, StrictBool, model_validator

from app.api.deps import AppSettings, SystemAdminContext
from app.core.errors import AppError
from app.services.desktop_shell import is_native_host

router = APIRouter(prefix="/updates", tags=["updates"])


def _update_lease(settings):
    from app.core.database_routing import OperationLease, read_json, state_root
    root = state_root(settings)
    try:
        lease = OperationLease(root)
    except BlockingIOError as exc:
        raise AppError(409, "database_update_interlock", "主业务库迁移正在执行，不能同时更新服务") from exc
    try:
        from app.services.database_maintenance import migration_blocks_update
        if migration_blocks_update(settings):
            raise AppError(409, "database_update_interlock", "请在「存储与数据迁移」中完成或取消主业务库迁移后再更新")
        pending = read_json(root / "site-restore.json")
        if pending and pending.get("state") not in {"COMPLETED", "ROLLED_BACK"}:
            raise AppError(409, "database_update_interlock", "请先完成全站恢复")
    except BaseException:
        lease.close()
        raise
    return lease


class UpdateJobRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    request_id: str = Field(pattern=r"^[A-Za-z0-9-]{16,64}$")
    version: str | None = Field(default=None, pattern=r"^v?(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?$")
    source_revision: str | None = Field(default=None, pattern=r"^[0-9a-f]{40}$")
    backup_before_update: StrictBool = False
    rollback_id: str | None = Field(default=None, pattern=r"^[a-f0-9]{24}$")

    @model_validator(mode="after")
    def one_target(self):
        if bool(self.version) == bool(self.rollback_id):
            raise ValueError("Choose one version or rollback_id")
        if self.rollback_id and self.source_revision is not None:
            raise ValueError("Rollback requires a retained image")
        return self


class UpdatePolicy(BaseModel):
    model_config = ConfigDict(extra="forbid")
    auto_install: StrictBool | None = None
    service_enabled: StrictBool | None = None

    @model_validator(mode="after")
    def at_least_one(self):
        if self.auto_install is None and self.service_enabled is None:
            raise ValueError("Choose auto_install or service_enabled")
        return self


async def call_agent(settings, method: Literal["GET", "POST"], path: str, body=None):
    if is_native_host(settings):
        raise AppError(409, 'desktop_update_manual', '桌面更新使用本机安装包，不调用服务器更新器')
    if not settings.update_agent_url or not settings.update_agent_token_file:
        raise AppError(503, "updater_disabled", "尚未安装独立更新器，请按部署文档完成一次性配置")
    try:
        token = settings.update_agent_token_file.read_text(encoding="ascii").strip()
        if len(token) < 32:
            raise OSError("Invalid token")
        async with httpx.AsyncClient(timeout=40, trust_env=False) as client:
            response = await client.request(method, settings.update_agent_url.rstrip("/") + path,
                                            headers={"Authorization": f"Bearer {token}"}, json=body)
        data = response.json()
    except (OSError, UnicodeError, ValueError, httpx.HTTPError) as exc:
        raise AppError(503, "updater_unavailable", "无法连接独立更新器，服务重启期间会自动重连") from exc
    if response.status_code >= 400:
        message = data.get("error") if isinstance(data, dict) else None
        raise AppError(response.status_code, "updater_error", message if isinstance(message, str) else "更新器请求失败")
    return data


@router.get("/status")
async def status(context: SystemAdminContext, settings: AppSettings):
    if is_native_host(settings):
        from app.services import desktop_updates
        return await run_in_threadpool(desktop_updates.status, context, settings)
    if not settings.update_agent_url:
        if running_in_container():
            return await run_in_threadpool(docker_status, settings.app_version)
        return {"enabled": False, "current": {"version": settings.app_version},
                "message": "尚未安装独立更新器，请参阅 README 的应用内版本更新说明"}
    return await call_agent(settings, "GET", "/v1/status")


@router.post("/check")
async def check(context: SystemAdminContext, settings: AppSettings):
    if is_native_host(settings):
        from app.services import desktop_updates
        return await run_in_threadpool(desktop_updates.status, context, settings, check=True)
    if not settings.update_agent_url and running_in_container():
        return await run_in_threadpool(docker_status, settings.app_version, check=True)
    return await call_agent(settings, "POST", "/v1/check", {})


class DesktopUpdatePolicy(BaseModel):
    model_config = ConfigDict(extra='forbid')
    channel: Literal['stable', 'prerelease']
    auto_check: bool = Field(strict=True)


@router.post('/desktop-policy')
def desktop_policy(payload: DesktopUpdatePolicy, context: SystemAdminContext, settings: AppSettings):
    from app.services import desktop_updates
    return desktop_updates.set_policy(context, settings, payload.channel, payload.auto_check)


class DesktopUpdateAction(BaseModel):
    model_config = ConfigDict(extra='forbid')
    operation: Literal['download', 'install', 'cancel']
    version: str = Field(max_length=128)


@router.post('/desktop-action')
def desktop_action(payload: DesktopUpdateAction, context: SystemAdminContext, settings: AppSettings):
    from app.services import desktop_updates
    lease = _update_lease(settings) if payload.operation == 'install' else None
    try:
        return desktop_updates.action(context, settings, payload.version, payload.operation)
    finally:
        if lease:
            lease.close()


@router.post("/jobs", status_code=202)
async def create_job(payload: UpdateJobRequest, context: SystemAdminContext, settings: AppSettings):
    if is_native_host(settings):
        raise AppError(409, 'desktop_update_manual', '请下载本机安装包，桌面端不会执行容器更新任务')
    lease = _update_lease(settings)
    try:
        body = payload.model_dump(exclude_defaults=True)
        # Older agents default to a full backup. Always forward the chosen
        # boolean, including the new false default, across version boundaries.
        body["backup_before_update"] = payload.backup_before_update
        return await call_agent(settings, "POST", "/v1/jobs", body)
    finally:
        lease.close()


@router.post("/policy")
async def policy(payload: UpdatePolicy, context: SystemAdminContext, settings: AppSettings):
    if is_native_host(settings):
        raise AppError(409, 'desktop_update_manual', '请使用桌面更新通道设置')
    lease = _update_lease(settings) if payload.auto_install else None
    try:
        return await call_agent(settings, "POST", "/v1/policy", payload.model_dump(exclude_none=True))
    finally:
        if lease:
            lease.close()
