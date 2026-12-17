from __future__ import annotations

from fastapi import APIRouter, Response

from app.api.deps import AppSettings, DB
from app.services import project_files
from app.core.admin_setup import admin_setup_complete

router = APIRouter(tags=["deployment"])


@router.get("/deployment/profile")
def deployment_profile(settings: AppSettings, db: DB, response: Response) -> dict:
    """公开的部署能力标志（无鉴权，登录页即可读取）。

    前端据此隐藏/显示能力入口（如注册开关）。
    不要在这里暴露密钥或内部细节。
    """
    response.headers["Cache-Control"] = "no-store"
    setup_required = not admin_setup_complete(db)
    return {
        "project_file_management": project_files.available(settings),
        "deployment_profile": settings.deployment_profile,
        "single_user": False,
        "registration_enabled": True,
        "demo_login_enabled": settings.demo_login_enabled,
        "sandbox_enabled": settings.sandbox_enabled,
        "admin_setup_required": setup_required,
    }
