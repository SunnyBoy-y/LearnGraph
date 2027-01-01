"""Shared API-test fixtures used by the checked-in backend test suite.

- 强制 environment 密钥提供方（避免写入用户 OS keyring）
- 关闭全部后台调度器/队列（测试确定性）
- 提供 TestClient、注册用户、StubModelProvider（不调用真实模型）
"""
from __future__ import annotations

import os

# ---- 必须在 import app 之前设置 ----
os.environ.setdefault("LEARNGRAPH_SECRET_PROVIDER", "environment")
os.environ.setdefault("LEARNGRAPH_MASTER_KEY", "api-tests-master-key-v1")
# 关闭后台任务，保证测试确定性
os.environ.setdefault("LEARNGRAPH_DURABLE_QUEUE_ENABLED", "false")
os.environ.setdefault("LEARNGRAPH_MASTERY_EMBEDDED_SCHEDULER_ENABLED", "false")
os.environ.setdefault("LEARNGRAPH_MEMORY_RETENTION_SCHEDULER_ENABLED", "false")
os.environ.setdefault("LEARNGRAPH_MEMORY_EXTRACTION_SCHEDULER_ENABLED", "false")
os.environ.setdefault("LEARNGRAPH_SANDBOX_CLEANUP_SCHEDULER_ENABLED", "false")
os.environ.setdefault("LEARNGRAPH_SANDBOX_EXECUTION_SCHEDULER_ENABLED", "false")
os.environ.setdefault("LEARNGRAPH_MCP_STDIO_CLEANUP_SCHEDULER_ENABLED", "false")
os.environ.setdefault("LEARNGRAPH_MEMORY_OUTBOX_WORKER_ENABLED", "false")
os.environ.setdefault("LEARNGRAPH_SANDBOX_ENABLED", "false")
# 认证限流（S1-3 已在工作树落地）：测试大量注册，调高阈值避免误伤
os.environ.setdefault("LEARNGRAPH_AUTH_RATE_LIMIT_MAX", "100000")
os.environ.setdefault("LEARNGRAPH_AUTH_RATE_LIMIT_WINDOW_SECONDS", "3600")

import pytest
from fastapi.testclient import TestClient


from model_stub import StubModelProvider


@pytest.fixture(scope="session")
def client():
    """TestClient + lifespan（初始化临时库）。"""
    from app.main import app

    with TestClient(app) as c:
        if c.get("/api/v1/deployment/profile").json()["admin_setup_required"]:
            response = c.post("/api/v1/auth/register", json={
                "username": "api-fixture-admin", "display_name": "Fixture Admin",
                "password": "ApiFixture@Pass2026!",
            })
            assert response.status_code == 201, response.text
        yield c


@pytest.fixture()
def register_user(client):
    """注册一个全新用户，返回 (token, workspace_id, username, password)。"""

    def _register(prefix="api"):
        import time

        username = f"{prefix}_{int(time.time() * 1000)}"
        password = "ApiTest@Pass2026!x"
        resp = client.post(
            "/api/v1/auth/register",
            json={
                "username": username,
                "display_name": f"{prefix} user",
                "password": password,
            },
        )
        assert resp.status_code == 201, resp.text
        body = resp.json()
        token = body["access_token"]
        workspaces = client.get(
            "/api/v1/workspaces", headers={"Authorization": f"Bearer {token}"}
        )
        ws = workspaces.json()[0]["id"]
        return token, ws, username, password

    return _register


@pytest.fixture()
def auth_headers():
    def _headers(token, ws=None):
        h = {"Authorization": f"Bearer {token}"}
        if ws is not None:
            h["X-Workspace-ID"] = ws
        return h

    return _headers


@pytest.fixture()
def legacy_shared_workspace(client, register_user, auth_headers):
    """Simulate existing shared data without reintroducing organization management."""
    from sqlalchemy import select
    from app.core.database import SessionLocal
    from app.domain.models import Membership, Organization, Permission, Role, RolePermission, Workspace, new_id

    token_a, personal, *_ = register_user("legacy-owner")
    token_b, *_ = register_user("legacy-member")
    owner, member = [client.get("/api/v1/auth/me", headers=auth_headers(t)).json() for t in (token_a, token_b)]
    tenant = owner["tenant_id"]
    assert tenant == member["tenant_id"]
    shared_id, org_id = new_id(), new_id()
    with SessionLocal() as db:
        db.add(Organization(id=org_id, tenant_id=tenant, owner_user_id=owner["id"], name=f"Legacy {org_id}"))
        db.flush()
        db.add(Workspace(id=shared_id, tenant_id=tenant, owner_user_id=owner["id"],
                         name="Shared", workspace_kind="organization", organization_id=org_id))
        roles = {}
        for name, keys in {"Member": ["workspace.read", "workspace.write"], "Viewer": ["workspace.read"]}.items():
            role = Role(tenant_id=tenant, organization_id=org_id, name=name, is_system=True)
            db.add(role)
            db.flush()
            roles[name] = role.id
            for key in keys:
                permission_id = db.scalars(select(Permission.id).where(Permission.key == key)).one()
                db.add(RolePermission(role_id=role.id, permission_id=permission_id))
        db.add(Membership(tenant_id=tenant, organization_id=org_id, user_id=member["id"],
                          role_id=roles["Member"], status="active"))
        db.commit()
    return shared_id, token_a, token_b, personal, roles


@pytest.fixture()
def stub_chat_service(monkeypatch):
    """把 chat 路由的 service 工厂替换为注入 StubModelProvider 的实现。"""
    from app.api.routers import chat as chat_router
    from app.services.chat import ChatService

    def factory(
        db,
        context,
        settings,
        model_id=None,
        provider_id=None,
        thinking_mode=None,
        search_route=None,
        *,
        agent_mode=True,
        prefer_fast=False,
        purpose="turn",
    ):
        return ChatService(
            db,
            context.workspace_id,
            context.principal.user_id,
            StubModelProvider(),
            settings=settings,
        )

    monkeypatch.setattr(chat_router, "service", factory)
    return factory


@pytest.fixture()
def stub_goal_service(monkeypatch):
    """把 goals 路由的 service/service_with_model 替换为注入 StubModelProvider。"""
    from app.api.routers import goals as goals_router
    from app.services.goals import GoalService

    def factory(db, context, settings, **kwargs):
        return GoalService(
            db,
            context.workspace_id,
            context.principal.user_id,
            StubModelProvider(),
        )

    monkeypatch.setattr(goals_router, "service", factory)
    monkeypatch.setattr(goals_router, "service_with_model", factory)
    return factory
