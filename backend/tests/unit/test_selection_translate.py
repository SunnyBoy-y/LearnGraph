from __future__ import annotations

import json
from types import SimpleNamespace

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app.api.deps import WorkspaceContext, workspace_context
from app.api.routers import chat as chat_router
from app.core.config import Settings, get_settings
from app.core.database import Base, get_db
from app.core.security import Principal
from app.domain import models as m
from app.providers.model_options import resolve_model_call_options
from app.providers.remote.openai import OpenAICompatibleChatProvider
from app.services.chat import ChatService


def test_translate_selection_endpoint(monkeypatch):
    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)

    with Session(engine, expire_on_commit=False) as db:
        workspace = m.Workspace(
            id="ws",
            tenant_id="tenant",
            owner_user_id="alice",
            name="test",
        )
        db.add(workspace)
        db.commit()

        principal = Principal(
            user_id="alice",
            username="alice",
            tenant_id="tenant",
            session_id="auth",
            display_name="Test",
            is_system_admin=False,
            must_change_password=False,
        )
        context = WorkspaceContext(
            principal=principal,
            workspace=workspace,
            permissions=frozenset({"workspace.read", "workspace.write"}),
        )
        settings = Settings(memory_read_mode="legacy")

        upstream_requests = []

        def translate_upstream(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.content)
            upstream_requests.append(body)
            if body.get("reasoning_effort") != "medium":
                return httpx.Response(400, json={"error": "This route requires reasoning"})
            return httpx.Response(200, text=(
                'data: {"choices":[{"delta":{"content":"瓶颈"},"finish_reason":"stop"}]}\n\n'
                'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":4}}\n\n'
                'data: [DONE]\n\n'
            ))

        class StubBilling:
            recorded = []

            def record_usage(self, quote, **kwargs):
                self.recorded.append((quote, kwargs))

        billing = StubBilling()
        selected = {}

        def build_service(db, context, settings, **kwargs):
            selected.update(kwargs)
            provider = OpenAICompatibleChatProvider(
                provider_id=kwargs["provider_id"],
                model_id=kwargs["model_id"],
                base_url="https://model.example/v1",
                api_key="test",
                transport=httpx.MockTransport(translate_upstream),
                call_options=resolve_model_call_options(
                    {"reasoning_efforts": ["medium"]},
                    kwargs["model_id"],
                    thinking_mode=kwargs["thinking_mode"],
                    search_route=kwargs["search_route"],
                    prefer_fast=kwargs["prefer_fast"],
                ),
            )
            service = ChatService(db, "ws", "alice", provider, tenant_id="tenant", settings=settings)
            service.billing = billing
            monkeypatch.setattr(
                service,
                "_preflight_model_call",
                lambda *a, **kw: SimpleNamespace(feature="chat_selection_translate"),
            )
            return service

        monkeypatch.setattr(chat_router, "service", build_service)

        app = FastAPI()
        app.include_router(chat_router.router)
        app.dependency_overrides[get_db] = lambda: db
        app.dependency_overrides[workspace_context] = lambda: context
        app.dependency_overrides[get_settings] = lambda: settings

        client = TestClient(app)
        resp = client.post(
            "/sessions/translate-selection",
            json={
                "text": "bottleneck",
                "prefix": "vocabulary is the biggest ",
                "suffix": ": if you don't recognize",
                "provider_id": "stub-provider",
                "model_id": "stub-model",
                "thinking_mode": "medium",
            },
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["translated_text"] == "瓶颈"
        assert data["provider_id"] == "stub-provider"
        assert data["model_id"] == "stub-model"
        assert selected == {
            "provider_id": "stub-provider",
            "model_id": "stub-model",
            "thinking_mode": "medium",
            "prefer_fast": True,
            "search_route": "disabled",
            "agent_mode": False,
        }
        assert len(upstream_requests) == 1
        assert upstream_requests[0]["model"] == "stub-model"
        assert upstream_requests[0]["reasoning_effort"] == "medium"
        assert "tools" not in upstream_requests[0]
        assert len(billing.recorded) == 1
